/**
 * routes.nearest.spec.ts — Phase 172 (NEAR-V26-02) supertest coverage for POST /api/map/nearest.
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

const kineticaBody = (encoded: Record<string, unknown>) => ({
  status: "OK",
  message: "",
  data_type: "execute_sql_response",
  data_str: JSON.stringify({ json_encoded_response: JSON.stringify(encoded) }),
});
const latlonEnc = {
  column_headers: ["id", "name", "lon", "lat", "kbi_nn_dist", "kbi_nn_x", "kbi_nn_y"],
  column_1: [7, 8],
  column_2: ["a", "b"],
  column_3: [-73.98, -73.97],
  column_4: [40.75, 40.76],
  column_5: [2.5, 120.25],
  column_6: [-73.98, -73.97],
  column_7: [40.75, 40.76],
};

const seedFixture = (tableName = "events", schema = "ki_home") => {
  createDashboard("Test Dashboard", "");
  const tbl = createTable({
    name: tableName,
    schema,
    columns: { id: "int", name: "string", lon: "double", lat: "double", WKT: "string" },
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

const sqlCall = (fetchMock: ReturnType<typeof vi.fn>) =>
  fetchMock.mock.calls.find((c) => String(c[0]).includes("/execute/sql"));
const statementOf = (fetchMock: ReturnType<typeof vi.fn>): string =>
  JSON.parse((sqlCall(fetchMock)![1] as RequestInit).body as string).statement;

const ll = { lonCol: "lon", latCol: "lat" };

describe("POST /api/map/nearest — AUTH_MODE=password", () => {
  beforeEach(() => {
    vi.stubEnv("AUTH_MODE", "password");
    cleanFixtures();
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("NN-ROUTE-1: latlon on the base table answers rows closest first, without the internal aliases, tagged nn-", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(kineticaBody(latlonEnc)), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const agent = await buildTestApp();
    const { tableId } = seedFixture();
    const { cookie } = createAdminSession();
    const res = await agent
      .post("/api/map/nearest")
      .set("Cookie", cookie)
      .send({ layerId: 3, tableId, schema: "ki_home", table: "events", spatialMode: "latlon", spatialColumns: ll, lon: -73.9855, lat: 40.758, limit: 10 });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      columns: ["id", "name", "lon", "lat"],
      rows: [
        { distanceM: 2.5, lon: -73.98, lat: 40.75, fields: { id: 7, name: "a", lon: -73.98, lat: 40.75 } },
        { distanceM: 120.25, lon: -73.97, lat: 40.76, fields: { id: 8, name: "b", lon: -73.97, lat: 40.76 } },
      ],
    });
    const stmt = statementOf(fetchMock);
    expect(stmt.startsWith("/* kbi-ai:nn-")).toBe(true);
    expect(stmt).toContain("ST_DISTANCE(ST_MAKEPOINT(\"lon\", \"lat\"), ST_MAKEPOINT(-73.9855000, 40.7580000), 1) AS kbi_nn_dist");
    expect(stmt).toContain("FROM ki_home.events WHERE");
    expect(stmt).toContain("ORDER BY kbi_nn_dist ASC LIMIT 10");
  });

  it("NN-ROUTE-2: wkt reads FROM the filter view the client names and asks for the closest point", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify(kineticaBody({ column_headers: ["name", "kbi_nn_dist", "kbi_nn_pt"], column_1: ["Kansas"], column_2: [11300], column_3: ["POINT(-94.995 39.898)"] })),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const agent = await buildTestApp();
    const { tableId } = seedFixture("us_states", "ki_home");
    const { cookie } = createAdminSession();
    const viewName = `_kbi_filt_u1_d1_t${tableId}_s1`;
    const res = await agent
      .post("/api/map/nearest")
      .set("Cookie", cookie)
      .send({ tableId, viewName, spatialMode: "wkt", spatialColumns: { wktCol: "WKT" }, lon: -95, lat: 40, limit: 5 });
    expect(res.status).toBe(200);
    expect(res.body.rows).toEqual([{ distanceM: 11300, lon: -94.995, lat: 39.898, fields: { name: "Kansas" } }]);
    const stmt = statementOf(fetchMock);
    expect(stmt).toContain(`FROM ${viewName} WHERE "WKT" IS NOT NULL`);
    expect(stmt).toContain('ST_ASTEXT(ST_CLOSESTPOINT("WKT", ST_MAKEPOINT(-95.0000000, 40.0000000))) AS kbi_nn_pt');
    expect(stmt).toContain("LIMIT 5");
  });

  it("NN-ROUTE-3: wkb answers 501 (deferred like the info query) and sends no SQL", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const agent = await buildTestApp();
    const { tableId } = seedFixture();
    const { cookie } = createAdminSession();
    const res = await agent
      .post("/api/map/nearest")
      .set("Cookie", cookie)
      .send({ tableId, spatialMode: "wkb", spatialColumns: { wkbCol: "WKT" }, lon: 0, lat: 0, limit: 5 });
    expect(res.status).toBe(501);
    expect(res.body).toEqual({ error: "WKB mode deferred", td: "TD-V14-WKB-SPIKE" });
    expect(sqlCall(fetchMock)).toBeUndefined();
  });

  it("NN-ROUTE-4: shape / registry / identifier / number errors answer 400/404 with no SQL sent", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(kineticaBody(latlonEnc)), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const agent = await buildTestApp();
    const { tableId } = seedFixture();
    const { cookie } = createAdminSession();
    const ok = { tableId, spatialMode: "latlon", spatialColumns: ll, lon: -73.98, lat: 40.75, limit: 10 };
    const cases: Array<[Record<string, unknown>, number]> = [
      [{ ...ok, tableId: undefined }, 400],
      [{ ...ok, tableId: tableId + 9999 }, 404],
      [{ ...ok, spatialMode: "polygon" }, 400],
      [{ ...ok, spatialColumns: { lonCol: "lon" } }, 400],
      [{ ...ok, spatialColumns: { lonCol: "lon", latCol: "nope" } }, 400],
      [{ ...ok, viewName: "x; DROP TABLE y" }, 400],
      [{ ...ok, viewName: "kbi_dv_view_1", spatialColumns: { lonCol: 'lon" OR 1=1 --', latCol: "lat" } }, 400],
      [{ ...ok, schema: "other", table: "events" }, 400],
      [{ ...ok, lon: "-73.98" }, 400],
      [{ ...ok, lon: 181 }, 400],
      [{ ...ok, lat: -91 }, 400],
      [{ ...ok, lat: null }, 400],
      [{ ...ok, limit: 0 }, 400],
      [{ ...ok, limit: 101 }, 400],
      [{ ...ok, limit: 2.5 }, 400],
      [{ ...ok, limit: "10" }, 400],
    ];
    for (const [body, status] of cases) {
      const res = await agent.post("/api/map/nearest").set("Cookie", cookie).send(body);
      expect({ body, status: res.status }).toEqual({ body, status });
    }
    expect(sqlCall(fetchMock)).toBeUndefined();
  });

  it("NN-ROUTE-5: timeout -> 504 and the tagged job is cancelled", async () => {
    const lib = await import("../src/lib/nearestQuery");
    lib.setNearestTimeoutForTests(30);
    try {
      const fetchMock = vi.fn((url: unknown, init?: RequestInit) => {
        const u = String(url);
        if (u.includes("/execute/sql")) {
          return new Promise((_res, rej) => {
            init!.signal!.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), { once: true });
          });
        }
        if (u.includes("/admin/show/jobs")) {
          return Promise.resolve(
            new Response(JSON.stringify({ status: "OK", data_str: JSON.stringify({ job_id: [], query_text: [] }) }), { status: 200 }),
          );
        }
        return Promise.resolve(new Response(JSON.stringify({ status: "OK", data_str: "{}" }), { status: 200 }));
      });
      vi.stubGlobal("fetch", fetchMock);
      const agent = await buildTestApp();
      const { tableId } = seedFixture();
      const { cookie } = createAdminSession();
      const res = await agent
        .post("/api/map/nearest")
        .set("Cookie", cookie)
        .send({ tableId, spatialMode: "latlon", spatialColumns: ll, lon: 0, lat: 0, limit: 5 });
      expect(res.status).toBe(504);
      expect(res.body).toEqual({ error: "The nearest query took too long." });
      const sqlIdx = fetchMock.mock.calls.findIndex((c) => String(c[0]).includes("/execute/sql"));
      const jobsIdx = fetchMock.mock.calls.findIndex((c) => String(c[0]).includes("/admin/show/jobs"));
      expect(sqlIdx).toBeGreaterThanOrEqual(0);
      expect(jobsIdx).toBeGreaterThan(sqlIdx);
    } finally {
      lib.setNearestTimeoutForTests(null);
    }
  });
});
