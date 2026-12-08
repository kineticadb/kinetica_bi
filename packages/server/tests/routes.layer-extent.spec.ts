/**
 * routes.layer-extent.spec.ts — Phase 160 (ZOOM-V24-02/03) supertest coverage for POST /api/map/layer-extent.
 * Harness copied from routes.info-query.spec.ts (hoisted openid-client mock, buildTestApp, createAdminSession).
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

type ExtentReqBody = {
  tableId?: unknown;
  viewName?: unknown;
  spatialMode?: unknown;
  spatialColumns?: unknown;
};

const kineticaBody = (encoded: Record<string, unknown>) => ({
  status: "OK",
  message: "",
  data_type: "execute_sql_response",
  data_str: JSON.stringify({ json_encoded_response: JSON.stringify(encoded) }),
});
const extentEnc = (v: [unknown, unknown, unknown, unknown, unknown]) => ({
  column_headers: ["a", "b", "c", "d", "e"],
  column_1: [v[0]],
  column_2: [v[1]],
  column_3: [v[2]],
  column_4: [v[3]],
  column_5: [v[4]],
});

const seedFixture = (tableName = "events", schema = "ki_home") => {
  createDashboard("Test Dashboard", "");
  const tbl = createTable({
    name: tableName,
    schema,
    columns: { id: "int", name: "string", lon: "double", lat: "double", geom: "string", WKT: "string" },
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

describe("POST /api/map/layer-extent — AUTH_MODE=password", () => {
  beforeEach(() => {
    vi.stubEnv("AUTH_MODE", "password");
    cleanFixtures();
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("LEXT-ROUTE-1: latlon on the base table answers the exact box, tagged ext-", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(kineticaBody(extentEnc([-74.1, -73.7, 40.5, 40.9, 10]))), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const agent = await buildTestApp();
    const { tableId } = seedFixture();
    const { cookie } = createAdminSession();
    const res = await agent
      .post("/api/map/layer-extent")
      .set("Cookie", cookie)
      .send({ tableId, spatialMode: "latlon", spatialColumns: { lonCol: "lon", latCol: "lat" } });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ bounds: { minLon: -74.1, maxLon: -73.7, minLat: 40.5, maxLat: 40.9 }, count: 10 });
    const stmt = statementOf(fetchMock);
    expect(stmt).toContain('FROM ki_home.events WHERE "lon" BETWEEN -180 AND 180');
    expect(stmt.startsWith("/* kbi-ai:ext-")).toBe(true);
  });

  it("LEXT-ROUTE-2: wkt / wkb read FROM the filter view the client names", async () => {
    for (const [spatialMode, spatialColumns] of [
      ["wkt", { wktCol: "WKT" }],
      ["wkb", { wkbCol: "WKT" }],
    ] as const) {
      cleanFixtures();
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(JSON.stringify(kineticaBody(extentEnc([-79.76, -71.86, 40.5, 45.01, 1]))), { status: 200 }),
      );
      vi.stubGlobal("fetch", fetchMock);
      const agent = await buildTestApp();
      const { tableId } = seedFixture("us_states", "ki_home");
      const { cookie } = createAdminSession();
      const viewName = `_kbi_filt_u1_d1_t${tableId}_s1`;
      const res = await agent
        .post("/api/map/layer-extent")
        .set("Cookie", cookie)
        .send({ tableId, viewName, spatialMode, spatialColumns });
      expect(res.status).toBe(200);
      const stmt = statementOf(fetchMock);
      expect(stmt).toContain('MIN(ST_XMIN("WKT"))');
      expect(stmt).toContain(`FROM ${viewName}`);
    }
  });

  it("LEXT-ROUTE-3: no valid rows -> 200 { bounds: null, count: 0 }", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(JSON.stringify(kineticaBody(extentEnc([null, null, null, null, 0]))), { status: 200 })),
    );
    const agent = await buildTestApp();
    const { tableId } = seedFixture();
    const { cookie } = createAdminSession();
    const res = await agent
      .post("/api/map/layer-extent")
      .set("Cookie", cookie)
      .send({ tableId, spatialMode: "latlon", spatialColumns: { lonCol: "lon", latCol: "lat" } });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ bounds: null, count: 0 });
  });

  it("LEXT-ROUTE-4: shape / registry / identifier errors answer 400/404 with no SQL sent", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(kineticaBody(extentEnc([1, 2, 3, 4, 1]))), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const agent = await buildTestApp();
    const { tableId } = seedFixture();
    const { cookie } = createAdminSession();
    const ll = { lonCol: "lon", latCol: "lat" };
    const cases: Array<[ExtentReqBody, number]> = [
      [{ spatialMode: "latlon", spatialColumns: ll }, 400],
      [{ tableId: tableId + 9999, spatialMode: "latlon", spatialColumns: ll }, 404],
      [{ tableId, spatialMode: "polygon", spatialColumns: ll }, 400],
      [{ tableId, spatialMode: "latlon", spatialColumns: { lonCol: "lon" } }, 400],
      [{ tableId, spatialMode: "latlon", spatialColumns: { lonCol: "lon", latCol: "nope" } }, 400],
      [{ tableId, viewName: "x; DROP TABLE y", spatialMode: "latlon", spatialColumns: ll }, 400],
      [{ tableId, viewName: "kbi_dv_view_1", spatialMode: "latlon", spatialColumns: { lonCol: 'lon" OR 1=1 --', latCol: "lat" } }, 400],
    ];
    for (const [body, status] of cases) {
      const res = await agent.post("/api/map/layer-extent").set("Cookie", cookie).send(body);
      expect({ body, status: res.status }).toEqual({ body, status });
    }
    expect(sqlCall(fetchMock)).toBeUndefined();
  });

  it("LEXT-ROUTE-5: timeout -> 504 and the tagged job is cancelled", async () => {
    const lib = await import("../src/lib/layerExtent");
    lib.setLayerExtentTimeoutForTests(30);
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
        .post("/api/map/layer-extent")
        .set("Cookie", cookie)
        .send({ tableId, spatialMode: "latlon", spatialColumns: { lonCol: "lon", latCol: "lat" } });
      expect(res.status).toBe(504);
      expect(res.body).toEqual({ error: "The extent query took too long." });
      const sqlIdx = fetchMock.mock.calls.findIndex((c) => String(c[0]).includes("/execute/sql"));
      const jobsIdx = fetchMock.mock.calls.findIndex((c) => String(c[0]).includes("/admin/show/jobs"));
      expect(sqlIdx).toBeGreaterThanOrEqual(0);
      expect(jobsIdx).toBeGreaterThan(sqlIdx);
    } finally {
      lib.setLayerExtentTimeoutForTests(null);
    }
  });
});
