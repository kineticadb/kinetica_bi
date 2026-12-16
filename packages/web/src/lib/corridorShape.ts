/**
 * Phase 171 (CORR-V26-02/03): pure helpers for the "Draw corridor" tool.
 *
 * A corridor shape is stored like any other drawn shape (a buffer POLYGON `wkt` in EPSG:4326, used
 * by the map, chips, the combination hash and every older path) plus a `corridor` — the drawn line
 * and the width on EACH side — that the server turns into an exact
 * `ST_DWITHIN(.., LINESTRING(..), widthM, 1) = 1` predicate (171-SPIKE.md).
 *
 * The buffer outline is display-only, so it is built in a local metric plane (equirectangular
 * around the line's mean latitude, metres) with round caps and round joins
 * (CORRIDOR_ARC_SEGMENTS per quarter circle) and converted back to lon/lat. On the inner side of a
 * bend the two offset edges meet where they cross. Only when a leg is too short for that (shorter
 * than the inner offset reaches) may the inner side still overlap; that only affects drawing and the
 * hash, never the filter. No OpenLayers and no new dependency: the renderer spec mocks OL widely.
 */
import { lonLatToMercator, type CorridorLine } from "@kinetica-bi/shared";
import { formatDistance } from "./shapeDraw";
import { formatRadiusValue, normalizeLon, RADIUS_DEFAULT, type RadiusUnit } from "./radiusShape";

export type LonLat = [number, number];
type XY = [number, number];

/** Width pre-fill when nothing is remembered for a map (same as the radius tool: 500 m). */
export const CORRIDOR_DEFAULT: { value: number; unit: RadiusUnit } = RADIUS_DEFAULT;

/** Arc segments per quarter circle for caps and joins. */
export const CORRIDOR_ARC_SEGMENTS = 8;

/** Feature property holding a corridor's live line during an edit drag (ShapeEditInteraction sets
 *  it; the renderer's style reads it for the centre line and vertex handles). */
export const LIVE_CORRIDOR_PROP = "corridor";

/** Mean Earth radius (m), the one ol/sphere getDistance uses. */
const EARTH_R = 6371008.8;
/** EPSG:3857 sphere radius (m). */
const MERC_R = 6378137;
const D2R = Math.PI / 180;
const SAME_EPS = 1e-12;

// ─── projections ─────────────────────────────────────────────────────────────

function mercatorToLonLat([x, y]: number[]): LonLat {
  return [(x / MERC_R) / D2R, (2 * Math.atan(Math.exp(y / MERC_R)) - Math.PI / 2) / D2R];
}

/** Line vertices in map coordinates (EPSG:3857). */
export function corridorLineXY(c: Pick<CorridorLine, "coords">): XY[] {
  return c.coords.map(([lon, lat]) => lonLatToMercator(lon, lat));
}

/** Map coordinates (EPSG:3857) -> lon/lat, longitude wrapped into [-180, 180]. */
export function corridorCoordsFromXY(points: number[][]): LonLat[] {
  return points.map((p) => {
    const [lon, lat] = mercatorToLonLat(p);
    return [normalizeLon(lon), Math.max(-90, Math.min(90, lat))];
  });
}

// ─── geometry ────────────────────────────────────────────────────────────────

/** Consecutive repeated points dropped. */
export function dedupeCoords(coords: LonLat[]): LonLat[] {
  const out: LonLat[] = [];
  for (const p of coords) {
    const last = out[out.length - 1];
    if (last && Math.abs(last[0] - p[0]) < SAME_EPS && Math.abs(last[1] - p[1]) < SAME_EPS) continue;
    out.push([p[0], p[1]]);
  }
  return out;
}

function haversine(a: LonLat, b: LonLat): number {
  const dLat = (b[1] - a[1]) * D2R;
  const dLon = (b[0] - a[0]) * D2R;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * D2R) * Math.cos(b[1] * D2R) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Great-circle length of the line in metres. */
export function corridorLengthM(coords: LonLat[]): number {
  let m = 0;
  for (let i = 1; i < coords.length; i++) m += haversine(coords[i - 1], coords[i]);
  return m;
}

/** Points on an arc of radius w around c from angle a0 sweeping by `sweep` (both ends included). */
function arc(c: XY, w: number, a0: number, sweep: number): XY[] {
  const n = Math.max(1, Math.ceil((Math.abs(sweep) / (Math.PI / 2)) * CORRIDOR_ARC_SEGMENTS));
  const out: XY[] = [];
  for (let i = 0; i <= n; i++) {
    const a = a0 + (sweep * i) / n;
    out.push([c[0] + w * Math.cos(a), c[1] + w * Math.sin(a)]);
  }
  return out;
}

/** Where segment a1→a2 meets segment b1→b2 (both inclusive); null when parallel or they don't meet. */
function innerMeet(a1: XY, a2: XY, b1: XY, b2: XY): XY | null {
  const rx = a2[0] - a1[0], ry = a2[1] - a1[1];
  const sx = b2[0] - b1[0], sy = b2[1] - b1[1];
  const den = rx * sy - ry * sx;
  if (Math.abs(den) < SAME_EPS) return null;
  const qx = b1[0] - a1[0], qy = b1[1] - a1[1];
  const t = (qx * sy - qy * sx) / den;
  const u = (qx * ry - qy * rx) / den;
  if (t < 0 || t > 1 || u < 0 || u > 1) return null;
  return [a1[0] + t * rx, a1[1] + t * ry];
}

/** Left-side offset of an open polyline with round joins on the outer side. */
function leftSide(pts: XY[], w: number): XY[] {
  const n = pts.length;
  const dirs: number[] = [];
  for (let i = 0; i < n - 1; i++) dirs.push(Math.atan2(pts[i + 1][1] - pts[i][1], pts[i + 1][0] - pts[i][0]));
  const normal = (k: number) => dirs[k] + Math.PI / 2;
  const at = (p: XY, a: number): XY => [p[0] + w * Math.cos(a), p[1] + w * Math.sin(a)];
  const out: XY[] = [at(pts[0], normal(0))];
  for (let k = 1; k < n - 1; k++) {
    let turn = dirs[k] - dirs[k - 1];
    while (turn > Math.PI) turn -= 2 * Math.PI;
    while (turn < -Math.PI) turn += 2 * Math.PI;
    if (turn < 0) {
      // Right turn: the left side is the outer side -> round join around the vertex.
      out.push(...arc(pts[k], w, normal(k - 1), turn));
    } else if (turn > 0) {
      // Left turn: inner side. The two offset edges meet where they cross (live UAT: joining them straight
      // across drew a reversed triangle). If they don't cross within both segments (a leg shorter than the
      // inner offset reaches), fall back to the straight join — display only, the filter uses the line.
      const meet = innerMeet(at(pts[k - 1], normal(k - 1)), at(pts[k], normal(k - 1)), at(pts[k], normal(k)), at(pts[k + 1], normal(k)));
      if (meet) out.push(meet);
      else out.push(at(pts[k], normal(k - 1)), at(pts[k], normal(k)));
    } else {
      out.push(at(pts[k], normal(k)));
    }
  }
  out.push(at(pts[n - 1], normal(n - 2)));
  return out;
}

/** Semicircular cap at the end of `pts`, from the left offset round to the right one (ends excluded). */
function endCap(pts: XY[], w: number): XY[] {
  const n = pts.length;
  const dir = Math.atan2(pts[n - 1][1] - pts[n - 2][1], pts[n - 1][0] - pts[n - 2][0]);
  return arc(pts[n - 1], w, dir + Math.PI / 2, -Math.PI).slice(1, -1);
}

/**
 * The CLOSED buffer outline (lon/lat) of a line at `widthM` on each side: round caps, round joins.
 * Fewer than 2 distinct points -> [] (no corridor).
 */
export function corridorBufferRing(coords: LonLat[], widthM: number): LonLat[] {
  const line = dedupeCoords(coords);
  if (line.length < 2) return [];
  const lat0 = line.reduce((s, p) => s + p[1], 0) / line.length;
  const lon0 = line[0][0];
  const kx = EARTH_R * D2R * Math.cos(lat0 * D2R);
  const ky = EARTH_R * D2R;
  const fwd: XY[] = line.map(([lon, lat]) => [(lon - lon0) * kx, (lat - lat0) * ky]);
  const back = [...fwd].reverse();
  const ring: XY[] = [
    ...leftSide(fwd, widthM),
    ...endCap(fwd, widthM),
    ...leftSide(back, widthM),
    ...endCap(back, widthM),
  ];
  const out: LonLat[] = ring.map(([x, y]) => [lon0 + x / kx, lat0 + y / ky]);
  out.push([out[0][0], out[0][1]]);
  return out;
}

/** The buffer outline in map coordinates (EPSG:3857), as Polygon coordinates. */
export function corridorRingXY(coords: LonLat[], widthM: number): number[][][] {
  return [corridorBufferRing(coords, widthM).map(([lon, lat]) => lonLatToMercator(lon, lat))];
}

function wktOf(ring: LonLat[]): string {
  return `POLYGON((${ring.map(([x, y]) => `${x} ${y}`).join(",")}))`;
}

// ─── labels / shape ──────────────────────────────────────────────────────────

/** Chip / shape label: "Corridor 500 m", "Corridor 2.5 km" (radius value formatting). */
export function formatCorridorLabel(widthM: number, unit: RadiusUnit): string {
  return `Corridor ${formatRadiusValue(widthM, unit)}`;
}

/** The unit a corridor's label was written in (edit field pre-fill, edit re-labels). */
export function corridorUnitFromLabel(label: string): RadiusUnit {
  return /^Corridor [\d.]+ km/.test(label) ? "km" : "m";
}

/** The width shown in the edit field, in the label's unit (same rounding as formatRadiusValue). */
export function corridorWidthValue(widthM: number, unit: RadiusUnit): number {
  return unit === "km" ? Number((widthM / 1000).toFixed(3)) : Number(widthM.toFixed(1));
}

/** Build the addShape payload for a corridor; null when the line has fewer than 2 distinct points. */
export function buildCorridorShape(args: { coords: LonLat[]; widthM: number; unit: RadiusUnit }): {
  type: "corridor";
  wkt: string;
  measurement: string;
  label: string;
  corridor: CorridorLine;
} | null {
  const coords = dedupeCoords(args.coords.map(([lon, lat]) => [normalizeLon(lon), lat] as LonLat));
  if (coords.length < 2) return null;
  const corridor: CorridorLine = { coords, widthM: args.widthM };
  return {
    type: "corridor" as const,
    wkt: wktOf(corridorBufferRing(coords, args.widthM)),
    measurement: formatDistance(corridorLengthM(coords)),
    label: formatCorridorLabel(args.widthM, args.unit),
    corridor,
  };
}
