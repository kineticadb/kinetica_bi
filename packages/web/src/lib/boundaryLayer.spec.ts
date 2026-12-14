/**
 * Phase 167 (boundaries layer): pure helpers — choropleth class config, WMS inputs (choropleth vs
 * outlines), labels, click toggle, own-selection exclusion, request key and form auto-picks.
 */
import { describe, it, expect } from "vitest";
import {
  isBoundaryLayer,
  boundaryHasPoints,
  boundaryCbConfig,
  BOUNDARY_OUTLINE_LINE,
  boundaryWmsInput,
  boundaryValueLabel,
  boundaryShapeMeasurement,
  excludeOwnBoundaryShapes,
  boundaryClickAction,
  boundaryRequestKey,
  boundaryPointsVizKey,
  pickBoundaryKeyColumn,
  guessLatLonColumns,
} from "./boundaryLayer";
import { toSpatialFilter } from "../api/client";
import type { Shape } from "../store/spatialFilterStore";
import type { MapWidgetConfig } from "./wmsUrlBuilder";

const wktCfg: MapWidgetConfig = {
  tableId: 9,
  spatialMode: "wkt",
  wktColumn: "WKT",
  renderMode: "boundary",
  tableRef: "ki_home.us_states",
  boundary: { keyColumn: "STUSPS", labelColumn: "NAME" },
};
const pts = { tableId: 2, lonColumn: "lon", latColumn: "lat", agg: "count" as const };

describe("BNDL-1: layer detection", () => {
  it("only wkt layers in boundary mode", () => {
    expect(isBoundaryLayer(wktCfg)).toBe(true);
    expect(isBoundaryLayer({ ...wktCfg, spatialMode: "latlon" })).toBe(false);
    expect(isBoundaryLayer({ ...wktCfg, renderMode: "raster" })).toBe(false);
    expect(isBoundaryLayer(undefined)).toBe(false);
  });
  it("points are usable only when complete", () => {
    expect(boundaryHasPoints(undefined)).toBe(false);
    expect(boundaryHasPoints({ keyColumn: "K" })).toBe(false);
    expect(boundaryHasPoints({ keyColumn: "K", points: pts })).toBe(true);
    expect(boundaryHasPoints({ keyColumn: "K", points: { ...pts, lonColumn: "" } })).toBe(false);
    expect(boundaryHasPoints({ keyColumn: "K", points: { ...pts, agg: "sum" } })).toBe(false);
    expect(boundaryHasPoints({ keyColumn: "K", points: { ...pts, agg: "sum", valueColumn: "fare" } })).toBe(true);
  });
});

describe("BNDL-2: class config", () => {
  it("[lo, hi) classes on b_value, last class includes max, polygon fill + line", () => {
    const cb = boundaryCbConfig({ breaks: [5, 100], min: 0, max: 490217 });
    expect(cb.attr).toBe("b_value");
    expect(cb.valsType).toBe("numeric");
    expect(cb.breaks.map((b) => [b.min, b.max])).toEqual([
      [0, 5],
      [5, 100],
      [100, 490218],
    ]);
    for (const b of cb.breaks) {
      expect(b.shapeFillColor).toMatch(/^[0-9A-F]{8}$/i);
      expect(b.shapeLineColor).toMatch(/^[0-9A-F]{8}$/i);
    }
  });
  it("167-04 UAT: a one-value integer class (count 0) is labelled \"0\", not \"0 – 1\"", () => {
    const cb = boundaryCbConfig({ breaks: [1, 10, 2000], min: 0, max: 490217, integerValues: true });
    expect(cb.breaks.map((b) => b.label)).toEqual(["0", "1 – 10", "10 – 2,000", "2,000 – 490,217"]);
    // non-integer values (e.g. averages) keep the range label
    expect(boundaryCbConfig({ breaks: [1], min: 0, max: 9 }).breaks[0].label).toBe("0 – 1");
  });
  it("no values → no classes", () => {
    expect(boundaryCbConfig({ breaks: [], min: null, max: null }).breaks).toEqual([]);
  });
});

describe("BNDL-3: WMS inputs", () => {
  it("choropleth: the boundary view + runtime classes", () => {
    const r = boundaryWmsInput(wktCfg, { viewName: "_kbi_bnd_v", breaks: [5], min: 0, max: 10, hasValue: true })!;
    expect(r.config.renderMode).toBe("boundary");
    expect(r.config.tableRef).toBe("_kbi_bnd_v");
    expect(JSON.parse(r.layerJsonFields.cb_config!).attr).toBe("b_value");
  });
  it("outlines only: raster polygons from b_wkt, no class config", () => {
    const r = boundaryWmsInput(wktCfg, { viewName: "_kbi_bnd_o", breaks: [], min: null, max: null, hasValue: false })!;
    expect(r.config.renderMode).toBe("raster");
    expect(r.config.wktColumn).toBe("b_wkt");
    expect(r.config.tableRef).toBe("_kbi_bnd_o");
    expect(r.config.shapeLineColor).toMatch(/^[0-9A-F]{8}$/i);
    expect(r.layerJsonFields.cb_config).toBeNull();
  });
  it("167-06 UAT: outlines ignore the layer's leftover default black line (invisible on dark maps)", () => {
    const r = boundaryWmsInput({ ...wktCfg, shapeLineColor: "FF000000", shapeLineWidth: 1 }, { viewName: "_kbi_bnd_o", breaks: [], min: null, max: null, hasValue: false })!;
    expect(r.config.shapeLineColor).toBe(BOUNDARY_OUTLINE_LINE);
    expect(BOUNDARY_OUTLINE_LINE).toBe("FF9AA0AA");
    expect(r.config.shapeLineWidth).toBe(2);
  });
  it("no view yet → null (draw nothing)", () => {
    expect(boundaryWmsInput(wktCfg, undefined)).toBeNull();
    expect(boundaryWmsInput(wktCfg, { viewName: "", breaks: [], min: null, max: null, hasValue: false })).toBeNull();
  });
});

describe("BNDL-4: labels", () => {
  it("value label + measurement", () => {
    expect(boundaryValueLabel({ keyColumn: "K", points: pts })).toBe("Count");
    expect(boundaryValueLabel({ keyColumn: "K", points: { ...pts, agg: "sum", valueColumn: "fare" } })).toBe("Sum of fare");
    expect(boundaryValueLabel({ keyColumn: "K" })).toBe("");
    expect(boundaryShapeMeasurement({ keyColumn: "K", points: pts }, 490217)).toBe(`${(490217).toLocaleString()} rows`);
    expect(boundaryShapeMeasurement({ keyColumn: "K", points: pts }, 1)).toBe("1 row");
    expect(boundaryShapeMeasurement({ keyColumn: "K", points: { ...pts, agg: "avg", valueColumn: "fare" } }, 12.5)).toBe("Average 12.5");
    expect(boundaryShapeMeasurement({ keyColumn: "K", points: { ...pts, agg: "avg", valueColumn: "fare" } }, null)).toBe("No data");
  });

  it("BOP-1: an outline-only pick is measured by the polygon's name (not the word Boundary)", () => {
    expect(boundaryShapeMeasurement({ keyColumn: "K" }, null, "Brooklyn")).toBe("Brooklyn");
    // No name back from the server: fall back to the layer kind.
    expect(boundaryShapeMeasurement({ keyColumn: "K" }, null, "")).toBe("Boundary");
    expect(boundaryShapeMeasurement({ keyColumn: "K" }, null)).toBe("Boundary");
    // With a value the name is NOT the measurement.
    expect(boundaryShapeMeasurement({ keyColumn: "K", points: pts }, 1, "Brooklyn")).toBe("1 row");
  });
});

const shape = (over: Partial<Shape>): Shape => ({
  id: "x",
  type: "boundary",
  wkt: "POLYGON((0 0,1 0,1 1,0 0))",
  label: "New York",
  measurement: "",
  addedAt: 0,
  ...over,
});

describe("BNDL-5: selections", () => {
  const ny = shape({ id: "a", boundaryLayerId: 4, boundary: { tableId: 9, wktColumn: "WKT", keyColumn: "NAME", key: "New York" } });
  const other = shape({ id: "b", boundaryLayerId: 5, boundary: { tableId: 9, wktColumn: "WKT", keyColumn: "NAME", key: "Ohio" } });
  const lasso = shape({ id: "c", type: "lasso" });
  it("a boundary layer ignores its own picks only", () => {
    const all = [ny, other, lasso];
    expect(excludeOwnBoundaryShapes(all, 4)).toEqual([other, lasso]);
    expect(excludeOwnBoundaryShapes(all, 99)).toBe(all);
  });
  it("same key on the same layer → remove; else add", () => {
    expect(boundaryClickAction([ny, other], 4, "New York")).toEqual({ kind: "remove", id: "a" });
    expect(boundaryClickAction([ny, other], 4, "Ohio")).toEqual({ kind: "add" });
    expect(boundaryClickAction([ny, other], 5, "New York")).toEqual({ kind: "add" });
  });
  it("toSpatialFilter sends the reference, never the outline wkt", () => {
    expect(toSpatialFilter(ny)).toEqual({
      id: "a",
      wkt: "",
      boundary: { tableId: 9, wktColumn: "WKT", keyColumn: "NAME", key: "New York" },
    });
    expect(toSpatialFilter(lasso)).toEqual({ id: "c", wkt: lasso.wkt });
  });
});

describe("BNDL-6: request key + viz key", () => {
  it("changes with the points source view and settings", () => {
    const base = { tableId: 9, wktColumn: "WKT", keyColumn: "STUSPS", labelColumn: "NAME", points: pts, sourceViewName: "v1", sourceVersion: 0 };
    const k = boundaryRequestKey(base);
    expect(boundaryRequestKey({ ...base })).toBe(k);
    expect(boundaryRequestKey({ ...base, sourceViewName: "v2" })).not.toBe(k);
    expect(boundaryRequestKey({ ...base, points: undefined })).not.toBe(k);
    expect(boundaryRequestKey({ ...base, labelColumn: undefined })).not.toBe(k);
  });
  it("points source binds under its own viz key", () => {
    expect(boundaryPointsVizKey(12)).toBe("bp:12");
  });
});

describe("BNDL-7: form auto-picks", () => {
  it("key column prefers GEOID / ID / NAME-like columns, never the geometry", () => {
    expect(pickBoundaryKeyColumn([{ name: "WKT", type: "geometry" }, { name: "NAME", type: "char32" }, { name: "GEOID", type: "char2" }])).toBe("GEOID");
    expect(pickBoundaryKeyColumn([{ name: "WKT", type: "geometry" }, { name: "state_name", type: "string" }])).toBe("state_name");
    expect(pickBoundaryKeyColumn([{ name: "WKT", type: "geometry" }, { name: "zone_id", type: "int" }])).toBe("zone_id");
    expect(pickBoundaryKeyColumn([{ name: "WKT", type: "geometry" }])).toBeUndefined();
  });
  it("lat/lon by the shared name rule", () => {
    expect(guessLatLonColumns([{ name: "Latitude", type: "double" }, { name: "lng", type: "double" }])).toEqual({ lat: "Latitude", lon: "lng" });
    expect(guessLatLonColumns([{ name: "pickup_latitude", type: "double" }, { name: "pickup_longitude", type: "double" }])).toEqual({
      lat: "pickup_latitude",
      lon: "pickup_longitude",
    });
    expect(guessLatLonColumns([{ name: "a", type: "double" }])).toEqual({});
  });
});
