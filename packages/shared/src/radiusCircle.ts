/**
 * Phase 158: radius-from-point filter contract.
 *
 * A radius shape is an ordinary drawn shape (id + a geodesic 64-gon `wkt`, so
 * drawing, chips, hashing and every older path keep working) that also carries
 * an optional `circle`. The server turns a valid circle into an exact
 * `ST_DWITHIN(..., radiusM, 1) = 1` predicate (158-SPIKE.md); an invalid or
 * missing circle falls back to the polygon predicate. The same limits are used
 * by the web popup, the inline radius field and the server guard.
 */

export type RadiusCircle = { lon: number; lat: number; radiusM: number };

/** Smallest radius accepted, in metres. */
export const RADIUS_MIN_M = 1;
/** Largest radius accepted, in metres (1000 km). */
export const RADIUS_MAX_M = 1_000_000;

const isFiniteNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/**
 * Numbers-only guard: true only for a plain object whose lon/lat/radiusM are
 * finite numbers inside lon [-180, 180], lat [-90, 90] and
 * radiusM [RADIUS_MIN_M, RADIUS_MAX_M]. No coercion (a numeric string fails),
 * so whatever passes is safe to interpolate into SQL via toFixed.
 */
export function isValidRadiusCircle(x: unknown): x is RadiusCircle {
  if (typeof x !== "object" || x === null || Array.isArray(x)) return false;
  const { lon, lat, radiusM } = x as Record<string, unknown>;
  if (!isFiniteNumber(lon) || !isFiniteNumber(lat) || !isFiniteNumber(radiusM)) return false;
  return (
    lon >= -180 && lon <= 180 &&
    lat >= -90 && lat <= 90 &&
    radiusM >= RADIUS_MIN_M && radiusM <= RADIUS_MAX_M
  );
}
