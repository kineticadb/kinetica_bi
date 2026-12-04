// Phase 155-04: Find insights on the real ask route (scripted provider only). INSASK-1..10.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { Server } from "node:http";
import { createApp } from "../src/index";
import { db, createWidget } from "../src/db";
import { __setAiProviderFactoryForTest } from "../src/lib/ai/providers";
import { ScriptedProvider, type ScriptStep } from "../src/lib/ai/providers/scripted";
import { __clearLiveSchemaCacheForTest } from "../src/lib/ai/liveSchema";
import { __resetInsightsForTest, getInsight } from "../src/lib/aiInsights";
import { setAiPrefs } from "../src/lib/aiFeedback";
import { forbidProviderNetwork } from "./helpers/aiTestKit";
import { enableAiEnv, sessionFor, makeRole, makeDashboard, makeTableOn, resetAiTables, mockKinetica, validAsk, readSse, listenApp, toolCall, TOOLS_DONE, finalText, addWidgetArgs } from "./helpers/aiRouteKit";

const realFetch = globalThis.fetch;
let restoreEnv: (() => void) | null = null;
let servers: Server[] = [];
let base = "";
let dashId = 0;
let tableId = 0;
let dee: { cookie: string }, vic: { cookie: string };
let provider: ScriptedProvider | null = null;
let factoryCalls = 0;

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
  provider = null;
  factoryCalls = 0;
  forbidProviderNetwork(mockKinetica({ probes: { "fleet.trips": ["zone", "fare"] } }));
  await boot();
  const role = makeRole("aiviewer", ["dashboards:view", "ai:use"]);
  dashId = makeDashboard([role, "designer"]).id;
  tableId = makeTableOn(dashId).id;
  dee = sessionFor("dee", ["designer"]);
  vic = sessionFor("vic", [role]);
});
afterEach(() => {
  vi.unstubAllGlobals();
  __setAiProviderFactoryForTest(null);
  for (const s of servers) s.close();
  servers = [];
  restoreEnv?.();
  restoreEnv = null;
});

const script = (steps: ScriptStep[]) =>
  __setAiProviderFactoryForTest(() => {
    factoryCalls++;
    provider = new ScriptedProvider(steps);
    return provider;
  });
const ask = (who: { cookie: string }, over: Record<string, unknown> = {}) =>
  realFetch(`${base}/api/ai/ask`, { method: "POST", headers: { "Content-Type": "application/json", Cookie: who.cookie }, body: JSON.stringify(validAsk(dashId, { question: "Find insights", mode: "insights", ...over })) });
const rows = () => db.prepare("SELECT * FROM ai_audit ORDER BY id").all() as any[];
const resultOf = (evs: { event: string; data: any }[]) => evs.find((e) => e.event === "result")?.data;

const REPORT_2 = toolCall("r", "report_findings", {
  findings: [
    { headline: "Zone A fares are 2x zone B", explanation: "Average fare is $20 in A and $10 in B.", chart: "Bar: average fare by zone", widgetTempId: -1 },
    { headline: "Fares are flat over the week", explanation: "Daily averages stay within 3%.", chart: "None" },
  ],
});
const fullScript = (): ScriptStep[] => [
  [toolCall("a", "add_widget", addWidgetArgs(tableId, { tempId: -1, type: "bar", title: "Avg fare by zone" })), TOOLS_DONE],
  [REPORT_2, TOOLS_DONE],
  finalText("Here is what stands out."),
];

describe("Find insights on the ask route", () => {
  it("INSASK-1 schema mode refuses before admit", async () => {
    await boot({ AI_DATA_ACCESS: "schema" });
    script(fullScript());
    const res = await ask(dee);
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ code: "AI_INSIGHTS_NEEDS_QUERY", error: "Find insights needs data access. The AI is set to schema only." });
    expect((db.prepare("SELECT COUNT(*) AS n FROM ai_audit").get() as any).n).toBe(0);
    expect(factoryCalls).toBe(0);
  });

  it("INSASK-2 unknown mode is a 400", async () => {
    script(fullScript());
    const res = await ask(dee, { mode: "insight" });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("AI_BAD_REQUEST");
  });

  it("INSASK-3 pending generated dashboard refuses", async () => {
    const ai = createWidget(dashId, { title: "AI Assistant", type: "ai", position: 0, config: {} });
    db.prepare("UPDATE dashboards SET generated_by='dee', generated_pending_at=? WHERE id=?").run(Date.now(), dashId);
    script(fullScript());
    const res = await ask(dee, { snapshot: { widgets: [{ id: ai.id, type: "ai", title: "AI Assistant" }], layers: [], dynamicViews: [], filters: [] } });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ code: "AI_INSIGHTS_NOT_NOW", error: "Build the dashboard first." });
    expect(rows()).toHaveLength(0);
    expect(factoryCalls).toBe(0);
  });

  it("INSASK-4 Viewer AI Off wins with 423", async () => {
    db.prepare("UPDATE dashboards SET viewer_ai='off' WHERE id=?").run(dashId);
    script(fullScript());
    const res = await ask(vic);
    expect(res.status).toBe(423);
    expect((await res.json()).code).toBe("AI_VIEWER_OFF");
    expect(rows().filter((r) => r.counted === 1)).toHaveLength(0);
  });

  it("INSASK-5 counted as insights and capped like an ask", async () => {
    await boot({ AI_DATA_ACCESS: "query", AI_MAX_ANSWERS_PER_USER_PER_HOUR: "1" });
    script(fullScript());
    await readSse(await ask(dee));
    expect(rows()[0]).toMatchObject({ kind: "insights", counted: 1 });
    for (const over of [{}, { mode: undefined }]) {
      const res = await ask(dee, over);
      expect(res.status).toBe(429);
      expect((await res.json()).code).toBe("AI_USER_CAP");
    }
  });

  it("INSASK-6 findings returned, charts held, nothing applied, audit without explanations", async () => {
    script(fullScript());
    const res = await ask(dee);
    const evs = await readSse(res);
    const r = resultOf(evs);
    expect(r.ops).toEqual([]);
    expect(r.applied).toEqual([]);
    expect(r).not.toHaveProperty("proposed");
    expect(r.text).toBe("Here is what stands out.");
    expect(r.findings).toHaveLength(2);
    expect(r.findings[0]).toMatchObject({ index: 0, headline: "Zone A fares are 2x zone B", addable: true });
    expect(r.findings[1]).toMatchObject({ index: 1, addable: false });
    const held = getInsight(r.answerId, "dee");
    expect(held?.ops).toHaveLength(1);
    expect(held?.findings.map((f) => f.idxs)).toEqual([[0], []]);
    expect((db.prepare("SELECT COUNT(*) AS n FROM widgets WHERE type <> 'ai'").get() as any).n).toBe(0);
    const row = rows()[0];
    expect(row).toMatchObject({ kind: "insights", outcome: "ok" });
    const changes = JSON.parse(row.changes_json);
    expect(changes.applied).toEqual([]);
    expect(changes.findings).toEqual([
      { headline: "Zone A fares are 2x zone B", chart: "Bar: average fare by zone" },
      { headline: "Fares are flat over the week", chart: "None" },
    ]);
    const tool = JSON.parse(row.tools_json).find((t: any) => t.name === "report_findings");
    expect(tool).toBeDefined();
    expect(tool.args).toBeUndefined();
    expect(JSON.stringify(row)).not.toContain("Average fare is $20");
  });

  it("INSASK-7 Approve first never proposes an insight run", async () => {
    setAiPrefs("dee", { approveFirst: true }, Date.now());
    script(fullScript());
    const evs = await readSse(await ask(dee));
    expect(resultOf(evs)).not.toHaveProperty("proposed");
    expect(rows()[0]).toMatchObject({ outcome: "ok", kind: "insights" });
  });

  it("INSASK-8 recipe and report_findings only on insight runs", async () => {
    script(fullScript());
    await readSse(await ask(dee));
    const req = provider!.requests[0];
    expect(req.system).toContain("Find insights mode");
    expect(req.tools.map((t: any) => t.name)).toContain("report_findings");
    script([finalText("Hi.")]);
    await readSse(await ask(dee, { mode: undefined, question: "Hello" }));
    expect(provider!.requests[0].system).not.toContain("Find insights mode");
    expect(provider!.requests[0].tools.map((t: any) => t.name)).not.toContain("report_findings");
  });

  it("INSASK-9 nudged once; an empty report with a reason is a normal answer", async () => {
    script([
      finalText("Done."),
      [toolCall("r", "report_findings", { findings: [], reason: "The data is too uniform for anything to stand out" }), TOOLS_DONE],
      finalText(""),
    ]);
    const evs = await readSse(await ask(dee));
    const msgs = provider!.requests[1].messages;
    const last = msgs[msgs.length - 1] as any;
    expect(last.role).toBe("user");
    expect(last.text).toContain("Call report_findings now");
    expect(msgs.filter((m: any) => m.role === "user" && String(m.text).includes("Call report_findings now"))).toHaveLength(1);
    const r = resultOf(evs);
    expect(r.findings).toEqual([]);
    expect(r.text).toBe("The data is too uniform for anything to stand out");
    expect(rows()[0].outcome).toBe("ok");
  });

  it("INSASK-10 Answers and filters: text-only findings, no add_widget, nothing held", async () => {
    db.prepare("UPDATE dashboards SET viewer_ai='answers_filters' WHERE id=?").run(dashId);
    script([[REPORT_2, TOOLS_DONE], finalText("Here you go.")]);
    const evs = await readSse(await ask(vic));
    const names: string[] = provider!.requests[0].tools.map((t: any) => t.name);
    expect(names).not.toContain("add_widget");
    expect(names).toContain("report_findings");
    const r = resultOf(evs);
    expect(r.findings).toHaveLength(2);
    expect(r.findings.every((f: any) => f.addable === false)).toBe(true);
    expect(getInsight(r.answerId, "vic")).toBeUndefined();
  });
});
