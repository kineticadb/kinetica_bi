// Phase 161 (EDIT-V24-02..07): pure shape-edit maths. Real OpenLayers geometry, no mocks.
import { describe, it, expect } from "vitest";
import Polygon, { fromCircle } from "ol/geom/Polygon";
import Circle from "ol/geom/Circle";
import WKT from "ol/format/WKT";
import { fromLonLat, toLonLat, transform } from "ol/proj";
import { getDistance } from "ol/sphere";
import type { Extent } from "ol/extent";
import { computeMeasurement, formatDistance } from "./shapeDraw";
import { buildRadiusShape } from "./radiusShape";
import {
  type XY,
  EDIT_MSG,
  openRing,
  boxRing,
  resizeBox,
  circleFromRing,
  circleRing,
  moveVertex,
  insertVertex,
  removeVertex,
  ringSelfIntersects,
  unitFromLabel,
  dragRadiusUnit,
  radiusCenterXY,
  hitTestEdit,
  editHandles,
  cursorForHandle,
  applyEditDrag,
  removeLassoVertex,
  validateEdit,
  buildEditPatch,
  resizeRadiusShape,
} from "./shapeEdit";

const BBOX = { type: "bbox" as const, label: "Bbox 1" };
const LASSO = { type: "lasso" as const, label: "Lasso 1" };
const CIRC = { type: "circle" as const, label: "Circle 1" };
const RC = { lon: -73.9855, lat: 40.758, radiusM: 500 };
const RADIUS = { type: "radius" as const, label: "Within 500 m of 40.7580, -73.9855", circle: RC };

const S: XY[] = [[0, 0], [10, 0], [10, 10], [0, 10]];
const close = (r: XY[]): number[][][] => [[...r, r[0]]];
const dist = (a: number[], b: number[]) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const extentOf = (coords: number[][][]): Extent => {
  const xs = coords[0].map((c) => c[0]);
  const ys = coords[0].map((c) => c[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
};
function radiusCoords(c = RC): number[][][] {
  const wkt = buildRadiusShape({ ...c, unit: "m" }).wkt;
  const g = new WKT().readGeometry(wkt, { dataProjection: "EPSG:4326", featureProjection: "EPSG:3857" }) as Polygon;
  return g.getCoordinates();
}

describe("shapeEdit — Phase 161", () => {
  it("EDIT-MATH-1: boxRing writes BL, BR, TR, TL, BL (createBox order, measured width = x span)", () => {
    expect(boxRing([0, 0, 100, 50])).toEqual([[0, 0], [100, 0], [100, 50], [0, 50], [0, 0]]);
    const bl = fromLonLat([-74, 40.7]);
    const tr = fromLonLat([-73.9, 40.75]);
    const e: Extent = [bl[0], bl[1], tr[0], tr[1]];
    const m = computeMeasurement("bbox", new Polygon([boxRing(e)]));
    const w = getDistance([-74, 40.7], [-73.9, 40.7]);
    const h = getDistance([-74, 40.7], [-74, 40.75]);
    expect(formatDistance(w)).not.toBe(formatDistance(h));
    expect(m).toBe(`${formatDistance(w)} × ${formatDistance(h)}`);
  });

  it("EDIT-MATH-2: resizeBox keeps the opposite side fixed and normalises a flip", () => {
    const e: Extent = [0, 0, 100, 50];
    expect(resizeBox(e, "ne", [120, 80])).toEqual([0, 0, 120, 80]);
    expect(resizeBox(e, "sw", [150, 60])).toEqual([100, 50, 150, 60]);
    expect(resizeBox(e, "n", [999, 70])).toEqual([0, 0, 100, 70]);
    expect(resizeBox(e, "e", [30, 999])).toEqual([0, 0, 30, 50]);
    expect(resizeBox(e, "w", [130, 10])).toEqual([100, 0, 130, 50]);
    expect(e).toEqual([0, 0, 100, 50]);
  });

  it("EDIT-MATH-3: circleFromRing recovers centre/radius; circleRing builds a closed 64-gon", () => {
    const ring = openRing(fromCircle(new Circle([1000, 2000], 500), 64).getCoordinates());
    expect(ring).toHaveLength(64);
    const { center, radius } = circleFromRing(ring);
    expect(center[0]).toBeCloseTo(1000, 6);
    expect(center[1]).toBeCloseTo(2000, 6);
    expect(radius).toBeCloseTo(500, 6);
    const c = circleRing([0, 0], 100);
    expect(c).toHaveLength(65);
    expect(c[0]).toEqual(c[64]);
    for (const p of c) expect(dist(p, [0, 0])).toBeCloseTo(100, 6);
  });

  it("EDIT-MATH-4: lasso vertex move / insert / remove, never below 3, inputs untouched", () => {
    const copy = JSON.parse(JSON.stringify(S));
    expect(moveVertex(S, 2, [20, 20])).toEqual([[0, 0], [10, 0], [20, 20], [0, 10]]);
    expect(insertVertex(S, 0, [5, -5])).toEqual([[0, 0], [5, -5], [10, 0], [10, 10], [0, 10]]);
    expect(insertVertex(S, 3, [-5, 5])).toEqual([[0, 0], [10, 0], [10, 10], [0, 10], [-5, 5]]);
    expect(removeVertex(S, 1)).toEqual([[0, 0], [10, 10], [0, 10]]);
    expect(removeVertex([[0, 0], [10, 0], [5, 5]], 0)).toBeNull();
    expect(S).toEqual(copy);
  });

  it("EDIT-MATH-5: ringSelfIntersects finds crossings, ignores adjacent edges", () => {
    expect(ringSelfIntersects(S)).toBe(false);
    expect(ringSelfIntersects([[0, 0], [10, 10], [10, 0], [0, 10]])).toBe(true);
    expect(ringSelfIntersects(openRing([circleRing([0, 0], 100, 40)]))).toBe(false);
    expect(ringSelfIntersects([[0, 0], [10, 0], [5, 8]])).toBe(false);
  });

  it("EDIT-MATH-6: unit from a radius label and for a drag-resize", () => {
    expect(unitFromLabel("Within 1.5 km of 40.7128, -74.0060")).toBe("km");
    expect(unitFromLabel("Within 500 m of 40.7128, -74.0060")).toBe("m");
    expect(unitFromLabel("Bbox 1")).toBe("m");
    expect(dragRadiusUnit(999)).toBe("m");
    expect(dragRadiusUnit(1000)).toBe("km");
  });

  it("EDIT-MATH-7: hitTestEdit priorities for bbox, circle, lasso and radius", () => {
    const tol = 5;
    const box = [boxRing([0, 0, 100, 50])];
    const hb = (p: XY) => hitTestEdit({ shape: BBOX, coords: box, p, tol });
    expect(hb([101, 51])).toEqual({ kind: "box", side: "ne" });
    expect(hb([50, 52])).toEqual({ kind: "box", side: "n" });
    expect(hb([-3, 25])).toEqual({ kind: "box", side: "w" });
    expect(hb([50, 25])).toEqual({ kind: "move" });
    expect(hb([200, 200])).toBeNull();

    const circ = [circleRing([0, 0], 100)];
    const hc = (p: XY) => hitTestEdit({ shape: CIRC, coords: circ, p, tol });
    expect(hc([1, 1])).toEqual({ kind: "move" });
    expect(hc([99, 0])).toEqual({ kind: "resize" });
    expect(hc([0, -101])).toEqual({ kind: "resize" });
    expect(hc([50, 0])).toEqual({ kind: "move" });
    expect(hc([200, 0])).toBeNull();

    const sq = close([[0, 0], [100, 0], [100, 100], [0, 100]]);
    const hl = (p: XY) => hitTestEdit({ shape: LASSO, coords: sq, p, tol });
    expect(hl([2, 1])).toEqual({ kind: "vertex", index: 0 });
    expect(hl([50, 1])).toEqual({ kind: "insert", index: 0 });
    expect(hl([0, 50])).toEqual({ kind: "insert", index: 3 });
    expect(hl([50, 50])).toEqual({ kind: "move" });
    expect(hl([300, 300])).toBeNull();

    const rc = radiusCoords();
    const hr = (p: XY) => hitTestEdit({ shape: RADIUS, coords: rc, p, tol });
    expect(hr(radiusCenterXY(RC))).toEqual({ kind: "move" });
    expect(hr(rc[0][10] as XY)).toEqual({ kind: "resize" });
  });

  it("EDIT-MATH-8: editHandles per shape type", () => {
    const hb = editHandles({ shape: BBOX, coords: [boxRing([0, 0, 100, 50])] });
    expect(hb.points).toHaveLength(8);
    expect(hb.midpoints).toHaveLength(0);
    expect(hb.points).toEqual(
      expect.arrayContaining([[0, 0], [100, 0], [100, 50], [0, 50], [50, 0], [100, 25], [50, 50], [0, 25]]),
    );

    // 161-06: circles show only the edge (resize) handle, no centre handle.
    const hc = editHandles({ shape: CIRC, coords: [circleRing([0, 0], 100)] });
    expect(hc.points).toHaveLength(1);
    expect(hc.points[0][0]).toBeCloseTo(100, 6);
    expect(hc.points[0][1]).toBeCloseTo(0, 6);

    const rc = radiusCoords();
    const hr = editHandles({ shape: RADIUS, coords: rc });
    expect(hr.points).toHaveLength(1);
    const maxX = Math.max(...rc[0].map((c) => c[0]));
    expect(hr.points[0][0]).toBe(maxX);

    const hl = editHandles({ shape: LASSO, coords: close(S) });
    expect(hl.points).toEqual(S);
    expect(hl.midpoints).toEqual([[5, 0], [10, 5], [5, 10], [0, 5]]);
  });

  it("EDIT-MATH-9: applyEditDrag for every handle kind", () => {
    // bbox move
    const box = [boxRing([0, 0, 100, 50])];
    const moved = applyEditDrag({ shape: BBOX, startCoords: box, handle: { kind: "move" }, start: [50, 25], p: [60, 35] });
    expect(moved.coords[0]).toEqual(box[0].map(([x, y]) => [x + 10, y + 10]));
    expect(moved.coords[0]).toEqual(boxRing([10, 10, 110, 60]));
    expect(box[0][0]).toEqual([0, 0]);
    // bbox se
    const se = applyEditDrag({
      shape: BBOX, startCoords: box, handle: { kind: "box", side: "se" }, start: [100, 0], p: [140, -20],
    });
    expect(se.coords[0]).toHaveLength(5);
    expect(se.coords[0]).toEqual(boxRing([0, -20, 140, 50]));
    expect(se.coords[0][3]).toEqual([0, 50]); // NW corner kept
    // drag circle resize
    const circ = [circleRing([0, 0], 100)];
    const rs = applyEditDrag({ shape: CIRC, startCoords: circ, handle: { kind: "resize" }, start: [100, 0], p: [0, 150] });
    expect(rs.coords[0]).toHaveLength(65);
    const rr = circleFromRing(openRing(rs.coords));
    expect(rr.radius).toBeCloseTo(150, 6);
    expect(rr.center[0]).toBeCloseTo(0, 6);
    expect(rr.center[1]).toBeCloseTo(0, 6);
    expect(rs.circle).toBeUndefined();
    // drag circle move
    const mv = applyEditDrag({ shape: CIRC, startCoords: circ, handle: { kind: "move" }, start: [10, 10], p: [40, -10] });
    const mc = circleFromRing(openRing(mv.coords));
    expect(mc.radius).toBeCloseTo(100, 6);
    expect(mc.center[0]).toBeCloseTo(30, 6);
    expect(mc.center[1]).toBeCloseTo(-20, 6);
    // lasso vertex + insert
    const lv = applyEditDrag({ shape: LASSO, startCoords: close(S), handle: { kind: "vertex", index: 2 }, start: [10, 10], p: [20, 20] });
    expect(lv.coords).toEqual(close([[0, 0], [10, 0], [20, 20], [0, 10]]));
    const li = applyEditDrag({ shape: LASSO, startCoords: close(S), handle: { kind: "insert", index: 0 }, start: [5, 0], p: [5, -5] });
    expect(li.coords).toEqual(close([[0, 0], [5, -5], [10, 0], [10, 10], [0, 10]]));
    // radius resize
    const rc = radiusCoords();
    const c0 = radiusCenterXY(RC);
    const p: XY = [c0[0] + 900, c0[1] + 300];
    const rz = applyEditDrag({ shape: RADIUS, startCoords: rc, handle: { kind: "resize" }, start: rc[0][0] as XY, p });
    expect(rz.circle!.radiusM).toBe(Math.round(getDistance([RC.lon, RC.lat], toLonLat(p))));
    expect(rz.circle!.lon).toBe(RC.lon);
    expect(rz.circle!.lat).toBe(RC.lat);
    // radius move
    const rm = applyEditDrag({ shape: RADIUS, startCoords: rc, handle: { kind: "move" }, start: c0, p: [c0[0] + 250, c0[1] - 125] });
    expect(rm.circle!.radiusM).toBe(500);
    const nc = fromLonLat([rm.circle!.lon, rm.circle!.lat]);
    expect(nc[0]).toBeCloseTo(c0[0] + 250, 6);
    expect(nc[1]).toBeCloseTo(c0[1] - 125, 6);
    // the radius preview ring is the geodesic circle around the new centre
    const firstLonLat = transform(rm.coords[0][0], "EPSG:3857", "EPSG:4326");
    expect(getDistance([rm.circle!.lon, rm.circle!.lat], firstLonLat)).toBeCloseTo(500, 0);
  });

  it("EDIT-MATH-10: validateEdit refuses too small, new crossings and out-of-range radii; moves always ok", () => {
    const resolution = 10; // threshold 100 m
    const box = [boxRing([0, 0, 200, 200])];
    const narrow = [boxRing([0, 0, 50, 200])];
    expect(validateEdit({ shape: BBOX, handle: { kind: "box", side: "e" }, before: box, after: narrow, resolution }))
      .toEqual({ ok: false, message: "Shape too small — try again" });
    const tiny = [boxRing([0, 0, 5, 5])];
    expect(validateEdit({ shape: BBOX, handle: { kind: "move" }, before: tiny, after: [boxRing([10, 10, 15, 15])], resolution }))
      .toEqual({ ok: true });

    const sq = close([[0, 0], [1000, 0], [1000, 1000], [0, 1000]]);
    const crossed = close([[0, 0], [1000, 0], [500, -500], [0, 1000]]);
    expect(validateEdit({ shape: LASSO, handle: { kind: "vertex", index: 2 }, before: sq, after: crossed, resolution }))
      .toEqual({ ok: false, message: "Shape edges can't cross — try again" });
    const bow = close([[0, 0], [1000, 1000], [1000, 0], [0, 1000]]);
    const bow2 = close([[-100, -100], [1000, 1000], [1000, 0], [0, 1000]]);
    expect(ringSelfIntersects(openRing(bow2))).toBe(true);
    expect(validateEdit({ shape: LASSO, handle: { kind: "vertex", index: 0 }, before: bow, after: bow2, resolution }))
      .toEqual({ ok: true });

    const rc = radiusCoords();
    expect(validateEdit({
      shape: RADIUS, handle: { kind: "resize" }, before: rc, after: rc, circle: { ...RC, radiusM: 1_500_000 }, resolution,
    })).toEqual({ ok: false, message: "The radius can be at most 1000 km." });
    expect(validateEdit({
      shape: RADIUS, handle: { kind: "resize" }, before: rc, after: rc, circle: { ...RC, radiusM: 0.4 }, resolution,
    })).toEqual({ ok: false, message: "The radius must be at least 1 m." });
    expect(validateEdit({
      shape: RADIUS, handle: { kind: "resize" }, before: rc, after: rc, circle: RC, resolution,
    })).toEqual({ ok: true });

    const circ = [circleRing([0, 0], 500)];
    expect(validateEdit({ shape: CIRC, handle: { kind: "resize" }, before: circ, after: [circleRing([0, 0], 20)], resolution }))
      .toEqual({ ok: false, message: EDIT_MSG.tooSmall });
  });

  it("EDIT-MATH-11: removeLassoVertex keeps at least 3 points", () => {
    const four = removeLassoVertex(close(S), 1);
    expect(four).toEqual({ coords: close([[0, 0], [10, 10], [0, 10]]) });
    expect(removeLassoVertex(close([[0, 0], [10, 0], [5, 5]]), 0)).toEqual({ refused: "A lasso needs at least 3 points" });
    const pent: XY[] = [[0, 0], [10, 0], [14, 8], [5, 14], [-4, 8]];
    const r = removeLassoVertex(close(pent), 2);
    expect(r).toEqual({ coords: close([[0, 0], [10, 0], [5, 14], [-4, 8]]) });
  });

  it("EDIT-MATH-12: buildEditPatch per shape type", () => {
    const bl = fromLonLat([-74, 40.7]);
    const tr = fromLonLat([-73.9, 40.75]);
    const box = [boxRing([bl[0], bl[1], tr[0], tr[1]])];
    const pb = buildEditPatch({ shape: BBOX, coords: box });
    expect(Object.keys(pb).sort()).toEqual(["measurement", "wkt"]);
    expect(pb.wkt!.startsWith("POLYGON((")).toBe(true);
    expect(pb.wkt!.replace(/^POLYGON\(\(|\)\)$/g, "").split(",")).toHaveLength(5);
    expect(pb.measurement).toBe(computeMeasurement("bbox", new Polygon(box)));

    const lasso = close([[bl[0], bl[1]], [tr[0], bl[1]], [tr[0], tr[1]]]);
    const pl = buildEditPatch({ shape: LASSO, coords: lasso });
    expect(Object.keys(pl).sort()).toEqual(["measurement", "wkt"]);
    expect(pl.measurement).toBe(computeMeasurement("lasso", new Polygon(lasso)));
    expect(pl.measurement).toMatch(/km²$/);

    const circ = [circleRing(bl as XY, 2000)];
    const pc = buildEditPatch({ shape: CIRC, coords: circ });
    expect(Object.keys(pc).sort()).toEqual(["measurement", "wkt"]);
    expect(pc.measurement).toBe(computeMeasurement("circle", new Polygon(circ)));

    const c = { ...RC, radiusM: 1200 };
    const pr = buildEditPatch({ shape: RADIUS, coords: radiusCoords(), circle: c, unit: "km" });
    expect(Object.keys(pr).sort()).toEqual(["circle", "label", "measurement", "wkt"]);
    expect(pr.label).toBe("Within 1.2 km of 40.7580, -73.9855");
    expect(pr.wkt).toBe(buildRadiusShape({ ...c, unit: "km" }).wkt);
    expect(pr.circle).toEqual(c);
  });

  it("EDIT-MATH-13: resizeRadiusShape rebuilds wkt, circle, label and measurement", () => {
    const p = resizeRadiusShape(RADIUS, 750, "m");
    expect(p.circle).toEqual({ lon: RC.lon, lat: RC.lat, radiusM: 750 });
    expect(p.label).toBe("Within 750 m of 40.7580, -73.9855");
    expect(p.measurement).toBe("750 m");
    expect(p.wkt).toBe(buildRadiusShape({ lon: RC.lon, lat: RC.lat, radiusM: 750, unit: "m" }).wkt);
  });

  it("EDIT-MATH-15: a selected circle has exactly 1 handle (the edge); inside still moves, a tiny circle's centre is no target", () => {
    for (const [shape, coords] of [
      [CIRC, [circleRing([0, 0], 100)]],
      [RADIUS, radiusCoords()],
    ] as const) {
      const h = editHandles({ shape, coords: coords as number[][][] });
      expect(h.points).toHaveLength(1);
      expect(h.midpoints).toHaveLength(0);
    }
    // Inside (including the centre) is still a move.
    const circ = [circleRing([0, 0], 100)];
    expect(hitTestEdit({ shape: CIRC, coords: circ, p: [0, 0], tol: 5 })).toEqual({ kind: "move" });
    expect(hitTestEdit({ shape: CIRC, coords: circ, p: [-40, 30], tol: 5 })).toEqual({ kind: "move" });
    // No centre hit target: on a circle smaller than the tolerance the centre is the edge (resize).
    const tiny = [circleRing([0, 0], 3)];
    expect(hitTestEdit({ shape: CIRC, coords: tiny, p: [0, 0], tol: 5 })).toEqual({ kind: "resize" });
  });

  it("EDIT-MATH-14: cursorForHandle", () => {
    expect(cursorForHandle({ kind: "move" })).toBe("move");
    expect(cursorForHandle({ kind: "box", side: "n" })).toBe("ns-resize");
    expect(cursorForHandle({ kind: "box", side: "s" })).toBe("ns-resize");
    expect(cursorForHandle({ kind: "box", side: "e" })).toBe("ew-resize");
    expect(cursorForHandle({ kind: "box", side: "w" })).toBe("ew-resize");
    expect(cursorForHandle({ kind: "box", side: "ne" })).toBe("nesw-resize");
    expect(cursorForHandle({ kind: "box", side: "sw" })).toBe("nesw-resize");
    expect(cursorForHandle({ kind: "box", side: "nw" })).toBe("nwse-resize");
    expect(cursorForHandle({ kind: "box", side: "se" })).toBe("nwse-resize");
    expect(cursorForHandle({ kind: "resize" })).toBe("nwse-resize");
    expect(cursorForHandle({ kind: "vertex", index: 0 })).toBe("move");
    expect(cursorForHandle({ kind: "insert", index: 0 })).toBe("copy");
    expect(cursorForHandle(null)).toBe("");
  });
});
