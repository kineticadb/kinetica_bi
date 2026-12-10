// Phase 163 (MEASURE-01..04): pure measure helpers. Real OL geometry + ol/sphere, no mocks.
import { describe, it, expect } from "vitest";
import { fromLonLat } from "ol/proj";
import LineString from "ol/geom/LineString";
import Polygon from "ol/geom/Polygon";
import { getArea } from "ol/sphere";
import { formatArea } from "./shapeDraw";
import {
  formatMeasureLength,
  formatMeasureArea,
  segmentsOf,
  measureSketch,
} from "./measureTool";

const P = (lon: number, lat: number) => fromLonLat([lon, lat]) as [number, number];

describe("measureTool formatting (163)", () => {
  it("MEAS-1: metric length: whole m under 1 km, 2 decimals in km under 1,000 km, then whole km", () => {
    expect(formatMeasureLength(0.4, "metric")).toBe("0 m");
    expect(formatMeasureLength(999.4, "metric")).toBe("999 m");
    expect(formatMeasureLength(999.6, "metric")).toBe("1.00 km");
    expect(formatMeasureLength(1234, "metric")).toBe("1.23 km");
    expect(formatMeasureLength(99_994, "metric")).toBe("99.99 km");
    expect(formatMeasureLength(99_996, "metric")).toBe("100.00 km");
    expect(formatMeasureLength(999_996, "metric")).toBe("1,000 km");
    expect(formatMeasureLength(1_234_567, "metric")).toBe("1,235 km");
  });

  it("MEAS-2: imperial length: ft under 0.1 mi, 2 decimals in mi under 1,000 mi, then whole mi", () => {
    expect(formatMeasureLength(10, "imperial")).toBe("33 ft");
    expect(formatMeasureLength(160, "imperial")).toBe("525 ft");
    expect(formatMeasureLength(161, "imperial")).toBe("0.10 mi");
    expect(formatMeasureLength(1609.344, "imperial")).toBe("1.00 mi");
    expect(formatMeasureLength(200_000, "imperial")).toBe("124.27 mi");
    expect(formatMeasureLength(3_000_000, "imperial")).toBe("1,864 mi");
  });

  it("MEAS-3: metric area is the shape pill's formatArea; imperial is ft² / acres / mi²", () => {
    for (const a of [12, 8450, 99_999.6, 340_000, 1_200_000, 1_234_567_890]) {
      expect(formatMeasureArea(a, "metric")).toBe(formatArea(a));
    }
    expect(formatMeasureArea(100, "imperial")).toBe("1,076 ft²");
    expect(formatMeasureArea(4046, "imperial")).toBe("43,551 ft²");
    expect(formatMeasureArea(4046.8564224, "imperial")).toBe("1.00 acres");
    expect(formatMeasureArea(20_000, "imperial")).toBe("4.94 acres");
    expect(formatMeasureArea(1_000_000, "imperial")).toBe("247 acres");
    expect(formatMeasureArea(2_589_988.110336, "imperial")).toBe("1.00 mi²");
    expect(formatMeasureArea(100_000_000, "imperial")).toBe("39 mi²");
  });
});

describe("measureTool geometry (163)", () => {
  it("MEAS-4: segmentsOf gives the geodesic length and the midpoint of each non-empty segment", () => {
    const segs = segmentsOf([P(0, 0), P(1, 0), P(1, 0), P(1, 1)]);
    expect(segs).toHaveLength(2); // the repeated point is skipped
    expect(segs[0].lengthM).toBeCloseTo(111_195, -1);
    expect(segs[1].lengthM).toBeCloseTo(111_195, -1);
    const mid = P(0.5, 0);
    expect(segs[0].mid[0]).toBeCloseTo(mid[0], 3);
    expect(segs[0].mid[1]).toBeCloseTo(mid[1], 3);
  });

  it("MEAS-5: a distance sketch: total at the last point (the cursor), one label per segment", () => {
    const line = new LineString([P(0, 0), P(1, 0), P(1, 1)]);
    const m = measureSketch("distance", line, "metric", false);
    expect(m.total).toBe("222.39 km");
    expect(m.totalAt).toEqual(P(1, 1));
    expect(m.segments.map((s) => s.text)).toEqual(["111.20 km", "111.20 km"]);
    expect(measureSketch("distance", line, "imperial", true).total).toBe("138.19 mi");
  });

  it("MEAS-6: an area sketch: area total at the cursor while drawing, at the interior once finished", () => {
    const ring = [P(0, 0), P(1, 0), P(1, 1), P(0, 1), P(0, 0)];
    const poly = new Polygon([ring]);
    const want = formatMeasureArea(getArea(poly, { projection: "EPSG:3857" }), "metric");
    const drawing = measureSketch("area", poly, "metric", false);
    expect(drawing.total).toBe(want);
    expect(drawing.total).toMatch(/km²$/);
    expect(drawing.totalAt).toEqual(P(0, 1)); // last point before the closing one = the cursor
    expect(drawing.segments).toHaveLength(4); // the closing edge counts
    const done = measureSketch("area", poly, "metric", true);
    const interior = poly.getInteriorPoint().getCoordinates();
    expect(done.totalAt[0]).toBeCloseTo(interior[0], 3);
    expect(done.totalAt[1]).toBeCloseTo(interior[1], 3);
  });

  it("MEAS-7: an area sketch with fewer than 3 distinct points has no total yet", () => {
    const early = new Polygon([[P(0, 0), P(1, 0), P(0, 0)]]);
    const m = measureSketch("area", early, "metric", false);
    expect(m.total).toBe("");
    expect(m.segments.length).toBeGreaterThan(0);
  });
});
