// Polish (live UAT 2026-12-15): timeline player follow-ups — pure helpers.

import { describe, it, expect } from "vitest";
import { snapBandToBuckets } from "./timelinePlayer";

describe("snapBandToBuckets (applied band on a category axis)", () => {
  const D = ["2024-01-01 00:00:00", "2024-01-03 00:00:00", "2024-01-07 00:00:00", "2024-01-09 00:00:00"];

  it("SNAP-1: exact bucket ends are kept", () => {
    expect(snapBandToBuckets(D, [D[1], D[2]])).toEqual([D[1], D[2]]);
  });

  it("SNAP-2: ends between buckets snap inward — first bucket ≥ start, last bucket ≤ end", () => {
    expect(snapBandToBuckets(D, ["2024-01-02", "2024-01-08 12:00:00"])).toEqual([D[1], D[2]]);
  });

  it("SNAP-3: a band wider than the data clamps to the first / last bucket", () => {
    expect(snapBandToBuckets(D, ["2023-01-01", "2025-01-01"])).toEqual([D[0], D[3]]);
  });

  it("SNAP-4: a single bucket inside the band → both ends on it", () => {
    expect(snapBandToBuckets(D, ["2024-01-02", "2024-01-04"])).toEqual([D[1], D[1]]);
  });

  it("SNAP-5: no bucket inside the band, no band, or no buckets → null", () => {
    expect(snapBandToBuckets(D, ["2024-01-04", "2024-01-06"])).toBeNull();
    expect(snapBandToBuckets(D, ["2025-01-01", "2025-02-01"])).toBeNull();
    expect(snapBandToBuckets(D, null)).toBeNull();
    expect(snapBandToBuckets([], [D[0], D[1]])).toBeNull();
  });
});
