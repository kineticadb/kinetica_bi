/**
 * Phase 160 (ZOOM-V24-01/02): lib/zoomToLayer — the request the "Zoom to layer"
 * button sends (same FROM view + spatial columns as the layer's tiles / info click)
 * and the padded, zoom-capped fit of the returned lon/lat box.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import View from "ol/View";
import { lonLatToMercator } from "@kinetica-bi/shared";
import {
  zoomPaddingPx,
  fitViewToBounds,
  buildLayerExtentRequest,
  unionBounds,
} from "./zoomToLayer";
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

const NYC = { minLon: -74.1, maxLon: -73.7, minLat: 40.5, maxLat: 40.9 };

beforeEach(() => {
  useFilterCombinationStore.setState({ registry: {}, vizToHash: {} });
  useDynamicViewStore.setState({ views: {} });
});

describe("zoomToLayer padding + fit", () => {
  it("ZTL-LIB-1: padding is 8% of the smaller side, clamped to 16..48 px", () => {
    expect(zoomPaddingPx([800, 600])).toBe(48);
    expect(zoomPaddingPx([200, 150])).toBe(16);
    expect(zoomPaddingPx([400, 300])).toBe(24);
  });

  it("ZTL-LIB-2: fits the mercator extent of the box with padding, max zoom 16 and a 400 ms animation", () => {
    const fakeView = { fit: vi.fn() };
    expect(fitViewToBounds(fakeView, [800, 600], NYC)).toBe(true);
    expect(fakeView.fit).toHaveBeenCalledTimes(1);
    const [extent, opts] = fakeView.fit.mock.calls[0];
    expect(extent).toEqual([...lonLatToMercator(-74.1, 40.5), ...lonLatToMercator(-73.7, 40.9)]);
    expect(opts).toEqual({ size: [800, 600], padding: [48, 48, 48, 48], maxZoom: 16, duration: 400 });
  });

  it("ZTL-LIB-3: a single point stops at the zoom cap (16, or a lower layer max zoom), centred on the point", () => {
    const point = { minLon: -73.98, maxLon: -73.98, minLat: 40.75, maxLat: 40.75 };
    const [px, py] = lonLatToMercator(-73.98, 40.75);

    const view = new View({ center: [0, 0], zoom: 2 });
    expect(fitViewToBounds(view, [800, 600], point, { duration: 0 })).toBe(true);
    expect(view.getZoom()!).toBeLessThanOrEqual(16);
    const c = view.getCenter()!;
    expect(Math.abs(c[0] - px)).toBeLessThan(1);
    expect(Math.abs(c[1] - py)).toBeLessThan(1);

    const view12 = new View({ center: [0, 0], zoom: 2 });
    expect(fitViewToBounds(view12, [800, 600], point, { maxZoom: 12, duration: 0 })).toBe(true);
    expect(view12.getZoom()!).toBeLessThanOrEqual(12);
  });

  it("ZTL-LIB-4: no fit for a missing / empty map size or a non-finite box", () => {
    const fakeView = { fit: vi.fn() };
    expect(fitViewToBounds(fakeView, undefined, NYC)).toBe(false);
    expect(fitViewToBounds(fakeView, [0, 600], NYC)).toBe(false);
    expect(fitViewToBounds(fakeView, [800, 600], { ...NYC, minLon: Number.NaN })).toBe(false);
    expect(fakeView.fit).not.toHaveBeenCalled();
  });
});

describe("zoomToLayer request + union", () => {
  it("ZTL-LIB-5: the request reads the layer's own view and spatial columns (latlon, combo, wkt, track, dv, incomplete)", () => {
    // latlon, no combination entry -> base table (viewName undefined)
    const plain = buildLayerExtentRequest(makeLayer());
    expect(plain).toEqual({ tableId: 42, spatialMode: "latlon", spatialColumns: { lonCol: "lon", latCol: "lat" } });
    expect(plain!.viewName).toBeUndefined();

    // active combination view -> that view
    useFilterCombinationStore.setState({ vizToHash: { "l:7": "h" }, registry: { h: comboEntry() } });
    expect(buildLayerExtentRequest(makeLayer())).toEqual({
      tableId: 42,
      viewName: "v_combo",
      spatialMode: "latlon",
      spatialColumns: { lonCol: "lon", latCol: "lat" },
    });
    useFilterCombinationStore.setState({ vizToHash: {}, registry: {} });

    // wkt
    expect(
      buildLayerExtentRequest(makeLayer({ config: { spatialMode: "wkt", wktColumn: "geom" } })),
    ).toEqual({ tableId: 42, spatialMode: "wkt", spatialColumns: { wktCol: "geom" } });

    // track -> latlon with the track x/y columns (top-level track_config)
    expect(
      buildLayerExtentRequest(
        makeLayer({
          config: { spatialMode: "track" },
          track_config: JSON.stringify({ enabled: true, xCol: "X", yCol: "Y" }),
        }),
      ),
    ).toEqual({ tableId: 42, spatialMode: "latlon", spatialColumns: { lonCol: "X", latCol: "Y" } });

    // dv layer whose dv is not materialized -> null (nothing to measure)
    useDynamicViewStore.setState({ views: { 5: { viewName: "dv5", status: "pending" } } });
    expect(buildLayerExtentRequest(makeLayer({ dynamic_view_id: 5 }))).toBeNull();

    // missing columns -> null
    expect(buildLayerExtentRequest(makeLayer({ config: { spatialMode: "latlon", lonColumn: "lon" } }))).toBeNull();
  });

  it("ZTL-LIB-6: unionBounds takes the min/max over the non-null boxes; all-null is null", () => {
    const a = { minLon: -10, maxLon: 0, minLat: 5, maxLat: 20 };
    const b = { minLon: -5, maxLon: 15, minLat: -3, maxLat: 10 };
    expect(unionBounds([a, null, b])).toEqual({ minLon: -10, maxLon: 15, minLat: -3, maxLat: 20 });
    expect(unionBounds([null, undefined])).toBeNull();
  });
});
