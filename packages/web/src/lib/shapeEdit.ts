/**
 * Phase 161 (EDIT-V24-02..07): pure maths for editing drawn shapes.
 *
 * Everything here works on EPSG:3857 map coordinates (the map's projection) and needs no map,
 * so every edit rule is provable in a unit spec. The edit interaction (161-02) only hit-tests,
 * calls applyEditDrag while the pointer moves (live OL geometry only), and on pointer-up runs
 * validateEdit -> buildEditPatch -> ONE store updateShape (or reverts on refusal).
 *
 * Why not ol/interaction/Modify: it moves single vertices of a Polygon, so it would bend one
 * vertex of a 64-gon "circle" and has no rectangle constraint (our shapes are stored as
 * polygons), and mixing Translate + Modify + custom handles creates priority conflicts; one
 * custom Pointer interaction driving these functions keeps "one commit per drag end".
 *
 * Ring conventions: rings are OPEN (no repeated closing point) unless a name/doc says closed;
 * `coords` arguments are Polygon#getCoordinates() output (closed rings). A bbox ring is always
 * written BL, BR, TR, TL, BL — the createBox order computeMeasurement("bbox") reads
 * (ring[0], ring[1], ring[3]). OL's extent-to-polygon helper winds BL, TL, TR, BR and is not used here.
 *
 * Drag circles carry no centre/radius metadata: centre = mean of the 64 vertices, radius = mean
 * distance to it, rebuilt with fromCircle(…, 64) like the Draw tool. Radius circles are rebuilt
 * from {lon, lat, radiusM} with buildRadiusShape so the server keeps its exact ST_DWITHIN filter.
 *
 * Phase 171 corridors: the handles are the LINE's vertices (from shape.corridor, not the buffer
 * polygon); a vertex drag or a move edits the line in map coordinates and the buffer is rebuilt
 * from it (corridorRingXY), so the server keeps its exact ST_DWITHIN-to-LINESTRING filter.
 */
import Polygon, { circular, fromCircle } from "ol/geom/Polygon";
import Circle from "ol/geom/Circle";
import WKT from "ol/format/WKT";
import { fromLonLat, toLonLat } from "ol/proj";
import { getDistance } from "ol/sphere";
import type { Extent } from "ol/extent";
import { RADIUS_MAX_M, RADIUS_MIN_M, type CorridorLine, type RadiusCircle } from "@kinetica-bi/shared";
import { computeMeasurement, isDegenerateExtent } from "./shapeDraw";
import { buildRadiusShape, normalizeLon, RADIUS_POLYGON_SIDES, type RadiusUnit } from "./radiusShape";
import {
  buildCorridorShape,
  corridorCoordsFromXY,
  corridorLineXY,
  corridorRingXY,
  corridorUnitFromLabel,
  dedupeCoords,
} from "./corridorShape";
import type { Shape, ShapePatch } from "../store/spatialFilterStore";

export type XY = [number, number];
export type BoxSide = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";
export type EditHandle =
  | { kind: "move" } // inside any shape (circles have no centre handle since 161-06)
  | { kind: "box"; side: BoxSide } // bbox corner / edge
  | { kind: "resize" } // circle / radius ring or its edge handle
  | { kind: "vertex"; index: number } // lasso vertex (Phase 171: or a corridor line vertex)
  | { kind: "insert"; index: number }; // lasso edge midpoint between vertex index and index+1 (wrapping)
export type EditableShape = Pick<Shape, "type" | "label"> & { circle?: RadiusCircle; corridor?: CorridorLine };

/** Hit tolerance in screen pixels (multiply by the view resolution for map units). */
export const EDIT_HIT_TOLERANCE_PX = 8;

export const EDIT_MSG = {
  tooSmall: "Shape too small — try again",
  crossing: "Shape edges can't cross — try again",
  minPoints: "A lasso needs at least 3 points",
  corridorPoints: "A corridor needs at least 2 points",
} as const;

const RADIUS_TOO_SMALL = "The radius must be at least 1 m.";
const RADIUS_TOO_BIG = "The radius can be at most 1000 km.";

// ─── small geometry helpers ──────────────────────────────────────────────────

const xy = (c: number[]): XY => [c[0], c[1]];
const dist = (a: XY, b: XY): number => Math.hypot(a[0] - b[0], a[1] - b[1]);

function closeRing(ring: XY[]): XY[] {
  return [...ring.map(xy), xy(ring[0])];
}

function extentOfCoords(coords: number[][][]): Extent {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const c of coords[0]) {
    if (c[0] < minX) minX = c[0];
    if (c[1] < minY) minY = c[1];
    if (c[0] > maxX) maxX = c[0];
    if (c[1] > maxY) maxY = c[1];
  }
  return [minX, minY, maxX, maxY];
}

function distToSegment(p: XY, a: XY, b: XY): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return dist(p, a);
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2));
  return dist(p, [a[0] + t * dx, a[1] + t * dy]);
}

function distToRing(p: XY, ring: XY[]): number {
  let d = Infinity;
  for (let i = 0; i < ring.length; i++) d = Math.min(d, distToSegment(p, ring[i], ring[(i + 1) % ring.length]));
  return d;
}

function inside(coords: number[][][], p: XY): boolean {
  return new Polygon(coords).intersectsCoordinate(p);
}

function midpoints(ring: XY[]): XY[] {
  return ring.map((a, i) => {
    const b = ring[(i + 1) % ring.length];
    return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] as XY;
  });
}

// ─── rings ───────────────────────────────────────────────────────────────────

/** Outer ring without its closing point. */
export function openRing(coords: number[][][]): XY[] {
  const ring = coords[0].map(xy);
  if (ring.length > 1) {
    const f = ring[0];
    const l = ring[ring.length - 1];
    if (f[0] === l[0] && f[1] === l[1]) ring.pop();
  }
  return ring;
}

/** CLOSED rectangle ring BL, BR, TR, TL, BL (createBox order). */
export function boxRing(extent: Extent): XY[] {
  const [minX, minY, maxX, maxY] = extent;
  return [[minX, minY], [maxX, minY], [maxX, maxY], [minX, maxY], [minX, minY]];
}

/** Move the dragged side(s) to p; the opposite side stays fixed; result normalised. */
export function resizeBox(extent: Extent, side: BoxSide, p: XY): Extent {
  let [x1, y1, x2, y2] = extent;
  if (side.includes("w")) x1 = p[0];
  if (side.includes("e")) x2 = p[0];
  if (side.includes("s")) y1 = p[1];
  if (side.includes("n")) y2 = p[1];
  return [Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)];
}

/** Centre = mean of the (open) ring's vertices; radius = mean distance to it. */
export function circleFromRing(ring: XY[]): { center: XY; radius: number } {
  let sx = 0;
  let sy = 0;
  for (const [x, y] of ring) {
    sx += x;
    sy += y;
  }
  const center: XY = [sx / ring.length, sy / ring.length];
  let sr = 0;
  for (const p of ring) sr += dist(center, p);
  return { center, radius: sr / ring.length };
}

/** CLOSED regular polygon on a circle (same construction as the Draw tool's createRegularPolygon). */
export function circleRing(center: XY, radius: number, sides = 64): XY[] {
  return fromCircle(new Circle(center, radius), sides).getCoordinates()[0].map(xy);
}

export function moveVertex(ring: XY[], index: number, p: XY): XY[] {
  return ring.map((c, i) => (i === index ? xy(p) : xy(c)));
}

export function insertVertex(ring: XY[], afterIndex: number, p: XY): XY[] {
  const out = ring.map(xy);
  out.splice(afterIndex + 1, 0, xy(p));
  return out;
}

/** null when fewer than 3 points would remain. */
export function removeVertex(ring: XY[], index: number): XY[] | null {
  if (ring.length - 1 < 3) return null;
  return ring.filter((_, i) => i !== index).map(xy);
}

function orient(a: XY, b: XY, c: XY): number {
  const v = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  return v > 0 ? 1 : v < 0 ? -1 : 0;
}

function onSegment(a: XY, b: XY, p: XY): boolean {
  return (
    Math.min(a[0], b[0]) <= p[0] && p[0] <= Math.max(a[0], b[0]) &&
    Math.min(a[1], b[1]) <= p[1] && p[1] <= Math.max(a[1], b[1])
  );
}

function segmentsIntersect(a: XY, b: XY, c: XY, d: XY): boolean {
  const o1 = orient(a, b, c);
  const o2 = orient(a, b, d);
  const o3 = orient(c, d, a);
  const o4 = orient(c, d, b);
  if (o1 !== o2 && o3 !== o4) return true;
  if (o1 === 0 && onSegment(a, b, c)) return true;
  if (o2 === 0 && onSegment(a, b, d)) return true;
  if (o3 === 0 && onSegment(c, d, a)) return true;
  if (o4 === 0 && onSegment(c, d, b)) return true;
  return false;
}

/** Open ring; the closing edge is implied. Adjacent edges (sharing a vertex) never count. */
export function ringSelfIntersects(ring: XY[]): boolean {
  const n = ring.length;
  if (n < 4) return false;
  for (let i = 0; i < n; i++) {
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue; // closing edge is adjacent to edge 0
      if (segmentsIntersect(ring[i], ring[(i + 1) % n], ring[j], ring[(j + 1) % n])) return true;
    }
  }
  return false;
}

// ─── radius units ────────────────────────────────────────────────────────────

export function unitFromLabel(label: string): RadiusUnit {
  return /^Within [\d.]+ km of/.test(label) ? "km" : "m";
}

/** A drag-resize labels in km from 1000 m. */
export function dragRadiusUnit(radiusM: number): RadiusUnit {
  return radiusM >= 1000 ? "km" : "m";
}

export function radiusCenterXY(circle: RadiusCircle): XY {
  return xy(fromLonLat([circle.lon, circle.lat]));
}

function radiusRingCoords(circle: RadiusCircle): number[][][] {
  return circular([circle.lon, circle.lat], circle.radiusM, RADIUS_POLYGON_SIDES)
    .transform("EPSG:4326", "EPSG:3857")
    .getCoordinates();
}

// ─── hit testing / handles / cursors ─────────────────────────────────────────

export function hitTestEdit(a: { shape: EditableShape; coords: number[][][]; p: XY; tol: number }): EditHandle | null {
  const { shape, coords, p, tol } = a;
  if (shape.type === "bbox") {
    const [minX, minY, maxX, maxY] = extentOfCoords(coords);
    const corners: [BoxSide, XY][] = [
      ["sw", [minX, minY]],
      ["se", [maxX, minY]],
      ["ne", [maxX, maxY]],
      ["nw", [minX, maxY]],
    ];
    let best: { side: BoxSide; d: number } | null = null;
    for (const [side, c] of corners) {
      const d = dist(p, c);
      if (d <= tol && (!best || d < best.d)) best = { side, d };
    }
    if (best) return { kind: "box", side: best.side };
    const edges: [BoxSide, XY, XY][] = [
      ["s", [minX, minY], [maxX, minY]],
      ["e", [maxX, minY], [maxX, maxY]],
      ["n", [maxX, maxY], [minX, maxY]],
      ["w", [minX, maxY], [minX, minY]],
    ];
    for (const [side, s, e] of edges) {
      const d = distToSegment(p, s, e);
      if (d <= tol && (!best || d < best.d)) best = { side, d };
    }
    if (best) return { kind: "box", side: best.side };
    return inside(coords, p) ? { kind: "move" } : null;
  }
  if (shape.type === "corridor" && shape.corridor) {
    let best: { index: number; d: number } | null = null;
    corridorLineXY(shape.corridor).forEach((v, index) => {
      const d = dist(p, v);
      if (d <= tol && (!best || d < best.d)) best = { index, d };
    });
    if (best) return { kind: "vertex", index: (best as { index: number }).index };
    return inside(coords, p) ? { kind: "move" } : null;
  }
  if (shape.type === "circle" || shape.type === "radius") {
    // 161-06: no centre handle; the edge resizes, anywhere inside moves.
    if (distToRing(p, openRing(coords)) <= tol) return { kind: "resize" };
    return inside(coords, p) ? { kind: "move" } : null;
  }
  // lasso
  const ring = openRing(coords);
  let bestV: { index: number; d: number } | null = null;
  ring.forEach((v, index) => {
    const d = dist(p, v);
    if (d <= tol && (!bestV || d < bestV.d)) bestV = { index, d };
  });
  if (bestV) return { kind: "vertex", index: (bestV as { index: number }).index };
  let bestM: { index: number; d: number } | null = null;
  midpoints(ring).forEach((m, index) => {
    const d = dist(p, m);
    if (d <= tol && (!bestM || d < bestM.d)) bestM = { index, d };
  });
  if (bestM) return { kind: "insert", index: (bestM as { index: number }).index };
  return inside(coords, p) ? { kind: "move" } : null;
}

/** Handle positions: `points` are filled handles, `midpoints` are lasso "add point" handles. */
export function editHandles(a: { shape: EditableShape; coords: number[][][] }): { points: XY[]; midpoints: XY[] } {
  const { shape, coords } = a;
  if (shape.type === "bbox") {
    const [minX, minY, maxX, maxY] = extentOfCoords(coords);
    const mx = (minX + maxX) / 2;
    const my = (minY + maxY) / 2;
    return {
      points: [
        [minX, minY], [maxX, minY], [maxX, maxY], [minX, maxY],
        [mx, minY], [maxX, my], [mx, maxY], [minX, my],
      ],
      midpoints: [],
    };
  }
  if (shape.type === "corridor" && shape.corridor) {
    return { points: corridorLineXY(shape.corridor), midpoints: [] };
  }
  if (shape.type === "circle" || shape.type === "radius") {
    const ring = openRing(coords);
    let east = ring[0];
    for (const v of ring) if (v[0] > east[0]) east = v;
    return { points: [east], midpoints: [] }; // 161-06: edge handle only, no centre handle
  }
  const ring = openRing(coords);
  return { points: ring, midpoints: midpoints(ring) };
}

export function cursorForHandle(h: EditHandle | null): string {
  if (!h) return "";
  switch (h.kind) {
    case "move":
    case "vertex":
      return "move";
    case "resize":
      return "nwse-resize";
    case "insert":
      return "copy";
    case "box":
      if (h.side === "n" || h.side === "s") return "ns-resize";
      if (h.side === "e" || h.side === "w") return "ew-resize";
      if (h.side === "ne" || h.side === "sw") return "nesw-resize";
      return "nwse-resize";
  }
}

// ─── dragging ────────────────────────────────────────────────────────────────

/** New CLOSED ring(s) for the drag from `start` to `p` (inputs never mutated). */
export function applyEditDrag(a: {
  shape: EditableShape;
  startCoords: number[][][];
  handle: EditHandle;
  start: XY;
  p: XY;
}): { coords: number[][][]; circle?: RadiusCircle; corridor?: CorridorLine } {
  const { shape, startCoords, handle, start, p } = a;
  const dx = p[0] - start[0];
  const dy = p[1] - start[1];

  if (shape.type === "corridor" && shape.corridor) {
    // The grabbed vertex (or every vertex, for a move) follows the pointer delta; untouched
    // vertices keep their exact lon/lat (no projection round trip).
    const xyLine = corridorLineXY(shape.corridor);
    const coords = shape.corridor.coords.map((ll, i): [number, number] => {
      if (handle.kind !== "move" && !(handle.kind === "vertex" && handle.index === i)) return [ll[0], ll[1]];
      return corridorCoordsFromXY([[xyLine[i][0] + dx, xyLine[i][1] + dy]])[0];
    });
    const corridor: CorridorLine = { coords, widthM: shape.corridor.widthM };
    return { coords: corridorRingXY(corridor.coords, corridor.widthM), corridor };
  }

  if (shape.type === "radius" && shape.circle) {
    const c = shape.circle;
    if (handle.kind === "move") {
      const c0 = radiusCenterXY(c);
      const [lon, lat] = toLonLat([c0[0] + dx, c0[1] + dy]);
      const circle: RadiusCircle = { lon: normalizeLon(lon), lat, radiusM: c.radiusM };
      return { coords: radiusRingCoords(circle), circle };
    }
    // resize: whole metres, geodesic distance centre -> pointer
    const radiusM = Math.max(1, Math.round(getDistance([c.lon, c.lat], toLonLat(p))));
    const circle: RadiusCircle = { lon: c.lon, lat: c.lat, radiusM };
    return { coords: radiusRingCoords(circle), circle };
  }

  switch (handle.kind) {
    case "move":
      return { coords: startCoords.map((ring) => ring.map((v) => [v[0] + dx, v[1] + dy])) };
    case "box": {
      const e = extentOfCoords(startCoords);
      // The grabbed side follows the pointer delta (no jump when the press was a few px off).
      const anchor: XY = [
        handle.side.includes("w") ? e[0] : e[2],
        handle.side.includes("s") ? e[1] : e[3],
      ];
      return { coords: [boxRing(resizeBox(e, handle.side, [anchor[0] + dx, anchor[1] + dy]))] };
    }
    case "resize": {
      const { center } = circleFromRing(openRing(startCoords));
      return { coords: [circleRing(center, dist(center, p))] };
    }
    case "vertex":
      return { coords: [closeRing(moveVertex(openRing(startCoords), handle.index, p))] };
    case "insert":
      return { coords: [closeRing(insertVertex(openRing(startCoords), handle.index, p))] };
  }
}

/** Alt-click removal: refused below 3 points or when the removal introduces a crossing. */
export function removeLassoVertex(coords: number[][][], index: number): { coords: number[][][] } | { refused: string } {
  const before = openRing(coords);
  const after = removeVertex(before, index);
  if (!after) return { refused: EDIT_MSG.minPoints };
  if (ringSelfIntersects(after) && !ringSelfIntersects(before)) return { refused: EDIT_MSG.crossing };
  return { coords: [closeRing(after)] };
}

export function validateEdit(a: {
  shape: EditableShape;
  handle: EditHandle;
  before: number[][][];
  after: number[][][];
  circle?: RadiusCircle;
  corridor?: CorridorLine;
  resolution: number;
}): { ok: true } | { ok: false; message: string } {
  const { shape, handle, before, after, resolution } = a;
  if (handle.kind === "move") return { ok: true };
  if (shape.type === "corridor") {
    // The buffer is always at least 2 × width across, so only the line itself can degenerate.
    const corridor = a.corridor ?? shape.corridor;
    if (!corridor || dedupeCoords(corridor.coords).length < 2) return { ok: false, message: EDIT_MSG.corridorPoints };
    return { ok: true };
  }
  if (shape.type === "radius") {
    const circle = a.circle ?? shape.circle;
    if (circle) {
      if (circle.radiusM < RADIUS_MIN_M) return { ok: false, message: RADIUS_TOO_SMALL };
      if (circle.radiusM > RADIUS_MAX_M) return { ok: false, message: RADIUS_TOO_BIG };
    }
  }
  if (isDegenerateExtent(extentOfCoords(after), resolution)) return { ok: false, message: EDIT_MSG.tooSmall };
  if (shape.type === "lasso" && (handle.kind === "vertex" || handle.kind === "insert")) {
    if (ringSelfIntersects(openRing(after)) && !ringSelfIntersects(openRing(before))) {
      return { ok: false, message: EDIT_MSG.crossing };
    }
  }
  return { ok: true };
}

// ─── store patches ───────────────────────────────────────────────────────────

/** The updateShape patch for an edited shape (same measurement/label code as drawing). */
export function buildEditPatch(a: {
  shape: EditableShape;
  coords: number[][][];
  circle?: RadiusCircle;
  corridor?: CorridorLine;
  unit?: RadiusUnit;
}): ShapePatch {
  const { shape, coords } = a;
  if (shape.type === "corridor") {
    const corridor = a.corridor ?? shape.corridor;
    if (!corridor) throw new Error("buildEditPatch: a corridor shape needs its corridor");
    // The wkt comes from the line (not the preview polygon) so map and server always agree.
    const k = buildCorridorShape({
      coords: corridor.coords,
      widthM: corridor.widthM,
      unit: a.unit ?? corridorUnitFromLabel(shape.label),
    });
    if (!k) throw new Error("buildEditPatch: a corridor needs at least 2 distinct points");
    return { wkt: k.wkt, measurement: k.measurement, label: k.label, corridor: k.corridor };
  }
  if (shape.type === "radius") {
    const circle = a.circle ?? shape.circle;
    if (!circle) throw new Error("buildEditPatch: a radius shape needs its circle");
    // The wkt comes from the circle (not the preview polygon) so map and server always agree.
    const r = buildRadiusShape({
      lon: circle.lon,
      lat: circle.lat,
      radiusM: circle.radiusM,
      unit: a.unit ?? unitFromLabel(shape.label),
    });
    return { wkt: r.wkt, measurement: r.measurement, label: r.label, circle: r.circle };
  }
  // Phase 166: a hexagon is an H3 cell boundary, never reshaped (the edit target excludes it).
  if (shape.type === "h3") throw new Error("buildEditPatch: hexagon shapes are not editable");
  // Phase 167: a boundary pick is a polygon row of a table, never reshaped.
  if (shape.type === "boundary") throw new Error("buildEditPatch: boundary shapes are not editable");
  const poly = new Polygon(coords);
  return {
    wkt: new WKT().writeGeometry(poly, { dataProjection: "EPSG:4326", featureProjection: "EPSG:3857" }),
    measurement: computeMeasurement(shape.type, poly),
  };
}

/** Typed radius (161-04): same centre, new radius, label in the typed unit. */
export function resizeRadiusShape(
  shape: EditableShape & { circle: RadiusCircle },
  radiusM: number,
  unit: RadiusUnit,
): ShapePatch {
  return buildEditPatch({ shape, coords: [], circle: { ...shape.circle, radiusM }, unit });
}

/** Phase 171: typed width for a selected corridor — same line, new width, label in the typed unit. */
export function resizeCorridorShape(
  shape: EditableShape & { corridor: CorridorLine },
  widthM: number,
  unit: RadiusUnit,
): ShapePatch {
  return buildEditPatch({ shape, coords: [], corridor: { coords: shape.corridor.coords, widthM }, unit });
}
