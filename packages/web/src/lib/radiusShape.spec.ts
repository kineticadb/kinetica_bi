// Phase 158 (RADIUS-V23-02/05/08/10): pure radius-circle helpers. Real OL geometry, no mocks.
import { describe, it, expect, vi, onTestFinished } from "vitest";
import { colord } from "colord";
import {
  parseRadiusInput,
  formatRadiusValue,
  formatRadiusLabel,
  buildRadiusShape,
  normalizeLon,
  shapeChipText,
  readShapeColors,
} from "./radiusShape";

const R = 6371008.8;
function haversine(lon1: number, lat1: number, lon2: number, lat2: number): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

function pairsOf(wkt: string): [number, number][] {
  const inner = wkt.replace(/^POLYGON\(\(/, "").replace(/\)\)$/, "");
  return inner.split(",").map((p) => {
    const [x, y] = p.trim().split(/\s+/).map(Number);
    return [x, y];
  });
}

describe("radiusShape — Phase 158", () => {
  it("RAD-LIB-1: parseRadiusInput accepts metres, km, padded and decimal input", () => {
    expect(parseRadiusInput("500", "m")).toEqual({ ok: true, radiusM: 500, value: 500 });
    expect(parseRadiusInput("2.5", "km")).toEqual({ ok: true, radiusM: 2500, value: 2.5 });
    expect(parseRadiusInput(" 12.5 ", "m")).toEqual({ ok: true, radiusM: 12.5, value: 12.5 });
    expect(parseRadiusInput("1000", "km")).toEqual({ ok: true, radiusM: 1_000_000, value: 1000 });
  });

  it("RAD-LIB-2: parseRadiusInput rejects bad input with the exact reason", () => {
    const reason = (t: string, u: "m" | "km") => {
      const r = parseRadiusInput(t, u);
      return r.ok ? null : r.reason;
    };
    expect(reason("", "m")).toBe("Enter a radius.");
    expect(reason("   ", "m")).toBe("Enter a radius.");
    expect(reason("abc", "m")).toBe("Enter a number, e.g. 500.");
    expect(reason("5x", "m")).toBe("Enter a number, e.g. 500.");
    expect(reason("2,5", "km")).toBe("Enter a number, e.g. 500.");
    expect(reason("0", "m")).toBe("The radius must be more than 0.");
    expect(reason("-5", "m")).toBe("The radius must be more than 0.");
    expect(reason("0.5", "m")).toBe("The radius must be at least 1 m.");
    expect(reason("1000.001", "km")).toBe("The radius can be at most 1000 km.");
    expect(reason("1000001", "m")).toBe("The radius can be at most 1000 km.");
  });

  it("RAD-LIB-3: formatRadiusValue in m (1 dp) and km (up to 3 dp), trailing zeros dropped", () => {
    expect(formatRadiusValue(500, "m")).toBe("500 m");
    expect(formatRadiusValue(12.5, "m")).toBe("12.5 m");
    expect(formatRadiusValue(2500, "km")).toBe("2.5 km");
    expect(formatRadiusValue(1_000_000, "km")).toBe("1000 km");
    expect(formatRadiusValue(1234.5678, "km")).toBe("1.235 km");
  });

  it("RAD-LIB-4: formatRadiusLabel reads 'Within <r> of <lat>, <lon>' at 4 decimals", () => {
    expect(formatRadiusLabel({ lon: -74.006, lat: 40.7128, radiusM: 500 }, "m")).toBe(
      "Within 500 m of 40.7128, -74.0060",
    );
    expect(formatRadiusLabel({ lon: 13.405, lat: 52.52, radiusM: 2500 }, "km")).toBe(
      "Within 2.5 km of 52.5200, 13.4050",
    );
  });

  it("RAD-LIB-5: buildRadiusShape returns a 64-gon geodesic polygon with the circle and label", () => {
    const s = buildRadiusShape({ lon: -74.006, lat: 40.7128, radiusM: 500, unit: "m" });
    expect(s.type).toBe("radius");
    expect(s.circle).toEqual({ lon: -74.006, lat: 40.7128, radiusM: 500 });
    expect(s.measurement).toBe("500 m");
    expect(s.label).toBe("Within 500 m of 40.7128, -74.0060");
    expect(s.wkt.startsWith("POLYGON((")).toBe(true);
    const pairs = pairsOf(s.wkt);
    expect(pairs).toHaveLength(65);
    for (const [x, y] of pairs) {
      expect(Math.abs(haversine(-74.006, 40.7128, x, y) - 500)).toBeLessThan(0.5);
    }
  });

  it("RAD-LIB-6: normalizeLon wraps into [-180, 180]; buildRadiusShape normalises its centre", () => {
    expect(normalizeLon(190)).toBe(-170);
    expect(normalizeLon(-190)).toBe(170);
    expect(normalizeLon(180)).toBe(180);
    expect(normalizeLon(-74)).toBe(-74);
    const s = buildRadiusShape({ lon: 286, lat: 40.7128, radiusM: 500, unit: "m" });
    expect(s.circle.lon).toBeCloseTo(-74, 9);
  });

  it("RAD-LIB-7: shapeChipText shows a radius label alone and other shapes with (measurement)", () => {
    expect(
      shapeChipText({
        label: "Within 500 m of 40.7128, -74.0060",
        measurement: "500 m",
        circle: { lon: -74.006, lat: 40.7128, radiusM: 500 },
      }),
    ).toBe("Within 500 m of 40.7128, -74.0060");
    expect(shapeChipText({ label: "Bbox 1", measurement: "5 km × 3 km" })).toBe("Bbox 1 (5 km × 3 km)");
  });

  it("BOP-2: shapeChipText shows the label alone when the measurement repeats it (outline-only boundary)", () => {
    expect(shapeChipText({ label: "Brooklyn", measurement: "Brooklyn" })).toBe("Brooklyn");
    expect(shapeChipText({ label: "Brooklyn", measurement: "1,204 rows" })).toBe("Brooklyn (1,204 rows)");
  });

  // Phase 158-06 (operator review): ONE palette for every drawn shape, from --accent-2.
  it("R6-COLORS: readShapeColors reads --accent-2 (stroke, 10% / 25% fill) and a --bg edge", () => {
    const el = document.createElement("div");
    el.style.setProperty("--accent-2", "#123456");
    el.style.setProperty("--accent", "#abcdef");
    el.style.setProperty("--bg", "#0a0a12");
    const c = readShapeColors(el);
    expect(colord(c.stroke).toHex()).toBe("#123456");
    expect(colord(c.fill).alpha()).toBeCloseTo(0.1, 2);
    expect(colord(c.fill).alpha(1).toHex()).toBe("#123456");
    expect(colord(c.fillSelected).alpha()).toBeCloseTo(0.25, 2);
    expect(colord(c.fillSelected).alpha(1).toHex()).toBe("#123456");
    expect(colord(c.edge).toHex()).toBe("#0a0a12");

    // Light theme bg -> light edge.
    el.style.setProperty("--bg", "#eceaf3");
    expect(colord(readShapeColors(el).edge).toHex()).toBe("#eceaf3");
  });

  it("R6-COLORS-FALLBACK: empty --accent-2 falls back to --accent, then to the AI accent", () => {
    // The test setup stubs computed tokens (incl. --accent-2); blank them so only inline values count.
    const spy = vi
      .spyOn(globalThis, "getComputedStyle")
      .mockReturnValue({ getPropertyValue: () => "" } as unknown as CSSStyleDeclaration);
    onTestFinished(() => spy.mockRestore());
    const el = document.createElement("div");
    el.style.setProperty("--accent-2", "");
    el.style.setProperty("--accent", "#654321");
    expect(colord(readShapeColors(el).stroke).toHex()).toBe("#654321");

    const bare = document.createElement("div");
    let fb: ReturnType<typeof readShapeColors> | undefined;
    expect(() => {
      fb = readShapeColors(bare);
    }).not.toThrow();
    expect(colord(fb!.stroke).toHex()).toBe("#7f40ed");
    expect(colord(fb!.fill).alpha()).toBeCloseTo(0.1, 2);
    expect(colord(fb!.edge).isValid()).toBe(true);
  });
});
