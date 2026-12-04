// Phase 136 flat typed mutate tools: each emits a raw AiOp candidate; the gateway validates it.
// No tool accepts free-form config, SQL, hex colours or a layout for a new widget: vocabularies are enums.
import { z } from "zod/v4";
import { AI_KPI_FORMATS, AI_TEXT_MAX_CHARS, AI_WIDGET_CONFIG, AI_WIDGET_TYPES, AI_PALETTE_NAMES, AI_HEATMAP_RAMPS, AI_CHART_SWAP_TYPES, CHART_AGGREGATIONS, AI_DV_AGG_FNS, AI_DV_BUCKETS, AI_POINT_SHAPES, AI_CB_METHODS, AI_CB_THEMES, AI_CB_COUNT_MAX } from "@kinetica-bi/shared";
import type { MutateTool } from "./types";

const PALETTE = AI_PALETTE_NAMES.join(", ");
const RAMPS = AI_HEATMAP_RAMPS.join(", ");

const s80 = z.string().max(80).optional();
const chartFields = {
  metric: z.string().max(128).optional(),
  aggregation: z.enum(CHART_AGGREGATIONS).optional(),
  groupBy: z.string().max(128).optional(),
  sortDir: z.enum(["ASC", "DESC"]).optional(),
  topN: z.enum(["5", "10", "25", "50", "100", "250", "500"]).optional(),
  colour: z.enum(AI_PALETTE_NAMES).optional(),
  showLegend: z.boolean().optional(),
  xAxisLabel: s80,
  yAxisLabel: s80,
  valueLabel: s80,
  label: s80,
  subLabel: s80,
};

type ChartArgs = {
  metric?: string; aggregation?: string; groupBy?: string; sortDir?: string; topN?: string; colour?: string;
  showLegend?: boolean; xAxisLabel?: string; yAxisLabel?: string; valueLabel?: string; label?: string; subLabel?: string;
};

function defined(o: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = v;
  return out;
}

function chartFieldsToConfig(a: ChartArgs): Record<string, unknown> {
  return defined({
    metric: a.metric,
    aggregation: a.aggregation,
    groupByColumn: a.groupBy,
    sortDir: a.sortDir,
    limit: a.topN === undefined ? undefined : Number(a.topN),
    color: a.colour,
    showLegend: a.showLegend,
    xAxisLabel: a.xAxisLabel,
    yAxisLabel: a.yAxisLabel,
    yFieldLabel: a.valueLabel,
    label: a.label,
    subLabel: a.subLabel,
  });
}

const addWidgetArgs = z.object({
  tempId: z.number().int().negative(),
  type: z.enum(AI_WIDGET_TYPES),
  title: z.string().max(200),
  tableId: z.number().int().positive().optional(),
  dynamicViewId: z.number().int().optional(),
  ...chartFields,
  columns: z.array(z.string().max(128)).max(50).optional(),
  sortField: z.string().max(128).optional(),
  sortDirection: z.enum(["asc", "desc"]).optional(),
  timeColumn: z.string().max(128).optional(),
  numberFormat: z.enum(AI_KPI_FORMATS).optional(),
  markdown: z.string().max(AI_TEXT_MAX_CHARS).optional(),
  decimals: z.number().int().min(0).max(4).optional(),
  showPopup: z.boolean().optional(),
  showScaleBar: z.boolean().optional(),
  showFullscreen: z.boolean().optional(),
}).strict();

const editWidgetArgs = z.object({ id: z.number().int(), dynamicViewId: z.number().int().optional(), ...chartFields }).strict();
const renameArgs = z.object({ id: z.number().int(), title: z.string().min(1).max(200) }).strict();
const changeTypeArgs = z.object({ id: z.number().int(), type: z.enum(AI_CHART_SWAP_TYPES) }).strict();
const setLayoutArgs = z.object({
  items: z.array(z.object({
    id: z.number().int(),
    x: z.number().int().min(0),
    y: z.number().int().min(0),
    w: z.number().int().min(6).max(36),
    h: z.number().int().min(6).max(200),
  }).strict()).min(1).max(30),
}).strict();
const addHeatmapArgs = z.object({
  tempId: z.number().int().negative(),
  tableId: z.number().int().positive().optional(),
  dynamicViewId: z.number().int().optional(),
  mapWidgetId: z.number().int().optional(),
  spatialMode: z.enum(["latlon", "wkt", "wkb"]),
  latColumn: z.string().max(128).optional(),
  lonColumn: z.string().max(128).optional(),
  wktColumn: z.string().max(128).optional(),
  wkbColumn: z.string().max(128).optional(),
  name: z.string().max(100).optional(),
  ramp: z.enum(AI_HEATMAP_RAMPS).optional(),
  reverseRamp: z.boolean().optional(),
  blurRadius: z.number().int().min(1).max(32).optional(),
  opacity: z.number().min(0).max(1).optional(),
  weightColumn: z.string().max(128).optional(),
}).strict();
const editHeatmapArgs = z.object({
  id: z.number().int(),
  dynamicViewId: z.number().int().optional(),
  name: z.string().max(100).optional(),
  ramp: z.enum(AI_HEATMAP_RAMPS).optional(),
  reverseRamp: z.boolean().optional(),
  blurRadius: z.number().int().min(1).max(32).optional(),
  opacity: z.number().min(0).max(1).optional(),
  weightColumn: z.string().max(128).optional(),
}).strict();
const layerVisArgs = z.object({ id: z.number().int(), visible: z.boolean() }).strict();
const patchArgs = z.object({
  targetKind: z.enum(["widget", "layer", "dynamicView"]),
  targetId: z.number().int(),
  changes: z.record(z.string(), z.unknown()),
}).strict();
const idArgs = z.object({ id: z.number().int() }).strict();

// 142 UAT: missing required fields were the most common add_widget rejection; name them per type (arg names, from the catalog).
const REQUIRED_FIELDS_TEXT = Object.entries(AI_WIDGET_CONFIG)
  .filter(([, c]) => c.required.length > 0)
  .map(([type, c]) => `${type} ${c.required.map((k) => (k === "groupByColumn" ? "groupBy" : k)).join("+")}`)
  .join(", ");

const addWidget: MutateTool = {
  kind: "mutate",
  name: "add_widget",
  description:
    `Add a widget. Use a new negative tempId (-1, -2, ...). Never SQL, never hex; colour is one of ${PALETTE}. ` +
    "Position is automatic. tableId must be a table on this dashboard (from list_tables); column names must come from describe_table. " +
    `Required fields: ${REQUIRED_FIELDS_TEXT}. ` +
    "Pass dynamicViewId (an AI or saved dynamic view) INSTEAD of tableId to chart a view; columns then come from that view. " +
    "A view column that is already aggregated still needs an aggregation: use avg for an average, sum for a total or count; never sum an average. " +
    "For a trend over a date or timestamp column use type timeline with timeColumn (that date/time column), metric and aggregation (optional colour, valueLabel): " +
    "it bins time into years, months, days or hours and orders by time. A line chart groups by raw values, so a line on a timestamp shows scattered instants. " +
    "A timeline needs tableId (not a dynamic view) and can't be edited afterwards. " +
    "A text widget (type text, no tableId) shows markdown you write: a heading, notes or findings. Supported: # to ### headings, **bold**, *italic*, " +
    "- and 1. lists, | pipe | tables |, [links](https://...); HTML is shown as plain text. Write facts you were given or read from the schema; never invent numbers. " +
    "A bignumber may set numberFormat (number, currency for money, percent, compact for large counts) and decimals (0-4). " +
    "To repair a rejected call reuse the same tempId.",
  args: addWidgetArgs,
  toOp(args) {
    const a = addWidgetArgs.parse(args);
    const config = defined({
      ...chartFieldsToConfig(a),
      tableId: a.tableId,
      dynamicViewId: a.dynamicViewId,
      columns: a.columns,
      sortField: a.sortField,
      sortDirection: a.sortDirection,
      timeColumn: a.timeColumn,
      format: a.numberFormat,
      markdown: a.markdown,
      decimals: a.decimals,
      show_popup: a.showPopup,
      show_scale_bar: a.showScaleBar,
      show_fullscreen: a.showFullscreen,
    });
    return { op: "add_widget", tempId: a.tempId, type: a.type, title: a.title, config };
  },
};
const editWidget: MutateTool = {
  kind: "mutate",
  name: "edit_widget",
  description: `Change settings of an existing widget (id from get_dashboard). Provide only what changes. Colour is one of ${PALETTE}; never SQL or hex. To point it at another dynamic view send dynamicViewId on its own; its columns must exist on that view.`,
  args: editWidgetArgs,
  toOp(args) {
    const { id, dynamicViewId, ...rest } = editWidgetArgs.parse(args);
    return { op: "patch", action: { target: { kind: "widget", id }, configPatch: defined({ ...chartFieldsToConfig(rest), dynamicViewId }) } };
  },
};
const renameWidget: MutateTool = {
  kind: "mutate",
  name: "rename_widget",
  description: "Rename a widget (id from get_dashboard).",
  args: renameArgs,
  toOp(args) {
    const a = renameArgs.parse(args);
    return { op: "set_widget_title", id: a.id, title: a.title };
  },
};
const changeWidgetType: MutateTool = {
  kind: "mutate",
  name: "change_widget_type",
  description: "Switch a chart between types: bar, line and pie only; for other changes remove and add.",
  args: changeTypeArgs,
  toOp(args) {
    const a = changeTypeArgs.parse(args);
    return { op: "change_widget_type", id: a.id, type: a.type };
  },
};
const setLayout: MutateTool = {
  kind: "mutate",
  name: "set_layout",
  description: "Move or resize widgets. 36 columns; give the full new position of every widget you move or resize; widgets must not overlap.",
  args: setLayoutArgs,
  toOp(args) {
    return { op: "set_layout", items: setLayoutArgs.parse(args).items };
  },
};
const addHeatmapLayer: MutateTool = {
  kind: "mutate",
  name: "add_heatmap_layer",
  description:
    `Add a heatmap layer to a map. Use a new negative tempId. Ramp is one of ${RAMPS}. ` +
    "Omit mapWidgetId to use the map that already shows this table. tableId must be a table on this dashboard; or pass dynamicViewId instead of tableId to draw a view that has the spatial columns.",
  args: addHeatmapArgs,
  toOp(args) {
    const a = addHeatmapArgs.parse(args);
    const style = defined({ colormap: a.ramp, reverseColormap: a.reverseRamp, blurRadius: a.blurRadius, opacity: a.opacity, valueColumn: a.weightColumn });
    return defined({
      op: "add_layer",
      tempId: a.tempId,
      widgetId: a.mapWidgetId,
      tableId: a.tableId,
      dynamicViewId: a.dynamicViewId,
      renderMode: "heatmap",
      spatialMode: a.spatialMode,
      latColumn: a.latColumn,
      lonColumn: a.lonColumn,
      wktColumn: a.wktColumn,
      wkbColumn: a.wkbColumn,
      name: a.name,
      style: Object.keys(style).length ? style : undefined,
    });
  },
};
const editHeatmapLayer: MutateTool = {
  kind: "mutate",
  name: "edit_heatmap_layer",
  description: `Restyle a heatmap layer (id from get_dashboard). Ramp is one of ${RAMPS}. To point it at another dynamic view send dynamicViewId on its own.`,
  args: editHeatmapArgs,
  toOp(args) {
    const a = editHeatmapArgs.parse(args);
    const configPatch = defined({ dynamicViewId: a.dynamicViewId, colormap: a.ramp, reverseColormap: a.reverseRamp, blurRadius: a.blurRadius, opacity: a.opacity, valueColumn: a.weightColumn, name: a.name });
    return { op: "patch", action: { target: { kind: "layer", id: a.id }, configPatch } };
  },
};
// 153: per-kind layer tools (AILAYER-V22-01..03). Tool name = destination kind; an edit tool turns a layer of another kind into its kind. No break values, no hex: enums only.
const str128 = () => z.string().max(128).optional();
const layerBaseArgs = {
  tempId: z.number().int().negative(),
  tableId: z.number().int().positive().optional(),
  dynamicViewId: z.number().int().optional(),
  mapWidgetId: z.number().int().optional(),
  name: z.string().max(100).optional(),
};
const spatialModeReq = z.enum(["latlon", "wkt", "wkb"]);
const spatialArgs = { latColumn: str128(), lonColumn: str128(), wktColumn: str128(), wkbColumn: str128() };
const pointStyleArgs = {
  pointSize: z.number().int().min(1).max(20).optional(),
  pointShape: z.enum(AI_POINT_SHAPES).optional(),
  opacity: z.number().min(0).max(1).optional(),
};
const cbArgs = {
  method: z.enum(AI_CB_METHODS).optional(),
  classes: z.number().int().min(2).max(AI_CB_COUNT_MAX).optional(),
  theme: z.enum(AI_CB_THEMES).optional(),
};
const addPointArgs = z.object({ ...layerBaseArgs, spatialMode: spatialModeReq, ...spatialArgs, colour: z.enum(AI_PALETTE_NAMES).optional(), ...pointStyleArgs }).strict();
const addClassBreakArgs = z.object({ ...layerBaseArgs, spatialMode: spatialModeReq, ...spatialArgs, column: z.string().max(128), ...cbArgs, ...pointStyleArgs }).strict();
const trackColumnArgs = { xColumn: str128(), yColumn: str128(), idColumn: str128(), orderColumn: str128() };
const trackStyleArgs = {
  colour: z.enum(AI_PALETTE_NAMES).optional(),
  headSize: z.number().int().min(1).max(30).optional(),
  lineWidth: z.number().int().min(1).max(20).optional(),
  opacity: z.number().min(0).max(1).optional(),
};
const addTrackArgs = z.object({ ...layerBaseArgs, ...trackColumnArgs, ...trackStyleArgs, colourByColumn: str128(), ...cbArgs }).strict();
const editBase = { id: z.number().int(), name: z.string().max(100).optional() };
const optSpatialMode = z.enum(["latlon", "wkt", "wkb"]).optional();
const editPointArgs = z.object({ ...editBase, spatialMode: optSpatialMode, ...spatialArgs, colour: z.enum(AI_PALETTE_NAMES).optional(), ...pointStyleArgs }).strict();
const editClassBreakArgs = z.object({ ...editBase, spatialMode: optSpatialMode, ...spatialArgs, column: str128(), ...cbArgs, ...pointStyleArgs }).strict();
const editTrackArgs = z.object({ ...editBase, ...trackColumnArgs, ...trackStyleArgs, colourByColumn: str128(), ...cbArgs }).strict();
const makeHeatmapArgs = z.object({
  ...editBase, spatialMode: optSpatialMode, ...spatialArgs,
  ramp: z.enum(AI_HEATMAP_RAMPS).optional(),
  reverseRamp: z.boolean().optional(),
  blurRadius: z.number().int().min(1).max(32).optional(),
  opacity: z.number().min(0).max(1).optional(),
  weightColumn: str128(),
}).strict();

const nonEmpty = (o: Record<string, unknown>) => (Object.keys(o).length ? o : undefined);
const REPAIR_ADD = " To repair a rejected call reuse the same tempId.";
const REPAIR_EDIT = " To repair a rejected call reuse the same id.";
const COLOUR_NOTE = `Colours are one of ${PALETTE}, never hex. `;
const THEME_NOTE = `Theme is one of ${AI_CB_THEMES.join(", ")}; the server computes the class breaks, never send break values or colours. `;
const MAP_NOTE = "Omit mapWidgetId to use the map that already shows this table. tableId must be a table on this dashboard, or pass dynamicViewId instead (class breaks need tableId). ";
const TRACK_NOTE = "Track defaults to the columns x, y, TIMESTAMP and TRACKID when the table has them; name xColumn, yColumn, idColumn and orderColumn only otherwise. ";

function spatialOf(a: { spatialMode?: string; latColumn?: string; lonColumn?: string; wktColumn?: string; wkbColumn?: string }) {
  return { spatialMode: a.spatialMode, latColumn: a.latColumn, lonColumn: a.lonColumn, wktColumn: a.wktColumn, wkbColumn: a.wkbColumn };
}
function addBase(a: { tempId: number; mapWidgetId?: number; tableId?: number; dynamicViewId?: number; name?: string }) {
  return { op: "add_layer", tempId: a.tempId, widgetId: a.mapWidgetId, tableId: a.tableId, dynamicViewId: a.dynamicViewId };
}
function trackOf(a: { xColumn?: string; yColumn?: string; idColumn?: string; orderColumn?: string; headSize?: number; lineWidth?: number }) {
  return nonEmpty(defined({ xColumn: a.xColumn, yColumn: a.yColumn, idColumn: a.idColumn, orderColumn: a.orderColumn, headSize: a.headSize, lineWidth: a.lineWidth }));
}
const patchLayer = (id: number, configPatch: Record<string, unknown>) => ({ op: "patch", action: { target: { kind: "layer", id }, configPatch } });

const addPointLayer: MutateTool = {
  kind: "mutate",
  name: "add_point_layer",
  description: `Add a point layer (dots) to a map. Use a new negative tempId. ${COLOUR_NOTE}${MAP_NOTE}${REPAIR_ADD}`,
  args: addPointArgs,
  toOp(args) {
    const a = addPointArgs.parse(args);
    return defined({
      ...addBase(a), renderMode: "raster", ...spatialOf(a), name: a.name,
      style: nonEmpty(defined({ colour: a.colour, pointSize: a.pointSize, pointShape: a.pointShape, opacity: a.opacity })),
    });
  },
};
const addClassBreakLayer: MutateTool = {
  kind: "mutate",
  name: "add_class_break_layer",
  description: `Add a class-break layer to a map: dots coloured by a column (number ranges, or top values for a text column with method top_values). Use a new negative tempId. ${THEME_NOTE}${MAP_NOTE}${REPAIR_ADD}`,
  args: addClassBreakArgs,
  toOp(args) {
    const a = addClassBreakArgs.parse(args);
    return defined({
      ...addBase(a), renderMode: "classbreak", ...spatialOf(a), name: a.name,
      classBreaks: defined({ column: a.column, method: a.method, count: a.classes, theme: a.theme }),
      style: nonEmpty(defined({ pointSize: a.pointSize, pointShape: a.pointShape, opacity: a.opacity })),
    });
  },
};
const addTrackLayer: MutateTool = {
  kind: "mutate",
  name: "add_track_layer",
  description: `Add a track layer (paths grouped by a track id, ordered by a time or number column) to a map. Use a new negative tempId. ${TRACK_NOTE}${COLOUR_NOTE}Pass colourByColumn to colour tracks by a column; then ${THEME_NOTE}${MAP_NOTE}${REPAIR_ADD}`,
  args: addTrackArgs,
  toOp(args) {
    const a = addTrackArgs.parse(args);
    const byCol = a.colourByColumn !== undefined;
    return defined({
      ...addBase(a), renderMode: byCol ? "classbreak" : "raster", spatialMode: "track", name: a.name,
      track: trackOf(a),
      classBreaks: byCol ? defined({ column: a.colourByColumn, method: a.method, count: a.classes, theme: a.theme }) : undefined,
      style: nonEmpty(defined({ colour: a.colour, opacity: a.opacity })),
    });
  },
};
const editPointLayer: MutateTool = {
  kind: "mutate",
  name: "edit_point_layer",
  description: `Restyle a point layer (id from get_dashboard); turns the layer into a point layer if it is another kind. ${COLOUR_NOTE}${REPAIR_EDIT}`,
  args: editPointArgs,
  toOp(args) {
    const a = editPointArgs.parse(args);
    return patchLayer(a.id, defined({ renderMode: "raster", ...spatialOf(a), colour: a.colour, pointSize: a.pointSize, pointShape: a.pointShape, opacity: a.opacity, name: a.name }));
  },
};
const editClassBreakLayer: MutateTool = {
  kind: "mutate",
  name: "edit_class_break_layer",
  description: `Change a class-break layer (id from get_dashboard); turns the layer into a class-break layer if it is another kind. ${THEME_NOTE}${REPAIR_EDIT}`,
  args: editClassBreakArgs,
  toOp(args) {
    const a = editClassBreakArgs.parse(args);
    return patchLayer(a.id, defined({
      renderMode: "classbreak", ...spatialOf(a),
      classBreaks: nonEmpty(defined({ column: a.column, method: a.method, count: a.classes, theme: a.theme })),
      pointSize: a.pointSize, pointShape: a.pointShape, opacity: a.opacity, name: a.name,
    }));
  },
};
const editTrackLayer: MutateTool = {
  kind: "mutate",
  name: "edit_track_layer",
  description: `Change a track layer (id from get_dashboard); turns the layer into a track layer if it is another kind. ${TRACK_NOTE}${COLOUR_NOTE}${THEME_NOTE}${REPAIR_EDIT}`,
  args: editTrackArgs,
  toOp(args) {
    const a = editTrackArgs.parse(args);
    const cb = nonEmpty(defined({ column: a.colourByColumn, method: a.method, count: a.classes, theme: a.theme }));
    return patchLayer(a.id, defined({
      spatialMode: "track", track: trackOf(a), colour: a.colour, opacity: a.opacity, name: a.name,
      renderMode: cb ? "classbreak" : undefined, classBreaks: cb,
    }));
  },
};
const makeHeatmapLayer: MutateTool = {
  kind: "mutate",
  name: "make_heatmap_layer",
  description: `Turn an existing layer (id) into a heatmap. To restyle a layer that is already a heatmap use edit_heatmap_layer. Ramp is one of ${RAMPS}.${REPAIR_EDIT}`,
  args: makeHeatmapArgs,
  toOp(args) {
    const a = makeHeatmapArgs.parse(args);
    return patchLayer(a.id, defined({
      renderMode: "heatmap", ...spatialOf(a), colormap: a.ramp, reverseColormap: a.reverseRamp, blurRadius: a.blurRadius,
      opacity: a.opacity, valueColumn: a.weightColumn, name: a.name,
    }));
  },
};
const setLayerVisibility: MutateTool = {
  kind: "mutate",
  name: "set_layer_visibility",
  description: "Show or hide a layer (id from get_dashboard).",
  args: layerVisArgs,
  toOp(args) {
    const a = layerVisArgs.parse(args);
    return { op: "patch", action: { target: { kind: "layer", id: a.id }, configPatch: { visible: a.visible } } };
  },
};
const patch: MutateTool = {
  kind: "mutate",
  name: "patch",
  description: "Change a dynamic view's settings; use edit_widget / edit_heatmap_layer for widgets and layers.",
  args: patchArgs,
  toOp(args) {
    const a = patchArgs.parse(args);
    return { op: "patch", action: { target: { kind: a.targetKind, id: a.targetId }, configPatch: a.changes } };
  },
};
const applyFilterArgs = z.object({
  tableId: z.number().int().positive().optional(),
  dynamicViewId: z.number().int().refine((n) => n !== 0, "dynamicViewId must be non-zero (negative = AI view this session)").optional(),
  column: z.string().max(128),
  operator: z.enum(["eq", "in", "between", "isNull"]).optional(),
  value: z.string().max(200).optional(),
  values: z.array(z.string().max(200)).max(100).optional(),
  from: z.string().max(200).optional(),
  to: z.string().max(200).optional(),
});
const clearFilterArgs = z.object({
  tableId: z.number().int().positive().optional(),
  dynamicViewId: z.number().int().refine((n) => n !== 0, "dynamicViewId must be non-zero (negative = AI view this session)").optional(),
  column: z.string().max(128).optional(),
});
const applyFilter: MutateTool = {
  kind: "mutate",
  name: "apply_filter",
  description:
    "Filter the dashboard like a click: every chart, records table and map layer on that table (or dynamic view, saved or AI-created) narrows. Omit tableId and dynamicViewId unless the user named a table or chart. Filtering an already-filtered column replaces its filter. operator: eq (value), in (values), between (from, to), isNull (no value).",
  args: applyFilterArgs,
  toOp(args) {
    const a = applyFilterArgs.parse(args);
    const operator = a.operator ?? "eq";
    const value =
      operator === "in" ? a.values
      : operator === "between" ? (a.from !== undefined && a.to !== undefined ? [a.from, a.to] : undefined)
      : operator === "isNull" ? null
      : a.value;
    const item = defined({ column: a.column, operator, value });
    const out: Record<string, unknown> = { op: "apply_filter", filters: [item] };
    if (a.tableId !== undefined) out.source = { kind: "table", id: a.tableId };
    else if (a.dynamicViewId !== undefined) out.source = { kind: "dynamicView", id: a.dynamicViewId };
    // both ids: the stray key makes the strict op schema reject the call (the model must pick one)
    if (a.tableId !== undefined && a.dynamicViewId !== undefined) out.dynamicViewId = a.dynamicViewId;
    return out;
  },
};
const clearFilter: MutateTool = {
  kind: "mutate",
  name: "clear_filter",
  description: "Clear filters. No arguments clears every filter on the dashboard, the user's included. tableId or dynamicViewId clears that source; add column to clear one column.",
  args: clearFilterArgs,
  toOp(args) {
    const a = clearFilterArgs.parse(args);
    const out: Record<string, unknown> = { op: "clear_filter" };
    if (a.tableId !== undefined) out.source = { kind: "table", id: a.tableId };
    else if (a.dynamicViewId !== undefined) out.source = { kind: "dynamicView", id: a.dynamicViewId };
    if (a.column !== undefined) out.column = a.column;
    if (a.tableId !== undefined && a.dynamicViewId !== undefined) out.dynamicViewId = a.dynamicViewId;
    return out;
  },
};
const tbl = z.number().int().min(0).max(4).optional(); // 0 = base table, 1.. = joins in order
const addDynamicViewArgs = z.object({
  tempId: z.number().int().negative(),
  name: z.string().min(1).max(80),
  baseTableId: z.number().int().positive(),
  joins: z.array(z.object({
    tableId: z.number().int().positive(),
    type: z.enum(["inner", "left"]),
    on: z.array(z.object({ leftTable: tbl, left: z.string().max(128), right: z.string().max(128) }).strict()).min(1).max(4),
  }).strict()).max(4).optional(),
  columns: z.array(z.object({ table: tbl, column: z.string().max(128), as: z.string().max(128).optional() }).strict()).max(50).optional(),
  filters: z.array(z.object({
    table: tbl,
    column: z.string().max(128),
    operator: z.enum(["eq", "in", "between", "isNull"]).optional(),
    value: z.string().max(200).optional(),
    values: z.array(z.string().max(200)).max(100).optional(),
    low: z.string().max(200).optional(),
    high: z.string().max(200).optional(),
  }).strict()).max(10).optional(),
  groupBy: z.array(z.object({ table: tbl, column: z.string().max(128), bucket: z.enum(AI_DV_BUCKETS).optional(), as: z.string().max(128).optional() }).strict()).max(10).optional(),
  aggregates: z.array(z.object({ fn: z.enum(AI_DV_AGG_FNS), table: tbl, column: z.string().max(128).optional(), p: z.number().optional(), as: z.string().max(128) }).strict()).max(20).optional(),
  sort: z.array(z.object({ by: z.string().max(128), dir: z.enum(["asc", "desc"]) }).strict()).max(5).optional(),
  limit: z.number().int().positive().optional(),
}).strict();
const addDynamicView: MutateTool = {
  kind: "mutate",
  name: "add_dynamic_view",
  description:
    "Create a session-only dynamic view from a structured description (never SQL): a base table on this dashboard, optional inner/left joins on equal columns (at most the server limit), " +
    "then EITHER columns (a row view) OR groupBy + aggregates (a summary), plus optional filters, sort and limit. Buckets on date/time columns: minute, hour, day, week, month, year give one group per calendar period (a trend over time); " +
    "hour_of_day (0-23), day_of_week (1 Sun..7 Sat) and month_of_year (01 Jan..12 Dec) group across all dates (\"by hour of day\", \"by weekday\", \"busiest hour\"). " +
    "median and percentile are approximate (about 2%). Use a new negative tempId, then bind widgets/layers with dynamicViewId = that tempId.",
  args: addDynamicViewArgs,
  toOp(args) {
    const a = addDynamicViewArgs.parse(args);
    const spec = defined({
      baseTableId: a.baseTableId,
      joins: a.joins?.map((j) => ({ tableId: j.tableId, type: j.type, on: j.on.map((k) => defined({ leftFrom: k.leftTable, left: k.left, right: k.right })) })),
      columns: a.columns?.map((c) => defined({ from: c.table, column: c.column, as: c.as })),
      filters: a.filters?.map((f) => {
        const operator = f.operator ?? "eq";
        const value =
          operator === "in" ? f.values
          : operator === "between" ? (f.low !== undefined && f.high !== undefined ? [f.low, f.high] : undefined)
          : operator === "isNull" ? null
          : f.value;
        return defined({ from: f.table, column: f.column, operator, value });
      }),
      groupBy: a.groupBy?.map((g) => defined({ from: g.table, column: g.column, bucket: g.bucket, as: g.as })),
      aggregates: a.aggregates?.map((g) => defined({ fn: g.fn, from: g.table, column: g.column, p: g.p, as: g.as })),
      sort: a.sort,
      limit: a.limit,
    });
    return { op: "add_dynamic_view", tempId: a.tempId, name: a.name, spec };
  },
};
const remover = (op: "remove_widget" | "remove_layer" | "remove_dynamic_view", what: string, extra = ""): MutateTool => ({
  kind: "mutate",
  name: op,
  description: `Remove a ${what} by id (from get_dashboard).${extra}`,
  args: idArgs,
  toOp(args) {
    return { op, id: idArgs.parse(args).id };
  },
});

export const MUTATE_TOOLS: readonly MutateTool[] = [
  addWidget,
  editWidget,
  renameWidget,
  changeWidgetType,
  setLayout,
  addHeatmapLayer,
  editHeatmapLayer,
  makeHeatmapLayer,
  addPointLayer,
  editPointLayer,
  addClassBreakLayer,
  editClassBreakLayer,
  addTrackLayer,
  editTrackLayer,
  setLayerVisibility,
  patch,
  applyFilter,
  clearFilter,
  addDynamicView,
  remover("remove_widget", "widget", " Removing a saved widget may need the user's confirmation."),
  remover("remove_layer", "layer"),
  remover("remove_dynamic_view", "dynamic view", " Widgets and layers using it are pointed at its table when their columns fit, otherwise removed. Removing a saved dynamic view may need the user's confirmation."),
];
