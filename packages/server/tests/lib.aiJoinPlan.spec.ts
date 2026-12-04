// 154-03 (GENMULTI-V22-02): pure join planner. No I/O.
import { describe, it, expect } from "vitest";
import { planJoins, joinFactsBody, KEEP_TABLES_SEPARATE, JOIN_SMALL_TABLE_ROWS, type JoinPlanStorage, type JoinPlanTable } from "../src/lib/ai/joinPlan";

const tbl = (id: number, name: string, cols: Record<string, string>, storage: JoinPlanStorage | null = null, schema = "demo"): JoinPlanTable => ({
  id, schema, name, storage,
  columns: Object.entries(cols).map(([n, type]) => ({ name: n, type })),
});
const sh = (keys: string[], rowCount: number | null = null, replicated = false): JoinPlanStorage => ({ shardKeys: keys, replicated, rowCount });

describe("planJoins / joinFactsBody", () => {
  it("JOINPLAN-1: same-name key with unknown storage is kept as unchecked", () => {
    const plan = planJoins([tbl(1, "trips", { zone_id: "string", fare: "double" }), tbl(2, "zones", { zone_id: "string", borough: "string" })], { maxJoins: 3 });
    expect(plan.joins).toHaveLength(1);
    expect(plan.joins[0]).toMatchObject({ leftTableId: 1, leftColumn: "zone_id", rightTableId: 2, rightColumn: "zone_id", match: "same_name", status: "unchecked" });
    expect(plan.choices).toEqual(["Join trips to zones on zone_id (left)", KEEP_TABLES_SEPARATE]);
  });

  it("JOINPLAN-2: id/created_at/name never match", () => {
    const cols = { id: "int", created_at: "timestamp", name: "string" };
    const plan = planJoins([tbl(1, "trips", cols), tbl(2, "zones", cols)], { maxJoins: 3 });
    expect(plan.joins).toEqual([]);
    expect(plan.lone[0].reason).toContain("has no shared key column");
    expect(plan.choices).toEqual([]);
  });

  it("JOINPLAN-3: type mismatch is never offered", () => {
    const plan = planJoins([tbl(1, "trips", { zone_id: "string" }), tbl(2, "zones", { zone_id: "int" })], { maxJoins: 3 });
    expect(plan.joins).toEqual([]);
    expect(plan.choices).toEqual([]);
  });

  it("JOINPLAN-4: key patterns x_id = id and prefix_k = k", () => {
    const a = planJoins([tbl(1, "trips", { customer_id: "int" }), tbl(2, "customers", { id: "int" })], { maxJoins: 3 });
    expect(a.joins[0]).toMatchObject({ match: "key_pattern", leftColumn: "customer_id", rightColumn: "id" });
    expect(a.choices[0]).toBe("Join trips to customers on customer_id = id (left)");
    const b = planJoins([tbl(1, "trips", { pickup_zone_id: "string" }), tbl(2, "zones", { zone_id: "string" })], { maxJoins: 3 });
    expect(b.choices[0]).toBe("Join trips to zones on pickup_zone_id = zone_id (left)");
  });

  it("JOINPLAN-5: aligned shard keys", () => {
    const tables = [tbl(1, "trips", { zone_id: "string" }, sh(["zone_id"])), tbl(2, "zones", { zone_id: "string" }, sh(["ZONE_ID"]))];
    const plan = planJoins(tables, { maxJoins: 3 });
    expect(plan.joins[0].status).toBe("aligned");
    expect(joinFactsBody(plan, tables).keys[0].endsWith("(left; both sharded on the key)")).toBe(true);
  });

  it("JOINPLAN-6: replicated side", () => {
    const plan = planJoins([tbl(1, "trips", { zone_id: "string" }, sh([])), tbl(2, "zones", { zone_id: "string" }, sh([], null, true))], { maxJoins: 3 });
    expect(plan.joins[0].status).toBe("replicated");
  });

  it("JOINPLAN-7: small joined side is kept and marked slow", () => {
    const plan = planJoins([tbl(1, "trips", { zone_id: "string" }, sh(["x"])), tbl(2, "zones", { zone_id: "string" }, sh(["y"], 5000))], { maxJoins: 3 });
    expect(plan.joins[0].status).toBe("small");
    expect(plan.choices[0].endsWith(" - may be slow")).toBe(true);
  });

  it("JOINPLAN-8: large unaligned side is dropped with a reason", () => {
    const plan = planJoins([tbl(1, "trips", { zone_id: "string" }, sh(["x"])), tbl(2, "zones", { zone_id: "string" }, sh(["y"], 5_000_000))], { maxJoins: 3 });
    expect(plan.joins).toEqual([]);
    expect(plan.lone).toEqual([{ tableId: 2, reason: "zones is not sharded on zone_id and too large to join quickly" }]);
    expect(plan.choices).toEqual([]);
  });

  it("JOINPLAN-9: join limit", () => {
    const tables = [
      tbl(1, "trips", { a_id: "int", b_id: "int", c_id: "int", d_id: "int" }),
      tbl(2, "ta", { a_id: "int" }), tbl(3, "tb", { b_id: "int" }), tbl(4, "tc", { c_id: "int" }), tbl(5, "td", { d_id: "int" }),
    ];
    const plan = planJoins(tables, { maxJoins: 3 });
    expect(plan.joins).toHaveLength(3);
    expect(plan.joins.map((j) => j.rightTableId)).toEqual([2, 3, 4]);
    expect(plan.lone).toEqual([{ tableId: 5, reason: "the join limit (3) stopped joining td" }]);
    const none = planJoins(tables, { maxJoins: 0 });
    expect(none.joins).toEqual([]);
    expect(none.lone).toHaveLength(4);
    expect(none.lone[0].reason).toBe("the join limit (0) stopped joining ta");
  });

  it("JOINPLAN-10: two joins give three choices; aligned ranks before unchecked", () => {
    const tables = [
      tbl(1, "trips", { zone_id: "string", vendor_id: "string" }, sh(["zone_id"])),
      tbl(3, "vendors", { vendor_id: "string" }),
      tbl(2, "zones", { zone_id: "string" }, sh(["zone_id"])),
    ];
    const plan = planJoins(tables, { maxJoins: 3 });
    expect(plan.joins.map((j) => j.rightTableId)).toEqual([2, 3]);
    expect(plan.choices).toEqual([
      "Join trips to zones on zone_id, trips to vendors on vendor_id (left)",
      "Join trips to zones on zone_id only (left)",
      "Keep tables separate",
    ]);
  });

  it("JOINPLAN-11: chain join uses the left join index", () => {
    const tables = [tbl(1, "trips", { zone_id: "string" }), tbl(2, "zones", { zone_id: "string", vendor_id: "string" }), tbl(3, "vendors", { vendor_id: "string" })];
    const facts = joinFactsBody(planJoins(tables, { maxJoins: 3 }), tables);
    expect(facts.joins).toEqual([
      { tableId: 2, type: "left", on: [{ leftTable: 0, left: "zone_id", right: "zone_id" }] },
      { tableId: 3, type: "left", on: [{ leftTable: 1, left: "vendor_id", right: "vendor_id" }] },
    ]);
  });

  it("JOINPLAN-12: long names keep every choice <= 200 chars and unique", () => {
    const n = (c: string) => c.repeat(100);
    const tables = [
      tbl(1, n("a"), { zone_id: "string", vendor_id: "string" }),
      tbl(2, n("b"), { zone_id: "string" }),
      tbl(3, n("c"), { vendor_id: "string" }),
    ];
    const plan = planJoins(tables, { maxJoins: 3 });
    expect(plan.choices.length).toBeLessThanOrEqual(3);
    expect(plan.choices.length).toBe(3);
    for (const c of plan.choices) expect(c.length).toBeLessThanOrEqual(200);
    expect(new Set(plan.choices).size).toBe(plan.choices.length);
    const one = planJoins(tables.slice(0, 2), { maxJoins: 3 });
    for (const c of one.choices) expect(c.length).toBeLessThanOrEqual(200);
  });

  it("JOINPLAN-13: facts body carries size class, never a row count", () => {
    const tables = [tbl(1, "trips", { zone_id: "string" }, sh(["zone_id"], 4321987)), tbl(2, "zones", { zone_id: "string" }, sh(["zone_id"], null))];
    const facts = joinFactsBody(planJoins(tables, { maxJoins: 3 }), tables);
    expect(JSON.stringify(facts)).not.toContain("4321987");
    expect(facts.tables.map((t) => t.size)).toEqual(["large", "unknown"]);
    expect(JOIN_SMALL_TABLE_ROWS).toBe(1_000_000);
    const small = joinFactsBody(planJoins([tables[0], tbl(3, "z", { zone_id: "string" }, sh(["q"], 10))], { maxJoins: 1 }), [tables[0], tbl(3, "z", { zone_id: "string" }, sh(["q"], 10))]);
    expect(small.tables[1].size).toBe("small");
  });

  it("JOINPLAN-14: duplicate display names use schema.name", () => {
    const plan = planJoins([tbl(1, "orders", { zone_id: "string" }, null, "sales"), tbl(2, "orders", { zone_id: "string" }, null, "archive")], { maxJoins: 3 });
    expect(plan.choices[0]).toBe("Join sales.orders to archive.orders on zone_id (left)");
  });
});
