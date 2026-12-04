// Phase 155 (INSIGHT-V22-02/03): held Find-insights runs (memory only, like Approve-first proposals: ops never go to ai_audit)
// and the per-Add-chart audit update. A run is never applied by itself; each Add chart re-checks its ops (aiInsightRoutes.ts).
import type Database from "better-sqlite3";
import type { AiOp, AskRequest } from "@kinetica-bi/shared";
import { db } from "../db";

export const AI_INSIGHT_TTL_MS = 60 * 60_000;
export const AI_INSIGHT_MAX_PER_USER = 20;
export type HeldFinding = { headline: string; chart: string; idxs: number[]; added: boolean };
export type HeldInsight = { auditId: number; username: string; dashboardId: number; ops: AiOp[]; findings: HeldFinding[]; createdMs: number };

const held = new Map<number, HeldInsight>();

function purgeExpired(now: number): void {
  for (const [id, p] of held) if (now - p.createdMs > AI_INSIGHT_TTL_MS) held.delete(id);
}

export function registerInsight(p: { auditId: number; username: string; dashboardId: number; ops: AiOp[]; findings: { headline: string; chart: string; idxs: number[] }[]; now: number }): void {
  purgeExpired(p.now);
  const username = p.username.toLowerCase();
  held.set(p.auditId, {
    auditId: p.auditId, username, dashboardId: p.dashboardId, ops: p.ops,
    findings: p.findings.map((f) => ({ headline: f.headline, chart: f.chart, idxs: [...f.idxs], added: false })),
    createdMs: p.now,
  });
  const mine = [...held.values()].filter((h) => h.username === username).sort((a, b) => a.createdMs - b.createdMs || a.auditId - b.auditId);
  for (const h of mine.slice(0, Math.max(0, mine.length - AI_INSIGHT_MAX_PER_USER))) held.delete(h.auditId);
}

export function getInsight(auditId: number, username: string, now: number = Date.now()): HeldInsight | undefined {
  const p = held.get(auditId);
  if (!p) return undefined;
  if (now - p.createdMs > AI_INSIGHT_TTL_MS) {
    held.delete(auditId);
    return undefined;
  }
  return p.username === username.toLowerCase() ? p : undefined;
}

export function markFindingAdded(auditId: number, index: number): boolean {
  const f = held.get(auditId)?.findings[index];
  if (!f) return false;
  f.added = true;
  return true;
}

export function __resetInsightsForTest(): void {
  held.clear();
}

/** One below the lowest temp id (widget, layer or view) already in the snapshot. */
export function firstFreeTempId(snapshot: AskRequest["snapshot"]): number {
  const ids = [...snapshot.widgets, ...snapshot.layers, ...snapshot.dynamicViews].map((x) => x.id).filter((id) => id < 0);
  return Math.min(0, ...ids) - 1;
}

/** Gives every add_* op a fresh temp id from `start` downward and rewrites references to them. Never mutates the input. */
export function renumberTempIds(ops: readonly AiOp[], start: number): AiOp[] {
  const out = ops.map((o) => structuredClone(o)) as unknown as Record<string, unknown>[];
  const map = new Map<number, number>();
  let next = start;
  for (const o of out) {
    if (o.op === "add_widget" || o.op === "add_dynamic_view" || o.op === "add_layer") {
      map.set(o.tempId as number, next);
      o.tempId = next--;
    }
  }
  const remap = (v: unknown): unknown => (typeof v === "number" && map.has(v) ? map.get(v) : v);
  for (const o of out) {
    if (o.op === "add_widget") {
      const cfg = o.config as Record<string, unknown> | undefined;
      if (cfg && "dynamicViewId" in cfg) cfg.dynamicViewId = remap(cfg.dynamicViewId);
    } else if (o.op === "add_layer") {
      if ("widgetId" in o) o.widgetId = remap(o.widgetId);
      if ("dynamicViewId" in o) o.dynamicViewId = remap(o.dynamicViewId);
    }
  }
  return out as unknown as AiOp[];
}

const GUARD = "id=@id AND lower(username)=lower(@u) AND status='final' AND outcome='ok' AND kind='insights'";

export function insightRowExists(auditId: number, username: string, conn: Database.Database = db): boolean {
  return !!conn.prepare(`SELECT 1 FROM ai_audit WHERE ${GUARD}`).get({ id: auditId, u: username });
}

/** Appends one Add chart to the run's own audit row; the outcome is untouched so the run stays rateable. */
export function recordInsightAdd(a: { auditId: number; username: string; headline: string; applied: string[] }, conn: Database.Database = db): boolean {
  const run = conn.transaction((): boolean => {
    const row = conn.prepare(`SELECT changes_json FROM ai_audit WHERE ${GUARD}`).get({ id: a.auditId, u: a.username }) as { changes_json: string | null } | undefined;
    if (!row) return false;
    let prev: { applied?: string[]; added?: string[] } = {};
    try { prev = JSON.parse(row.changes_json ?? "{}") ?? {}; } catch { /* keep empty */ }
    const merged = {
      ...prev,
      applied: [...(Array.isArray(prev.applied) ? prev.applied : []), ...a.applied],
      added: [...(Array.isArray(prev.added) ? prev.added : []), a.headline],
    };
    const info = conn.prepare(`UPDATE ai_audit SET changes_json=@c WHERE ${GUARD}`).run({ id: a.auditId, u: a.username, c: JSON.stringify(merged) });
    return info.changes === 1;
  });
  const ok = run();
  // OBS-01 metadata only: never the headline or labels.
  if (ok) console.log(JSON.stringify({ ts: new Date().toISOString(), level: "info", event: "ai_insight_added", username: a.username.toLowerCase() }));
  return ok;
}
