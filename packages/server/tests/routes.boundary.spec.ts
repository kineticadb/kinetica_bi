/**
 * routes.boundary.spec.ts — Phase 167 supertest coverage for POST /api/boundary/materialize,
 * POST /api/boundary/feature and boundary shapes on POST /api/filter/materialize.
 * Harness copied from routes.h3.spec.ts (hoisted openid-client mock, buildTestApp, createAdminSession).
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
  const dash = createDashboard("Test Dashboard", "");
  const states = createTable({
    name: "us_states",
    schema: "ki_home",
    columns: { WKT: "geometry", STUSPS: "char4", NAME: "char32", GEOID: "int", ALAND: "long" },
  });
  const taxi = createTable({
    name: "nyctaxi",
    schema: "demo",
    columns: { lon: "double", lat: "double", fare: "double", vendor: "string" },
  });
  return { dashId: dash.id, statesId: states.id, taxiId: taxi.id };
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

const kineticaStub = (opts: { count?: number; values?: unknown[]; lookup?: unknown[][] }) =>
  vi.fn((url: unknown, init?: RequestInit) => {
    const u = String(url);
    if (!u.includes("/execute/sql")) return Promise.resolve(new Response(JSON.stringify({ status: "OK", data_str: "{}" })));
    const stmt = JSON.parse(init!.body as string).statement as string;
    if (stmt.startsWith("SELECT COUNT(*) FROM _kbi_bnd_")) return Promise.resolve(ok({ column_1: [opts.count ?? 52] }));
    if (stmt.startsWith("SELECT b_value FROM")) return Promise.resolve(ok({ column_1: opts.values ?? [] }));
    if (stmt.startsWith("SELECT b_key, b_label, b_wkt")) {
      const cols = opts.lookup ?? [[], [], [], []];
      return Promise.resolve(ok(Object.fromEntries(cols.map((c, i) => [`column_${i + 1}`, c]))));
    }
    return Promise.resolve(ok({}));
  });

const adminName = () => sanitizeForViewName(process.env.APP_ADMIN_USERNAME || "admin");

describe("POST /api/boundary/* — AUTH_MODE=password", () => {
  beforeEach(() => {
    vi.stubEnv("AUTH_MODE", "password");
    cleanFixtures();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("BNDR-1: outline-only → own view with key/label/polygon, no breaks, no value query", async () => {
    const fetchMock = kineticaStub({ count: 52 });
    vi.stubGlobal("fetch", fetchMock);
    const agent = await buildTestApp();
    const { statesId } = seedFixture();
    const { cookie, sid } = createAdminSession();
    const res = await agent
      .post("/api/boundary/materialize")
      .set("Cookie", cookie)
      .send({ tableId: statesId, wktColumn: "WKT", keyColumn: "STUSPS", labelColumn: "NAME" });
    expect(res.status).toBe(200);
    expect(res.body.viewName).toMatch(new RegExp(`^_kbi_bnd_u${adminName()}_t${statesId}_s${sid.slice(0, 8)}_o_[0-9a-f]{8}$`));
    expect(res.body).toMatchObject({ featureCount: 52, min: null, max: null, breaks: [] });
    expect(typeof res.body.expiresAt).toBe("number");
    const ddl = statements(fetchMock).find((s) => s.startsWith("CREATE OR REPLACE MATERIALIZED VIEW"))!;
    expect(ddl).toContain(
      `CREATE OR REPLACE MATERIALIZED VIEW ${res.body.viewName} AS (SELECT p.STUSPS AS b_key, p.NAME AS b_label, p.WKT AS b_wkt FROM ki_home.us_states p)`,
    );
    expect(statements(fetchMock).some((s) => s.startsWith("SELECT b_value"))).toBe(false);
  });

  it("BNDR-2: count of points from the caller's own filter view → value view + breaks", async () => {
    const fetchMock = kineticaStub({ count: 52, values: [0, 0, 0, 5, 40, 900, 490217] });
    vi.stubGlobal("fetch", fetchMock);
    const agent = await buildTestApp();
    const { statesId, taxiId } = seedFixture();
    const { cookie, sid } = createAdminSession();
    const own = `_kbi_filt_u${adminName()}_d1_t${taxiId}_s${sid.slice(0, 8)}_c0badf00d`;
    const res = await agent
      .post("/api/boundary/materialize")
      .set("Cookie", cookie)
      .send({
        tableId: statesId,
        wktColumn: "WKT",
        keyColumn: "STUSPS",
        labelColumn: "NAME",
        points: { tableId: taxiId, sourceViewName: own, lonColumn: "lon", latColumn: "lat", agg: "count" },
      });
    expect(res.status).toBe(200);
    expect(res.body.viewName).toMatch(/_v_[0-9a-f]{8}$/);
    expect(res.body).toMatchObject({ featureCount: 52, min: 0, max: 490217 });
    expect(res.body.breaks[0]).toBe(5);
    const ddl = statements(fetchMock).find((s) => s.startsWith("CREATE OR REPLACE MATERIALIZED VIEW"))!;
    expect(ddl).toContain(`JOIN ${own} t ON STXY_INTERSECTS(t.lon, t.lat, s.WKT) = 1 GROUP BY s.STUSPS`);
    expect(ddl).toContain("COALESCE(a.b_value, 0) AS b_value");
  });

  it("BNDR-3: base points table when no source view; foreign source views refused", async () => {
    const fetchMock = kineticaStub({ values: [1, 2, 3] });
    vi.stubGlobal("fetch", fetchMock);
    const agent = await buildTestApp();
    const { statesId, taxiId } = seedFixture();
    const { cookie, sid } = createAdminSession();
    const body = (points: Record<string, unknown>) => ({ tableId: statesId, wktColumn: "WKT", keyColumn: "STUSPS", points });
    const pts = { tableId: taxiId, lonColumn: "lon", latColumn: "lat", agg: "sum", valueColumn: "fare" };
    const okRes = await agent.post("/api/boundary/materialize").set("Cookie", cookie).send(body(pts));
    expect(okRes.status).toBe(200);
    expect(statements(fetchMock).find((s) => s.startsWith("CREATE OR REPLACE"))).toContain("JOIN demo.nyctaxi t ON");
    expect(statements(fetchMock).find((s) => s.startsWith("CREATE OR REPLACE"))).toContain("SUM(t.fare) AS b_value");
    for (const bad of [
      `_kbi_filt_uintruder_d1_t${taxiId}_s${sid.slice(0, 8)}`,
      `_kbi_filt_u${adminName()}_d1_t${statesId}_s${sid.slice(0, 8)}`,
      "ki_home.other_table",
    ]) {
      const r = await agent.post("/api/boundary/materialize").set("Cookie", cookie).send(body({ ...pts, sourceViewName: bad }));
      expect({ bad, status: r.status }).toEqual({ bad, status: 400 });
    }
  });

  it("BNDR-4: validation errors answer 400/404 with no SQL sent", async () => {
    const fetchMock = kineticaStub({});
    vi.stubGlobal("fetch", fetchMock);
    const agent = await buildTestApp();
    const { statesId, taxiId } = seedFixture();
    const { cookie } = createAdminSession();
    const good = { tableId: statesId, wktColumn: "WKT", keyColumn: "STUSPS" };
    const pts = { tableId: taxiId, lonColumn: "lon", latColumn: "lat", agg: "count" };
    const cases: Array<[Record<string, unknown>, number]> = [
      [{ ...good, tableId: undefined }, 400],
      [{ ...good, tableId: statesId + 999 }, 404],
      [{ ...good, keyColumn: undefined }, 400],
      [{ ...good, wktColumn: "nope" }, 400],
      [{ ...good, wktColumn: "ALAND" }, 400],
      [{ ...good, labelColumn: "NAME) --" }, 400],
      [{ ...good, points: "x" }, 400],
      [{ ...good, points: { ...pts, tableId: taxiId + 999 } }, 404],
      [{ ...good, points: { ...pts, agg: "median" } }, 400],
      [{ ...good, points: { ...pts, agg: "avg" } }, 400],
      [{ ...good, points: { ...pts, agg: "avg", valueColumn: "vendor" } }, 400],
      [{ ...good, points: { ...pts, lonColumn: "nope" } }, 400],
    ];
    for (const [body, status] of cases) {
      const res = await agent.post("/api/boundary/materialize").set("Cookie", cookie).send(body);
      expect({ body, status: res.status }).toEqual({ body, status });
    }
    expect(statements(fetchMock)).toEqual([]);
  });

  it("BNDR-5: feature lookup on the caller's own view → hit (with value) / miss", async () => {
    const fetchMock = kineticaStub({
      values: [1, 2],
      lookup: [["NY"], ["New York"], ["POLYGON ((-74 40, -73 40, -73 41, -74 40))"], [490217]],
    });
    vi.stubGlobal("fetch", fetchMock);
    const agent = await buildTestApp();
    const { statesId, taxiId } = seedFixture();
    const { cookie } = createAdminSession();
    const mat = await agent
      .post("/api/boundary/materialize")
      .set("Cookie", cookie)
      .send({ tableId: statesId, wktColumn: "WKT", keyColumn: "STUSPS", labelColumn: "NAME", points: { tableId: taxiId, lonColumn: "lon", latColumn: "lat", agg: "count" } });
    const res = await agent.post("/api/boundary/feature").set("Cookie", cookie).send({ viewName: mat.body.viewName, lon: -73.98, lat: 40.75 });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ key: "NY", label: "New York", wkt: "POLYGON ((-74 40, -73 40, -73 41, -74 40))", value: 490217 });
    expect(statements(fetchMock).at(-1)).toBe(
      `SELECT b_key, b_label, b_wkt, b_value FROM ${mat.body.viewName} WHERE STXY_INTERSECTS(-73.98, 40.75, b_wkt) = 1 LIMIT 1`,
    );

    vi.stubGlobal("fetch", kineticaStub({}));
    const miss = await agent.post("/api/boundary/feature").set("Cookie", cookie).send({ viewName: mat.body.viewName, lon: 10, lat: 10 });
    expect(miss.status).toBe(200);
    expect(miss.body).toEqual({ key: null });
  });

  it("BNDR-6: feature lookup refuses foreign / malformed view names and bad coordinates without SQL", async () => {
    const fetchMock = kineticaStub({});
    vi.stubGlobal("fetch", fetchMock);
    const agent = await buildTestApp();
    seedFixture();
    const { cookie, sid } = createAdminSession();
    const own = `_kbi_bnd_u${adminName()}_t1_s${sid.slice(0, 8)}_v_0badf00d`;
    const cases: Array<Record<string, unknown>> = [
      { viewName: `_kbi_bnd_uother_t1_s${sid.slice(0, 8)}_v_0badf00d`, lon: 0, lat: 0 },
      { viewName: "ki_home.us_states", lon: 0, lat: 0 },
      { viewName: own, lon: "0", lat: 0 },
      { viewName: own, lon: 0, lat: 95 },
    ];
    for (const body of cases) {
      const res = await agent.post("/api/boundary/feature").set("Cookie", cookie).send(body);
      expect({ body, status: res.status }).toEqual({ body, status: 400 });
    }
    expect(statements(fetchMock)).toEqual([]);
  });

  it("BNDR-7: filter/materialize with a boundary shape filters by reference; bad refs → 400 without SQL", async () => {
    const fetchMock = kineticaStub({});
    vi.stubGlobal("fetch", fetchMock);
    const agent = await buildTestApp();
    const { dashId, statesId, taxiId } = seedFixture();
    const { cookie } = createAdminSession();
    const target = { tableId: taxiId, spatialMode: "latlon", lonCol: "lon", latCol: "lat" };
    const boundary = { tableId: statesId, wktColumn: "WKT", keyColumn: "NAME", key: "New York" };
    const res = await agent
      .post("/api/filter/materialize")
      .set("Cookie", cookie)
      .send({ dashboardId: dashId, tableId: taxiId, filters: [], spatialFilters: [{ id: "b1", wkt: "", boundary }], spatialTarget: target });
    expect(res.status).toBe(200);
    expect(statements(fetchMock).find((s) => s.startsWith("CREATE OR REPLACE"))).toContain(
      "FROM demo.nyctaxi WHERE (STXY_INTERSECTS(lon, lat, (SELECT WKT FROM ki_home.us_states WHERE NAME = 'New York')) = 1)",
    );

    const fetch2 = kineticaStub({});
    vi.stubGlobal("fetch", fetch2);
    for (const bad of [
      { ...boundary, tableId: statesId + 999 },
      { ...boundary, keyColumn: "nope" },
      { ...boundary, wktColumn: "ALAND" },
      { ...boundary, key: undefined },
    ]) {
      const r = await agent
        .post("/api/filter/materialize")
        .set("Cookie", cookie)
        .send({ dashboardId: dashId, tableId: taxiId, filters: [], spatialFilters: [{ id: "b1", wkt: "", boundary: bad }], spatialTarget: target });
      expect({ bad, status: r.status }).toEqual({ bad, status: 400 });
    }
    expect(statements(fetch2)).toEqual([]);
  });
});
