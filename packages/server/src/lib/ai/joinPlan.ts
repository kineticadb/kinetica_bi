// 154 (GENMULTI-V22-02): pure join planner. Server computes and gates the keys; the model words the answer. No I/O, no row values.
import { aiFilterDataTypeOf } from "@kinetica-bi/shared";
import { sanitizeSchemaText } from "./untrusted";

export const JOIN_SMALL_TABLE_ROWS = 1_000_000; // CONTEXT: "about 1M rows", measured on the joined side
export const KEEP_TABLES_SEPARATE = "Keep tables separate";
const CHOICE_CHARS = 200; // mirrors replyTrailer CHOICE_MAX_CHARS

export type JoinPlanStorage = { shardKeys: string[]; replicated: boolean; rowCount: number | null };
export type JoinPlanTable = { id: number; schema: string; name: string; columns: { name: string; type?: string }[]; storage: JoinPlanStorage | null };
export type JoinEdgeStatus = "aligned" | "replicated" | "unchecked" | "small";
export type JoinEdge = { leftTableId: number; leftColumn: string; rightTableId: number; rightColumn: string; match: "same_name" | "key_pattern"; status: JoinEdgeStatus };
export type JoinPlan = { mainTableId: number; joins: JoinEdge[]; lone: { tableId: number; reason: string }[]; choices: string[] };
export type JoinFacts = {
  mainTable: string;
  tables: { tableId: number; table: string; size: "small" | "large" | "unknown" }[];
  joins: { tableId: number; type: "left"; on: { leftTable: number; left: string; right: string }[] }[];
  keys: string[];
  choices: string[];
  leftOut: { table: string; reason: string }[];
};

type Col = { name: string; type?: string };
const BARE = new Set(["id", "key", "code"]);
const STATUS_RANK: Record<JoinEdgeStatus, number> = { aligned: 0, replicated: 1, unchecked: 2, small: 3 };

function isIdLike(name: string): boolean {
  return /^(?:.+_)?(?:id|key|code)$/.test(name.toLowerCase()) || /[a-z0-9](?:Id|ID|Key|Code)$/.test(name);
}

function tableMatches(tableName: string, x: string): boolean {
  const t = tableName.toLowerCase();
  return t === x || t === `${x}s` || t === `${x}es`;
}

/** One direction: column `a` on table A, column `b` on table B. */
function matchOf(a: string, aTable: string, b: string, bTable: string): "same_name" | "key_pattern" | null {
  const al = a.toLowerCase();
  const bl = b.toLowerCase();
  if (al === bl) return isIdLike(a) && !BARE.has(al) ? "same_name" : null;
  const oneWay = (x: string, xl: string, y: string, yl: string, yTable: string): boolean => {
    const m = /^(.+)_id$/.exec(xl);
    if (m && yl === "id" && tableMatches(yTable, m[1])) return true; // (i) x_id = id on table x/xs/xes
    return xl.endsWith(`_${yl}`) && xl.length > yl.length + 1 && isIdLike(y) && !BARE.has(yl) && x.length > 0; // (ii) prefix_k = k
  };
  if (oneWay(a, al, b, bl, bTable) || oneWay(b, bl, a, al, aTable)) return "key_pattern";
  return null;
}

function keyBetween(S: JoinPlanTable, T: JoinPlanTable): { s: string; t: string; match: "same_name" | "key_pattern" } | null {
  let best: { s: string; t: string; match: "same_name" | "key_pattern" } | null = null;
  const cls = (c: Col) => aiFilterDataTypeOf(c.type);
  for (const a of S.columns) {
    for (const b of T.columns) {
      const ca = cls(a);
      if (ca !== cls(b) || (ca !== "number" && ca !== "string")) continue;
      const match = matchOf(a.name, S.name, b.name, T.name);
      if (!match) continue;
      const cand = { s: a.name, t: b.name, match };
      if (!best || rankKey(cand) < rankKey(best)) best = cand;
    }
  }
  return best;
}
const rankKey = (k: { s: string; match: string }) => `${k.match === "same_name" ? 0 : 1}|${String(k.s.length).padStart(4, "0")}|${k.s}`;

function statusOf(S: JoinPlanTable, s: string, T: JoinPlanTable, t: string): JoinEdgeStatus | null {
  if (S.storage === null || T.storage === null) return "unchecked";
  const aligned = S.storage.shardKeys.length === 1 && T.storage.shardKeys.length === 1 &&
    S.storage.shardKeys[0].toLowerCase() === s.toLowerCase() && T.storage.shardKeys[0].toLowerCase() === t.toLowerCase();
  if (aligned) return "aligned";
  if (S.storage.replicated || T.storage.replicated) return "replicated";
  if (T.storage.rowCount !== null && T.storage.rowCount < JOIN_SMALL_TABLE_ROWS) return "small";
  return null;
}

function displayNames(tables: readonly JoinPlanTable[]): Map<number, string> {
  const count = new Map<string, number>();
  for (const t of tables) count.set(t.name, (count.get(t.name) ?? 0) + 1);
  return new Map(tables.map((t) => [t.id, (count.get(t.name) ?? 0) > 1 ? `${t.schema}.${t.name}` : t.name]));
}

const keysText = (e: JoinEdge) => (e.leftColumn.toLowerCase() === e.rightColumn.toLowerCase() ? e.leftColumn : `${e.leftColumn} = ${e.rightColumn}`);
const firstFit = (c: string[]) => c.find((x) => x.length <= CHOICE_CHARS) ?? c[c.length - 1];

export function planJoins(tables: readonly JoinPlanTable[], opts: { maxJoins: number }): JoinPlan {
  const names = displayNames(tables);
  const nm = (id: number) => names.get(id) ?? "";
  const pos = new Map(tables.map((t, i) => [t.id, i]));
  type Cand = { edge: JoinEdge; dropped?: string };
  const cache = new Map<string, Cand | null>();
  const cand = (S: JoinPlanTable, T: JoinPlanTable): Cand | null => {
    const ck = `${S.id}>${T.id}`;
    if (cache.has(ck)) return cache.get(ck) ?? null;
    const k = keyBetween(S, T);
    let out: Cand | null = null;
    if (k) {
      const status = statusOf(S, k.s, T, k.t);
      const edge = { leftTableId: S.id, leftColumn: k.s, rightTableId: T.id, rightColumn: k.t, match: k.match, status: status ?? "unchecked" } as JoinEdge;
      out = status ? { edge } : { edge, dropped: `${nm(T.id)} is not sharded on ${k.t} and too large to join quickly` };
    }
    cache.set(ck, out);
    return out;
  };

  const joins: JoinEdge[] = [];
  const inTree = new Set<number>(tables.length ? [tables[0].id] : []);
  while (joins.length < opts.maxJoins) {
    let best: JoinEdge | null = null;
    const order = (e: JoinEdge) => [STATUS_RANK[e.status], e.match === "same_name" ? 0 : 1, pos.get(e.rightTableId) ?? 0];
    for (const S of tables.filter((t) => inTree.has(t.id))) {
      for (const T of tables.filter((t) => !inTree.has(t.id))) {
        const c = cand(S, T);
        if (!c || c.dropped) continue;
        if (!best) { best = c.edge; continue; }
        const a = order(c.edge), b = order(best);
        const diff = a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || (c.edge.leftColumn < best.leftColumn ? -1 : c.edge.leftColumn > best.leftColumn ? 1 : 0);
        if (diff < 0) best = c.edge;
      }
    }
    if (!best) break;
    joins.push(best);
    inTree.add(best.rightTableId);
  }

  const lone: JoinPlan["lone"] = [];
  for (const T of tables.slice(1)) {
    if (inTree.has(T.id)) continue;
    const cs = tables.filter((S) => S.id !== T.id).map((S) => cand(S, T)).filter((c): c is Cand => c !== null);
    const usableFromTree = tables.some((S) => inTree.has(S.id) && S.id !== T.id && (() => { const c = cand(S, T); return !!c && !c.dropped; })());
    const dropped = cs.find((c) => c.dropped);
    if (usableFromTree) lone.push({ tableId: T.id, reason: `the join limit (${opts.maxJoins}) stopped joining ${nm(T.id)}` });
    else if (dropped) lone.push({ tableId: T.id, reason: dropped.dropped as string });
    else lone.push({ tableId: T.id, reason: `${nm(T.id)} has no shared key column with the other tables` });
  }

  return { mainTableId: tables[0]?.id ?? 0, joins, lone, choices: choicesOf(joins, nm) };
}

function choicesOf(joins: JoinEdge[], nm: (id: number) => string): string[] {
  if (joins.length === 0) return [];
  const slow = (e: JoinEdge[]) => (e.some((x) => x.status === "small") ? " - may be slow" : "");
  const LR = (e: JoinEdge) => `${nm(e.leftTableId)} to ${nm(e.rightTableId)}`;
  const j0 = joins[0];
  if (joins.length === 1) {
    return [
      firstFit([`Join ${LR(j0)} on ${keysText(j0)} (left)${slow([j0])}`, `Join ${LR(j0)} (left)${slow([j0])}`, `Join the tables on the listed keys (left)${slow([j0])}`]),
      KEEP_TABLES_SEPARATE,
    ];
  }
  const all = firstFit([
    `Join ${joins.map((e) => `${LR(e)} on ${keysText(e)}`).join(", ")} (left)${slow(joins)}`,
    `Join all ${joins.length + 1} tables on the listed keys (left)${slow(joins)}`,
  ]);
  const only = firstFit([
    `Join ${LR(j0)} on ${keysText(j0)} only (left)${slow([j0])}`,
    `Join ${LR(j0)} only (left)${slow([j0])}`,
    `Join only the first listed key (left)${slow([j0])}`,
  ]);
  return [all, only, KEEP_TABLES_SEPARATE];
}

export function joinFactsBody(plan: JoinPlan, tables: readonly JoinPlanTable[]): JoinFacts {
  const names = displayNames(tables);
  const nm = (id: number) => sanitizeSchemaText(names.get(id) ?? "", 128);
  const col = (s: string) => sanitizeSchemaText(s, 128);
  const joinIndex = new Map<number, number>([[plan.mainTableId, 0]]);
  plan.joins.forEach((e, i) => joinIndex.set(e.rightTableId, i + 1));
  const why: Record<JoinEdgeStatus, string> = {
    aligned: "both sharded on the key", replicated: "replicated", unchecked: "couldn't check sharding", small: "small table, may be slow",
  };
  return {
    mainTable: tables.length ? nm(tables[0].id) : "",
    tables: tables.map((t) => ({
      tableId: t.id,
      table: nm(t.id),
      size: t.storage?.rowCount == null ? "unknown" : t.storage.rowCount < JOIN_SMALL_TABLE_ROWS ? "small" : "large",
    })),
    joins: plan.joins.map((e) => ({
      tableId: e.rightTableId, type: "left" as const,
      on: [{ leftTable: joinIndex.get(e.leftTableId) ?? 0, left: col(e.leftColumn), right: col(e.rightColumn) }],
    })),
    keys: plan.joins.map((e) => `${nm(e.leftTableId)}.${col(e.leftColumn)} = ${nm(e.rightTableId)}.${col(e.rightColumn)} (left; ${why[e.status]})`),
    choices: plan.choices.map((c) => sanitizeSchemaText(c, 200)),
    leftOut: plan.lone.map((l) => ({ table: nm(l.tableId), reason: sanitizeSchemaText(l.reason, 200) })),
  };
}
