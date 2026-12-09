// Phase 160 (ZOOM-V24-02/03): exact layer extent SQL, parser and runner (unit level, injected Kinetica).
import { describe, it, expect, vi } from "vitest";
import { buildLayerExtentSql, parseLayerExtent, runLayerExtent } from "../src/lib/layerExtent";

const principal = { user: { username: "dee", credentialType: "password", creds: { username: "dee", password: "x" } } } as never;

const LATLON_SQL =
  'SELECT MIN("lon"), MAX("lon"), MIN("lat"), MAX("lat"), COUNT(*) FROM demo.nyctaxi ' +
  'WHERE "lon" BETWEEN -180 AND 180 AND "lat" BETWEEN -90 AND 90 AND NOT ("lon" = 0 AND "lat" = 0)';
const GEOM_SQL =
  'SELECT MIN(ST_XMIN("WKT")), MAX(ST_XMAX("WKT")), MIN(ST_YMIN("WKT")), MAX(ST_YMAX("WKT")), COUNT(*) FROM ki_home.us_states ' +
  'WHERE "WKT" IS NOT NULL AND ST_XMIN("WKT") >= -180 AND ST_XMAX("WKT") <= 180 AND ST_YMIN("WKT") >= -90 AND ST_YMAX("WKT") <= 90 ' +
  'AND NOT (ST_XMIN("WKT") = 0 AND ST_XMAX("WKT") = 0 AND ST_YMIN("WKT") = 0 AND ST_YMAX("WKT") = 0)';

const okEnc = { column_1: [-74.1], column_2: [-73.7], column_3: [40.5], column_4: [40.9], column_5: [10] };

describe("buildLayerExtentSql", () => {
  it("LEXT-SQL-1: lat/lon exact MIN/MAX with the validity WHERE", () => {
    expect(buildLayerExtentSql({ from: "demo.nyctaxi", mode: "latlon", lon: "lon", lat: "lat" })).toBe(LATLON_SQL);
  });
  it("LEXT-SQL-2: geometry bbox-of-geometries with null / range / all-zero exclusion", () => {
    expect(buildLayerExtentSql({ from: "ki_home.us_states", mode: "geom", geom: "WKT" })).toBe(GEOM_SQL);
  });
  it("LEXT-SQL-3: exact, never percentiles", () => {
    expect(buildLayerExtentSql({ from: "a.b", mode: "latlon", lon: "x", lat: "y" })).not.toContain("PERCENTILE");
    expect(buildLayerExtentSql({ from: "a.b", mode: "geom", geom: "g" })).not.toContain("PERCENTILE");
  });
});

describe("parseLayerExtent", () => {
  it("LEXT-PARSE-1: reads the four bounds and the count", () => {
    expect(parseLayerExtent({ column_1: [-121.91], column_2: [0.084], column_3: [-0.145], column_4: [73.99], column_5: [491043] })).toEqual({
      bounds: { minLon: -121.91, maxLon: 0.084, minLat: -0.145, maxLat: 73.99 },
      count: 491043,
    });
  });
  it("LEXT-PARSE-2: no rows -> bounds null, count 0", () => {
    expect(parseLayerExtent({ column_1: [null], column_2: [null], column_3: [null], column_4: [null], column_5: [0] })).toEqual({ bounds: null, count: 0 });
    expect(parseLayerExtent({ column_1: [1], column_2: [2], column_3: [3], column_4: [4], column_5: [0] })).toEqual({ bounds: null, count: 0 });
  });
  it("LEXT-PARSE-3: clamps to valid lon/lat", () => {
    expect(parseLayerExtent({ column_1: [-181.5], column_2: [190], column_3: [-95], column_4: [91], column_5: [3] })).toEqual({
      bounds: { minLon: -180, maxLon: 180, minLat: -90, maxLat: 90 },
      count: 3,
    });
  });
  it("LEXT-PARSE-4: garbage -> bounds null, count 0; min > max -> bounds null", () => {
    for (const bad of [
      null,
      undefined,
      "x",
      {},
      { column_1: ["-74"], column_2: ["-73"], column_3: ["40"], column_4: ["41"], column_5: ["3"] },
      { column_1: [NaN], column_2: [NaN], column_3: [NaN], column_4: [NaN], column_5: [NaN] },
      { column_1: [-74], column_2: [-73] },
    ]) {
      expect(parseLayerExtent(bad)).toEqual({ bounds: null, count: 0 });
    }
    expect(parseLayerExtent({ column_1: [10], column_2: [5], column_3: [40], column_4: [41], column_5: [2] }).bounds).toBeNull();
  });
});

describe("runLayerExtent", () => {
  const rejectOnAbort = vi.fn((_p: unknown, _s: string, o: { signal?: AbortSignal }) =>
    new Promise((_res, rej) => {
      o.signal!.addEventListener("abort", () => rej(new Error("aborted")), { once: true });
    }));

  it("LEXT-RUN-1: ok answer, tagged, as the user, no cancel", async () => {
    const sql = vi.fn(async () => okEnc);
    const cancel = vi.fn(async () => ({ cancelled: [] }));
    const out = await runLayerExtent(principal, "SELECT 1", {
      sql: sql as never, cancel, signal: new AbortController().signal, timeoutMs: 50, tag: "ext-abc",
    });
    expect(out).toEqual({ kind: "ok", bounds: { minLon: -74.1, maxLon: -73.7, minLat: 40.5, maxLat: 40.9 }, count: 10 });
    expect(sql).toHaveBeenCalledTimes(1);
    const call = sql.mock.calls[0] as unknown as [unknown, string, Record<string, unknown>];
    expect(call[0]).toBe(principal);
    expect(call[1]).toBe("SELECT 1");
    expect(call[2]).toMatchObject({ route: "POST /api/map/layer-extent", op: "SQL", tag: "ext-abc" });
    expect(call[2].signal).toBeInstanceOf(AbortSignal);
    expect(cancel).not.toHaveBeenCalled();
  });

  it("LEXT-RUN-2: timeout -> kind timeout and the tagged job is cancelled", async () => {
    const cancel = vi.fn(async () => ({ cancelled: [] }));
    const out = await runLayerExtent(principal, "SELECT 1", {
      sql: rejectOnAbort as never, cancel, signal: new AbortController().signal, timeoutMs: 20, tag: "ext-abc",
    });
    expect(out).toEqual({ kind: "timeout" });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith(principal, "ext-abc");
  });

  it("LEXT-RUN-3: caller abort (client gone) -> kind aborted and the job is cancelled", async () => {
    const cancel = vi.fn(async () => ({ cancelled: [] }));
    const ac = new AbortController();
    const p = runLayerExtent(principal, "SELECT 1", { sql: rejectOnAbort as never, cancel, signal: ac.signal, timeoutMs: 5000, tag: "ext-abc" });
    ac.abort();
    expect(await p).toEqual({ kind: "aborted" });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith(principal, "ext-abc");
  });

  it("LEXT-RUN-4: a Kinetica error (not aborted) is rethrown and nothing is cancelled", async () => {
    const boom = new Error("boom");
    const cancel = vi.fn(async () => ({ cancelled: [] }));
    await expect(
      runLayerExtent(principal, "SELECT 1", {
        sql: (async () => { throw boom; }) as never, cancel, signal: new AbortController().signal, timeoutMs: 5000, tag: "ext-abc",
      }),
    ).rejects.toBe(boom);
    expect(cancel).not.toHaveBeenCalled();
  });
});
