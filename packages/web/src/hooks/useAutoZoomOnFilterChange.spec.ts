/**
 * Phase 160 (ZOOM-V24-04/05): useAutoZoomOnFilterChange — wires the pure autoZoom rules to the
 * real filter / spatial / combination stores and the layer-extent route.
 *
 * The renderer passes `viewsKey` (its primitive combo / dv keys); here the test recomputes it
 * from the real stores and rerenders, the same trigger the renderer provides.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import type { DashboardLayerDto } from "../api/client";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const _layerExtentMock: any = vi.fn();
vi.mock("../api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/client")>()),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  layerExtent: (req: any, signal?: any) => _layerExtentMock(req, signal),
}));

import { useAutoZoomOnFilterChange } from "./useAutoZoomOnFilterChange";
import { useFilterStore } from "../store/filterStore";
import { useSpatialFilterStore } from "../store/spatialFilterStore";
import { useFilterCombinationStore } from "../store/filterCombinationStore";
import { useDynamicViewStore } from "../store/dynamicViewStore";
import { unionBounds } from "../lib/zoomToLayer";

const WIDGET_ID = 7;
const B1 = { minLon: -74.1, maxLon: -73.9, minLat: 40.6, maxLat: 40.8 };
const B2 = { minLon: -118.5, maxLon: -118.1, minLat: 33.9, maxLat: 34.2 };

const makeLayer = (id: number, tableId: number): DashboardLayerDto =>
  ({
    id,
    dashboard_id: 1,
    table_id: tableId,
    layer_type: "KineticaWms",
    position: id,
    config: { spatialMode: "latlon", latColumn: "lat", lonColumn: "lon", visible: true },
    info_enabled: 1,
    info_columns: null,
    info_template: null,
    dynamic_view_id: null,
    cb_config: null,
    track_config: null,
    created_at: "",
    updated_at: "",
  }) as DashboardLayerDto;

const LAYERS = [makeLayer(1, 1), makeLayer(2, 2)];

const filter = (value: string) => ({ column: "vendor", value, dataType: "string" as const, addedAt: Date.now() });

const settle = (layerId: number, hash: string, viewName: string, mv = 1) => {
  const st = useFilterCombinationStore.getState();
  st.setVizHash(`l:${layerId}`, hash);
  st.setEntry(hash, {
    viewName,
    expiresAt: Date.now() + 600_000,
    materializing: false,
    materializeVersion: mv,
    refCount: 1,
    dashboardId: 1,
    sourceType: "table",
    sourceId: layerId,
  });
};

const materializing = (layerId: number, hash: string) => {
  const st = useFilterCombinationStore.getState();
  st.markMaterializing(hash, 1, "table", layerId);
  st.setVizHash(`l:${layerId}`, hash);
};

/** The renderer's primitive key, recomputed from the real combination store. */
const vk = () => {
  const s = useFilterCombinationStore.getState();
  return LAYERS.map((l) => {
    const h = s.vizToHash[`l:${l.id}`];
    const e = h ? s.registry[h] : undefined;
    return `${l.id}:${e?.viewName ?? ""}:${e?.materializeVersion ?? 0}:${e?.materializing ? 1 : 0}`;
  }).join("|");
};

const flush = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
};

function setup(enabled = true) {
  const zoomTo = vi.fn();
  const hook = renderHook(
    ({ viewsKey }: { viewsKey: string }) =>
      useAutoZoomOnFilterChange({ enabled, widgetId: WIDGET_ID, layers: LAYERS, viewsKey, zoomTo }),
    { initialProps: { viewsKey: vk() } },
  );
  /** Apply a store mutation, then rerender with the recomputed views key. */
  const step = async (fn: () => void) => {
    await act(async () => {
      fn();
    });
    hook.rerender({ viewsKey: vk() });
    await flush();
  };
  return { zoomTo, step, hook };
}

describe("useAutoZoomOnFilterChange (Phase 160)", () => {
  beforeEach(() => {
    _layerExtentMock.mockReset();
    _layerExtentMock.mockImplementation(() => Promise.resolve({ bounds: B1, count: 3 }));
    useFilterStore.setState({ filters: {}, dvFilters: {}, filterVersion: 0 });
    useSpatialFilterStore.getState().reset();
    useFilterCombinationStore.getState().reset();
    useDynamicViewStore.setState({ views: {} });
  });

  it("AZ-HOOK-1: a filter change that settles a new view zooms to that layer's filtered extent once", async () => {
    const { zoomTo, step } = setup();
    await step(() => useFilterStore.getState().addFilter(1, filter("A")));
    expect(_layerExtentMock).not.toHaveBeenCalled();
    await step(() => materializing(1, "h1"));
    expect(_layerExtentMock).not.toHaveBeenCalled();
    await step(() => settle(1, "h1", "v1"));

    expect(_layerExtentMock).toHaveBeenCalledTimes(1);
    const [req, signal] = _layerExtentMock.mock.calls[0];
    expect(req.tableId).toBe(1);
    expect(req.viewName).toBe("v1");
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(zoomTo).toHaveBeenCalledTimes(1);
    expect(zoomTo).toHaveBeenCalledWith(B1);
  });

  it("AZ-HOOK-2: two layers changed in the same settle -> two requests, one fit to the union", async () => {
    _layerExtentMock.mockImplementation((req: { tableId: number }) =>
      Promise.resolve({ bounds: req.tableId === 1 ? B1 : B2, count: 1 }),
    );
    const { zoomTo, step } = setup();
    await step(() => {
      useFilterStore.getState().addFilter(1, filter("A"));
      useFilterStore.getState().addFilter(2, filter("A"));
    });
    await step(() => {
      settle(1, "h1", "v1");
      settle(2, "h2", "v2");
    });
    expect(_layerExtentMock).toHaveBeenCalledTimes(2);
    expect(zoomTo).toHaveBeenCalledTimes(1);
    expect(zoomTo).toHaveBeenCalledWith(unionBounds([B1, B2]));
  });

  it("AZ-HOOK-3: no rows / errors stay silent; a single non-null extent still fits", async () => {
    _layerExtentMock.mockImplementation((req: { tableId: number }) =>
      req.tableId === 1 ? Promise.resolve({ bounds: null, count: 0 }) : Promise.reject(new Error("boom")),
    );
    const { zoomTo, step } = setup();
    await step(() => {
      useFilterStore.getState().addFilter(1, filter("A"));
      useFilterStore.getState().addFilter(2, filter("A"));
    });
    await step(() => {
      settle(1, "h1", "v1");
      settle(2, "h2", "v2");
    });
    expect(_layerExtentMock).toHaveBeenCalledTimes(2);
    expect(zoomTo).not.toHaveBeenCalled();

    _layerExtentMock.mockImplementation((req: { tableId: number }) =>
      Promise.resolve({ bounds: req.tableId === 1 ? null : B2, count: req.tableId === 1 ? 0 : 1 }),
    );
    await step(() => {
      useFilterStore.getState().addFilter(1, filter("B"));
      useFilterStore.getState().addFilter(2, filter("B"));
    });
    await step(() => {
      settle(1, "h3", "v3");
      settle(2, "h4", "v4");
    });
    expect(zoomTo).toHaveBeenCalledTimes(1);
    expect(zoomTo).toHaveBeenCalledWith(B2);
  });

  it("AZ-HOOK-4: a shape drawn on THIS map never zooms it; a shape drawn on another map does", async () => {
    const { zoomTo, step } = setup();
    await step(() =>
      useSpatialFilterStore.getState().addShape({
        type: "bbox",
        wkt: "POLYGON((0 0,1 0,1 1,0 1,0 0))",
        measurement: "1 km",
        drawnOnWidgetId: WIDGET_ID,
      }),
    );
    await step(() => settle(1, "h1", "v1"));
    expect(_layerExtentMock).not.toHaveBeenCalled();
    expect(zoomTo).not.toHaveBeenCalled();

    await step(() =>
      useSpatialFilterStore.getState().addShape({
        type: "bbox",
        wkt: "POLYGON((0 0,2 0,2 2,0 2,0 0))",
        measurement: "2 km",
        drawnOnWidgetId: 99,
      }),
    );
    await step(() => settle(1, "h2", "v2"));
    expect(_layerExtentMock).toHaveBeenCalledTimes(1);
    expect(_layerExtentMock.mock.calls[0][0].viewName).toBe("v2");
    expect(zoomTo).toHaveBeenCalledWith(B1);
  });

  it("AZ-HOOK-5: Clear all (clearFilters + removeShape loop) never moves the map", async () => {
    const { zoomTo, step } = setup();
    await step(() => {
      useFilterStore.getState().addFilter(1, filter("A"));
      useSpatialFilterStore.getState().addShape({
        type: "bbox",
        wkt: "POLYGON((0 0,1 0,1 1,0 1,0 0))",
        measurement: "1 km",
        drawnOnWidgetId: 99,
      });
    });
    await step(() => settle(1, "h1", "v1"));
    expect(zoomTo).toHaveBeenCalledTimes(1);
    _layerExtentMock.mockClear();
    zoomTo.mockClear();

    // DashboardsPage filter-bar Clear all: clearFilters(tableId) then removeShape for every shape.
    await step(() => {
      useFilterStore.getState().clearFilters(1);
      for (const sh of useSpatialFilterStore.getState().shapes) {
        useSpatialFilterStore.getState().removeShape(sh.id);
      }
    });
    // Even if a layer lands on a NEW non-null view after the clear, the clear cause wins.
    await step(() => settle(1, "h9", "v9"));
    expect(_layerExtentMock).not.toHaveBeenCalled();
    expect(zoomTo).not.toHaveBeenCalled();
  });

  it("AZ-HOOK-6: setting off -> the AZ-HOOK-1 sequence never asks for an extent", async () => {
    const { zoomTo, step } = setup(false);
    await step(() => useFilterStore.getState().addFilter(1, filter("A")));
    await step(() => materializing(1, "h1"));
    await step(() => settle(1, "h1", "v1"));
    expect(_layerExtentMock).not.toHaveBeenCalled();
    expect(zoomTo).not.toHaveBeenCalled();
  });

  it("AZ-HOOK-7: opening a dashboard with views already settled never zooms (nor does a view refresh)", async () => {
    useFilterStore.getState().addFilter(1, filter("A"));
    settle(1, "h1", "v1");
    const { zoomTo, step } = setup();
    await flush();
    // TTL refresh of the same combination (materializeVersion bump, no filter change).
    await step(() => settle(1, "h1", "v1", 2));
    expect(_layerExtentMock).not.toHaveBeenCalled();
    expect(zoomTo).not.toHaveBeenCalled();
  });

  it("AZ-HOOK-8: unmount while the extent request is in flight aborts it and never fits", async () => {
    let captured: AbortSignal | undefined;
    let resolve: ((v: unknown) => void) | undefined;
    _layerExtentMock.mockImplementation((_req: unknown, signal: AbortSignal) => {
      captured = signal;
      return new Promise((r) => {
        resolve = r;
      });
    });
    const { zoomTo, step, hook } = setup();
    await step(() => useFilterStore.getState().addFilter(1, filter("A")));
    await step(() => settle(1, "h1", "v1"));
    expect(_layerExtentMock).toHaveBeenCalledTimes(1);
    expect(captured?.aborted).toBe(false);

    hook.unmount();
    expect(captured?.aborted).toBe(true);
    resolve?.({ bounds: B1, count: 1 });
    await flush();
    expect(zoomTo).not.toHaveBeenCalled();
  });
});
