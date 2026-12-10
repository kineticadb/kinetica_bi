// Phase 162 (ADDR-V24-02/03): pure pick/view helpers for the map address search. Real OL, no mocks.
import { describe, it, expect } from "vitest";
import View from "ol/View";
import { fromLonLat, transformExtent } from "ol/proj";
import {
  geocodeViewFrom,
  planPickView,
  radiusShapeForPick,
  radiusActionLabel,
  PIN_Z_INDEX,
  suggestionRowsFor,
  circleFitExtent,
  radiusLabelPlacement,
  SUGGESTION_MAX_ROWS,
  RADIUS_FIT_MS,
  searchBoxLayout,
  SEARCH_BOX_MIN_PX,
  SEARCH_BOX_LEFT_EDGE_PX,
  LEGEND_PANEL_RESERVE_PX,
} from "./addressSearchView";
import { NARROW_MAP_PX } from "./geocodeClient";
import { buildRadiusShape } from "./radiusShape";
import { buildDrawTooltip } from "./drawTooltip";

describe("addressSearchView helpers (Phase 162)", () => {
  it("ADDRVIEW-1: geocodeViewFrom returns the view centre in EPSG:4326, the rounded zoom and the 4326 extent", () => {
    const view = new View({ center: fromLonLat([-73.9855, 40.758]), zoom: 14.4 });
    const v = geocodeViewFrom(view, [800, 600]);
    expect(v).not.toBeNull();
    expect(v!.lon).toBeCloseTo(-73.9855, 6);
    expect(v!.lat).toBeCloseTo(40.758, 6);
    expect(v!.zoom).toBe(14);
    expect(v!.bbox[0]).toBeLessThan(v!.lon);
    expect(v!.bbox[2]).toBeGreaterThan(v!.lon);
    expect(v!.bbox[1]).toBeLessThan(v!.lat);
    expect(v!.bbox[3]).toBeGreaterThan(v!.lat);
    // A real degree-sized box, not Web Mercator metres.
    expect(Math.abs(v!.bbox[2] - v!.bbox[0])).toBeLessThan(1);
    expect(geocodeViewFrom(new View({ zoom: 3 }), [800, 600])).toBeNull();
    expect(PIN_Z_INDEX).toBe(10001);
  });

  it("ADDRVIEW-2: planPickView fits a real bbox, centres a point or a tiny bbox", () => {
    const bbox: [number, number, number, number] = [-73.9906088, 40.7536202, -73.9819367, 40.762204];
    const fit = planPickView({ label: "Times Square", lon: -73.9855, lat: 40.758, bbox });
    expect(fit.kind).toBe("fit");
    const want = transformExtent(bbox, "EPSG:4326", "EPSG:3857");
    if (fit.kind !== "fit") throw new Error("expected fit");
    fit.extent.forEach((n, i) => expect(n).toBeCloseTo(want[i], 6));

    const tiny = planPickView({ label: "x", lon: -73.9855, lat: 40.758, bbox: [-73.9855, 40.758, -73.98545, 40.75805] });
    expect(tiny.kind).toBe("center");

    const pt = planPickView({ label: "x", lon: -73.9855, lat: 40.758 });
    expect(pt.kind).toBe("center");
    if (pt.kind !== "center") throw new Error("expected center");
    const c = fromLonLat([-73.9855, 40.758]);
    expect(pt.center[0]).toBeCloseTo(c[0], 6);
    expect(pt.center[1]).toBeCloseTo(c[1], 6);
  });

  it("ADDRVIEW-3: radiusShapeForPick builds the same radius shape as the Radius tool", () => {
    const r = { lon: -73.9855, lat: 40.758, label: "x" };
    expect(radiusShapeForPick(r, { value: 500, unit: "m" })).toEqual(
      buildRadiusShape({ lon: -73.9855, lat: 40.758, radiusM: 500, unit: "m" }),
    );
    const km = radiusShapeForPick(r, { value: 1.5, unit: "km" });
    expect(km!.circle.radiusM).toBe(1500);
    expect(km!.label).toBe("Within 1.5 km of 40.7580, -73.9855");
    expect(radiusShapeForPick(r, { value: 0, unit: "m" })).toBeNull();
  });

  it("ADDRVIEW-4: radiusActionLabel names the remembered radius", () => {
    expect(radiusActionLabel({ value: 500, unit: "m" })).toBe("Radius filter here (500 m)");
    expect(radiusActionLabel({ value: 2, unit: "km" })).toBe("Radius filter here (2 km)");
  });

  it("ADDRVIEW-5: buildDrawTooltip (moved to lib/drawTooltip) keeps its wording", () => {
    expect(buildDrawTooltip("Radius", [])).toBe("Radius filter: no tables configured; add targets in widget config.");
    expect(buildDrawTooltip("Radius", ["demo.nyctaxi"])).toBe("Radius filter on demo.nyctaxi");
  });
});

// ── 162-07 (operator review 162-3a / 162-8) ──────────────────────────────

describe("addressSearchView 162-07 helpers", () => {
  it("ADDRFIT-1: suggestion rows fit about half the map height: max 6, min 1, 6 before the map is measured", () => {
    expect(SUGGESTION_MAX_ROWS).toBe(6);
    expect(suggestionRowsFor(0)).toBe(6);
    expect(suggestionRowsFor(2000)).toBe(6);
    expect(suggestionRowsFor(700)).toBe(6);
    expect(suggestionRowsFor(500)).toBe(4);
    expect(suggestionRowsFor(325)).toBe(2);
    expect(suggestionRowsFor(200)).toBe(1);
    expect(suggestionRowsFor(60)).toBe(1);
    // never more rows for a shorter map
    let prev = Infinity;
    for (let h = 1200; h >= 50; h -= 25) {
      const n = suggestionRowsFor(h);
      expect(n).toBeLessThanOrEqual(prev);
      prev = n;
    }
  });

  it("ADDRFIT-2: the radius fit animates in 300-400 ms (padding: 160's zoomPaddingPx, specced in zoomToLayer.spec)", () => {
    expect(RADIUS_FIT_MS).toBeGreaterThanOrEqual(300);
    expect(RADIUS_FIT_MS).toBeLessThanOrEqual(400);
  });

  it("ADDRFIT-3: circleFitExtent is the whole drawn circle in EPSG:3857", () => {
    const shape = buildRadiusShape({ lon: -73.9856589, lat: 40.7484421, radiusM: 500, unit: "m" });
    const ext = circleFitExtent(shape.circle);
    const deg = transformExtent(ext, "EPSG:3857", "EPSG:4326");
    // ~500 m in each direction (lat ~0.0045 deg; lon ~0.0059 deg at 40.75 N)
    expect(deg[1]).toBeCloseTo(40.7484421 - 0.0045, 3);
    expect(deg[3]).toBeCloseTo(40.7484421 + 0.0045, 3);
    expect(deg[0]).toBeCloseTo(-73.9856589 - 0.00594, 3);
    expect(deg[2]).toBeCloseTo(-73.9856589 + 0.00594, 3);
  });

  it("ADDRFIT-4: the radius label moves below the centre only while a search pin sits on that circle's centre", () => {
    const circle = { lon: -73.9856589, lat: 40.7484421, radiusM: 500 };
    const pin = { lon: -73.9856589, lat: 40.7484421 };
    expect(radiusLabelPlacement({ type: "radius", circle }, pin)).toEqual({
      positioning: "top-center", offset: [0, 6], atPin: true,
    });
    const centred = { positioning: "center-center", offset: [0, 0], atPin: false };
    expect(radiusLabelPlacement({ type: "radius", circle }, null)).toEqual(centred);
    expect(radiusLabelPlacement({ type: "radius", circle }, { lon: pin.lon + 0.001, lat: pin.lat })).toEqual(centred);
    expect(radiusLabelPlacement({ type: "bbox" }, pin)).toEqual(centred);
  });
});

// ── 162-09 (live smoke: the box overlapped a top-right Layers panel) ─────

describe("searchBoxLayout 162-09", () => {
  it("ADDRLAYOUT-1: no top Layers panel -> centred as before; narrow only below NARROW_MAP_PX", () => {
    expect(searchBoxLayout(0, null)).toEqual({ narrow: false });
    expect(searchBoxLayout(800, null)).toEqual({ narrow: false });
    expect(searchBoxLayout(NARROW_MAP_PX - 1, null)).toEqual({ narrow: true });
    expect(searchBoxLayout(800, "bottom-right")).toEqual({ narrow: false });
    expect(searchBoxLayout(800, "bottom-left")).toEqual({ narrow: false });
    // not measured yet: centred, never collapsed
    expect(searchBoxLayout(0, "top-right")).toEqual({ narrow: false });
  });

  it("ADDRLAYOUT-2: a top-right panel -> the box fills the gap between the zoom buttons and the panel", () => {
    // The live smoke map: 690 px wide.
    expect(searchBoxLayout(690, "top-right")).toEqual({
      narrow: false, left: SEARCH_BOX_LEFT_EDGE_PX, width: 690 - SEARCH_BOX_LEFT_EDGE_PX - LEGEND_PANEL_RESERVE_PX,
    });
    // Wide map: 360 px, centred in the gap.
    const wide = searchBoxLayout(1200, "top-right");
    expect(wide.width).toBe(360);
    expect(wide.left).toBe(SEARCH_BOX_LEFT_EDGE_PX + (1200 - SEARCH_BOX_LEFT_EDGE_PX - LEGEND_PANEL_RESERVE_PX - 360) / 2);
  });

  it("ADDRLAYOUT-3: a top-left panel -> the box starts after the panel", () => {
    const l = searchBoxLayout(900, "top-left");
    expect(l.narrow).toBe(false);
    expect(l.left!).toBeGreaterThanOrEqual(LEGEND_PANEL_RESERVE_PX + 42);
    expect(l.left! + l.width!).toBeLessThanOrEqual(900 - SEARCH_BOX_LEFT_EDGE_PX);
  });

  it("ADDRLAYOUT-4: gap under SEARCH_BOX_MIN_PX -> the magnifier, placed in the gap", () => {
    expect(SEARCH_BOX_MIN_PX).toBe(200);
    const tight = searchBoxLayout(500, "top-right");
    expect(tight.narrow).toBe(true);
    expect(tight.width).toBeUndefined();
    expect(tight.left!).toBeGreaterThanOrEqual(SEARCH_BOX_LEFT_EDGE_PX);
    expect(tight.left! + 32).toBeLessThanOrEqual(500 - LEGEND_PANEL_RESERVE_PX);
  });

  it("ADDRLAYOUT-5: never overlaps a top-right panel at any width", () => {
    for (let w = 300; w <= 2400; w += 7) {
      const l = searchBoxLayout(w, "top-right");
      if (l.left === undefined) continue;
      const right = l.left + (l.width ?? 32);
      expect(l.left).toBeGreaterThanOrEqual(SEARCH_BOX_LEFT_EDGE_PX);
      expect(right).toBeLessThanOrEqual(w - LEGEND_PANEL_RESERVE_PX);
      if (!l.narrow) expect(l.width!).toBeGreaterThanOrEqual(SEARCH_BOX_MIN_PX);
    }
  });
});
