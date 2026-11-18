// 153 (AILAYER-V22-02, Option A): class breaks computed AS THE USER with the designer's SQL; values go only to the op (-> browser fold -> WMS), never to the provider, the AI audit or a log line.
import {
  AI_CB_COUNT_MAX, AI_CB_UNAVAILABLE_REASON, aiCbCategories, aiCbIsIntegerType, aiCbNumericRanges, aiCbTooFewReason,
} from "@kinetica-bi/shared";
import type { KineticaOp, KineticaPrincipal } from "../../kinetica";
import { kineticaSql } from "../../kinetica";
import { cancelKineticaJobsByTag } from "../kineticaJobs";
import { assertIdentifier } from "../columnGuard";
import { buildQuantileSql, parseQuantileResponse } from "../quantileSql";
import { buildColumnStatsSql, parseColumnStatsResponse } from "../columnStatsSql";
import { buildTopValuesSql, parseTopValuesResponse } from "../topValuesSql";
import type { ClassBreakPort, ClassBreakRequest, ClassBreakResult, LiveSchemaPort } from "./tools/types";

export const CLASS_BREAK_TIMEOUT_MS = 8000;

export type ClassBreakPortDeps = {
  requestId: string;
  principal: () => KineticaPrincipal;
  liveSchema: LiveSchemaPort;
  signal: AbortSignal;
  timeoutMs?: number;
  sql?: typeof kineticaSql;
  cancel?: typeof cancelKineticaJobsByTag;
};

const UNAVAILABLE: ClassBreakResult = { ok: false, reason: AI_CB_UNAVAILABLE_REASON };

export function createClassBreakPort(deps: ClassBreakPortDeps): ClassBreakPort {
  let seq = 0;
  const sqlFn = deps.sql ?? kineticaSql;
  const cancelFn = deps.cancel ?? cancelKineticaJobsByTag;

  async function run(stmt: string, op: KineticaOp): Promise<unknown> {
    const tag = `${deps.requestId}-cb${++seq}`;
    const timeout = new AbortController();
    const t = setTimeout(() => timeout.abort(), deps.timeoutMs ?? CLASS_BREAK_TIMEOUT_MS);
    t.unref?.();
    const combined = AbortSignal.any([deps.signal, timeout.signal]);
    let used: KineticaPrincipal | undefined;
    try {
      return await sqlFn((used = deps.principal()), stmt, { route: "AI class breaks", op, signal: combined, tag });
    } catch (e) {
      if (combined.aborted) {
        try { await cancelFn(used ?? deps.principal(), tag); } catch { /* best effort */ }
      }
      throw e;
    } finally {
      clearTimeout(t);
    }
  }

  return {
    async compute(req: ClassBreakRequest): Promise<ClassBreakResult> {
      try {
        if (deps.signal.aborted) return UNAVAILABLE;
        const n = Math.min(Math.max(Math.trunc(req.count), 2), AI_CB_COUNT_MAX);
        const d = await deps.liveSchema.describe(req.tableId);
        if (!d.ok) return UNAVAILABLE;
        const { schema, name, columns } = d.table;
        const col = columns.find((c) => c.name === req.column);
        if (!col) return UNAVAILABLE;
        if (schema) assertIdentifier(schema, "schema");
        assertIdentifier(name, "name");
        assertIdentifier(req.column, "column");
        const args = { schema, table: name, column: req.column };

        if (req.method === "top_values") {
          const values = parseTopValuesResponse(await run(buildTopValuesSql({ ...args, n }), "TOP_VALUES"));
          const cats = aiCbCategories(values, n);
          if (cats.length < 2) return { ok: false, reason: aiCbTooFewReason(req.column) };
          return { ok: true, valsType: "categorical", breaks: cats.map((value) => ({ value })) };
        }
        const stats = parseColumnStatsResponse(await run(buildColumnStatsSql(args), "COLUMN_STATS"));
        const quantileBoundaries = req.method === "quantile" ? parseQuantileResponse(await run(buildQuantileSql({ ...args, n }), "QUANTILE")) : undefined;
        const ranges = aiCbNumericRanges({ method: req.method, count: n, stats, ...(quantileBoundaries ? { quantileBoundaries } : {}), integer: aiCbIsIntegerType(col.type) });
        if (ranges.length < 2) return { ok: false, reason: aiCbTooFewReason(req.column) };
        return { ok: true, valsType: "numeric", breaks: ranges };
      } catch {
        // never the error text: it may carry values or SQL
        return UNAVAILABLE;
      }
    },
  };
}
