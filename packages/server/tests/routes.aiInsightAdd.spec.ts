// Phase 155-06: POST /api/ai/insights/:id/add (scripted provider only, no real AI). INSADD-1..10.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { Server } from "node:http";
import { createApp } from "../src/index";
import { db, createTable, addDashboardTable } from "../src/db";
import { __setAiProviderFactoryForTest } from "../src/lib/ai/providers";
import { ScriptedProvider, type ScriptStep } from "../src/lib/ai/providers/scripted";
import { __clearLiveSchemaCacheForTest } from "../src/lib/ai/liveSchema";
import { __resetInsightsForTest, registerInsight } from "../src/lib/aiInsights";
import type { AiOp } from "@kinetica-bi/shared";
import { forbidProviderNetwork } from "./helpers/aiTestKit";
import { enableAiEnv, sessionFor, makeRole, makeDashboard, resetAiTables, mockKinetica, validAsk, readSse, listenApp, toolCall, TOOLS_DONE, finalText, addWidgetArgs } from "./helpers/aiRouteKit";

const realFetch = globalThis.fetch;
let restoreEnv: (() => void) | null = null;
let servers: Server[] = [];
let base = "";
let dashId = 0;
let tableId = 0;
let dee: { cookie: string }, eve: { cookie: string }, vic: { cookie: string }, nora: { cookie: string };
let factoryCalls = 0;

const EMPTY = { widgets: [], layers: [], dynamicViews: [], filters: [] };

async function boot(env: Record<string, string> = { AI_DATA_ACCESS: "query" }): Promise<void> {
  restoreEnv?.();
  restoreEnv = enableAiEnv(env);
  const app = await createApp();
  const l = await listenApp(app);
  servers.push(l.server);
  base = l.base;
}

beforeEach(async () => {
  resetAiTables();
  db.exec("DELETE FROM widgets");
  __clearLiveSchemaCacheForTest();
  __resetInsightsForTest();
  factoryCalls = 0;
  forbidProviderNetwork(mockKinetica({ probes: { "fleet.trips": ["zone", "fare"] } }));
  await boot();
  const role = makeRole("aiviewer", ["dashboards:view", "ai:use"]);
  dashId = makeDashboard([role, "designer"]).id;
  tableId = createTable({ schema: "fleet", name: "trips", columns: { zone: "string", fare: "double" } }).id;
  addDashboardTable(dashId, tableId);
  dee = sessionFor("dee", ["designer"]);
  eve = sessionFor("eve", ["designer"]);
  vic = sessionFor("vic", [role]);
  nora = sessionFor("nora", [makeRole("noai", ["dashboards:view"])]);
  __setAiProviderFactoryForTest(() => {
    factoryCalls++;
    return new ScriptedProvider([finalText("unused")]);
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  __setAiProviderFactoryForTest(null);
  for (const s of servers) s.close();
  servers = [];
  restoreEnv?.();
  restoreEnv = null;
});

const widget = (tempId: number, title: string, config: Record<string, unknown>): AiOp =>
  ({ op: "add_widget", tempId, type: "bar", title, config }) as unknown as AiOp;
const heldOps = (): AiOp[] => [
  widget(-1, "A", { tableId, metric: "fare", aggregation: "sum", groupByColumn: "zone" }),
  { op: "add_dynamic_view", tempId: -2, name: "Zone fares", spec: { baseTableId: tableId, groupBy: [{ column: "zone" }], aggregates: [{ fn: "avg", column: "fare", as: "avg_fare" }] } } as unknown as AiOp,
  widget(-3, "B", { dynamicViewId: -2, metric: "avg_fare", aggregation: "sum", groupByColumn: "zone" }),
];
const insertInsightRow = (username = "dee"): number => {
  const info = db
    .prepare("INSERT INTO ai_audit (ts_ms, username, dashboard_id, request_id, question, status, outcome, counted, kind, changes_json) VALUES (?, ?, ?, 'r', 'Find insights', 'final', 'ok', 1, 'insights', ?)")
    .run(Date.now(), username, dashId, JSON.stringify({ applied: [], rejected: [], findings: [{ headline: "A", chart: "Bar: a" }] }));
  return Number(info.lastInsertRowid);
};
const seed = (username = "dee"): number => {
  const auditId = insertInsightRow(username);
  registerInsight({
    auditId, username, dashboardId: dashId, ops: heldOps(), now: Date.now(),
    findings: [{ headline: "A", chart: "Bar: a", idxs: [0] }, { headline: "B", chart: "Bar: b", idxs: [1, 2] }, { headline: "C", chart: "", idxs: [] }],
  });
  return auditId;
};
const add = (id: number | string, body: unknown, who: { cookie: string } | null = dee) =>
  realFetch(`${base}/api/ai/insights/${id}/add`, { method: "POST", headers: { "Content-Type": "application/json", ...(who ? { Cookie: who.cookie } : {}) }, body: JSON.stringify(body) });
const rowOf = (id: number) => db.prepare("SELECT outcome, changes_json FROM ai_audit WHERE id=?").get(id) as { outcome: string; changes_json: string };
const count = () => (db.prepare("SELECT COUNT(*) AS n FROM ai_audit").get() as { n: number }).n;
const snapWidget = (id: number) => ({ id, type: "bar", title: "S", tableId, layout: { x: 0, y: 0, w: 18, h: 30 } });

describe("Add chart (insights)", () => {
  it("INSADD-1 adds one held chart: re-checked op returned, recorded on the run's row, no new row, no provider", async () => {
    const id = seed();
    const before = count();
    const r = await add(id, { index: 0, snapshot: EMPTY });
    expect(r.status).toBe(200);
    const b = await r.json();
    expect(b).toMatchObject({ outcome: "added", headline: "A", chart: "Bar: a" });
    expect(b.accepted).toHaveLength(1);
    expect(b.accepted[0]).toMatchObject({ op: "add_widget", tempId: -1 });
    expect(b.accepted[0].layout).toBeDefined();
    expect(b.applied).toHaveLength(1);
    const row = rowOf(id);
    expect(row.outcome).toBe("ok");
    const ch = JSON.parse(row.changes_json);
    expect(ch.added).toEqual(["A"]);
    expect(ch.applied).toEqual(b.applied);
    expect(count()).toBe(before);
    expect(factoryCalls).toBe(0);
  });

  it("INSADD-2 each finding is added once, independently", async () => {
    const id = seed();
    expect((await add(id, { index: 0, snapshot: EMPTY })).status).toBe(200);
    const again = await add(id, { index: 0, snapshot: EMPTY });
    expect(again.status).toBe(409);
    expect((await again.json()).code).toBe("AI_INSIGHT_ADDED");
    expect((await add(id, { index: 1, snapshot: EMPTY })).status).toBe(200);
  });

  it("INSADD-3 temp ids are renumbered below the snapshot's, the view binding follows", async () => {
    const id = seed();
    const snapshot = {
      ...EMPTY,
      widgets: [snapWidget(-1), snapWidget(-2)],
      dynamicViews: [{ id: -5, name: "Old", baseTableId: tableId, aggregated: true, columns: [{ name: "zone", type: "string" }, { name: "n", type: "long" }] }],
    };
    const r = await add(id, { index: 1, snapshot });
    expect(r.status).toBe(200);
    const b = await r.json();
    expect(b.accepted.map((o: any) => [o.op, o.tempId])).toEqual([["add_dynamic_view", -6], ["add_widget", -7]]);
    expect(b.accepted[1].config.dynamicViewId).toBe(-6);
  });

  it("INSADD-4 text-only is 422, bad bodies are 400", async () => {
    const id = seed();
    const t = await add(id, { index: 2, snapshot: EMPTY });
    expect(t.status).toBe(422);
    expect((await t.json()).code).toBe("AI_INSIGHT_NO_CHART");
    for (const body of [{ index: 3, snapshot: EMPTY }, { index: 0 }, { index: 0, snapshot: EMPTY, extra: 1 }, { index: -1, snapshot: EMPTY }]) {
      const r = await add(id, body);
      expect(r.status).toBe(400);
      expect((await r.json()).code).toBe("AI_INSIGHT_BAD_REQUEST");
    }
    expect((await add("abc", { index: 0, snapshot: EMPTY })).status).toBe(400);
  });

  it("INSADD-5 a failed re-check returns none, changes nothing, the finding stays addable", async () => {
    const id = seed();
    forbidProviderNetwork(mockKinetica({ probes: { "fleet.trips": ["zone"] } }));
    __clearLiveSchemaCacheForTest();
    const r = await add(id, { index: 0, snapshot: EMPTY });
    expect(r.status).toBe(200);
    const b = await r.json();
    expect(b.outcome).toBe("none");
    expect(b.failed).toHaveLength(1);
    expect(b.failed[0].reasons.join(" ")).toContain("fare");
    expect(JSON.parse(rowOf(id).changes_json).added).toBeUndefined();
    forbidProviderNetwork(mockKinetica({ probes: { "fleet.trips": ["zone", "fare"] } }));
    __clearLiveSchemaCacheForTest();
    expect((await (await add(id, { index: 0, snapshot: EMPTY })).json()).outcome).toBe("added");
  });

  it("INSADD-6 another user's run looks like an unknown one", async () => {
    const id = seed();
    const r = await add(id, { index: 0, snapshot: EMPTY }, eve);
    expect(r.status).toBe(404);
    expect((await r.json()).code).toBe("AI_INSIGHT_NOT_FOUND");
  });

  it("INSADD-7 expired or restarted run is 410, unknown id is 404", async () => {
    const id = seed();
    __resetInsightsForTest();
    const r = await add(id, { index: 0, snapshot: EMPTY });
    expect(r.status).toBe(410);
    expect(await r.json()).toEqual({ error: "These findings expired. Run Find insights again.", code: "AI_INSIGHT_GONE" });
    expect((await add(999999, { index: 0, snapshot: EMPTY })).status).toBe(404);
  });

  it("INSADD-8 Viewer AI modes for a user without edit rights", async () => {
    const id = seed("vic");
    db.prepare("UPDATE dashboards SET viewer_ai='off' WHERE id=?").run(dashId);
    const off = await add(id, { index: 0, snapshot: EMPTY }, vic);
    expect(off.status).toBe(423);
    expect((await off.json()).code).toBe("AI_VIEWER_OFF");
    db.prepare("UPDATE dashboards SET viewer_ai='answers_filters' WHERE id=?").run(dashId);
    const af = await add(id, { index: 0, snapshot: EMPTY }, vic);
    expect(af.status).toBe(403);
    expect(await af.json()).toEqual({ error: "This dashboard lets the AI answer questions and apply filters, not add charts.", code: "AI_INSIGHT_VIEWER_AF" });
    db.prepare("UPDATE dashboards SET viewer_ai='session_only' WHERE id=?").run(dashId);
    const ok = await add(id, { index: 0, snapshot: EMPTY }, vic);
    expect(ok.status).toBe(200);
    expect((await ok.json()).outcome).toBe("added");
  });

  it("INSADD-9 AI disabled is 503, no ai:use is 403, no session is 401", async () => {
    const id = seed();
    expect((await add(id, { index: 0, snapshot: EMPTY }, nora)).status).toBe(403);
    expect((await add(id, { index: 0, snapshot: EMPTY }, null)).status).toBe(401);
    restoreEnv?.();
    restoreEnv = null;
    for (const s of servers) s.close();
    servers = [];
    const app = await createApp();
    const l = await listenApp(app);
    servers.push(l.server);
    base = l.base;
    const r = await add(id, { index: 0, snapshot: EMPTY });
    expect(r.status).toBe(503);
    expect((await r.json()).code).toBe("AI_NOT_CONFIGURED");
  });

  it("INSADD-10 end to end: insights run on the ask route, a later answer reuses -1, Add chart still succeeds", async () => {
    const run = (steps: ScriptStep[], over: Record<string, unknown>) => {
      __setAiProviderFactoryForTest(() => {
        factoryCalls++;
        return new ScriptedProvider(steps);
      });
      return realFetch(`${base}/api/ai/ask`, { method: "POST", headers: { "Content-Type": "application/json", Cookie: dee.cookie }, body: JSON.stringify(validAsk(dashId, over)) });
    };
    const first = await readSse(
      await run(
        [
          [toolCall("a", "add_widget", addWidgetArgs(tableId, { tempId: -1, type: "bar", title: "Avg fare by zone" })), TOOLS_DONE],
          [toolCall("r", "report_findings", { findings: [{ headline: "Zone A fares are 2x zone B", explanation: "Average fare is $20 in A and $10 in B.", chart: "Bar: average fare by zone", widgetTempId: -1 }, { headline: "Fares are flat", explanation: "Within 3%.", chart: "None" }] }), TOOLS_DONE],
          finalText("Here is what stands out."),
        ],
        { question: "Find insights", mode: "insights", snapshot: EMPTY },
      ),
    );
    const answerId = first.find((e) => e.event === "result")!.data.answerId as number;
    const second = await readSse(await run([[toolCall("b", "add_widget", addWidgetArgs(tableId, { tempId: -1, title: "Later" })), TOOLS_DONE], finalText("Added.")], { question: "Add a chart", snapshot: EMPTY }));
    const op = second.find((e) => e.event === "result")!.data.ops[0];
    expect(op.tempId).toBe(-1);
    const callsBefore = factoryCalls;
    const r = await add(answerId, { index: 0, snapshot: { ...EMPTY, widgets: [{ ...snapWidget(-1), layout: op.layout }] } });
    expect(r.status).toBe(200);
    const b = await r.json();
    expect(b.outcome).toBe("added");
    expect(b.accepted[0].tempId).toBeLessThan(-1);
    expect(factoryCalls).toBe(callsBefore);
  });
});
