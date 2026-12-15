// Phase 161 (EDIT-V24-02..07): ShapeEditInteraction gestures. Real OL Feature/Polygon, no OL
// mocks; the protected Pointer handlers are called directly with fake map browser events.
import { describe, it, expect, vi, beforeEach } from "vitest";
import Feature from "ol/Feature";
import Polygon from "ol/geom/Polygon";
import WKT from "ol/format/WKT";
import { fromLonLat } from "ol/proj";
import { buildRadiusShape } from "./radiusShape";
import { boxRing, circleRing, circleFromRing, openRing, radiusCenterXY, EDIT_MSG, type XY } from "./shapeEdit";
import { ShapeEditInteraction, type EditTarget, type ShapeEditOptions } from "./shapeEditInteraction";
import type { Shape } from "../store/spatialFilterStore";

let viewportEl: HTMLDivElement;

function ev(type: string, coordinate: XY, o: { alt?: boolean; res?: number } = {}) {
  return {
    type,
    coordinate,
    pixel: [0, 0],
    map: {
      getView: () => ({ getResolution: () => o.res ?? 10 }),
      getViewport: () => viewportEl,
    },
    originalEvent: { altKey: !!o.alt, preventDefault() {} },
  };
}

const wkt = new WKT();
const toWkt = (coords: number[][][]) =>
  wkt.writeGeometry(new Polygon(coords), { dataProjection: "EPSG:4326", featureProjection: "EPSG:3857" });
const readWkt = (s: string): number[][][] =>
  (wkt.readGeometry(s, { dataProjection: "EPSG:4326", featureProjection: "EPSG:3857" }) as Polygon).getCoordinates();

function makeShape(type: Shape["type"], coords: number[][][], extra: Partial<Shape> = {}): Shape {
  return {
    id: `s-${type}`,
    type,
    wkt: toWkt(coords),
    label: `${type} 1`,
    measurement: "x",
    addedAt: 1,
    ...extra,
  };
}

function target(shape: Shape, coords: number[][][]): EditTarget {
  return { shape, feature: new Feature(new Polygon(coords)) };
}

const BOX = (): number[][][] => [boxRing([0, 0, 1000, 500])];
const CIRCLE = (): number[][][] => [circleRing([0, 0], 1000)];
const SQUARE = (): number[][][] => [[[0, 0], [1000, 0], [1000, 1000], [0, 1000], [0, 0]]];
const TRIANGLE = (): number[][][] => [[[0, 0], [1000, 0], [500, 1000], [0, 0]]];

function radiusTarget(): EditTarget {
  const r = buildRadiusShape({ lon: -73.9855, lat: 40.758, radiusM: 500, unit: "m" });
  const shape = makeShape("radius", [], { wkt: r.wkt, label: r.label, measurement: r.measurement, circle: r.circle });
  return { shape, feature: new Feature(new Polygon(readWkt(r.wkt))) };
}

function setup(t: EditTarget | null | (() => EditTarget | null), extra: Partial<ShapeEditOptions> = {}) {
  const onCommit = vi.fn();
  const onReject = vi.fn();
  const onPreview = vi.fn();
  const onGestureEnd = vi.fn();
  const getTarget = typeof t === "function" ? t : () => t;
  const i = new ShapeEditInteraction({ getTarget, onCommit, onReject, onPreview, onGestureEnd, ...extra });
  const a = i as any;
  return { i, a, onCommit, onReject, onPreview, onGestureEnd };
}

const geom = (t: EditTarget) => t.feature.getGeometry()!.getCoordinates();
const near = (a: number[], b: number[], eps = 1e-3) => {
  expect(Math.abs(a[0] - b[0])).toBeLessThan(eps);
  expect(Math.abs(a[1] - b[1])).toBeLessThan(eps);
};

describe("ShapeEditInteraction — Phase 161", () => {
  beforeEach(() => {
    viewportEl = document.createElement("div");
  });

  it("EDIT-INT-1: no selected shape -> pointerdown not handled, nothing called", () => {
    const s = setup(null);
    expect(s.a.handleDownEvent(ev("pointerdown", [500, 250]))).toBe(false);
    expect(s.onCommit).not.toHaveBeenCalled();
    expect(s.onReject).not.toHaveBeenCalled();
    expect(s.onPreview).not.toHaveBeenCalled();
    expect(s.onGestureEnd).not.toHaveBeenCalled();
  });

  it("EDIT-INT-2: pointerdown far from the selected shape -> false (map pans), no callbacks", () => {
    const t = target(makeShape("bbox", BOX()), BOX());
    const s = setup(t);
    expect(s.a.handleDownEvent(ev("pointerdown", [50000, 50000]))).toBe(false);
    expect(s.onCommit).not.toHaveBeenCalled();
    expect(s.onReject).not.toHaveBeenCalled();
    expect(s.onGestureEnd).not.toHaveBeenCalled();
  });

  it("EDIT-INT-3: moving a bbox changes the feature live and commits exactly once at pointer-up", () => {
    const t = target(makeShape("bbox", BOX()), BOX());
    const s = setup(t);
    expect(s.a.handleDownEvent(ev("pointerdown", [500, 250]))).toBe(true);
    s.a.handleDragEvent(ev("pointerdrag", [600, 300]));
    s.a.handleDragEvent(ev("pointerdrag", [700, 350]));
    s.a.handleDragEvent(ev("pointerdrag", [800, 400]));
    expect(s.onPreview).toHaveBeenCalledTimes(3);
    expect(s.onCommit).not.toHaveBeenCalled();
    const live = geom(t)[0];
    near(live[0], [300, 150]);
    near(live[2], [1300, 650]);
    expect(s.a.handleUpEvent(ev("pointerup", [800, 400]))).toBe(false);
    expect(s.onCommit).toHaveBeenCalledTimes(1);
    const [id, patch] = s.onCommit.mock.calls[0];
    expect(id).toBe("s-bbox");
    expect(readWkt(patch.wkt)[0]).toHaveLength(5);
    expect("label" in patch).toBe(false);
    expect("circle" in patch).toBe(false);
    expect(s.onGestureEnd).toHaveBeenCalledTimes(1);
  });

  it("EDIT-INT-4: dragging the bbox ne corner keeps an axis-aligned rectangle", () => {
    const t = target(makeShape("bbox", BOX()), BOX());
    const s = setup(t);
    expect(s.a.handleDownEvent(ev("pointerdown", [1000, 500]))).toBe(true);
    s.a.handleDragEvent(ev("pointerdrag", [1500, 900]));
    s.a.handleUpEvent(ev("pointerup", [1500, 900]));
    expect(s.onCommit).toHaveBeenCalledTimes(1);
    const ring = readWkt(s.onCommit.mock.calls[0][1].wkt)[0];
    const xs = ring.map((c) => c[0]);
    const ys = ring.map((c) => c[1]);
    near([Math.min(...xs), Math.min(...ys)], [0, 0]);
    near([Math.max(...xs), Math.max(...ys)], [1500, 900]);
    for (const c of ring) {
      const onX = Math.abs(c[0]) < 1e-3 || Math.abs(c[0] - 1500) < 1e-3;
      const onY = Math.abs(c[1]) < 1e-3 || Math.abs(c[1] - 900) < 1e-3;
      expect(onX && onY).toBe(true);
    }
  });

  it("EDIT-INT-5: a press without a drag commits nothing but still ends the gesture", () => {
    const t = target(makeShape("bbox", BOX()), BOX());
    const s = setup(t);
    expect(s.a.handleDownEvent(ev("pointerdown", [500, 250]))).toBe(true);
    s.a.handleUpEvent(ev("pointerup", [500, 250]));
    expect(s.onCommit).not.toHaveBeenCalled();
    expect(s.onReject).not.toHaveBeenCalled();
    expect(s.onGestureEnd).toHaveBeenCalledTimes(1);
  });

  it("EDIT-INT-6: a too-small edit is refused and the geometry goes back", () => {
    const t = target(makeShape("bbox", BOX()), BOX());
    const before = JSON.parse(JSON.stringify(geom(t)));
    const s = setup(t);
    expect(s.a.handleDownEvent(ev("pointerdown", [1000, 250], { res: 10 }))).toBe(true);
    s.a.handleDragEvent(ev("pointerdrag", [40, 250], { res: 10 }));
    s.a.handleUpEvent(ev("pointerup", [40, 250], { res: 10 }));
    expect(s.onReject).toHaveBeenCalledTimes(1);
    expect(s.onReject).toHaveBeenCalledWith(EDIT_MSG.tooSmall);
    expect(s.onReject.mock.calls[0][0]).toBe("Shape too small — try again");
    expect(s.onCommit).not.toHaveBeenCalled();
    expect(geom(t)).toEqual(before);
    expect(s.onGestureEnd).toHaveBeenCalledTimes(1);
  });

  it("EDIT-INT-7: resizing a drag circle by its ring keeps a true circle", () => {
    const t = target(makeShape("circle", CIRCLE()), CIRCLE());
    const s = setup(t);
    expect(s.a.handleDownEvent(ev("pointerdown", [1000, 0]))).toBe(true);
    s.a.handleDragEvent(ev("pointerdrag", [1500, 0]));
    s.a.handleUpEvent(ev("pointerup", [1500, 0]));
    expect(s.onCommit).toHaveBeenCalledTimes(1);
    const patch = s.onCommit.mock.calls[0][1];
    expect("circle" in patch).toBe(false);
    const { center, radius } = circleFromRing(openRing(readWkt(patch.wkt)));
    expect(Math.abs(radius - 1500)).toBeLessThan(1e-3);
    near(center, [0, 0]);
  });

  it("EDIT-INT-14: a drag circle moves by an inside drag away from its edge (161-06: no centre handle)", () => {
    const t = target(makeShape("circle", CIRCLE()), CIRCLE());
    const s = setup(t);
    expect(s.a.handleDownEvent(ev("pointerdown", [-300, 400]))).toBe(true);
    s.a.handleDragEvent(ev("pointerdrag", [-100, 500]));
    s.a.handleUpEvent(ev("pointerup", [-100, 500]));
    expect(s.onCommit).toHaveBeenCalledTimes(1);
    const patch = s.onCommit.mock.calls[0][1];
    const { center, radius } = circleFromRing(openRing(readWkt(patch.wkt)));
    expect(Math.abs(radius - 1000)).toBeLessThan(1e-3);
    near(center, [200, 100]);
  });

  it("EDIT-INT-8: a radius circle resizes by its ring and moves by its centre, keeping exact circle metadata", () => {
    // resize
    let t = radiusTarget();
    let s = setup(t);
    const ring = openRing(geom(t));
    let east = ring[0];
    for (const v of ring) if (v[0] > east[0]) east = v;
    expect(s.a.handleDownEvent(ev("pointerdown", east))).toBe(true);
    s.a.handleDragEvent(ev("pointerdrag", [east[0] + 300, east[1]]));
    s.a.handleUpEvent(ev("pointerup", [east[0] + 300, east[1]]));
    expect(s.onCommit).toHaveBeenCalledTimes(1);
    let patch = s.onCommit.mock.calls[0][1];
    expect(patch.circle.radiusM).not.toBe(500);
    expect(patch.circle.radiusM).toBeGreaterThan(500);
    expect(patch.circle.lon).toBeCloseTo(-73.9855, 9);
    expect(patch.circle.lat).toBeCloseTo(40.758, 9);
    expect(patch.label.startsWith("Within")).toBe(true);

    // move
    t = radiusTarget();
    s = setup(t);
    const c0 = radiusCenterXY(t.shape.circle!);
    expect(s.a.handleDownEvent(ev("pointerdown", c0))).toBe(true);
    s.a.handleDragEvent(ev("pointerdrag", [c0[0] + 200, c0[1] + 100]));
    s.a.handleUpEvent(ev("pointerup", [c0[0] + 200, c0[1] + 100]));
    expect(s.onCommit).toHaveBeenCalledTimes(1);
    patch = s.onCommit.mock.calls[0][1];
    expect(patch.circle.radiusM).toBe(500);
    const c1 = fromLonLat([patch.circle.lon, patch.circle.lat]);
    near(c1, [c0[0] + 200, c0[1] + 100], 1e-3);
  });

  it("EDIT-INT-9: lasso insert / crossing refusal / Alt-click removal", () => {
    // insert at the bottom-edge midpoint
    let t = target(makeShape("lasso", SQUARE()), SQUARE());
    let s = setup(t);
    expect(s.a.handleDownEvent(ev("pointerdown", [500, 0]))).toBe(true);
    s.a.handleDragEvent(ev("pointerdrag", [500, -200]));
    s.a.handleUpEvent(ev("pointerup", [500, -200]));
    expect(s.onCommit).toHaveBeenCalledTimes(1);
    expect(openRing(readWkt(s.onCommit.mock.calls[0][1].wkt))).toHaveLength(5);

    // vertex dragged across the opposite edge -> refused, restored
    t = target(makeShape("lasso", SQUARE()), SQUARE());
    const before = JSON.parse(JSON.stringify(geom(t)));
    s = setup(t);
    expect(s.a.handleDownEvent(ev("pointerdown", [0, 0]))).toBe(true);
    s.a.handleDragEvent(ev("pointerdrag", [1200, 500]));
    s.a.handleUpEvent(ev("pointerup", [1200, 500]));
    expect(s.onReject).toHaveBeenCalledWith("Shape edges can't cross — try again");
    expect(s.onCommit).not.toHaveBeenCalled();
    expect(geom(t)).toEqual(before);

    // Alt-click a vertex of the square -> one immediate commit with 3 points; the up adds nothing
    t = target(makeShape("lasso", SQUARE()), SQUARE());
    s = setup(t);
    expect(s.a.handleDownEvent(ev("pointerdown", [1000, 1000], { alt: true }))).toBe(true);
    expect(s.onCommit).toHaveBeenCalledTimes(1);
    expect(openRing(readWkt(s.onCommit.mock.calls[0][1].wkt))).toHaveLength(3);
    expect(openRing(geom(t))).toHaveLength(3);
    s.a.handleUpEvent(ev("pointerup", [1000, 1000], { alt: true }));
    expect(s.onCommit).toHaveBeenCalledTimes(1);
    expect(s.onGestureEnd).toHaveBeenCalledTimes(1);

    // Alt-click a vertex of a triangle -> refused
    t = target(makeShape("lasso", TRIANGLE()), TRIANGLE());
    s = setup(t);
    expect(s.a.handleDownEvent(ev("pointerdown", [500, 1000], { alt: true }))).toBe(true);
    s.a.handleUpEvent(ev("pointerup", [500, 1000], { alt: true }));
    expect(s.onReject).toHaveBeenCalledWith("A lasso needs at least 3 points");
    expect(s.onCommit).not.toHaveBeenCalled();
    expect(openRing(geom(t))).toHaveLength(3);
  });

  it("EDIT-INT-10: abort() reverts an in-progress drag; the following up neither commits nor rejects", () => {
    const t = target(makeShape("bbox", BOX()), BOX());
    const before = JSON.parse(JSON.stringify(geom(t)));
    const s = setup(t);
    s.i.abort(); // idle: safe no-op
    expect(s.onGestureEnd).not.toHaveBeenCalled();
    expect(s.a.handleDownEvent(ev("pointerdown", [500, 250]))).toBe(true);
    s.a.handleDragEvent(ev("pointerdrag", [900, 450]));
    expect(geom(t)).not.toEqual(before);
    s.i.abort();
    expect(geom(t)).toEqual(before);
    s.a.handleUpEvent(ev("pointerup", [900, 450]));
    expect(s.onCommit).not.toHaveBeenCalled();
    expect(s.onReject).not.toHaveBeenCalled();
    expect(s.onGestureEnd).toHaveBeenCalledTimes(1);
  });

  it("EDIT-INT-11: hover sets the viewport cursor from the handle under the pointer", () => {
    const t = target(makeShape("bbox", BOX()), BOX());
    const s = setup(t);
    s.a.handleMoveEvent(ev("pointermove", [1000, 500]));
    expect(viewportEl.style.cursor).toBe("nesw-resize");
    s.a.handleMoveEvent(ev("pointermove", [500, 250]));
    expect(viewportEl.style.cursor).toBe("move");
    s.a.handleMoveEvent(ev("pointermove", [50000, 50000]));
    expect(viewportEl.style.cursor).toBe("");
  });

  it("EDIT-INT-12: a target rebuilt on every call (store resync) still gives one commit for the id", () => {
    const shape = makeShape("bbox", BOX());
    const getTarget = vi.fn(() => target(shape, BOX()));
    const s = setup(getTarget);
    expect(s.a.handleDownEvent(ev("pointerdown", [500, 250]))).toBe(true);
    s.a.handleDragEvent(ev("pointerdrag", [600, 300]));
    s.a.handleDragEvent(ev("pointerdrag", [800, 400]));
    s.a.handleUpEvent(ev("pointerup", [800, 400]));
    expect(s.onCommit).toHaveBeenCalledTimes(1);
    expect(s.onCommit.mock.calls[0][0]).toBe("s-bbox");
    const ring = readWkt(s.onCommit.mock.calls[0][1].wkt)[0];
    near(ring[0], [300, 150]);
    // the preview always carries the grabbed feature's live geometry
    const previewed = s.onPreview.mock.calls.map((c) => c[1] as Polygon);
    expect(previewed[0]).toBe(previewed[1]);
    near(previewed[1].getCoordinates()[0][0], [300, 150]);
  });

  it("EDIT-INT-13: OL routing via handleEvent: a press on a handle stops the down (DragPan never starts), a press off it falls through", () => {
    // ol/Map.handleMapBrowserEvent walks interactions last-added first and stops at the first
    // handleEvent() that returns false. The renderer adds this interaction after the default
    // DragPan, so a false here means the pan never sees the pointerdown.
    const t = target(makeShape("bbox", BOX()), BOX());
    const s = setup(t);
    const e = (type: string, c: XY) => ({ ...ev(type, c), originalEvent: { altKey: false, pointerId: 1, preventDefault() {} } });

    expect(s.i.handleEvent(e("pointerdown", [50000, 50000]) as any)).toBe(true); // off the shape: map pans
    expect(s.onGestureEnd).not.toHaveBeenCalled();

    expect(s.i.handleEvent(e("pointerdown", [500, 250]) as any)).toBe(false); // on the shape: stopped
    s.i.handleEvent(e("pointerdrag", [600, 300]) as any);
    expect(s.onPreview).toHaveBeenCalledTimes(1);
    s.i.handleEvent(e("pointerup", [600, 300]) as any);
    expect(s.onCommit).toHaveBeenCalledTimes(1);
    expect(s.onGestureEnd).toHaveBeenCalledTimes(1);

    // The sequence is over: the next press off the shape falls through again.
    expect(s.i.handleEvent(e("pointerdown", [50000, 50000]) as any)).toBe(true);
  });
});

describe("ShapeEditInteraction — corridor (171)", () => {
  beforeEach(() => {
    viewportEl = document.createElement("div");
  });

  it("CORR-INT-1: dragging a corridor vertex previews live and commits ONE patch with the new corridor", async () => {
    const { buildCorridorShape } = await import("./corridorShape");
    const line: [number, number][] = [[-74.006, 40.7128], [-73.9855, 40.758]];
    const k = buildCorridorShape({ coords: line, widthM: 500, unit: "m" })!;
    const shape = makeShape("corridor", [], { wkt: k.wkt, label: k.label, measurement: k.measurement, corridor: k.corridor });
    const t: EditTarget = { shape, feature: new Feature(new Polygon(readWkt(k.wkt))) };
    const s = setup(t);
    const v1 = fromLonLat(line[1]) as XY;
    expect(s.a.handleDownEvent(ev("pointerdown", [v1[0] + 5, v1[1]]))).toBe(true);
    s.a.handleDragEvent(ev("pointerdrag", [v1[0] + 500, v1[1]]));
    s.a.handleDragEvent(ev("pointerdrag", [v1[0] + 1005, v1[1] + 300]));
    expect(s.onPreview).toHaveBeenCalledTimes(2);
    expect(s.onCommit).not.toHaveBeenCalled();
    s.a.handleUpEvent(ev("pointerup", [v1[0] + 1005, v1[1] + 300]));
    expect(s.onCommit).toHaveBeenCalledTimes(1);
    const [id, patch] = s.onCommit.mock.calls[0];
    expect(id).toBe(shape.id);
    expect(patch.label).toBe("Corridor 500 m");
    expect(patch.corridor.widthM).toBe(500);
    expect(patch.corridor.coords[0]).toEqual(line[0]);
    expect(patch.corridor.coords[1][0]).not.toBeCloseTo(line[1][0], 4);
    expect(typeof patch.wkt).toBe("string");
    expect(s.onReject).not.toHaveBeenCalled();
  });
});
