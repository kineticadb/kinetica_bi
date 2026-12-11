import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, act } from "@testing-library/react";
import fs from "fs";
import path from "path";
import type { WidgetDto, DashboardLayerDto } from "../../api/client";
import { DashboardContextProvider } from "../DashboardContext";

// Captured props from mocked LayersLegendPanel
let lastLayersLegendPanelProps: {
  layers: unknown[];
  showChevron?: boolean;
  collapsed: boolean;
  corner: string;
} | null = null;
vi.mock("../LayersLegendPanel", () => ({
  LayersLegendPanel: (props: any) => {
    lastLayersLegendPanelProps = props;
    return <div data-testid="mocked-layers-legend-panel" />;
  },
}));

// Zustand store mock — provides hook + getState
const _storeState: { layers: DashboardLayerDto[] } = { layers: [] };
vi.mock("../../store/dashboardLayersStore", () => {
  const hook = (selector: (s: { layers: DashboardLayerDto[] }) => unknown) =>
    selector(_storeState);
  (hook as any).getState = () => _storeState;
  (hook as any).setState = (patch: Partial<typeof _storeState>) => {
    Object.assign(_storeState, patch);
  };
  return { useDashboardLayersStore: hook };
});

// Phase 118: read-only mapCurrentViewStore mock (LegendRenderer never writes to it).
// Mirrors MapConfigPanel.spec.tsx:44-50. `views` is mutated per-test to simulate the bound map
// being mounted (entry present) or not mounted (key absent — the real store's only "unavailable"
// shape, since clear()/reset() delete rather than sentinel).
const _currentViewState = {
  views: {} as Record<number, { center: [number, number]; zoom: number } | undefined>,
};
vi.mock("../../store/mapCurrentViewStore", () => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  useMapCurrentViewStore: (selector: (s: any) => any) => selector(_currentViewState),
}));

// Import LegendRenderer AFTER the mocks. widgetActionStore + dynamicViewStore are the
// REAL stores (not mocked) — default empty, seeded explicitly in the overlay test below.
import LegendRenderer from "./LegendRenderer";
import { useH3LayerStore } from "../../store/h3LayerStore";
import { useBoundaryLayerStore } from "../../store/boundaryLayerStore";
import { useWidgetActionStore } from "../../store/widgetActionStore";

function makeWidget(overrides: Partial<WidgetDto>): WidgetDto {
  return {
    id: 100,
    dashboard_id: 1,
    title: "Legend",
    type: "legend",
    position: 0,
    config: {},
    created_at: "",
    updated_at: "",
    ...overrides,
  };
}

function makeLayer(
  id: number,
  extras: Partial<DashboardLayerDto> = {},
): DashboardLayerDto {
  return {
    id,
    dashboard_id: 1,
    table_id: 1,
    layer_index: 0,
    config: {},
    cb_config: null,
    info_enabled: 1,
    dynamic_view_id: null,
    ...extras,
  } as DashboardLayerDto;
}

function renderWithContext(
  widget: WidgetDto,
  widgets: WidgetDto[],
  onConfigureWidget?: (w: WidgetDto) => void,
) {
  return render(
    <DashboardContextProvider
      dashboardId={1}
      widgets={widgets}
      dynamicViews={[]}
      retryDynamicView={() => {}}
    >
      <LegendRenderer widget={widget} onConfigureWidget={onConfigureWidget} />
    </DashboardContextProvider>,
  );
}

beforeEach(() => {
  _storeState.layers = [];
  lastLayersLegendPanelProps = null;
  _currentViewState.views = {};
  // Reset the real action-engine overlay store between tests (prevents bleed).
  useWidgetActionStore.setState({ layerOverrides: {} });
});

describe("LegendRenderer (Phase 42 / WIDGET-V17-01..05)", () => {
  it("Test 1: orphan UI when sourceMapWidgetId is undefined", () => {
    const legendWidget = makeWidget({ id: 100, type: "legend", config: {} });
    const mapA = makeWidget({ id: 1, type: "map", title: "Map A" });
    renderWithContext(legendWidget, [mapA, legendWidget]);
    expect(
      screen.getByText("Source map widget not found. Reconfigure the legend."),
    ).toBeTruthy();
    // Reconfigure button hidden when onConfigureWidget is undefined (GATE-V18-04 clean-hide)
    expect(screen.queryByRole("button", { name: "Reconfigure" })).toBeNull();
    expect(screen.queryByTestId("mocked-layers-legend-panel")).toBeNull();
  });

  it("Test 2: orphan UI when bound widget id not in widgets list (deleted)", () => {
    const legendWidget = makeWidget({
      id: 100,
      type: "legend",
      config: { sourceMapWidgetId: 999 },
    });
    const otherMap = makeWidget({ id: 1, type: "map" });
    renderWithContext(legendWidget, [otherMap, legendWidget]);
    expect(
      screen.getByText("Source map widget not found. Reconfigure the legend."),
    ).toBeTruthy();
  });

  it("Test 3: orphan UI when bound widget is non-map (defensive)", () => {
    const legendWidget = makeWidget({
      id: 100,
      type: "legend",
      config: { sourceMapWidgetId: 5 },
    });
    const barWidget = makeWidget({ id: 5, type: "bar" });
    renderWithContext(legendWidget, [barWidget, legendWidget]);
    expect(
      screen.getByText("Source map widget not found. Reconfigure the legend."),
    ).toBeTruthy();
  });

  it("Test 4: Reconfigure button calls onConfigureWidget(legendWidget)", () => {
    const onConfigure = vi.fn();
    const legendWidget = makeWidget({ id: 100, type: "legend", config: {} });
    renderWithContext(legendWidget, [legendWidget], onConfigure);
    const btn = screen.getByRole("button", { name: "Reconfigure" });
    fireEvent.click(btn);
    expect(onConfigure).toHaveBeenCalledTimes(1);
    expect(onConfigure).toHaveBeenCalledWith(legendWidget);
  });

  it("Test 5: happy path — bound map with no includedLayerIds renders all store layers", () => {
    _storeState.layers = [makeLayer(10), makeLayer(20)];
    const mapA = makeWidget({ id: 1, type: "map", config: {} });
    const legendWidget = makeWidget({
      id: 100,
      type: "legend",
      config: { sourceMapWidgetId: 1 },
    });
    renderWithContext(legendWidget, [mapA, legendWidget]);
    expect(screen.getByTestId("mocked-layers-legend-panel")).toBeTruthy();
    expect(
      (
        lastLayersLegendPanelProps?.layers as Array<{
          layer: DashboardLayerDto;
        }>
      )?.length,
    ).toBe(2);
    expect(screen.queryByText(/Source map widget not found/)).toBeNull();
  });

  it("Test 6: happy path — bound map with includedLayerIds filters layers", () => {
    _storeState.layers = [makeLayer(42), makeLayer(99)];
    const mapA = makeWidget({
      id: 1,
      type: "map",
      config: { includedLayerIds: [42] },
    });
    const legendWidget = makeWidget({
      id: 100,
      type: "legend",
      config: { sourceMapWidgetId: 1 },
    });
    renderWithContext(legendWidget, [mapA, legendWidget]);
    const layers = lastLayersLegendPanelProps?.layers as Array<{
      layer: DashboardLayerDto;
    }>;
    expect(layers.length).toBe(1);
    expect(layers[0].layer.id).toBe(42);
  });

  it("Test 7: LayersLegendPanel receives showChevron=false, collapsed=false, corner='top-right'", () => {
    _storeState.layers = [makeLayer(10)];
    const mapA = makeWidget({ id: 1, type: "map", config: {} });
    const legendWidget = makeWidget({
      id: 100,
      type: "legend",
      config: { sourceMapWidgetId: 1 },
    });
    renderWithContext(legendWidget, [mapA, legendWidget]);
    expect(lastLayersLegendPanelProps?.showChevron).toBe(false);
    expect(lastLayersLegendPanelProps?.collapsed).toBe(false);
    expect(lastLayersLegendPanelProps?.corner).toBe("top-right");
  });

  it("Test 8: live cb_config update propagates via legendKey", () => {
    _storeState.layers = [makeLayer(10, { cb_config: null })];
    const mapA = makeWidget({ id: 1, type: "map", config: {} });
    const legendWidget = makeWidget({
      id: 100,
      type: "legend",
      config: { sourceMapWidgetId: 1 },
    });
    const { rerender } = renderWithContext(legendWidget, [mapA, legendWidget]);
    const initialLayer = (
      lastLayersLegendPanelProps?.layers as Array<{ layer: DashboardLayerDto }>
    )[0].layer;
    expect(initialLayer.cb_config).toBeNull();
    // Simulate store mutation
    _storeState.layers = [
      makeLayer(10, {
        cb_config:
          '{"attr":"x","valsType":"numeric","breaks":[{"value":10,"color":"FFFF0000"}]}',
      }),
    ];
    rerender(
      <DashboardContextProvider
        dashboardId={1}
        widgets={[mapA, legendWidget]}
        dynamicViews={[]}
        retryDynamicView={() => {}}
      >
        <LegendRenderer widget={legendWidget} />
      </DashboardContextProvider>,
    );
    const updatedLayer = (
      lastLayersLegendPanelProps?.layers as Array<{ layer: DashboardLayerDto }>
    )[0].layer;
    expect(updatedLayer.cb_config).toContain("FFFF0000");
  });

  it("Test 9: empty store layers + bound map renders LayersLegendPanel (NOT orphan)", () => {
    _storeState.layers = [];
    const mapA = makeWidget({ id: 1, type: "map", config: {} });
    const legendWidget = makeWidget({
      id: 100,
      type: "legend",
      config: { sourceMapWidgetId: 1 },
    });
    renderWithContext(legendWidget, [mapA, legendWidget]);
    expect(screen.getByTestId("mocked-layers-legend-panel")).toBeTruthy();
    expect(screen.queryByText(/Source map widget not found/)).toBeNull();
    expect((lastLayersLegendPanelProps?.layers as unknown[]).length).toBe(0);
  });

  it("Test 10: reads OVERLAY-MERGED layers (applyLayerOverrides) so an action-engine layerOverride is reflected — parity with the map (v1.14 fix)", () => {
    // Layer 12 persists renderMode=classbreak but NO cb_config in the store; an active
    // layerOverride (radio/control) supplies the cb_config. The map renders breaks from
    // the overlay; before the fix the standalone legend read the raw store and showed
    // "No breaks configured". Now it must surface the overlay-merged cb_config.
    const overlayCb = JSON.stringify({
      attr: "val",
      valsType: "numeric",
      breaks: [{ value: 0, min: 0, max: 10, color: "FF00FF00", label: "" }],
    });
    _storeState.layers = [
      makeLayer(12, { config: { renderMode: "classbreak" }, cb_config: null }),
    ];
    useWidgetActionStore.setState({
      layerOverrides: { 12: { cb_config: overlayCb } },
    });
    const mapA = makeWidget({ id: 1, type: "map", config: { includedLayerIds: [12] } });
    const legendWidget = makeWidget({ id: 100, config: { sourceMapWidgetId: 1 } });
    renderWithContext(legendWidget, [mapA, legendWidget]);

    const layers = lastLayersLegendPanelProps?.layers as { layer: DashboardLayerDto }[];
    expect(layers).toHaveLength(1);
    // The overlay cb_config is merged onto the resolved layer (NOT the raw store null).
    expect(layers[0].layer.cb_config).toBe(overlayCb);
  });

  it("Test 10b: source merges overlays via applyLayerOverrides + subscribes to the action store", () => {
    const source = fs.readFileSync(
      path.resolve(__dirname, "LegendRenderer.tsx"),
      "utf-8",
    );
    expect(source).toMatch(/applyLayerOverrides\(allLayers, layerOverrides\)/);
    expect(source).toMatch(/useWidgetActionStore\(\(s\) => s\.layerOverrides\)/);
    // The removed primitive legendKey selector must be gone.
    expect(source).not.toMatch(/const legendKey = useDashboardLayersStore/);
  });

  it("Test 11: global.css contains .legend-widget-* selectors", () => {
    const css = fs.readFileSync(
      path.resolve(__dirname, "..", "..", "styles", "global.css"),
      "utf-8",
    );
    expect(css).toMatch(/\.legend-widget-body/);
    expect(css).toMatch(/\.legend-widget-orphan/);
    expect(css).toMatch(/\.legend-widget-orphan-message/);
    expect(css).toMatch(/\.legend-widget-orphan-reconfigure/);
  });

  it("ZLR1: bound map mounted at zoom 10.5 (out of [3,10]) — zoomActive false, zoomRange preserved", () => {
    _storeState.layers = [makeLayer(1, { config: { minZoom: 3, maxZoom: 10 } })];
    _currentViewState.views = { 7: { center: [0, 0], zoom: 10.5 } };
    const mapA = makeWidget({ id: 7, type: "map", config: {} });
    const legendWidget = makeWidget({
      id: 100,
      type: "legend",
      config: { sourceMapWidgetId: 7 },
    });
    renderWithContext(legendWidget, [mapA, legendWidget]);
    const layers = lastLayersLegendPanelProps?.layers as Array<{
      zoomActive?: boolean;
      zoomRange?: { minZoom?: number; maxZoom?: number };
    }>;
    expect(layers[0].zoomActive).toBe(false);
    expect(layers[0].zoomRange).toEqual({ minZoom: 3, maxZoom: 10 });
  });

  it("ZLR1b: bound map mounted at zoom 2.9 (in range) — zoomActive true, matching the map's own fractional-boundary answer (ZLGND-V123-05/06)", () => {
    _storeState.layers = [makeLayer(1, { config: { minZoom: 3, maxZoom: 10 } })];
    _currentViewState.views = { 7: { center: [0, 0], zoom: 2.9 } };
    const mapA = makeWidget({ id: 7, type: "map", config: {} });
    const legendWidget = makeWidget({
      id: 100,
      type: "legend",
      config: { sourceMapWidgetId: 7 },
    });
    renderWithContext(legendWidget, [mapA, legendWidget]);
    const layers = lastLayersLegendPanelProps?.layers as Array<{
      zoomActive?: boolean;
    }>;
    expect(layers[0].zoomActive).toBe(true);
  });

  it("ZLR2: bound map NOT mounted (views is {}, the real unavailable shape) — zoomActive undefined, NOT false", () => {
    _storeState.layers = [makeLayer(1, { config: { minZoom: 3, maxZoom: 10 } })];
    _currentViewState.views = {}; // never a stale entry — clear()/reset() delete, never sentinel
    const mapA = makeWidget({ id: 7, type: "map", config: {} });
    const legendWidget = makeWidget({
      id: 100,
      type: "legend",
      config: { sourceMapWidgetId: 7 },
    });
    renderWithContext(legendWidget, [mapA, legendWidget]);
    const layers = lastLayersLegendPanelProps?.layers as Array<{
      zoomActive?: boolean;
      zoomRange?: { minZoom?: number; maxZoom?: number };
    }>;
    expect(layers[0].zoomActive).toBeUndefined();
    expect(layers[0].zoomRange).toEqual({ minZoom: 3, maxZoom: 10 });
  });

  it("ZLR3: the fourth state (bound map not mounted) is NOT the orphan state — the binding is valid, only the live zoom is missing", () => {
    _storeState.layers = [makeLayer(1, { config: { minZoom: 3, maxZoom: 10 } })];
    _currentViewState.views = {};
    const mapA = makeWidget({ id: 7, type: "map", config: {} });
    const legendWidget = makeWidget({
      id: 100,
      type: "legend",
      config: { sourceMapWidgetId: 7 },
    });
    renderWithContext(legendWidget, [mapA, legendWidget]);
    expect(screen.getByTestId("mocked-layers-legend-panel")).toBeTruthy();
    expect(screen.queryByText(/Source map widget not found/)).toBeNull();
    expect(document.querySelector(".legend-widget-orphan")).toBeNull();
    expect(screen.queryByRole("button", { name: "Reconfigure" })).toBeNull();
  });
});

describe("Phase 134 session layer read path (legend)", () => {
  const legendIds = () =>
    (lastLayersLegendPanelProps?.layers as Array<{ layer: DashboardLayerDto }>).map((r) => r.layer.id);
  const mk = () => {
    const mapA = makeWidget({ id: 1, type: "map", config: {} });
    const legendWidget = makeWidget({ id: 100, type: "legend", config: { sourceMapWidgetId: 1 } });
    return { mapA, legendWidget };
  };

  it("AIREAD-LEG-1: session remove_layer drops the legend row; reset restores it", async () => {
    const h = await import("../../test/aiSessionHarness");
    const { useAiSessionStore } = await import("../../store/aiSessionStore");
    useAiSessionStore.getState().reset();
    _storeState.layers = [makeLayer(7), makeLayer(8)];
    const { mapA, legendWidget } = mk();
    const ui = () => (
      <DashboardContextProvider dashboardId={1} widgets={[mapA, legendWidget]} dynamicViews={[]} retryDynamicView={() => {}}>
        <LegendRenderer widget={legendWidget} />
      </DashboardContextProvider>
    );
    const { rerender } = render(ui());
    expect(legendIds()).toEqual([7, 8]); // positive control

    act(() => {
      useAiSessionStore.getState().approveRemoval(); // D-06: saved removal approved for this conversation
      h.runTurns(h.baselineFixture({ layers: [h.savedLayer(7), h.savedLayer(8)] }), [[h.removeLayerOp(7)]]);
    });
    rerender(ui());
    expect(legendIds()).toEqual([8]);

    act(() => {
      useAiSessionStore.getState().reset();
    });
    rerender(ui());
    expect(legendIds()).toEqual([7, 8]);
  });

  // Standalone Legend widget showed "Building hexagons…" / "Building boundaries…" forever: the runtime
  // classes live in the per-(map, layer) h3 / boundary stores and only the in-map legend read them.
  it("RTLEG-1: an h3 layer gets the bound map's runtime classes and value label", () => {
    _storeState.layers = [
      makeLayer(1, { config: { spatialMode: "latlon", latColumn: "lat", lonColumn: "lon", renderMode: "h3", h3: { agg: "count", resolution: "auto" } } }),
    ];
    useH3LayerStore.setState({
      slots: { "7:1": { key: "k", status: "ready", viewName: "_kbi_h3_v", resolution: 7, breaks: [10, 100], min: 1, max: 5000, cellCount: 3, expiresAt: 0, version: 1 } },
    });
    const mapA = makeWidget({ id: 7, type: "map", config: {} });
    const legendWidget = makeWidget({ id: 100, type: "legend", config: { sourceMapWidgetId: 7 } });
    renderWithContext(legendWidget, [mapA, legendWidget]);
    const layers = lastLayersLegendPanelProps?.layers as Array<{ layer: DashboardLayerDto; h3Label?: string }>;
    expect(layers[0].h3Label).toBe("Count");
    expect(JSON.parse(layers[0].layer.cb_config as string).breaks).toHaveLength(3);
    useH3LayerStore.setState({ slots: {} });
  });

  it("RTLEG-2: a boundaries layer gets the bound map's runtime classes; another map's slot is ignored", () => {
    _storeState.layers = [
      makeLayer(2, {
        config: {
          spatialMode: "wkt", wktColumn: "WKT", renderMode: "boundary",
          boundary: { keyColumn: "GEOID", points: { tableId: 1, lonColumn: "lon", latColumn: "lat", agg: "count" } },
        },
      }),
    ];
    useBoundaryLayerStore.setState({
      slots: { "9:2": { key: "k", status: "ready", viewName: "_kbi_bnd_v", hasValue: true, breaks: [1, 10], min: 0, max: 50, featureCount: 52, expiresAt: 0, version: 1 } },
    });
    const mapA = makeWidget({ id: 7, type: "map", config: {} });
    const legendWidget = makeWidget({ id: 100, type: "legend", config: { sourceMapWidgetId: 7 } });
    renderWithContext(legendWidget, [mapA, legendWidget]);
    let layers = lastLayersLegendPanelProps?.layers as Array<{ layer: DashboardLayerDto; boundaryLabel?: string }>;
    expect(layers[0].boundaryLabel).toBe("Count");
    expect(layers[0].layer.cb_config).toBeNull(); // map 7 has no view yet → still building
    act(() => {
      useBoundaryLayerStore.setState({
        slots: { "7:2": { key: "k", status: "ready", viewName: "_kbi_bnd_v", hasValue: true, breaks: [1, 10], min: 0, max: 50, featureCount: 52, expiresAt: 0, version: 1 } },
      });
    });
    layers = lastLayersLegendPanelProps?.layers as Array<{ layer: DashboardLayerDto; boundaryLabel?: string }>;
    expect(JSON.parse(layers[0].layer.cb_config as string).breaks.map((b: { label: string }) => b.label)).toEqual(["0", "1 – 10", "10 – 50"]);
    useBoundaryLayerStore.setState({ slots: {} });
  });
});
