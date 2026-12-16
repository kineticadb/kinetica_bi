// Phase 172 (NEAR-V26-02): nearest N SQL builder, result parser and runner (unit level, injected Kinetica).
import { describe, it, expect, vi } from "vitest";
import {
  buildNearestSql,
  isValidNearestLimit,
  parseNearestResult,
  runNearest,
  NEAREST_ALIASES,
} from "../src/lib/nearestQuery";

const principal = { user: { username: "dee", credentialType: "password", creds: { username: "dee", password: "x" } } } as never;

const LATLON_SQL =
  'SELECT *, ST_DISTANCE(ST_MAKEPOINT("lon", "lat"), ST_MAKEPOINT(-73.9855000, 40.7580000), 1) AS kbi_nn_dist, ' +
  '"lon" AS kbi_nn_x, "lat" AS kbi_nn_y FROM demo.nyctaxi ' +
  'WHERE "lon" IS NOT NULL AND "lat" IS NOT NULL ORDER BY kbi_nn_dist ASC LIMIT 10';
const WKT_SQL =
  'SELECT *, ST_DISTANCE("WKT", ST_MAKEPOINT(-95.0000000, 40.0000000), 1) AS kbi_nn_dist, ' +
  'ST_ASTEXT(ST_CLOSESTPOINT("WKT", ST_MAKEPOINT(-95.0000000, 40.0000000))) AS kbi_nn_pt FROM ki_home.us_states ' +
  'WHERE "WKT" IS NOT NULL ORDER BY kbi_nn_dist ASC LIMIT 5';

describe("buildNearestSql", () => {
  it("NN-SQL-1: lat/lon: sphere distance to the point, closest first, LIMIT n", () => {
    expect(
      buildNearestSql({ from: "demo.nyctaxi", mode: "latlon", lon: "lon", lat: "lat" }, { lon: -73.9855, lat: 40.758, limit: 10 }),
    ).toBe(LATLON_SQL);
  });

  it("NN-SQL-2: WKT: distance to the geometry plus its closest point", () => {
    expect(
      buildNearestSql({ from: "ki_home.us_states", mode: "geom", geom: "WKT" }, { lon: -95, lat: 40, limit: 5 }),
    ).toBe(WKT_SQL);
  });

  it("NN-SQL-3: FROM swap: the filter / dynamic view the layer reads is the source", () => {
    const sql = buildNearestSql(
      { from: "_kbi_filt_u1_d1_t7_s1", mode: "latlon", lon: "lon", lat: "lat" },
      { lon: 1, lat: 2, limit: 25 },
    );
    expect(sql).toContain(" FROM _kbi_filt_u1_d1_t7_s1 WHERE ");
    expect(sql.endsWith("LIMIT 25")).toBe(true);
  });

  it("NN-SQL-4: coordinates are written with 7 decimals (toFixed), never as given", () => {
    const sql = buildNearestSql({ from: "a.b", mode: "latlon", lon: "x", lat: "y" }, { lon: 1e-9, lat: -0.123456789, limit: 5 });
    expect(sql).toContain("ST_MAKEPOINT(0.0000000, -0.1234568)");
    expect(sql).not.toContain("e-");
  });

  it("NN-SQL-5: limit must be an integer 1..100", () => {
    const t = { from: "a.b", mode: "latlon", lon: "x", lat: "y" } as const;
    for (const limit of [1, 5, 50, 100]) expect(() => buildNearestSql(t, { lon: 0, lat: 0, limit })).not.toThrow();
    for (const limit of [0, -5, 101, 2.5, NaN, Infinity, "10" as unknown as number, null as unknown as number]) {
      expect(() => buildNearestSql(t, { lon: 0, lat: 0, limit })).toThrow();
    }
  });

  it("NN-SQL-6: non-finite or out-of-range coordinates are rejected", () => {
    const t = { from: "a.b", mode: "latlon", lon: "x", lat: "y" } as const;
    for (const [lon, lat] of [
      [NaN, 0],
      [0, Infinity],
      [180.5, 0],
      [0, -90.01],
      ["1; DROP TABLE t" as unknown as number, 0],
      [0, "40" as unknown as number],
    ]) {
      expect(() => buildNearestSql(t, { lon: lon as number, lat: lat as number, limit: 5 })).toThrow();
    }
  });

  it("NN-SQL-7: injection-shaped identifiers are rejected (columns and FROM)", () => {
    const p = { lon: 0, lat: 0, limit: 5 };
    expect(() => buildNearestSql({ from: "a.b", mode: "latlon", lon: 'lon" OR 1=1 --', lat: "y" }, p)).toThrow();
    expect(() => buildNearestSql({ from: "a.b", mode: "geom", geom: 'g"); DROP TABLE x; --' }, p)).toThrow();
    expect(() => buildNearestSql({ from: "a.b; DROP TABLE c", mode: "latlon", lon: "x", lat: "y" }, p)).toThrow();
    expect(() => buildNearestSql({ from: "a.b.c.d", mode: "latlon", lon: "x", lat: "y" }, p)).toThrow();
  });

  it("NN-SQL-8: isValidNearestLimit", () => {
    expect([5, 10, 25, 50, 100, 1, 77].every(isValidNearestLimit)).toBe(true);
    expect([0, 101, 2.5, "10", null, undefined, NaN].some((v) => isValidNearestLimit(v))).toBe(false);
  });
});

describe("parseNearestResult", () => {
  it("NN-PARSE-1: lat/lon rows: distance + point from the aliases; the aliases are not display fields", () => {
    const enc = {
      column_headers: ["id", "name", "lon", "lat", "kbi_nn_dist", "kbi_nn_x", "kbi_nn_y"],
      column_1: [7, 8],
      column_2: ["a", "b"],
      column_3: [-73.98, -73.97],
      column_4: [40.75, 40.76],
      column_5: [2.04, 120.6],
      column_6: [-73.98, -73.97],
      column_7: [40.75, 40.76],
    };
    expect(parseNearestResult(enc)).toEqual({
      columns: ["id", "name", "lon", "lat"],
      rows: [
        { distanceM: 2.04, lon: -73.98, lat: 40.75, fields: { id: 7, name: "a", lon: -73.98, lat: 40.75 } },
        { distanceM: 120.6, lon: -73.97, lat: 40.76, fields: { id: 8, name: "b", lon: -73.97, lat: 40.76 } },
      ],
    });
  });

  it("NN-PARSE-2: WKT rows take the closest point (any case of the alias header)", () => {
    const enc = {
      column_headers: ["NAME", "WKT", "KBI_NN_DIST", "KBI_NN_PT"],
      column_1: ["Missouri", "Kansas"],
      column_2: ["POLYGON(...)", "POLYGON(...)"],
      column_3: [0, 11300.5],
      column_4: ["POINT(-95 40)", "POINT (-94.995 39.898)"],
    };
    const out = parseNearestResult(enc);
    expect(out.columns).toEqual(["NAME", "WKT"]);
    expect(out.rows).toEqual([
      { distanceM: 0, lon: -95, lat: 40, fields: { NAME: "Missouri", WKT: "POLYGON(...)" } },
      { distanceM: 11300.5, lon: -94.995, lat: 39.898, fields: { NAME: "Kansas", WKT: "POLYGON(...)" } },
    ]);
  });

  it("NN-PARSE-3: no point -> lon/lat null; no distance -> row dropped; garbage -> empty", () => {
    const enc = {
      column_headers: ["n", "kbi_nn_dist", "kbi_nn_pt"],
      column_1: ["x", "y"],
      column_2: [5, null],
      column_3: ["GEOMETRYCOLLECTION EMPTY", "POINT(1 2)"],
    };
    expect(parseNearestResult(enc).rows).toEqual([{ distanceM: 5, lon: null, lat: null, fields: { n: "x" } }]);
    for (const bad of [null, undefined, "x", {}, { column_headers: "nope" }]) {
      expect(parseNearestResult(bad)).toEqual({ rows: [], columns: [] });
    }
  });

  it("NN-PARSE-4: alias names are reserved kbi_nn_* names", () => {
    expect(Object.values(NEAREST_ALIASES).every((a) => /^kbi_nn_[a-z]+$/.test(a))).toBe(true);
  });
});

describe("runNearest", () => {
  const rejectOnAbort = vi.fn((_p: unknown, _s: string, o: { signal?: AbortSignal }) =>
    new Promise((_res, rej) => {
      o.signal!.addEventListener("abort", () => rej(new Error("aborted")), { once: true });
    }));

  it("NN-RUN-1: ok answer, tagged, as the user, envelope limit = n, no cancel", async () => {
    const enc = { column_headers: ["a", "kbi_nn_dist", "kbi_nn_x", "kbi_nn_y"], column_1: [1], column_2: [3], column_3: [1], column_4: [2] };
    const sql = vi.fn(async () => enc);
    const cancel = vi.fn(async () => ({ cancelled: [] }));
    const out = await runNearest(principal, "SELECT 1", {
      sql: sql as never, cancel, signal: new AbortController().signal, timeoutMs: 50, tag: "nn-abc", limit: 25,
    });
    expect(out).toEqual({ kind: "ok", columns: ["a"], rows: [{ distanceM: 3, lon: 1, lat: 2, fields: { a: 1 } }] });
    const call = sql.mock.calls[0] as unknown as [unknown, string, Record<string, unknown>];
    expect(call[0]).toBe(principal);
    expect(call[2]).toMatchObject({ route: "POST /api/map/nearest", tag: "nn-abc", extra: { limit: 25 } });
    expect(call[2].signal).toBeInstanceOf(AbortSignal);
    expect(cancel).not.toHaveBeenCalled();
  });

  it("NN-RUN-2: timeout -> kind timeout and the tagged job is cancelled", async () => {
    const cancel = vi.fn(async () => ({ cancelled: [] }));
    const out = await runNearest(principal, "SELECT 1", {
      sql: rejectOnAbort as never, cancel, signal: new AbortController().signal, timeoutMs: 20, tag: "nn-abc", limit: 5,
    });
    expect(out).toEqual({ kind: "timeout" });
    expect(cancel).toHaveBeenCalledWith(principal, "nn-abc");
  });

  it("NN-RUN-3: client gone -> kind aborted and the job is cancelled", async () => {
    const cancel = vi.fn(async () => ({ cancelled: [] }));
    const ac = new AbortController();
    const p = runNearest(principal, "SELECT 1", { sql: rejectOnAbort as never, cancel, signal: ac.signal, timeoutMs: 5000, tag: "nn-abc", limit: 5 });
    ac.abort();
    expect(await p).toEqual({ kind: "aborted" });
    expect(cancel).toHaveBeenCalledWith(principal, "nn-abc");
  });

  it("NN-RUN-4: a Kinetica error is rethrown and nothing is cancelled", async () => {
    const boom = new Error("boom");
    const cancel = vi.fn(async () => ({ cancelled: [] }));
    await expect(
      runNearest(principal, "SELECT 1", {
        sql: (async () => { throw boom; }) as never, cancel, signal: new AbortController().signal, timeoutMs: 5000, tag: "nn-abc", limit: 5,
      }),
    ).rejects.toBe(boom);
    expect(cancel).not.toHaveBeenCalled();
  });
});
