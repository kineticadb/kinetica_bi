/**
 * Phase 163 (MEASURE-02..04): pure helpers for the map measure tool.
 *
 * Coordinates are the map's EPSG:3857; every length/area is geodesic via ol/sphere (never raw
 * Web Mercator metres, V15-P-04). Metric area reuses the shape pill's formatArea so a measured
 * area reads the same as a drawn filter shape's.
 */
import { getDistance, getArea } from "ol/sphere";
import { transform } from "ol/proj";
import type LineString from "ol/geom/LineString";
import type Polygon from "ol/geom/Polygon";
import { formatArea } from "./shapeDraw";

export type MeasureKind = "distance" | "area";
export type MeasureUnits = "metric" | "imperial";
export type XY = [number, number];

const M_PER_MI = 1609.344;
const FT_PER_M = 3.280839895;
const M2_PER_ACRE = 4046.8564224;
const M2_PER_MI2 = 2_589_988.110336;
const FT2_PER_M2 = FT_PER_M * FT_PER_M;

const GROUPED = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const whole = (n: number) => GROUPED.format(Math.round(n));

/** Under 1,000 of the big unit: 2 decimals; from 1,000: whole and grouped. */
function bigUnit(n: number, unit: string): string {
  const two = n.toFixed(2);
  return Number(two) < 1000 ? `${two} ${unit}` : `${whole(n)} ${unit}`;
}

/** Metric: m under 1 km, then km. Imperial: ft under 0.1 mi, then mi. */
export function formatMeasureLength(meters: number, units: MeasureUnits): string {
  if (units === "metric") {
    if (Math.round(meters) < 1000) return `${Math.round(meters)} m`;
    return bigUnit(meters / 1000, "km");
  }
  const mi = meters / M_PER_MI;
  if (mi < 0.1) return `${whole(meters * FT_PER_M)} ft`;
  return bigUnit(mi, "mi");
}

/** Under 10: 2 decimals; from 10: whole and grouped. */
const tens = (n: number, unit: string) => (n < 10 ? `${n.toFixed(2)} ${unit}` : `${whole(n)} ${unit}`);

/** Metric: the shape pill's m² / km². Imperial: ft² under 1 acre, acres under 1 mi², then mi². */
export function formatMeasureArea(sqMeters: number, units: MeasureUnits): string {
  if (units === "metric") return formatArea(sqMeters);
  const acres = sqMeters / M2_PER_ACRE;
  if (acres < 1) return `${whole(sqMeters * FT2_PER_M2)} ft²`;
  const mi2 = sqMeters / M2_PER_MI2;
  if (mi2 < 1) return tens(acres, "acres");
  return tens(mi2, "mi²");
}

const toLonLat = (c: number[]) => transform(c, "EPSG:3857", "EPSG:4326") as XY;

export type Segment = { lengthM: number; mid: XY };

/** Geodesic length and midpoint of each consecutive pair; zero-length pairs are skipped. */
export function segmentsOf(coords: number[][]): Segment[] {
  const out: Segment[] = [];
  for (let i = 1; i < coords.length; i++) {
    const a = coords[i - 1];
    const b = coords[i];
    if (a[0] === b[0] && a[1] === b[1]) continue;
    out.push({
      lengthM: getDistance(toLonLat(a), toLonLat(b)),
      mid: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2],
    });
  }
  return out;
}

export type SketchLabels = {
  /** "" while an area has fewer than 3 distinct points. */
  total: string;
  totalAt: XY;
  segments: Array<{ text: string; at: XY }>;
};

function distinctCount(coords: number[][]): number {
  return new Set(coords.map((c) => `${c[0]},${c[1]}`)).size;
}

/**
 * Labels for a measurement. While drawing the total sits at the cursor (OL keeps the cursor as
 * the last sketch point; for a polygon, the last point before the closing one). A finished area
 * puts its total inside the shape.
 */
export function measureSketch(
  kind: MeasureKind,
  geom: LineString | Polygon,
  units: MeasureUnits,
  finished: boolean,
): SketchLabels {
  if (kind === "distance") {
    const coords = (geom as LineString).getCoordinates();
    const segs = segmentsOf(coords);
    const total = segs.reduce((s, x) => s + x.lengthM, 0);
    const last = coords[coords.length - 1] ?? [0, 0];
    return {
      total: formatMeasureLength(total, units),
      totalAt: [last[0], last[1]],
      segments: segs.map((s) => ({ text: formatMeasureLength(s.lengthM, units), at: s.mid })),
    };
  }
  const poly = geom as Polygon;
  const ring = poly.getCoordinates()[0] ?? [];
  const segs = segmentsOf(ring);
  const cursor = ring.length >= 2 ? ring[ring.length - 2] : (ring[0] ?? [0, 0]);
  const enough = distinctCount(ring) >= 3;
  let totalAt: XY = [cursor[0], cursor[1]];
  if (finished && enough) {
    const p = poly.getInteriorPoint().getCoordinates();
    totalAt = [p[0], p[1]];
  }
  return {
    total: enough ? formatMeasureArea(getArea(poly, { projection: "EPSG:3857" }), units) : "",
    totalAt,
    segments: segs.map((s) => ({ text: formatMeasureLength(s.lengthM, units), at: s.mid })),
  };
}
