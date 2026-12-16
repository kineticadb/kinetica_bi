/**
 * Phase 29 (DRAW-V15-02..06): Pure helpers + types for the draw-and-shape phase.
 *
 * Why this module exists:
 *   - DrawMode is consumed by MapDrawToolbar (Plan 02), MapChartRenderer state machinery
 *     (Plan 01-05), and pure helper functions. Putting it in lib/shapeDraw.ts (not
 *     MapChartRenderer.tsx) keeps the toolbar component free of a circular import.
 *   - formatDistance / formatArea encode the km / m switchover locked by Phase 29 UI spec:
 *     <1 km: meters with 0 decimals; ≥1 km: kilometers with 1 decimal. Area: see formatArea (161-06).
 *   - Pure helpers (no OL imports) so they are unit-testable without mocking the OL Map.
 *     Effect 8's drawend pipeline (Plan 04) imports formatDistance/formatArea to build the
 *     measurement string passed to addShape.
 */

/** Locked tuple ordering — matches MapDrawToolbar render order (Pan / Info / Bbox / Lasso / Circle / Radius / Corridor / Edit).
 *  Phase 158: "radius" = click-to-place circle of a typed radius; it has no OL Draw interaction.
 *  Phase 171: "corridor" = a LineString sketch (buildCorridorDraw) then a typed width; the renderer
 *  owns its own effect, so buildDrawInteraction returns null for it.
 *  Phase 161: edit = select + reshape existing shapes; no Draw interaction.
 *  Phase 163: measure = distance/area measuring (MeasureController); never a filter Draw.
 *  Phase 172: nearest = a click picks a point and the Nearest column lists the closest records (no Draw). */
export const DRAW_MODES = ["pan", "info", "bbox", "lasso", "circle", "radius", "corridor", "edit", "measure", "nearest"] as const;

/** Union of all seven interaction modes for a map widget. Shape["type"] is the bbox/lasso/circle/radius subset. */
export type DrawMode = (typeof DRAW_MODES)[number];

/**
 * Format a ground distance in meters per Phase 29 UI spec:
 *   - <1000 m → "{N} m" (0 decimals, Math.round)
 *   - ≥1000 m → "{N.N} km" (1 decimal via toFixed(1))
 * No thousand separator (SI typography lock).
 */
export function formatDistance(meters: number): string {
  if (meters < 1000) return `${Math.round(meters)} m`;
  return `${(meters / 1000).toFixed(1)} km`;
}

/**
 * Format an area in square meters (161-06 operator review: readable, like the bbox label):
 *   - < 100,000 m²            → whole m² with a thousands separator ("8,450 m²")
 *   - 0.1 km² up to < 10 km²  → km² with 2 significant digits ("0.34 km²", "1.2 km²")
 *   - ≥ 10 km²                → whole km² with a thousands separator ("15 km²", "1,235 km²")
 * A value that rounds onto a boundary takes the bigger unit (99,999.6 m² → "0.10 km²").
 * Uses U+00B2 (²) literal; en-US separators to match the "." decimals elsewhere.
 */
const GROUPED = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
export function formatArea(sqMeters: number): string {
  if (Math.round(sqMeters) < 100_000) return `${GROUPED.format(Math.round(sqMeters))} m²`;
  const km2 = sqMeters / 1_000_000;
  const twoSig = Number(km2.toPrecision(2));
  if (twoSig < 10) return `${km2.toPrecision(2)} km²`;
  return `${GROUPED.format(Math.round(km2))} km²`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Phase 29 (DRAW-V15-04..06): OL Draw interaction helpers
// These import OL modules — kept below the pure formatDistance/formatArea helpers
// so the top of the file remains unit-testable without heavy OL mocking.
// ─────────────────────────────────────────────────────────────────────────────

import Draw, { createBox, createRegularPolygon } from "ol/interaction/Draw";
import type VectorSource from "ol/source/Vector";
import type Polygon from "ol/geom/Polygon";
import type { Extent } from "ol/extent";
import { getDistance, getArea } from "ol/sphere";
import { transform } from "ol/proj";

/**
 * Phase 29 (DRAW-V15-04): OL Draw interaction factory.
 *   - bbox   → type:'Circle' + geometryFunction:createBox()              → Polygon at drawend
 *   - lasso  → type:'Polygon' + freehand:true                            → Polygon at drawend
 *   - circle → type:'Circle' + geometryFunction:createRegularPolygon(64) → Polygon at drawend
 *   - pan/info → null (no Draw interaction; caller must handle)
 *   - radius   → null (Phase 158: click-to-place, handled by the map's singleclick listener)
 *   - edit     → null (Phase 161: ShapeEditInteraction, mounted by the renderer)
 *
 * Note: stopClick is intentionally NOT set — unreliable across OL versions (V15-P-01 PITFALLS).
 * Mode-guard in Effect 6 (Plan 01) is the correct singleclick mitigation.
 */
export function buildDrawInteraction(mode: DrawMode, source: VectorSource): Draw | null {
  switch (mode) {
    case "bbox":
      return new Draw({ source, type: "Circle", geometryFunction: createBox() });
    case "lasso":
      return new Draw({ source, type: "Polygon", freehand: true });
    case "circle":
      return new Draw({ source, type: "Circle", geometryFunction: createRegularPolygon(64) });
    case "radius":
      // Phase 158: radius circles are placed by a singleclick listener (158-04), not an OL Draw.
      return null;
    case "corridor":
      // Phase 171: the renderer's corridor effect mounts buildCorridorDraw() (line, then width).
      return null;
    case "edit":
      // Phase 161: the renderer mounts ShapeEditInteraction for edit mode (161-03), not a Draw.
      return null;
    case "measure":
      // Phase 163: MeasureController owns its own Draw + layer; nothing reaches the filter store.
      return null;
    case "pan":
    case "info":
    case "nearest":
      // Phase 172: a click only picks a point (the renderer's own singleclick listener).
      return null;
  }
}

/**
 * Phase 171 (CORR-V26-01): the corridor line sketch. Click adds a point; clicking the last point
 * again (double-click) finishes; the renderer maps Enter -> finishDrawing, Backspace ->
 * removeLastPoint and Esc -> abortDrawing. No source: the finished line is never added as a
 * feature (the renderer keeps it as the pending corridor and previews its buffer on its own layer).
 */
export function buildCorridorDraw(): Draw {
  return new Draw({ type: "LineString", minPoints: 2 });
}

/**
 * Phase 29 (DRAW-V15-06): degenerate-shape rejection guard.
 *   Returns true when EITHER extent dimension is less than 10 × map resolution. This
 *   is the locked interpretation from Phase 29 research Open Question 2 (recommendation b:
 *   width-OR-height threshold — most user-friendly; avoids accepting thin-sliver shapes).
 *
 * @param extent OL extent in map projection (EPSG:3857 meters at the current zoom)
 * @param resolution view.getResolution() — meters per pixel at the current zoom level
 */
export function isDegenerateExtent(extent: Extent, resolution: number): boolean {
  const [minX, minY, maxX, maxY] = extent;
  const width = maxX - minX;
  const height = maxY - minY;
  const threshold = 10 * resolution;
  return width < threshold || height < threshold;
}

/**
 * Phase 29 (DRAW-V15-05): compute the user-facing measurement string for a committed shape.
 *
 * Strict invariant (V15-P-04 lock): NEVER raw EPSG:3857 distances. Always use ol/sphere
 * with explicit projection options OR pre-transform to WGS84.
 *
 *   - bbox:   width = getDistance(BL, BR) WGS84, height = getDistance(BL, TL) WGS84
 *             returns "{W} × {H}" via formatDistance.
 *   - circle: radius = getDistance(centerCoord, firstVertex) WGS84 — yields ~5% precision
 *             due to 64-gon approximation (locked tradeoff per Phase 29 context).
 *   - lasso:  area = getArea(polygon, { projection: 'EPSG:3857' }) — ol/sphere does the
 *             ellipsoidal correction internally; returns "{A} km²" / "{A} m²" via formatArea.
 *
 * The polygon argument MUST be in EPSG:3857 (the OL Map's projection lock — PITFALL M-03).
 * For bbox/circle, we transform corners/center to WGS84 for getDistance; for lasso we pass
 * the polygon directly to getArea with the projection option.
 *
 * Note on bbox corner winding: createBox()'s output ring is BL → BR → TR → TL → BL
 * (verified in Phase 29 research Pattern 10). If the winding differs, swap the index pairs.
 */
export function computeMeasurement(
  type: "bbox" | "lasso" | "circle",
  geom: Polygon,
): string {
  if (type === "bbox") {
    const ring = geom.getCoordinates()[0]; // outer ring [BL, BR, TR, TL, BL]
    const blMerc = ring[0] as [number, number];
    const brMerc = ring[1] as [number, number];
    const tlMerc = ring[3] as [number, number];
    const bl = transform(blMerc, "EPSG:3857", "EPSG:4326") as [number, number];
    const br = transform(brMerc, "EPSG:3857", "EPSG:4326") as [number, number];
    const tl = transform(tlMerc, "EPSG:3857", "EPSG:4326") as [number, number];
    const widthMeters = getDistance(bl, br);
    const heightMeters = getDistance(bl, tl);
    return `${formatDistance(widthMeters)} × ${formatDistance(heightMeters)}`;
  }
  if (type === "circle") {
    const centerXY = geom.getInteriorPoint().getCoordinates();
    const centerMerc: [number, number] = [centerXY[0], centerXY[1]];
    const vertexMerc = geom.getCoordinates()[0][0] as [number, number];
    const center = transform(centerMerc, "EPSG:3857", "EPSG:4326") as [number, number];
    const vertex = transform(vertexMerc, "EPSG:3857", "EPSG:4326") as [number, number];
    const radiusMeters = getDistance(center, vertex);
    return formatDistance(radiusMeters);
  }
  // lasso → area
  const areaSqMeters = getArea(geom, { projection: "EPSG:3857" });
  return formatArea(areaSqMeters);
}
