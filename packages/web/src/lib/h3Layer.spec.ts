/**
 * Phase 166 (H3 hexagon layer): pure helpers — auto resolution by zoom, runtime class-break config,
 * WMS inputs for an h3 layer, labels, and the click-to-filter toggle decision.
 */
import { describe, it, expect } from "vitest";
import {
  H3_EDGE_KM,
  h3ResolutionForZoom,
  resolveH3Resolution,
  h3CbConfig,
  h3EdgeLabel,
  h3ValueLabel,
  h3ShapeMeasurement,
  isH3Layer,
  h3WmsInput,
  excludeOwnH3Shapes,
  h3ClickAction,
  h3RequestKey,
  wrapLon,
} from "./h3Layer";
import type { Shape } from "../store/spatialFilterStore";
import type { MapWidgetConfig } from "./wmsUrlBuilder";

describe("H3L-1: resolution by zoom", () => {
  it("edge table runs res 0..15 (H3 docs average edge lengths)", () => {
    expect(H3_EDGE_KM).toHaveLength(16);
    expect(H3_EDGE_KM[0]).toBeCloseTo(1107.71, 1);
    expect(H3_EDGE_KM[9]).toBeCloseTo(0.174, 3);
  });
  it("picks the resolution whose edge is ~28 px", () => {
    expect(h3ResolutionForZoom(10, 40.7)).toBe(6);
    expect(h3ResolutionForZoom(11, 40.7)).toBe(7);
    expect(h3ResolutionForZoom(12)).toBe(7);
    expect(h3ResolutionForZoom(14)).toBe(9);
  });
  it("auto is clamped to 3..10", () => {
    expect(h3ResolutionForZoom(2)).toBe(3);
    expect(h3ResolutionForZoom(19)).toBe(10);
  });
  it("a fixed resolution wins over auto", () => {
    expect(resolveH3Resolution({ agg: "count", resolution: 5 }, 14)).toBe(5);
    expect(resolveH3Resolution({ agg: "count", resolution: "auto" }, 14)).toBe(9);
    expect(resolveH3Resolution(undefined, 12)).toBe(7);
  });
});

describe("H3L-2: runtime class breaks → CbConfig", () => {
  it("one lo:hi range per class from min to just past max, h3_value numeric", () => {
    const cb = h3CbConfig({ breaks: [2, 5, 20, 60], min: 1, max: 100 });
    expect(cb.attr).toBe("h3_value");
    expect(cb.valsType).toBe("numeric");
    expect(cb.breaks.map((b) => [b.min, b.max])).toEqual([
      [1, 2],
      [2, 5],
      [5, 20],
      [20, 60],
      [60, 101],
    ]);
    for (const b of cb.breaks) {
      expect(b.color).toMatch(/^FF[0-9A-F]{6}$/);
      expect(b.shapeFillColor).toMatch(/^8C[0-9A-F]{6}$/);
      expect(b.shapeFillColor!.slice(2)).toBe(b.color.slice(2));
      // 166-04 live UAT: ~0.7 alpha edges overpowered the map; edges stay faint (~0.3)
      expect(b.shapeLineColor).toBe(`4D${b.color.slice(2)}`);
    }
    expect(new Set(cb.breaks.map((b) => b.color)).size).toBe(5);
    expect(cb.breaks.map((b) => b.label)).toEqual(["1 – 2", "2 – 5", "5 – 20", "20 – 60", "60 – 100"]);
  });
  it("single-valued view → one class", () => {
    const cb = h3CbConfig({ breaks: [], min: 3, max: 3 });
    expect(cb.breaks).toHaveLength(1);
    expect([cb.breaks[0].min, cb.breaks[0].max]).toEqual([3, 4]);
    expect(cb.breaks[0].label).toBe("3");
  });
  it("no cells → no breaks", () => {
    expect(h3CbConfig({ breaks: [], min: null, max: null }).breaks).toEqual([]);
  });
});

describe("H3L-3: labels", () => {
  it("edge label for the size picker", () => {
    expect(h3EdgeLabel(7)).toBe("~1.2 km");
    expect(h3EdgeLabel(9)).toBe("~174 m");
    expect(h3EdgeLabel(3)).toBe("~60 km");
  });
  it("value label for the legend title", () => {
    expect(h3ValueLabel({ agg: "count", resolution: "auto" })).toBe("Count");
    expect(h3ValueLabel({ agg: "sum", valueColumn: "fare", resolution: "auto" })).toBe("Sum of fare");
    expect(h3ValueLabel({ agg: "avg", valueColumn: "fare", resolution: "auto" })).toBe("Average of fare");
  });
  it("shape measurement", () => {
    expect(h3ShapeMeasurement({ agg: "count", resolution: "auto" }, 1234)).toBe("1,234 rows");
    expect(h3ShapeMeasurement({ agg: "count", resolution: "auto" }, 1)).toBe("1 row");
    expect(h3ShapeMeasurement({ agg: "avg", valueColumn: "fare", resolution: "auto" }, 12.3456)).toBe("Average 12.35");
    expect(h3ShapeMeasurement({ agg: "sum", valueColumn: "fare", resolution: "auto" }, null)).toBe("Hexagon");
  });
});

const h3Cfg = (o: Partial<MapWidgetConfig> = {}): MapWidgetConfig => ({
  tableId: 1,
  spatialMode: "latlon",
  lonColumn: "lon",
  latColumn: "lat",
  renderMode: "h3",
  h3: { agg: "count", resolution: "auto" },
  ...o,
});

describe("H3L-4: WMS input for an h3 layer", () => {
  it("isH3Layer only for latlon + renderMode h3", () => {
    expect(isH3Layer(h3Cfg())).toBe(true);
    expect(isH3Layer(h3Cfg({ spatialMode: "wkt" }))).toBe(false);
    expect(isH3Layer(h3Cfg({ renderMode: "raster" }))).toBe(false);
    expect(isH3Layer(undefined)).toBe(false);
  });
  it("swaps LAYERS to the h3 view and carries the runtime cb_config", () => {
    const out = h3WmsInput(h3Cfg({ tableRef: "demo.taxi" }), {
      viewName: "_kbi_h3_ua_t1_sabcdabcd_r7_0badf00d",
      breaks: [2],
      min: 1,
      max: 9,
    });
    expect(out!.config.tableRef).toBe("_kbi_h3_ua_t1_sabcdabcd_r7_0badf00d");
    expect(out!.config.renderMode).toBe("h3");
    const cb = JSON.parse(out!.layerJsonFields.cb_config!);
    expect(cb.attr).toBe("h3_value");
    expect(cb.breaks).toHaveLength(2);
    expect(out!.layerJsonFields.track_config).toBeNull();
  });
  it("no view ready → null (the layer renders nothing, no raw points)", () => {
    expect(h3WmsInput(h3Cfg(), undefined)).toBeNull();
    expect(h3WmsInput(h3Cfg(), { viewName: "", breaks: [], min: null, max: null })).toBeNull();
  });
});

const shape = (id: string, h3?: { layerId: number; cell: string }): Shape => ({
  id,
  type: h3 ? "h3" : "lasso",
  wkt: `POLYGON((${id}))`,
  label: id,
  measurement: "",
  addedAt: 0,
  ...(h3 ? { h3 } : {}),
});

describe("H3L-5: filter + click toggling", () => {
  it("an h3 layer ignores its own selected cells; other shapes stay", () => {
    const shapes = [shape("a"), shape("b", { layerId: 7, cell: "1" }), shape("c", { layerId: 8, cell: "2" })];
    expect(excludeOwnH3Shapes(shapes, 7).map((s) => s.id)).toEqual(["a", "c"]);
    expect(excludeOwnH3Shapes(shapes, 99)).toBe(shapes);
  });
  it("click toggles: same cell on the same layer → remove, else add", () => {
    const shapes = [shape("b", { layerId: 7, cell: "123" })];
    expect(h3ClickAction(shapes, 7, "123")).toEqual({ kind: "remove", id: "b" });
    expect(h3ClickAction(shapes, 8, "123")).toEqual({ kind: "add" });
    expect(h3ClickAction(shapes, 7, "456")).toEqual({ kind: "add" });
  });
  it("request key changes with source view, its version, resolution, agg and column", () => {
    const base = { tableId: 1, sourceViewName: undefined, sourceVersion: undefined, resolution: 7, agg: "count" as const };
    const k = h3RequestKey(base);
    expect(h3RequestKey({ ...base })).toBe(k);
    expect(h3RequestKey({ ...base, resolution: 8 })).not.toBe(k);
    expect(h3RequestKey({ ...base, sourceViewName: "_kbi_filt_x" })).not.toBe(k);
    expect(h3RequestKey({ ...base, sourceViewName: "_kbi_filt_x", sourceVersion: 2 })).not.toBe(
      h3RequestKey({ ...base, sourceViewName: "_kbi_filt_x", sourceVersion: 3 }),
    );
    expect(h3RequestKey({ ...base, agg: "sum", valueColumn: "fare" })).not.toBe(k);
  });
  it("wrapLon folds world-copy longitudes into [-180, 180]", () => {
    expect(wrapLon(-73.9)).toBeCloseTo(-73.9);
    expect(wrapLon(286.1)).toBeCloseTo(-73.9);
    expect(wrapLon(-433.9)).toBeCloseTo(-73.9);
  });
});
