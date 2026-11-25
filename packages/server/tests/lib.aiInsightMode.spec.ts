import { describe, it, expect, vi } from "vitest";
import type { AiOp } from "@kinetica-bi/shared";
import {
  INSIGHT_NUDGE, buildInsightRecipe, insightLimits, resolveFindings,
} from "../src/lib/ai/insightMode";
import { INSIGHT_TOOLS, reportFindings } from "../src/lib/ai/tools/insight";
import { QUERY_TOOLS } from "../src/lib/ai/tools/query";
import { buildToolRegistry } from "../src/lib/ai/tools/registry";
import type { InsightFindingInput, ToolContext } from "../src/lib/ai/tools/types";

const dv = (tempId: number): AiOp =>
  ({ op: "add_dynamic_view", tempId, name: "Tip by payment", spec: { baseTableId: 5, groupBy: [{ column: "payment_type", as: "pt" }], aggregates: [{ fn: "count", as: "n" }] } }) as unknown as AiOp;
const w = (tempId: number, type: string, config: Record<string, unknown> = {}): AiOp =>
  ({ op: "add_widget", tempId, type, title: `w${tempId}`, config }) as unknown as AiOp;
const fi = (widgetTempId?: number): InsightFindingInput => ({
  headline: "Card trips tip 3x more than cash",
  explanation: "Average tip is $2.70 on card and $0.90 on cash.",
  chart: "Bar: average tip by payment type",
  ...(widgetTempId !== undefined ? { widgetTempId } : {}),
});

describe("insightMode", () => {
  it("INSM-1 limits", () => {
    expect(insightLimits({ maxToolSteps: 8, maxNewWidgets: 6, queryMaxPerAnswer: 5 })).toEqual({ maxToolSteps: 16, maxNewWidgets: 3, queryMaxPerAnswer: 8 });
    expect(insightLimits({ maxToolSteps: 60, maxNewWidgets: 6, queryMaxPerAnswer: 5 }).maxToolSteps).toBe(50);
    expect(insightLimits({ maxToolSteps: 20, maxNewWidgets: 6, queryMaxPerAnswer: 5 }).maxToolSteps).toBe(20);
    expect(insightLimits({ maxToolSteps: 8, maxNewWidgets: 6, queryMaxPerAnswer: 12 }).queryMaxPerAnswer).toBe(12);
    expect(INSIGHT_NUDGE).toContain("report_findings");
  });

  it("INSM-2 recipe", () => {
    const s = buildInsightRecipe({ af: false });
    for (const f of ["report_findings", "Add chart", "cover all rows", "bar, line, pie, timeline or bignumber", "add_dynamic_view", "Do not say you added"]) {
      expect(s).toContain(f);
    }
    for (const l of s.split("\n")) expect(l.startsWith("- ")).toBe(true);
    const a = buildInsightRecipe({ af: true });
    expect(a).toContain("text only");
    expect(a).toContain("omit widgetTempId");
    expect(a).not.toContain("add_widget");
  });

  it("INSM-3 tool", () => {
    expect(reportFindings.name).toBe("report_findings");
    expect(reportFindings.kind).toBe("read");
    expect(INSIGHT_TOOLS).toEqual([reportFindings]);
    const r = buildToolRegistry({ dataAccess: "query", extraTools: [...QUERY_TOOLS, ...INSIGHT_TOOLS] });
    expect(r.tools.some((t: { name: string }) => t.name === "report_findings")).toBe(true);
    const f = { headline: "h", explanation: "e", chart: "c" };
    const p = (x: unknown) => reportFindings.args.safeParse(x).success;
    expect(p({ findings: [f] })).toBe(true);
    expect(p({ findings: [f, f, f, f] })).toBe(false);
    expect(p({ findings: [{ ...f, headline: "x".repeat(121) }] })).toBe(false);
    expect(p({ findings: [{ ...f, widgetTempId: 1 }] })).toBe(false);
    expect(p({ findings: [{ ...f, extra: 1 }] })).toBe(false);
  });

  it("INSM-4 tool run", async () => {
    const set = vi.fn();
    const ctx = { findings: { set } } as unknown as ToolContext;
    const out = await reportFindings.run({ findings: [fi(), fi()], reason: undefined }, ctx);
    expect(set).toHaveBeenCalledTimes(1);
    expect(set).toHaveBeenCalledWith({ findings: [fi(), fi()] });
    expect(out.parts).toHaveLength(1);
    expect(out.parts[0]).toEqual({ cls: "config", text: "Recorded 2 findings." });
    const bad = await reportFindings.run({ findings: [fi()] }, {} as ToolContext);
    expect(bad.isError).toBe(true);
    expect(bad.parts[0].text).toBe("Findings are not available here.");
  });

  it("INSM-5 resolve", () => {
    const ops = [dv(-3), w(-1, "bar", { dynamicViewId: -3 }), w(-2, "pie"), w(-4, "table")];
    const r = resolveFindings({ findings: [fi(-1), fi(-2), fi(-4)] }, ops, { af: false });
    expect(r.held.map((h) => h.idxs)).toEqual([[0, 1], [2], []]);
    expect(r.findings.map((f) => f.addable)).toEqual([true, true, false]);
    expect(r.findings.map((f) => f.index)).toEqual([0, 1, 2]);
  });

  it("INSM-6 resolve edge cases", () => {
    const ops = [dv(-3), w(-1, "bar", { dynamicViewId: -3 }), w(-2, "line", { dynamicViewId: -3 })];
    const shared = resolveFindings({ findings: [fi(-1), fi(-2)] }, ops, { af: false });
    expect(shared.findings.map((f) => f.addable)).toEqual([true, false]);
    expect(resolveFindings({ findings: [fi(-9)] }, ops, { af: false }).findings[0].addable).toBe(false);
    expect(resolveFindings({ findings: [fi()] }, ops, { af: false }).findings[0].addable).toBe(false);
    expect(resolveFindings({ findings: [fi(), fi(), fi(), fi()] }, ops, { af: false }).findings).toHaveLength(3);
    expect(resolveFindings(null, ops, { af: false })).toEqual({ findings: [], held: [] });
  });

  it("INSM-7 resolve in answers-and-filters is text only", () => {
    const ops = [w(-1, "bar"), w(-2, "pie")];
    const r = resolveFindings({ findings: [fi(-1), fi(-2)] }, ops, { af: true });
    expect(r.findings.every((f) => f.addable === false)).toBe(true);
    expect(r.held.every((h) => h.idxs.length === 0)).toBe(true);
  });
});
