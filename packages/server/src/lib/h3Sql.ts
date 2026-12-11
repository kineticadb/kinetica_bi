/**
 * Phase 166 (H3 hexagon layer): pure SQL builders + parsers for the /api/h3 routes.
 *
 * SQL shapes are the ones proven on the cluster spike (2026-12-10, demo.nyctaxi 500k rows, 0.2-0.3 s):
 *   SELECT h3_cell, H3_CELLTOBOUNDARY(h3_cell) AS h3_wkt, h3_value
 *   FROM (SELECT H3_XYTOCELL(<lon>, <lat>, <res>) AS h3_cell, <AGG> AS h3_value
 *         FROM <source> WHERE <lon> IS NOT NULL AND <lat> IS NOT NULL GROUP BY 1)
 *
 * Every identifier is re-checked here (defense in depth): the route has already proven the columns
 * exist on the registered table and that the source is the caller's own filter view or the base table.
 *
 * Pure module — no express / db / kinetica imports.
 */
import { assertIdentifier, SQL_IDENT_RE } from "./columnGuard";
import { hashKey8, sanitizeForViewName } from "./viewNaming";

export const H3_MAX_CELLS = 50_000;
export const H3_MIN_RES = 0;
export const H3_MAX_RES = 15;
/** At most 5 classes → at most 4 interior breaks. */
export const H3_MAX_CLASSES = 5;

export const H3_AGGS = ["count", "sum", "avg", "min", "max"] as const;
export type H3Agg = (typeof H3_AGGS)[number];

export class H3InputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "H3InputError";
  }
}

export function isH3Agg(v: unknown): v is H3Agg {
  return typeof v === "string" && (H3_AGGS as readonly string[]).includes(v);
}

export function assertH3Resolution(v: unknown): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < H3_MIN_RES || v > H3_MAX_RES) {
    throw new H3InputError(`resolution must be an integer in [${H3_MIN_RES}, ${H3_MAX_RES}].`);
  }
  return v;
}

/** `schema.table` or a bare identifier; every dotted part must be a plain identifier. */
function assertSourceRef(source: string): void {
  const parts = source.split(".");
  if (parts.length < 1 || parts.length > 2 || !parts.every((p) => SQL_IDENT_RE.test(p))) {
    throw new H3InputError("source must be a plain identifier or schema.table.");
  }
}

type CellArgs = { source: string; lonCol: string; latCol: string; res: number };
export type H3SelectArgs = CellArgs & { agg: H3Agg; valueCol?: string };

function cellExpr(a: CellArgs): string {
  assertSourceRef(a.source);
  assertIdentifier(a.lonCol, "lonColumn");
  assertIdentifier(a.latCol, "latColumn");
  assertH3Resolution(a.res);
  return `H3_XYTOCELL(${a.lonCol}, ${a.latCol}, ${a.res})`;
}

function whereNotNull(a: CellArgs): string {
  return `FROM ${a.source} WHERE ${a.lonCol} IS NOT NULL AND ${a.latCol} IS NOT NULL GROUP BY 1`;
}

function aggExpr(agg: H3Agg, valueCol: string | undefined): string {
  if (!isH3Agg(agg)) throw new H3InputError("agg must be one of count, sum, avg, min, max.");
  if (agg === "count") return "COUNT(*)";
  if (typeof valueCol !== "string" || valueCol === "") {
    throw new H3InputError(`valueColumn is required for agg "${agg}".`);
  }
  assertIdentifier(valueCol, "valueColumn");
  return `${agg.toUpperCase()}(${valueCol})`;
}

/** The SELECT body of the h3 materialized view (no outer parens — createOrReplaceMaterialized wraps it). */
export function buildH3ViewSelect(a: H3SelectArgs): string {
  const cell = cellExpr(a);
  const value = aggExpr(a.agg, a.valueCol);
  return (
    "SELECT h3_cell, H3_CELLTOBOUNDARY(h3_cell) AS h3_wkt, h3_value FROM (" +
    `SELECT ${cell} AS h3_cell, ${value} AS h3_value ${whereNotNull(a)})`
  );
}

/** Preflight: how many distinct cells the source produces at `res`. */
export function buildH3CellCountSql(a: CellArgs): string {
  return `SELECT COUNT(*) FROM (SELECT ${cellExpr(a)} AS h3_cell ${whereNotNull(a)})`;
}

/**
 * Next resolution to try when `cellCount` is over `cap`. Each H3 level has ~7x the cells of the
 * level above, so jump ceil(log7(count/cap)) levels (at least one), never below 0.
 */
export function stepDownResolution(res: number, cellCount: number, cap: number = H3_MAX_CELLS): number {
  const ratio = cellCount / cap;
  const steps = Math.max(1, Math.ceil(Math.log(ratio) / Math.log(7)));
  return Math.max(H3_MIN_RES, res - steps);
}

export function buildH3StatsSql(view: string): string {
  assertIdentifier(view, "viewName");
  return `SELECT COUNT(*), MIN(h3_value), MAX(h3_value) FROM ${view}`;
}

function num(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return null;
}

function firstOf(encoded: unknown, col: string): unknown {
  if (!encoded || typeof encoded !== "object") return undefined;
  const arr = (encoded as Record<string, unknown>)[col];
  return Array.isArray(arr) ? arr[0] : undefined;
}

export type H3Stats = { count: number; min: number | null; max: number | null };

export function parseH3Stats(encoded: unknown): H3Stats {
  return {
    count: num(firstOf(encoded, "column_1")) ?? 0,
    min: num(firstOf(encoded, "column_2")),
    max: num(firstOf(encoded, "column_3")),
  };
}

/**
 * Quantile bucket MINs → class breaks. A break b is the INCLUSIVE lower bound of a class, so only
 * min < b <= max produce a non-empty class. Sorted, deduped, at most H3_MAX_CLASSES - 1.
 * A single-valued view (min === max) has no breaks → one class.
 */
export function normalizeH3Breaks(raw: readonly number[], min: number, max: number): number[] {
  const kept = Array.from(new Set(raw.filter((b) => Number.isFinite(b) && b > min && b <= max))).sort((x, y) => x - y);
  if (kept.length <= H3_MAX_CLASSES - 1) return kept;
  // More candidates than classes: keep an evenly spaced subset (first + last preserved).
  const out: number[] = [];
  const n = H3_MAX_CLASSES - 1;
  for (let i = 0; i < n; i++) out.push(kept[Math.round((i * (kept.length - 1)) / (n - 1))]);
  return Array.from(new Set(out));
}

/** Values spanning at least this ratio (max / min, min > 0) get log-scale breaks instead of quantiles. */
export const H3_LOG_SPAN = 100;

/** Nearest "nice" number (1, 2 or 5 × 10^k) to v, measured in log space. */
function niceLog(v: number): number {
  const k = Math.floor(Math.log10(v));
  let best = 0;
  for (const kk of [k - 1, k, k + 1]) {
    for (const m of [1, 2, 5]) {
      const c = kk >= 0 ? m * 10 ** kk : m / 10 ** -kk;
      if (best === 0 || Math.abs(Math.log(c / v)) < Math.abs(Math.log(best / v))) best = c;
    }
  }
  return best;
}

/**
 * 166-04 (live UAT): counts are heavily skewed (most cells hold a handful of rows, a few hold
 * 100k), so quantile breaks spend every class on the low end. When values span >= H3_LOG_SPAN,
 * place breaks evenly in log space and round them to 1/2/5 × 10^k. Returns null when the span is
 * narrow or min <= 0 — the caller keeps quantile breaks then.
 */
export function logH3Breaks(min: number, max: number): number[] | null {
  if (!(min > 0) || !Number.isFinite(max) || max / min < H3_LOG_SPAN) return null;
  const raw: number[] = [];
  for (let i = 1; i < H3_MAX_CLASSES; i++) raw.push(niceLog(min * (max / min) ** (i / H3_MAX_CLASSES)));
  return normalizeH3Breaks(raw, min, max);
}

export type H3LookupArgs = { view: string; lon: number; lat: number; res: number };

export function buildH3CellLookupSql(a: H3LookupArgs): string {
  assertIdentifier(a.view, "viewName");
  assertH3Resolution(a.res);
  if (typeof a.lon !== "number" || !Number.isFinite(a.lon) || a.lon < -180 || a.lon > 180) {
    throw new H3InputError("lon must be a finite number in [-180, 180].");
  }
  if (typeof a.lat !== "number" || !Number.isFinite(a.lat) || a.lat < -90 || a.lat > 90) {
    throw new H3InputError("lat must be a finite number in [-90, 90].");
  }
  return (
    `SELECT h3_cell, h3_wkt, h3_value FROM ${a.view} ` +
    `WHERE h3_cell = H3_XYTOCELL(${String(a.lon)}, ${String(a.lat)}, ${a.res}) LIMIT 1`
  );
}

export type H3CellHit = { cell: string; wkt: string; value: number | null };

export function parseH3CellLookup(encoded: unknown): H3CellHit | null {
  const cell = firstOf(encoded, "column_1");
  const wkt = firstOf(encoded, "column_2");
  if (cell === undefined || cell === null || typeof wkt !== "string" || wkt === "") return null;
  return { cell: String(cell), wkt, value: num(firstOf(encoded, "column_3")) };
}

export type H3ViewNameArgs = {
  username: string;
  sid: string;
  tableId: number;
  /** Source ref the view reads (base `schema.table` or the caller's filter view). */
  source: string;
  /** EFFECTIVE resolution (after the cell-cap step-down). */
  res: number;
  agg: H3Agg;
  valueCol?: string;
};

/**
 * `_kbi_h3_u<user>_t<tableId>_s<sid8>_r<res>_<hash8>` — deterministic per
 * (user, session, table, source, res, agg, valueCol), so the same request rebuilds the same name.
 */
export function buildH3ViewName(a: H3ViewNameArgs): string {
  const u = sanitizeForViewName(a.username);
  const s = a.sid.slice(0, 8);
  const h = hashKey8(`${a.source}|${a.res}|${a.agg}|${a.valueCol ?? ""}`);
  return `_kbi_h3_u${u}_t${a.tableId}_s${s}_r${a.res}_${h}`;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The caller's own h3 view name → its resolution; anything else → null. */
export function parseOwnH3ViewName(name: unknown, who: { username: string; sid: string }): { res: number } | null {
  if (typeof name !== "string") return null;
  const u = escapeRe(sanitizeForViewName(who.username));
  const s = escapeRe(who.sid.slice(0, 8));
  const m = new RegExp(`^_kbi_h3_u${u}_t\\d+_s${s}_r(\\d{1,2})_[0-9a-f]{8}$`).exec(name);
  if (!m) return null;
  const res = Number(m[1]);
  return res >= H3_MIN_RES && res <= H3_MAX_RES ? { res } : null;
}

/** True only for the caller's own TABLE-path filter view (viewNaming.buildFilterViewName) for `tableId`. */
export function isOwnFilterViewForTable(
  name: unknown,
  who: { username: string; sid: string; tableId: number },
): boolean {
  if (typeof name !== "string") return false;
  const u = escapeRe(sanitizeForViewName(who.username));
  const s = escapeRe(who.sid.slice(0, 8));
  return new RegExp(`^_kbi_filt_u${u}_d\\d+_t${who.tableId}_s${s}(_c[0-9a-f]{8})?$`).test(name);
}
