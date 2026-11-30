import { describe, it, expect } from "vitest";
import {
  AI_CB_COUNT_DEFAULT, AI_CB_COUNT_MAX, AI_CB_DEFAULT_THEME, AI_CB_STAMPED_REASON, AI_CB_THEMES, AI_LAYER_RENDER_MODES, aiLayerKindWord,
  AI_HEATMAP_RAMPS, isAiNumericColumnType, isAiTemporalColumnType, layersOfMap, resolveHeatmapHost, validateAiLayerPatch, validateAiWidgetConfig,
} from "./aiCatalog";
import { AI_PALETTE_NAMES } from "./actionAllowList";
import { aiLayerCbSuffix, aiLayerTrackSuffix } from "./aiCatalog";

const BAR = { metric: "fare_amount", aggregation: "sum", groupByColumn: "vendor_id" };

const TL = { timeColumn: "pickup_datetime", metric: "fare_amount", aggregation: "sum" };

describe("aiCatalog timeline", () => {
  it("TL-CAT-1 valid timeline config (required + optional keys)", () => {
    expect(validateAiWidgetConfig("timeline", TL)).toEqual({ valid: true });
    expect(validateAiWidgetConfig("timeline", { ...TL, color: "teal", showLegend: false, yFieldLabel: "Fares", tableId: 3 })).toEqual({ valid: true });
  });
  it("TL-CAT-2 missing required fields", () => {
    const r = validateAiWidgetConfig("timeline", { metric: "fare_amount" });
    expect(r.valid).toBe(false);
    if (!r.valid) {
      expect(r.reasons).toContain("missing required field timeColumn");
      expect(r.reasons).toContain("missing required field aggregation");
    }
  });
  it.each(["groupByColumn", "limit", "sortDir", "timeCol", "metrics", "maxIntervals", "customWhere", "sql"])("TL-CAT-3 rejects key %s", (k) => {
    const r = validateAiWidgetConfig("timeline", { ...TL, [k]: "x" });
    expect(r.valid).toBe(false);
    if (!r.valid) expect(r.reasons.join()).toContain(k);
  });
  it("TL-CAT-4 bad values are rejected without echoing them", () => {
    for (const bad of [{ timeColumn: "a b" }, { color: "#ff0000" }, { aggregation: "median" }]) {
      const r = validateAiWidgetConfig("timeline", { ...TL, ...bad });
      expect(r.valid).toBe(false);
      if (!r.valid) {
        expect(r.reasons).toEqual([`invalid value for ${Object.keys(bad)[0]}`]);
        expect(r.reasons.join()).not.toContain(Object.values(bad)[0]);
      }
    }
  });
  it("TL-CAT-5 isAiTemporalColumnType", () => {
    for (const t of ["timestamp", "DATE", "time", "datetime", "Timestamp(3)"]) expect(isAiTemporalColumnType(t)).toBe(true);
    for (const t of ["bigint", "long", "string(char16)", "float", "int(int8)"]) expect(isAiTemporalColumnType(t)).toBe(false);
    expect(isAiTemporalColumnType(undefined)).toBeUndefined();
  });
});

describe("aiCatalog", () => {
  it("CAT-1 positive control", () => {
    expect(validateAiWidgetConfig("bar", {
      ...BAR, sortDir: "DESC", limit: 10, color: "violet", showLegend: true, xAxisLabel: "Vendor", tableId: 3,
    }).valid).toBe(true);
  });
  it.each(["sql", "customWhere", "table", "drillDownColumn", "drillDownColumnType", "dynamicViewId", "metricId", "layout", "metricColumn", "tableRef"])(
    "CAT-2 rejects %s", (k) => {
      const r = validateAiWidgetConfig("bar", { ...BAR, [k]: "x" });
      expect(r.valid).toBe(false);
      if (!r.valid) expect(r.reasons.join()).toContain(k);
    });
  it("CAT-2 rejects __proto__ own key", () => {
    expect(validateAiWidgetConfig("bar", JSON.parse('{"metric":"a","aggregation":"sum","groupByColumn":"g","__proto__":1}')).valid).toBe(false);
  });
  it("CAT-3 required fields", () => {
    const r = validateAiWidgetConfig("bar", { metric: "a", aggregation: "sum" });
    expect(!r.valid && r.reasons).toContain("missing required field groupByColumn");
    expect(validateAiWidgetConfig("bignumber", { metric: "a", aggregation: "sum" }).valid).toBe(true);
    expect(validateAiWidgetConfig("records", {}).valid).toBe(true);
    expect(validateAiWidgetConfig("map", {}).valid).toBe(true);
  });
  it.each(["#ff0000", "ff0000", "FF3B82F6", "red", "rgb(1,2,3)", "var(--accent)", "Violet"])("CAT-4 rejects colour %s", (c) => {
    expect(validateAiWidgetConfig("bar", { ...BAR, color: c }).valid).toBe(false);
  });
  it("CAT-4 accepts violet", () => {
    expect(validateAiWidgetConfig("bar", { ...BAR, color: "violet" }).valid).toBe(true);
  });
  it("CAT-5 identifiers", () => {
    for (const m of ["a b", "x;DROP", "1abc", "a".repeat(129)]) {
      expect(validateAiWidgetConfig("bar", { ...BAR, metric: m }).valid).toBe(false);
    }
    for (const a of ["SUM) FROM x", "median"]) {
      const r = validateAiWidgetConfig("bar", { ...BAR, aggregation: a });
      expect(r.valid).toBe(false);
      if (!r.valid) expect(r.reasons.join()).not.toContain(a);
    }
  });
  it("CAT-6 heatmap patch", () => {
    expect(validateAiLayerPatch({ colormap: "viridis", blurRadius: 12, opacity: 0.5, valueColumn: "fare_amount", name: "Pickups", visible: true, reverseColormap: true }, "heatmap").valid).toBe(true);
    for (const p of [{ colormap: "cividis" }, { colormap: "turbo" }, { colormap: "#fff" }, { blurRadius: 0 }, { blurRadius: 33 }, { opacity: 1.5 },
      { spatialMode: "wkt" }, { table_id: 1 }, { POINTOPACITY: 1 }]) {
      expect(validateAiLayerPatch(p, "heatmap").valid).toBe(false);
    }
    expect(validateAiLayerPatch({ latColumn: "a" }, { renderMode: "heatmap", spatialMode: "latlon" }).valid).toBe(true);
    const w = validateAiLayerPatch({ spatialMode: "wkt" }, { renderMode: "heatmap", spatialMode: "latlon" });
    expect(!w.valid && w.reasons).toContain("wktColumn is required for spatialMode wkt");
  });
  it("CAT-7 non-heatmap", () => {
    expect(validateAiLayerPatch({ visible: false }, "raster").valid).toBe(true);
    const r = validateAiLayerPatch({ colormap: "viridis" }, "raster");
    expect(!r.valid && r.reasons).toContain("colormap doesn't apply to a point layer");
  });
  it("CAT-8 resolveHeatmapHost", () => {
    const m = (id: number) => ({ id, title: `M${id}` });
    expect(resolveHeatmapHost({ maps: [], layers: [], tableId: 1 })).toEqual({ kind: "add_map" });
    expect(resolveHeatmapHost({ maps: [m(5)], layers: [], tableId: 1 })).toEqual({ kind: "use", widgetId: 5 });
    expect(resolveHeatmapHost({ maps: [m(5), m(6)], layers: [{ id: 1, widgetId: 6, tableId: 1 }], tableId: 1 })).toEqual({ kind: "use", widgetId: 6 });
    expect(resolveHeatmapHost({ maps: [m(5), m(6)], layers: [], tableId: 1 })).toEqual({
      kind: "ask", options: [{ widgetId: 5, title: "M5" }, { widgetId: 6, title: "M6" }],
    });
    expect(resolveHeatmapHost({ maps: [m(5), m(6)], layers: [{ id: 1, widgetId: 5, tableId: 1 }, { id: 2, widgetId: 6, tableId: 1 }], tableId: 1 }).kind).toBe("ask");
  });
  it("CAT-9 layersOfMap", () => {
    const ls = [{ id: 1 }, { id: 2 }];
    expect(layersOfMap({}, ls)).toEqual(ls);
    expect(layersOfMap({ config: { includedLayerIds: [] } }, ls)).toEqual(ls);
    expect(layersOfMap({ config: { includedLayerIds: [2] } }, ls)).toEqual([{ id: 2 }]);
  });
  it("CAT-10 numeric types", () => {
    expect(isAiNumericColumnType("DOUBLE")).toBe(true);
    expect(isAiNumericColumnType("decimal(10,2)")).toBe(true);
    expect(isAiNumericColumnType("string")).toBe(false);
    expect(isAiNumericColumnType(undefined)).toBeUndefined();
  });
  it("CAT-11 vocabularies", () => {
    expect(AI_HEATMAP_RAMPS).toHaveLength(13);
    expect(AI_HEATMAP_RAMPS as readonly string[]).not.toContain("cividis");
    expect(AI_HEATMAP_RAMPS as readonly string[]).not.toContain("turbo");
    expect([...AI_PALETTE_NAMES]).toEqual(["violet", "sky", "teal", "amber", "pink", "lime"]);
  });
});

describe("Phase 139 dynamicViewId carve-out", () => {
  it("CATDV-1 tableId unchanged", () => {
    expect(validateAiWidgetConfig("bar", { ...BAR, tableId: 5 }).valid).toBe(true);
  });
  it("CATDV-2 valid dynamicViewId", () => {
    expect(validateAiWidgetConfig("bar", { dynamicViewId: -3, metric: "trips", aggregation: "sum", groupByColumn: "pickup_hour" }).valid).toBe(true);
  });
  it("CATDV-3 invalid dynamicViewId and snake_case still rejected", () => {
    for (const v of [0, "x"]) {
      const r = validateAiWidgetConfig("bar", { ...BAR, dynamicViewId: v });
      expect(r.valid).toBe(false);
      if (!r.valid) expect(r.reasons.join("|")).toContain("invalid value for dynamicViewId");
    }
    const r = validateAiWidgetConfig("bar", { ...BAR, dynamic_view_id: -3 });
    expect(r.valid).toBe(false);
    if (!r.valid) expect(r.reasons).toContain('config key "dynamic_view_id" is not allowed for bar');
  });
});

const reasons = (r: { valid: boolean; reasons?: string[] }) => (r.valid ? [] : r.reasons ?? []);
const RL = { renderMode: "raster", spatialMode: "latlon" };
const RT = { renderMode: "raster", spatialMode: "track" };
describe("Phase 153 layer kinds", () => {
  it("LAYER-CAT-1: aiLayerKindWord", () => {
    expect(aiLayerKindWord("heatmap", "latlon")).toBe("heatmap");
    expect(aiLayerKindWord("raster", "latlon")).toBe("point");
    expect(aiLayerKindWord("classbreak", "wkt")).toBe("class-break");
    expect(aiLayerKindWord("raster", "track")).toBe("track");
    expect(aiLayerKindWord("classbreak", "track")).toBe("track class-break");
    expect(aiLayerKindWord("contour", "latlon")).toBe("contour");
    expect(aiLayerKindWord(undefined, undefined)).toBe("unknown");
  });
  it("LAYER-CAT-2: per-kind restyle", () => {
    expect(validateAiLayerPatch({ colour: "amber", pointSize: 8, pointShape: "square", opacity: 0.6 }, "raster").valid).toBe(true);
    expect(reasons(validateAiLayerPatch({ colormap: "viridis" }, "raster"))).toEqual(["colormap doesn't apply to a point layer"]);
    expect(reasons(validateAiLayerPatch({ colour: "amber" }, "heatmap"))).toEqual(["colour doesn't apply to a heatmap layer"]);
    for (const rm of ["raster", "heatmap", "classbreak", "contour"]) {
      expect(validateAiLayerPatch({ visible: false }, rm).valid).toBe(true);
      expect(validateAiLayerPatch({ name: "X" }, rm).valid).toBe(true);
    }
  });
  it("LAYER-CAT-3: switching kinds", () => {
    expect(validateAiLayerPatch({ renderMode: "heatmap", colormap: "plasma" }, "raster").valid).toBe(true);
    expect(validateAiLayerPatch({ renderMode: "raster", colour: "teal" }, "heatmap").valid).toBe(true);
    expect(validateAiLayerPatch({ renderMode: "classbreak", classBreaks: { column: "fare_amount", method: "quantile", count: 5 } }, RL).valid).toBe(true);
    expect(reasons(validateAiLayerPatch({ renderMode: "classbreak" }, "raster"))).toContain("classBreaks.column is required to make a class-break layer");
  });
  it("LAYER-CAT-4: track", () => {
    expect(validateAiLayerPatch({ spatialMode: "track", track: { idColumn: "TRACKID" } }, RL).valid).toBe(true);
    expect(reasons(validateAiLayerPatch({ track: { lineWidth: 4 } }, RL))).toContain("track doesn't apply to a point layer");
    expect(reasons(validateAiLayerPatch({ renderMode: "heatmap" }, RT))).toContain("a track layer can't be a heatmap; send spatialMode latlon, wkt or wkb with its columns");
    expect(reasons(validateAiLayerPatch({ spatialMode: "latlon" }, RT))).toContain("latColumn and lonColumn are required for spatialMode latlon");
    expect(validateAiLayerPatch({ spatialMode: "latlon", latColumn: "a", lonColumn: "b" }, RT).valid).toBe(true);
    expect(reasons(validateAiLayerPatch({ pointSize: 6 }, RT))).toContain("pointSize doesn't apply to a track layer");
  });
  it("LAYER-CAT-5: stamp guard", () => {
    const stamped = { classBreaks: { column: "fare_amount", breaks: [{ min: 0, max: 5 }, { min: 5, max: 9 }] } };
    expect(reasons(validateAiLayerPatch(stamped, "classbreak"))).toEqual([AI_CB_STAMPED_REASON]);
    expect(validateAiLayerPatch(stamped, "classbreak", { allowServerStamped: true }).valid).toBe(true);
    expect(reasons(validateAiLayerPatch({ classBreaks: { column: "c", valsType: "numeric" } }, "classbreak"))).toEqual([AI_CB_STAMPED_REASON]);
  });
  it("LAYER-CAT-6: vocabulary bounds", () => {
    const cb = (x: Record<string, unknown>) => validateAiLayerPatch({ classBreaks: { column: "c", ...x } }, "classbreak").valid;
    expect(cb({ count: 1 })).toBe(false);
    expect(cb({ count: 11 })).toBe(false);
    expect(cb({ method: "jenks" })).toBe(false);
    expect(cb({ theme: "#ff0000" })).toBe(false);
    expect(cb({ theme: "Viridis" })).toBe(false);
    expect(cb({ theme: "Set2", count: 10 })).toBe(true);
    const st = (x: Record<string, unknown>) => validateAiLayerPatch(x, "raster").valid;
    expect(st({ pointSize: 0 })).toBe(false);
    expect(st({ pointSize: 21 })).toBe(false);
    expect(st({ pointShape: "star" })).toBe(false);
    expect(st({ colour: "#fff" })).toBe(false);
    const tr = (x: Record<string, unknown>) => validateAiLayerPatch({ track: x }, RT).valid;
    expect(tr({ lineWidth: 0 })).toBe(false);
    expect(tr({ headSize: 31 })).toBe(false);
  });
  it("LAYER-CAT-7: closed lists", () => {
    for (const t of AI_CB_THEMES) expect(t).not.toMatch(/^#|[0-9a-f]{6}/i);
    expect(AI_LAYER_RENDER_MODES as readonly string[]).not.toContain("contour");
    expect(AI_CB_COUNT_DEFAULT).toBe(5);
    expect(AI_CB_COUNT_MAX).toBe(10);
    expect(AI_CB_THEMES as readonly string[]).toContain(AI_CB_DEFAULT_THEME.numeric);
    expect(AI_CB_THEMES as readonly string[]).toContain(AI_CB_DEFAULT_THEME.categorical);
  });
});

describe("AICAT156: layer change-line suffixes shared by server change lines and web proposals", () => {
  it("AICAT156-1: class-break suffix names column, count, method words and theme; empty without a column", () => {
    expect(aiLayerCbSuffix({ column: "trip_distance", method: "quantile", count: 4, theme: "YlOrRd" })).toBe(" (colour by trip_distance: 4 quantile classes, theme YlOrRd)");
    expect(aiLayerCbSuffix({ column: "fare_amount" })).toBe(" (colour by fare_amount: 5 quantile classes)");
    expect(aiLayerCbSuffix({ column: "payment_type", method: "top_values", count: 3 })).toBe(" (colour by payment_type: 3 top values)");
    expect(aiLayerCbSuffix(undefined)).toBe("");
    expect(aiLayerCbSuffix({})).toBe("");
  });
  it("AICAT156-2: track suffix needs all four columns", () => {
    expect(aiLayerTrackSuffix({ xColumn: "X", yColumn: "Y", idColumn: "TRACKID", orderColumn: "TIMESTAMP" })).toBe(" (x X, y Y, tracks by TRACKID, ordered by TIMESTAMP)");
    expect(aiLayerTrackSuffix({ xColumn: "X", yColumn: "Y" })).toBe("");
    expect(aiLayerTrackSuffix(undefined)).toBe("");
  });
});
