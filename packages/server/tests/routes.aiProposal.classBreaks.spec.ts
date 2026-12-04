// 153 (AILAYER-V22-02): an approve-first class-break layer holds STAMPED breaks; Apply re-uses them (zero break SQL).
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { Server } from "node:http";
import { createApp } from "../src/index";
import { db } from "../src/db";
import { __setAiProviderFactoryForTest } from "../src/lib/ai/providers";
import { ScriptedProvider } from "../src/lib/ai/providers/scripted";
import { __clearLiveSchemaCacheForTest } from "../src/lib/ai/liveSchema";
import { setAiPrefs } from "../src/lib/aiFeedback";
import { __resetProposalsForTest } from "../src/lib/aiProposals";
import { forbidProviderNetwork } from "./helpers/aiTestKit";
import { enableAiEnv, sessionFor, makeDashboard, makeTableOn, resetAiTables, mockKinetica, validAsk, readSse, listenApp, toolCall, TOOLS_DONE, finalText } from "./helpers/aiRouteKit";

const realFetch = globalThis.fetch;
let restoreEnv: (() => void) | null = null;
let servers: Server[] = [];
let statements: string[] = [];

const kbody = (result: unknown) => ({ status: "OK", message: "", data_type: "execute_sql_response", data_str: JSON.stringify({ json_encoded_response: JSON.stringify(result) }) });
const isBreakSql = (s: string) => s.includes("NTILE(") || s.includes("STDDEV(") || s.includes("GROUP BY");

beforeEach(() => {
  resetAiTables();
  db.exec("DELETE FROM widgets");
  __resetProposalsForTest();
  __clearLiveSchemaCacheForTest();
  statements = [];
});
afterEach(() => {
  vi.unstubAllGlobals();
  __setAiProviderFactoryForTest(null);
  for (const s of servers) s.close();
  servers = [];
  restoreEnv?.();
  restoreEnv = null;
});

describe("approve-first class-break layer", () => {
  it("PROP153-1: held op carries stamped breaks; Apply runs no break SQL", async () => {
    const probes = mockKinetica({ probes: { "fleet.trips": ["zone", "fare", "pickup_datetime"] } });
    forbidProviderNetwork((async (url: RequestInfo | URL, init?: RequestInit) => {
      const stmt = String(JSON.parse(String(init?.body ?? "{}")).statement ?? "");
      statements.push(stmt);
      const ok = (r: unknown) => new Response(JSON.stringify(kbody(r)), { status: 200 });
      if (stmt.includes("NTILE(")) return ok({ column_1: [1, 2, 3, 4, 5], column_2: [10, 20, 30, 40, 50] });
      if (stmt.includes("STDDEV(")) return ok({ column_1: [10], column_2: [90], column_3: [50], column_4: [12] });
      return probes(url, init);
    }) as typeof fetch);
    restoreEnv = enableAiEnv();
    const app = await createApp();
    const { base, server } = await listenApp(app);
    servers.push(server);
    const dash = makeDashboard();
    const table = makeTableOn(dash.id);
    const dee = sessionFor("dee", ["designer"]);
    setAiPrefs("dee", { approveFirst: true }, Date.now());
    const snapshot = {
      widgets: [{ id: 500, type: "map", title: "Trips map" }],
      layers: [{ id: 501, widgetId: 500, tableId: table.id, renderMode: "raster", spatialMode: "latlon", title: "Pickups" }],
      dynamicViews: [], filters: [],
    };
    __setAiProviderFactoryForTest(() => new ScriptedProvider([
      [toolCall("p", "patch", { targetKind: "layer", targetId: 501, changes: { renderMode: "classbreak", classBreaks: { column: "fare" } } }), TOOLS_DONE],
      finalText("Proposed."),
    ]));
    const res = await realFetch(`${base}/api/ai/ask`, { method: "POST", headers: { "Content-Type": "application/json", Cookie: dee.cookie }, body: JSON.stringify(validAsk(dash.id, { question: "Colour by fare", snapshot })) });
    const result = (await readSse(res)).find((e) => e.event === "result")!.data;
    expect(result.proposed).toBe(true);
    expect(result.ops).toHaveLength(1);
    const held = result.ops[0].action.configPatch.classBreaks;
    expect(Array.isArray(held.breaks)).toBe(true);
    expect(held.breaks.length).toBeGreaterThanOrEqual(2);
    expect(statements.filter((s) => s.includes("NTILE("))).toHaveLength(1);

    statements.length = 0;
    const ap = await realFetch(`${base}/api/ai/proposals/${result.answerId}/apply`, { method: "POST", headers: { "Content-Type": "application/json", Cookie: dee.cookie }, body: JSON.stringify({ selected: [0], snapshot }) });
    expect(ap.status).toBe(200);
    const body = (await ap.json()) as any;
    expect(body.outcome).toBe("applied");
    expect(body.accepted[0].action.configPatch.classBreaks.breaks).toEqual(held.breaks);
    expect(statements.filter(isBreakSql)).toEqual([]);
  });
});
