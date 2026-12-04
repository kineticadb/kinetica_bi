// Phase 136 (D-03, D-10, D-11..D-13, D-23): positive AI config catalogue. Pure (zod only).
// Never imports ./aiOp (aiOp imports the layer schemas from here).
import { z } from "zod";
import { AI_PALETTE_NAMES, AiIdentifierSchema, CHART_AGGREGATIONS, getWidgetAllowListSchemas } from "./actionAllowList";
import type { AiWidgetType } from "./aiAsk";
import { AiMapDefaultViewSchema } from "./mapView";

/** Curated subset of the web colormap catalogue (cividis/turbo removed: deployed server rejects them). */
export const AI_HEATMAP_RAMPS = [
  "viridis", "inferno", "plasma", "magma", "hot", "jet", "YlOrRd",
  "Blues", "Reds", "Greens", "coolwarm", "Spectral", "RdYlBu",
] as const;

/** D-02: chart types a widget may be swapped between. */
export const AI_CHART_SWAP_TYPES = ["bar", "line", "pie"] as const;

export const AI_NUMERIC_COLUMN_TYPES = [
  "int", "integer", "int8", "int16", "int32", "int64", "long", "float", "double",
  "double precision", "decimal", "numeric", "smallint", "bigint", "real", "number", "tinyint",
] as const;

/** undefined when the type is unknown. */
export function isAiNumericColumnType(t: string | undefined): boolean | undefined {
  if (t === undefined) return undefined;
  const base = t.toLowerCase().replace(/\(.*\)\s*$/, "").trim();
  return (AI_NUMERIC_COLUMN_TYPES as readonly string[]).includes(base);
}

export const AI_TEMPORAL_COLUMN_TYPES = ["timestamp", "date", "time", "datetime"] as const;

/** 142: true for a date/time column type (same set as the web's inferDataTypeFromColumn "datetime"); undefined when unknown. */
export function isAiTemporalColumnType(t: string | undefined): boolean | undefined {
  if (t === undefined) return undefined;
  const base = t.toLowerCase().replace(/\(.*\)\s*$/, "").trim();
  if (base === "") return undefined;
  return (AI_TEMPORAL_COLUMN_TYPES as readonly string[]).includes(base);
}

/**
 * 142: timeline is add-only for the AI, so its keys live here and NOT in the action allow-list (WIDGET_ALLOW_LIST):
 * edit_widget patches on a timeline stay rejected and ALLOW_LIST_VERSION is unchanged (the 139 carve-out precedent).
 * Same vocabulary as the other charts; the web fold translates to the renderer's timeCol + metrics[].
 */
const TIMELINE_FIELDS: Record<string, z.ZodTypeAny> = {
  timeColumn: AiIdentifierSchema,
  metric: AiIdentifierSchema,
  aggregation: z.enum(CHART_AGGREGATIONS),
  color: z.enum(AI_PALETTE_NAMES),
  showLegend: z.boolean(),
  yFieldLabel: z.string().max(80),
};

/** The Big Number's own format settings (BigNumberRenderer: format + decimals); percent appends % without multiplying. */
export const AI_KPI_FORMATS = ["number", "currency", "percent", "compact"] as const;
const KPI_FORMAT_FIELDS: Record<string, z.ZodTypeAny> = {
  format: z.enum(AI_KPI_FORMATS),
  decimals: z.number().int().min(0).max(4),
};

export const AI_TEXT_MAX_CHARS = 4000;

export const AI_WIDGET_CONFIG: Record<AiWidgetType, { fields: Record<string, z.ZodTypeAny>; required: readonly string[] }> = (() => {
  const f = (t: string) => ({ ...(getWidgetAllowListSchemas(t) ?? {}) });
  const chartReq = ["metric", "aggregation", "groupByColumn"] as const;
  return {
    bar: { fields: f("bar"), required: chartReq },
    line: { fields: f("line"), required: chartReq },
    pie: { fields: f("pie"), required: chartReq },
    table: { fields: f("table"), required: chartReq },
    // kbi-mcp: format/decimals are add-only (like timeline's keys): not in WIDGET_ALLOW_LIST, so ALLOW_LIST_VERSION is unchanged.
    bignumber: { fields: { ...f("bignumber"), ...KPI_FORMAT_FIELDS }, required: ["metric", "aggregation"] },
    records: {
      fields: {
        ...f("records"),
        columns: z.array(AiIdentifierSchema).min(1).max(50),
        sortField: AiIdentifierSchema,
        sortDirection: z.enum(["asc", "desc"]),
      },
      required: [],
    },
    map: { fields: f("map"), required: [] },
    timeline: { fields: { ...TIMELINE_FIELDS }, required: ["timeColumn", "metric", "aggregation"] },
    // kbi-mcp: markdown text (titles, notes, findings); add-only, like timeline. Rendered without HTML (web lib/markdownText).
    text: { fields: { markdown: z.string().min(1).max(AI_TEXT_MAX_CHARS) }, required: ["markdown"] },
  };
})();

export type AiValidation = { valid: true } | { valid: false; reasons: string[] };

/**
 * 142 UAT: config keys the SERVER stamps onto an AI op after the model is done (never in the model-facing schema).
 * Accepted only when the caller passes allowServerStamped (the web fold of a server answer); the gateway never does,
 * so a model that sends one is rejected like any unknown key.
 */
export const AI_SERVER_STAMPED_CONFIG: Partial<Record<AiWidgetType, Record<string, z.ZodTypeAny>>> = {
  map: { defaultView: AiMapDefaultViewSchema },
};

/** Reasons never contain the rejected value. `tableId` and `dynamicViewId` (D-24) are the ignored binding keys, checked at the gateway. */
export function validateAiWidgetConfig(
  type: string,
  config: Record<string, unknown>,
  opts?: { allowServerStamped?: boolean },
): AiValidation {
  if (!Object.prototype.hasOwnProperty.call(AI_WIDGET_CONFIG, type)) {
    return { valid: false, reasons: [`widget type "${type}" is not supported`] };
  }
  const cat = AI_WIDGET_CONFIG[type as AiWidgetType];
  const reasons: string[] = [];
  const keys = Object.keys(config);
  for (const k of keys) {
    if (k === "dynamicViewId") {
      const v = config[k];
      if (!(typeof v === "number" && Number.isInteger(v) && v !== 0)) reasons.push("invalid value for dynamicViewId");
      continue;
    }
    if (k === "tableId") continue;
    const stamped = opts?.allowServerStamped ? AI_SERVER_STAMPED_CONFIG[type as AiWidgetType] : undefined;
    const schema = Object.prototype.hasOwnProperty.call(cat.fields, k)
      ? cat.fields[k]
      : stamped && Object.prototype.hasOwnProperty.call(stamped, k) ? stamped[k] : undefined;
    if (!schema) {
      reasons.push(`config key "${k}" is not allowed for ${type}`);
      continue;
    }
    if (!schema.safeParse(config[k]).success) reasons.push(`invalid value for ${k}`);
  }
  for (const k of cat.required) {
    if (!keys.includes(k)) reasons.push(`missing required field ${k}`);
  }
  return reasons.length > 0 ? { valid: false, reasons } : { valid: true };
}

export const AI_HEATMAP_PATCH_KEYS = [
  "colormap", "reverseColormap", "blurRadius", "opacity", "valueColumn", "visible", "name",
] as const;

// 153: AI map layer kinds (AILAYER-V22-01..04). One applicability table for add_layer and layer patches.
export const AI_LAYER_RENDER_MODES = ["raster", "heatmap", "classbreak"] as const; // contour excluded (CB-V17-01)
export type AiLayerRenderMode = (typeof AI_LAYER_RENDER_MODES)[number];
export const AI_LAYER_SPATIAL_MODES = ["latlon", "wkt", "wkb", "track"] as const;
export type AiLayerSpatialMode = (typeof AI_LAYER_SPATIAL_MODES)[number];
export const AI_POINT_SHAPES = ["circle", "square", "diamond", "dot", "hollowcircle"] as const;
export const AI_CB_METHODS = ["quantile", "equal", "stddev", "top_values"] as const;
export type AiCbMethod = (typeof AI_CB_METHODS)[number];
/** ColorBrewer ids only: no hex anywhere in the AI contract. */
export const AI_CB_THEMES = [
  "YlOrRd", "YlGnBu", "OrRd", "PuBu", "BuGn", "Blues", "Greens", "Reds", "Purples", "Oranges",
  "RdYlBu", "Spectral", "RdBu", "PiYG", "BrBG", "Set1", "Set2", "Dark2", "Paired", "Accent",
] as const;
export type AiCbTheme = (typeof AI_CB_THEMES)[number];
export const AI_CB_DEFAULT_THEME = { numeric: "YlOrRd", categorical: "Dark2" } as const satisfies Record<"numeric" | "categorical", AiCbTheme>;
export const AI_CB_COUNT_DEFAULT = 5;
export const AI_CB_COUNT_MAX = 10;
export const AI_CB_OTHER = "<other>";
export const AI_CB_STAMPED_REASON = "class breaks are computed by the server; send only column, method, count and theme";

const HEATMAP_FIELDS = {
  colormap: z.enum(AI_HEATMAP_RAMPS),
  reverseColormap: z.boolean(),
  blurRadius: z.number().int().min(1).max(32),
  opacity: z.number().min(0).max(1),
  valueColumn: AiIdentifierSchema,
};

export const AiHeatmapStyleSchema = z.object(HEATMAP_FIELDS).partial().strict();

export const AiLayerStyleSchema = z
  .object({
    ...HEATMAP_FIELDS,
    colour: z.enum(AI_PALETTE_NAMES),
    pointSize: z.number().int().min(1).max(20),
    pointShape: z.enum(AI_POINT_SHAPES),
  })
  .partial()
  .strict();

export const AiCbStampedBreakSchema = z.union([
  z.object({ min: z.number().finite(), max: z.number().finite() }).strict(),
  z.object({ value: z.string().min(1).max(200) }).strict(),
]);

export const AiClassBreaksSchema = z
  .object({
    column: AiIdentifierSchema,
    method: z.enum(AI_CB_METHODS),
    count: z.number().int().min(2).max(AI_CB_COUNT_MAX),
    theme: z.enum(AI_CB_THEMES),
    valsType: z.enum(["numeric", "categorical"]),
    breaks: z.array(AiCbStampedBreakSchema).min(2).max(AI_CB_COUNT_MAX),
  })
  .partial()
  .strict();
export type AiClassBreaks = z.infer<typeof AiClassBreaksSchema>;

export const AiTrackSchema = z
  .object({
    xColumn: AiIdentifierSchema,
    yColumn: AiIdentifierSchema,
    idColumn: AiIdentifierSchema,
    orderColumn: AiIdentifierSchema,
    headSize: z.number().int().min(1).max(30),
    lineWidth: z.number().int().min(1).max(20),
  })
  .partial()
  .strict();
export type AiTrack = z.infer<typeof AiTrackSchema>;

const PATCH_SCHEMAS: Record<string, z.ZodTypeAny> = {
  ...HEATMAP_FIELDS,
  colour: z.enum(AI_PALETTE_NAMES),
  pointSize: z.number().int().min(1).max(20),
  pointShape: z.enum(AI_POINT_SHAPES),
  visible: z.boolean(),
  name: z.string().trim().min(1).max(100),
  renderMode: z.enum(AI_LAYER_RENDER_MODES),
  spatialMode: z.enum(AI_LAYER_SPATIAL_MODES),
  latColumn: AiIdentifierSchema,
  lonColumn: AiIdentifierSchema,
  wktColumn: AiIdentifierSchema,
  wkbColumn: AiIdentifierSchema,
  classBreaks: AiClassBreaksSchema,
  track: AiTrackSchema,
};

export function aiLayerKindWord(renderMode: string | undefined, spatialMode: string | undefined): string {
  if (renderMode === "heatmap") return "heatmap";
  if (renderMode === "raster") return spatialMode === "track" ? "track" : "point";
  if (renderMode === "classbreak") return spatialMode === "track" ? "track class-break" : "class-break";
  return renderMode ?? "unknown";
}

const AI_CB_METHOD_WORDS: Record<string, string> = {
  quantile: "quantile classes", equal: "equal-interval classes", stddev: "standard-deviation classes", top_values: "top values",
};
/** 153/156: change-line suffix for a class-break request: column, requested count/method and theme only - never a computed value. */
export function aiLayerCbSuffix(c: { column?: string; method?: string; count?: number; theme?: string } | undefined): string {
  if (!c?.column) return "";
  const method = c.method ?? "quantile";
  const theme = c.theme ? `, theme ${c.theme}` : "";
  return ` (colour by ${c.column}: ${c.count ?? AI_CB_COUNT_DEFAULT} ${AI_CB_METHOD_WORDS[method] ?? method}${theme})`;
}
/** 153/156: change-line suffix for a track layer's columns (all four or nothing). */
export function aiLayerTrackSuffix(t: { xColumn?: string; yColumn?: string; idColumn?: string; orderColumn?: string } | undefined): string {
  if (!t || !t.xColumn || !t.yColumn || !t.idColumn || !t.orderColumn) return "";
  return ` (x ${t.xColumn}, y ${t.yColumn}, tracks by ${t.idColumn}, ordered by ${t.orderColumn})`;
}

/** key -> predicate over the effective (renderMode, spatialMode). Keys absent here (opacity, name, visible, ...) always apply. */
const KEY_APPLIES: Record<string, (rm: string | undefined, sm: string | undefined) => boolean> = {
  colormap: (rm) => rm === "heatmap",
  reverseColormap: (rm) => rm === "heatmap",
  blurRadius: (rm) => rm === "heatmap",
  valueColumn: (rm) => rm === "heatmap",
  colour: (rm) => rm === "raster",
  pointSize: (rm, sm) => (rm === "raster" || rm === "classbreak") && sm !== "track",
  pointShape: (rm, sm) => (rm === "raster" || rm === "classbreak") && sm !== "track",
  classBreaks: (rm) => rm === "classbreak",
  track: (_rm, sm) => sm === "track",
  latColumn: (_rm, sm) => sm === "latlon",
  lonColumn: (_rm, sm) => sm === "latlon",
  wktColumn: (_rm, sm) => sm === "wkt",
  wkbColumn: (_rm, sm) => sm === "wkb",
};

/** The ONE applicability table, shared by parseAiOp (add_layer) and validateAiLayerPatch. */
export function aiLayerKeyProblems(keys: readonly string[], renderMode: string | undefined, spatialMode: string | undefined): string[] {
  const out: string[] = [];
  for (const k of keys) {
    const rule = Object.prototype.hasOwnProperty.call(KEY_APPLIES, k) ? KEY_APPLIES[k] : undefined;
    if (rule && !rule(renderMode, spatialMode)) out.push(`${k} doesn't apply to a ${aiLayerKindWord(renderMode, spatialMode)} layer`);
  }
  if (renderMode === "heatmap" && spatialMode === "track") {
    out.push("a track layer can't be a heatmap; send spatialMode latlon, wkt or wkb with its columns");
  }
  return out;
}

/** 153 replaced D-13 (heatmap-only): a patch is judged against the EFFECTIVE kind after the patch; `visible`/`name` apply to any layer. */
export function validateAiLayerPatch(
  patch: Record<string, unknown>,
  current: string | undefined | { renderMode?: string; spatialMode?: string },
  opts?: { allowServerStamped?: boolean },
): AiValidation {
  const cur = typeof current === "string" || current === undefined ? { renderMode: current } : current;
  const rm = (patch.renderMode as string | undefined) ?? cur.renderMode;
  const sm = (patch.spatialMode as string | undefined) ?? cur.spatialMode;
  const reasons: string[] = [];
  const push = (r: string) => { if (!reasons.includes(r)) reasons.push(r); };
  const keys = Object.keys(patch);
  const stampedKeys = new Set<string>();
  for (const k of keys) {
    const schema = Object.prototype.hasOwnProperty.call(PATCH_SCHEMAS, k) ? PATCH_SCHEMAS[k] : undefined;
    if (!schema) {
      push(`layer key "${k}" is not allowed`);
      continue;
    }
    if (k === "classBreaks" && patch[k] && typeof patch[k] === "object" && !Array.isArray(patch[k])) {
      const cb = patch[k] as Record<string, unknown>;
      if (cb.breaks !== undefined || cb.valsType !== undefined) {
        if (!opts?.allowServerStamped) {
          push(AI_CB_STAMPED_REASON);
          stampedKeys.add(k);
          continue;
        }
      }
    }
    if (!schema.safeParse(patch[k]).success) push(`invalid value for ${k}`);
  }
  const styleKeys = keys.filter((k) => !["renderMode", "spatialMode", "name", "visible"].includes(k));
  if (rm !== undefined && !(AI_LAYER_RENDER_MODES as readonly string[]).includes(rm) && keys.some((k) => k !== "visible" && k !== "name" && PATCH_SCHEMAS[k])) {
    push(`a ${aiLayerKindWord(rm, sm)} layer can only be shown, hidden or renamed by the AI`);
  } else {
    for (const r of aiLayerKeyProblems(styleKeys.filter((k) => PATCH_SCHEMAS[k]), rm, sm)) push(r);
  }
  const cbPatch = patch.classBreaks as { column?: unknown; method?: unknown; count?: unknown } | undefined;
  if (patch.renderMode === "classbreak" && cur.renderMode !== "classbreak" && !cbPatch?.column) {
    push("classBreaks.column is required to make a class-break layer");
  }
  if (patch.spatialMode !== undefined && patch.spatialMode !== cur.spatialMode) {
    if (patch.spatialMode === "latlon" && (patch.latColumn === undefined || patch.lonColumn === undefined)) push("latColumn and lonColumn are required for spatialMode latlon");
    if (patch.spatialMode === "wkt" && patch.wktColumn === undefined) push("wktColumn is required for spatialMode wkt");
    if (patch.spatialMode === "wkb" && patch.wkbColumn === undefined) push("wkbColumn is required for spatialMode wkb");
  }
  if (cbPatch && typeof cbPatch === "object" && (cbPatch.method !== undefined || cbPatch.count !== undefined) && !cbPatch.column) {
    push("classBreaks.column is required with method or count");
  }
  return reasons.length > 0 ? { valid: false, reasons } : { valid: true };
}

/** Same rule as MapChartRenderer includedLayers: absent or empty = all dashboard layers. */
export function layersOfMap<L extends { id: number }>(map: { config?: Record<string, unknown> }, layers: readonly L[]): L[] {
  const ids = map.config?.includedLayerIds;
  if (!Array.isArray(ids) || ids.length === 0) return [...layers];
  return layers.filter((l) => (ids as unknown[]).includes(l.id));
}

export type HeatmapHost =
  | { kind: "add_map" }
  | { kind: "use"; widgetId: number }
  | { kind: "ask"; options: { widgetId: number; title: string }[] };

/** D-11/D-12: pick the map that should host a new heatmap layer on `tableId`. */
export function resolveHeatmapHost(input: {
  maps: { id: number; title: string }[];
  layers: { id: number; widgetId: number; tableId?: number }[];
  tableId: number;
}): HeatmapHost {
  const { maps, layers, tableId } = input;
  if (maps.length === 0) return { kind: "add_map" };
  if (maps.length === 1) return { kind: "use", widgetId: maps[0].id };
  const hosting = maps.filter((m) => layers.some((l) => l.widgetId === m.id && l.tableId === tableId));
  if (hosting.length === 1) return { kind: "use", widgetId: hosting[0].id };
  const pool = hosting.length > 1 ? hosting : maps;
  return { kind: "ask", options: pool.map((m) => ({ widgetId: m.id, title: m.title })) };
}
