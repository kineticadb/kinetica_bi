import { describe, it, expect, vi, beforeEach } from "vitest";
import { useSpatialFilterStore, type Shape } from "./spatialFilterStore";

// Zustand reset shim auto-resets between tests via vi.mock("zustand") in src/test/setup.ts.
// No explicit beforeEach reset of the store is needed — the shim handles it.

describe("useSpatialFilterStore — Phase 27 (STORE-V15-01..03)", () => {
  let uuidCounter = 0;

  beforeEach(() => {
    uuidCounter = 0;
    vi.spyOn(globalThis.crypto, "randomUUID").mockImplementation(
      () => `uuid-${++uuidCounter}` as ReturnType<typeof crypto.randomUUID>,
    );
    vi.spyOn(Date, "now").mockReturnValue(12345);
  });

  // ---------- Canary: prove Zustand reset shim is active ----------

  it("C1: initial state — shapes [], spatialFilterVersion 0, shapeCounter 0", () => {
    expect(useSpatialFilterStore.getState().shapes).toEqual([]);
    expect(useSpatialFilterStore.getState().spatialFilterVersion).toBe(0);
    expect(useSpatialFilterStore.getState().shapeCounter).toBe(0);
  });

  it("C2: initial state again (proves shim resets between tests)", () => {
    expect(useSpatialFilterStore.getState().shapes).toEqual([]);
    expect(useSpatialFilterStore.getState().spatialFilterVersion).toBe(0);
    expect(useSpatialFilterStore.getState().shapeCounter).toBe(0);
  });

  // ---------- addShape ----------

  it("A1: addShape synthesizes id (crypto.randomUUID), label, addedAt; preserves type/wkt/measurement", () => {
    useSpatialFilterStore.getState().addShape({
      type: "bbox",
      wkt: "POLYGON((0 0, 1 0, 1 1, 0 1, 0 0))",
      measurement: "5km × 3km",
    });
    const shape = useSpatialFilterStore.getState().shapes[0];
    expect(shape.id).toBe("uuid-1");
    expect(shape.label).toBe("Bbox 1");
    expect(shape.addedAt).toBe(12345);
    expect(shape.type).toBe("bbox");
    expect(shape.wkt).toBe("POLYGON((0 0, 1 0, 1 1, 0 1, 0 0))");
    expect(shape.measurement).toBe("5km × 3km");
  });

  it("A2: addShape bumps spatialFilterVersion +1 and shapeCounter +1", () => {
    useSpatialFilterStore.getState().addShape({ type: "bbox", wkt: "W", measurement: "M" });
    expect(useSpatialFilterStore.getState().spatialFilterVersion).toBe(1);
    expect(useSpatialFilterStore.getState().shapeCounter).toBe(1);
  });

  it("A3: label capitalization for all three types — bbox→Bbox, lasso→Lasso, circle→Circle", () => {
    useSpatialFilterStore.getState().addShape({ type: "bbox", wkt: "W", measurement: "M" });
    expect(useSpatialFilterStore.getState().shapes[0].label).toBe("Bbox 1");
    useSpatialFilterStore.getState().reset();
    useSpatialFilterStore.getState().addShape({ type: "lasso", wkt: "W", measurement: "M" });
    expect(useSpatialFilterStore.getState().shapes[0].label).toBe("Lasso 1");
    useSpatialFilterStore.getState().reset();
    useSpatialFilterStore.getState().addShape({ type: "circle", wkt: "W", measurement: "M" });
    expect(useSpatialFilterStore.getState().shapes[0].label).toBe("Circle 1");
  });

  it("A4: N counter is session-wide global (Bbox 1, Circle 2, Lasso 3, Bbox 4 — NOT per-type)", () => {
    const s = useSpatialFilterStore.getState();
    s.addShape({ type: "bbox", wkt: "W", measurement: "M" });
    s.addShape({ type: "circle", wkt: "W", measurement: "M" });
    s.addShape({ type: "lasso", wkt: "W", measurement: "M" });
    s.addShape({ type: "bbox", wkt: "W", measurement: "M" });
    const labels = useSpatialFilterStore.getState().shapes.map((sh) => sh.label);
    expect(labels).toEqual(["Bbox 1", "Circle 2", "Lasso 3", "Bbox 4"]);
    expect(useSpatialFilterStore.getState().shapeCounter).toBe(4);
  });

  // ---------- removeShape ----------

  it("R1: removeShape(existing) drops the shape and bumps spatialFilterVersion +1", () => {
    const s = useSpatialFilterStore.getState();
    s.addShape({ type: "bbox", wkt: "W1", measurement: "M1" });
    s.addShape({ type: "circle", wkt: "W2", measurement: "M2" });
    const firstId = useSpatialFilterStore.getState().shapes[0].id;
    useSpatialFilterStore.getState().removeShape(firstId);
    const after = useSpatialFilterStore.getState();
    expect(after.shapes.length).toBe(1);
    expect(after.shapes[0].label).toBe("Circle 2");
    expect(after.spatialFilterVersion).toBe(3); // 2 adds + 1 remove
  });

  it("R2: removeShape(non-existent) is a strict no-op (no version bump, shapes reference preserved)", () => {
    useSpatialFilterStore.getState().addShape({ type: "bbox", wkt: "W", measurement: "M" });
    const before = useSpatialFilterStore.getState();
    const beforeShapesRef = before.shapes;
    const beforeVersion = before.spatialFilterVersion;
    useSpatialFilterStore.getState().removeShape("nonexistent-id-zzz");
    const after = useSpatialFilterStore.getState();
    expect(after.shapes).toBe(beforeShapesRef); // reference identity preserved
    expect(after.spatialFilterVersion).toBe(beforeVersion);
    expect(after.shapeCounter).toBe(1);
  });

  it("R3: post-removal counter is monotonic — no recycling (Bbox 1, Bbox 2, remove first, addShape → Bbox 3)", () => {
    const s = useSpatialFilterStore.getState();
    s.addShape({ type: "bbox", wkt: "W1", measurement: "M1" });
    s.addShape({ type: "bbox", wkt: "W2", measurement: "M2" });
    const firstId = useSpatialFilterStore.getState().shapes[0].id;
    useSpatialFilterStore.getState().removeShape(firstId);
    useSpatialFilterStore.getState().addShape({ type: "bbox", wkt: "W3", measurement: "M3" });
    const labels = useSpatialFilterStore.getState().shapes.map((sh) => sh.label);
    expect(labels).toEqual(["Bbox 2", "Bbox 3"]); // NOT ["Bbox 2", "Bbox 2"] — counter never recycles
    expect(useSpatialFilterStore.getState().shapeCounter).toBe(3);
  });

  // ---------- clearAll ----------

  it("CL1: clearAll with shapes empties array, resets shapeCounter to 0, bumps spatialFilterVersion +1", () => {
    const s = useSpatialFilterStore.getState();
    s.addShape({ type: "bbox", wkt: "W1", measurement: "M1" });
    s.addShape({ type: "circle", wkt: "W2", measurement: "M2" });
    useSpatialFilterStore.getState().clearAll();
    const after = useSpatialFilterStore.getState();
    expect(after.shapes).toEqual([]);
    expect(after.shapeCounter).toBe(0);
    expect(after.spatialFilterVersion).toBe(3); // 2 adds + 1 clearAll
  });

  it("CL2: clearAll when empty is a strict no-op (no version bump, shapes reference preserved)", () => {
    const before = useSpatialFilterStore.getState();
    const beforeShapesRef = before.shapes;
    useSpatialFilterStore.getState().clearAll();
    const after = useSpatialFilterStore.getState();
    expect(after.shapes).toBe(beforeShapesRef);
    expect(after.spatialFilterVersion).toBe(0);
    expect(after.shapeCounter).toBe(0);
  });

  it("CL3: post-clearAll counter resets — next addShape produces {Type} 1", () => {
    const s = useSpatialFilterStore.getState();
    s.addShape({ type: "bbox", wkt: "W", measurement: "M" });
    useSpatialFilterStore.getState().clearAll();
    useSpatialFilterStore.getState().addShape({ type: "bbox", wkt: "W2", measurement: "M2" });
    const after = useSpatialFilterStore.getState();
    expect(after.shapes[0].label).toBe("Bbox 1");
    expect(after.shapeCounter).toBe(1);
  });

  // ---------- reset ----------

  it("RS1: reset zeroes shapes, spatialFilterVersion, and shapeCounter", () => {
    const s = useSpatialFilterStore.getState();
    s.addShape({ type: "bbox", wkt: "W", measurement: "M" });
    s.addShape({ type: "circle", wkt: "W", measurement: "M" });
    useSpatialFilterStore.getState().reset();
    const after = useSpatialFilterStore.getState();
    expect(after.shapes).toEqual([]);
    expect(after.spatialFilterVersion).toBe(0);
    expect(after.shapeCounter).toBe(0);
  });

  // ---------- structural ----------

  it("K1: state keys are exactly { shapes, spatialFilterVersion, shapeCounter, addShape, removeShape, updateShape, clearAll, reset }", () => {
    const keys = Object.keys(useSpatialFilterStore.getState()).sort();
    expect(keys).toEqual(
      [
        "addShape", "clearAll", "removeShape", "reset", "shapeCounter", "shapes", "spatialFilterVersion",
        "updateShape", // Phase 161
      ].sort(),
    );
  });

  it("K2 (compile-time): Shape type requires all six fields", () => {
    const ok: Shape = {
      id: "x",
      type: "bbox",
      wkt: "POLYGON(())",
      label: "Bbox 1",
      measurement: "5km × 3km",
      addedAt: 12345,
    };
    expect(ok.id).toBeTypeOf("string");
    // @ts-expect-error — addedAt missing from this assignment
    const bad: Shape = {
      id: "x", type: "bbox", wkt: "P", label: "L", measurement: "M",
    };
    void bad;
  });

  // ---------- Phase 158: radius shapes ----------

  it("RAD-STORE-4: a radius addShape keeps its own label and circle", () => {
    useSpatialFilterStore.getState().addShape({
      type: "radius",
      wkt: "W",
      measurement: "500 m",
      label: "Within 500 m of 1.0000, 2.0000",
      circle: { lon: 2, lat: 1, radiusM: 500 },
    } as Parameters<ReturnType<typeof useSpatialFilterStore.getState>["addShape"]>[0]);
    const st = useSpatialFilterStore.getState();
    const shape = st.shapes[0] as Shape & { circle?: unknown };
    expect(shape.type).toBe("radius");
    expect(shape.label).toBe("Within 500 m of 1.0000, 2.0000");
    expect(shape.circle).toEqual({ lon: 2, lat: 1, radiusM: 500 });
    expect(st.spatialFilterVersion).toBe(1);
    expect(st.shapeCounter).toBe(1);
  });

  it("RAD-STORE-5: the counter is shared; a bbox after a radius is 'Bbox 2' with no circle key", () => {
    const s = useSpatialFilterStore.getState();
    s.addShape({
      type: "radius",
      wkt: "W",
      measurement: "500 m",
      label: "Within 500 m of 1.0000, 2.0000",
      circle: { lon: 2, lat: 1, radiusM: 500 },
    } as Parameters<typeof s.addShape>[0]);
    s.addShape({ type: "bbox", wkt: "W2", measurement: "M" });
    const bbox = useSpatialFilterStore.getState().shapes[1];
    expect(bbox.label).toBe("Bbox 2");
    expect("circle" in bbox).toBe(false);
  });
});

describe("updateShape — Phase 161 (EDIT-V24-02..07)", () => {
  function addBboxAndRadius() {
    const s = useSpatialFilterStore.getState();
    s.addShape({ type: "bbox", wkt: "POLYGON((0 0,1 0,1 1,0 1,0 0))", measurement: "5 m × 5 m" });
    s.addShape({
      type: "radius",
      wkt: "POLYGON((9 9,10 9,10 10,9 9))",
      measurement: "500 m",
      label: "Within 500 m of 40.7580, -73.9855",
      circle: { lon: -73.9855, lat: 40.758, radiusM: 500 },
    });
    const [bbox, radius] = useSpatialFilterStore.getState().shapes;
    return { bbox, radius };
  }

  it("EDIT-ST-1: updates wkt/measurement in place; id, type, label, addedAt, position kept; +1 version", () => {
    const { bbox, radius } = addBboxAndRadius();
    const before = useSpatialFilterStore.getState();
    useSpatialFilterStore
      .getState()
      .updateShape(bbox.id, { wkt: "POLYGON((1 1,2 1,2 2,1 2,1 1))", measurement: "9 m × 9 m" });
    const after = useSpatialFilterStore.getState();
    const edited = after.shapes[0];
    expect(edited.wkt).toBe("POLYGON((1 1,2 1,2 2,1 2,1 1))");
    expect(edited.measurement).toBe("9 m × 9 m");
    expect(edited.id).toBe(bbox.id);
    expect(edited.type).toBe("bbox");
    expect(edited.label).toBe("Bbox 1");
    expect(edited.addedAt).toBe(bbox.addedAt);
    expect(after.shapes[1]).toBe(radius);
    expect(after.shapes).toHaveLength(2);
    expect(after.spatialFilterVersion).toBe(before.spatialFilterVersion + 1);
    expect(after.shapeCounter).toBe(before.shapeCounter);
  });

  it("EDIT-ST-2: fields the store does not know about (e.g. drawnOnWidgetId) survive an edit", () => {
    const { bbox } = addBboxAndRadius();
    const withExtra = { ...bbox, drawnOnWidgetId: 281 } as Shape;
    useSpatialFilterStore.setState({
      shapes: [withExtra, ...useSpatialFilterStore.getState().shapes.slice(1)],
    });
    useSpatialFilterStore.getState().updateShape(bbox.id, { wkt: "W2" });
    const edited = useSpatialFilterStore.getState().shapes[0] as Shape & { drawnOnWidgetId?: number };
    expect(edited.wkt).toBe("W2");
    expect(edited.drawnOnWidgetId).toBe(281);
  });

  it("EDIT-ST-3: a patch cannot change id, type or addedAt", () => {
    const { bbox } = addBboxAndRadius();
    useSpatialFilterStore
      .getState()
      .updateShape(bbox.id, { wkt: "W2", id: "x", type: "lasso", addedAt: 1 } as never);
    const edited = useSpatialFilterStore.getState().shapes[0];
    expect(edited.wkt).toBe("W2");
    expect(edited.id).toBe(bbox.id);
    expect(edited.type).toBe("bbox");
    expect(edited.addedAt).toBe(bbox.addedAt);
  });

  it("EDIT-ST-4: a radius edit applies wkt, measurement, label and circle; bboxes keep no circle key", () => {
    const { radius } = addBboxAndRadius();
    useSpatialFilterStore.getState().updateShape(radius.id, {
      wkt: "POLYGON((8 8,9 8,9 9,8 8))",
      measurement: "750 m",
      label: "Within 750 m of 40.7580, -73.9855",
      circle: { lon: -73.9855, lat: 40.758, radiusM: 750 },
    });
    const [bbox, edited] = useSpatialFilterStore.getState().shapes;
    expect(edited.wkt).toBe("POLYGON((8 8,9 8,9 9,8 8))");
    expect(edited.measurement).toBe("750 m");
    expect(edited.label).toBe("Within 750 m of 40.7580, -73.9855");
    expect(edited.circle).toEqual({ lon: -73.9855, lat: 40.758, radiusM: 750 });
    expect(edited.id).toBe(radius.id);
    expect("circle" in bbox).toBe(false);
  });

  it("EDIT-ST-5: unknown id and an unchanged patch are strict no-ops (same state reference)", () => {
    const { bbox, radius } = addBboxAndRadius();
    const s0 = useSpatialFilterStore.getState();
    s0.updateShape("nope", { wkt: "W9" });
    expect(useSpatialFilterStore.getState()).toBe(s0);
    s0.updateShape(bbox.id, { wkt: bbox.wkt, measurement: bbox.measurement });
    expect(useSpatialFilterStore.getState()).toBe(s0);
    s0.updateShape(radius.id, {
      label: radius.label,
      circle: { lon: -73.9855, lat: 40.758, radiusM: 500 },
    });
    expect(useSpatialFilterStore.getState()).toBe(s0);
    expect(useSpatialFilterStore.getState().spatialFilterVersion).toBe(s0.spatialFilterVersion);
  });

  it("EDIT-ST-6: exactly one version bump per changing call", () => {
    const { bbox } = addBboxAndRadius();
    const v0 = useSpatialFilterStore.getState().spatialFilterVersion;
    expect(useSpatialFilterStore.getState().spatialFilterVersion).toBe(v0);
    const s = useSpatialFilterStore.getState();
    s.updateShape(bbox.id, { wkt: "A" });
    s.updateShape(bbox.id, { wkt: "B" });
    s.updateShape(bbox.id, { wkt: "C" });
    expect(useSpatialFilterStore.getState().spatialFilterVersion).toBe(v0 + 3);
  });
});

describe("Phase 166 H3SF: hexagon shapes", () => {
  it("H3SF-1: an h3 shape is labelled Hexagon N and keeps its layer/cell tag", () => {
    useSpatialFilterStore.getState().addShape({
      type: "h3",
      wkt: "POLYGON((0 0, 1 0, 1 1, 0 0))",
      measurement: "12 rows",
      h3: { layerId: 7, cell: "608533827635118079" },
    });
    const s = useSpatialFilterStore.getState().shapes[0];
    expect(s.type).toBe("h3");
    expect(s.label).toMatch(/^Hexagon \d+$/);
    expect(s.h3).toEqual({ layerId: 7, cell: "608533827635118079" });
  });

  it("H3SF-2: non-h3 shapes keep the pre-166 key set (no h3 key)", () => {
    useSpatialFilterStore.getState().addShape({ type: "lasso", wkt: "POLYGON((0 0, 1 0, 1 1, 0 0))", measurement: "1 km²" });
    expect("h3" in useSpatialFilterStore.getState().shapes[0]).toBe(false);
  });
});

describe("Phase 167 BNDSF: boundary shapes", () => {
  it("BNDSF-1: a boundary shape keeps its own label, the polygon ref and its layer id", () => {
    useSpatialFilterStore.getState().addShape({
      type: "boundary",
      wkt: "POLYGON((0 0, 1 0, 1 1, 0 0))",
      measurement: "490,217 rows",
      label: "New York",
      boundary: { tableId: 9, wktColumn: "WKT", keyColumn: "NAME", key: "New York" },
      boundaryLayerId: 4,
    });
    const s = useSpatialFilterStore.getState().shapes[0];
    expect(s.type).toBe("boundary");
    expect(s.label).toBe("New York");
    expect(s.boundary).toEqual({ tableId: 9, wktColumn: "WKT", keyColumn: "NAME", key: "New York" });
    expect(s.boundaryLayerId).toBe(4);
  });

  it("BNDSF-2: other shapes keep the pre-167 key set", () => {
    useSpatialFilterStore.getState().addShape({ type: "lasso", wkt: "POLYGON((0 0, 1 0, 1 1, 0 0))", measurement: "1 km²" });
    const s = useSpatialFilterStore.getState().shapes[0];
    expect("boundary" in s).toBe(false);
    expect("boundaryLayerId" in s).toBe(false);
  });
});

describe("corridor shapes — Phase 171 (CORR-V26-03/04)", () => {
  const line = (): [number, number][] => [[-74.006, 40.7128], [-73.9855, 40.758]];
  function addCorridor() {
    useSpatialFilterStore.getState().addShape({
      type: "corridor",
      wkt: "POLYGON((0 0,1 0,1 1,0 0))",
      measurement: "5.4 km",
      label: "Corridor 500 m",
      corridor: { coords: line(), widthM: 500 },
    });
    return useSpatialFilterStore.getState().shapes[0];
  }

  it("CORR-STORE-1: addShape keeps the corridor and its own label; other shapes get no corridor key", () => {
    const k = addCorridor();
    expect(k.type).toBe("corridor");
    expect(k.label).toBe("Corridor 500 m");
    expect(k.corridor).toEqual({ coords: line(), widthM: 500 });
    useSpatialFilterStore.getState().addShape({ type: "bbox", wkt: "W", measurement: "M" });
    const bbox = useSpatialFilterStore.getState().shapes[1];
    expect(bbox.label).toBe("Bbox 2");
    expect("corridor" in bbox).toBe(false);
  });

  it("CORR-STORE-2: updateShape patches the corridor in place; an equal corridor (new object) is a no-op", () => {
    const k = addCorridor();
    const v0 = useSpatialFilterStore.getState().spatialFilterVersion;
    useSpatialFilterStore.getState().updateShape(k.id, { corridor: { coords: line(), widthM: 500 } });
    expect(useSpatialFilterStore.getState().spatialFilterVersion).toBe(v0);

    useSpatialFilterStore.getState().updateShape(k.id, {
      corridor: { coords: line(), widthM: 1000 },
      label: "Corridor 1 km",
      wkt: "POLYGON((0 0,2 0,2 2,0 0))",
    });
    const after = useSpatialFilterStore.getState();
    expect(after.spatialFilterVersion).toBe(v0 + 1);
    expect(after.shapes[0].id).toBe(k.id);
    expect(after.shapes[0].corridor).toEqual({ coords: line(), widthM: 1000 });
    expect(after.shapes[0].label).toBe("Corridor 1 km");

    const moved: [number, number][] = [[-74.006, 40.7128], [-73.9, 40.8]];
    useSpatialFilterStore.getState().updateShape(k.id, { corridor: { coords: moved, widthM: 1000 } });
    expect(useSpatialFilterStore.getState().spatialFilterVersion).toBe(v0 + 2);
    expect(useSpatialFilterStore.getState().shapes[0].corridor?.coords).toEqual(moved);
  });
});
