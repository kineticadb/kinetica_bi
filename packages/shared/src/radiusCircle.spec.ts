import { describe, it, expect } from "vitest";
import { RADIUS_MIN_M, RADIUS_MAX_M, isValidRadiusCircle } from "./radiusCircle";

// Phase 158: the radius circle travels beside a shape's polygon wkt; the server
// only turns it into ST_DWITHIN when this guard accepts it.
describe("radiusCircle", () => {
  it("RAD-SHARED-1: limits are 1 m and 1000 km", () => {
    expect(RADIUS_MIN_M).toBe(1);
    expect(RADIUS_MAX_M).toBe(1_000_000);
  });

  it("RAD-SHARED-2: accepts finite in-range numbers, boundaries included", () => {
    expect(isValidRadiusCircle({ lon: -74.006, lat: 40.7128, radiusM: 500 })).toBe(true);
    expect(isValidRadiusCircle({ lon: 180, lat: -90, radiusM: 1 })).toBe(true);
    expect(isValidRadiusCircle({ lon: -180, lat: 90, radiusM: 1_000_000 })).toBe(true);
  });

  it("RAD-SHARED-3: rejects non-objects, strings, non-finite and out-of-range values", () => {
    const ok = { lon: -74, lat: 40, radiusM: 500 };
    const bad: unknown[] = [
      undefined,
      null,
      "x",
      [],
      { ...ok, lon: "-74" },
      { ...ok, radiusM: "500" },
      { ...ok, lon: NaN },
      { ...ok, lat: NaN },
      { ...ok, radiusM: NaN },
      { ...ok, lon: Infinity },
      { ...ok, lat: -Infinity },
      { ...ok, radiusM: Infinity },
      { ...ok, lon: 180.0001 },
      { ...ok, lat: -90.5 },
      { ...ok, radiusM: 0 },
      { ...ok, radiusM: -5 },
      { ...ok, radiusM: 0.5 },
      { ...ok, radiusM: 1_000_001 },
      { lon: -74, lat: 40 },
      { lat: 40, radiusM: 500 },
      { lon: -74, radiusM: 500 },
    ];
    for (const x of bad) {
      expect(isValidRadiusCircle(x), JSON.stringify(x) ?? String(x)).toBe(false);
    }
  });
});
