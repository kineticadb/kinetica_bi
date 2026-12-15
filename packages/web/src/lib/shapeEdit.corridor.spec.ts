// Phase 171 (CORR-V26-04): editing a corridor — drag a line vertex, move the whole shape, retype the width.
// Real OL projection helpers (EPSG:3857), no mocks.
import { describe, it, expect } from "vitest";
import { fromLonLat, toLonLat } from "ol/proj";
import { buildCorridorShape, corridorRingXY } from "./corridorShape";
import {
  EDIT_MSG,
  applyEditDrag,
  buildEditPatch,
  editHandles,
  hitTestEdit,
  resizeCorridorShape,
  validateEdit,
  type XY,
} from "./shapeEdit";

const LINE: [number, number][] = [[-74.006, 40.7128], [-73.9855, 40.758], [-73.968, 40.785]];
const built = buildCorridorShape({ coords: LINE, widthM: 500, unit: "m" })!;
const CORRIDOR = { type: "corridor" as const, label: built.label, corridor: built.corridor };
const RING = () => corridorRingXY(LINE, 500);
const xy = (lonlat: [number, number]): XY => fromLonLat(lonlat) as XY;

describe("shapeEdit — corridor (171)", () => {
  it("CORR-EDIT-1: handles are the line's vertices (no lasso midpoints)", () => {
    const h = editHandles({ shape: CORRIDOR, coords: RING() });
    expect(h.midpoints).toEqual([]);
    expect(h.points).toHaveLength(3);
    LINE.forEach((p, i) => {
      expect(h.points[i][0]).toBeCloseTo(xy(p)[0], 3);
      expect(h.points[i][1]).toBeCloseTo(xy(p)[1], 3);
    });
  });

  it("CORR-EDIT-2: hit test — on a vertex -> vertex handle; inside the buffer -> move; outside -> null", () => {
    const tol = 50;
    const v1 = xy(LINE[1]);
    expect(hitTestEdit({ shape: CORRIDOR, coords: RING(), p: [v1[0] + 10, v1[1]], tol })).toEqual({ kind: "vertex", index: 1 });
    const mid: XY = [(xy(LINE[0])[0] + v1[0]) / 2, (xy(LINE[0])[1] + v1[1]) / 2];
    expect(hitTestEdit({ shape: CORRIDOR, coords: RING(), p: mid, tol })).toEqual({ kind: "move" });
    expect(hitTestEdit({ shape: CORRIDOR, coords: RING(), p: [mid[0] + 50_000, mid[1]], tol })).toBeNull();
  });

  it("CORR-EDIT-3: dragging a vertex moves only that vertex and rebuilds the buffer from the new line", () => {
    const start = xy(LINE[1]);
    const p: XY = [start[0] + 1000, start[1] - 500];
    const r = applyEditDrag({ shape: CORRIDOR, startCoords: RING(), handle: { kind: "vertex", index: 1 }, start, p });
    expect(r.corridor).toBeDefined();
    const c = r.corridor!;
    expect(c.widthM).toBe(500);
    expect(c.coords[0]).toEqual(LINE[0]);
    expect(c.coords[2]).toEqual(LINE[2]);
    const moved = toLonLat(p);
    expect(c.coords[1][0]).toBeCloseTo(moved[0], 6);
    expect(c.coords[1][1]).toBeCloseTo(moved[1], 6);
    const expected = corridorRingXY(c.coords, 500);
    expect(r.coords[0].length).toBe(expected[0].length);
    expect(r.coords[0][3][0]).toBeCloseTo(expected[0][3][0], 3);
  });

  it("CORR-EDIT-4: move translates every vertex by the drag delta", () => {
    const start: XY = [0, 0];
    const r = applyEditDrag({ shape: CORRIDOR, startCoords: RING(), handle: { kind: "move" }, start, p: [2000, 1000] });
    r.corridor!.coords.forEach((ll, i) => {
      const a = xy(ll);
      const b = xy(LINE[i]);
      expect(a[0] - b[0]).toBeCloseTo(2000, 3);
      expect(a[1] - b[1]).toBeCloseTo(1000, 3);
    });
  });

  it("CORR-EDIT-5: buildEditPatch -> wkt + corridor + label + measurement from the corridor (unit from the label)", () => {
    const moved: [number, number][] = [LINE[0], [-73.98, 40.76], LINE[2]];
    const patch = buildEditPatch({ shape: CORRIDOR, coords: [], corridor: { coords: moved, widthM: 500 } });
    const expected = buildCorridorShape({ coords: moved, widthM: 500, unit: "m" })!;
    expect(patch).toEqual({ wkt: expected.wkt, corridor: expected.corridor, label: "Corridor 500 m", measurement: expected.measurement });
    const km = { ...CORRIDOR, label: "Corridor 1.5 km" };
    expect(buildEditPatch({ shape: km, coords: [], corridor: { coords: moved, widthM: 1500 } }).label).toBe("Corridor 1.5 km");
  });

  it("CORR-EDIT-6: resizeCorridorShape keeps the line, sets the new width and its unit's label", () => {
    const patch = resizeCorridorShape(CORRIDOR, 2000, "km");
    expect(patch.corridor).toEqual({ coords: LINE, widthM: 2000 });
    expect(patch.label).toBe("Corridor 2 km");
    expect(patch.wkt).toBe(buildCorridorShape({ coords: LINE, widthM: 2000, unit: "km" })!.wkt);
  });

  it("CORR-EDIT-7: a vertex dragged onto its neighbour (one distinct point left) is refused", () => {
    const collapsed = { coords: [LINE[0], LINE[0]] as [number, number][], widthM: 500 };
    const two = { type: "corridor" as const, label: "Corridor 500 m", corridor: { coords: [LINE[0], LINE[1]] as [number, number][], widthM: 500 } };
    const v = validateEdit({
      shape: two,
      handle: { kind: "vertex", index: 1 },
      before: RING(),
      after: RING(),
      corridor: collapsed,
      resolution: 1,
    });
    expect(v).toEqual({ ok: false, message: EDIT_MSG.corridorPoints });
    const ok = validateEdit({ shape: CORRIDOR, handle: { kind: "vertex", index: 1 }, before: RING(), after: RING(), corridor: CORRIDOR.corridor, resolution: 1 });
    expect(ok).toEqual({ ok: true });
  });
});
