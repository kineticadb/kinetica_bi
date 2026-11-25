// Phase 155 (INSIGHT-V22-02/03): held insight runs and temp-id renumbering.
import { describe, it, expect, beforeEach } from "vitest";
import type { AiOp } from "@kinetica-bi/shared";
import { buildInMemoryDb } from "./helpers/db";
import { captureConsole } from "./helpers/aiTestKit";
import { admitAiAnswer, finalizeAiAnswer } from "../src/lib/aiAudit";
import {
  recordInsightAdd, insightRowExists,
  registerInsight, getInsight, markFindingAdded, firstFreeTempId, renumberTempIds,
  AI_INSIGHT_TTL_MS, AI_INSIGHT_MAX_PER_USER, __resetInsightsForTest,
} from "../src/lib/aiInsights";

beforeEach(() => __resetInsightsForTest());

const OPS: AiOp[] = [{ op: "set_widget_title", id: 1, title: "x" }];
const reg = (auditId: number, username: string, now: number) =>
  registerInsight({ auditId, username, dashboardId: 3, ops: OPS, findings: [{ headline: "A", chart: "Bar: a", idxs: [0, 1] }, { headline: "B", chart: "", idxs: [] }], now });

const viewOp = (tempId: number) => ({ op: "add_dynamic_view", tempId, name: "v", spec: { s: 1 } }) as unknown as AiOp;
const widgetOp = (tempId: number, config: Record<string, unknown> = {}) => ({ op: "add_widget", tempId, type: "bar", title: "T", config }) as unknown as AiOp;

describe("held insights", () => {
  it("INSHELD-1: owner-only, lower-cased, findings start unadded, expires after the TTL", () => {
    reg(7, "Dee", 1000);
    const h = getInsight(7, "dee", 1000);
    expect(h?.username).toBe("dee");
    expect(h?.findings.map((f) => f.added)).toEqual([false, false]);
    expect(getInsight(7, "eve", 1000)).toBeUndefined();
    expect(getInsight(7, "dee", 1000 + AI_INSIGHT_TTL_MS + 1)).toBeUndefined();
    expect(getInsight(7, "dee", 1000)).toBeUndefined();
  });

  it("INSHELD-2: at most 20 per user, oldest evicted, other users untouched", () => {
    expect(AI_INSIGHT_MAX_PER_USER).toBe(20);
    reg(100, "eve", 0);
    for (let i = 1; i <= 21; i++) reg(i, "dee", i);
    expect(getInsight(1, "dee", 30)).toBeUndefined();
    for (let i = 2; i <= 21; i++) expect(getInsight(i, "dee", 30)).toBeDefined();
    expect(getInsight(100, "eve", 30)).toBeDefined();
  });

  it("INSHELD-3: markFindingAdded flips one finding", () => {
    reg(7, "dee", Date.now());
    expect(markFindingAdded(7, 0)).toBe(true);
    const f = getInsight(7, "dee")!.findings;
    expect([f[0].added, f[1].added]).toEqual([true, false]);
    expect(markFindingAdded(99, 0)).toBe(false);
    expect(markFindingAdded(7, 5)).toBe(false);
  });
});

describe("renumber", () => {
  it("RENUM-1: first free temp id sits below every negative id in the snapshot", () => {
    expect(firstFreeTempId({ widgets: [{ id: 5 }, { id: -1 }, { id: -4 }], layers: [{ id: -2 }], dynamicViews: [{ id: -7 }], filters: [] } as never)).toBe(-8);
    expect(firstFreeTempId({ widgets: [{ id: 5 }], layers: [], dynamicViews: [], filters: [] } as never)).toBe(-1);
  });

  it("RENUM-2: renumbers ops and the widget's view reference together, without mutating", () => {
    const input = [viewOp(-3), widgetOp(-1, { dynamicViewId: -3 })];
    const before = structuredClone(input);
    const out = renumberTempIds(input, -8) as unknown as { tempId: number; config?: { dynamicViewId?: number } }[];
    expect(out[0].tempId).toBe(-8);
    expect(out[1].tempId).toBe(-9);
    expect(out[1].config?.dynamicViewId).toBe(-8);
    expect(input).toEqual(before);
  });

  it("RENUM-3: saved view ids are kept; a view-less widget only changes its own id", () => {
    const out = renumberTempIds([widgetOp(-1, { dynamicViewId: 12 }), widgetOp(-2)], -5) as unknown as { tempId: number; config: Record<string, unknown> }[];
    expect(out[0].config.dynamicViewId).toBe(12);
    expect(out[0].tempId).toBe(-5);
    expect(out[1].tempId).toBe(-6);
    expect("dynamicViewId" in out[1].config).toBe(false);
  });
});

const NOW = 1_800_000_000_000;
const base = { dashboardId: 1, requestId: "r", question: "q", provider: "gemini", model: "m1", dataAccess: "schema_only", allowListVersion: "v1", capPerHour: 30, capPerDay: 0, now: NOW };
function insightsRow(c: ReturnType<typeof buildInMemoryDb>, username = "dee", kind: "ask" | "insights" = "insights", outcome: "ok" | "provider_error" = "ok", finalize = true): number {
  const r = admitAiAnswer({ ...base, username, kind }, c) as { auditId: number };
  if (finalize) finalizeAiAnswer({ auditId: r.auditId, outcome, steps: 1, tools: [], changes: { applied: [], rejected: [], findings: [{ headline: "A", chart: "Bar: a" }] }, durationMs: 1 }, c);
  return r.auditId;
}
const changes = (c: ReturnType<typeof buildInMemoryDb>, id: number) =>
  JSON.parse((c.prepare("SELECT changes_json j FROM ai_audit WHERE id=?").get(id) as { j: string }).j);

describe("insights audit", () => {
  it("INSAUD-1: kind insights is admitted and finalized", () => {
    const c = buildInMemoryDb();
    const id = insightsRow(c);
    expect(c.prepare("SELECT kind, counted FROM ai_audit WHERE id=?").get(id)).toMatchObject({ kind: "insights", counted: 1 });
  });

  it("INSAUD-2: each add appends to applied and added without changing the outcome", () => {
    const c = buildInMemoryDb();
    const id = insightsRow(c);
    expect(recordInsightAdd({ auditId: id, username: "DEE", headline: "A", applied: ['Added bar "Tips" below existing content'] }, c)).toBe(true);
    expect(changes(c, id)).toMatchObject({ applied: ['Added bar "Tips" below existing content'], added: ["A"], findings: [{ headline: "A", chart: "Bar: a" }] });
    expect(recordInsightAdd({ auditId: id, username: "dee", headline: "C", applied: ["Added pie"] }, c)).toBe(true);
    expect(changes(c, id)).toMatchObject({ applied: ['Added bar "Tips" below existing content', "Added pie"], added: ["A", "C"] });
    expect(c.prepare("SELECT outcome, status FROM ai_audit WHERE id=?").get(id)).toEqual({ outcome: "ok", status: "final" });
  });

  it("INSAUD-3: only an own, final, ok insights row is updated", () => {
    const c = buildInMemoryDb();
    const own = insightsRow(c);
    const other = insightsRow(c, "eve");
    const ask = insightsRow(c, "dee", "ask");
    const failed = insightsRow(c, "dee", "insights", "provider_error");
    const running = insightsRow(c, "dee", "insights", "ok", false);
    const add = (id: number, username = "dee") => recordInsightAdd({ auditId: id, username, headline: "H", applied: ["x"] }, c);
    expect(add(other)).toBe(false);
    expect(add(ask)).toBe(false);
    expect(add(failed)).toBe(false);
    expect(add(running)).toBe(false);
    expect(add(99999)).toBe(false);
    expect(changes(c, other).added).toBeUndefined();
    expect(changes(c, ask).added).toBeUndefined();
    expect(insightRowExists(own, "dee", c)).toBe(true);
    for (const id of [other, ask, failed, running, 99999]) expect(insightRowExists(id, "dee", c)).toBe(false);
  });

  it("INSAUD-4: the log line is metadata only", () => {
    const c = buildInMemoryDb();
    const id = insightsRow(c);
    const cap = captureConsole();
    try {
      recordInsightAdd({ auditId: id, username: "dee", headline: "HEADSENTINEL", applied: ["LABELSENTINEL"] }, c);
      const t = cap.text();
      expect(t).toContain('"event":"ai_insight_added"');
      expect(t).not.toContain("HEADSENTINEL");
      expect(t).not.toContain("LABELSENTINEL");
    } finally {
      cap.restore();
    }
  });
});
