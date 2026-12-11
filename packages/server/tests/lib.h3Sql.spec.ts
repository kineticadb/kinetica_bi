/**
 * lib.h3Sql.spec.ts — Phase 166 (H3 hexagon layer) pure SQL builders + parsers.
 * SQL shapes mirror the cluster spike (2026-12-10): H3_XYTOCELL(lon, lat, res) grouped, H3_CELLTOBOUNDARY outside.
 */
import { describe, it, expect } from "vitest";
import {
  H3_MAX_CELLS,
  H3InputError,
  assertH3Resolution,
  isH3Agg,
  buildH3ViewSelect,
  buildH3CellCountSql,
  buildH3StatsSql,
  parseH3Stats,
  buildH3CellLookupSql,
  parseH3CellLookup,
  stepDownResolution,
  normalizeH3Breaks,
  logH3Breaks,
  H3_LOG_SPAN,
  buildH3ViewName,
  parseOwnH3ViewName,
  isOwnFilterViewForTable,
} from "../src/lib/h3Sql";

const base = { source: "demo.nyctaxi", lonCol: "pickup_longitude", latCol: "pickup_latitude", res: 7 };

describe("H3S-1: resolution + agg validation", () => {
  it("accepts integers 0..15", () => {
    expect(assertH3Resolution(0)).toBe(0);
    expect(assertH3Resolution(15)).toBe(15);
  });
  it("rejects out of range, fractional and non-numbers", () => {
    for (const bad of [-1, 16, 3.5, "7", null, undefined, Number.NaN]) {
      expect(() => assertH3Resolution(bad)).toThrow(H3InputError);
    }
  });
  it("knows the five aggregates", () => {
    for (const a of ["count", "sum", "avg", "min", "max"]) expect(isH3Agg(a)).toBe(true);
    for (const a of ["COUNT", "median", "", 1]) expect(isH3Agg(a)).toBe(false);
  });
  it("cap is 50,000 cells", () => {
    expect(H3_MAX_CELLS).toBe(50_000);
  });
});

describe("H3S-2: buildH3ViewSelect", () => {
  it("count: the spike-proven shape", () => {
    const sql = buildH3ViewSelect({ ...base, agg: "count" });
    expect(sql).toBe(
      "SELECT h3_cell, H3_CELLTOBOUNDARY(h3_cell) AS h3_wkt, h3_value FROM (" +
        "SELECT H3_XYTOCELL(pickup_longitude, pickup_latitude, 7) AS h3_cell, COUNT(*) AS h3_value " +
        "FROM demo.nyctaxi WHERE pickup_longitude IS NOT NULL AND pickup_latitude IS NOT NULL GROUP BY 1)",
    );
  });
  it("sum/avg/min/max aggregate the value column", () => {
    expect(buildH3ViewSelect({ ...base, agg: "sum", valueCol: "fare" })).toContain("SUM(fare) AS h3_value");
    expect(buildH3ViewSelect({ ...base, agg: "avg", valueCol: "fare" })).toContain("AVG(fare) AS h3_value");
    expect(buildH3ViewSelect({ ...base, agg: "min", valueCol: "fare" })).toContain("MIN(fare) AS h3_value");
    expect(buildH3ViewSelect({ ...base, agg: "max", valueCol: "fare" })).toContain("MAX(fare) AS h3_value");
  });
  it("a non-count aggregate requires a value column", () => {
    expect(() => buildH3ViewSelect({ ...base, agg: "sum" })).toThrow(H3InputError);
  });
  it("rejects unsafe identifiers anywhere", () => {
    expect(() => buildH3ViewSelect({ ...base, lonCol: "x; DROP TABLE t", agg: "count" })).toThrow();
    expect(() => buildH3ViewSelect({ ...base, source: "a.b.c d", agg: "count" })).toThrow();
    expect(() => buildH3ViewSelect({ ...base, agg: "sum", valueCol: "f)" })).toThrow();
  });
  it("accepts a bare (unqualified) filter view as the source", () => {
    expect(buildH3ViewSelect({ ...base, source: "_kbi_filt_ualice_d1_t2_sabcd1234", agg: "count" })).toContain(
      "FROM _kbi_filt_ualice_d1_t2_sabcd1234 WHERE",
    );
  });
});

describe("H3S-3: cell-count preflight + step-down", () => {
  it("counts grouped cells at the given resolution", () => {
    expect(buildH3CellCountSql({ ...base, res: 9 })).toBe(
      "SELECT COUNT(*) FROM (SELECT H3_XYTOCELL(pickup_longitude, pickup_latitude, 9) AS h3_cell " +
        "FROM demo.nyctaxi WHERE pickup_longitude IS NOT NULL AND pickup_latitude IS NOT NULL GROUP BY 1)",
    );
  });
  it("steps down at least one resolution, more when far over the cap (~7x cells per level)", () => {
    expect(stepDownResolution(9, 60_000)).toBe(8);
    expect(stepDownResolution(9, 50_000 * 49 + 1)).toBe(6);
    expect(stepDownResolution(1, 10_000_000)).toBe(0);
  });
});

describe("H3S-4: stats + breaks", () => {
  it("stats SQL reads the h3 view", () => {
    expect(buildH3StatsSql("_kbi_h3_ualice_t2_sabcd1234_r7_0badf00d")).toBe(
      "SELECT COUNT(*), MIN(h3_value), MAX(h3_value) FROM _kbi_h3_ualice_t2_sabcd1234_r7_0badf00d",
    );
  });
  it("parses count/min/max (strings tolerated), empty → nulls", () => {
    expect(parseH3Stats({ column_1: [43], column_2: [1], column_3: ["490768"] })).toEqual({
      count: 43,
      min: 1,
      max: 490768,
    });
    expect(parseH3Stats({ column_1: [0], column_2: [null], column_3: [null] })).toEqual({ count: 0, min: null, max: null });
  });
  it("normalizeH3Breaks keeps min < b <= max, sorted, deduped, at most 4 (5 classes)", () => {
    expect(normalizeH3Breaks([1, 1, 3, 3, 90], 1, 100)).toEqual([3, 90]);
    expect(normalizeH3Breaks([50, 10, 20, 30, 40, 45], 0, 100)).toEqual([10, 30, 40, 50]); // evenly spaced subset, ends kept
    expect(normalizeH3Breaks([5, 200], 0, 100)).toEqual([5]);
  });
  it("single-valued view → no breaks (one class)", () => {
    expect(normalizeH3Breaks([7, 7, 7, 7], 7, 7)).toEqual([]);
  });
});

describe("H3S-4b: log-scale breaks for values spanning orders of magnitude (166-04 UAT)", () => {
  it("counts 1..112,929 → decade breaks 10, 100, 1,000, 10,000 (quantiles collapsed to 3 classes live)", () => {
    expect(logH3Breaks(1, 112_929)).toEqual([10, 100, 1000, 10_000]);
  });
  it("rounds to 1/2/5 × 10^k and keeps min < b <= max", () => {
    expect(logH3Breaks(3, 2_000)).toEqual([10, 50, 200, 500]);
    expect(logH3Breaks(1, 100)).toEqual([2, 5, 20, 50]);
  });
  it("returns null when the span is too narrow or min <= 0 (caller keeps quantile breaks)", () => {
    expect(H3_LOG_SPAN).toBe(100);
    expect(logH3Breaks(5, 60)).toBeNull();
    expect(logH3Breaks(0, 100_000)).toBeNull();
    expect(logH3Breaks(-10, 100_000)).toBeNull();
  });
});

describe("H3S-5: cell lookup", () => {
  it("looks up the clicked cell by H3_XYTOCELL at the view's resolution", () => {
    expect(buildH3CellLookupSql({ view: "_kbi_h3_ualice_t2_sabcd1234_r7_0badf00d", lon: -73.98, lat: 40.75, res: 7 })).toBe(
      "SELECT h3_cell, h3_wkt, h3_value FROM _kbi_h3_ualice_t2_sabcd1234_r7_0badf00d " +
        "WHERE h3_cell = H3_XYTOCELL(-73.98, 40.75, 7) LIMIT 1",
    );
  });
  it("rejects non-finite / out-of-range click coordinates", () => {
    const view = "_kbi_h3_ualice_t2_sabcd1234_r7_0badf00d";
    expect(() => buildH3CellLookupSql({ view, lon: Number.NaN, lat: 0, res: 7 })).toThrow(H3InputError);
    expect(() => buildH3CellLookupSql({ view, lon: 0, lat: 91, res: 7 })).toThrow(H3InputError);
    expect(() => buildH3CellLookupSql({ view, lon: 181, lat: 0, res: 7 })).toThrow(H3InputError);
  });
  it("parses a hit; a miss is null", () => {
    expect(
      parseH3CellLookup({ column_1: ["608533827635118079"], column_2: ["POLYGON ((1 2, 3 4, 5 6, 1 2))"], column_3: [12] }),
    ).toEqual({ cell: "608533827635118079", wkt: "POLYGON ((1 2, 3 4, 5 6, 1 2))", value: 12 });
    expect(parseH3CellLookup({ column_1: [], column_2: [], column_3: [] })).toBeNull();
    expect(parseH3CellLookup(null)).toBeNull();
  });
});

describe("H3S-6: view naming + ownership", () => {
  const who = { username: "alice@corp.com", sid: "abcd1234ffff" };
  it("deterministic, scoped to user/session/table, carries the effective resolution", () => {
    const a = buildH3ViewName({ ...who, tableId: 2, source: "demo.nyctaxi", res: 7, agg: "count" });
    const b = buildH3ViewName({ ...who, tableId: 2, source: "demo.nyctaxi", res: 7, agg: "count" });
    expect(a).toBe(b);
    expect(a).toMatch(/^_kbi_h3_ualice_corp_com_t2_sabcd1234_r7_[0-9a-f]{8}$/);
    expect(buildH3ViewName({ ...who, tableId: 2, source: "demo.nyctaxi", res: 6, agg: "count" })).not.toBe(a);
    expect(buildH3ViewName({ ...who, tableId: 2, source: "demo.nyctaxi", res: 7, agg: "sum", valueCol: "fare" })).not.toBe(a);
    expect(buildH3ViewName({ ...who, tableId: 2, source: "_kbi_filt_x", res: 7, agg: "count" })).not.toBe(a);
  });
  it("parseOwnH3ViewName accepts only the caller's own names and returns the resolution", () => {
    const name = buildH3ViewName({ ...who, tableId: 2, source: "demo.nyctaxi", res: 7, agg: "count" });
    expect(parseOwnH3ViewName(name, who)).toEqual({ res: 7 });
    expect(parseOwnH3ViewName(name, { username: "bob", sid: who.sid })).toBeNull();
    expect(parseOwnH3ViewName(name, { username: who.username, sid: "ffff0000aaaa" })).toBeNull();
    expect(parseOwnH3ViewName("demo.nyctaxi", who)).toBeNull();
    expect(parseOwnH3ViewName(`${name}; DROP TABLE x`, who)).toBeNull();
  });
  it("isOwnFilterViewForTable: the caller's filter view for THIS table only", () => {
    expect(isOwnFilterViewForTable("_kbi_filt_ualice_corp_com_d5_t2_sabcd1234", { ...who, tableId: 2 })).toBe(true);
    expect(isOwnFilterViewForTable("_kbi_filt_ualice_corp_com_d5_t2_sabcd1234_c0badf00d", { ...who, tableId: 2 })).toBe(true);
    expect(isOwnFilterViewForTable("_kbi_filt_ualice_corp_com_d5_t3_sabcd1234", { ...who, tableId: 2 })).toBe(false);
    expect(isOwnFilterViewForTable("_kbi_filt_ubob_d5_t2_sabcd1234", { ...who, tableId: 2 })).toBe(false);
    expect(isOwnFilterViewForTable("_kbi_filt_ualice_corp_com_d5_dv9_sabcd1234", { ...who, tableId: 2 })).toBe(false);
    expect(isOwnFilterViewForTable("_kbi_filt_ualice_corp_com_d5_t2_sabcd1234_cXYZ", { ...who, tableId: 2 })).toBe(false);
  });
});
