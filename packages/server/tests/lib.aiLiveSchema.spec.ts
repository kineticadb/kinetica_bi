import { describe, it, expect, vi, beforeEach } from "vitest";
import { createLiveSchema, __clearLiveSchemaCacheForTest } from "../src/lib/ai/liveSchema";
import { KineticaPermissionError, KineticaUpstreamError } from "../src/kineticaErrors";
import { SessionEndedError } from "../src/lib/exportRunner";
import { CANARY_ROW_VALUE_9f3 as C } from "./helpers/aiTestKit";

const principal = { user: { creds: { username: "ann" } } } as never;
const table = (over: Record<string, unknown> = {}) => ({
  id: 7, name: "nyctaxi", schema: "demo", columns: { fare_amount: "double", vendor_id: "string" },
  created_at: "", updated_at: "", ...over,
});
const probe = (cols: string[]) => ({ column_headers: cols });
const mk = (o: Record<string, unknown> = {}) => {
  const sql = vi.fn(async () => probe(["fare_amount", "vendor_id", "new_col"]));
  let t = 0;
  const now = () => t;
  const adv = (ms: number) => { t += ms; };
  const port = (username = "ann") =>
    createLiveSchema({ username, principal: () => principal, getTable: (id) => (id === 7 ? (table() as never) : undefined), sql: sql as never, now, ...o });
  const showTable = vi.fn(async () => storageBody);
  const portS = (username = "ann", st: unknown = showTable) =>
    createLiveSchema({ username, principal: () => principal, getTable: (id) => (id === 7 ? (table() as never) : undefined), sql: sql as never, now, showTable: st as never, ...o });
  return { sql, port, adv, showTable, portS };
};
const storageBody = { table_names: ["demo.nyctaxi"], properties: [{ vendor_id: ["data", "shard_key"] }], table_descriptions: [[]], sizes: [42] };

beforeEach(() => __clearLiveSchemaCacheForTest());

describe("live schema port", () => {
  it("LSC-1: probe names, registry types, exact SQL, injected principal", async () => {
    const { sql, port } = mk();
    const r = await port().describe(7);
    expect(r).toEqual({
      ok: true,
      table: { id: 7, schema: "demo", name: "nyctaxi", columns: [
        { name: "fare_amount", type: "double" }, { name: "vendor_id", type: "string" }, { name: "new_col" },
      ] },
    });
    expect(sql).toHaveBeenCalledWith(principal, "SELECT * FROM demo.nyctaxi LIMIT 0", expect.objectContaining({ op: "DISCOVERY" }));
  });

  it("LSC-2: empty schema omits the prefix", async () => {
    const sql = vi.fn(async () => probe(["a"]));
    const p = createLiveSchema({ username: "ann", principal: () => principal, getTable: () => table({ schema: "" }) as never, sql: sql as never });
    await p.describe(7);
    expect(sql.mock.calls[0][1]).toBe("SELECT * FROM nyctaxi LIMIT 0");
  });

  it("LSC-3: every failure is exactly {ok:false}; no sql for unregistered/invalid ident", async () => {
    const { sql, port } = mk();
    expect(await port().describe(8)).toEqual({ ok: false });
    expect(sql).not.toHaveBeenCalled();
    const bad = createLiveSchema({ username: "ann", principal: () => principal, getTable: () => table({ name: "x; DROP" }) as never, sql: sql as never });
    expect(await bad.describe(7)).toEqual({ ok: false });
    expect(sql).not.toHaveBeenCalled();
    for (const err of [new KineticaPermissionError("denied", 403), new KineticaUpstreamError(`boom ${C}` as never), new Error(C)]) {
      __clearLiveSchemaCacheForTest();
      const s = vi.fn(async () => { throw err; });
      const p = createLiveSchema({ username: "ann", principal: () => principal, getTable: () => table() as never, sql: s as never });
      const r = await p.describe(7);
      expect(r).toEqual({ ok: false });
      expect(JSON.stringify(r)).not.toContain(C);
    }
  });

  it("LSC-4: SessionEndedError propagates", async () => {
    const p = createLiveSchema({ username: "ann", principal: () => { throw new SessionEndedError(); }, getTable: () => table() as never, sql: vi.fn() as never });
    await expect(p.describe(7)).rejects.toBeInstanceOf(SessionEndedError);
  });

  it("LSC-5: per-(user,table) TTL cache; failures not cached", async () => {
    const { sql, port, adv } = mk();
    await port().describe(7);
    await port().describe(7);
    expect(sql).toHaveBeenCalledTimes(1);
    await port("bob").describe(7);
    expect(sql).toHaveBeenCalledTimes(2);
    adv(61_000);
    await port().describe(7);
    expect(sql).toHaveBeenCalledTimes(3);
    const fail = vi.fn(async () => { throw new Error("x"); });
    const p = createLiveSchema({ username: "zed", principal: () => principal, getTable: () => table() as never, sql: fail as never });
    await p.describe(7); await p.describe(7);
    expect(fail).toHaveBeenCalledTimes(2);
  });

  it("LS-SIG-1: signal and tag are threaded into the sql options; an aborted probe is {ok:false}", async () => {
    const ac = new AbortController();
    const { sql, port } = mk({ signal: ac.signal, tag: "req-1" });
    await port().describe(7);
    expect(sql).toHaveBeenCalledWith(principal, expect.any(String), expect.objectContaining({ signal: ac.signal, tag: "req-1" }));
    __clearLiveSchemaCacheForTest();
    const aborted = vi.fn(async () => { throw Object.assign(new Error("aborted"), { name: "AbortError" }); });
    const p = createLiveSchema({ username: "ann", principal: () => principal, getTable: () => table() as never, sql: aborted as never, signal: ac.signal });
    expect(await p.describe(7)).toEqual({ ok: false });
  });

  it("LSST-1: storage calls show_table as the user and returns the parsed storage", async () => {
    const { showTable, portS } = mk();
    const r = await portS().storage!(7);
    expect(r).toEqual({ shardKeys: ["vendor_id"], replicated: false, rowCount: 42 });
    expect(showTable).toHaveBeenCalledTimes(1);
    expect(showTable).toHaveBeenCalledWith(principal, "demo.nyctaxi", { route: "AI storage", op: "DISCOVERY", showOptions: { get_sizes: "true", no_error_if_not_exists: "true" } });
  });

  it("LSST-2: cached per (user, table) for the TTL", async () => {
    const { showTable, portS, adv } = mk();
    await portS().storage!(7);
    await portS().storage!(7);
    expect(showTable).toHaveBeenCalledTimes(1);
    await portS("bob").storage!(7);
    expect(showTable).toHaveBeenCalledTimes(2);
    adv(60_001);
    await portS().storage!(7);
    expect(showTable).toHaveBeenCalledTimes(3);
  });

  it("LSST-3: failures and malformed bodies are null and not cached; unknown id / bad ident make no call", async () => {
    for (const err of [new KineticaUpstreamError("boom" as never), new KineticaPermissionError("denied", 403)]) {
      __clearLiveSchemaCacheForTest();
      const st = vi.fn(async () => { throw err; });
      const { portS } = mk();
      const p = portS("ann", st);
      expect(await p.storage!(7)).toBeNull();
      expect(await p.storage!(7)).toBeNull();
      expect(st).toHaveBeenCalledTimes(2);
    }
    __clearLiveSchemaCacheForTest();
    const bad = vi.fn(async () => ({ nope: true }));
    const { portS, showTable } = mk();
    const p = portS("ann", bad);
    expect(await p.storage!(7)).toBeNull();
    expect(await p.storage!(7)).toBeNull();
    expect(bad).toHaveBeenCalledTimes(2);
    expect(await portS().storage!(8)).toBeNull();
    const inv = createLiveSchema({ username: "ann", principal: () => principal, getTable: () => table({ name: "x; DROP" }) as never, showTable: showTable as never });
    expect(await inv.storage!(7)).toBeNull();
    expect(showTable).not.toHaveBeenCalled();
  });

  it("LSST-4: SessionEndedError from show_table propagates", async () => {
    const { portS } = mk();
    const st = vi.fn(async () => { throw new SessionEndedError(); });
    await expect(portS("ann", st).storage!(7)).rejects.toBeInstanceOf(SessionEndedError);
  });

  it("LSST-5: describe stays byte-identical and never calls show_table", async () => {
    const { showTable, portS } = mk();
    const r = await portS().describe(7);
    expect(r).toEqual({
      ok: true,
      table: { id: 7, schema: "demo", name: "nyctaxi", columns: [
        { name: "fare_amount", type: "double" }, { name: "vendor_id", type: "string" }, { name: "new_col" },
      ] },
    });
    expect(Object.keys((r as { table: object }).table).sort()).toEqual(["columns", "id", "name", "schema"]);
    expect(showTable).not.toHaveBeenCalled();
  });

  it("LSST-6: the test clear hook also clears the storage cache", async () => {
    const { showTable, portS } = mk();
    await portS().storage!(7);
    __clearLiveSchemaCacheForTest();
    await portS().storage!(7);
    expect(showTable).toHaveBeenCalledTimes(2);
  });
});
