// 153 (AILAYER-V22-02, Option A): computed class-break values reach only the op (-> browser fold -> WMS); never the provider, the AI audit or a follow-up.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { Server } from "node:http";
import { buildAskSnapshot } from "@kinetica-bi/shared";
import { createApp } from "../src/index";
import { db } from "../src/db";
import { __setAiProviderFactoryForTest } from "../src/lib/ai/providers";
import { ScriptedProvider, type ScriptStep } from "../src/lib/ai/providers/scripted";
import { __clearLiveSchemaCacheForTest } from "../src/lib/ai/liveSchema";
import { forbidProviderNetwork } from "./helpers/aiTestKit";
import { enableAiEnv, sessionFor, makeDashboard, makeTableOn, resetAiTables, mockKinetica, validAsk, readSse, listenApp, toolCall, TOOLS_DONE, finalText } from "./helpers/aiRouteKit";

const realFetch = globalThis.fetch;
let restoreEnv: (() => void) | null = null;
let servers: Server[] = [];
let provider: ScriptedProvider;
let statements: string[] = [];
let topValues: string[] = ["SENTINEL_CAT_7Q", "SENTINEL_CAT_8R"];

const kbody = (result: unknown) => ({ status: "OK", message: "", data_type: "execute_sql_response", data_str: JSON.stringify({ json_encoded_response: JSON.stringify(result) }) });
const COLS = ["zone", "fare", "pickup_datetime"];
const LEAKS = [/1337[13]\d{3}/, /SENTINEL/];

function kinetica(): typeof fetch {
  const probes = mockKinetica({ probes: { "fleet.trips": COLS } });
  return (async (url: RequestInfo | URL, init?: RequestInit) => {
    const stmt = String(JSON.parse(String(init?.body ?? "{}")).statement ?? "");
    statements.push(stmt);
    const ok = (r: unknown) => new Response(JSON.stringify(kbody(r)), { status: 200 });
    if (stmt.includes("NTILE(")) return ok({ column_1: [1, 2, 3, 4, 5], column_2: [13371337.25, 13371340.5, 13371345.5, 13371360.5, 13371380.5] });
    if (stmt.includes("STDDEV(")) return ok({ column_1: [13371337.25], column_2: [13371399.75], column_3: [13371350.5], column_4: [3.125] });
    if (stmt.includes("GROUP BY")) return ok({ column_1: topValues });
    return probes(url, init);
  }) as typeof fetch;
}

const SAVED_LAYER = 501;
const baseSnapshot = (tableId: number) => ({
  widgets: [{ id: 500, type: "map", title: "Trips map" }],
  layers: [{ id: SAVED_LAYER, widgetId: 500, tableId, renderMode: "raster", spatialMode: "latlon", title: "Pickups" }],
  dynamicViews: [], filters: [],
});

async function boot(env: Record<string, string> = {}) {
  restoreEnv = enableAiEnv(env);
  forbidProviderNetwork(kinetica());
  const app = await createApp();
  const { base, server } = await listenApp(app);
  servers.push(server);
  const dash = makeDashboard();
  const table = makeTableOn(dash.id);
  const user = sessionFor("dee", ["designer"]);
  const ask = async (over: Record<string, unknown> = {}) => {
    const res = await realFetch(`${base}/api/ai/ask`, { method: "POST", headers: { "Content-Type": "application/json", Cookie: user.cookie }, body: JSON.stringify(validAsk(dash.id, { question: "Colour the pickups by fare", snapshot: baseSnapshot(table.id), ...over })) });
    return { res, evs: await readSse(res) };
  };
  return { table, ask };
}

beforeEach(() => {
  resetAiTables();
  db.exec("DELETE FROM widgets");
  __clearLiveSchemaCacheForTest();
  statements = [];
  topValues = ["SENTINEL_CAT_7Q", "SENTINEL_CAT_8R"];
});
afterEach(() => {
  vi.unstubAllGlobals();
  __setAiProviderFactoryForTest(null);
  for (const s of servers) s.close();
  servers = [];
  restoreEnv?.();
  restoreEnv = null;
});

const script = (steps: ScriptStep[]) => {
  provider = new ScriptedProvider(steps);
  __setAiProviderFactoryForTest(() => provider);
};
const cbPatch = (column: string, method?: string) =>
  toolCall("p", "patch", { targetKind: "layer", targetId: SAVED_LAYER, changes: { renderMode: "classbreak", classBreaks: { column, ...(method ? { method } : {}) } } });
const resultOf = (evs: { event: string; data: any }[]) => evs.find((e) => e.event === "result")?.data;
const cbOp = (r: any) => r.ops.find((o: any) => o.op === "patch" && o.action?.configPatch?.classBreaks);
const auditRows = () => JSON.stringify(db.prepare("SELECT * FROM ai_audit").all());
const noLeak = (s: string) => { for (const re of LEAKS) expect(s).not.toMatch(re); };

describe("class breaks never reach the provider or the audit", () => {
  it("LEAK153-1: schema mode, numeric quantile", async () => {
    const { ask } = await boot();
    script([[cbPatch("fare"), TOOLS_DONE], finalText("Coloured by fare.")]);
    const { evs } = await ask();
    const r = resultOf(evs);
    expect(r).toBeDefined();
    const op = cbOp(r);
    expect(op).toBeDefined(); // positive control: the port ran
    const breaks = op.action.configPatch.classBreaks.breaks;
    expect(JSON.stringify(breaks)).toMatch(/1337[13]\d{3}/);
    const outbound = JSON.stringify(provider.requests);
    noLeak(outbound);
    noLeak(auditRows());
    expect(outbound).toContain("colour by fare");
    expect(statements.some((s) => s.includes("NTILE("))).toBe(true);
  });

  it("LEAK153-2: query mode, top values", async () => {
    const { ask } = await boot({ AI_DATA_ACCESS: "query" });
    script([[cbPatch("zone", "top_values"), TOOLS_DONE], finalText("Coloured by zone.")]);
    const { evs } = await ask();
    const r = resultOf(evs);
    expect(r).toBeDefined();
    const op = cbOp(r);
    expect(op).toBeDefined();
    expect(JSON.stringify(op.action.configPatch.classBreaks.breaks)).toContain("SENTINEL_CAT_7Q");
    noLeak(JSON.stringify(provider.requests));
    noLeak(auditRows());
  });

  it("LEAK153-3: too few classes is refused with a fixed reason and no value", async () => {
    topValues = ["SENTINEL_ONLY_9Z"];
    const { ask } = await boot();
    script([[cbPatch("zone", "top_values"), TOOLS_DONE], finalText("Could not.")]);
    const { evs } = await ask();
    const r = resultOf(evs);
    expect(r).toBeDefined();
    expect(statements.some((s) => s.includes("GROUP BY"))).toBe(true); // the port ran
    expect(cbOp(r)).toBeUndefined();
    const outbound = JSON.stringify(provider.requests);
    expect(outbound).toContain("column zone has too few distinct values for classes; use another column or a point layer");
    noLeak(outbound);
    noLeak(auditRows());
  });

  it("LEAK153-4: a follow-up turn carries the layer names but no values", async () => {
    const { table, ask } = await boot();
    script([[cbPatch("fare"), TOOLS_DONE], finalText("Coloured by fare.")]);
    const first = resultOf((await ask()).evs);
    const breaks = cbOp(first).action.configPatch.classBreaks.breaks;
    expect(JSON.stringify(breaks)).toMatch(/1337[13]\d{3}/); // positive control
    const snapshot = buildAskSnapshot({
      widgets: [{ id: 500, type: "map", title: "Trips map", config: {} }] as never,
      layouts: {},
      layers: [{ id: SAVED_LAYER, table_id: table.id, config: { renderMode: "classbreak", name: "Pickups", spatialMode: "latlon" }, cb_config: { attribute: "fare", valsType: "numeric", breaks } }] as never,
      dynamicViews: [],
    });
    script([finalText("Anything else?")]);
    __clearLiveSchemaCacheForTest();
    await ask({ question: "And now?", snapshot, turns: [{ question: "Colour the pickups by fare", answer: "Coloured by fare.", changes: (first.applied as string[]).map((label) => ({ label, status: "applied" })) }] });
    const outbound = JSON.stringify(provider.requests);
    expect(outbound).toContain("fare");
    noLeak(outbound);
  });
});
