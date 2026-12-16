/**
 * Phase 172 (NEAR-V26-02/04): lib/nearest — which layers Nearest can search, the request it sends
 * (same FROM view + spatial columns as the layer's tiles / info click), distance text, the row
 * fields (the layer's info-popup columns) and the "Filter to these" radius.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { RADIUS_MAX_M } from "@kinetica-bi/shared";
import {
  NEAREST_LIMITS,
  NEAREST_DEFAULT_LIMIT,
  nearestLayerOptions,
  buildNearestRequest,
  formatNearestDistance,
  nearestFilterRadiusM,
  nearestRadiusShape,
  nearestRowFields,
  nearestPanelInsetPx,
  centerBesideInset,
  nearestFitPadding,
  nearestCircleExtent,
} from "./nearest";
import { useFilterCombinationStore } from "../store/filterCombinationStore";
import type { CombinationEntry } from "../store/filterCombinationStore";
import { useDynamicViewStore } from "../store/dynamicViewStore";
import type { DashboardLayerDto } from "../api/client";

const makeLayer = (over: Partial<DashboardLayerDto> = {}): DashboardLayerDto =>
  ({
    id: 7,
    dashboard_id: 1,
    table_id: 42,
    dynamic_view_id: null,
    position: 0,
    config: { spatialMode: "latlon", lonColumn: "lon", latColumn: "lat", renderMode: "raster" },
    track_config: null,
    info_columns: null,
    info_template: null,
    ...over,
  }) as DashboardLayerDto;

const comboEntry = (over: Partial<CombinationEntry> = {}): CombinationEntry => ({
  viewName: "v_combo",
  expiresAt: Date.now() + 600_000,
  materializing: false,
  materializeVersion: 3,
  refCount: 1,
  dashboardId: 1,
  sourceType: "table",
  sourceId: 42,
  ...over,
});

beforeEach(() => {
  useFilterCombinationStore.setState({ registry: {}, vizToHash: {} });
  useDynamicViewStore.setState({ views: {} });
});

describe("nearest constants + layer options", () => {
  it("NN-LIB-1: Show offers 5/10/25/50/100, default 10", () => {
    expect(NEAREST_LIMITS).toEqual([5, 10, 25, 50, 100]);
    expect(NEAREST_DEFAULT_LIMIT).toBe(10);
  });

  it("NN-LIB-2: options = visible lat/lon, track and WKT layers with a table, top-most first; WKB / incomplete / tableless out", () => {
    const layers = [
      makeLayer({ id: 1, position: 0 }),
      makeLayer({ id: 2, position: 1, config: { spatialMode: "wkt", wktColumn: "WKT" } }),
      makeLayer({ id: 3, position: 2, config: { spatialMode: "wkb", wkbColumn: "G" } }),
      makeLayer({ id: 4, position: 3, config: { spatialMode: "latlon", lonColumn: "lon" } }),
      makeLayer({ id: 5, position: 4, table_id: null as unknown as number }),
      makeLayer({ id: 6, position: 5, config: { spatialMode: "track" }, track_config: JSON.stringify({ enabled: true, xCol: "X", yCol: "Y" }) }),
    ];
    expect(nearestLayerOptions(layers).map((l) => l.id)).toEqual([6, 2, 1]);
  });
});

describe("buildNearestRequest", () => {
  const P = { lon: -73.9855, lat: 40.758 };

  it("NN-LIB-3: latlon base table: no viewName; the point and N ride along", () => {
    const r = buildNearestRequest(makeLayer(), P, 25);
    expect(r).toEqual({
      layerId: 7,
      tableId: 42,
      spatialMode: "latlon",
      spatialColumns: { lonCol: "lon", latCol: "lat" },
      lon: -73.9855,
      lat: 40.758,
      limit: 25,
    });
    expect(r).not.toHaveProperty("viewName");
  });

  it("NN-LIB-4: an active filter combination view is the FROM (same source as Info)", () => {
    useFilterCombinationStore.setState({ vizToHash: { "l:7": "h" }, registry: { h: comboEntry() } });
    expect(buildNearestRequest(makeLayer(), P, 10)?.viewName).toBe("v_combo");
  });

  it("NN-LIB-5: wkt; track -> latlon x/y; dv not materialized / wkb / incomplete -> null", () => {
    expect(buildNearestRequest(makeLayer({ config: { spatialMode: "wkt", wktColumn: "WKT" } }), P, 5)).toMatchObject({
      spatialMode: "wkt",
      spatialColumns: { wktCol: "WKT" },
    });
    expect(
      buildNearestRequest(
        makeLayer({ config: { spatialMode: "track" }, track_config: JSON.stringify({ enabled: true, xCol: "X", yCol: "Y" }) }),
        P,
        5,
      ),
    ).toMatchObject({ spatialMode: "latlon", spatialColumns: { lonCol: "X", latCol: "Y" } });
    expect(buildNearestRequest(makeLayer({ dynamic_view_id: 9 }), P, 5)).toBeNull();
    expect(buildNearestRequest(makeLayer({ config: { spatialMode: "wkb", wkbColumn: "G" } }), P, 5)).toBeNull();
    expect(buildNearestRequest(makeLayer({ config: { spatialMode: "latlon", lonColumn: "lon" } }), P, 5)).toBeNull();
  });
});

describe("distance text + filter radius", () => {
  it("NN-LIB-6: '120 m' under 1 km, '1.24 km' above (2 decimals); 999.6 m reads 1.00 km", () => {
    expect(formatNearestDistance(0)).toBe("0 m");
    expect(formatNearestDistance(120.4)).toBe("120 m");
    expect(formatNearestDistance(1240)).toBe("1.24 km");
    expect(formatNearestDistance(999.6)).toBe("1.00 km");
    expect(formatNearestDistance(297_123)).toBe("297.12 km");
  });

  it("NN-LIB-7: radius = the Nth (last) distance rounded UP to the next metre, at least 1 m", () => {
    expect(nearestFilterRadiusM([{ distanceM: 2 }, { distanceM: 120.01 }])).toBe(121);
    expect(nearestFilterRadiusM([{ distanceM: 3 }, { distanceM: 57 }])).toBe(57);
    expect(nearestFilterRadiusM([{ distanceM: 0 }])).toBe(1);
    expect(nearestFilterRadiusM([{ distanceM: 0.2 }])).toBe(1);
  });

  it("NN-LIB-8: no rows or beyond the radius tool's maximum -> null", () => {
    expect(nearestFilterRadiusM([])).toBeNull();
    expect(nearestFilterRadiusM([{ distanceM: RADIUS_MAX_M + 0.5 }])).toBeNull();
  });

  it("NN-LIB-9: the radius shape is a normal radius filter centred on the picked point", () => {
    const s = nearestRadiusShape({ lon: -73.9855, lat: 40.758 }, [{ distanceM: 10 }, { distanceM: 1234.2 }]);
    expect(s).not.toBeNull();
    expect(s!.type).toBe("radius");
    expect(s!.circle).toEqual({ lon: -73.9855, lat: 40.758, radiusM: 1235 });
    expect(s!.wkt.startsWith("POLYGON")).toBe(true);
    expect(s!.label).toBe("Within 1.235 km of 40.7580, -73.9855");
    expect(nearestRadiusShape({ lon: 0, lat: 0 }, [{ distanceM: 40 }])!.label).toBe("Within 40 m of 0.0000, 0.0000");
    expect(nearestRadiusShape({ lon: 0, lat: 0 }, [])).toBeNull();
  });
});

describe("nearestRowFields", () => {
  const fields = { zeta: "z", alpha: 1, lon: -73.9, lat: 40.7, beta: null, WKT: "POINT(1 2)" };
  const cols = ["zeta", "alpha", "lon", "lat", "beta", "WKT"];
  const fmt = { label: (c: string) => `L:${c}`, format: (_c: string, v: unknown) => (v === null ? "" : `<${String(v)}>`) };

  it("NN-LIB-10: the layer's info-popup columns, first two, labelled + formatted", () => {
    const layer = makeLayer({ info_columns: JSON.stringify(["lat", "zeta", "alpha"]) });
    expect(nearestRowFields(layer, cols, fields, fmt)).toEqual([
      { label: "L:lat", value: "<40.7>" },
      { label: "L:zeta", value: "<z>" },
    ]);
  });

  it("NN-LIB-11: no info columns -> the popup's alphabetical columns minus the layer's own spatial columns", () => {
    expect(nearestRowFields(makeLayer(), cols, fields, fmt)).toEqual([
      { label: "L:alpha", value: "<1>" },
      { label: "L:beta", value: "" },
    ]);
    const wkt = makeLayer({ config: { spatialMode: "wkt", wktColumn: "WKT" } });
    expect(nearestRowFields(wkt, ["WKT", "name"], { WKT: "POLYGON(..)", name: "Kansas" }, fmt)).toEqual([
      { label: "L:name", value: "<Kansas>" },
    ]);
  });
});

// UAT 2026-12-15: on a normal-size map the column covers over half the map, so a record you go to
// (and the "Filter to these" circle) landed under it. These place the view beside the column.
describe("nearest view beside the column", () => {
  const rect = (left: number, width: number) => ({ getBoundingClientRect: () => ({ left, right: left + width, width }) as DOMRect });

  it("NVB-1: nearestPanelInsetPx = the column's right edge from the map's left; 0 when missing or covering over 2/3", () => {
    expect(nearestPanelInsetPx(rect(140, 240), rect(100, 800))).toBe(280);
    expect(nearestPanelInsetPx(null, rect(100, 800))).toBe(0);
    expect(nearestPanelInsetPx(rect(140, 240), null)).toBe(0);
    expect(nearestPanelInsetPx({} as never, rect(100, 800))).toBe(0);
    expect(nearestPanelInsetPx(rect(140, 240), rect(100, 300))).toBe(0); // 280 > 200
    expect(nearestPanelInsetPx(rect(50, 20), rect(100, 800))).toBe(0); // left of the map
  });

  it("NVB-2: centerBesideInset moves the centre left by half the inset, so the point sits mid-way across the uncovered part", () => {
    expect(centerBesideInset([1000, 2000], 2, 300)).toEqual([700, 2000]);
    expect(centerBesideInset([1000, 2000], 2, 0)).toEqual([1000, 2000]);
  });

  it("NVB-3: nearestFitPadding pads every side, plus the inset on the left", () => {
    expect(nearestFitPadding(280)).toEqual([24, 24, 24, 304]);
    expect(nearestFitPadding(0)).toEqual([24, 24, 24, 24]);
  });

  it("NVB-4: nearestCircleExtent is the circle's EPSG:3857 bounds (2r wide in metres, scaled by 1/cos(lat))", () => {
    const [x0, y0, x1, y1] = nearestCircleExtent({ lon: 0, lat: 0, radiusM: 1000 });
    expect(x1 - x0).toBeGreaterThan(1990);
    expect(x1 - x0).toBeLessThan(2010);
    expect(y1 - y0).toBeGreaterThan(1990);
    const [a0, , a1] = nearestCircleExtent({ lon: -73.88, lat: 60, radiusM: 1000 });
    expect((a1 - a0) / 2000).toBeGreaterThan(1.95); // 1/cos(60) = 2
    expect((a1 - a0) / 2000).toBeLessThan(2.05);
  });
});
