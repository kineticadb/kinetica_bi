// Phase 160 (ZOOM-V24-02/03): the EXACT extent of one map layer's current data, for "Zoom to layer".
// Method per .planning 160-SPIKE.md: lat/lon = MIN/MAX of the lon/lat columns; WKT/geometry = MIN(ST_XMIN)/
// MAX(ST_XMAX)/MIN(ST_YMIN)/MAX(ST_YMAX). Invalid coordinates (null, out of range, exactly 0,0) are excluded in SQL
// and the result is clamped to valid lon/lat. Runs AS THE USER, tagged and cancellable, with a timeout.
// Identifiers must already be vetted by the caller (registry or assertIdentifier). The values are never logged
// (kineticaSql's audit line carries no SQL or values).
import type { LonLatBounds } from "@kinetica-bi/shared";
import type { KineticaPrincipal } from "../kinetica";
import { kineticaSql } from "../kinetica";
import { cancelKineticaJobsByTag } from "./kineticaJobs";

export const LAYER_EXTENT_TIMEOUT_MS = 10_000;

let timeoutMs = LAYER_EXTENT_TIMEOUT_MS;
export function layerExtentTimeoutMs(): number {
  return timeoutMs;
}
/** Test seam: shorten the route's timeout; null restores the default. */
export function setLayerExtentTimeoutForTests(ms: number | null): void {
  timeoutMs = ms ?? LAYER_EXTENT_TIMEOUT_MS;
}

export type LayerExtentTarget =
  | { from: string; mode: "latlon"; lon: string; lat: string }
  | { from: string; mode: "geom"; geom: string };

export function buildLayerExtentSql(t: LayerExtentTarget): string {
  if (t.mode === "latlon") {
    const x = `"${t.lon}"`;
    const y = `"${t.lat}"`;
    return (
      `SELECT MIN(${x}), MAX(${x}), MIN(${y}), MAX(${y}), COUNT(*) FROM ${t.from} ` +
      `WHERE ${x} BETWEEN -180 AND 180 AND ${y} BETWEEN -90 AND 90 AND NOT (${x} = 0 AND ${y} = 0)`
    );
  }
  const g = `"${t.geom}"`;
  const xmin = `ST_XMIN(${g})`;
  const xmax = `ST_XMAX(${g})`;
  const ymin = `ST_YMIN(${g})`;
  const ymax = `ST_YMAX(${g})`;
  return (
    `SELECT MIN(${xmin}), MAX(${xmax}), MIN(${ymin}), MAX(${ymax}), COUNT(*) FROM ${t.from} ` +
    `WHERE ${g} IS NOT NULL AND ${xmin} >= -180 AND ${xmax} <= 180 AND ${ymin} >= -90 AND ${ymax} <= 90 ` +
    `AND NOT (${xmin} = 0 AND ${xmax} = 0 AND ${ymin} = 0 AND ${ymax} = 0)`
  );
}

export type LayerExtent = { bounds: LonLatBounds | null; count: number };

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

export function parseLayerExtent(enc: unknown): LayerExtent {
  const o = (enc && typeof enc === "object" ? enc : {}) as Record<string, unknown>;
  const v = [1, 2, 3, 4, 5].map((i) => {
    const c = o[`column_${i}`];
    const x = Array.isArray(c) ? c[0] : undefined;
    return typeof x === "number" && Number.isFinite(x) ? x : null;
  });
  const rawCount = v[4];
  const count = rawCount !== null && rawCount >= 0 && Number.isInteger(rawCount) ? rawCount : 0;
  if (count === 0 || v.slice(0, 4).some((x) => x === null)) return { bounds: null, count };
  const [a, b, c, d] = v as number[];
  const minLon = clamp(a, -180, 180);
  const maxLon = clamp(b, -180, 180);
  const minLat = clamp(c, -90, 90);
  const maxLat = clamp(d, -90, 90);
  if (minLon > maxLon || minLat > maxLat) return { bounds: null, count };
  return { bounds: { minLon, maxLon, minLat, maxLat }, count };
}

export type LayerExtentResult = ({ kind: "ok" } & LayerExtent) | { kind: "timeout" } | { kind: "aborted" };

export async function runLayerExtent(
  principal: KineticaPrincipal,
  stmt: string,
  o: {
    signal: AbortSignal;
    tag: string;
    timeoutMs?: number;
    sql?: typeof kineticaSql;
    cancel?: typeof cancelKineticaJobsByTag;
  },
): Promise<LayerExtentResult> {
  const sqlFn = o.sql ?? kineticaSql;
  const cancelFn = o.cancel ?? cancelKineticaJobsByTag;
  const timeout = new AbortController();
  const t = setTimeout(() => timeout.abort(), o.timeoutMs ?? LAYER_EXTENT_TIMEOUT_MS);
  t.unref?.();
  const combined = AbortSignal.any([o.signal, timeout.signal]);
  try {
    const enc = await sqlFn(principal, stmt, {
      route: "POST /api/map/layer-extent",
      op: "SQL",
      signal: combined,
      tag: o.tag,
      extra: { limit: 1 },
    });
    return { kind: "ok", ...parseLayerExtent(enc) };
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
