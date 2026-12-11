// Phase 139: ONE list of config keys renderers read as column names (moved from server gateway.ts), plus the D-17 planner.
export const AI_COLUMN_BINDING_KEYS = ["metric", "metricColumn", "groupByColumn", "groupByColumns"] as const;
/** Widget types whose SQL is regenerated from structured fields, so a repoint to the base table is safe. */
export const AI_REPOINTABLE_WIDGET_TYPES = ["bar", "line", "pie", "table", "bignumber", "records"] as const;

function pushNames(out: string[], v: unknown): void {
  const items = Array.isArray(v) ? v : typeof v === "string" ? v.split(",") : [];
  for (const it of items) {
    if (typeof it !== "string") continue;
    const t = it.trim();
    if (t !== "") out.push(t);
  }
}
const dedupe = (xs: string[]): string[] => [...new Set(xs)];

export function aiWidgetColumnRefs(cfg: Readonly<Record<string, unknown>>): string[] {
  const out: string[] = [];
  for (const k of AI_COLUMN_BINDING_KEYS) {
    const v = cfg[k];
    if (typeof v === "string" || Array.isArray(v)) {
      // binding keys hold single names; do not comma-split them
      if (typeof v === "string") { if (v.trim() !== "") out.push(v.trim()); } else pushNames(out, v.filter((x) => typeof x === "string"));
    }
  }
  pushNames(out, cfg.columns);
  if (typeof cfg.sortField === "string" && cfg.sortField.trim() !== "") out.push(cfg.sortField.trim());
  // 142 timeline: model-facing timeColumn; renderer config timeCol + metrics[].column
  for (const k of ["timeColumn", "timeCol"]) {
    const v = cfg[k];
    if (typeof v === "string" && v.trim() !== "") out.push(v.trim());
  }
  if (Array.isArray(cfg.metrics)) {
    for (const m of cfg.metrics) {
      const c = typeof m === "object" && m !== null ? (m as { column?: unknown }).column : undefined;
      if (typeof c === "string" && c.trim() !== "") out.push(c.trim());
    }
  }
  // Data Table additional metrics: { column, aggregation } entries ({ metricId } carries no column)
  if (Array.isArray(cfg.extraMetrics)) {
    for (const m of cfg.extraMetrics) {
      const c = typeof m === "object" && m !== null ? (m as { column?: unknown }).column : undefined;
      if (typeof c === "string" && c.trim() !== "") out.push(c.trim());
    }
  }
  return dedupe(out);
}

function parseTop(v: unknown): Record<string, unknown> | undefined {
  if (typeof v === "string") {
    try {
      const o: unknown = JSON.parse(v);
      return typeof o === "object" && o !== null && !Array.isArray(o) ? (o as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  }
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

export function aiLayerColumnRefs(
  cfg: Readonly<Record<string, unknown>>,
  top?: { cb_config?: unknown; track_config?: unknown },
): string[] {
  const out: string[] = [];
  const add = (v: unknown) => {
    if (typeof v === "string" && v.trim() !== "") out.push(v.trim());
  };
  for (const k of ["latColumn", "lonColumn", "wktColumn", "wkbColumn", "valueColumn"]) add(cfg[k]);
  // 166/167: nested h3 value column and boundary key / label (all on the layer's own table). The
  // boundary POINTS columns are on another table (config.boundary.points.tableId), so they are not
  // listed here: these refs are checked against the layer's table.
  const nested = (v: unknown): Record<string, unknown> | undefined =>
    typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  add(nested(cfg.h3)?.valueColumn);
  const b = nested(cfg.boundary);
  if (b) {
    add(b.keyColumn);
    add(b.labelColumn);
  }
  // 153: top-level cb_config/track_config (never layer.config.*); names only - breaks/values are never read.
  const cb = parseTop(top?.cb_config);
  if (cb) add(cb.attr);
  const tr = parseTop(top?.track_config);
  if (tr) for (const k of ["xCol", "yCol", "trackIdAttr", "trackOrderAttr"]) add(tr[k]);
  return dedupe(out);
}

export type DvDependent = { id: number; type?: string; refs: readonly string[] };
export type DvDependentsPlan = { repoint: { widgetIds: number[]; layerIds: number[] }; drop: { widgetIds: number[]; layerIds: number[] } };

/** D-17: repoint when EVERY referenced column exists on the view's base table (and, for widgets, the type regenerates SQL); otherwise drop. Column names only, never values. */
export function planDvDependents(input: {
  widgets: readonly DvDependent[];
  layers: readonly DvDependent[];
  baseColumns: readonly string[];
}): DvDependentsPlan {
  const base = new Set(input.baseColumns);
  const fits = (d: DvDependent) => d.refs.every((r) => base.has(r));
  const plan: DvDependentsPlan = { repoint: { widgetIds: [], layerIds: [] }, drop: { widgetIds: [], layerIds: [] } };
  for (const w of input.widgets) {
    const ok = (AI_REPOINTABLE_WIDGET_TYPES as readonly string[]).includes(w.type ?? "") && fits(w);
    (ok ? plan.repoint : plan.drop).widgetIds.push(w.id);
  }
  for (const l of input.layers) (fits(l) ? plan.repoint : plan.drop).layerIds.push(l.id);
  return plan;
}
