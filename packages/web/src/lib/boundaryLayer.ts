/**
 * Phase 167 (boundaries layer): pure helpers for a wkt polygon layer rendered as a choropleth (or as
 * outlines when no points table is configured).
 *
 * The server builds a per-user view (b_key, b_label, b_wkt[, b_value]) of the polygon table with the
 * points table's current filter view aggregated inside each polygon (POST /api/boundary/materialize)
 * and returns class breaks. This module turns that runtime result into the WMS inputs, decides what a
 * click on a polygon does to the spatial filter, and holds the form's auto-pick rules.
 *
 * Pure — no React / Zustand / network.
 */
import type { CbBreak, CbConfig } from "./cbConfig";
import { getCbColorTheme, themeColorsFor } from "./cbColorThemes";
import { H3_AGG_LABEL, H3_THEME_ID } from "./h3Layer";
import { BOUNDARY_WKT_COLUMN, type BoundaryLayerConfig, type MapWidgetConfig } from "./wmsUrlBuilder";
import type { Shape } from "../store/spatialFilterStore";

/** Value column of the server-built boundary view (packages/server/src/lib/boundarySql.ts). */
export const BOUNDARY_VALUE_ATTR = "b_value";

const FILL_ALPHA = "B3"; // ~0.7 — polygons are larger than hexagons; the colour has to carry the map
/** Choropleth polygon edges: a neutral grey so neighbouring classes stay distinguishable. */
const CHORO_LINE = "B3606060";
/** Outlines-only layer: no fill (fully transparent) + a mid-grey line that reads on light and dark basemaps. */
export const BOUNDARY_OUTLINE_FILL = "00000000";
export const BOUNDARY_OUTLINE_LINE = "FF9AA0AA";

const fmt = (n: number, maxFrac = 2): string => n.toLocaleString(undefined, { maximumFractionDigits: maxFrac });

/** A boundaries layer: wkt polygons rendered from a runtime boundary view. */
export function isBoundaryLayer(cfg: Partial<MapWidgetConfig> | undefined | null): boolean {
  return !!cfg && cfg.renderMode === "boundary" && cfg.spatialMode === "wkt";
}

/** The points part is usable: a table, both coordinates, and a value column unless counting. */
export function boundaryHasPoints(b: BoundaryLayerConfig | undefined): boolean {
  const p = b?.points;
  if (!p || typeof p.tableId !== "number" || !p.lonColumn || !p.latColumn || !p.agg) return false;
  return p.agg === "count" || !!p.valueColumn;
}

function rampColors(n: number): string[] {
  const theme = getCbColorTheme(H3_THEME_ID);
  if (!theme) return Array.from({ length: n }, () => "FF808080");
  if (n >= 3) return themeColorsFor(theme, n);
  const three = themeColorsFor(theme, 3);
  return n === 1 ? [three[1]] : [three[0], three[2]];
}

export type BoundaryBreaksInput = {
  breaks: readonly number[];
  min: number | null;
  max: number | null;
  /** 167-05: values are whole numbers (Count) → a one-value class [n, n+1) is labelled "n". */
  integerValues?: boolean;
};

/**
 * Runtime CbConfig for the boundary view: [min, b1), …, [bk, max + 1) on b_value. Polygons whose value
 * is NULL (no data) fall in no class, so Kinetica leaves them unfilled — never the lowest band.
 */
export function boundaryCbConfig(input: BoundaryBreaksInput): CbConfig {
  const { min, max } = input;
  if (min === null || max === null || !Number.isFinite(min) || !Number.isFinite(max)) {
    return { attr: BOUNDARY_VALUE_ATTR, valsType: "numeric", breaks: [] };
  }
  const inner = input.breaks.filter((b) => Number.isFinite(b) && b > min && b <= max);
  const edges = [min, ...inner];
  const colors = rampColors(edges.length);
  const breaks: CbBreak[] = edges.map((lo, i) => {
    const last = i === edges.length - 1;
    const hi = last ? max + 1 : edges[i + 1];
    const single = input.integerValues === true && !last && hi === lo + 1;
    const label = single ? fmt(lo) : last ? (lo === max ? fmt(lo) : `${fmt(lo)} – ${fmt(max)}`) : `${fmt(lo)} – ${fmt(hi)}`;
    const rgb = colors[i].slice(2);
    return {
      value: lo,
      min: lo,
      max: hi,
      color: `FF${rgb}`,
      shapeFillColor: `${FILL_ALPHA}${rgb}`,
      shapeLineColor: CHORO_LINE,
      label,
    };
  });
  return { attr: BOUNDARY_VALUE_ATTR, valsType: "numeric", breaks };
}

export type BoundaryViewInput = BoundaryBreaksInput & { viewName: string; hasValue: boolean };

/**
 * WMS build inputs for a boundaries layer. With values: LAYERS = the view, cb_raster on b_wkt with the
 * runtime classes. Outlines only: a plain raster polygon render of b_wkt (no fill, grey line).
 * No ready view → null: the layer draws nothing.
 */
export function boundaryWmsInput(
  cfg: MapWidgetConfig,
  view: BoundaryViewInput | undefined,
): { config: MapWidgetConfig; layerJsonFields: { cb_config: string | null; track_config: string | null } } | null {
  if (!view || !view.viewName) return null;
  if (view.hasValue) {
    return {
      config: { ...cfg, renderMode: "boundary", tableRef: view.viewName },
      layerJsonFields: { cb_config: JSON.stringify(boundaryCbConfig({ ...view, integerValues: cfg.boundary?.points?.agg === "count" })), track_config: null },
    };
  }
  return {
    config: {
      ...cfg,
      renderMode: "raster",
      spatialMode: "wkt",
      wktColumn: BOUNDARY_WKT_COLUMN,
      tableRef: view.viewName,
      shapeFillColor: BOUNDARY_OUTLINE_FILL,
      // 167-06 UAT: the layer's shapeLineColor is a leftover default (black) the boundaries form never
      // shows, and black is invisible on the dark basemap — always use the outline grey.
      shapeLineColor: BOUNDARY_OUTLINE_LINE,
      shapeLineWidth: 2,
    },
    layerJsonFields: { cb_config: null, track_config: null },
  };
}

/** Legend suffix: "Count" / "Sum of fare"; "" for an outlines-only layer. */
export function boundaryValueLabel(b: BoundaryLayerConfig | undefined): string {
  if (!b || !boundaryHasPoints(b)) return "";
  const p = b.points!;
  const a = H3_AGG_LABEL[p.agg] ?? "Count";
  return p.agg === "count" || !p.valueColumn ? a : `${a} of ${p.valueColumn}`;
}

/** Chip / pill text for a picked polygon. Outlines only (no value): the polygon's name, else "Boundary". */
export function boundaryShapeMeasurement(
  b: BoundaryLayerConfig | undefined,
  value: number | null,
  name?: string,
): string {
  if (!b || !boundaryHasPoints(b)) return name || "Boundary";
  const p = b.points!;
  if (value === null || !Number.isFinite(value)) return "No data";
  if (p.agg === "count") return `${fmt(value, 0)} ${value === 1 ? "row" : "rows"}`;
  return `${H3_AGG_LABEL[p.agg]} ${fmt(value)}`;
}

/** The boundaries layer keeps drawing every polygon: its own picks never filter it. Same array when nothing to drop. */
export function excludeOwnBoundaryShapes<T extends Pick<Shape, "boundaryLayerId">>(shapes: T[], layerId: number): T[] {
  if (!shapes.some((s) => s.boundaryLayerId === layerId)) return shapes;
  return shapes.filter((s) => s.boundaryLayerId !== layerId);
}

export type BoundaryClickAction = { kind: "remove"; id: string } | { kind: "add" };

/** Second click on an already-picked polygon of the same layer removes it; anything else adds. */
export function boundaryClickAction(shapes: readonly Shape[], layerId: number, key: string): BoundaryClickAction {
  const hit = shapes.find((s) => s.boundaryLayerId === layerId && s.boundary?.key === key);
  return hit ? { kind: "remove", id: hit.id } : { kind: "add" };
}

export type BoundaryRequestKeyArgs = {
  tableId: number;
  wktColumn: string;
  keyColumn: string;
  labelColumn?: string;
  points?: BoundaryLayerConfig["points"];
  sourceViewName: string | undefined;
  sourceVersion: number | undefined;
};

/** Cache / change key for one materialize request. */
export function boundaryRequestKey(a: BoundaryRequestKeyArgs): string {
  const p = a.points;
  return JSON.stringify([
    a.tableId,
    a.wktColumn,
    a.keyColumn,
    a.labelColumn ?? "",
    p ? [p.tableId, p.lonColumn, p.latColumn, p.agg, p.agg === "count" ? "" : (p.valueColumn ?? "")] : null,
    p ? (a.sourceViewName ?? "") : "",
    p ? (a.sourceVersion ?? null) : null,
  ]);
}

/**
 * Orchestrator viz key of a boundaries layer's POINTS source: the points table's filter combination
 * for this layer (its filter scope, minus its own polygon picks).
 */
export const boundaryPointsVizKey = (layerId: number): string => `bp:${layerId}`;

type Col = { name: string; type: string };
const GEOMETRY_LIKE = /^(geometry|geography|wkb|wkt|point|bytes|blob)$/i;
const normType = (t: string) => t.toLowerCase().replace(/\(.*\)/, "").trim();

/** Auto-pick a polygon key column: GEOID → *_id / ID → NAME-like → first non-geometry column. */
export function pickBoundaryKeyColumn(columns: readonly Col[]): string | undefined {
  const usable = columns.filter((c) => !GEOMETRY_LIKE.test(normType(c.type)));
  const rules: RegExp[] = [/^geoid$/i, /^(id|fid|gid|objectid)$/i, /(^|_)id$/i, /^(name|stusps|code)$/i, /name/i];
  for (const r of rules) {
    const hit = usable.find((c) => r.test(c.name));
    if (hit) return hit.name;
  }
  return usable[0]?.name;
}

/** Lat/lon by the shared name rule (lat|latitude|y, lon|lng|longitude|x), then any *lat* / *lon|lng* name. */
export function guessLatLonColumns(columns: readonly Col[]): { lat?: string; lon?: string } {
  const find = (exact: RegExp, loose: RegExp) =>
    columns.find((c) => exact.test(c.name))?.name ?? columns.find((c) => loose.test(c.name))?.name;
  const lat = find(/^(lat|latitude|y)$/i, /lat/i);
  const lon = find(/^(lon|lng|longitude|x)$/i, /(lon|lng)/i);
  return { ...(lat ? { lat } : {}), ...(lon ? { lon } : {}) };
}
