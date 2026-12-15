import { describe, it, expect } from "vitest";
import { CORRIDOR_MAX_POINTS, CORRIDOR_MIN_POINTS, isValidCorridor } from "./corridorLine";
import { RADIUS_MAX_M, RADIUS_MIN_M } from "./radiusCircle";

// Phase 171: the corridor travels beside a shape's buffer-polygon wkt; the server only turns it
// into ST_DWITHIN(.., LINESTRING(..), w, 1) when this guard accepts it.
describe("corridorLine", () => {
  const ok = { coords: [[-74.006, 40.7128], [-73.9855, 40.758]] as [number, number][], widthM: 500 };

  it("CORR-SHARED-1: 2..200 points, width limits shared with the radius tool", () => {
    expect(CORRIDOR_MIN_POINTS).toBe(2);
    expect(CORRIDOR_MAX_POINTS).toBe(200);
    expect(isValidCorridor(ok)).toBe(true);
    expect(isValidCorridor({ ...ok, widthM: RADIUS_MIN_M })).toBe(true);
    expect(isValidCorridor({ ...ok, widthM: RADIUS_MAX_M })).toBe(true);
    expect(isValidCorridor({ coords: [[-180, -90], [180, 90]], widthM: 1 })).toBe(true);
    const many = Array.from({ length: 200 }, (_, i) => [i * 0.001, 0] as [number, number]);
    expect(isValidCorridor({ coords: many, widthM: 10 })).toBe(true);
  });

  it("CORR-SHARED-2: rejects non-objects, strings, non-finite, out-of-range and wrong-length input", () => {
    const bad: unknown[] = [
      undefined,
      null,
      "x",
      [],
      ok.coords,
      { coords: ok.coords },
      { widthM: 500 },
      { ...ok, widthM: "500" },
      { ...ok, widthM: NaN },
      { ...ok, widthM: Infinity },
      { ...ok, widthM: 0 },
      { ...ok, widthM: 0.5 },
      { ...ok, widthM: RADIUS_MAX_M + 1 },
      { ...ok, coords: [[0, 0]] },
      { ...ok, coords: Array.from({ length: 201 }, (_, i) => [i * 0.001, 0]) },
      { ...ok, coords: "LINESTRING(0 0, 1 1)" },
      { ...ok, coords: [[0, 0], ["1", 1]] },
      { ...ok, coords: [[0, 0], [1, "1"]] },
      { ...ok, coords: [[0, 0], [NaN, 1]] },
      { ...ok, coords: [[0, 0], [1, Infinity]] },
      { ...ok, coords: [[0, 0], [180.0001, 1]] },
      { ...ok, coords: [[0, 0], [1, -90.5]] },
      { ...ok, coords: [[0, 0], [1, 1, 1]] },
      { ...ok, coords: [[0, 0], [1]] },
      { ...ok, coords: [[0, 0], { 0: 1, 1: 1, length: 2 }] },
      { ...ok, coords: [[0, 0], null] },
    ];
    for (const b of bad) expect(isValidCorridor(b), JSON.stringify(b)).toBe(false);
  });
});
