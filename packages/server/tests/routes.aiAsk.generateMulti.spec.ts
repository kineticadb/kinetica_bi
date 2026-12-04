// Phase 154-06: multi-table generate on the real ask route (scripted provider only).
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { Server } from "node:http";
import { createApp } from "../src/index";
import { db, createWidget, createTable, addDashboardTable } from "../src/db";
import { __setAiProviderFactoryForTest } from "../src/lib/ai/providers";
import { ScriptedProvider, type ScriptStep } from "../src/lib/ai/providers/scripted";
import { __clearLiveSchemaCacheForTest } from "../src/lib/ai/liveSchema";
import { buildGenerateRecipe, GENERATE_ASK_JOIN_NUDGE, GENERATE_TOO_FEW_MESSAGE } from "../src/lib/ai/generateMode";
import { forbidProviderNetwork } from "./helpers/aiTestKit";
import { enableAiEnv, sessionFor, makeDashboard, resetAiTables, mockKinetica, validAsk, readSse, listenApp, toolCall, TOOLS_DONE, finalText, addWidgetArgs } from "./helpers/aiRouteKit";

const realFetch = globalThis.fetch;
let restoreEnv: (() => void) | null = null;
let servers: Server[] = [];
let provider: ScriptedProvider;
let kineticaUrls: string[] = [];

const AI_ONLY = (id: number) => ({ widgets: [{ id, type: "ai", title: "AI Assistant" }], layers: [], dynamicViews: [], filters: [] });
const TRIPS = { zone_id: "string", fare: "double", pickup_datetime: "timestamp" };
const SHOW = {
  "fleet.trips": { table_names: ["fleet.trips"], properties: [{ zone_id: ["data", "shard_key"] }], table_descriptions: [[]], sizes: [7654321] },
  "fleet.zones": { table_names: ["fleet.zones"], properties: [{ zone_id: ["data"] }], table_descriptions: [["REPLICATED"]], sizes: [263917] },
};

function stubKinetica(showTables?: Record<string, unknown>) {
  const inner = mockKinetica({
    probes: { "fleet.trips": ["zone_id", "fare", "pickup_datetime"], "fleet.zones": ["zone_id", "borough"], "fleet.vendors": ["vendor_name", "rating"] },
    ...(showTables ? { showTables } : {}),
  });
  forbidProviderNetwork(((u: RequestInfo | URL, i?: RequestInit) => {
    kineticaUrls.push(String(u));
    return inner(u, i);
  }) as typeof fetch);
}

async function boot(opts: { second?: "zones" | "vendors" | "none"; showTables?: Record<string, unknown> } = {}) {
  restoreEnv = enableAiEnv({});
  stubKinetica(opts.showTables);
  const app = await createApp();
  const { base, server } = await listenApp(app);
  servers.push(server);
  const dash = makeDashboard();
  const trips = createTable({ schema: "fleet", name: "trips", columns: TRIPS });
  addDashboardTable(dash.id, trips.id);
  let other: { id: number } | undefined;
  const second = opts.second ?? "zones";
  if (second === "zones") other = createTable({ schema: "fleet", name: "zones", columns: { zone_id: "string", borough: "string" } });
  if (second === "vendors") other = createTable({ schema: "fleet", name: "vendors", columns: { vendor_name: "string", rating: "double" } });
  if (other) addDashboardTable(dash.id, other.id);
  const user = sessionFor("dee", ["designer"]);
  const ai = createWidget(dash.id, { title: "AI Assistant", type: "ai", position: 0, config: {} });
  db.prepare("UPDATE dashboards SET generated_by='dee', generated_pending_at=? WHERE id=?").run(Date.now(), dash.id);
  const ask = async (over: Record<string, unknown> = {}) => {
    const res = await realFetch(`${base}/api/ai/ask`, { method: "POST", headers: { "Content-Type": "application/json", Cookie: user.cookie }, body: JSON.stringify(validAsk(dash.id, { question: "Create a starter dashboard from these tables.", snapshot: AI_ONLY(ai.id), ...over })) });
    return { res, evs: await readSse(res) };
  };
  return { dash, trips, other: other!, ask };
}

beforeEach(() => {
  resetAiTables();
  db.exec("DELETE FROM widgets");
  __clearLiveSchemaCacheForTest();
  kineticaUrls = [];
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
const sysText = (i = 0) => provider.requests[i].system;
const auditRow = () => db.prepare("SELECT * FROM ai_audit").get() as any;
const resultOf = (evs: { event: string; data: any }[]) => evs.find((e) => e.event === "result")?.data;
const errorOf = (evs: { event: string; data: any }[]) => evs.find((e) => e.event === "error")?.data;
const QUESTION = "Shall I join them?";
const CHOICES = "Choices:\n- Join trips to zones on zone_id (left)\n- Keep tables separate";
const ASK_REPLY = `I'd join trips to zones on zone_id (left).\n${QUESTION}\n${CHOICES}`;
const JOIN_TEXT = "Join trips to zones on zone_id (left)";
const widgetAdds = (tableA: number, tableB: number) => [
  toolCall("w1", "add_widget", addWidgetArgs(tableA, { tempId: -1, type: "bignumber", title: "Trips", metric: "fare", aggregation: "count", groupBy: undefined })),
  toolCall("w2", "add_widget", addWidgetArgs(tableA, { tempId: -2, type: "bignumber", title: "Fares", metric: "fare", aggregation: "sum", groupBy: undefined })),
  toolCall("w3", "add_widget", addWidgetArgs(tableA, { tempId: -3, type: "bar", title: "By zone", groupBy: "zone_id" })),
  toolCall("w4", "add_widget", addWidgetArgs(tableB, { tempId: -4, type: "records", title: "Rows", metric: undefined, aggregation: undefined, groupBy: undefined })),
];

describe("multi-table generate on the ask route", () => {
  it("GENMASK-1 ask first: multi recipe + joinFacts, join question returned as a clarification", async () => {
    const { ask } = await boot({ showTables: SHOW });
    script([finalText(ASK_REPLY)]);
    const { evs } = await ask();
    expect(sysText()).toContain("The first table listed is the main table");
    expect(sysText()).toContain('"joinFacts"');
    expect(sysText()).toContain(JOIN_TEXT);
    expect(sysText()).not.toContain("this dashboard was just created from the table listed above");
    expect(sysText()).toContain("Use at most 30 tool calls");
    const r = resultOf(evs);
    expect(errorOf(evs)).toBeUndefined();
    expect(r.ops).toEqual([]);
    expect(r.clarifications).toContainEqual({ kind: "choose_option", question: QUESTION, options: [{ id: "1", label: JOIN_TEXT }, { id: "2", label: "Keep tables separate" }] });
    expect(auditRow()).toMatchObject({ kind: "generate", outcome: "ok" });
    expect(provider.requests).toHaveLength(1);
  });

  it("GENMASK-2 a reply without choices gets one ask-specific nudge", async () => {
    const { ask } = await boot({ showTables: SHOW });
    script([finalText("Let me think."), finalText(`Join?\n${CHOICES}`)]);
    const { evs } = await ask();
    expect(provider.requests).toHaveLength(2);
    const msgs = provider.requests[1].messages;
    expect(msgs[msgs.length - 1]).toMatchObject({ role: "user", text: GENERATE_ASK_JOIN_NUDGE });
    expect(resultOf(evs).clarifications.some((c: any) => c.kind === "choose_option")).toBe(true);
  });

  it("GENMASK-3 no answer to the nudge fails as too few", async () => {
    const { ask } = await boot({ showTables: SHOW });
    script([finalText("a"), finalText("b")]);
    const { evs } = await ask();
    expect(errorOf(evs)).toEqual({ code: "AI_PROVIDER_ERROR", message: GENERATE_TOO_FEW_MESSAGE });
    expect(auditRow()).toMatchObject({ outcome: "provider_error", outcome_detail: "generate_too_few", kind: "generate" });
  });

  it("GENMASK-4 pick then build: joined view with the planner keys, 4 widgets, server bands", async () => {
    const { trips, other, ask } = await boot({ showTables: SHOW });
    script([
      [toolCall("v", "add_dynamic_view", {
        tempId: -1, name: "Trips by borough", baseTableId: trips.id,
        joins: [{ tableId: other.id, type: "left", on: [{ leftTable: 0, left: "zone_id", right: "zone_id" }] }],
        groupBy: [{ table: 1, column: "borough" }],
        aggregates: [{ fn: "count", as: "trips" }, { fn: "sum", column: "fare", as: "fares" }],
      }), TOOLS_DONE],
      [
        toolCall("w1", "add_widget", { tempId: -2, type: "bignumber", title: "Trips", dynamicViewId: -1, metric: "trips", aggregation: "sum" }),
        toolCall("w2", "add_widget", { tempId: -3, type: "bignumber", title: "Fares", dynamicViewId: -1, metric: "fares", aggregation: "sum" }),
        toolCall("w3", "add_widget", { tempId: -4, type: "bar", title: "By borough", dynamicViewId: -1, metric: "trips", aggregation: "sum", groupBy: "borough" }),
        toolCall("w4", "add_widget", addWidgetArgs(other.id, { tempId: -5, type: "records", title: "Zones", metric: undefined, aggregation: undefined, groupBy: undefined })),
        TOOLS_DONE,
      ],
      finalText("Joined trips to zones on zone_id (left)."),
    ]);
    const { evs } = await ask({ question: JOIN_TEXT, turns: [{ question: "Create a starter dashboard from these tables.", answer: QUESTION, changes: [] }] });
    expect(sysText()).toContain("copy joins from joinFacts");
    expect(sysText()).not.toContain("Do not call add_widget, add_dynamic_view");
    expect(errorOf(evs)).toBeUndefined();
    const r = resultOf(evs);
    const dv = r.ops.find((o: any) => o.op === "add_dynamic_view");
    expect(dv).toBeTruthy();
    expect(dv.spec.joins[0]).toEqual({ tableId: other.id, type: "left", on: [{ leftFrom: 0, left: "zone_id", right: "zone_id" }] });
    // the copy-ready joins in joinFacts use the tool's own key names (leftTable), so a verbatim copy passes the tool schema
    expect(sysText()).toContain('"leftTable":0');
    expect(sysText()).not.toContain("leftFrom");
    const w = r.ops.filter((o: any) => o.op === "add_widget");
    expect(w).toHaveLength(4);
    for (const o of w) expect(o.layout).toBeTruthy();
    expect(auditRow()).toMatchObject({ kind: "generate", outcome: "ok" });
  });

  it("GENMASK-5 no clear key: builds straight away, facts say why", async () => {
    const { trips, other, ask } = await boot({ second: "vendors" });
    script([[...widgetAdds(trips.id, other.id), TOOLS_DONE], finalText("No shared key column, so separate charts.")]);
    const { evs } = await ask();
    expect(sysText()).toContain("has no shared key column");
    expect(sysText()).toContain('"choices":[]');
    expect(sysText()).toContain("copy joins from joinFacts");
    expect(errorOf(evs)).toBeUndefined();
    expect(resultOf(evs).ops.filter((o: any) => o.op === "add_widget")).toHaveLength(4);
  });

  it("GENMASK-6 soft enforcement: building in the first answer is kept", async () => {
    const { trips, other, ask } = await boot({ showTables: SHOW });
    script([[...widgetAdds(trips.id, other.id), TOOLS_DONE], finalText("Built it.")]);
    const { evs } = await ask();
    expect(errorOf(evs)).toBeUndefined();
    expect(resultOf(evs).ops.filter((o: any) => o.op === "add_widget")).toHaveLength(4);
  });

  it("GENMASK-7 storage facts reach the planner as classes, never counts", async () => {
    const { ask } = await boot({ showTables: SHOW });
    script([finalText(ASK_REPLY)]);
    await ask();
    expect(sysText()).toContain("replicated");
    expect(sysText()).toContain('"size":"large"');
    expect(sysText()).toContain('"size":"small"');
    const wire = JSON.stringify(provider.requests);
    expect(wire).not.toContain("7654321");
    expect(wire).not.toContain("263917");
  });

  it("GENMASK-8 one table: single-table recipe, 20 steps, no /show/table call", async () => {
    const { trips, ask } = await boot({ second: "none" });
    script([[...widgetAdds(trips.id, trips.id), TOOLS_DONE], finalText("Built a starter dashboard.")]);
    await ask();
    expect(sysText()).toContain(buildGenerateRecipe("schema"));
    expect(sysText()).not.toContain("joinFacts");
    expect(sysText()).toContain("Use at most 20 tool calls");
    expect(kineticaUrls.some((u) => u.endsWith("/show/table"))).toBe(false);
  });
});
