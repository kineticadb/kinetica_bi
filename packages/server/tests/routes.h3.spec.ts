/**
 * routes.h3.spec.ts — Phase 166 supertest coverage for POST /api/h3/materialize + POST /api/h3/cell.
 * Harness copied from routes.layer-extent.spec.ts (hoisted openid-client mock, buildTestApp, createAdminSession).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const CLOCK_TOLERANCE = Symbol("mock.clock_tolerance");
  const client: Record<string | symbol, unknown> = {
    authorizationUrl: vi.fn().mockReturnValue("https://idp.example.com/authorize?mock=1"),
    callback: vi.fn(),
  };
  function Issuer(this: { metadata: unknown; Client: unknown }, _meta: unknown) {
    this.metadata = { issuer: "https://idp.example.com", jwks_uri: "https://idp.example.com/jwks" };
    this.Client = function (_clientMeta: unknown) {
      return client;
    };
  }
  (Issuer as unknown as { discover: ReturnType<typeof vi.fn> }).discover = vi.fn().mockResolvedValue({
    metadata: { issuer: "https://idp.example.com", jwks_uri: "https://idp.example.com/jwks" },
    Client: function (_clientMeta: unknown) {
      return client;
    },
  });
  class OPError extends Error {
    error: string;
    constructor(error: string) {
      super(error);
      this.name = "OPError";
      this.error = error;
    }
  }
  class RPError extends Error {
    constructor(msg: string) {
      super(msg);
      this.name = "RPError";
    }
  }
  return { CLOCK_TOLERANCE, client, Issuer, OPError, RPError };
});

vi.mock("openid-client", () => ({
  Issuer: mocks.Issuer,
  custom: { clock_tolerance: mocks.CLOCK_TOLERANCE },
  errors: { OPError: mocks.OPError, RPError: mocks.RPError },
}));

import { buildTestApp } from "./helpers/app";
import { createAdminSession } from "./helpers/db";
import { db, createDashboard, createTable } from "../src/db";
import { sanitizeForViewName } from "../src/lib/viewNaming";

const kineticaBody = (encoded: Record<string, unknown>) => ({
  status: "OK",
  message: "",
  data_type: "execute_sql_response",
  data_str: JSON.stringify({ json_encoded_response: JSON.stringify(encoded) }),
});
const ok = (encoded: Record<string, unknown>) => new Response(JSON.stringify(kineticaBody(encoded)), { status: 200 });

const seedFixture = () => {
  createDashboard("Test Dashboard", "");
  const tbl = createTable({
    name: "events",
    schema: "ki_home",
    columns: { id: "int", name: "string", lon: "double", lat: "double", fare: "double" },
  });
  return { tableId: tbl.id };
};

const cleanFixtures = () => {
  db.exec("DELETE FROM sessions");
  db.exec("DELETE FROM dashboard_table_views");
  db.exec("DELETE FROM dashboard_tables");
  db.exec("DELETE FROM tables");
  db.exec("DELETE FROM dashboards");
};

const statements = (fetchMock: ReturnType<typeof vi.fn>): string[] =>
  fetchMock.mock.calls
    .filter((c) => String(c[0]).includes("/execute/sql"))
    .map((c) => JSON.parse((c[1] as RequestInit).body as string).statement as string);

/** Kinetica stand-in: answers each statement kind; `cellsByRes` drives the preflight. */
const kineticaStub = (opts: {
  cellsByRes?: Record<number, number>;
  stats?: [number, number | null, number | null];
  quantile?: number[];
  lookup?: [unknown[], unknown[], unknown[]];
}) =>
  vi.fn((url: unknown, init?: RequestInit) => {
    const u = String(url);
    if (!u.includes("/execute/sql")) return Promise.resolve(new Response(JSON.stringify({ status: "OK", data_str: "{}" })));
    const stmt = JSON.parse(init!.body as string).statement as string;
    if (stmt.startsWith("SELECT COUNT(*) FROM (SELECT H3_XYTOCELL")) {
      const res = Number(/H3_XYTOCELL\([^,]+, [^,]+, (\d+)\)/.exec(stmt)![1]);
      return Promise.resolve(ok({ column_1: [opts.cellsByRes?.[res] ?? 10] }));
    }
    if (stmt.startsWith("SELECT COUNT(*), MIN(h3_value)")) {
      const [c, mn, mx] = opts.stats ?? [10, 1, 90];
      return Promise.resolve(ok({ column_1: [c], column_2: [mn], column_3: [mx] }));
    }
    if (stmt.includes("NTILE(")) {
      const q = opts.quantile ?? [1, 2, 5, 20, 60];
      return Promise.resolve(ok({ column_1: q.map((_, i) => i + 1), column_2: q }));
    }
    if (stmt.startsWith("SELECT h3_cell, h3_wkt, h3_value FROM")) {
      const [a, b, c] = opts.lookup ?? [[], [], []];
      return Promise.resolve(ok({ column_1: a, column_2: b, column_3: c }));
    }
    return Promise.resolve(ok({}));
  });

const adminName = () => sanitizeForViewName(process.env.APP_ADMIN_USERNAME || "admin");

describe("POST /api/h3/materialize + /api/h3/cell — AUTH_MODE=password", () => {
  beforeEach(() => {
    vi.stubEnv("AUTH_MODE", "password");
    cleanFixtures();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("H3R-1: count on the base table → own view, effective res, normalized quantile breaks", async () => {
    const fetchMock = kineticaStub({ stats: [10, 1, 90], quantile: [1, 2, 5, 20, 60] });
    vi.stubGlobal("fetch", fetchMock);
    const agent = await buildTestApp();
    const { tableId } = seedFixture();
    const { cookie, sid } = createAdminSession();
    const res = await agent
      .post("/api/h3/materialize")
      .set("Cookie", cookie)
      .send({ tableId, lonColumn: "lon", latColumn: "lat", resolution: 7, agg: "count" });
    expect(res.status).toBe(200);
    expect(res.body.viewName).toMatch(new RegExp(`^_kbi_h3_u${adminName()}_t${tableId}_s${sid.slice(0, 8)}_r7_[0-9a-f]{8}$`));
    expect(res.body).toMatchObject({ resolution: 7, cellCount: 10, min: 1, max: 90, breaks: [2, 5, 20, 60] });
    expect(typeof res.body.expiresAt).toBe("number");
    const ddl = statements(fetchMock).find((s) => s.startsWith("CREATE OR REPLACE MATERIALIZED VIEW"))!;
    expect(ddl).toContain(`CREATE OR REPLACE MATERIALIZED VIEW ${res.body.viewName} AS (SELECT h3_cell, H3_CELLTOBOUNDARY(h3_cell) AS h3_wkt`);
    expect(ddl).toContain("COUNT(*) AS h3_value FROM ki_home.events WHERE lon IS NOT NULL AND lat IS NOT NULL GROUP BY 1");
    expect(ddl).toContain("USING TABLE PROPERTIES (TTL = ");
    expect(statements(fetchMock).some((s) => s.includes(`NTILE(5) OVER (PARTITION BY 0 ORDER BY h3_value) AS bucket, h3_value FROM ${res.body.viewName}`))).toBe(true);
  });

  it("H3R-1b: values spanning >= 100x → log-scale breaks, no quantile query (166-04)", async () => {
    const fetchMock = kineticaStub({ stats: [490, 1, 112_929] });
    vi.stubGlobal("fetch", fetchMock);
    const agent = await buildTestApp();
    const { tableId } = seedFixture();
    const { cookie } = createAdminSession();
    const res = await agent
      .post("/api/h3/materialize")
      .set("Cookie", cookie)
      .send({ tableId, lonColumn: "lon", latColumn: "lat", resolution: 7, agg: "count" });
    expect(res.status).toBe(200);
    expect(res.body.breaks).toEqual([10, 100, 1000, 10_000]);
    expect(statements(fetchMock).some((s) => s.includes("NTILE("))).toBe(false);
  });

  it("H3R-2: over the 50k cell cap → resolution steps down before the view is built", async () => {
    const fetchMock = kineticaStub({ cellsByRes: { 9: 120_000, 8: 51_000, 7: 9_000 } });
    vi.stubGlobal("fetch", fetchMock);
    const agent = await buildTestApp();
    const { tableId } = seedFixture();
    const { cookie } = createAdminSession();
    const res = await agent
      .post("/api/h3/materialize")
      .set("Cookie", cookie)
      .send({ tableId, lonColumn: "lon", latColumn: "lat", resolution: 9, agg: "sum", valueColumn: "fare" });
    expect(res.status).toBe(200);
    expect(res.body.resolution).toBe(7);
    expect(res.body.viewName).toMatch(/_r7_[0-9a-f]{8}$/);
    const ddl = statements(fetchMock).find((s) => s.startsWith("CREATE OR REPLACE MATERIALIZED VIEW"))!;
    expect(ddl).toContain("H3_XYTOCELL(lon, lat, 7) AS h3_cell, SUM(fare) AS h3_value");
  });

  it("H3R-3: single-valued view → no quantile query, one class", async () => {
    const fetchMock = kineticaStub({ stats: [4, 3, 3] });
    vi.stubGlobal("fetch", fetchMock);
    const agent = await buildTestApp();
    const { tableId } = seedFixture();
    const { cookie } = createAdminSession();
    const res = await agent
      .post("/api/h3/materialize")
      .set("Cookie", cookie)
      .send({ tableId, lonColumn: "lon", latColumn: "lat", resolution: 5, agg: "count" });
    expect(res.status).toBe(200);
    expect(res.body.breaks).toEqual([]);
    expect(statements(fetchMock).some((s) => s.includes("NTILE("))).toBe(false);
  });

  it("H3R-4: the caller's own filter view for this table is used as the source; anything else is refused", async () => {
    const fetchMock = kineticaStub({});
    vi.stubGlobal("fetch", fetchMock);
    const agent = await buildTestApp();
    const { tableId } = seedFixture();
    const { cookie, sid } = createAdminSession();
    const own = `_kbi_filt_u${adminName()}_d1_t${tableId}_s${sid.slice(0, 8)}_c0badf00d`;
    const okRes = await agent
      .post("/api/h3/materialize")
      .set("Cookie", cookie)
      .send({ tableId, sourceViewName: own, lonColumn: "lon", latColumn: "lat", resolution: 7, agg: "count" });
    expect(okRes.status).toBe(200);
    expect(statements(fetchMock).find((s) => s.startsWith("CREATE OR REPLACE"))).toContain(`FROM ${own} WHERE`);

    for (const bad of [
      `_kbi_filt_uintruder_d1_t${tableId}_s${sid.slice(0, 8)}`,
      `_kbi_filt_u${adminName()}_d1_t${tableId + 1}_s${sid.slice(0, 8)}`,
      "ki_home.other_table",
    ]) {
      const r = await agent
        .post("/api/h3/materialize")
        .set("Cookie", cookie)
        .send({ tableId, sourceViewName: bad, lonColumn: "lon", latColumn: "lat", resolution: 7, agg: "count" });
      expect({ bad, status: r.status }).toEqual({ bad, status: 400 });
    }
  });

  it("H3R-5: validation errors answer 400/404 with no SQL sent", async () => {
    const fetchMock = kineticaStub({});
    vi.stubGlobal("fetch", fetchMock);
    const agent = await buildTestApp();
    const { tableId } = seedFixture();
    const { cookie } = createAdminSession();
    const good = { tableId, lonColumn: "lon", latColumn: "lat", resolution: 7, agg: "count" };
    const cases: Array<[Record<string, unknown>, number]> = [
      [{ ...good, tableId: undefined }, 400],
      [{ ...good, tableId: tableId + 999 }, 404],
      [{ ...good, resolution: 16 }, 400],
      [{ ...good, resolution: 2.5 }, 400],
      [{ ...good, agg: "median" }, 400],
      [{ ...good, agg: "sum" }, 400],
      [{ ...good, agg: "sum", valueColumn: "name" }, 400],
      [{ ...good, agg: "avg", valueColumn: "nope" }, 400],
      [{ ...good, lonColumn: "nope" }, 400],
      [{ ...good, latColumn: 'lat" OR 1=1 --' }, 400],
    ];
    for (const [body, status] of cases) {
      const res = await agent.post("/api/h3/materialize").set("Cookie", cookie).send(body);
      expect({ body, status: res.status }).toEqual({ body, status });
    }
    expect(statements(fetchMock)).toEqual([]);
  });

  it("H3R-6: cell lookup on the caller's own view → hit; a miss → cell null", async () => {
    const fetchMock = kineticaStub({
      lookup: [["608533827635118079"], ["POLYGON ((-74 40.7, -73.99 40.7, -73.99 40.71, -74 40.7))"], [42]],
    });
    vi.stubGlobal("fetch", fetchMock);
    const agent = await buildTestApp();
    const { tableId } = seedFixture();
    const { cookie } = createAdminSession();
    const mat = await agent
      .post("/api/h3/materialize")
      .set("Cookie", cookie)
      .send({ tableId, lonColumn: "lon", latColumn: "lat", resolution: 7, agg: "count" });
    const res = await agent
      .post("/api/h3/cell")
      .set("Cookie", cookie)
      .send({ viewName: mat.body.viewName, lon: -73.995, lat: 40.705, resolution: 7 });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      cell: "608533827635118079",
      wkt: "POLYGON ((-74 40.7, -73.99 40.7, -73.99 40.71, -74 40.7))",
      value: 42,
    });
    expect(statements(fetchMock).at(-1)).toBe(
      `SELECT h3_cell, h3_wkt, h3_value FROM ${mat.body.viewName} WHERE h3_cell = H3_XYTOCELL(-73.995, 40.705, 7) LIMIT 1`,
    );

    vi.stubGlobal("fetch", kineticaStub({}));
    const miss = await agent
      .post("/api/h3/cell")
      .set("Cookie", cookie)
      .send({ viewName: mat.body.viewName, lon: 10, lat: 10, resolution: 7 });
    expect(miss.status).toBe(200);
    expect(miss.body).toEqual({ cell: null });
  });

  it("H3R-7: cell lookup refuses foreign / malformed view names and bad coordinates without SQL", async () => {
    const fetchMock = kineticaStub({});
    vi.stubGlobal("fetch", fetchMock);
    const agent = await buildTestApp();
    seedFixture();
    const { cookie, sid } = createAdminSession();
    const own = `_kbi_h3_u${adminName()}_t1_s${sid.slice(0, 8)}_r7_0badf00d`;
    const cases: Array<[Record<string, unknown>, number]> = [
      [{ viewName: `_kbi_h3_uother_t1_s${sid.slice(0, 8)}_r7_0badf00d`, lon: 0, lat: 0, resolution: 7 }, 400],
      [{ viewName: "ki_home.events", lon: 0, lat: 0, resolution: 7 }, 400],
      [{ viewName: own, lon: "0", lat: 0, resolution: 7 }, 400],
      [{ viewName: own, lon: 0, lat: 95, resolution: 7 }, 400],
      [{ viewName: own, lon: 0, lat: 0, resolution: 6 }, 400],
    ];
    for (const [body, status] of cases) {
      const res = await agent.post("/api/h3/cell").set("Cookie", cookie).send(body);
      expect({ body, status: res.status }).toEqual({ body, status });
    }
    expect(statements(fetchMock)).toEqual([]);
  });
});
