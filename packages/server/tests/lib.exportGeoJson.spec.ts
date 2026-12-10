/**
 * Phase 165 — GeoJSON export: writer, batch SQL extras, plan geometry resolution, run loop.
 * Do NOT assert a fixed total server pass-count (SET-BASED gate).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { createSession } from "../src/sessionStore";
import { createDashboard, createWidget, createTable, getExportJob, upsertColumnDisplayConfig } from "../src/db";
import { startExport, __exportRunForTest, writeGeoJson } from "../src/lib/exportRunner";
import { buildExportPlan, buildBatchRequest, ExportSpecError, type BuildExportPlanInput } from "../src/lib/exportSql";
import { SizeCapError } from "../src/lib/exportCaps";
import { readSingleEntryZip } from "./helpers/readZip";
import type { Widget } from "../src/types";

const memSink = () => {
  const chunks: Buffer[] = [];
  const w = new Writable({
    write(c, _e, cb) {
      chunks.push(Buffer.from(c));
      cb();
    },
  });
  return { w, text: () => Buffer.concat(chunks).toString("utf8"), size: () => chunks.reduce((a, c) => a + c.length, 0) };
};
async function* batchesOf(...bs: unknown[][][]) {
  for (const b of bs) yield b;
}

describe("writeGeoJson", () => {
  it("GEOJSON-W1: wkt rows -> FeatureCollection, geometry parsed, geometry column dropped from properties", async () => {
    const s = memSink();
    const n = await writeGeoJson(
      batchesOf(
        [[1, "POINT (1 2)", "a", '{"type":"Point","coordinates":[1,2]}']],
        [[2, "POINT (3 4)", "b", '{"type":"Point","coordinates":[3,4]}']],
      ),
      ["id", "geom", "name"],
      s.w,
      { geo: { kind: "wkt", geomIndex: 1 } },
    );
    expect(n).toBe(2);
    expect(s.text()).toBe(
      '{"type":"FeatureCollection","features":[' +
        '{"type":"Feature","geometry":{"type":"Point","coordinates":[1,2]},"properties":{"id":1,"name":"a"}},\n' +
        '{"type":"Feature","geometry":{"type":"Point","coordinates":[3,4]},"properties":{"id":2,"name":"b"}}' +
        "]}\n",
    );
    const parsed = JSON.parse(s.text());
    expect(parsed.features).toHaveLength(2);
  });

  it("GEOJSON-W2: wkt geometry is null for empty, null, unparsable, non-object and type-less values", async () => {
    const s = memSink();
    await writeGeoJson(
      batchesOf([[1, ""], [2, null], [3, "{nope"], [4, "[1,2]"], [5, '{"coordinates":[1,2]}'], [6, "42"]]),
      ["id"],
      s.w,
      { geo: { kind: "wkt", geomIndex: -1 } },
    );
    const fc = JSON.parse(s.text());
    expect(fc.features.map((f: any) => f.geometry)).toEqual([null, null, null, null, null, null]);
    expect(fc.features.map((f: any) => f.properties)).toEqual([1, 2, 3, 4, 5, 6].map((id) => ({ id })));
  });

  it("GEOJSON-W3: latlon -> Point [lon,lat]; non-finite, non-number or out-of-range -> null geometry; lat/lon stay as properties", async () => {
    const s = memSink();
    await writeGeoJson(
      batchesOf([
        [-73.9, 40.7, -73.9, 40.7],
        [181, 40, 181, 40],
        [-73, -91, -73, -91],
        [null, 40, null, 40],
        ["-73", "40", "-73", "40"],
        [180, -90, 180, -90],
      ]),
      ["lon", "lat"],
      s.w,
      { geo: { kind: "latlon" } },
    );
    const fc = JSON.parse(s.text());
    expect(fc.features.map((f: any) => f.geometry)).toEqual([
      { type: "Point", coordinates: [-73.9, 40.7] },
      null,
      null,
      null,
      null,
      { type: "Point", coordinates: [180, -90] },
    ]);
    expect(fc.features[0].properties).toEqual({ lon: -73.9, lat: 40.7 });
  });

  it("GEOJSON-W4: non-finite property numbers serialise as null; empty export is a valid empty collection", async () => {
    const s = memSink();
    await writeGeoJson(batchesOf([[Infinity, 1, 2]]), ["v"], s.w, { geo: { kind: "latlon" } });
    expect(JSON.parse(s.text()).features[0].properties).toEqual({ v: null });
    const e = memSink();
    expect(await writeGeoJson(batchesOf(), ["v"], e.w, { geo: { kind: "latlon" } })).toBe(0);
    expect(e.text()).toBe('{"type":"FeatureCollection","features":[]}\n');
  });

  it("GEOJSON-W5: byte cap applies exactly like writeCsv", async () => {
    const rows = [[1, 2, 1, 2], [3, 4, 3, 4]];
    const a = memSink();
    await writeGeoJson(batchesOf(rows), ["x", "y"], a.w, { geo: { kind: "latlon" } });
    const B = a.size();
    const ok = memSink();
    await expect(writeGeoJson(batchesOf(rows), ["x", "y"], ok.w, { geo: { kind: "latlon" }, maxBytes: B })).resolves.toBe(2);
    const bad = memSink();
    await expect(
      writeGeoJson(batchesOf(rows), ["x", "y"], bad.w, { geo: { kind: "latlon" }, maxBytes: B - 1 }),
    ).rejects.toBeInstanceOf(SizeCapError);
  });
});

// ---- pure SQL layer ----

const JOB = "ABCDEF12-3456-7890-abcd-ef1234567890";
const widget = (cfg: Record<string, unknown> = {}): Widget => ({
  id: 7,
  dashboard_id: 3,
  title: "t",
  type: "records",
  position: 0,
  config: { tableId: 1, ...cfg },
  created_at: "",
  updated_at: "",
});
const TABLES: Record<number, { name: string; schema: string; columns: Record<string, string> }> = {
  1: { name: "trips", schema: "s", columns: { id: "int", pickup_longitude: "double", pickup_latitude: "double", fare: "double" } },
  2: { name: "zones", schema: "s", columns: { id: "int", geom: "string|wkt", name: "string" } },
  3: { name: "plain", schema: "s", columns: { id: "int", name: "string" } },
};
const plan = (cfg: Record<string, unknown>, extra: Partial<BuildExportPlanInput> = {}, spec: Record<string, unknown> = {}) =>
  buildExportPlan({
    spec: { widgetId: 7, ...spec },
    widget: widget(cfg),
    username: "alice",
    jobId: JOB,
    getTable: (id) => TABLES[id],
    getDashboardDynamicView: (id) => (id === 5 ? { dashboard_id: 3 } : undefined),
    ...extra,
  });
const code = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (e) {
    return e instanceof ExportSpecError ? `${e.code}:${e.message}` : `other:${String(e)}`;
  }
  return undefined;
};

describe("buildExportPlan / buildBatchRequest geojson", () => {
  it("GEOJSON-P1: csv (default) plans carry no geo source", () => {
    expect(plan({ tableId: 2 }).geo ?? null).toBeNull();
  });

  it("GEOJSON-P2: geojson resolves the source from the registered table's columns", () => {
    expect(plan({ tableId: 1 }, { fileType: "geojson" }).geo).toEqual({
      kind: "latlon",
      lonCol: "pickup_longitude",
      latCol: "pickup_latitude",
    });
    expect(plan({ tableId: 2 }, { fileType: "geojson" }).geo).toEqual({ kind: "wkt", col: "geom" });
  });

  it("GEOJSON-P3: no geometry, dv-bound, or cfg.table-only widgets -> no_geometry", () => {
    const msg = "no_geometry:This table has no geometry or lat/lon columns.";
    expect(code(() => plan({ tableId: 3 }, { fileType: "geojson" }))).toBe(msg);
    expect(code(() => plan({ tableId: undefined, dynamicViewId: 5 }, { fileType: "geojson" }))).toBe(msg);
    expect(code(() => plan({ tableId: undefined, table: "s.trips" }, { fileType: "geojson" }))).toBe(msg);
  });

  it("GEOJSON-P4: wkt batch appends ST_ASGEOJSON after the exported columns; ORDER BY unchanged", () => {
    const p = plan({ tableId: 2, columns: "id, name", sortField: "id" }, { fileType: "geojson", mechanism: "offset" });
    const r = buildBatchRequest(p, [], 0, 10, 30);
    expect(r.sql).toBe(`SELECT id, name, ST_ASGEOJSON(geom) AS __kbi_geojson FROM ${p.snapshotView} ORDER BY id ASC, name`);
  });

  it("GEOJSON-P5: latlon batch appends lon/lat; SELECT * kept with extras; tiebreak on probed headers only", () => {
    const p = plan({ tableId: 1 }, { fileType: "geojson", mechanism: "offset" });
    const r = buildBatchRequest(p, ["id", "pickup_longitude", "pickup_latitude", "fare"], 0, 10, 30);
    expect(r.sql).toBe(
      `SELECT *, pickup_longitude AS __kbi_lon, pickup_latitude AS __kbi_lat FROM ${p.snapshotView} ORDER BY id, pickup_longitude, pickup_latitude, fare`,
    );
  });

  it("GEOJSON-P6: a target with existing columns overrides the name rules", () => {
    const p = plan(
      { tableId: 2 },
      { fileType: "geojson" },
      {
        spatialFilters: [{ id: "x", wkt: "POLYGON((0 0,1 0,1 1,0 0))" }],
        spatialTarget: { tableId: 2, spatialMode: "wkt", spatialCol: "name" },
      },
    );
    expect(p.geo).toEqual({ kind: "wkt", col: "name" });
  });
});

// ---- run loop ----

const respond = (encoded: unknown, extra: Record<string, unknown> = {}) =>
  new Response(
    JSON.stringify({
      status: "OK",
      data_str: JSON.stringify({ json_encoded_response: JSON.stringify(encoded), ...extra }),
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );

function installStub(N: number) {
  const stmts: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn().mockImplementation(async (_url: string, init: any) => {
      const body = JSON.parse(init.body as string);
      const stmt: string = body.statement;
      stmts.push(stmt);
      if (/^CREATE (OR REPLACE )?MATERIALIZED VIEW/.test(stmt)) return respond({});
      if (/^DROP TABLE IF EXISTS/.test(stmt)) return respond({});
      if (/SELECT COUNT\(\*\)/.test(stmt)) return respond({ column_headers: ["total"], column_1: [N] });
      const n = Math.min(body.limit, Math.max(0, N - body.offset));
      const ids = Array.from({ length: n }, (_, k) => body.offset + k);
      return respond(
        {
          column_headers: ["id", "fare", "__kbi_lon", "__kbi_lat"],
          column_1: ids,
          column_2: ids.map((i) => i * 2.5),
          column_3: ids.map((i) => -74 + i / 100),
          column_4: ids.map((i) => 40 + i / 100),
        },
        { has_more_records: body.offset + n < N },
      );
    }),
  );
  return stmts;
}

describe("run loop geojson", () => {
  let dir: string;
  let sid: string;
  let widgetId: number;
  let tableId: number;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "kbi-expgeo-"));
    process.env.EXPORT_DIR = dir;
    process.env.KINETICA_MAX_RECORDS_PER_CALL = "20";
    process.env.KINETICA_MAX_ROWS_PER_QUERY = "";
    sid = createSession({ username: "runner", secret: "export-test-secret", kineticaUrl: process.env.KINETICA_URL! });
    const dash = createDashboard("expgeo-" + Math.random());
    tableId = createTable({
      name: "trips",
      schema: "demo_schema",
      columns: { id: "int", fare: "double", lon: "double", lat: "double" },
    }).id;
    widgetId = createWidget(dash.id, {
      title: "w",
      type: "records",
      position: 0,
      config: { tableId, table: "demo_schema.trips", columns: "id, fare", sortField: "id", sortDirection: "asc" },
    }).id;
  });
  afterEach(() => {
    process.env.EXPORT_DIR = "";
    process.env.KINETICA_MAX_RECORDS_PER_CALL = "";
    fs.rmSync(dir, { recursive: true, force: true });
    vi.unstubAllGlobals();
  });

  const go = async (options: any) => {
    const { jobId } = startExport({ spec: { widgetId }, sid, username: "runner", options });
    await __exportRunForTest(jobId);
    return { jobId, job: getExportJob(jobId)! };
  };

  it("GEOJSON-R1: 45 rows over 3 batches -> complete <jobId>.geojson with 45 Point features", async () => {
    const stmts = installStub(45);
    const { jobId, job } = await go({ fileType: "geojson" });
    expect(job.status).toBe("complete");
    expect(job.rowsWritten).toBe(45);
    expect(job.filePath).toBe(path.join(dir, `${jobId}.geojson`));
    const fc = JSON.parse(fs.readFileSync(job.filePath!, "utf8"));
    expect(fc.type).toBe("FeatureCollection");
    expect(fc.features).toHaveLength(45);
    expect(fc.features[3]).toEqual({ type: "Feature", geometry: { type: "Point", coordinates: [-73.97, 40.03] }, properties: { id: 3, fare: 7.5 } });
    expect(stmts.some((s) => s.startsWith("SELECT id, fare, lon AS __kbi_lon, lat AS __kbi_lat FROM"))).toBe(true);
  });

  it("GEOJSON-R2: compressed -> <jobId>.zip with a .geojson entry named after the display name", async () => {
    installStub(5);
    const { jobId, job } = await go({ fileType: "geojson", compress: true, name: "Trips Q1" });
    expect(job.status).toBe("complete");
    expect(job.filePath).toBe(path.join(dir, `${jobId}.zip`));
    const z = readSingleEntryZip(fs.readFileSync(job.filePath!));
    expect(z.name).toBe("Trips Q1.geojson");
    expect(JSON.parse(z.data.toString("utf8")).features).toHaveLength(5);
  });

  it("GEOJSON-R3: formatted mode keys properties by the configured labels", async () => {
    upsertColumnDisplayConfig(tableId, "fare", "Fare ($)", null);
    installStub(2);
    const { job } = await go({ fileType: "geojson", format: "formatted" });
    expect(job.status).toBe("complete");
    const fc = JSON.parse(fs.readFileSync(job.filePath!, "utf8"));
    expect(Object.keys(fc.features[1].properties)).toEqual(["id", "Fare ($)"]);
  });

  it("GEOJSON-R4: a table without geometry throws no_geometry before any job row", () => {
    const plain = createTable({ name: "plain", schema: "demo_schema", columns: { id: "int" } }).id;
    const w = createWidget(createDashboard("expgeo2-" + Math.random()).id, {
      title: "w",
      type: "records",
      position: 0,
      config: { tableId: plain, table: "demo_schema.plain" },
    }).id;
    expect(() => startExport({ spec: { widgetId: w }, sid, username: "runner", options: { fileType: "geojson" } })).toThrow(
      ExportSpecError,
    );
  });

  it("GEOJSON-R5: size cap trips the same way as CSV (size_cap, no file left)", async () => {
    vi.stubEnv("EXPORT_MAX_FILE_MB", "1");
    process.env.KINETICA_MAX_RECORDS_PER_CALL = "5000";
    installStub(20000); // ~100 bytes per feature -> ~2 MB uncapped
    const { jobId, job } = await go({ fileType: "geojson" });
    vi.unstubAllEnvs();
    expect(job.status).toBe("failed");
    expect(job.errorCode).toBe("size_cap");
    expect(fs.readdirSync(dir).filter((f) => f.startsWith(jobId))).toEqual([]);
  });
});
