// Polish (live UAT 2026-12-15): timeline player follow-ups — pure helpers.

import { describe, it, expect } from "vitest";
import { snapBandToBuckets, densifyBuckets, DENSIFY_MAX_BUCKETS, ownBandExcludedSourceId, isLonePoint } from "./timelinePlayer";
import type { TimelineIntervalKey } from "./timelineBin";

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

describe("densifyBuckets (player ON: even steps on sparse data)", () => {
  type Row = Record<string, number | string | null>;
  const rows = (labels: string[]): Row[] => labels.map((bucket, i) => ({ bucket, metric_0: i + 1 }));
  const labels = (out: Row[]) => out.map((r) => r.bucket);
  const dense = (labels0: string[], key: TimelineIntervalKey) => labels(densifyBuckets(rows(labels0), key, ["metric_0"]));

  it("DENSE-1: fills the missing buckets with null values; existing rows are kept as-is", () => {
    const input = rows(["2024-01-01 00:00:00", "2024-01-04 00:00:00"]);
    const out = densifyBuckets(input, "day", ["metric_0"]);
    expect(out).toEqual([
      { bucket: "2024-01-01 00:00:00", metric_0: 1 },
      { bucket: "2024-01-02 00:00:00", metric_0: null },
      { bucket: "2024-01-03 00:00:00", metric_0: null },
      { bucket: "2024-01-04 00:00:00", metric_0: 2 },
    ]);
    expect(out[0]).toBe(input[0]);
  });

  it("DENSE-2: every value key of a filler row is null (grouped series keys)", () => {
    const input: Row[] = [
      { bucket: "2024-01-01 00:00:00", A: 1, B: 2 },
      { bucket: "2024-01-03 00:00:00", A: 3, B: null },
    ];
    expect(densifyBuckets(input, "day", ["A", "B"])[1]).toEqual({ bucket: "2024-01-02 00:00:00", A: null, B: null });
  });

  it("DENSE-3: year steps by calendar year", () => {
    expect(dense(["2009-01-01 00:00:00", "2012-01-01 00:00:00"], "year"))
      .toEqual(["2009-01-01 00:00:00", "2010-01-01 00:00:00", "2011-01-01 00:00:00", "2012-01-01 00:00:00"]);
  });

  it("DENSE-4: quarter steps by 3 calendar months", () => {
    expect(dense(["2024-01-01 00:00:00", "2024-10-01 00:00:00"], "quarter"))
      .toEqual(["2024-01-01 00:00:00", "2024-04-01 00:00:00", "2024-07-01 00:00:00", "2024-10-01 00:00:00"]);
  });

  it("DENSE-5: month steps by calendar month (not a fixed 30.4 days), across a year end", () => {
    expect(dense(["2014-11-01 00:00:00", "2015-03-01 00:00:00"], "month")).toEqual([
      "2014-11-01 00:00:00", "2014-12-01 00:00:00", "2015-01-01 00:00:00", "2015-02-01 00:00:00", "2015-03-01 00:00:00",
    ]);
  });

  it("DENSE-6: month-end anchors clamp to the last day of shorter months (leap and non-leap February)", () => {
    expect(dense(["2024-01-31 00:00:00", "2024-03-31 00:00:00"], "month"))
      .toEqual(["2024-01-31 00:00:00", "2024-02-29 00:00:00", "2024-03-31 00:00:00"]);
    expect(dense(["2023-01-31 00:00:00", "2023-03-31 00:00:00"], "month"))
      .toEqual(["2023-01-31 00:00:00", "2023-02-28 00:00:00", "2023-03-31 00:00:00"]);
  });

  it("DENSE-7: a leap-day yearly anchor lands on Feb 28 in common years", () => {
    expect(dense(["2024-02-29 00:00:00", "2026-02-28 00:00:00"], "year"))
      .toEqual(["2024-02-29 00:00:00", "2025-02-28 00:00:00", "2026-02-28 00:00:00"]);
  });

  it("DENSE-8: week steps by 7 days", () => {
    expect(dense(["2024-01-01 00:00:00", "2024-01-22 00:00:00"], "week"))
      .toEqual(["2024-01-01 00:00:00", "2024-01-08 00:00:00", "2024-01-15 00:00:00", "2024-01-22 00:00:00"]);
  });

  it("DENSE-9: day crosses a leap February into March", () => {
    expect(dense(["2024-02-27 00:00:00", "2024-03-02 00:00:00"], "day")).toEqual([
      "2024-02-27 00:00:00", "2024-02-28 00:00:00", "2024-02-29 00:00:00", "2024-03-01 00:00:00", "2024-03-02 00:00:00",
    ]);
  });

  it("DENSE-10: sub-day intervals step by their fixed width", () => {
    expect(dense(["2024-01-01 00:00:00", "2024-01-02 00:00:00"], "12h"))
      .toEqual(["2024-01-01 00:00:00", "2024-01-01 12:00:00", "2024-01-02 00:00:00"]);
    expect(dense(["2024-01-01 18:00:00", "2024-01-02 06:00:00"], "6h"))
      .toEqual(["2024-01-01 18:00:00", "2024-01-02 00:00:00", "2024-01-02 06:00:00"]);
    expect(dense(["2024-01-01 23:00:00", "2024-01-02 01:00:00"], "hour"))
      .toEqual(["2024-01-01 23:00:00", "2024-01-02 00:00:00", "2024-01-02 01:00:00"]);
    expect(dense(["2024-01-01 00:00:00", "2024-01-01 01:00:00"], "30min"))
      .toEqual(["2024-01-01 00:00:00", "2024-01-01 00:30:00", "2024-01-01 01:00:00"]);
    expect(dense(["2024-01-01 00:00:00", "2024-01-01 00:45:00"], "15min"))
      .toEqual(["2024-01-01 00:00:00", "2024-01-01 00:15:00", "2024-01-01 00:30:00", "2024-01-01 00:45:00"]);
    expect(dense(["2024-01-01 00:55:00", "2024-01-01 01:05:00"], "5min"))
      .toEqual(["2024-01-01 00:55:00", "2024-01-01 01:00:00", "2024-01-01 01:05:00"]);
    expect(dense(["2024-12-31 23:59:00", "2025-01-01 00:01:00"], "minute"))
      .toEqual(["2024-12-31 23:59:00", "2025-01-01 00:00:00", "2025-01-01 00:01:00"]);
  });

  it("DENSE-11: filler labels keep the data's label shape (fractional seconds / date only)", () => {
    expect(dense(["2024-01-01 00:00:00.000", "2024-01-03 00:00:00.000"], "day"))
      .toEqual(["2024-01-01 00:00:00.000", "2024-01-02 00:00:00.000", "2024-01-03 00:00:00.000"]);
    expect(dense(["2024-01-01", "2024-01-03"], "day")).toEqual(["2024-01-01", "2024-01-02", "2024-01-03"]);
  });

  it("DENSE-12: returns the input unchanged (same array) when nothing is missing, < 2 rows, a label is unparseable, or a row is off the step grid", () => {
    const already = rows(["2024-01-01 00:00:00", "2024-01-02 00:00:00"]);
    expect(densifyBuckets(already, "day", ["metric_0"])).toBe(already);
    const one = rows(["2024-01-01 00:00:00"]);
    expect(densifyBuckets(one, "day", ["metric_0"])).toBe(one);
    const bad = rows(["2024-01-01 00:00:00", "not a date"]);
    expect(densifyBuckets(bad, "day", ["metric_0"])).toBe(bad);
    const offGrid = rows(["2024-01-01 00:00:00", "2024-01-02 06:00:00", "2024-01-04 00:00:00"]);
    expect(densifyBuckets(offGrid, "day", ["metric_0"])).toBe(offGrid);
  });

  it("DENSE-13: over the cap the input is returned unchanged", () => {
    expect(DENSIFY_MAX_BUCKETS).toBe(5000);
    // 10 days of minutes = 14,401 buckets > 5000.
    const wide = rows(["2024-01-01 00:00:00", "2024-01-11 00:00:00"]);
    expect(densifyBuckets(wide, "minute", ["metric_0"])).toBe(wide);
    // Exactly at the cap is filled: 4999 minutes apart = 5000 buckets.
    const atCap = rows(["2024-01-01 00:00:00", "2024-01-04 11:19:00"]);
    expect(densifyBuckets(atCap, "minute", ["metric_0"])).toHaveLength(5000);
  });
});

describe("ownBandExcludedSourceId (scope badge / reverse map follow the player's self-exclusion)", () => {
  it("OWNX-1: a timeline with Player controls ON → its own id; OFF / absent / other types → undefined", () => {
    expect(ownBandExcludedSourceId({ id: 7, type: "timeline", config: { playerControls: true } })).toBe(7);
    expect(ownBandExcludedSourceId({ id: 7, type: "timeline", config: { playerControls: false } })).toBeUndefined();
    expect(ownBandExcludedSourceId({ id: 7, type: "timeline", config: {} })).toBeUndefined();
    expect(ownBandExcludedSourceId({ id: 7, type: "bar", config: { playerControls: true } })).toBeUndefined();
    expect(ownBandExcludedSourceId({ id: 7, type: "timeline", config: undefined })).toBeUndefined();
  });
});

describe("isLonePoint (dot for a value with no drawable neighbour)", () => {
  const rows = [
    { bucket: "a", v: 1 }, { bucket: "b", v: null }, { bucket: "c", v: 3 }, { bucket: "d", v: null },
    { bucket: "e", v: 5 }, { bucket: "f", v: 6 },
  ];
  it("LONE-1: a value between two nulls is lone", () => expect(isLonePoint(rows, 2, "v")).toBe(true));
  it("LONE-2: a first/last value whose only neighbour is null is lone", () => expect(isLonePoint(rows, 0, "v")).toBe(true));
  it("LONE-3: a value with a non-null neighbour is not lone", () => {
    expect(isLonePoint(rows, 4, "v")).toBe(false);
    expect(isLonePoint(rows, 5, "v")).toBe(false);
  });
  it("LONE-4: a null value is never lone", () => expect(isLonePoint(rows, 1, "v")).toBe(false));
  it("LONE-5: a single-row series is lone", () => expect(isLonePoint([{ v: 1 }], 0, "v")).toBe(true));
});
