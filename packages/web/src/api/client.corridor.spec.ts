// Phase 171 (CORR-V26-03): the Shape -> SpatialFilter projection carries `corridor` only when present.
import { describe, it, expect } from "vitest";
import { toSpatialFilter } from "./client";

describe("toSpatialFilter — corridor (171)", () => {
  const corridor = { coords: [[-74.006, 40.7128], [-73.9855, 40.758]] as [number, number][], widthM: 500 };

  it("CORR-WIRE-1: a corridor shape sends id, wkt and corridor", () => {
    expect(toSpatialFilter({ id: "k", wkt: "POLYGON((0 0,1 0,1 1,0 0))", corridor })).toEqual({
      id: "k",
      wkt: "POLYGON((0 0,1 0,1 1,0 0))",
      corridor,
    });
  });

  it("CORR-WIRE-2: other shapes stay exactly { id, wkt } / { id, wkt, circle } (no corridor key)", () => {
    const plain = toSpatialFilter({ id: "b", wkt: "W" });
    expect(Object.keys(plain)).toEqual(["id", "wkt"]);
    const circle = { lon: 1, lat: 2, radiusM: 3 };
    const radius = toSpatialFilter({ id: "r", wkt: "W", circle });
    expect(Object.keys(radius)).toEqual(["id", "wkt", "circle"]);
    expect(radius).toEqual({ id: "r", wkt: "W", circle });
  });

  it("CORR-WIRE-3: extra Shape fields (label, measurement, drawnOnWidgetId) never cross the wire", () => {
    const shape = {
      id: "k",
      wkt: "W",
      corridor,
      label: "Corridor 500 m",
      measurement: "5 km",
      drawnOnWidgetId: 7,
    };
    expect(Object.keys(toSpatialFilter(shape))).toEqual(["id", "wkt", "corridor"]);
  });
});
