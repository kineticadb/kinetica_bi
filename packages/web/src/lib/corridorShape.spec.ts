// Phase 171 (CORR-V26-02/03): pure corridor helpers (buffer outline, label, width parse). No OL.
import { describe, it, expect } from "vitest";
import {
  CORRIDOR_DEFAULT,
  buildCorridorShape,
  corridorBufferRing,
  corridorLengthM,
  corridorUnitFromLabel,
  formatCorridorLabel,
  corridorLineXY,
  corridorRingXY,
  type LonLat,
} from "./corridorShape";
import { parseRadiusInput } from "./radiusShape";
import { lonLatToMercator } from "@kinetica-bi/shared";

const M_PER_DEG = (6371008.8 * Math.PI) / 180;

/** Ray-cast point-in-polygon on a closed lon/lat ring (non-zero would match too; the test rings are simple). */
function inside(ring: LonLat[], p: LonLat): boolean {
  let c = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > p[1] !== yj > p[1] && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
}

/** Offset (east m, north m) from a lon/lat point. */
const off = (o: LonLat, eastM: number, northM: number): LonLat => [
  o[0] + eastM / (M_PER_DEG * Math.cos((o[1] * Math.PI) / 180)),
  o[1] + northM / M_PER_DEG,
];

function pairsOf(wkt: string): LonLat[] {
  const inner = wkt.replace(/^POLYGON\(\(/, "").replace(/\)\)$/, "");
  return inner.split(",").map((p) => {
    const [x, y] = p.trim().split(/\s+/).map(Number);
    return [x, y];
  });
}

describe("corridorShape — Phase 171", () => {
  const A: LonLat = [0, 0];
  const B: LonLat = [0.05, 0]; // ~5.56 km east along the equator

  it("CORR-LIB-1: the buffer contains points closer than the width and excludes farther ones (both sides)", () => {
    const ring = corridorBufferRing([A, B], 500);
    const mid: LonLat = [0.025, 0];
    expect(inside(ring, off(mid, 0, 400))).toBe(true);
    expect(inside(ring, off(mid, 0, -400))).toBe(true);
    expect(inside(ring, off(mid, 0, 600))).toBe(false);
    expect(inside(ring, off(mid, 0, -600))).toBe(false);
  });

  it("CORR-LIB-2: round caps — past each end within the width is in, a square-cap corner is out", () => {
    const ring = corridorBufferRing([A, B], 500);
    expect(inside(ring, off(B, 400, 0))).toBe(true);
    expect(inside(ring, off(B, 600, 0))).toBe(false);
    expect(inside(ring, off(A, -400, 0))).toBe(true);
    expect(inside(ring, off(A, -600, 0))).toBe(false);
    // 45° beyond the end: 450 m away is in; the square corner (480, 480) is ~679 m away -> out.
    expect(inside(ring, off(B, 318, 318))).toBe(true);
    expect(inside(ring, off(B, 480, 480))).toBe(false);
    expect(inside(ring, off(A, -480, -480))).toBe(false);
  });

  it("CORR-LIB-3: round joins — the outer corner of a 90° turn is rounded (no mitre spike)", () => {
    const C: LonLat = [0.05, 0.05];
    const ring = corridorBufferRing([A, B, C], 500);
    // Outer side of the turn at B is south-east.
    expect(inside(ring, off(B, 318, -318))).toBe(true); // 450 m from B
    expect(inside(ring, off(B, 450, -450))).toBe(false); // ~636 m from B; a mitre would include it
    // Both legs are buffered.
    expect(inside(ring, off([0.05, 0.025], 400, 0))).toBe(true);
    expect(inside(ring, off([0.05, 0.025], 600, 0))).toBe(false);
  });

  it("CORR-LIB-4: mid-latitude lines use metres, not degrees", () => {
    const P: LonLat = [10, 60];
    const Q: LonLat = [10.1, 60]; // ~5.6 km at 60°N
    const ring = corridorBufferRing([P, Q], 300);
    const mid: LonLat = [10.05, 60];
    expect(inside(ring, off(mid, 0, 250))).toBe(true);
    expect(inside(ring, off(mid, 0, 350))).toBe(false);
    expect(inside(ring, off(Q, 250, 0))).toBe(true);
    expect(inside(ring, off(Q, 350, 0))).toBe(false);
  });

  it("CORR-LIB-5: the ring is closed, smooth (≥ 8 segments per quarter circle) and written as POLYGON WKT", () => {
    const ring = corridorBufferRing([A, B], 500);
    expect(ring[0]).toEqual(ring[ring.length - 1]);
    // two semicircular caps × 16 segments, plus the two sides
    expect(ring.length).toBeGreaterThanOrEqual(33);
    const s = buildCorridorShape({ coords: [A, B], widthM: 500, unit: "m" })!;
    expect(s.wkt).toMatch(/^POLYGON\(\(-?\d/);
    expect(s.wkt.endsWith("))")).toBe(true);
    const pairs = pairsOf(s.wkt);
    expect(pairs[0]).toEqual(pairs[pairs.length - 1]);
    expect(pairs.every(([x, y]) => Number.isFinite(x) && Number.isFinite(y))).toBe(true);
  });

  it("CORR-LIB-6: buildCorridorShape -> type, corridor, label 'Corridor 500 m', measurement = line length", () => {
    const s = buildCorridorShape({ coords: [A, B], widthM: 500, unit: "m" })!;
    expect(s.type).toBe("corridor");
    expect(s.corridor).toEqual({ coords: [A, B], widthM: 500 });
    expect(s.label).toBe("Corridor 500 m");
    expect(s.measurement).toBe("5.6 km");
    expect(buildCorridorShape({ coords: [A, B], widthM: 2500, unit: "km" })!.label).toBe("Corridor 2.5 km");
    expect(formatCorridorLabel(12.5, "m")).toBe("Corridor 12.5 m");
  });

  it("CORR-LIB-7: wrapped longitudes are normalised; repeated points are dropped; < 2 distinct points -> null", () => {
    const s = buildCorridorShape({ coords: [[190, 1], [190, 1], [191, 1]], widthM: 100, unit: "m" })!;
    expect(s.corridor.coords).toEqual([[-170, 1], [-169, 1]]);
    expect(buildCorridorShape({ coords: [A, A], widthM: 100, unit: "m" })).toBeNull();
    expect(buildCorridorShape({ coords: [A], widthM: 100, unit: "m" })).toBeNull();
  });

  it("CORR-LIB-8: line length, unit-from-label and the 500 m default", () => {
    expect(corridorLengthM([A, B])).toBeCloseTo(0.05 * M_PER_DEG, 0);
    expect(corridorLengthM([A, B, [0.05, 0.05]])).toBeCloseTo(0.1 * M_PER_DEG, 0);
    expect(corridorUnitFromLabel("Corridor 2.5 km")).toBe("km");
    expect(corridorUnitFromLabel("Corridor 500 m")).toBe("m");
    expect(CORRIDOR_DEFAULT).toEqual({ value: 500, unit: "m" });
  });

  it("CORR-LIB-9: width parsing reuses the radius parser with 'width' wording and the same limits", () => {
    expect(parseRadiusInput("500", "m", "width")).toEqual({ ok: true, radiusM: 500, value: 500 });
    expect(parseRadiusInput("2", "km", "width")).toEqual({ ok: true, radiusM: 2000, value: 2 });
    const reason = (t: string, u: "m" | "km") => {
      const r = parseRadiusInput(t, u, "width");
      return r.ok ? null : r.reason;
    };
    expect(reason("", "m")).toBe("Enter a width.");
    expect(reason("0", "m")).toBe("The width must be more than 0.");
    expect(reason("0.5", "m")).toBe("The width must be at least 1 m.");
    expect(reason("1001", "km")).toBe("The width can be at most 1000 km.");
    // The radius wording is unchanged.
    const r = parseRadiusInput("0", "m");
    expect(r.ok ? null : r.reason).toBe("The radius must be more than 0.");
  });

  it("CORR-LIB-10: map-projection helpers match EPSG:3857 (line vertices and buffer ring)", () => {
    const line = corridorLineXY({ coords: [A, [10, 20]] });
    expect(line[0][0]).toBeCloseTo(0, 6);
    expect(line[0][1]).toBeCloseTo(0, 6);
    const [x, y] = lonLatToMercator(10, 20);
    expect(line[1][0]).toBeCloseTo(x, 6);
    expect(line[1][1]).toBeCloseTo(y, 6);
    const rings = corridorRingXY([A, B], 500);
    expect(rings).toHaveLength(1);
    expect(rings[0].length).toBe(corridorBufferRing([A, B], 500).length);
  });
});

// Live UAT 2026-12-16: the inner side of each bend drew a small reversed triangle (the two offset edges were
// joined straight across instead of meeting where they cross). The outline must be a simple ring.
describe("corridorShape — inner joins (live UAT)", () => {
  /** Proper crossing of segments p1p2 and p3p4 (shared endpoints / touching don't count). */
  function cross(p1: LonLat, p2: LonLat, p3: LonLat, p4: LonLat): boolean {
    const d = (a: LonLat, b: LonLat, c: LonLat) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    const d1 = d(p3, p4, p1), d2 = d(p3, p4, p2), d3 = d(p1, p2, p3), d4 = d(p1, p2, p4);
    return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
  }
  function selfCrossings(ring: LonLat[]): number {
    let n = 0;
    const m = ring.length - 1; // closed: last point == first
    for (let i = 0; i < m; i++) {
      for (let j = i + 2; j < m; j++) {
        if (i === 0 && j === m - 1) continue; // adjacent through the closing point
        if (cross(ring[i], ring[i + 1], ring[j], ring[j + 1])) n++;
      }
    }
    return n;
  }
  const A: LonLat = [-74.0, 40.72];
  const B = off(A, 2000, 0);

  it("CORR-JOIN-1: a left turn — simple ring, inner corner inside", () => {
    const C = off(B, 0, 2000);
    const ring = corridorBufferRing([A, B, C], 300);
    expect(selfCrossings(ring)).toBe(0);
    expect(inside(ring, off(B, -250, 250))).toBe(true); // inner side of the bend, within the width of both legs
    expect(inside(ring, off(B, -450, 450))).toBe(false);
  });

  it("CORR-JOIN-2: a right turn — simple ring, inner corner inside", () => {
    const C = off(B, 0, -2000);
    const ring = corridorBufferRing([A, B, C], 300);
    expect(selfCrossings(ring)).toBe(0);
    expect(inside(ring, off(B, -250, -250))).toBe(true);
  });

  it("CORR-JOIN-3: a zigzag with sharp bends both ways (the UAT shape) — simple ring", () => {
    const pts: LonLat[] = [A, off(A, 1500, 1500), off(A, 300, 2400), off(A, 1800, 3600), off(A, 900, 4800)];
    const ring = corridorBufferRing(pts, 150);
    expect(selfCrossings(ring)).toBe(0);
    // every vertex and segment midpoint still inside
    for (let i = 0; i < pts.length; i++) expect(inside(ring, pts[i])).toBe(true);
  });
});
