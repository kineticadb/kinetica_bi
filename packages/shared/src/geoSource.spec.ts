import { describe, it, expect } from "vitest";
import { geoJsonSource } from "./geoSource";

// Phase 165: one pure rule decides whether a records table can export GeoJSON
// (web: offer it; server: what to write).
describe("geoJsonSource", () => {
  it("GEO-SRC-1: NYC-taxi pickup_*/dropoff_* columns resolve to the pickup pair (first in schema order)", () => {
    const cols = {
      vendor_id: "string",
      pickup_longitude: "float",
      pickup_latitude: "float",
      dropoff_longitude: "float",
      dropoff_latitude: "float",
    };
    expect(geoJsonSource(cols)).toEqual({ kind: "latlon", lonCol: "pickup_longitude", latCol: "pickup_latitude" });
  });

  it("GEO-SRC-2: a wkt-typed column wins over lat/lon names", () => {
    const cols = { lat: "double", lon: "double", name: "string", shape: "string|wkt" };
    expect(geoJsonSource(cols)).toEqual({ kind: "wkt", col: "shape" });
  });

  it("GEO-SRC-3: a 'geometry' type (any case) is a wkt source; first such column wins", () => {
    expect(geoJsonSource({ a: "int", g1: "GEOMETRY", g2: "wkt" })).toEqual({ kind: "wkt", col: "g1" });
  });

  it("GEO-SRC-4: a target whose columns exist overrides the name/type rules", () => {
    const cols = { geom: "wkt", x_lon: "double", x_lat: "double", other_lng: "double", other_lat: "double" };
    expect(geoJsonSource(cols, { spatialMode: "latlon", lonCol: "other_lng", latCol: "other_lat" })).toEqual({
      kind: "latlon",
      lonCol: "other_lng",
      latCol: "other_lat",
    });
    expect(geoJsonSource({ a: "string", b: "string" }, { spatialMode: "wkt", spatialCol: "b" })).toEqual({ kind: "wkt", col: "b" });
  });

  it("GEO-SRC-5: a wkb target is ignored (falls through to the rules)", () => {
    const cols = { blob: "bytes", lat: "double", lon: "double" };
    expect(geoJsonSource(cols, { spatialMode: "wkb", spatialCol: "blob" })).toEqual({ kind: "latlon", lonCol: "lon", latCol: "lat" });
  });

  it("GEO-SRC-6: a target naming missing columns is ignored", () => {
    expect(geoJsonSource({ a: "int" }, { spatialMode: "wkt", spatialCol: "nope" })).toBeNull();
    expect(geoJsonSource({ lat: "double" }, { spatialMode: "latlon", lonCol: "lon", latCol: "lat" })).toBeNull();
  });

  it("GEO-SRC-7: lat/lon names are case-insensitive and accept lng/long/lon/longitude", () => {
    expect(geoJsonSource({ LAT: "double", LON: "double" })).toEqual({ kind: "latlon", lonCol: "LON", latCol: "LAT" });
    expect(geoJsonSource({ Start_Lat: "double", start_LNG: "double" })).toEqual({ kind: "latlon", lonCol: "start_LNG", latCol: "Start_Lat" });
    expect(geoJsonSource({ home_latitude: "double", home_long: "double" })).toEqual({ kind: "latlon", lonCol: "home_long", latCol: "home_latitude" });
  });

  it("GEO-SRC-8: prefixes must match", () => {
    expect(geoJsonSource({ pickup_lat: "double", dropoff_lon: "double" })).toBeNull();
  });

  it("GEO-SRC-9: nothing spatial -> null; empty columns, null target -> null", () => {
    expect(geoJsonSource({ id: "int", name: "string", amount: "double" })).toBeNull();
    expect(geoJsonSource({}, null)).toBeNull();
  });
});
