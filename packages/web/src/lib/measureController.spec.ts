// Phase 163 (MEASURE-01..05): MeasureController on a real OL Map (no target, no rendering).
// Draw's sketch is driven by dispatching DrawEvents, exactly what OL does while drawing.
import { describe, it, expect, vi, beforeEach } from "vitest";
import OlMap from "ol/Map";
import Feature from "ol/Feature";
import LineString from "ol/geom/LineString";
import Polygon from "ol/geom/Polygon";
import Draw, { DrawEvent } from "ol/interaction/Draw";
import { fromLonLat } from "ol/proj";
import { MeasureController, MEASURE_Z_INDEX } from "./measureController";

const P = (lon: number, lat: number) => fromLonLat([lon, lat]) as [number, number];

let map: OlMap;
let onChange: ReturnType<typeof vi.fn<(n: number) => void>>;
let ctrl: MeasureController;

const draws = () => map.getInteractions().getArray().filter((i) => i instanceof Draw) as Draw[];
const texts = () =>
  map.getOverlays().getArray().map((o) => (o.getElement() as HTMLElement).textContent ?? "");
const totals = () =>
  map.getOverlays().getArray()
    .map((o) => o.getElement() as HTMLElement)
    .filter((el) => !el.classList.contains("measure-segment-pill"))
    .map((el) => el.textContent);

function sketchLine(coords: [number, number][]) {
  const f = new Feature(new LineString(coords));
  ctrl.draw!.dispatchEvent(new DrawEvent("drawstart", f));
  (f.getGeometry() as LineString).setCoordinates(coords); // OL fires change as the cursor moves
  return f;
}

beforeEach(() => {
  // jsdom has no ResizeObserver; OL's Map observes its (absent) target with one.
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  map = new OlMap({});
  onChange = vi.fn<(n: number) => void>();
  ctrl = new MeasureController(map, { onChange });
});

describe("MeasureController (163)", () => {
  it("MCTRL-1: start mounts one Draw of the right type and its own layer above the pin", () => {
    ctrl.start("distance", "metric");
    expect(draws()).toHaveLength(1);
    expect(ctrl.drawType).toBe("LineString");
    expect(map.getLayers().getArray()).toContain(ctrl.layer);
    expect(ctrl.layer.getZIndex()).toBe(MEASURE_Z_INDEX);
    expect(MEASURE_Z_INDEX).toBeGreaterThan(10001);
    ctrl.start("area", "metric");
    expect(draws()).toHaveLength(1); // replaced, not stacked
    expect(ctrl.drawType).toBe("Polygon");
  });

  it("MCTRL-2: while drawing: a running total plus one label per segment, updated as the line grows", () => {
    ctrl.start("distance", "metric");
    const f = sketchLine([P(0, 0), P(1, 0)]);
    expect(ctrl.isSketching()).toBe(true);
    expect(texts().sort()).toEqual(["111.20 km", "111.20 km"].sort());
    (f.getGeometry() as LineString).setCoordinates([P(0, 0), P(1, 0), P(1, 1)]);
    expect(totals()).toEqual(["222.39 km"]);
    expect(texts()).toHaveLength(3);
  });

  it("MCTRL-3: drawend keeps the measurement on the map (own source, not a filter) and counts it", () => {
    ctrl.start("distance", "metric");
    const f = sketchLine([P(0, 0), P(1, 0), P(1, 1)]);
    ctrl.draw!.dispatchEvent(new DrawEvent("drawend", f));
    expect(ctrl.isSketching()).toBe(false);
    expect(ctrl.count()).toBe(1);
    expect(ctrl.layer.getSource()!.getFeatures()).toContain(f);
    expect(onChange).toHaveBeenLastCalledWith(1);
    expect(totals()).toEqual(["222.39 km"]);
    expect(texts()).toHaveLength(3);
  });

  it("MCTRL-4: units change relabels finished measurements and the sketch", () => {
    ctrl.start("distance", "metric");
    const f = sketchLine([P(0, 0), P(1, 0), P(1, 1)]);
    ctrl.draw!.dispatchEvent(new DrawEvent("drawend", f));
    sketchLine([P(0, 0), P(1, 0)]);
    ctrl.setUnits("imperial");
    expect(totals().sort()).toEqual(["138.19 mi", "69.09 mi"].sort());
  });

  it("MCTRL-5: an area: the total moves to the inside of the shape once finished", () => {
    ctrl.start("area", "metric");
    const ring = [P(0, 0), P(1, 0), P(1, 1), P(0, 1), P(0, 0)];
    const f = new Feature(new Polygon([ring]));
    ctrl.draw!.dispatchEvent(new DrawEvent("drawstart", f));
    (f.getGeometry() as Polygon).setCoordinates([ring]);
    ctrl.draw!.dispatchEvent(new DrawEvent("drawend", f));
    const total = map.getOverlays().getArray().find((o) => !(o.getElement() as HTMLElement).classList.contains("measure-segment-pill"))!;
    expect((total.getElement() as HTMLElement).textContent).toMatch(/km²$/);
    const inside = (f.getGeometry() as Polygon).getInteriorPoint().getCoordinates();
    expect(total.getPosition()![0]).toBeCloseTo(inside[0], 3);
    expect(texts()).toHaveLength(5); // total + 4 edges
  });

  it("MCTRL-6: cancel aborts only a sketch in progress; finish asks Draw to finish", () => {
    ctrl.start("distance", "metric");
    expect(ctrl.cancel()).toBe(false);
    const abort = vi.spyOn(ctrl.draw!, "abortDrawing");
    sketchLine([P(0, 0), P(1, 0)]);
    expect(ctrl.cancel()).toBe(true);
    expect(abort).toHaveBeenCalled();
    expect(ctrl.isSketching()).toBe(false);
    expect(texts()).toEqual([]);
    const fin = vi.spyOn(ctrl.draw!, "finishDrawing");
    ctrl.finish();
    expect(fin).not.toHaveBeenCalled(); // nothing to finish
    sketchLine([P(0, 0), P(1, 0)]);
    ctrl.finish();
    expect(fin).toHaveBeenCalledTimes(1);
  });

  it("MCTRL-7: stop removes the Draw and the sketch but keeps finished measurements", () => {
    ctrl.start("distance", "metric");
    const f = sketchLine([P(0, 0), P(1, 0)]);
    ctrl.draw!.dispatchEvent(new DrawEvent("drawend", f));
    sketchLine([P(0, 0), P(2, 0)]);
    ctrl.stop();
    expect(draws()).toHaveLength(0);
    expect(ctrl.draw).toBeNull();
    expect(ctrl.count()).toBe(1);
    expect(texts()).toHaveLength(2); // the finished one's total + segment
  });

  it("MCTRL-8: clear removes every measurement; dispose removes the layer too", () => {
    ctrl.start("distance", "metric");
    const f = sketchLine([P(0, 0), P(1, 0)]);
    ctrl.draw!.dispatchEvent(new DrawEvent("drawend", f));
    ctrl.clear();
    expect(ctrl.count()).toBe(0);
    expect(ctrl.layer.getSource()!.getFeatures()).toHaveLength(0);
    expect(texts()).toEqual([]);
    expect(onChange).toHaveBeenLastCalledWith(0);
    ctrl.dispose();
    expect(map.getLayers().getArray()).not.toContain(ctrl.layer);
    expect(draws()).toHaveLength(0);
  });

  it("MCTRL-9 (163-03): onReadout gives the card's total: the sketch while drawing, else the last finished", () => {
    const onReadout = vi.fn<(t: string) => void>();
    const c = new MeasureController(map, { onReadout });
    c.start("distance", "metric");
    const f = new Feature(new LineString([P(0, 0), P(1, 0)]));
    c.draw!.dispatchEvent(new DrawEvent("drawstart", f));
    expect(onReadout).toHaveBeenLastCalledWith("111.20 km");
    (f.getGeometry() as LineString).setCoordinates([P(0, 0), P(1, 0), P(1, 1)]);
    expect(onReadout).toHaveBeenLastCalledWith("222.39 km");
    c.draw!.dispatchEvent(new DrawEvent("drawend", f));
    expect(onReadout).toHaveBeenLastCalledWith("222.39 km");
    c.setUnits("imperial");
    expect(onReadout).toHaveBeenLastCalledWith("138.19 mi");
    const g = new Feature(new LineString([P(0, 0), P(0.5, 0)]));
    c.draw!.dispatchEvent(new DrawEvent("drawstart", g));
    expect(onReadout).toHaveBeenLastCalledWith("34.55 mi");
    c.cancel();
    expect(onReadout).toHaveBeenLastCalledWith("138.19 mi");
    c.clear();
    expect(onReadout).toHaveBeenLastCalledWith("");
  });
});
