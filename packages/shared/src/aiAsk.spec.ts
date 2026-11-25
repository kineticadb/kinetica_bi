import { describe, it, expect } from "vitest";
import { buildAskSnapshot } from "./aiSnapshot";
import {
  AskRequestSchema,
  AI_WIDGET_TYPES,
  AiClarificationSchema,
  AskResultEventSchema,
  AiFindingSchema,
  AI_FINDINGS_MAX,
  AI_INSIGHTS_NEEDS_QUERY_CODE,
  AI_INSIGHTS_NEEDS_QUERY_MESSAGE,
  AI_INSIGHTS_AF_NOTE,
} from "./aiAsk";

const base = () => ({
  dashboardId: 3,
  question: "q",
  snapshot: { widgets: [], layers: [], dynamicViews: [], filters: [] },
  turns: [],
});
const ok = (b: unknown) => AskRequestSchema.safeParse(b).success;

describe("AskRequestSchema", () => {
  it("ASK-1: minimal body parses", () => {
    expect(ok(base())).toBe(true);
  });

  it("ASK-2: strict everywhere, no slot for row/filter values", () => {
    expect(ok({ ...base(), extra: 1 })).toBe(false);
    expect(ok({ ...base(), snapshot: { ...base().snapshot, extra: [] } })).toBe(false);
    const withSnap = (s: Record<string, unknown>) => ({ ...base(), snapshot: { ...base().snapshot, ...s } });
    const f = { source: { kind: "table", id: 1 }, column: "c", op: "eq" };
    expect(ok(withSnap({ filters: [f] }))).toBe(true);
    expect(ok(withSnap({ filters: [{ ...f, value: "secret" }] }))).toBe(false);
    expect(ok(withSnap({ filters: [{ ...f, values: ["secret"] }] }))).toBe(false);
    const w = { id: 1, type: "bar", title: "t" };
    expect(ok(withSnap({ widgets: [w] }))).toBe(true);
    expect(ok(withSnap({ widgets: [{ ...w, config: {} }] }))).toBe(false);
    expect(ok(withSnap({ widgets: [{ ...w, customWhere: "x" }] }))).toBe(false);
    expect(ok(withSnap({ widgets: [{ ...w, binding: { metric: "m", groupByColumns: ["a"] } }] }))).toBe(true);
    expect(ok(withSnap({ widgets: [{ ...w, binding: { customWhere: "1=1" } }] }))).toBe(false);
    expect(ok(withSnap({ widgets: [{ ...w, binding: { somethingElse: "x" } }] }))).toBe(false);
  });

  it("ASK-3: turn shape and bounds (D-17 answer included)", () => {
    const turn = { question: "q", answer: "a", changes: [{ label: "l", status: "applied" }, { label: "m", status: "skipped", reason: "r" }] };
    expect(ok({ ...base(), turns: [turn] })).toBe(true);
    expect(ok({ ...base(), turns: [{ ...turn, answer: "x".repeat(8001) }] })).toBe(false);
    expect(ok({ ...base(), turns: [{ ...turn, answer: "x".repeat(8000) }] })).toBe(true);
    expect(ok({ ...base(), turns: Array.from({ length: 51 }, () => turn) })).toBe(false);
    expect(ok({ ...base(), turns: Array.from({ length: 50 }, () => turn) })).toBe(true);
    const ch = { label: "l", status: "applied" };
    expect(ok({ ...base(), turns: [{ ...turn, changes: Array.from({ length: 31 }, () => ch) }] })).toBe(false);
    expect(ok({ ...base(), turns: [{ ...turn, changes: Array.from({ length: 30 }, () => ch) }] })).toBe(true);
  });

  it("ASK-4: question and id bounds", () => {
    expect(ok({ ...base(), question: "" })).toBe(false);
    expect(ok({ ...base(), question: "   " })).toBe(false);
    expect(ok({ ...base(), question: "x".repeat(2001) })).toBe(false);
    const withW = (id: number) => ({ ...base(), snapshot: { ...base().snapshot, widgets: [{ id, type: "bar", title: "t" }] } });
    expect(ok(withW(0))).toBe(false);
    expect(ok(withW(-1))).toBe(true);
  });

  it("ASK-5: approved widget subset", () => {
    expect([...AI_WIDGET_TYPES]).toEqual(["bar", "line", "pie", "table", "bignumber", "records", "map", "timeline", "text"]);
  });

  it("ASK-TL-1: a snapshot binding may name a timeline's time column", () => {
    const snap = { ...base().snapshot, widgets: [{ id: 4, type: "timeline", title: "t", binding: { metric: "fare", aggregation: "sum", timeColumn: "pickup_datetime" } }] };
    expect(ok({ ...base(), snapshot: snap })).toBe(true);
  });
});

describe("Phase 136 ask contract", () => {
  it("ASK6-1: approvals flag", () => {
    expect(ok({ ...base(), approvals: { removeSaved: true } })).toBe(true);
    expect(ok({ ...base(), approvals: { removeSaved: true, other: 1 } })).toBe(false);
    expect(ok(base())).toBe(true);
  });
  it("ASK6-2: SnapWidget dynamicViewId", () => {
    const w = { id: 1, type: "map", title: "t", dynamicViewId: 5 };
    expect(ok({ ...base(), snapshot: { ...base().snapshot, widgets: [w] } })).toBe(true);
    expect(ok({ ...base(), snapshot: { ...base().snapshot, widgets: [{ ...w, dynamicViewId: 0 }] } })).toBe(false);
  });
  it("ASK6-3: AiClarificationSchema", () => {
    const o = [{ id: "1", label: "Map A" }];
    expect(AiClarificationSchema.safeParse({ kind: "confirm_remove", question: "Remove?", options: o }).success).toBe(true);
    expect(AiClarificationSchema.safeParse({ kind: "choose_map", question: "Which?", options: o }).success).toBe(true);
    expect(AiClarificationSchema.safeParse({ kind: "other", question: "?", options: o }).success).toBe(false);
  });
});

describe("Phase 137 result contract", () => {
  const o = [{ id: "a", label: "A" }, { id: "b", label: "B" }];
  const res = () => ({ answerId: 1, text: "x", ops: [], skipped: [], clarifications: [], followUps: ["a", "b"], applied: ['Added bar "T"'] });
  it("ASKC-1: choose_option kind", () => {
    expect(AiClarificationSchema.safeParse({ kind: "choose_option", question: "?", options: o }).success).toBe(true);
    expect(AiClarificationSchema.safeParse({ kind: "pick", question: "?", options: o }).success).toBe(false);
  });
  it("ASKC-2: AskResultEventSchema", () => {
    expect(AskResultEventSchema.safeParse(res()).success).toBe(true);
    expect(AskResultEventSchema.safeParse({ ...res(), extra: 1 }).success).toBe(false);
    expect(AskResultEventSchema.safeParse({ ...res(), followUps: ["a", "b", "c", "d"] }).success).toBe(false);
    expect(AskResultEventSchema.safeParse({ ...res(), followUps: ["x".repeat(121)] }).success).toBe(false);
  });
  it("APPRDEP-8: optional proposed flag", () => {
    expect(AskResultEventSchema.safeParse({ ...res(), proposed: true }).success).toBe(true);
    expect(AskResultEventSchema.safeParse({ ...res(), proposed: false }).success).toBe(false);
    expect(AskResultEventSchema.safeParse({ ...res(), proposed: "yes" }).success).toBe(false);
    expect(AskResultEventSchema.safeParse(res()).success).toBe(true);
    expect("proposed" in res()).toBe(false);
  });
  it("ASKC-3: AI_WIDGET_TYPES excludes ai", () => {
    expect((AI_WIDGET_TYPES as readonly string[]).includes("ai")).toBe(false);
  });
});

describe("Phase 138 snapshot filter cap", () => {
  it("AF1-11: 300 filters parse, 301 fail, value still rejected", () => {
    const f = { source: { kind: "table", id: 1 }, column: "c", op: "eq" };
    const withF = (n: number) => ({ ...base(), snapshot: { ...base().snapshot, filters: Array.from({ length: n }, () => f) } });
    expect(ok(withF(300))).toBe(true);
    expect(ok(withF(301))).toBe(false);
    expect(ok({ ...base(), snapshot: { ...base().snapshot, filters: [{ ...f, value: "s" }] } })).toBe(false);
  });
});

describe("Phase 139 snapshot extensions", () => {
  const w = { id: 1, type: "bar", title: "t" };
  it("SNAPDV-1 dv entry with structure only", () => {
    const dv = { id: -3, name: "Trips by hour", baseTableId: 5, aggregated: true, columns: [{ name: "trips", type: "long" }] };
    expect(ok({ ...base(), snapshot: { ...base().snapshot, dynamicViews: [dv] } })).toBe(true);
  });
  it("SNAPDV-2 dv entry cannot carry spec/filters/template_sql", () => {
    for (const k of ["spec", "filters", "template_sql"]) {
      const dv = { id: -3, name: "n", [k]: {} };
      expect(ok({ ...base(), snapshot: { ...base().snapshot, dynamicViews: [dv] } })).toBe(false);
    }
  });
  it("SNAPDV-3 widget binding columns + sortField", () => {
    const widgets = [{ ...w, binding: { columns: ["a", "b"], sortField: "a" } }];
    expect(ok({ ...base(), snapshot: { ...base().snapshot, widgets } })).toBe(true);
  });
  it("SNAPDV-4 layer dynamicViewId + columns; no value key", () => {
    const layer = { id: 2, widgetId: 1, dynamicViewId: -3, columns: ["lat", "lon"] };
    expect(ok({ ...base(), snapshot: { ...base().snapshot, layers: [layer] } })).toBe(true);
    expect(ok({ ...base(), snapshot: { ...base().snapshot, layers: [{ ...layer, value: "x" }] } })).toBe(false);
  });

  const res = () => ({ answerId: 1, text: "x", ops: [], skipped: [], clarifications: [], followUps: ["a"], applied: [] });
  it("ASKQ-1: result without queries parses", () => {
    expect(AskResultEventSchema.safeParse(res()).success).toBe(true);
  });
  it("ASKQ-2: result with queries parses", () => {
    const queries = [
      { sql: "SELECT 1 FROM demo.t", rowCount: 3, outcome: "ok" },
      { sql: "DELETE FROM demo.t", outcome: "refused", reason: "only a single SELECT (or WITH ... SELECT) is allowed" },
      { sql: "SELECT ...", outcome: "timed_out" },
    ];
    expect(AskResultEventSchema.safeParse({ ...res(), queries }).success).toBe(true);
  });
  it("ASKQ-3: invalid query entries rejected", () => {
    const bad = (q: unknown) => AskResultEventSchema.safeParse({ ...res(), queries: q }).success;
    const e = { sql: "SELECT 1", outcome: "ok" };
    expect(bad([e])).toBe(true);
    expect(bad([{ ...e, outcome: "bogus" }])).toBe(false);
    expect(bad([{ ...e, rows: [[1]] }])).toBe(false);
    expect(bad([{ ...e, sql: "x".repeat(8001) }])).toBe(false);
    expect(bad([{ ...e, reason: "x".repeat(301) }])).toBe(false);
    expect(bad([{ ...e, rowCount: -1 }])).toBe(false);
    expect(bad(Array.from({ length: 51 }, () => e))).toBe(false);
  });
});

describe("Phase 153 snapshot layer names", () => {
  const map = { id: 1, type: "map", title: "m" };
  const snapOf = (layer: Record<string, unknown>) => buildAskSnapshot({ widgets: [map], layouts: {}, layers: [layer as any], dynamicViews: [] });
  it("REFS153-3 snapshot lists track + class-break names and spatialMode, never break values", () => {
    const cb = JSON.stringify({ attr: "vehicle_type", valsType: "categorical", breaks: [{ value: "SENTINEL_CAT_7Q", min: 13371337.25 }] });
    const tr = JSON.stringify({ enabled: true, xCol: "X", yCol: "Y", trackIdAttr: "TRACKID", trackOrderAttr: "TIMESTAMP" });
    const snapshot = snapOf({ id: 7, table_id: 5, config: { name: "Trips", renderMode: "classbreak", spatialMode: "track" }, cb_config: cb, track_config: tr });
    expect(snapshot.layers[0]!.spatialMode).toBe("track");
    expect(snapshot.layers[0]!.columns).toEqual(["vehicle_type", "X", "Y", "TRACKID", "TIMESTAMP"]);
    const json = JSON.stringify(snapshot);
    expect(json).not.toContain("SENTINEL_CAT_7Q");
    expect(json).not.toContain("13371337");
    expect(AskRequestSchema.safeParse({ ...base(), snapshot }).success).toBe(true);
  });
  it("REFS153-4 cap is 8 columns", () => {
    const cfg = (n: number) => Object.fromEntries(["latColumn", "lonColumn", "wktColumn", "wkbColumn", "valueColumn"].slice(0, Math.min(n, 5)).map((k, i) => [k, `c${i}`]));
    const track = { xCol: "x1", yCol: "y1", trackIdAttr: "t1", trackOrderAttr: "o1" };
    const eight = snapOf({ id: 1, config: cfg(4), track_config: track });
    expect(eight.layers[0]!.columns).toHaveLength(8);
    const nine = snapOf({ id: 1, config: cfg(5), cb_config: { attr: "cb1" }, track_config: track });
    expect(nine.layers[0]!.columns).toEqual(["c0", "c1", "c2", "c3", "c4", "cb1", "x1", "y1"]);
    const layer = (n: number) => ({ id: 2, widgetId: 1, columns: Array.from({ length: n }, (_, i) => `c${i}`) });
    expect(ok({ ...base(), snapshot: { ...base().snapshot, layers: [layer(8)] } })).toBe(true);
    expect(ok({ ...base(), snapshot: { ...base().snapshot, layers: [layer(9)] } })).toBe(false);
  });
});

describe("Find insights contract (155)", () => {
  const res = () => ({ answerId: 1, text: "x", ops: [], skipped: [], clarifications: [], followUps: [], applied: [] });
  const f = (i: number) => ({
    index: i,
    headline: "Card trips tip 3x more than cash",
    explanation: "Average tip is $2.70 on card and $0.90 on cash.",
    chart: "Bar: average tip by payment type",
    addable: true,
  });
  const rok = (b: unknown) => AskResultEventSchema.safeParse(b).success;
  it("ASKC-INS-1: request mode is strictly 'insights'", () => {
    expect(ok({ ...base(), mode: "insights" })).toBe(true);
    expect(ok({ ...base(), mode: "insight" })).toBe(false);
    expect(ok({ ...base(), mode: "ask" })).toBe(false);
    expect(ok({ ...base(), mode: true })).toBe(false);
    expect(ok(base())).toBe(true);
  });
  it("ASKC-INS-2: result findings list", () => {
    expect(rok({ ...res(), findings: [] })).toBe(true);
    expect(rok({ ...res(), findings: [f(0), f(1), f(2)] })).toBe(true);
    expect(rok({ ...res(), findings: [f(0), f(1), f(2), f(0)] })).toBe(false);
    expect(rok({ ...res(), findings: [{ ...f(0), ops: [] }] })).toBe(false);
    expect(rok({ ...res(), findings: [f(3)] })).toBe(false);
    expect(rok({ ...res(), findings: [{ ...f(0), headline: "x".repeat(121) }] })).toBe(false);
    expect(rok({ ...res(), findings: [{ ...f(0), explanation: "x".repeat(401) }] })).toBe(false);
    expect(rok({ ...res(), findings: [{ ...f(0), chart: "x".repeat(121) }] })).toBe(false);
    expect(rok({ ...res(), findings: [{ ...f(0), addable: "yes" }] })).toBe(false);
  });
  it("ASKC-INS-3: exported schema and copy constants", () => {
    expect(AiFindingSchema.safeParse(f(0)).success).toBe(true);
    expect(AI_FINDINGS_MAX).toBe(3);
    expect(AI_INSIGHTS_NEEDS_QUERY_CODE).toBe("AI_INSIGHTS_NEEDS_QUERY");
    expect(AI_INSIGHTS_NEEDS_QUERY_MESSAGE).toBe("Find insights needs data access. The AI is set to schema only.");
    expect(AI_INSIGHTS_AF_NOTE).toBe("This dashboard lets the AI answer questions and apply filters, not add charts.");
  });
});
