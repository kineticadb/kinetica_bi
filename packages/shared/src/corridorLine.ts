/**
 * Phase 171 (CORR-V26-03): corridor filter contract.
 *
 * A corridor shape is an ordinary drawn shape (id + a buffer-polygon `wkt` for the map, chips,
 * hashing and every older path) that also carries an optional `corridor`: the drawn polyline
 * ([lon, lat] EPSG:4326) and the distance on EACH side of it in metres. The server turns a valid
 * corridor into an exact `ST_DWITHIN(<pt|geom>, ST_GEOMFROMTEXT('LINESTRING(..)'), widthM, 1) = 1`
 * predicate (171-SPIKE.md); an invalid or missing corridor falls back to the polygon predicate.
 * Width limits are the radius tool's (RADIUS_MIN_M .. RADIUS_MAX_M).
 */
import { RADIUS_MAX_M, RADIUS_MIN_M } from "./radiusCircle";

export type CorridorLine = { coords: [number, number][]; widthM: number };

/** Fewest / most line vertices accepted. */
export const CORRIDOR_MIN_POINTS = 2;
export const CORRIDOR_MAX_POINTS = 200;

const isFiniteNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

function isLonLat(p: unknown): boolean {
  if (!Array.isArray(p) || p.length !== 2) return false;
  const [lon, lat] = p as unknown[];
  return isFiniteNumber(lon) && isFiniteNumber(lat) && lon >= -180 && lon <= 180 && lat >= -90 && lat <= 90;
}

/**
 * Numbers-only guard: true only for a plain object whose `coords` is an array of
 * CORRIDOR_MIN_POINTS..CORRIDOR_MAX_POINTS [lon, lat] pairs of finite numbers inside
 * lon [-180, 180] / lat [-90, 90], and whose `widthM` is a finite number inside
 * [RADIUS_MIN_M, RADIUS_MAX_M]. No coercion (a numeric string fails), so whatever passes is
 * safe to interpolate into SQL via toFixed.
 */
export function isValidCorridor(x: unknown): x is CorridorLine {
  if (typeof x !== "object" || x === null || Array.isArray(x)) return false;
  const { coords, widthM } = x as Record<string, unknown>;
  if (!isFiniteNumber(widthM) || widthM < RADIUS_MIN_M || widthM > RADIUS_MAX_M) return false;
  if (!Array.isArray(coords)) return false;
  if (coords.length < CORRIDOR_MIN_POINTS || coords.length > CORRIDOR_MAX_POINTS) return false;
  return coords.every(isLonLat);
}
