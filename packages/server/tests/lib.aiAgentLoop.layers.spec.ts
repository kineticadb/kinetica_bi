// 153-06: a refused layer call fixed in the same answer leaves nothing in skipped; AI activity keeps every attempt.
import { describe, it, expect, vi } from "vitest";
import { runAgentLoop, type AgentLoopInput, type AgentLoopDeps } from "../src/lib/ai/agentLoop";
import { ScriptedProvider, type ScriptStep } from "../src/lib/ai/providers/scripted";
import { buildToolRegistry } from "../src/lib/ai/tools/registry";
import { createShadow } from "../src/lib/ai/shadow";
import { part } from "../src/lib/ai/outbound";
import type { LiveSchemaPort, ToolContext } from "../src/lib/ai/tools/types";
import type { LlmEvent } from "../src/lib/ai/provider";

const call = (id: string, name: string, args: unknown): LlmEvent => ({ type: "tool_call", id, name, argsRaw: JSON.stringify(args) });
const DONE_TOOLS: LlmEvent = { type: "done", finish: "tool_calls" };
const DONE: LlmEvent = { type: "done", finish: "stop" };
const turn = (...calls: LlmEvent[]): LlmEvent[] => [...calls, DONE_TOOLS];
const final = (t: string): LlmEvent[] => [{ type: "text_delta", text: t }, DONE];
const point = (id: string, tempId: number, lonColumn: string) =>
  call(id, "add_point_layer", { tempId, tableId: 7, spatialMode: "latlon", latColumn: "pickup_latitude", lonColumn });
const LOCKED = "Column 'lng' not found; needs a numeric longitude column. Candidates: pickup_longitude";

function setup(steps: ScriptStep[], o: { maxToolSteps?: number } = {}) {
  const table = { id: 7, schema: "demo", name: "nyctaxi", columns: [
    { name: "pickup_longitude", type: "double" }, { name: "pickup_latitude", type: "double" }, { name: "fare_amount", type: "double" }] };
  const liveSchema: LiveSchemaPort = { describe: vi.fn(async (id: number) => (id === 7 ? { ok: true as const, table } : { ok: false as const })) };
  const provider = new ScriptedProvider(steps);
  const registry = buildToolRegistry({ dataAccess: "schema" });
  const toolCtx: ToolContext = {
    username: "ann", dashboardId: 1, dataAccess: "schema", liveSchema,
    dashboardView: () => ({ dashboardId: 1, widgets: [], layers: [], dynamicViews: [], filters: [] }),
    dashboardTableIds: () => [7], registeredTables: () => [],
  };
  const shadow = createShadow({ widgets: [{ id: 10, type: "map", title: "Trips", tableId: 7 }], layers: [], dynamicViews: [], filters: [] });
  const input: AgentLoopInput = {
    system: [part.system("sys")], messages: [{ role: "user", parts: [part.user("q")] }], registry, toolCtx,
    gateway: { username: "ann", dashboardId: 1, shadow, liveSchema, getPermissions: () => new Set(["dashboards:view", "ai:use"]), canViewDashboard: () => true, dashboardTableIds: () => [7] },
    maxNewWidgets: 6, dataAccess: "schema", maxToolSteps: o.maxToolSteps ?? 10, timeoutMs: 60_000,
  };
  const deps: AgentLoopDeps = { provider, signal: new AbortController().signal, now: () => 1000, sleep: async () => {}, checkSession: () => {}, emit: () => {} };
  return { input, deps, provider };
}
const run = (s: ReturnType<typeof setup>) => runAgentLoop(s.input, s.deps);
const toolText = (s: ReturnType<typeof setup>, req: number, id: string): string => {
  const m = s.provider.requests[req].messages.find((x) => x.role === "tool" && x.toolCallId === id);
  return m ? JSON.stringify(m) : "";
};

describe("layer repair in one answer (153)", () => {
  it("LOOP153-1 same tempId repaired", async () => {
    const s = setup([turn(point("a", -2, "lng")), turn(point("b", -2, "pickup_longitude")), final("done")]);
    const r = await run(s);
    expect(r.ops).toHaveLength(1);
    expect(r.skipped).toEqual([]);
    expect(r.rejected).toHaveLength(1);
    expect(r.tools.filter((t) => t.name === "add_point_layer")).toHaveLength(2);
    expect(toolText(s, 1, "a")).toContain(LOCKED);
  });
  it("LOOP153-2 new tempId repaired", async () => {
    const r = await run(setup([turn(point("a", -2, "lng")), turn(point("b", -3, "pickup_longitude")), final("done")]));
    expect(r.ops).toHaveLength(1);
    expect(r.skipped).toEqual([]);
    expect(r.rejected).toHaveLength(1);
  });
  it("LOOP153-3 a different intent does not clear the refusal", async () => {
    const heat = call("b", "add_heatmap_layer", { tempId: -3, tableId: 7, spatialMode: "latlon", latColumn: "pickup_latitude", lonColumn: "pickup_longitude" });
    const r = await run(setup([turn(point("a", -2, "lng")), turn(heat), final("done")]));
    expect(r.ops).toHaveLength(1);
    expect(r.skipped).toHaveLength(1);
    expect(r.skipped[0].label).toBe("Add point layer");
    expect(r.skipped[0].reasons.join(" ")).toContain(LOCKED);
  });
  it("LOOP153-4 never fixed (pins existing behaviour; may pass red)", async () => {
    const s = setup([turn(point("a", -2, "lng")), turn(point("b", -2, "lng")), final("done")]);
    const r = await run(s);
    expect(toolText(s, 2, "b")).toContain("Do not retry this");
    expect(r.skipped[0].label).toBe("Add point layer");
    expect(r.rejected.map((x) => x.label)).toEqual(["add_point_layer", "add_point_layer"]);
  });
  it("LOOP153-5 retries share the existing cap (pins existing behaviour; may pass red)", async () => {
    const r = await run(setup([turn(point("a", -2, "lng")), turn(point("b", -2, "lng")), turn(point("c", -2, "pickup_longitude")), final("x")], { maxToolSteps: 2 }));
    expect(r.outcome).toBe("capped");
  });
});

// 156 UAT D3: a refused widget add retried under a new tempId must not leave a stale "Couldn't do" line.
describe("widget repair in one answer (156 D3)", () => {
  const bar = (id: string, tempId: number, metric: string, title = "Fares") =>
    call(id, "add_widget", { tempId, type: "bar", title, tableId: 7, metric, aggregation: "sum", groupBy: "fare_amount" });
  const map = (id: string, tempId: number, withTable: boolean) =>
    call(id, "add_widget", { tempId, type: "map", title: "Pickups map", ...(withTable ? { tableId: 7 } : {}) });

  it("LOOP156-1: a bar refused then added under a new tempId leaves nothing in skipped", async () => {
    const s = setup([turn(bar("a", -1, "fare_amt")), turn(bar("b", -2, "fare_amount")), final("done")]);
    const r = await run(s);
    expect(r.rejected).toHaveLength(1);
    expect(r.ops.filter((o) => o.op === "add_widget")).toHaveLength(1);
    expect(r.skipped).toEqual([]);
  });

  it("LOOP156-2: a map refused with a table then added without one leaves nothing in skipped", async () => {
    const s = setup([turn(map("a", -1, true)), turn(map("b", -2, false)), final("done")]);
    const r = await run(s);
    expect(r.rejected).toHaveLength(1);
    expect(r.ops.filter((o) => o.op === "add_widget")).toHaveLength(1);
    expect(r.skipped).toEqual([]);
  });

  it("LOOP156-3: a different widget (other title) does not clear the refusal", async () => {
    const s = setup([turn(bar("a", -1, "fare_amt")), turn(bar("b", -2, "fare_amount", "Other")), final("done")]);
    const r = await run(s);
    expect(r.skipped).toHaveLength(1);
    expect(r.skipped[0].label).toContain("Fares");
  });
});
