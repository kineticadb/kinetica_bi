// Phase 172 (NEAR-V26-02): the N records of one map layer nearest to a point, for the Nearest tool.
// Method per .planning 171-SPIKE.md "Nearest N": ST_DISTANCE(..., 1) = metres on the sphere (to the
// geometry for WKT), closest first, LIMIT n; WKT rows also return ST_CLOSESTPOINT as the ring / zoom
// target. Runs AS THE USER, tagged and cancellable, with a timeout (same shape as layerExtent.ts).
// Identifiers are vetted by the caller (registry or assertIdentifier) AND re-checked here; numbers are
// written with toFixed only, never as the client sent them.
import type { KineticaPrincipal } from "../kinetica";
import { kineticaSql } from "../kinetica";
import { cancelKineticaJobsByTag } from "./kineticaJobs";
import { SQL_IDENT_RE } from "./columnGuard";

export const NEAREST_TIMEOUT_MS = 10_000;
export const NEAREST_MAX_LIMIT = 100;

let timeoutMs = NEAREST_TIMEOUT_MS;
export function nearestTimeoutMs(): number {
  return timeoutMs;
}
/** Test seam: shorten the route's timeout; null restores the default. */
export function setNearestTimeoutForTests(ms: number | null): void {
  timeoutMs = ms ?? NEAREST_TIMEOUT_MS;
}

/** Reserved output aliases (never shown as record fields). */
export const NEAREST_ALIASES = {
  dist: "kbi_nn_dist",
  x: "kbi_nn_x",
  y: "kbi_nn_y",
  pt: "kbi_nn_pt",
} as const;
const ALIAS_SET = new Set<string>(Object.values(NEAREST_ALIASES));

export type NearestTarget =
  | { from: string; mode: "latlon"; lon: string; lat: string }
  | { from: string; mode: "geom"; geom: string };

export type NearestPoint = { lon: number; lat: number; limit: number };

export class NearestInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NearestInputError";
  }
}

/** An integer 1..100 (the UI offers 5 / 10 / 25 / 50 / 100). */
export function isValidNearestLimit(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= NEAREST_MAX_LIMIT;
}

const FROM_RE = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/;

const coord = (v: unknown, lo: number, hi: number, name: string): string => {
  if (typeof v !== "number" || !Number.isFinite(v) || v < lo || v > hi) {
    throw new NearestInputError(`${name} must be a number from ${lo} to ${hi}.`);
  }
  return v.toFixed(7);
};

const ident = (v: string): string => {
  if (typeof v !== "string" || !SQL_IDENT_RE.test(v)) throw new NearestInputError("Invalid column name.");
  return `"${v}"`;
};

export function buildNearestSql(t: NearestTarget, p: NearestPoint): string {
  if (typeof t.from !== "string" || !FROM_RE.test(t.from)) throw new NearestInputError("Invalid source name.");
  if (!isValidNearestLimit(p.limit)) throw new NearestInputError("limit must be an integer from 1 to 100.");
  const x = coord(p.lon, -180, 180, "lon");
  const y = coord(p.lat, -90, 90, "lat");
  const pt = `ST_MAKEPOINT(${x}, ${y})`;
  const { dist } = NEAREST_ALIASES;
  if (t.mode === "latlon") {
    const lon = ident(t.lon);
    const lat = ident(t.lat);
    return (
      `SELECT *, ST_DISTANCE(ST_MAKEPOINT(${lon}, ${lat}), ${pt}, 1) AS ${dist}, ` +
      `${lon} AS ${NEAREST_ALIASES.x}, ${lat} AS ${NEAREST_ALIASES.y} FROM ${t.from} ` +
      `WHERE ${lon} IS NOT NULL AND ${lat} IS NOT NULL ORDER BY ${dist} ASC LIMIT ${p.limit}`
    );
  }
  const g = ident(t.geom);
  return (
    `SELECT *, ST_DISTANCE(${g}, ${pt}, 1) AS ${dist}, ` +
    `ST_ASTEXT(ST_CLOSESTPOINT(${g}, ${pt})) AS ${NEAREST_ALIASES.pt} FROM ${t.from} ` +
    `WHERE ${g} IS NOT NULL ORDER BY ${dist} ASC LIMIT ${p.limit}`
  );
}

export type NearestRow = {
  distanceM: number;
  lon: number | null;
  lat: number | null;
  fields: Record<string, unknown>;
};
export type NearestResult = { rows: NearestRow[]; columns: string[] };

const POINT_RE = /^\s*POINT\s*\(\s*(\S+)\s+(\S+)\s*\)\s*$/i;
const finite = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

function parsePoint(wkt: unknown): [number, number] | null {
  if (typeof wkt !== "string") return null;
  const m = POINT_RE.exec(wkt);
  if (!m) return null;
  const x = Number(m[1]);
  const y = Number(m[2]);
  return Number.isFinite(x) && Number.isFinite(y) ? [x, y] : null;
}

/** Kinetica's column-major answer -> rows closest first, the internal aliases split out of the fields. */
export function parseNearestResult(enc: unknown): NearestResult {
  const o = (enc && typeof enc === "object" ? enc : {}) as Record<string, unknown>;
  const headers = Array.isArray(o.column_headers) ? (o.column_headers as unknown[]).map(String) : [];
  if (headers.length === 0) return { rows: [], columns: [] };
  const col = (i: number): unknown[] => {
    const c = o[`column_${i + 1}`];
    return Array.isArray(c) ? c : [];
  };
  const idx = (alias: string) => headers.findIndex((h) => h.toLowerCase() === alias);
  const iDist = idx(NEAREST_ALIASES.dist);
  const iX = idx(NEAREST_ALIASES.x);
  const iY = idx(NEAREST_ALIASES.y);
  const iPt = idx(NEAREST_ALIASES.pt);
  const fieldIdx = headers.map((h, i) => (ALIAS_SET.has(h.toLowerCase()) ? -1 : i)).filter((i) => i >= 0);
  const columns = fieldIdx.map((i) => headers[i]);
  if (iDist < 0) return { rows: [], columns };
  const n = col(iDist).length;
  const rows: NearestRow[] = [];
  for (let r = 0; r < n; r++) {
    const distanceM = finite(col(iDist)[r]);
    if (distanceM === null) continue;
    let lon: number | null = null;
    let lat: number | null = null;
    if (iX >= 0 && iY >= 0) {
      lon = finite(col(iX)[r]);
      lat = finite(col(iY)[r]);
      if (lon === null || lat === null) lon = lat = null;
    } else if (iPt >= 0) {
      const p = parsePoint(col(iPt)[r]);
      if (p) [lon, lat] = p;
    }
    const fields: Record<string, unknown> = {};
    for (const i of fieldIdx) fields[headers[i]] = col(i)[r] ?? null;
    rows.push({ distanceM, lon, lat, fields });
  }
  return { rows, columns };
}

export type NearestRunResult = ({ kind: "ok" } & NearestResult) | { kind: "timeout" } | { kind: "aborted" };

export async function runNearest(
  principal: KineticaPrincipal,
  stmt: string,
  o: {
    signal: AbortSignal;
    tag: string;
    limit: number;
    timeoutMs?: number;
    sql?: typeof kineticaSql;
    cancel?: typeof cancelKineticaJobsByTag;
  },
): Promise<NearestRunResult> {
  const sqlFn = o.sql ?? kineticaSql;
  const cancelFn = o.cancel ?? cancelKineticaJobsByTag;
  const timeout = new AbortController();
  const t = setTimeout(() => timeout.abort(), o.timeoutMs ?? NEAREST_TIMEOUT_MS);
  t.unref?.();
  const combined = AbortSignal.any([o.signal, timeout.signal]);
  try {
    const enc = await sqlFn(principal, stmt, {
      route: "POST /api/map/nearest",
      op: "SQL",
      signal: combined,
      tag: o.tag,
      extra: { limit: o.limit },
    });
    return { kind: "ok", ...parseNearestResult(enc) };
  } catch (err) {
    if (combined.aborted) {
      try {
        await cancelFn(principal, o.tag);
      } catch {
        /* best effort */
      }
      return { kind: o.signal.aborted ? "aborted" : "timeout" };
    }
    throw err;
  } finally {
    clearTimeout(t);
  }
}
