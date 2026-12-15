import { describe, it, expect } from "vitest";
import {
  buildSpatialOrBlock,
  composeWhereClause,
  SpatialFilterWkbDeferredError,
  type SpatialFilter,
  type SpatialTarget,
} from "../src/lib/spatialWhereClause";
import type { ActiveFilter } from "../src/lib/whereClause";

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const latlonTarget: SpatialTarget = {
  tableId: 1,
  spatialMode: "latlon",
  lonCol: "lon",
  latCol: "lat",
};
const wktTarget: SpatialTarget = {
  tableId: 1,
  spatialMode: "wkt",
  spatialCol: "geom",
};
const wkbTarget: SpatialTarget = {
  tableId: 1,
  spatialMode: "wkb",
  spatialCol: "geom",
};
const s1: SpatialFilter = { id: "s1", wkt: "w1" };
const s2: SpatialFilter = { id: "s2", wkt: "w2" };
const s3: SpatialFilter = { id: "s3", wkt: "w3" };
const colFilter: ActiveFilter = {
  column: "zone",
  value: "East Village",
  dataType: "string",
  addedAt: 0,
};

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("buildSpatialOrBlock — V15-P-07 paren correctness", () => {
  it("returns empty string for zero shapes", () => {
    expect(buildSpatialOrBlock([], latlonTarget)).toBe("");
  });

  it("single shape wraps in outer parens (V15-P-07 invariant — single-shape bug is invisible)", () => {
    expect(buildSpatialOrBlock([s1], latlonTarget)).toBe(
      "(STXY_WITHIN(lon, lat, ST_GEOMFROMTEXT('w1')) = 1)"
    );
  });

  it("two shapes: outer parens + single space around OR", () => {
    expect(buildSpatialOrBlock([s1, s2], latlonTarget)).toBe(
      "(STXY_WITHIN(lon, lat, ST_GEOMFROMTEXT('w1')) = 1 OR STXY_WITHIN(lon, lat, ST_GEOMFROMTEXT('w2')) = 1)"
    );
  });

  it("three shapes: two OR separators, outer parens", () => {
    expect(buildSpatialOrBlock([s1, s2, s3], latlonTarget)).toBe(
      "(STXY_WITHIN(lon, lat, ST_GEOMFROMTEXT('w1')) = 1 OR STXY_WITHIN(lon, lat, ST_GEOMFROMTEXT('w2')) = 1 OR STXY_WITHIN(lon, lat, ST_GEOMFROMTEXT('w3')) = 1)"
    );
  });

  it("wkt mode uses ST_INTERSECTS (NOT ST_WITHIN — 25-SPIKE-NOTES §3.2)", () => {
    expect(buildSpatialOrBlock([s1], wktTarget)).toBe(
      "(ST_INTERSECTS(geom, ST_GEOMFROMTEXT('w1')) = 1)"
    );
  });

  it("escapes single quotes in shape.wkt via SQL standard doubling", () => {
    const shape: SpatialFilter = { id: "s1", wkt: "O'Brien" };
    expect(buildSpatialOrBlock([shape], latlonTarget)).toBe(
      "(STXY_WITHIN(lon, lat, ST_GEOMFROMTEXT('O''Brien')) = 1)"
    );
  });

  it("wkb mode throws SpatialFilterWkbDeferredError (TD-V14-WKB-SPIKE)", () => {
    expect(() => buildSpatialOrBlock([s1], wkbTarget)).toThrow(SpatialFilterWkbDeferredError);
    expect(() => buildSpatialOrBlock([s1], wkbTarget)).toThrow("WKB mode deferred — TD-V14-WKB-SPIKE");
  });

  it("latlon target missing lonCol/latCol throws coherent Error", () => {
    const badTarget: SpatialTarget = { tableId: 1, spatialMode: "latlon" };
    expect(() => buildSpatialOrBlock([s1], badTarget)).toThrow(/lonCol/);
  });

  it("wkt target missing spatialCol throws coherent Error", () => {
    const badTarget: SpatialTarget = { tableId: 1, spatialMode: "wkt" };
    expect(() => buildSpatialOrBlock([s1], badTarget)).toThrow(/spatialCol/);
  });
});

describe("composeWhereClause — 4-case composition", () => {
  it("neither: empty filters + empty shapes returns 1=1", () => {
    expect(composeWhereClause([], [], null)).toBe("1=1");
  });

  it("column-only: returns col_AND_chain with NO extra wrapping", () => {
    expect(composeWhereClause([colFilter], [], null)).toBe("zone = 'East Village'");
  });

  it("spatial-only: returns (spatial_OR_chain) bare (already outer-parenthesized)", () => {
    expect(composeWhereClause([], [s1], latlonTarget)).toBe(
      "(STXY_WITHIN(lon, lat, ST_GEOMFROMTEXT('w1')) = 1)"
    );
  });

  it("combined (1 shape + 1 col): (spatial) AND (col) — col side wrapped in parens", () => {
    expect(composeWhereClause([colFilter], [s1], latlonTarget)).toBe(
      "(STXY_WITHIN(lon, lat, ST_GEOMFROMTEXT('w1')) = 1) AND (zone = 'East Village')"
    );
  });

  // LOAD-BEARING V15-P-07 regression — 2 shapes + 1 column filter.
  // This is the load-bearing assertion that locks out the single-shape-invisible
  // bug class. Do NOT weaken to .toContain or substring matching.
  it("V15-P-07 load-bearing: 2-shape + 1-col returns EXACT combined string", () => {
    expect(composeWhereClause([colFilter], [s1, s2], latlonTarget)).toBe(
      "(STXY_WITHIN(lon, lat, ST_GEOMFROMTEXT('w1')) = 1 OR STXY_WITHIN(lon, lat, ST_GEOMFROMTEXT('w2')) = 1) AND (zone = 'East Village')"
    );
  });

  it("zero shapes with target present is equivalent to column-only", () => {
    expect(composeWhereClause([colFilter], [], latlonTarget)).toBe("zone = 'East Village'");
  });

  it("zero shapes + zero filters + non-null target returns 1=1", () => {
    expect(composeWhereClause([], [], latlonTarget)).toBe("1=1");
  });
});

describe("composeWhereClause — wkb mode pass-through to builder", () => {
  it("wkb mode bubbles SpatialFilterWkbDeferredError from builder", () => {
    expect(() => composeWhereClause([], [s1], wkbTarget)).toThrow(SpatialFilterWkbDeferredError);
  });
});

// ─── Phase 158: radius circle → ST_DWITHIN ────────────────────────────────────

describe("buildSpatialOrBlock — radius circle (158)", () => {
  const c1: SpatialFilter = { id: "c1", wkt: "wc", circle: { lon: -74.006, lat: 40.7128, radiusM: 500 } };
  const LATLON_C1 = "ST_DWITHIN(ST_MAKEPOINT(lon, lat), ST_MAKEPOINT(-74.0060000, 40.7128000), 500.000, 1) = 1";
  const POLY_LATLON_WC = "(STXY_WITHIN(lon, lat, ST_GEOMFROMTEXT('wc')) = 1)";

  it("RAD-SQL-1: latlon single circle -> ST_DWITHIN on ST_MAKEPOINT(lon, lat)", () => {
    expect(buildSpatialOrBlock([c1], latlonTarget)).toBe(`(${LATLON_C1})`);
  });

  it("RAD-SQL-2: wkt single circle -> ST_DWITHIN on the geometry column", () => {
    expect(buildSpatialOrBlock([c1], wktTarget)).toBe(
      "(ST_DWITHIN(geom, ST_MAKEPOINT(-74.0060000, 40.7128000), 500.000, 1) = 1)"
    );
  });

  it("RAD-SQL-3: a polygon and a circle OR together inside the outer parens", () => {
    expect(buildSpatialOrBlock([s1, c1], latlonTarget)).toBe(
      `(STXY_WITHIN(lon, lat, ST_GEOMFROMTEXT('w1')) = 1 OR ${LATLON_C1})`
    );
  });

  it("RAD-SQL-4: circle + column filter compose as (spatial) AND (col)", () => {
    expect(composeWhereClause([colFilter], [c1], latlonTarget)).toBe(
      `(${LATLON_C1}) AND (zone = 'East Village')`
    );
  });

  it("RAD-SQL-5: a string smuggled into the circle never reaches the SQL (polygon fallback)", () => {
    const evil = {
      id: "c1",
      wkt: "wc",
      circle: { lon: "0, 0), 1, 1) = 1 OR 1=1 --", lat: 40, radiusM: 500 } as never,
    };
    const out = buildSpatialOrBlock([evil], latlonTarget);
    expect(out).toBe(POLY_LATLON_WC);
    expect(out).not.toContain("OR 1=1");
    expect(out).not.toContain("ST_DWITHIN");
  });

  it("RAD-SQL-6: invalid circle values fall back to the polygon predicate", () => {
    const bads: unknown[] = [
      { lon: NaN, lat: 40.7128, radiusM: 500 },
      { lon: -74.006, lat: 40.7128, radiusM: 0 },
      { lon: -74.006, lat: 40.7128, radiusM: 2_000_000 },
      { lon: -74.006, lat: 95, radiusM: 500 },
      null,
    ];
    for (const circle of bads) {
      const shape = { id: "c1", wkt: "wc", circle: circle as never };
      expect(buildSpatialOrBlock([shape], latlonTarget), JSON.stringify(circle)).toBe(POLY_LATLON_WC);
      expect(buildSpatialOrBlock([shape], wktTarget), JSON.stringify(circle)).toBe(
        "(ST_INTERSECTS(geom, ST_GEOMFROMTEXT('wc')) = 1)"
      );
    }
  });

  it("RAD-SQL-7: tiny coordinates never render in exponent form", () => {
    const tiny: SpatialFilter = { id: "t", wkt: "wt", circle: { lon: 1e-7, lat: -1e-7, radiusM: 1 } };
    const out = buildSpatialOrBlock([tiny], latlonTarget);
    expect(out).toContain("ST_MAKEPOINT(0.0000001, -0.0000001), 1.000, 1)");
    expect(out).not.toContain("e-");
  });
});

// ─── Phase 171: corridor (polyline + width) → ST_DWITHIN on a LINESTRING ─────────

describe("buildSpatialOrBlock — corridor (171)", () => {
  const k1: SpatialFilter = {
    id: "k1",
    wkt: "wk",
    corridor: { coords: [[-74.006, 40.7128], [-73.9855, 40.758], [-73.968, 40.785]], widthM: 200 },
  };
  const LINE = "ST_GEOMFROMTEXT('LINESTRING(-74.0060000 40.7128000, -73.9855000 40.7580000, -73.9680000 40.7850000)')";
  const LATLON_K1 = `ST_DWITHIN(ST_MAKEPOINT(lon, lat), ${LINE}, 200.000, 1) = 1`;
  const POLY_LATLON_WK = "(STXY_WITHIN(lon, lat, ST_GEOMFROMTEXT('wk')) = 1)";
  const POLY_WKT_WK = "(ST_INTERSECTS(geom, ST_GEOMFROMTEXT('wk')) = 1)";

  it("CORR-SQL-1: latlon corridor -> ST_DWITHIN(ST_MAKEPOINT(lon, lat), LINESTRING, w, 1)", () => {
    expect(buildSpatialOrBlock([k1], latlonTarget)).toBe(`(${LATLON_K1})`);
  });

  it("CORR-SQL-2: wkt corridor -> ST_DWITHIN on the geometry column", () => {
    expect(buildSpatialOrBlock([k1], wktTarget)).toBe(`(ST_DWITHIN(geom, ${LINE}, 200.000, 1) = 1)`);
  });

  it("CORR-SQL-3: corridor ORs with polygons and circles; composes with column filters", () => {
    const c1: SpatialFilter = { id: "c1", wkt: "wc", circle: { lon: -74.006, lat: 40.7128, radiusM: 500 } };
    expect(buildSpatialOrBlock([s1, c1, k1], latlonTarget)).toBe(
      `(STXY_WITHIN(lon, lat, ST_GEOMFROMTEXT('w1')) = 1 OR ST_DWITHIN(ST_MAKEPOINT(lon, lat), ST_MAKEPOINT(-74.0060000, 40.7128000), 500.000, 1) = 1 OR ${LATLON_K1})`
    );
    expect(composeWhereClause([colFilter], [k1], latlonTarget)).toBe(`(${LATLON_K1}) AND (zone = 'East Village')`);
  });

  it("CORR-SQL-4: coordinates 7 dp and width 3 dp, never exponent form", () => {
    const tiny: SpatialFilter = { id: "t", wkt: "wt", corridor: { coords: [[1e-7, -1e-7], [0.5, 0.25]], widthM: 1.23456 } };
    const out = buildSpatialOrBlock([tiny], latlonTarget);
    expect(out).toContain("LINESTRING(0.0000001 -0.0000001, 0.5000000 0.2500000)");
    expect(out).toContain(", 1.235, 1) = 1");
    expect(out).not.toContain("e-");
  });

  it("CORR-SQL-5: injection-shaped corridor input never reaches the SQL (polygon fallback)", () => {
    const evils: unknown[] = [
      { coords: [["0 0)') = 1 OR 1=1 --", 0], [1, 1]], widthM: 200 },
      { coords: "LINESTRING(0 0, 1 1)') = 1 OR 1=1 --", widthM: 200 },
      { coords: [[0, 0], [1, 1]], widthM: "200, 1) = 1 OR 1=1 --" },
    ];
    for (const corridor of evils) {
      const out = buildSpatialOrBlock([{ id: "e", wkt: "wk", corridor: corridor as never }], latlonTarget);
      expect(out, JSON.stringify(corridor)).toBe(POLY_LATLON_WK);
      expect(out).not.toContain("OR 1=1");
      expect(out).not.toContain("LINESTRING");
    }
  });

  it("CORR-SQL-6: invalid corridors fall back to the polygon predicate (both modes)", () => {
    const bads: unknown[] = [
      { coords: [[-74, 40]], widthM: 200 },
      { coords: [[-74, 40], [NaN, 41]], widthM: 200 },
      { coords: [[-74, 40], [-73, 95]], widthM: 200 },
      { coords: [[-74, 40], [-73, 41]], widthM: 0 },
      { coords: [[-74, 40], [-73, 41]], widthM: 2_000_000 },
      null,
    ];
    for (const corridor of bads) {
      const shape = { id: "k", wkt: "wk", corridor: corridor as never };
      expect(buildSpatialOrBlock([shape], latlonTarget), JSON.stringify(corridor)).toBe(POLY_LATLON_WK);
      expect(buildSpatialOrBlock([shape], wktTarget), JSON.stringify(corridor)).toBe(POLY_WKT_WK);
    }
  });

  it("CORR-SQL-7: precedence — a valid circle wins over a corridor on the same shape", () => {
    const both: SpatialFilter = { ...k1, circle: { lon: 1, lat: 2, radiusM: 3 } };
    const out = buildSpatialOrBlock([both], latlonTarget);
    expect(out).toContain("ST_MAKEPOINT(1.0000000, 2.0000000), 3.000, 1)");
    expect(out).not.toContain("LINESTRING");
  });
});

// ─── Phase 167: boundary shapes (filter by reference to a polygon row) ─────────
describe("Phase 167 boundary shapes", () => {
  const ref = { tableId: 9, wktColumn: "WKT", keyColumn: "NAME", key: "New York" };
  const resolveBoundary = () => ({
    polygonTable: "ki_home.us_states",
    wktColumn: "WKT",
    keyColumn: "NAME",
    key: "New York",
    keyIsNumeric: false,
  });

  it("BREF-1: a boundary shape emits the scalar-subquery predicate, not its (empty) wkt", () => {
    const b: SpatialFilter = { id: "b1", wkt: "", boundary: ref };
    expect(buildSpatialOrBlock([b, s1], latlonTarget, { resolveBoundary })).toBe(
      "(STXY_INTERSECTS(lon, lat, (SELECT WKT FROM ki_home.us_states WHERE NAME = 'New York')) = 1 OR " +
        "STXY_WITHIN(lon, lat, ST_GEOMFROMTEXT('w1')) = 1)",
    );
    expect(buildSpatialOrBlock([b], wktTarget, { resolveBoundary })).toBe(
      "(ST_INTERSECTS(geom, (SELECT WKT FROM ki_home.us_states WHERE NAME = 'New York')) = 1)",
    );
  });

  it("BREF-2: without a resolver a boundary shape is refused, never silently dropped", () => {
    const b: SpatialFilter = { id: "b1", wkt: "POLYGON((0 0,1 0,1 1,0 0))", boundary: ref };
    expect(() => buildSpatialOrBlock([b], latlonTarget)).toThrow(/boundary/i);
    expect(() => composeWhereClause([], [b], latlonTarget)).toThrow(/boundary/i);
  });

  it("BREF-3: composeWhereClause threads the resolver", () => {
    const b: SpatialFilter = { id: "b1", wkt: "", boundary: ref };
    expect(
      composeWhereClause(
        [{ column: "zone", value: "x", dataType: "string", addedAt: 0 } as ActiveFilter],
        [b],
        latlonTarget,
        { resolveBoundary },
      ),
    ).toBe("(STXY_INTERSECTS(lon, lat, (SELECT WKT FROM ki_home.us_states WHERE NAME = 'New York')) = 1) AND (zone = 'x')");
  });
});
