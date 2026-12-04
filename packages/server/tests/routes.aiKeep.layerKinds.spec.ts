// Phase 153-03: Keep persists + column-checks AI-added class-break / track layers. Kinetica stubbed via fetch; no provider.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { createApp } from "../src/index";
import { db, createWidget, createDashboardLayer, getDashboardVersion, listWidgets, createTable, addDashboardTable } from "../src/db";
import { forbidProviderNetwork } from "./helpers/aiTestKit";
import { enableAiEnv, sessionFor, makeRole, makeDashboard, resetAiTables } from "./helpers/aiRouteKit";
import { __clearLiveSchemaCacheForTest } from "../src/lib/ai/liveSchema";

const kbody = (result: unknown) =>
  new Response(JSON.stringify({ status: "OK", message: "", data_type: "execute_sql_response", data_str: JSON.stringify({ json_encoded_response: JSON.stringify(result) }) }), { status: 200 });
const cols = (names: string[]) => {
  const r: Record<string, unknown> = { column_headers: names };
  names.forEach((_c, i) => (r[`column_${i + 1}`] = []));
  return kbody(r);
};
const untag = (s: string) => s.replace(/^\/\*[^*]*\*\/ /, "");
const PROBE = ["vendor", "fare", "lat", "lon", "X", "Y", "TRACKID", "TIMESTAMP"];
let restoreEnv: (() => void) | null = null;
const kfetch = ((_url: RequestInfo | URL, init?: RequestInit) => {
  const stmt = untag(String(JSON.parse(String(init?.body ?? "{}")).statement ?? ""));
  if (/^SELECT \* FROM (\S+) LIMIT 0$/.test(stmt)) return Promise.resolve(cols(PROBE));
  return Promise.resolve(kbody({}));
}) as typeof fetch;

const PERMS = ["dashboards:view", "dashboards:edit", "widgets:configure", "layers:manage", "dynamic_views:manage"];
type Ctx = { app: Express; cookie: string; D: number; T: number; M: number; L1: number; baseline: number };
async function setup(): Promise<Ctx> {
  restoreEnv = enableAiEnv();
  const app = await createApp();
  const role = makeRole(`kl-${Math.random().toString(36).slice(2, 7)}`, PERMS);
  const dash = makeDashboard([role]);
  const T = createTable({ schema: "fleet", name: "trips", columns: { vendor: "string", fare: "double" } }).id;
  addDashboardTable(dash.id, T);
  const L1 = createDashboardLayer(dash.id, { table_id: T, config: { renderMode: "points" } }).id;
  const M = createWidget(dash.id, { title: "Map", type: "map", position: 0, config: { includedLayerIds: [L1], show_scale_bar: true, layout: { x: 0, y: 0, w: 6, h: 8 } } }).id;
  const { cookie } = sessionFor("ed", [role]);
  return { app, cookie, D: dash.id, T, M, L1, baseline: getDashboardVersion(dash.id)! };
}
const body = (c: Ctx, layers: { add?: unknown[]; edit?: unknown[] }, widgets: { edit?: unknown[] } = {}) => ({
  baselineVersion: c.baseline,
  dynamicViews: { add: [], remove: [] },
  layers: { add: layers.add ?? [], edit: layers.edit ?? [], remove: [] },
  widgets: { add: [], edit: widgets.edit ?? [], remove: [] },
});
const post = (c: Ctx, b: unknown) => request(c.app).post(`/api/dashboards/${c.D}/ai-keep`).set("Cookie", c.cookie).send(b as object);
const layerRows = (D: number) => db.prepare("SELECT * FROM dashboard_layers WHERE dashboard_id = ? ORDER BY id").all(D) as any[];
const CB = JSON.stringify({ attr: "fare", valsType: "numeric", breaks: [{ min: 0, max: 10 }, { min: 10, max: 20 }], includeOtherBucket: true });
const TR = JSON.stringify({ enabled: true, xCol: "X", yCol: "Y", trackIdAttr: "TRACKID", trackOrderAttr: "TIMESTAMP" });
const cbAdd = (c: Ctx, extra: object = {}) => ({ tempId: -2, tableId: c.T, config: { renderMode: "classbreak", spatialMode: "latlon", latColumn: "lat", lonColumn: "lon", name: "Fares" }, cb_config: CB, ...extra });

beforeEach(() => {
  resetAiTables();
  db.exec("DELETE FROM dashboard_layers; DELETE FROM dashboard_dynamic_views; DELETE FROM widgets; DELETE FROM ai_session_views");
  __clearLiveSchemaCacheForTest();
  for (const m of ["log", "warn", "error", "info"] as const) vi.spyOn(console, m).mockImplementation(() => {});
  forbidProviderNetwork(kfetch);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  restoreEnv?.();
  restoreEnv = null;
});

describe("Keep of class-break / track layers (153-03)", () => {
  it("KEEP153-1 class-break add stores cb_config verbatim, track_config NULL", async () => {
    const c = await setup();
    const r = await post(c, body(c, { add: [cbAdd(c)] }));
    expect(r.body.reasons ?? []).toEqual([]);
    expect(r.status).toBe(200);
    const row = layerRows(c.D).find((x) => x.id === r.body.idMap.layers["-2"])!;
    expect(row.cb_config).toBe(CB);
    expect(row.track_config).toBeNull();
  });

  it("KEEP153-2 track add stores track_config verbatim, cb_config NULL", async () => {
    const c = await setup();
    const add = { tempId: -2, tableId: c.T, config: { spatialMode: "track", latColumn: "", lonColumn: "", name: "Trips" }, track_config: TR };
    const r = await post(c, body(c, { add: [add] }));
    expect(r.body.reasons ?? []).toEqual([]);
    expect(r.status).toBe(200);
    const row = layerRows(c.D).find((x) => x.id === r.body.idMap.layers["-2"])!;
    expect(row.track_config).toBe(TR);
    expect(row.cb_config).toBeNull();
  });

  it("KEEP153-3 a track/cb column missing from the live table refuses Keep and writes nothing", async () => {
    const c = await setup();
    const before = layerRows(c.D).length;
    const badTr = JSON.stringify({ enabled: true, xCol: "X", yCol: "Y", trackIdAttr: "NOPE_COL", trackOrderAttr: "TIMESTAMP" });
    const r1 = await post(c, body(c, { add: [{ tempId: -2, tableId: c.T, config: { spatialMode: "track" }, track_config: badTr }] }));
    expect(r1.status).toBe(422);
    expect(JSON.stringify(r1.body.reasons)).toContain("NOPE_COL");
    expect(layerRows(c.D).length).toBe(before);
    const r2 = await post(c, body(c, { edit: [{ id: c.L1, cb_config: JSON.stringify({ attr: "MISSING_ATTR", breaks: [] }) }] }));
    expect(r2.status).toBe(422);
    expect(JSON.stringify(r2.body.reasons)).toContain("MISSING_ATTR");
    expect(layerRows(c.D).find((x) => x.id === c.L1)!.cb_config).toBeNull();
  });

  it("KEEP153-4 an add without the fields stores both NULL", async () => {
    const c = await setup();
    const r = await post(c, body(c, { add: [{ tempId: -2, tableId: c.T, config: { renderMode: "points", latColumn: "lat", lonColumn: "lon" } }] }));
    expect(r.status).toBe(200);
    const row = layerRows(c.D).find((x) => x.id === r.body.idMap.layers["-2"])!;
    expect(row.cb_config).toBeNull();
    expect(row.track_config).toBeNull();
  });

  it("KEEP153-5 legendPanelEnabled configSet on a map persists, keeps other keys, and false is not forced", async () => {
    const c = await setup();
    const r = await post(c, body(c, { add: [cbAdd(c)] }, { edit: [{ id: c.M, configSet: { legendPanelEnabled: true } }] }));
    expect(r.body.reasons ?? []).toEqual([]);
    expect(r.status).toBe(200);
    const saved = listWidgets(c.D).find((w) => w.id === c.M)!;
    expect(saved.config.legendPanelEnabled).toBe(true);
    expect(saved.config.show_scale_bar).toBe(true);
    expect(saved.config.layout).toEqual({ x: 0, y: 0, w: 6, h: 8 });
    const b2 = { ...body(c, {}, { edit: [{ id: c.M, configSet: { legendPanelEnabled: false } }] }), baselineVersion: r.body.version };
    const r2 = await post(c, b2);
    expect(r2.status).toBe(200);
    expect(listWidgets(c.D).find((w) => w.id === c.M)!.config.legendPanelEnabled).toBe(false);
  });
});
