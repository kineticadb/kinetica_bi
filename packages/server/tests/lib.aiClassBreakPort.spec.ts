// 153 (AILAYER-V22-02, Option A): the class-break port computes breaks AS THE USER with the designer's SQL (unit level, injected sql/cancel).
import { describe, it, expect, vi } from "vitest";
import { AI_CB_UNAVAILABLE_REASON } from "@kinetica-bi/shared";
import { createClassBreakPort } from "../src/lib/ai/classBreakPort";
import type { LiveSchemaPort } from "../src/lib/ai/tools/types";

const liveSchema: LiveSchemaPort = {
  describe: async (id) =>
    id === 5
      ? { ok: true, table: { id: 5, schema: "demo", name: "trips", columns: [
          { name: "fare_amount", type: "double" }, { name: "trip_count", type: "int" }, { name: "payment_type", type: "char16" }, { name: "bad col", type: "string" },
        ] } }
      : { ok: false },
};
const PRINCIPAL = { user: { username: "dee", credentialType: "password", creds: { username: "dee", password: "x" } } } as never;
const stats = (min: number, max: number) => ({ column_1: [min], column_2: [max], column_3: [(min + max) / 2], column_4: [20] });

function mk(answer: (stmt: string, op: string) => unknown, over: Record<string, unknown> = {}) {
  const sql = vi.fn(async (_p: unknown, stmt: string, o: { op: string }) => answer(stmt, o.op));
  const cancel = vi.fn(async () => ({ cancelled: [] }));
  const deps = { requestId: "req-1", principal: () => PRINCIPAL, liveSchema, signal: new AbortController().signal, sql, cancel, ...over };
  return { sql, cancel, port: createClassBreakPort(deps as never) };
}
const req = (over: Record<string, unknown> = {}) => ({ tableId: 5, column: "fare_amount", method: "quantile" as const, count: 5, ...over });

describe("createClassBreakPort", () => {
  it("CBP-1: quantile runs stats + NTILE as the user, tagged, and folds the shared maths", async () => {
    const { port, sql } = mk((stmt) => (stmt.includes("NTILE(") ? { column_1: [1, 2, 3, 4, 5], column_2: [0, 20, 40, 60, 80] } : stats(0, 100)));
    const r = await port.compute(req());
    expect(r).toMatchObject({ ok: true, valsType: "numeric" });
    if (r.ok) {
      expect(r.breaks).toHaveLength(5);
      expect((r.breaks[4] as { max: number }).max).toBe(100.01);
    }
    const calls = sql.mock.calls as unknown as [unknown, string, { op: string; tag: string }][];
    const q = calls.find((c) => c[1].includes("NTILE(5)"))!;
    const s = calls.find((c) => c[1].includes("STDDEV("))!;
    expect(q[2].op).toBe("QUANTILE");
    expect(s[2].op).toBe("COLUMN_STATS");
    for (const c of calls) {
      expect(c[0]).toBe(PRINCIPAL);
      expect(c[2].tag.startsWith("req-1-cb")).toBe(true);
    }
  });

  it("CBP-2: equal and stddev use column stats only; an int column gets the +1 nudge", async () => {
    const { port, sql } = mk(() => stats(0, 100));
    const eq = await port.compute(req({ method: "equal" }));
    const sd = await port.compute(req({ method: "stddev", column: "trip_count" }));
    expect(eq.ok && sd.ok).toBe(true);
    expect((sql.mock.calls as unknown as [unknown, string][]).some((c) => c[1].includes("NTILE("))).toBe(false);
    if (sd.ok) expect((sd.breaks.at(-1) as { max: number }).max).toBe(101);
  });

  it("CBP-3: top_values returns categories, capped at 10, dropping comma values", async () => {
    const { port, sql } = mk(() => ({ column_1: ["Cash", "Credit", "Cash", "a,b"] }));
    const r = await port.compute(req({ method: "top_values", column: "payment_type", count: 50 }));
    expect(r).toEqual({ ok: true, valsType: "categorical", breaks: [{ value: "Cash" }, { value: "Credit" }] });
    expect((sql.mock.calls as unknown as [unknown, string][])[0][1]).toContain("LIMIT 10");
  });

  it("CBP-4: too few classes is refused with the fixed reason", async () => {
    const a = mk(() => stats(7, 7));
    expect(await a.port.compute(req({ method: "equal" }))).toEqual({ ok: false, reason: "column fare_amount has too few distinct values for classes; use another column or a point layer" });
    const b = mk(() => ({ column_1: ["Only"] }));
    expect(await b.port.compute(req({ method: "top_values", column: "payment_type" }))).toEqual({ ok: false, reason: "column payment_type has too few distinct values for classes; use another column or a point layer" });
  });

  it("CBP-5: failures are value-free; bad identifiers never reach SQL", async () => {
    const a = mk(() => { throw new Error("boom 13371337"); });
    const r = await a.port.compute(req());
    expect(r).toEqual({ ok: false, reason: AI_CB_UNAVAILABLE_REASON });
    expect(JSON.stringify(r)).not.toContain("13371337");
    const b = mk(() => stats(0, 1));
    expect(await b.port.compute(req({ tableId: 99 }))).toEqual({ ok: false, reason: AI_CB_UNAVAILABLE_REASON });
    expect(await b.port.compute(req({ column: "bad col" }))).toEqual({ ok: false, reason: AI_CB_UNAVAILABLE_REASON });
    expect(b.sql).not.toHaveBeenCalled();
  });

  it("CBP-6: timeout cancels the job by tag; an already-aborted signal runs nothing", async () => {
    const a = mk((_s, _o) => new Promise(() => {}), { timeoutMs: 10 });
    // a never-resolving fake must still reject on abort, like kineticaSql does
    a.sql.mockImplementation((_p: unknown, _s: string, o: { signal: AbortSignal }) => new Promise((_res, rej) => o.signal.addEventListener("abort", () => rej(new Error("aborted")))));
    expect(await a.port.compute(req({ method: "equal" }))).toEqual({ ok: false, reason: AI_CB_UNAVAILABLE_REASON });
    expect(a.cancel).toHaveBeenCalledTimes(1);
    const [p, tag] = a.cancel.mock.calls[0] as unknown as [unknown, string];
    expect(p).toBe(PRINCIPAL);
    expect(tag.startsWith("req-1-cb")).toBe(true);
    const ac = new AbortController();
    ac.abort();
    const b = mk(() => stats(0, 1), { signal: ac.signal });
    expect(await b.port.compute(req())).toEqual({ ok: false, reason: AI_CB_UNAVAILABLE_REASON });
    expect(b.sql).not.toHaveBeenCalled();
  });
});
