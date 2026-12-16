/**
 * Phase 45 Plan 01 (TIMELINE-V17-05): pure SQL builder for one timeline metric.
 *
 * Plan 45-03 TimelineRenderer issues N parallel runSql() calls (one per metric)
 * and merges the result arrays on the `bucket` column.
 *
 * Empty-schema (schema === "") → unprefixed FROM target. Required for DV-bound
 * widgets (Phase 44 follow-up; mirrors columnStatsSql.ts:39 pattern).
 *
 * Zero React/Recharts/Zustand imports. Consumed by Plan 45-03 TimelineRenderer.tsx.
 */

import { aggregateExpr } from "./aggregationLabels";
import type { TimelineInterval, TimelineMetric } from "./timelineBin";
import { andTimeRange, buildTimelineBucket, type TimelineTimeRange } from "./timelineBin";
import { MAX_SERIES } from "./groupedSeries";
import { andCustomWhere } from "./customWhere";
import { resolveMetricExpr } from "./customMetricSql";

export type BuildTimelineSqlArgs = {
  schema: string; // empty string for DV-bound (viewName-as-table); see Phase 44 follow-up
  table: string;
  timeCol: string;
  metric: TimelineMetric;
  interval: TimelineInterval;
  maxIntervals: number; // serves as LIMIT
  /**
   * Phase 72: optional group-by column. When a non-empty string, the query splits
   * into one series per distinct value (`<groupByColumn> AS series`) instead of the
   * single per-metric line. Absent/empty → ungrouped output BYTE-IDENTICAL to before.
   */
  groupByColumn?: string;
  /**
   * Phase 72: optional top-N series allow-list (from the top-N pre-query). When
   * provided alongside groupByColumn, the main query filters
   * `AND <groupByColumn> IN (<values>)` and scales LIMIT by the list length so no
   * selected series is clipped mid-range.
   */
  seriesIn?: (string | number)[];
  /**
   * Phase 98 (VIZSQL-V119-02): raw-SQL predicate ANDed after the existing IS-NOT-NULL
   * clause; absent/empty → byte-identical output (VIZSQL-V119-03).
   */
  customWhere?: string;
  /**
   * Phase 100 (METRIC-V119-04): table id used only to resolve custom metric ids
   * via selectMetrics(tableId). Absent/undefined → real-column path (byte-identical).
   * The custom metric id itself lives on metric.metricId.
   */
  tableId?: number;
  /**
   * Phase 127 D-14/D-16: overflowProbe asks one extra row so the renderer can tell
   * 'exactly full' from 'more exist'; has_more_records cannot, because it only
   * reflects the server envelope. Grouped path only; ungrouped output is untouched.
   */
  overflowProbe?: boolean;
  /**
   * TPLAY-V26-07: the zoom's visible range — ANDed after IS NOT NULL (before customWhere) as
   * `timeCol >= start AND timeCol <= end` (the band filter's own bounds). Absent → byte-identical output.
   */
  timeRange?: TimelineTimeRange | null;
};

/** Row limit of the grouped query (maxIntervals x series). Shared with the renderer's slice. */
export function groupedTimelineLimit(args: { maxIntervals: number; seriesIn?: (string | number)[] }): number {
  const { maxIntervals, seriesIn } = args;
  const hasSeriesIn = Array.isArray(seriesIn) && seriesIn.length > 0;
  return hasSeriesIn ? maxIntervals * seriesIn!.length : maxIntervals * MAX_SERIES;
}

/** Format a seriesIn value for SQL: numbers verbatim, strings single-quoted with internal quotes doubled. */
function formatSeriesInValue(v: string | number): string {
  if (typeof v === "number") return String(v);
  return `'${v.replace(/'/g, "''")}'`;
}

/**
 * Build the aggregation expression for a single metric.
 * COUNT_DISTINCT is NOT a Kinetica function — use COUNT(DISTINCT col) instead.
 */
function aggExpr(metric: TimelineMetric): string {
  return aggregateExpr(metric.aggregation, metric.column); // COUNT_DISTINCT / COUNT_ALL shapes live there
}

/**
 * Build the full per-metric timeline query.
 *
 * Emitted shape (ungrouped — no groupByColumn):
 *   SELECT <bucket> AS bucket, <agg> AS value
 *   FROM <schema.table | table>
 *   WHERE <timeCol> IS NOT NULL
 *   GROUP BY bucket
 *   ORDER BY bucket ASC
 *   LIMIT <maxIntervals>
 *
 * Emitted shape (grouped — non-empty groupByColumn, Phase 72):
 *   SELECT <bucket> AS bucket, <groupByColumn> AS series, <agg> AS value
 *   FROM <schema.table | table>
 *   WHERE <timeCol> IS NOT NULL AND <groupByColumn> IS NOT NULL
 *         [AND <groupByColumn> IN (<seriesIn>)]
 *   GROUP BY bucket, series
 *   ORDER BY bucket ASC
 *   LIMIT <maxIntervals * MAX_SERIES | maxIntervals * seriesIn.length>
 *
 * The GROUP BY uses the literal alias `bucket` (not the full expression) so
 * Kinetica's SQL engine references the computed column. This is the standard
 * GROUP-BY-alias pattern and matches the Recharts merge expectation downstream
 * where row data keys are `{ bucket: string; value: number | null }`.
 */
export function buildTimelineSql(args: BuildTimelineSqlArgs): string {
  const { schema, table, timeCol, metric, interval, maxIntervals, groupByColumn, seriesIn, customWhere, tableId, overflowProbe, timeRange } = args;
  // Phase 44 follow-up: empty schema means the table arg is a bare unprefixed
  // identifier (e.g. a dynamic view's materialized view name).
  const fromTarget = schema === "" ? table : `${schema}.${table}`;
  const bucket = buildTimelineBucket(timeCol, interval);
  const realAgg = aggExpr(metric);
  const resolved = resolveMetricExpr(metric.metricId, realAgg, tableId);
  // orphaned custom id → realAgg (col likely "" for a custom selection → existing empty/error state, per Phase 100 orphan decision)
  const agg = resolved ?? realAgg;
  // Phase 98: compute once; returns "" when absent/empty (byte-identical no-op).
  const cw = andCustomWhere(customWhere);
  // TPLAY-V26-07: "" when not zoomed (byte-identical).
  const tr = andTimeRange(timeCol, timeRange);

  // Ungrouped path — kept literally identical for the byte-for-byte backward-compat lock.
  if (!groupByColumn) {
    return (
      `SELECT ${bucket} AS bucket, ${agg} AS value ` +
      `FROM ${fromTarget} ` +
      `WHERE ${timeCol} IS NOT NULL${tr}${cw} ` +
      `GROUP BY bucket ` +
      `ORDER BY bucket ASC ` +
      `LIMIT ${maxIntervals}`
    );
  }

  // Grouped path (Phase 72): one series per distinct groupByColumn value.
  const hasSeriesIn = Array.isArray(seriesIn) && seriesIn.length > 0;
  const inClause = hasSeriesIn
    ? ` AND ${groupByColumn} IN (${seriesIn!.map(formatSeriesInValue).join(", ")})`
    : "";
  const limit = groupedTimelineLimit({ maxIntervals, seriesIn });
  return (
    `SELECT ${bucket} AS bucket, ${groupByColumn} AS series, ${agg} AS value ` +
    `FROM ${fromTarget} ` +
    `WHERE ${timeCol} IS NOT NULL AND ${groupByColumn} IS NOT NULL${inClause}${tr}${cw} ` +
    `GROUP BY bucket, series ` +
    `ORDER BY bucket ASC ` +
    `LIMIT ${overflowProbe ? limit + 1 : limit}`
  );
}
