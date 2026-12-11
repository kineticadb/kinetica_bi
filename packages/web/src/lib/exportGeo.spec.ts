import { describe, it, expect } from "vitest";
import { recordsGeoJsonSource } from "./exportGeo";
import type { TableDto } from "../api/client";

const t = (id: number, columns: Record<string, string>): TableDto => ({ id, name: "t", schema: "s", columns, created_at: "", updated_at: "" });

// Phase 165: the web decides whether a records widget offers GeoJSON with the shared geoJsonSource rule.
describe("recordsGeoJsonSource", () => {
  const tables = [t(7, { id: "int", lat: "double", lon: "double" }), t(8, { id: "int", shape: "string|wkt" }), t(9, { id: "int" })];

  it("EXPGEO-table: resolves from the widget's registered table columns", () => {
    expect(recordsGeoJsonSource({ tableId: 7 }, tables)).toEqual({ kind: "latlon", lonCol: "lon", latCol: "lat" });
    expect(recordsGeoJsonSource({ tableId: 8 }, tables)).toEqual({ kind: "wkt", col: "shape" });
  });

  it("EXPGEO-none: no spatial columns, unknown table, or no tableId -> null", () => {
    expect(recordsGeoJsonSource({ tableId: 9 }, tables)).toBeNull();
    expect(recordsGeoJsonSource({ tableId: 99 }, tables)).toBeNull();
    expect(recordsGeoJsonSource({ table: "s.t" }, tables)).toBeNull();
  });

  it("EXPGEO-dv: a dv-bound widget never offers GeoJSON, even if a tableId lingers", () => {
    expect(recordsGeoJsonSource({ dynamicViewId: 3 }, tables)).toBeNull();
    expect(recordsGeoJsonSource({ dynamicViewId: 3, tableId: 7 }, tables)).toBeNull();
  });
});
