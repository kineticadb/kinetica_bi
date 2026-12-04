// Column truth is the user-credentialed probe (133-SPIKES S1); never the stored per-view column blob or client lists.
// Inaccessible and not-found are indistinguishable by design (AISAFE-V20-03): every failure is exactly {ok:false}.
import { kineticaSql, kineticaShowTable, type KineticaPrincipal } from "../../kinetica";
import { getTable as dbGetTable } from "../../db";
import type { Table } from "../../types";
import { assertIdentifier } from "../columnGuard";
import { SessionEndedError } from "../exportRunner";
import { buildViewColumnsProbeSql, parseProbeColumns, createViewColumnsCache } from "../viewColumns";
import { parseTableStorage, type TableStorage } from "../showTableStorage";
import type { LiveSchemaPort } from "./tools/types";

const TTL_MS = 60_000;
const caches = new Map<string, ReturnType<typeof createViewColumnsCache>>();
const cacheFor = (ttlMs: number, now: (() => number) | undefined) => {
  const key = `${ttlMs}`;
  let c = caches.get(key);
  if (!c) {
    c = createViewColumnsCache({ ttlMs, now });
    caches.set(key, c);
  }
  return c;
};

// 154: storage facts (shard key / replicated / size) per (user, table); only successful parses are cached.
const storageCache = new Map<string, { at: number; v: TableStorage }>();

export function __clearLiveSchemaCacheForTest(): void {
  storageCache.clear();
  for (const c of caches.values()) c.clear();
  caches.clear();
}

export function createLiveSchema(opts: {
  username: string;
  principal: () => KineticaPrincipal;
  getTable?: (id: number) => Table | undefined;
  sql?: typeof kineticaSql;
  showTable?: typeof kineticaShowTable;
  ttlMs?: number;
  now?: () => number;
  /** Aborts an in-flight probe request (HTTP only); the answer's abort signal. */
  signal?: AbortSignal;
  /** The answer's request id: tags probe SQL so its Kinetica job can be cancelled. */
  tag?: string;
}): LiveSchemaPort {
  const getTable = opts.getTable ?? dbGetTable;
  const sql = opts.sql ?? kineticaSql;
  const showTable = opts.showTable ?? kineticaShowTable;
  const cache = cacheFor(opts.ttlMs ?? TTL_MS, opts.now);
  return {
    async describe(tableId) {
      let t: Table | undefined;
      let from: string;
      try {
        t = getTable(tableId);
        if (!t) return { ok: false };
        if (t.schema) assertIdentifier(t.schema, "schema");
        assertIdentifier(t.name, "name");
        from = t.schema ? `${t.schema}.${t.name}` : t.name;
      } catch {
        return { ok: false };
      }
      const key = `${opts.username.toLowerCase()}:${tableId}`;
      const build = (names: string[]) => ({
        ok: true as const,
        table: {
          id: tableId,
          schema: t!.schema,
          name: t!.name,
          ...(t!.description ? { description: t!.description } : {}),
          columns: names.map((name) => {
            const type = Object.prototype.hasOwnProperty.call(t!.columns, name) ? t!.columns[name] : undefined;
            return type !== undefined ? { name, type } : { name };
          }),
        },
      });
      const hit = cache.get(key);
      if (hit) return build(hit);
      try {
        const res = await sql(opts.principal(), buildViewColumnsProbeSql(from), { route: "AI describe_table", op: "DISCOVERY", signal: opts.signal, tag: opts.tag });
        const names = parseProbeColumns(res);
        cache.set(key, names);
        return build(names);
      } catch (e) {
        if (e instanceof SessionEndedError) throw e;
        return { ok: false };
      }
    },
    async storage(tableId) {
      let from: string;
      try {
        const t = getTable(tableId);
        if (!t) return null;
        if (t.schema) assertIdentifier(t.schema, "schema");
        assertIdentifier(t.name, "name");
        from = t.schema ? `${t.schema}.${t.name}` : t.name;
      } catch {
        return null;
      }
      const key = `${opts.username.toLowerCase()}:${tableId}`;
      const now = opts.now ?? Date.now;
      const hit = storageCache.get(key);
      if (hit && now() - hit.at < (opts.ttlMs ?? TTL_MS)) return hit.v;
      try {
        const body = await showTable(opts.principal(), from, {
          route: "AI storage",
          op: "DISCOVERY",
          showOptions: { get_sizes: "true", no_error_if_not_exists: "true" },
        });
        const v = parseTableStorage(body, from);
        if (v) storageCache.set(key, { at: now(), v });
        return v;
      } catch (e) {
        if (e instanceof SessionEndedError) throw e;
        return null;
      }
    },
  };
}
