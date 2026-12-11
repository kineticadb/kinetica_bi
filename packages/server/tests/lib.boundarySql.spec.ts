/**
 * lib.boundarySql.spec.ts — Phase 167 (boundaries layer) pure SQL builders + parsers.
 * SQL shapes mirror the cluster spike (2026-12-10, ki_home.us_states x demo.nyctaxi):
 *   polygons LEFT JOIN (polygons JOIN points ON STXY_INTERSECTS(lon, lat, wkt) = 1 GROUP BY key)
 *   and the by-reference filter STXY_INTERSECTS(lon, lat, (SELECT wkt FROM polygons WHERE key = 'v')) = 1.
 */
import { describe, it, expect } from "vitest";
import {
  BoundaryInputError,
  isWktHostingType,
  buildBoundaryViewSelect,
  buildBoundaryCountSql,
  buildBoundaryValuesSql,
  parseBoundaryValues,
  boundaryBreaks,
  buildBoundaryLookupSql,
  parseBoundaryLookup,
  buildBoundaryViewName,
  parseOwnBoundaryViewName,
  resolveBoundaryRef,
  buildBoundaryRefPredicate,
} from "../src/lib/boundarySql";

const polys = { polygons: "ki_home.us_states", wktCol: "WKT", keyCol: "STUSPS", labelCol: "NAME" };

describe("BND-1: view select", () => {
  it("outline-only view: key, label and polygon, no value", () => {
    expect(buildBoundaryViewSelect(polys)).toBe(
      "SELECT p.STUSPS AS b_key, p.NAME AS b_label, p.WKT AS b_wkt FROM ki_home.us_states p",
    );
  });
  it("no label column → the key doubles as the label", () => {
    expect(buildBoundaryViewSelect({ ...polys, labelCol: undefined })).toBe(
      "SELECT p.STUSPS AS b_key, p.STUSPS AS b_label, p.WKT AS b_wkt FROM ki_home.us_states p",
    );
  });
  it("count of points per polygon (spike SQL), zero for empty polygons", () => {
    const sql = buildBoundaryViewSelect({
      ...polys,
      points: { source: "demo.nyctaxi", lonCol: "pickup_longitude", latCol: "pickup_latitude", agg: "count" },
    });
    expect(sql).toBe(
      "SELECT p.STUSPS AS b_key, p.NAME AS b_label, p.WKT AS b_wkt, COALESCE(a.b_value, 0) AS b_value " +
        "FROM ki_home.us_states p LEFT JOIN (SELECT s.STUSPS AS k, COUNT(*) AS b_value FROM ki_home.us_states s " +
        "JOIN demo.nyctaxi t ON STXY_INTERSECTS(t.pickup_longitude, t.pickup_latitude, s.WKT) = 1 GROUP BY s.STUSPS) a " +
        "ON a.k = p.STUSPS",
    );
  });
  it("sum/avg/min/max of a column keep NULL (no data) for empty polygons", () => {
    const sql = buildBoundaryViewSelect({
      ...polys,
      points: { source: "demo.nyctaxi", lonCol: "lon", latCol: "lat", agg: "avg", valueCol: "fare" },
    });
    expect(sql).toContain("a.b_value AS b_value FROM");
    expect(sql).not.toContain("COALESCE");
    expect(sql).toContain("AVG(t.fare) AS b_value");
  });
  it("rejects bad identifiers, a missing value column and unknown aggs", () => {
    const pts = { source: "demo.nyctaxi", lonCol: "lon", latCol: "lat", agg: "count" as const };
    expect(() => buildBoundaryViewSelect({ ...polys, keyCol: "a b" })).toThrow();
    expect(() => buildBoundaryViewSelect({ ...polys, polygons: "x; DROP TABLE y" })).toThrow();
    expect(() => buildBoundaryViewSelect({ ...polys, points: { ...pts, latCol: "lat)--" } })).toThrow();
    expect(() => buildBoundaryViewSelect({ ...polys, points: { ...pts, agg: "sum" } })).toThrow(BoundaryInputError);
    expect(() => buildBoundaryViewSelect({ ...polys, points: { ...pts, agg: "median" as never } })).toThrow(BoundaryInputError);
  });
});

describe("BND-2: wkt column types", () => {
  it("geometry and WKT-text columns host polygons; numbers do not", () => {
    for (const t of ["geometry", "wkt", "string", "varchar(256)", "char32", "text"]) expect({ t, ok: isWktHostingType(t) }).toEqual({ t, ok: true });
    for (const t of ["int", "double", "timestamp", "boolean"]) expect({ t, ok: isWktHostingType(t) }).toEqual({ t, ok: false });
  });
});

describe("BND-3: stats + breaks", () => {
  it("count / values SQL", () => {
    expect(buildBoundaryCountSql("_kbi_bnd_v")).toBe("SELECT COUNT(*) FROM _kbi_bnd_v");
    expect(buildBoundaryValuesSql("_kbi_bnd_v")).toBe("SELECT b_value FROM _kbi_bnd_v WHERE b_value IS NOT NULL LIMIT 100000");
    expect(() => buildBoundaryCountSql("x y")).toThrow();
  });
  it("parses numeric values, skipping junk", () => {
    expect(parseBoundaryValues({ column_1: [3, "4", null, "x", 1.5] })).toEqual([3, 4, 1.5]);
    expect(parseBoundaryValues(null)).toEqual([]);
  });
  it("empty → no classes; single value → one class", () => {
    expect(boundaryBreaks([])).toEqual({ min: null, max: null, breaks: [] });
    expect(boundaryBreaks([7, 7, 7])).toEqual({ min: 7, max: 7, breaks: [] });
  });
  it("zeros get their own class; a wide positive range gets log breaks", () => {
    const vals = [0, 0, 0, 0, 3, 40, 900, 12_000, 490_217];
    const r = boundaryBreaks(vals);
    expect(r.min).toBe(0);
    expect(r.max).toBe(490_217);
    expect(r.breaks[0]).toBe(3);
    expect(r.breaks.length).toBeLessThanOrEqual(4);
    expect(r.breaks.every((b, i) => i === 0 || b > r.breaks[i - 1])).toBe(true);
  });
  it("narrow range → quantile breaks inside (min, max]", () => {
    const vals = Array.from({ length: 50 }, (_, i) => 10 + i);
    const r = boundaryBreaks(vals);
    expect(r.breaks.length).toBe(4);
    expect(r.breaks.every((b) => b > 10 && b <= 59)).toBe(true);
  });
});

describe("BND-4: point lookup", () => {
  it("finds the polygon containing the click (value only when the view has one)", () => {
    expect(buildBoundaryLookupSql({ view: "_kbi_bnd_v", lon: -74, lat: 40.7, hasValue: true })).toBe(
      "SELECT b_key, b_label, b_wkt, b_value FROM _kbi_bnd_v WHERE STXY_INTERSECTS(-74, 40.7, b_wkt) = 1 LIMIT 1",
    );
    expect(buildBoundaryLookupSql({ view: "_kbi_bnd_v", lon: 1, lat: 2, hasValue: false })).toBe(
      "SELECT b_key, b_label, b_wkt FROM _kbi_bnd_v WHERE STXY_INTERSECTS(1, 2, b_wkt) = 1 LIMIT 1",
    );
  });
  it("rejects out-of-range / non-number coordinates", () => {
    for (const [lon, lat] of [[200, 0], [0, -91], ["1", 0], [Number.NaN, 0]] as Array<[unknown, unknown]>) {
      expect(() => buildBoundaryLookupSql({ view: "_kbi_bnd_v", lon: lon as number, lat: lat as number, hasValue: true })).toThrow(BoundaryInputError);
    }
  });
  it("parses a hit / a miss", () => {
    expect(parseBoundaryLookup({ column_1: ["NY"], column_2: ["New York"], column_3: ["POLYGON ((0 0, 1 0, 1 1, 0 0))"], column_4: [490217] }, true)).toEqual({
      key: "NY",
      label: "New York",
      wkt: "POLYGON ((0 0, 1 0, 1 1, 0 0))",
      value: 490217,
    });
    expect(parseBoundaryLookup({ column_1: [36], column_2: [null], column_3: ["POLYGON ((0 0, 1 0, 1 1, 0 0))"] }, false)).toEqual({
      key: "36",
      label: "36",
      wkt: "POLYGON ((0 0, 1 0, 1 1, 0 0))",
      value: null,
    });
    expect(parseBoundaryLookup({ column_1: [], column_2: [], column_3: [] }, true)).toBeNull();
  });
});

describe("BND-5: view naming + ownership", () => {
  const who = { username: "alice", sid: "0123456789abcdef" };
  it("deterministic name carrying user, table, session and value flag", () => {
    const a = buildBoundaryViewName({ ...who, tableId: 4, signature: "x", hasValue: true });
    expect(a).toMatch(/^_kbi_bnd_ualice_t4_s01234567_v_[0-9a-f]{8}$/);
    expect(buildBoundaryViewName({ ...who, tableId: 4, signature: "x", hasValue: true })).toBe(a);
    expect(buildBoundaryViewName({ ...who, tableId: 4, signature: "y", hasValue: true })).not.toBe(a);
    expect(buildBoundaryViewName({ ...who, tableId: 4, signature: "x", hasValue: false })).toMatch(/_o_[0-9a-f]{8}$/);
  });
  it("only the caller's own boundary views parse", () => {
    expect(parseOwnBoundaryViewName("_kbi_bnd_ualice_t4_s01234567_v_0badf00d", who)).toEqual({ hasValue: true });
    expect(parseOwnBoundaryViewName("_kbi_bnd_ualice_t4_s01234567_o_0badf00d", who)).toEqual({ hasValue: false });
    for (const bad of [
      "_kbi_bnd_ubob_t4_s01234567_v_0badf00d",
      "_kbi_bnd_ualice_t4_s99999999_v_0badf00d",
      "_kbi_h3_ualice_t4_s01234567_r7_0badf00d",
      "ki_home.us_states",
      42,
    ]) {
      expect(parseOwnBoundaryViewName(bad, who)).toBeNull();
    }
  });
});

describe("BND-6: boundary filter by reference", () => {
  const tables: Record<number, { name: string; schema: string; columns: Record<string, string> }> = {
    9: { name: "us_states", schema: "ki_home", columns: { WKT: "geometry", STUSPS: "char4", NAME: "char32", GEOID: "int", ALAND: "long" } },
  };
  const getTable = (id: number) => tables[id];

  it("resolves the polygon table on the server from tableId", () => {
    expect(resolveBoundaryRef({ tableId: 9, wktColumn: "WKT", keyColumn: "NAME", key: "New York" }, getTable)).toEqual({
      polygonTable: "ki_home.us_states",
      wktColumn: "WKT",
      keyColumn: "NAME",
      key: "New York",
      keyIsNumeric: false,
    });
  });
  it("rejects unknown tables / columns, non-polygon columns and malformed refs", () => {
    const good = { tableId: 9, wktColumn: "WKT", keyColumn: "NAME", key: "New York" };
    for (const bad of [
      null,
      "x",
      { ...good, tableId: 10 },
      { ...good, tableId: "9" },
      { ...good, wktColumn: "nope" },
      { ...good, wktColumn: "ALAND" },
      { ...good, keyColumn: "NAME; --" },
      { ...good, key: undefined },
      { ...good, key: "x".repeat(1025) },
      { ...good, keyColumn: "GEOID", key: "36 OR 1=1" },
    ]) {
      expect(() => resolveBoundaryRef(bad, getTable)).toThrow(BoundaryInputError);
    }
  });
  it("latlon target → STXY_INTERSECTS with a scalar subquery; quotes in the key are doubled", () => {
    const ref = resolveBoundaryRef({ tableId: 9, wktColumn: "WKT", keyColumn: "NAME", key: "O'Brien" }, getTable);
    expect(buildBoundaryRefPredicate(ref, { tableId: 1, spatialMode: "latlon", lonCol: "lon", latCol: "lat" })).toBe(
      "STXY_INTERSECTS(lon, lat, (SELECT WKT FROM ki_home.us_states WHERE NAME = 'O''Brien')) = 1",
    );
  });
  it("wkt target → ST_INTERSECTS; numeric key column → bare number", () => {
    const ref = resolveBoundaryRef({ tableId: 9, wktColumn: "WKT", keyColumn: "GEOID", key: "36" }, getTable);
    expect(ref.keyIsNumeric).toBe(true);
    expect(buildBoundaryRefPredicate(ref, { tableId: 2, spatialMode: "wkt", spatialCol: "geom" })).toBe(
      "ST_INTERSECTS(geom, (SELECT WKT FROM ki_home.us_states WHERE GEOID = 36)) = 1",
    );
  });
});
