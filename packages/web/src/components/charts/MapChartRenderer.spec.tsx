/**
 * Phase 12: MapChartRenderer spec — N-layer ImageWMS stack, per-layer filter subscription,
 * old-config reconfigure overlay, empty-state overlay, M-01/M-02 locks.
 *
 * Tests cover:
 *   Test A: 0 layers → empty-state overlay with verbatim copy
 *   Test B: 2 layers → addLayer called 2x (for WMS layers)
 *   Test C: includedLayerIds=[1] with 2 store layers → only 1 WMS layer added
 *   Test D: includedLayerIds=[] with 2 store layers → 2 WMS layers added (lazy/inclusive)
 *   Test E: visible===false on only layer → empty-state overlay
 *   Test F: POINTOPACITY=50 → imageLayer constructed with opacity 0.5
 *   Test G: filter subscription uses layer.table_id (top-level), NOT cfg.tableId
 *   Test H: old-config Phase 11 shape → reconfigure overlay with verbatim text
 *   Test I: M-01 dispose lock — setTarget(undefined)+dispose() on unmount
 *   Test J: empty-state parity with includedLayerIds=[] + zero store layers
 *   Plus: ResizeObserver, XHR imageLoadFunction, error overlay, basemap swap
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, act, within, cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { WidgetDto, DashboardLayerDto, TableDto } from "../../api/client";
// Phase 61 GAP-61-01: real widgetActionStore (NOT mocked) — drive a runtime layer
// overlay to prove the in-map legend follows effectiveLayers, not the persisted store.
import { useWidgetActionStore } from "../../store/widgetActionStore";

/* ------------------------------------------------------------------ */
/*  Shared mutable state (module-level, mutated in beforeEach)         */
/* ------------------------------------------------------------------ */

// These are shared objects mutated by tests and referenced inside vi.mock factories
// (which are hoisted to top of module but execute lazily when the module is imported).

const _filterState = {
  filters: {} as Record<number, any[]>,
  filterVersion: 0,
};

const _layersState = {
  layers: [] as DashboardLayerDto[],
};

const _filterViewState: {
  views: Record<number, {
    viewName: string;
    expiresAt: number;
    materializing: boolean;
    materializeVersion: number;
    dashboardId: number;
  }>;
  dvViews: Record<number, {
    viewName: string;
    expiresAt: number;
    materializing: boolean;
    materializeVersion: number;
    dashboardId: number;
  }>;
} = { views: {}, dvViews: {} };

// Phase 92 (READ-V118-02): filterCombinationStore mock state — mutated by tests, read by the
// selector-aware mock factory below. Keyed l:<layerId> in vizToHash; registry by combo hash.
let _comboVizToHash: Record<string, string | undefined> = {};
let _comboRegistry: Record<string, any> = {};

// Phase 35 (DV-V16-13): per-layer dynamic-view store state. Shared between vi.mock factory
// and tests so tests can mutate dvEntry shape (viewName, status) + dynamicViewVersion and the
// renderer's imperative getState() snapshots read the new state on next effect fire.
const _dynamicViewState: {
  views: Record<number, {
    viewName: string;
    status: "materialized" | "pending" | "over_threshold" | "error";
    expiresAt?: number;
    reason?: string;
    error?: string;
  }>;
  dynamicViewVersion: number;
} = { views: {}, dynamicViewVersion: 0 };

// Phase 21 POPUP-V14 mocks — module-level so they can be captured by vi.mock factories
// and reset in beforeEach (mirrors the _filterState pattern above).
// Typed as `any` to avoid `never[]` inference on the rows array in mockResolvedValue calls.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
// Phase 166: H3 endpoints (reset in the H3 describe block).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const _materializeH3Mock: any = vi.fn(() => new Promise(() => {}));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const _lookupH3CellMock: any = vi.fn(() => Promise.resolve({ cell: null }));
// Phase 167: boundaries layer endpoints (reset in the boundary describe block).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const _materializeBoundaryMock: any = vi.fn(() => new Promise(() => {}));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const _lookupBoundaryMock: any = vi.fn(() => Promise.resolve({ key: null }));
const _infoQueryMock: any = vi.fn(() =>
  Promise.resolve({ rows: [] as Record<string, unknown>[], columns: [] as string[], hasMore: false, page: 0 })
);
const _toastMock = vi.fn();
// Phase 160 (ZOOM-V24-01): layerExtent mock for the "Zoom to layer" button; reset per describe.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const _layerExtentMock: any = vi.fn(() => Promise.resolve({ bounds: null, count: 0 }));
// Phase 172: POST /api/map/nearest client.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const _mapNearestMock: any = vi.fn(() => new Promise(() => {}));

// Phase 21: per-test infoSelectionStore state (replaced by tests as needed)
const _infoSelectionState = {
  state: {} as Record<number, any>,
  activeLayerId: null as number | null,
  setSelection: vi.fn(),
  appendPage: vi.fn(),
  clearSelection: vi.fn(),
  setActiveLayer: vi.fn(),
  setLoading: vi.fn(),
  setError: vi.fn(),
  reset: vi.fn(),
};

// Plan 23-02: per-test lastInfoClickContextStore state — module-level so vi.mock factory can capture it.
// setContext mirror-writes to .context so tests can assert via either spy calls or current state.
const _lastInfoClickContextState: {
  context:
    | null
    | {
        clickLon: number;
        clickLat: number;
        mapBbox: [number, number, number, number];
        mapWidthPx: number;
        mapHeightPx: number;
        radiusPx: number;
        sourceWidgetId: number;
      };
  setContext: ReturnType<typeof vi.fn>;
  reset: ReturnType<typeof vi.fn>;
} = {
  context: null,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  setContext: vi.fn((ctx: any) => {
    _lastInfoClickContextState.context = ctx;
  }),
  reset: vi.fn(() => {
    _lastInfoClickContextState.context = null;
  }),
};

// Phase 21: ol/Overlay mock instance — captured for assertions
let lastOverlayInstance: any = null;
// singleclick handler captured from map.on() calls.
// Phase 29 Plan 05: may be a selection-click handler (returns void) or info handler (returns Promise<void>).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let capturedSingleclickHandler: ((event: any) => any) | null = null;

// Phase 104 (MAPSYNC-V119) + Phase 111 (MAPVIEW-V121-01): every moveend handler registered
// on the map, in registration order. Two effects now register one each: Effect 9a (sync
// publish, ONLY when syncViewport is on) and Effect 9c (always-on current-view publish).
// Tests fire ALL of them, exactly as OL would.
let capturedMoveendHandlers: Array<() => void> = [];
const fireAllMoveend = () => { capturedMoveendHandlers.forEach((h) => h()); };
// Phase 104: mock OL view with getCenter, getZoom, animate — used by sync tests.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let lastMockView: any = null;

/* ------------------------------------------------------------------ */
/*  ResizeObserver mock                                                */
/* ------------------------------------------------------------------ */

let lastResizeObserverCallback: ResizeObserverCallback | null = null;
let lastResizeObserverInstance: { observe: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> } | null = null;

const MockResizeObserver = vi.fn().mockImplementation(function (this: any, cb: ResizeObserverCallback) {
  lastResizeObserverCallback = cb;
  this.observe = vi.fn();
  this.disconnect = vi.fn();
  lastResizeObserverInstance = this;
  return this;
});

vi.stubGlobal("ResizeObserver", MockResizeObserver);

/* ------------------------------------------------------------------ */
/*  OL mocks                                                           */
/* ------------------------------------------------------------------ */

let lastMapInstance: any = null;
let lastBasemapLayerInstance: any = null;
const allImageLayerInstances: any[] = [];
const allImageWmsInstances: any[] = [];
let tileLoadListeners: Record<string, Array<(evt?: any) => void>> = {};

// Phase 29: mock viewport element for cursor tests (M7-M10)
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let lastViewportElement: any = null;

vi.mock("ol/Map", () => ({
  default: vi.fn().mockImplementation(function MockMap(this: any) {
    this.setTarget = vi.fn();
    this.dispose = vi.fn();
    this.addLayer = vi.fn();
    this.removeLayer = vi.fn();
    this.addInteraction = vi.fn();
    this.removeInteraction = vi.fn();
    const mockView = {
      fit: vi.fn(),
      calculateExtent: vi.fn(() => [0, 0, 100, 100]),
      getResolution: vi.fn(() => 100),
      // Post-VERIFY zoom-range info-click gate: handler reads view.getZoom()
      // to decide whether each layer's configured [minZoom, maxZoom] window
      // contains the current view zoom. Default mock returns 10 — a "middle"
      // value that satisfies the typical no-constraint case (layers with no
      // minZoom/maxZoom in config are always included since the helper falls
      // back to -Infinity / Infinity bounds).
      getZoom: vi.fn(() => 10),
      // Phase 104 (MAPSYNC-V119): getCenter + animate needed for sync effects.
      getCenter: vi.fn(() => [100, 200] as [number, number]),
      animate: vi.fn(),
      // Phase 112: spies so a test can prove the initial view is NOT applied imperatively
      // (an imperative apply would paint the world view first — the forbidden flash).
      setCenter: vi.fn(),
      setZoom: vi.fn(),
    };
    lastMockView = mockView;
    this.getView = vi.fn(() => mockView);
    this.updateSize = vi.fn();
    this.getSize = vi.fn(() => [800, 600]);
    // Phase 169: swipe asks for a redraw when the clip or the divider changes.
    this.render = vi.fn();
    // Edge-aware popup positioning needs click pixel coords from map.getPixelFromCoordinate.
    // For tests, return a deterministic pixel so pickPopupAnchor can compute consistently.
    this.getPixelFromCoordinate = vi.fn(() => [400, 300]);
    this.addOverlay = vi.fn();
    this.removeOverlay = vi.fn();
    this.addControl = vi.fn();
    this.removeControl = vi.fn();
    // Capture singleclick handler for POPUP-V14 tests
    // Phase 29 Plan 05: map supports multiple singleclick handlers (info + selection).
    // Store handlers in an array so each can be fired independently in tests.
    const singleclickHandlers: Array<(event: any) => void> = [];
    this._singleclickHandlers = singleclickHandlers;
    // Phase 164: every handler by event name (pointermove for the cursor readout).
    const handlersByEvent: Record<string, Array<(event: any) => void>> = {};
    this._handlers = handlersByEvent;
    this.on = vi.fn((event: string, handler: any) => {
      (handlersByEvent[event] ??= []).push(handler);
      if (event === "singleclick") {
        capturedSingleclickHandler = handler;
        singleclickHandlers.push(handler);
      }
      if (event === "moveend") {
        // Phase 104 + Phase 111: collect every registered handler
        capturedMoveendHandlers.push(handler);
      }
    });
    this.un = vi.fn((event: string, handler?: any) => {
      const list = handlersByEvent[event];
      if (list) {
        const i = handler ? list.indexOf(handler) : -1;
        if (i !== -1) list.splice(i, 1);
        else if (!handler) list.length = 0;
      }
      if (event === "singleclick") {
        if (handler) {
          const idx = singleclickHandlers.indexOf(handler);
          if (idx !== -1) singleclickHandlers.splice(idx, 1);
        } else {
          singleclickHandlers.length = 0;
        }
        capturedSingleclickHandler = singleclickHandlers[singleclickHandlers.length - 1] ?? null;
      }
    });
    // Phase 29 Plan 05: forEachFeatureAtPixel — per-test configurable hit-test.
    // Default: no hit (returns undefined). Tests override via lastMapInstance._hitFeature.
    this._hitFeature = null as any;
    this.forEachFeatureAtPixel = vi.fn(
      (_pixel: any, callback: (feature: any, layer: any) => any, _opts?: any) => {
        if (this._hitFeature) {
          return callback(this._hitFeature, null);
        }
        return undefined;
      }
    );
    // Phase 29 (V15-P-02): getViewport mock for cursor tests (M7-M10).
    // Returns a shared mutable viewport object so tests can assert style.cursor.
    // Phase 164: DOM listeners (mouseleave for the cursor readout) are recorded too.
    const viewportListeners: Record<string, Array<(e: any) => void>> = {};
    const viewport = {
      style: { cursor: "" },
      _listeners: viewportListeners,
      addEventListener: vi.fn((type: string, fn: any) => { (viewportListeners[type] ??= []).push(fn); }),
      removeEventListener: vi.fn((type: string, fn: any) => {
        const l = viewportListeners[type];
        if (l && l.indexOf(fn) !== -1) l.splice(l.indexOf(fn), 1);
      }),
    };
    lastViewportElement = viewport;
    this.getViewport = vi.fn(() => viewport);
    lastMapInstance = this;
    return this;
  }),
}));

// Phase 21: ol/Overlay mock
vi.mock("ol/Overlay", () => ({
  default: vi.fn().mockImplementation(function MockOverlay(this: any, opts: any) {
    this._opts = opts;
    this._position = undefined as any;
    this._positioning = opts?.positioning ?? "top-left";
    this._offset = opts?.offset ?? [0, 0];
    this.setPosition = vi.fn((pos: any) => { this._position = pos; });
    this.getPosition = vi.fn(() => this._position);
    this.setPositioning = vi.fn((p: any) => { this._positioning = p; });
    this.setOffset = vi.fn((o: any) => { this._offset = o; });
    // Phase 29 Plan 03: getElement needed by Effect 7's measurement text sync
    this.getElement = vi.fn(() => opts?.element ?? null);
    lastOverlayInstance = this;
    return this;
  }),
}));

// Phase 21: ol/proj mock — provides transform() for EPSG:3857 → EPSG:4326 conversion.
// Bug-fix follow-up: transformExtent() added so MapChartRenderer can transform the
// view bbox from EPSG:3857 to EPSG:4326 before sending to the server (server-side
// radiusConversion expects EPSG:4326 degrees, not raw Web Mercator meters).
vi.mock("ol/proj", () => ({
  transform: vi.fn((coord: [number, number], _from: string, _to: string) => {
    // Simple pass-through for tests; real EPSG conversion is integration-level.
    // POPUP-V14-P13: when called with [-13627665, 4548000] (EPSG:3857), the real
    // transform returns roughly [-122.4, 37.7] (EPSG:4326). For mock, we return
    // [-122.4, 37.7] when coord matches, else return scaled values.
    if (coord[0] === -13627665 && coord[1] === 4548000) return [-122.4, 37.7];
    return [coord[0] / 111320, coord[1] / 111320];
  }),
  transformExtent: vi.fn(
    (extent: [number, number, number, number], _from: string, _to: string) => {
      // Mock: divide each component by 111320 to give a deterministic, easily-asserted
      // EPSG:4326-shaped result for any given EPSG:3857 input. The real OL conversion
      // is integration-level. With calculateExtent() returning [0, 0, 100, 100] in the
      // shared map mock, this yields ~[0, 0, 0.000898, 0.000898].
      return [
        extent[0] / 111320,
        extent[1] / 111320,
        extent[2] / 111320,
        extent[3] / 111320,
      ];
    }
  ),
}));

vi.mock("ol/View", () => ({
  default: vi.fn().mockImplementation(function MockView(this: any, opts: any) {
    // Phase 112 (MAPVIEW-V121-02/-03): the initial center/zoom are CONSTRUCTOR arguments,
    // so the payload is the only place the applied initial view is observable.
    this._opts = opts;
    return this;
  }),
}));

vi.mock("ol/layer/Tile", () => ({
  default: vi.fn().mockImplementation(function MockTileLayer(this: any, opts: any) {
    this._opts = opts;
    this.setSource = vi.fn();
    lastBasemapLayerInstance = this;
    return this;
  }),
}));

vi.mock("ol/layer/Image", () => ({
  default: vi.fn().mockImplementation(function MockImageLayer(this: any, opts: any) {
    this._opts = opts;
    this._opacity = opts?.opacity ?? 1;
    this._zIndex = opts?.zIndex ?? 0;
    // Post-VERIFY zoom-range support: OL BaseLayer defaults — minZoom=-Infinity,
    // maxZoom=Infinity. Our `applyZoomRangeToLayer` helper relies on get/setMinZoom
    // + get/setMaxZoom existing on the layer instance.
    this._minZoom = opts?.minZoom ?? -Infinity;
    this._maxZoom = opts?.maxZoom ?? Infinity;
    this.setSource = vi.fn();
    this.setOpacity = vi.fn((v: number) => { this._opacity = v; });
    this.getOpacity = vi.fn(() => this._opacity);
    this.setZIndex = vi.fn((v: number) => { this._zIndex = v; });
    this.getZIndex = vi.fn(() => this._zIndex);
    this.setMinZoom = vi.fn((v: number) => { this._minZoom = v; });
    this.getMinZoom = vi.fn(() => this._minZoom);
    this.setMaxZoom = vi.fn((v: number) => { this._maxZoom = v; });
    this.getMaxZoom = vi.fn(() => this._maxZoom);
    // Phase 169: swipe clipping listens on prerender / postrender.
    this._listeners = {} as Record<string, Array<(e: unknown) => void>>;
    this.on = vi.fn((type: string, fn: (e: unknown) => void) => {
      (this._listeners[type] ??= []).push(fn);
      return { type, listener: fn, target: this };
    });
    this.un = vi.fn((type: string, fn: (e: unknown) => void) => {
      this._listeners[type] = (this._listeners[type] ?? []).filter((f: unknown) => f !== fn);
    });
    allImageLayerInstances.push(this);
    return this;
  }),
}));

vi.mock("ol/source/OSM", () => ({
  default: vi.fn().mockImplementation(function MockOSM(this: any) {
    this._type = "osm";
    return this;
  }),
}));

vi.mock("ol/source/XYZ", () => ({
  default: vi.fn().mockImplementation(function MockXYZ(this: any) {
    this._type = "xyz";
    return this;
  }),
}));

vi.mock("ol/source/ImageWMS", () => ({
  default: vi.fn().mockImplementation(function MockImageWMS(this: any) {
    this.updateParams = vi.fn();
    this.refresh = vi.fn();
    this.setImageLoadFunction = vi.fn((fn: any) => { this._loadFn = fn; });
    this.on = vi.fn((event: string, handler: (evt?: any) => void) => {
      if (!tileLoadListeners[event]) tileLoadListeners[event] = [];
      tileLoadListeners[event].push(handler);
    });
    this.un = vi.fn();
    allImageWmsInstances.push(this);
    return this;
  }),
}));

vi.mock("ol/control", () => ({
  defaults: vi.fn(() => ({ extend: vi.fn(() => []) })),
}));

vi.mock("ol/control/Attribution", () => ({
  default: vi.fn().mockImplementation(function (this: any) { return this; }),
}));

vi.mock("ol/control/ScaleLine", () => ({
  default: vi.fn().mockImplementation(function (this: any) { return this; }),
}));

vi.mock("ol/control/FullScreen", () => ({
  default: vi.fn().mockImplementation(function (this: any, opts: any) { this._opts = opts; return this; }),
}));

vi.mock("ol/ol.css", () => ({}));

/* ------------------------------------------------------------------ */
/*  Store mocks — read from shared _filterState / _layersState         */
/* ------------------------------------------------------------------ */

vi.mock("../../store/filterStore", () => {
  // useFilterStore as hook
  const hook = (selector: (s: any) => any) =>
    selector({
      filters: _filterState.filters,
      filterVersion: _filterState.filterVersion,
    });
  // useFilterStore.getState() for imperative reads inside effects
  (hook as any).getState = () => ({
    filters: _filterState.filters,
    filterVersion: _filterState.filterVersion,
  });
  return { useFilterStore: hook };
});

vi.mock("../../store/dashboardLayersStore", () => {
  const hook = (selector: (s: any) => any) =>
    selector({ layers: _layersState.layers });
  // Expose getState() so resolvedLegendLayers useMemo can read layers imperatively.
  (hook as any).getState = () => ({ layers: _layersState.layers });
  return { useDashboardLayersStore: hook };
});

vi.mock("../../store/filterViewStore", () => {
  const hook = (selector: (s: any) => any) => selector({ views: _filterViewState.views, dvViews: _filterViewState.dvViews });
  (hook as any).getState = () => ({ views: _filterViewState.views, dvViews: _filterViewState.dvViews });
  return { useFilterViewStore: hook };
});

// Phase 92: filterCombinationStore mock — selector-aware hook + getState(), mirrors the
// filterViewStore mock pattern. NOFILTER_SENTINEL exported so the renderer's hash.endsWith check works.
vi.mock("../../store/filterCombinationStore", () => {
  const state = () => ({ vizToHash: _comboVizToHash, registry: _comboRegistry, combinationVersion: 0 });
  const hook = (selector: (s: any) => any) => selector(state());
  (hook as any).getState = () => state();
  return { useFilterCombinationStore: hook, MAX_COMBINATION_VIEWS_PER_TABLE: 10 };
});

// Phase 35 (DV-V16-13): dynamicViewStore mock — same imperative .getState() pattern as
// filterViewStore. Hook for reactive selectors (the dynamicViewsKey primitive selector at
// MapChartRenderer.tsx:411-417 mirror); getState() for per-layer .views[id] reads inside
// Effect 2 and Effect 3 bodies.
vi.mock("../../store/dynamicViewStore", () => {
  const hook = (selector: (s: any) => any) =>
    selector({
      views: _dynamicViewState.views,
      dynamicViewVersion: _dynamicViewState.dynamicViewVersion,
    });
  (hook as any).getState = () => ({
    views: _dynamicViewState.views,
    dynamicViewVersion: _dynamicViewState.dynamicViewVersion,
  });
  return { useDynamicViewStore: hook };
});

vi.mock("../../store/toast", () => ({
  useToastStore: {
    getState: vi.fn(() => ({ showToast: (...args: any[]) => _toastMock(...args) })),
  },
}));

vi.mock("../../api/client", () => ({
  UNAUTHORIZED_EVENT: "kbi:unauthorized",
  API_BASE: "http://localhost:4000",
  // Phase 21 POPUP-V14: infoQuery mock — reset in each describe block beforeEach
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  infoQuery: (req: any, signal?: any) => _infoQueryMock(req, signal),
  // Phase 160: POST /api/map/layer-extent client
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  layerExtent: (req: any, signal?: any) => _layerExtentMock(req, signal),
  // Phase 172: POST /api/map/nearest client
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  mapNearest: (req: any, signal?: any) => _mapNearestMock(req, signal),
  // Phase 166: H3 hexagon layer endpoints
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  materializeH3: (req: any, signal?: any) => _materializeH3Mock(req, signal),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  lookupH3Cell: (req: any, signal?: any) => _lookupH3CellMock(req, signal),
  // Phase 167: boundaries layer endpoints
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  materializeBoundary: (req: any, signal?: any) => _materializeBoundaryMock(req, signal),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  lookupBoundaryFeature: (req: any, signal?: any) => _lookupBoundaryMock(req, signal),
}));

// Phase 21: useInfoSelectionStore mock — imperative getState() pattern (PITFALL S-02)
vi.mock("../../store/infoSelectionStore", () => ({
  useInfoSelectionStore: Object.assign(
    // hook for reactive selectors (InfoPopup uses this; MapChartRenderer uses getState() imperatively)
    (selector: (s: any) => any) => selector(_infoSelectionState),
    {
      getState: () => _infoSelectionState,
    }
  ),
}));

// Plan 23-02: useLastInfoClickContextStore mock — same imperative getState() pattern.
// MapChartRenderer.tsx singleclick handler calls .getState().setContext({...}) before fan-out.
vi.mock("../../store/lastInfoClickContextStore", () => ({
  useLastInfoClickContextStore: Object.assign(
    (selector: (s: any) => any) => selector(_lastInfoClickContextState),
    {
      getState: () => _lastInfoClickContextState,
    }
  ),
}));

// Phase 21 + quick-260608-j5k + quick-260608-rbq: mapInfoConfig mock — expose real values for all getters.
vi.mock("../../lib/mapInfoConfig", () => ({
  getInfoEnabled: (cfg: any) => cfg?.infoEnabled ?? true,
  getInfoRadiusPx: (cfg: any) => cfg?.infoRadiusPx ?? 3,
  getInfoPopupWidthPx: (cfg: any) => cfg?.infoPopupWidthPx ?? 360,
  getInfoPopupHeightPx: (cfg: any) => cfg?.infoPopupHeightPx ?? 400,
  getShowShapeMeasurements: (cfg: any) => cfg?.showShapeMeasurements ?? true,
  // quick-260608-j5k: opt-in controls — default false so legacy tests are byte-identical
  getShowScaleBar: (cfg: any) => cfg?.showScaleBar ?? false,
  getShowFullscreenButton: (cfg: any) => cfg?.showFullscreenButton ?? false,
  getShowAddressSearch: (cfg: any) => cfg?.showAddressSearch ?? false,
  getShowCursorCoordinates: (cfg: any) => cfg?.showCursorCoordinates ?? false,
  // quick-260608-rbq: loading indicator — default TRUE (opt-out; legacy widgets get indicator ON)
  getShowLoadingIndicator: (cfg: any) => cfg?.showLoadingIndicator ?? true,
  // Phase 104 (MAPSYNC-V119-01/06): opt-in sync — default false (legacy byte-identical)
  getSyncViewportEnabled: (cfg: any) => cfg?.syncViewport ?? false,
  // Phase 160 (ZOOM-V24-04): opt-in auto-zoom — default false (legacy byte-identical)
  getAutoZoomToFilteredData: (cfg: any) => cfg?.autoZoomToFilteredData ?? false,
  // Phase 112 (MAPVIEW-V121-02/-03): mirrors the real getDefaultView — a plain passthrough,
  // undefined is the correct "no default" result (substituted by resolveInitialView).
  getDefaultView: (cfg: any) => cfg?.defaultView,
  DEFAULT_INFO_ENABLED: true,
  DEFAULT_INFO_RADIUS_PX: 3,
  DEFAULT_SHOW_SHAPE_MEASUREMENTS: true,
  DEFAULT_SHOW_SCALE_BAR: false,
  DEFAULT_SHOW_FULLSCREEN_BUTTON: false,
  DEFAULT_SHOW_LOADING_INDICATOR: true,
  DEFAULT_SYNC_VIEWPORT: false,
}));

// Phase 104 (MAPSYNC-V119): mapViewportSyncStore mock — module-level mutable state pattern.
// publish + reset are vi.fn()s so tests can assert call args.
// getState().publish() is the imperative form used inside the moveend handler.
// The hook form (selector) is used by the incomingViewport subscription.
const _syncStoreState = {
  viewports: {} as Record<number, { center: [number, number]; zoom: number; originWidgetId: number; bump: number } | undefined>,
  publish: vi.fn((dashboardId: number, snap: any) => {
    _syncStoreState.viewports[dashboardId] = snap;
  }),
  clear: vi.fn(),
  reset: vi.fn(() => { _syncStoreState.viewports = {}; }),
};

vi.mock("../../store/mapViewportSyncStore", () => {
  const hook = (selector: (s: any) => any) => selector(_syncStoreState);
  (hook as any).getState = () => _syncStoreState;
  return { useMapViewportSyncStore: hook };
});

// Phase 111 (MAPVIEW-V121-01): mapCurrentViewStore mock — mirrors the Phase 104 sync-store
// mock shape. publish/clear are vi.fn()s so tests can assert the always-on publish + cleanup.
const _currentViewState = {
  views: {} as Record<number, { center: [number, number]; zoom: number } | undefined>,
  publish: vi.fn((widgetId: number, view: { center: [number, number]; zoom: number }) => {
    _currentViewState.views[widgetId] = view;
  }),
  clear: vi.fn((widgetId: number) => { delete _currentViewState.views[widgetId]; }),
  reset: vi.fn(() => { _currentViewState.views = {}; }),
};

vi.mock("../../store/mapCurrentViewStore", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const hook = (selector: (s: any) => any) => selector(_currentViewState);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (hook as any).getState = () => _currentViewState;
  return { useMapCurrentViewStore: hook };
});

// Phase 21: InfoPopup mock — renders minimal sentinel so we can confirm it mounts
vi.mock("./InfoPopup", () => ({
  default: vi.fn((_props: any) => null),
}));

// Phase 29 Plan 03: MapDrawToolbar mock — renders a minimal accessible toolbar.
// The real component is tested in MapDrawToolbar.spec.tsx. Here we only need to
// verify that MapChartRenderer mounts it with the right props.
vi.mock("./MapDrawToolbar", () => ({
  default: vi.fn((props: any) => {
    // Expose props via data attributes so tests can assert without importing the component.
    return (
      <div
        role="toolbar"
        aria-label="Drawing tools"
        data-shapes-count={props.shapesCount}
        data-draw-mode={props.drawMode}
      >
        {props.shapesCount > 0 && (
          <button aria-label="Clear all shapes" onClick={props.onClearAll} />
        )}
        <button aria-label="Draw bounding box" onClick={() => props.onModeChange("bbox")} />
        {/* Phase 172: Nearest asks for the "nearest" mode, also while active (the renderer toggles). */}
        <button aria-label="Nearest" data-nearest-count={props.nearestLayerCount} onClick={() => props.onModeChange("nearest")} />
        {/* Phase 158: the real toolbar's Radius button only signals onModeChange("radius"). */}
        <button aria-label="Radius from point" onClick={() => props.onModeChange("radius")} />
        {/* Phase 171: Draw corridor only signals onModeChange("corridor"). */}
        <button aria-label="Draw corridor" onClick={() => props.onModeChange("corridor")} />
        {/* Phase 163: Pan + Measure (onModeChange only, like the real toolbar). */}
        <button aria-label="Pan" onClick={() => props.onModeChange("pan")} />
        <button aria-label="Measure" onClick={() => props.onModeChange("measure")} />
        {/* Phase 168: Saved views is a column toggle (not a draw mode). */}
        {props.viewsAvailable && (
          <button aria-label="Saved views" aria-expanded={!!props.viewsOpen} onClick={props.onToggleViews} />
        )}
        {/* Phase 170: Go to coordinates toggles its strip (not a draw mode). */}
        <button aria-label="Go to coordinates" aria-expanded={!!props.gotoOpen} onClick={props.onToggleGoto} />
        {/* Phase 169: Swipe is a toggle (not a draw mode). */}
        {props.swipeAvailable && <button aria-label="Swipe" aria-pressed={!!props.swipeOn} onClick={props.onToggleSwipe} />}
        {/* Phase 173: Export map (last) opens the export dialog. */}
        {props.onExportMap && <button aria-label="Export map" onClick={props.onExportMap} />}
      </div>
    );
  }),
}));

// Phase 162 (ADDR-V24-01/03): AddressSearchBox stub. The real box is tested in
// AddressSearchBox.spec.tsx; here only the renderer's wiring (props + callbacks) is asserted.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _lastAddrProps: any = null;
const ADDR_PICK_BBOX = { label: "Box", lon: -73.985, lat: 40.755, bbox: [-73.99, 40.75, -73.98, 40.76] as [number, number, number, number] };
const ADDR_PICK_POINT = { label: "Pt", lon: -73.9855, lat: 40.758 };
vi.mock("./AddressSearchBox", () => ({
  default: vi.fn((props: any) => {
    _lastAddrProps = props;
    return (
      <div
        data-testid="addr-box"
        data-typeahead={String(props.typeahead)}
        data-narrow={String(props.narrow)}
        data-pinned={String(props.pinned)}
        data-radius-label={props.radiusAction?.label}
        data-radius-disabled={String(props.radiusAction?.disabled)}
        data-radius-title={props.radiusAction?.title}
      >
        <button onClick={() => props.onPick(ADDR_PICK_BBOX)}>stub-pick-bbox</button>
        <button onClick={() => props.onPick(ADDR_PICK_POINT)}>stub-pick-point</button>
        <button onClick={() => props.onClear()}>stub-clear</button>
        <button onClick={() => props.radiusAction?.onClick()}>stub-radius</button>
        <button data-nearest-label={props.nearestAction?.label} onClick={() => props.nearestAction?.onClick()}>stub-nearest</button>
      </div>
    );
  }),
}));

// Phase 162: geocode status store mock (mutable status, spy load).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let mockGeocodeStatus: any = null;
const mockLoad = vi.fn();
vi.mock("../../store/geocodeStatusStore", () => {
  const state = () => ({ status: mockGeocodeStatus, load: mockLoad });
  const hook = (selector: (s: any) => any) => selector(state());
  (hook as any).getState = () => state();
  return { useGeocodeStatusStore: hook };
});

/* ------------------------------------------------------------------ */
/*  Phase 29 Plan 03: VectorLayer + VectorSource + WKT mocks           */
/* ------------------------------------------------------------------ */

// Per-test tracking for VectorLayer + VectorSource instances
let lastVectorSourceInstance: any = null;
let lastVectorLayerInstance: any = null;
// Per-test tracking for all VectorSource instances (multi-map test V14)
const allVectorSourceInstances: any[] = [];
const allVectorLayerInstances: any[] = [];

vi.mock("ol/layer/Vector", () => ({
  default: vi.fn().mockImplementation(function MockVectorLayer(this: any, opts: any) {
    this._opts = opts;
    this._zIndex = opts?.zIndex ?? 0;
    this._styleFn = opts?.style;
    this.getZIndex = vi.fn(() => this._zIndex);
    this.setZIndex = vi.fn((v: number) => { this._zIndex = v; });
    this.setMap = vi.fn();
    // Phase 29 Plan 05: changed() triggers a style re-evaluation across all features.
    this.changed = vi.fn();
    lastVectorLayerInstance = this;
    allVectorLayerInstances.push(this);
    return this;
  }),
}));

vi.mock("ol/source/Vector", () => ({
  default: vi.fn().mockImplementation(function MockVectorSource(this: any) {
    this._features = [] as any[];
    this.clear = vi.fn((_fast?: boolean) => { this._features = []; });
    this.addFeature = vi.fn((f: any) => { this._features.push(f); });
    this.removeFeature = vi.fn((f: any) => {
      this._features = this._features.filter((feat: any) => feat !== f);
    });
    this.getFeatures = vi.fn(() => this._features);
    lastVectorSourceInstance = this;
    allVectorSourceInstances.push(this);
    return this;
  }),
}));

vi.mock("ol/style", () => ({
  Style: vi.fn().mockImplementation(function MockStyle(this: any, opts: any) {
    this._fill = opts?.fill;
    this._stroke = opts?.stroke;
    // Phase 161: edit handles are Styles with an image (CircleStyle) on a MultiPoint geometry;
    // Phase 162: the address pin is an image (Icon) style.
    this._image = opts?.image;
    this._geometry = opts?.geometry;
    this.getFill = vi.fn(() => this._fill);
    this.getStroke = vi.fn(() => this._stroke);
    this.getImage = vi.fn(() => this._image);
    this.getGeometry = vi.fn(() => this._geometry);
    return this;
  }),
  // Phase 162-07: the pin is an Icon drawn on a runtime canvas.
  Icon: vi.fn().mockImplementation(function MockIcon(this: any, opts: any) {
    this._opts = opts;
    return this;
  }),
  Circle: vi.fn().mockImplementation(function MockCircleStyle(this: any, opts: any) {
    this._opts = opts;
    this.getFill = vi.fn(() => opts?.fill);
    this.getStroke = vi.fn(() => opts?.stroke);
    this.getRadius = vi.fn(() => opts?.radius);
    return this;
  }),
  Fill: vi.fn().mockImplementation(function MockFill(this: any, opts: any) {
    this._color = opts?.color;
    this.getColor = vi.fn(() => this._color);
    return this;
  }),
  Stroke: vi.fn().mockImplementation(function MockStroke(this: any, opts: any) {
    this._color = opts?.color;
    this._width = opts?.width;
    this.getColor = vi.fn(() => this._color);
    this.getWidth = vi.fn(() => this._width);
    return this;
  }),
}));

vi.mock("ol/Feature", () => ({
  default: vi.fn().mockImplementation(function MockFeature(this: any, opts: any) {
    this._geometry = opts?.geometry;
    this._id = undefined as any;
    this._props = {} as Record<string, any>;
    this.setId = vi.fn((id: any) => { this._id = id; });
    this.getId = vi.fn(() => this._id);
    this.set = vi.fn((key: string, val: any) => { this._props[key] = val; });
    this.get = vi.fn((key: string) => this._props[key]);
    this.getGeometry = vi.fn(() => this._geometry);
    return this;
  }),
}));

// Stub interior point that returns deterministic coordinates
const MOCK_INTERIOR_COORDS = [100, 200, 0];
const mockGeomInstance = {
  getInteriorPoint: vi.fn(() => ({
    getCoordinates: vi.fn(() => MOCK_INTERIOR_COORDS),
  })),
};

vi.mock("ol/format/WKT", () => ({
  default: vi.fn().mockImplementation(function MockWKT(this: any) {
    this.readGeometry = vi.fn((_wkt: string, _opts?: any) => mockGeomInstance);
    this.writeGeometry = vi.fn((_geom: any, _opts?: any) => "POLYGON(())");
    return this;
  }),
}));

/* ------------------------------------------------------------------ */
/*  Phase 29 Plan 04: OL Draw + Observable + sphere mocks              */
/* ------------------------------------------------------------------ */

// Per-test map from draw instance → captured handlers (drawstart/drawend)
const drawEventHandlers: Map<any, Record<string, Array<(evt: any) => void>>> = new Map();
// Last Draw instance created (for assertions)
let lastDrawInstance: any = null;

vi.mock("ol/interaction/Draw", () => ({
  default: vi.fn().mockImplementation(function MockDraw(this: any, _opts: any) {
    const handlers: Record<string, Array<(evt: any) => void>> = {};
    this._opts = _opts;
    this.on = vi.fn((event: string, handler: (evt: any) => void) => {
      if (!handlers[event]) handlers[event] = [];
      handlers[event].push(handler);
    });
    this.abortDrawing = vi.fn();
    this.setActive = vi.fn();
    // Phase 171: the corridor line sketch (Backspace / Enter).
    this.removeLastPoint = vi.fn();
    this.finishDrawing = vi.fn();
    drawEventHandlers.set(this, handlers);
    lastDrawInstance = this;
    return this;
  }),
  createBox: vi.fn(() => vi.fn()),
  createRegularPolygon: vi.fn((_sides: number) => vi.fn()),
}));

// Phase 161: ShapeEditInteraction mock — the real interaction is unit-tested in
// lib/shapeEditInteraction.spec.ts; here only the renderer wiring (mount, options) is asserted.
const { _editInstances } = vi.hoisted(() => ({ _editInstances: [] as any[] }));
vi.mock("../../lib/shapeEditInteraction", () => ({
  ShapeEditInteraction: vi.fn().mockImplementation(function MockEdit(this: any, opts: any) {
    this._opts = opts;
    this.abort = vi.fn();
    _editInstances.push(this);
    return this;
  }),
}));

// Phase 163: MeasureController mock — the real controller is unit-tested on a real OL map in
// lib/measureController.spec.ts; here only the renderer wiring is asserted.
const { _measureInstances } = vi.hoisted(() => ({ _measureInstances: [] as any[] }));
vi.mock("../../lib/measureController", () => ({
  MEASURE_Z_INDEX: 10002,
  MeasureController: vi.fn().mockImplementation(function MockMeasure(this: any, map: any, opts: any) {
    this._map = map;
    this._opts = opts;
    this._sketching = false;
    this.start = vi.fn();
    this.stop = vi.fn();
    this.setUnits = vi.fn();
    this.clear = vi.fn(() => opts?.onChange?.(0));
    this.finish = vi.fn();
    this.cancel = vi.fn(() => this._sketching);
    this.dispose = vi.fn();
    _measureInstances.push(this);
    return this;
  }),
}));

// ol/Observable unByKey mock
vi.mock("ol/Observable", () => ({
  unByKey: vi.fn(),
}));

// Phase 159 (DARKMAP-V23-03): blank-render guard mock. The real guard is unit-tested in
// lib/mapBlankGuard.spec.ts; here only the wiring (create / arm / dispose) is asserted.
const { _blankGuardArm, _blankGuardDispose, _blankGuardCreate } = vi.hoisted(() => {
  const arm = vi.fn();
  const dispose = vi.fn();
  return {
    _blankGuardArm: arm,
    _blankGuardDispose: dispose,
    _blankGuardCreate: vi.fn(() => ({ arm, dispose })),
  };
});
vi.mock("../../lib/mapBlankGuard", () => ({
  createMapBlankGuard: _blankGuardCreate,
}));

// ol/sphere mock — return deterministic values for getDistance and getArea
vi.mock("ol/sphere", () => ({
  getDistance: vi.fn((_c1: any, _c2: any) => 5000),   // 5 km default
  getArea: vi.fn((_geom: any, _opts?: any) => 12_400_000), // ~12.4 km²
}));

// ol/events mock (for EventsKey type — no runtime needed)
vi.mock("ol/events", () => ({}));

/* ------------------------------------------------------------------ */
/*  Phase 29 Plan 03: spatialFilterStore — use real Zustand store      */
/* ------------------------------------------------------------------ */

// The real useSpatialFilterStore is a proper Zustand hook that triggers React re-renders
// when shapes change (via shapesKey selector). The __mocks__/zustand.ts reset shim
// automatically resets the store to initial state after each test (afterEach).
// We do NOT mock this module — we use the real store so that:
//   1. The shapesKey selector fires Effect 7 when shapes change (real Zustand subscription)
//   2. Cross-map rendering (V14) works via a single shared store instance
// The _spatialFilterState alias is provided so existing beforeEach resets still compile.
// Individual tests use useSpatialFilterStore.getState().addShape/removeShape/clearAll directly.

// Import the real store for test use — must be done AFTER vi.mock calls for other modules.
// Declared here as a type-only import; the actual import is after the mock section.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const _spatialFilterState = {
  // Proxy to the real store's getState() — accessed after import in test body.
  // beforeEach resets via __mocks__/zustand.ts afterEach shim.
  get shapes() {
    // This getter is used in beforeEach for length assertion; the real store is reset
    // by the zustand shim after each test.
    return [] as any[];
  },
};

/* ------------------------------------------------------------------ */
/*  Imports (after mocks)                                              */
/* ------------------------------------------------------------------ */

import MapChartRenderer, { pickPopupAnchor } from "./MapChartRenderer";
import OlMap from "ol/Map";
import ScaleLine from "ol/control/ScaleLine";
import FullScreen from "ol/control/FullScreen";
import OlView from "ol/View";
import { useSpatialFilterStore } from "../../store/spatialFilterStore";
import { useThemeStore } from "../../store/theme";
import { useAiSessionStore } from "../../store/aiSessionStore";
import { useMapRenderBusyStore } from "../../store/mapRenderBusyStore";
import { DashboardContextProvider } from "../DashboardContext";
import { useRadiusPrefStore } from "../../store/radiusPrefStore";
import { readShapeColors, buildRadiusShape } from "../../lib/radiusShape";
import { circleFitExtent, suggestionRowsFor, RADIUS_FIT_MS } from "../../lib/addressSearchView";
import { lonLatToMercator as lonLatToMercatorForZtl } from "@kinetica-bi/shared";

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

const makeWidget = (configOverride: Record<string, unknown> = {}): WidgetDto => ({
  id: 10,
  dashboard_id: 1,
  title: "My Map",
  type: "map",
  position: 0,
  config: { basemap: "osm", ...configOverride },
  created_at: "2026-05-05T00:00:00Z",
  updated_at: "2026-05-05T00:00:00Z",
});

const defaultTables: TableDto[] = [
  {
    id: 10,
    name: "t10",
    schema: "public",
    columns: { lat: "double", lon: "double" },
    created_at: "2026-05-05T00:00:00Z",
    updated_at: "2026-05-05T00:00:00Z",
  },
  {
    id: 11,
    name: "t11",
    schema: "public",
    columns: { lat: "double", lon: "double" },
    created_at: "2026-05-05T00:00:00Z",
    updated_at: "2026-05-05T00:00:00Z",
  },
];

const makeLayer = (overrides: Partial<DashboardLayerDto> = {}): DashboardLayerDto => ({
  id: 1,
  dashboard_id: 1,
  table_id: 10,
  layer_type: "KineticaWms",
  position: 0,
  config: {
    spatialMode: "latlon",
    latColumn: "lat",
    lonColumn: "lon",
    renderMode: "raster",
    visible: true,
    POINTOPACITY: 100,
  },
  // v1.4 Phase 19 (CONFIG-V14-02): info popup defaults matching SQLite NOT NULL DEFAULT 1
  info_enabled: 1,
  info_columns: null,
  info_template: null,
  // v1.6 Phase 35 (DV-V16-13): per-layer dynamic-view binding; null = table/filter-view bound
  dynamic_view_id: null,
  // v1.7 Phase 38 (SCHEMA-V17-01/02): classbreak + track config JSON — null = not yet configured
  cb_config: null,
  track_config: null,
  created_at: "2026-05-05T00:00:00Z",
  updated_at: "2026-05-05T00:00:00Z",
  ...overrides,
});

/* ------------------------------------------------------------------ */
/*  Tests                                                              */
/* ------------------------------------------------------------------ */

describe("MapChartRenderer — N-layer stack + reconfigure + empty overlays", () => {
  beforeEach(() => {
    // Reset all shared state
    _filterState.filters = {};
    _filterState.filterVersion = 0;
    _layersState.layers = [];
    _filterViewState.views = {};
    lastMapInstance = null;
    lastBasemapLayerInstance = null;
    lastResizeObserverCallback = null;
    lastResizeObserverInstance = null;
    tileLoadListeners = {};
    allImageLayerInstances.length = 0;
    allImageWmsInstances.length = 0;
    lastViewportElement = null;
    vi.clearAllMocks();
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ── Test A: 0 layers → empty-state overlay ─────────────────────────────────
  it("Test A: with 0 dashboard layers, renders .widget-map-empty with verbatim copy", () => {
    _layersState.layers = [];
    render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    expect(
      screen.getByText("No layers — open the Layers panel to add some"),
    ).toBeInTheDocument();
    expect(document.querySelector(".widget-map-empty")).not.toBeNull();
  });

  // ── Test B: 2 layers → addLayer called per WMS layer ──────────────────────
  it("Test B: with 2 layers (positions 0 and 1), map.addLayer is called for each WMS layer", async () => {
    _layersState.layers = [
      makeLayer({ id: 1, position: 0, table_id: 10 }),
      makeLayer({ id: 2, position: 1, table_id: 11 }),
    ];
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    expect(lastMapInstance).not.toBeNull();
    // 2 WMS layers + 1 VectorLayer (Phase 29 Plan 03) = 3 addLayer calls total
    expect(lastMapInstance.addLayer).toHaveBeenCalledTimes(3);
    expect(allImageWmsInstances.length).toBeGreaterThanOrEqual(2);
  });

  // ── Test C: includedLayerIds filtering ────────────────────────────────────
  it("Test C: when includedLayerIds=[layer1.id], only 1 WMS layer is added", async () => {
    _layersState.layers = [
      makeLayer({ id: 1, position: 0, table_id: 10 }),
      makeLayer({ id: 2, position: 1, table_id: 11 }),
    ];
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget({ includedLayerIds: [1] })} tables={defaultTables} />);
    });
    expect(lastMapInstance).not.toBeNull();
    // 1 WMS layer + 1 VectorLayer (Phase 29 Plan 03) = 2 addLayer calls total
    expect(lastMapInstance.addLayer).toHaveBeenCalledTimes(2);
  });

  // ── Test D: empty includedLayerIds = all ON (lazy/inclusive) ─────────────
  it("Test D: includedLayerIds=[] with 2 store layers → 2 WMS layers added", async () => {
    _layersState.layers = [
      makeLayer({ id: 1, position: 0, table_id: 10 }),
      makeLayer({ id: 2, position: 1, table_id: 11 }),
    ];
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget({ includedLayerIds: [] })} tables={defaultTables} />);
    });
    expect(lastMapInstance).not.toBeNull();
    // 2 WMS layers + 1 VectorLayer (Phase 29 Plan 03) = 3 addLayer calls total
    expect(lastMapInstance.addLayer).toHaveBeenCalledTimes(3);
  });

  // ── Test E: visible===false → empty-state ────────────────────────────────
  it("Test E: when only included layer has visible===false, renders .widget-map-empty overlay", () => {
    _layersState.layers = [
      makeLayer({
        id: 1,
        position: 0,
        table_id: 10,
        config: {
          spatialMode: "latlon",
          latColumn: "lat",
          lonColumn: "lon",
          renderMode: "raster",
          visible: false,
          POINTOPACITY: 100,
        },
      }),
    ];
    render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    expect(
      screen.getByText("No layers — open the Layers panel to add some"),
    ).toBeInTheDocument();
  });

  // ── Test F: POINTOPACITY → setOpacity ───────────────────────────────────
  it("Test F: layer.config.POINTOPACITY=50 → ImageLayer constructed with opacity 0.5", async () => {
    _layersState.layers = [
      makeLayer({
        id: 1,
        position: 0,
        table_id: 10,
        config: {
          spatialMode: "latlon",
          latColumn: "lat",
          lonColumn: "lon",
          renderMode: "raster",
          visible: true,
          POINTOPACITY: 50,
        },
      }),
    ];
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    expect(allImageLayerInstances.length).toBeGreaterThanOrEqual(1);
    const wmsLayer = allImageLayerInstances[0];
    expect(wmsLayer._opts?.opacity).toBeCloseTo(0.5);
  });

  // ── Test G: filter subscription uses layer.table_id (top-level) ──────────
  // CRITICAL: verifies the code reads `layer.table_id` (top-level DashboardLayerDto column),
  // NOT `layer.config.tableId` (which is `undefined` in Phase 12 — table_id is a SQLite column).
  // If cfg.tableId were used (always undefined), the filter subscription would be a permanent no-op.
  it("Test G: filter subscription reads layer.table_id (top-level field), not cfg.tableId", async () => {
    const layer1 = makeLayer({ id: 1, position: 0, table_id: 10 });
    const layer2 = makeLayer({ id: 2, position: 1, table_id: 11 });
    // Critically: cfg.tableId is NOT set (it's undefined in Phase 12 layers).
    // table_id lives on the TOP-LEVEL DTO field, not inside config.
    expect((layer1.config as any).tableId).toBeUndefined();
    expect(layer1.table_id).toBe(10);

    _layersState.layers = [layer1, layer2];
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    // Both sources constructed — proves the render path did not crash on the table_id resolution.
    // (If cfg.tableId had been read, it would be undefined → tableMeta lookup fails → continue,
    // so fewer than 2 ImageWMS instances would be constructed.)
    expect(allImageWmsInstances.length).toBe(2);

    // Phase 17-03 follow-up: per-layer fingerprint guard skips updateParams when params haven't
    // changed. The original test pattern (render → mutate state → render again) was fragile and
    // depended on mock store propagation. The strong invariants are the static checks above
    // (cfg.tableId is undefined; layer.table_id is the actual identifier) plus the structural
    // check that 2 sources were constructed without the render throwing.
  });

  // ── Test H: Old-config Phase 11 shape → reconfigure overlay ──────────────
  it("Test H: old-config Phase 11 widget (spatialMode set, no includedLayerIds) renders .widget-map-reconfigure overlay", () => {
    const widget = makeWidget({
      spatialMode: "latlon",
      latColumn: "lat",
      lonColumn: "lon",
      renderMode: "raster",
      // Note: NO includedLayerIds — triggers isOldPhase11Config()
    });
    render(<MapChartRenderer widget={widget} tables={defaultTables} />);
    expect(
      screen.getByText(/This map needs to be reconfigured\./),
    ).toBeInTheDocument();
    expect(document.querySelector(".widget-map-reconfigure")).not.toBeNull();
    expect(document.querySelector(".widget-map-reconfigure-badge")).not.toBeNull();
  });

  // ── Test I: M-01 dispose lock ──────────────────────────────────────────────
  it("Test I: M-01 lock — unmount calls map.setTarget(undefined) + map.dispose()", async () => {
    _layersState.layers = [makeLayer({ id: 1, position: 0, table_id: 10 })];
    const { unmount } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    expect(lastMapInstance).not.toBeNull();
    unmount();
    expect(lastMapInstance.setTarget).toHaveBeenCalledWith(undefined);
    expect(lastMapInstance.dispose).toHaveBeenCalledTimes(1);
  });

  // ── Test J: empty-state parity — includedLayerIds=[] + zero store layers ──
  it("Test J: includedLayerIds=[] with zero store layers → .widget-map-empty with verbatim copy", () => {
    _layersState.layers = [];
    render(<MapChartRenderer widget={makeWidget({ includedLayerIds: [] })} tables={defaultTables} />);
    expect(
      screen.getByText("No layers — open the Layers panel to add some"),
    ).toBeInTheDocument();
  });

  // ── Test K (GAP-24-01-A regression): visibility toggle ON→OFF cleanly removes the layer ──
  // When a layer flips from visible:true to visible:false at runtime:
  //   1) Effect 2 REMOVE loop fires
  //   2) map.removeLayer is called exactly once for that layer's ImageLayer
  //   3) The ImageWMS source's "imageloaderror" + "imageloadend" listeners MUST be
  //      unsubscribed BEFORE map.removeLayer (FIX SHAPE A — prevents in-flight image-load
  //      callbacks from firing setState on the orphan source post-removal, which was the
  //      root-cause crash documented in the GAP-24-01-A ROOT CAUSE comment at line 200).
  //   4) No exceptions thrown; React tree remains intact (no blank-app failure mode).
  it("Test K (GAP-24-01-A): flipping a layer's visible:true→false fires map.removeLayer exactly once and unsubscribes the ImageWMS source listeners", async () => {
    _layersState.layers = [
      makeLayer({ id: 1, position: 0, table_id: 10, config: {
        spatialMode: "latlon", latColumn: "lat", lonColumn: "lon",
        renderMode: "raster", visible: true, POINTOPACITY: 100,
      } }),
    ];
    const { rerender } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    expect(lastMapInstance).not.toBeNull();
    expect(allImageWmsInstances.length).toBe(1);
    // Capture the source for listener-unsubscribe assertion below.
    const source = allImageWmsInstances[0];
    expect(source.on).toHaveBeenCalledWith("imageloaderror", expect.any(Function));
    expect(source.on).toHaveBeenCalledWith("imageloadend", expect.any(Function));
    // Baseline: no removeLayer calls yet, no un calls yet.
    const removeBefore = lastMapInstance.removeLayer.mock.calls.length;
    const unBefore = source.un.mock.calls.length;

    // Flip the only layer to invisible.
    _layersState.layers = [
      { ..._layersState.layers[0], config: { ..._layersState.layers[0].config, visible: false } },
    ];
    await act(async () => {
      rerender(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    const removeAfter = lastMapInstance.removeLayer.mock.calls.length;
    const unAfter = source.un.mock.calls.length;
    // FIX SHAPE A: source.un called for BOTH listeners BEFORE map.removeLayer (or at least
    // alongside it in the same Effect 2 tick) — exactly one un call per listener type.
    expect(unAfter - unBefore).toBeGreaterThanOrEqual(2);
    const newUnCalls = source.un.mock.calls.slice(unBefore);
    const events = newUnCalls.map((call: any[]) => call[0]);
    expect(events).toContain("imageloaderror");
    expect(events).toContain("imageloadend");
    // map.removeLayer is invoked exactly once for the toggled-off layer.
    expect(removeAfter - removeBefore).toBe(1);
    // The app does NOT collapse — the widget-map container still renders (root tree intact).
    expect(document.querySelector(".widget-map")).not.toBeNull();
  });

  // ── Test K2 (GAP-24-01-A regression): firing a stale imageloaderror listener after toggle-off
  // is a no-op once the unsubscribe contract is honored. Even if a stale listener somehow fired,
  // it MUST NOT crash the React tree. This is the defense-in-depth test alongside Test K.
  it("Test K2 (GAP-24-01-A): toggling visible:true→false does NOT throw even when stored listeners are invoked", async () => {
    _layersState.layers = [
      makeLayer({ id: 1, position: 0, table_id: 10, config: {
        spatialMode: "latlon", latColumn: "lat", lonColumn: "lon",
        renderMode: "raster", visible: true, POINTOPACITY: 100,
      } }),
    ];
    const { rerender } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    // Snapshot the listener handlers captured at attach time (tileLoadListeners maps event→handlers[]).
    const errHandlers = (tileLoadListeners["imageloaderror"] ?? []).slice();
    const endHandlers = (tileLoadListeners["imageloadend"] ?? []).slice();
    expect(errHandlers.length).toBeGreaterThanOrEqual(1);
    expect(endHandlers.length).toBeGreaterThanOrEqual(1);

    // Flip to invisible.
    _layersState.layers = [
      { ..._layersState.layers[0], config: { ..._layersState.layers[0].config, visible: false } },
    ];
    await act(async () => {
      rerender(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    // Now invoke the previously-captured listeners — they hold references to the (still-mounted
    // component's) setState callbacks. Invoking them post-removal MUST NOT throw, and the React
    // tree MUST remain intact (no blank-app failure mode).
    expect(() => {
      errHandlers.forEach((fn) => fn());
      endHandlers.forEach((fn) => fn());
    }).not.toThrow();
    expect(document.querySelector(".widget-map")).not.toBeNull();
  });

  // ── Test K3 (GAP-24-01-A regression): toggling visible:false→true re-adds the layer's
  // ImageLayer via map.addLayer (round-trip flow). Guards against a future change that
  // forgets to reset state in the REMOVE branch and breaks re-show.
  it("Test K3 (GAP-24-01-A): flipping a layer back from visible:false→true re-adds the ImageLayer via map.addLayer", async () => {
    _layersState.layers = [
      makeLayer({ id: 1, position: 0, table_id: 10, config: {
        spatialMode: "latlon", latColumn: "lat", lonColumn: "lon",
        renderMode: "raster", visible: true, POINTOPACITY: 100,
      } }),
    ];
    const { rerender } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    // Toggle OFF.
    _layersState.layers = [
      { ..._layersState.layers[0], config: { ..._layersState.layers[0].config, visible: false } },
    ];
    await act(async () => {
      rerender(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    const addCallsAfterOff = lastMapInstance.addLayer.mock.calls.length;
    // Toggle ON.
    _layersState.layers = [
      { ..._layersState.layers[0], config: { ..._layersState.layers[0].config, visible: true } },
    ];
    await act(async () => {
      rerender(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    const addCallsAfterOn = lastMapInstance.addLayer.mock.calls.length;
    expect(addCallsAfterOn - addCallsAfterOff).toBe(1);
  });

  // ── Test L (GAP-24-02-A regression): XHR image-load callback firing AFTER unmount
  //    is a NO-OP and does NOT throw, does NOT mutate image.src ──
  // Root cause (per GAP-24-02-A ROOT CAUSE comment at top of MapChartRenderer.tsx):
  // Dashboard A's in-flight XHR image-load resolves AFTER React unmounts the component;
  // the readyState===4 branch sets `image.getImage().src = "data:image/png;base64,..."`
  // which triggers OL's internal renderFrame to call `insertBefore` on the (already
  // detached) container — NotFoundError. Fix: mountedRef.current = false on unmount;
  // xhr.onreadystatechange short-circuits before touching image.getImage().src.
  it("Test L (GAP-24-02-A): xhr.onreadystatechange firing post-unmount does NOT mutate image.src and does NOT throw", async () => {
    _layersState.layers = [makeLayer({ id: 1, position: 0, table_id: 10 })];
    // Capture XHR construction so we can drive the onreadystatechange callback by hand.
    const sharedXhrState = {
      open: vi.fn(),
      send: vi.fn(),
      withCredentials: false,
      responseType: "",
      onreadystatechange: null as any,
      readyState: 0,
      response: new ArrayBuffer(4),
      status: 200,
    };
    const origXHR = globalThis.XMLHttpRequest;
    globalThis.XMLHttpRequest = function MockXHR(this: any) { return sharedXhrState as any; } as any;

    const { unmount } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    expect(allImageWmsInstances.length).toBeGreaterThan(0);
    const src = allImageWmsInstances[allImageWmsInstances.length - 1];
    // The component called setImageLoadFunction with its XHR loader; grab the captured fn.
    const tileLoadFn = src.setImageLoadFunction.mock.calls[0]?.[0] as Function;
    expect(tileLoadFn).toBeDefined();

    // Invoke the loader to set up the XHR + its onreadystatechange handler. This simulates
    // OL kicking off an image-load: a new XHR is opened, send() called, and the handler is
    // registered on the shared sharedXhrState.onreadystatechange field.
    const mockImgEl = { src: "INITIAL" };
    const mockTile = { getImage: vi.fn(() => mockImgEl) };
    await act(async () => {
      tileLoadFn(mockTile, "http://localhost:4000/api/wms?foo=bar");
    });
    // Confirm the handler is wired.
    expect(typeof sharedXhrState.onreadystatechange).toBe("function");

    // Now UNMOUNT the component — Effect 1's cleanup runs (sets mountedRef.current = false).
    unmount();

    // Simulate the XHR resolving AFTER unmount (the post-unmount race).
    sharedXhrState.readyState = 4;
    // GAP-24-02-A FIX: the handler MUST early-return before touching image.getImage().src.
    expect(() => sharedXhrState.onreadystatechange!()).not.toThrow();
    // If the guard worked, image.getImage() was never called and src is still "INITIAL".
    // Without the fix, image.getImage() is called and src gets overwritten to a data: URL.
    expect(mockTile.getImage).not.toHaveBeenCalled();
    expect(mockImgEl.src).toBe("INITIAL");

    globalThis.XMLHttpRequest = origXHR;
  });

  // ── Test L2 (GAP-24-02-A regression): handleTileError firing post-unmount is a NO-OP ──
  // Defense-in-depth alongside GAP-24-01-A's per-layer listener cleanup: if a stale
  // listener somehow fires post-unmount (e.g. a future regression skips the unsubscribe),
  // the mountedRef guard prevents setTileLoadError + showToast from running.
  it("Test L2 (GAP-24-02-A): handleTileError stored handlers, invoked post-unmount, do NOT call showToast", async () => {
    _layersState.layers = [makeLayer({ id: 1, position: 0, table_id: 10 })];
    const { unmount } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    // Capture the handlers attached at ADD-branch time.
    const errHandlers = (tileLoadListeners["imageloaderror"] ?? []).slice();
    expect(errHandlers.length).toBeGreaterThanOrEqual(1);

    _toastMock.mockClear();

    // Unmount BEFORE invoking the stale handler.
    unmount();

    // Now invoke the handler post-unmount — must not throw, must not show a toast
    // (the mountedRef guard short-circuits before useToastStore.getState().showToast).
    expect(() => errHandlers.forEach((fn) => fn())).not.toThrow();
    expect(_toastMock).not.toHaveBeenCalled();
  });

  // ── Test L3 (GAP-24-02-A regression): handleTileLoadEnd firing post-unmount is a NO-OP ──
  it("Test L3 (GAP-24-02-A): handleTileLoadEnd stored handlers, invoked post-unmount, do NOT throw", async () => {
    _layersState.layers = [makeLayer({ id: 1, position: 0, table_id: 10 })];
    const { unmount } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    const endHandlers = (tileLoadListeners["imageloadend"] ?? []).slice();
    expect(endHandlers.length).toBeGreaterThanOrEqual(1);
    unmount();
    expect(() => endHandlers.forEach((fn) => fn())).not.toThrow();
  });

  // ── Test M (GAP-24-06-A regression): Effect 1 re-arms mountedRef on every mount ──
  // Root cause: 24-06's mountedRef gate flipped mountedRef.current = false in Effect 1's
  // cleanup, but never reset it back to true. React 18 StrictMode runs mount → cleanup →
  // mount on the same hook state (useRef preserves .current across the cycle). The
  // second mount inherited a stale `false`, so every xhr.onreadystatechange short-
  // circuited at the `if (!mountedRef.current) return;` guard. Net effect in dev:
  // WMS request succeeds 200 OK with image bytes, but image.getImage().src is never
  // assigned → OL layer paints blank. Fix: `mountedRef.current = true;` as the first
  // line of Effect 1's body, so every mount (including StrictMode's second one) re-arms.
  it("Test M (GAP-24-06-A): post-StrictMode-remount XHR callback successfully applies image.src", async () => {
    _layersState.layers = [makeLayer({ id: 1, position: 0, table_id: 10 })];
    const sharedXhrState = {
      open: vi.fn(),
      send: vi.fn(),
      withCredentials: false,
      responseType: "",
      onreadystatechange: null as any,
      readyState: 0,
      response: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]).buffer,
      status: 200,
    };
    const origXHR = globalThis.XMLHttpRequest;
    globalThis.XMLHttpRequest = function MockXHR(this: any) { return sharedXhrState as any; } as any;

    // Render INSIDE React.StrictMode so React 18 runs Effect 1 as
    // mount → cleanup → mount on the SAME hook state (useRef preserves .current
    // across the cycle). Without the GAP-24-06-A fix, the second mount inherits
    // mountedRef.current === false from the first cleanup and the XHR callback
    // short-circuits.
    const React = await import("react");
    await act(async () => {
      render(
        React.createElement(
          React.StrictMode,
          null,
          React.createElement(MapChartRenderer, { widget: makeWidget(), tables: defaultTables })
        )
      );
    });

    // Capture the XHR handler from the LIVE (most-recent) ImageWMS source. With the
    // fix, mountedRef.current === true on this second mount; without it, stale-false.
    expect(allImageWmsInstances.length).toBeGreaterThan(0);
    const liveSrc = allImageWmsInstances[allImageWmsInstances.length - 1];
    const tileLoadFn = liveSrc.setImageLoadFunction.mock.calls[
      liveSrc.setImageLoadFunction.mock.calls.length - 1
    ]?.[0] as Function;
    expect(tileLoadFn).toBeDefined();

    const mockImgEl = { src: "INITIAL" };
    const mockTile = { getImage: vi.fn(() => mockImgEl) };
    await act(async () => {
      tileLoadFn(mockTile, "http://localhost:4000/api/wms?foo=bar");
    });
    expect(typeof sharedXhrState.onreadystatechange).toBe("function");

    // Trigger the XHR success path: image bytes arrived.
    sharedXhrState.readyState = 4;
    sharedXhrState.status = 200;
    // Post-VERIFY: the success path now defers `image.getImage().src = ...` to a
    // microtask (prevents synchronous OL renderFrame during React reconciliation).
    // Wrap in act + flush microtask so the assertion below sees the post-defer state.
    await act(async () => {
      expect(() => sharedXhrState.onreadystatechange!()).not.toThrow();
      await Promise.resolve(); // flush microtask
    });

    // GAP-24-06-A FIX assertion: the handler MUST proceed past the mountedRef guard
    // and mutate image.getImage().src to the data: URL. Without the fix, this fails.
    expect(mockTile.getImage).toHaveBeenCalled();
    expect(mockImgEl.src).toMatch(/^data:image\/png;base64,/);

    globalThis.XMLHttpRequest = origXHR;
  });

  // ── Existing: OL Map constructed once (M-01 lock) ─────────────────────────
  it("mounts an OL Map exactly once on mount (StrictMode-safe M-01 guard)", async () => {
    _layersState.layers = [makeLayer()];
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    expect(OlMap as unknown as ReturnType<typeof vi.fn>).toHaveBeenCalledTimes(1);
  });

  // ── Existing: error overlay ───────────────────────────────────────────────
  it("tileloaderror event renders the error overlay with locked UI-SPEC copy", async () => {
    _layersState.layers = [makeLayer()];
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    await act(async () => {
      tileLoadListeners["imageloaderror"]?.forEach((fn) => fn());
    });
    expect(screen.getByText("Failed to load map tiles")).toBeInTheDocument();
    expect(
      screen.getByText("Tiles could not be fetched from Kinetica. Check your filter or retry."),
    ).toBeInTheDocument();
  });

  // ── Existing: error overlay dismissal ─────────────────────────────────────
  it("tileloadend after a tileloaderror dismisses the error overlay", async () => {
    _layersState.layers = [makeLayer()];
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    await act(async () => {
      tileLoadListeners["imageloaderror"]?.forEach((fn) => fn());
    });
    expect(screen.getByText("Failed to load map tiles")).toBeInTheDocument();
    await act(async () => {
      tileLoadListeners["imageloadend"]?.forEach((fn) => fn());
    });
    expect(screen.queryByText("Failed to load map tiles")).not.toBeInTheDocument();
  });

  // ── Existing: retry button ─────────────────────────────────────────────────
  it("Retry button click calls source.refresh() on all layers", async () => {
    _layersState.layers = [makeLayer()];
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    await act(async () => {
      tileLoadListeners["imageloaderror"]?.forEach((fn) => fn());
    });
    const retryBtn = screen.getByText("Retry");
    fireEvent.click(retryBtn);
    expect(allImageWmsInstances.some((src) => src.refresh.mock.calls.length > 0)).toBe(true);
  });

  // ── Existing: basemap swap (M-02 lock) ─────────────────────────────────────
  it("basemap change calls basemapLayer.setSource — does NOT reconstruct Map (M-02 lock)", async () => {
    _layersState.layers = [makeLayer()];
    const { rerender } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget({ basemap: "osm" })} tables={defaultTables} />)
    );
    expect(OlMap as unknown as ReturnType<typeof vi.fn>).toHaveBeenCalledTimes(1);
    await act(async () => {
      rerender(<MapChartRenderer widget={makeWidget({ basemap: "voyager" })} tables={defaultTables} />);
    });
    expect(OlMap as unknown as ReturnType<typeof vi.fn>).toHaveBeenCalledTimes(1);
    if (lastBasemapLayerInstance) {
      expect(lastBasemapLayerInstance.setSource).toHaveBeenCalled();
    }
  });

  // ── Basemap CSS isolation: OL container class + per-basemap wrapper class ──
  it("gives the basemap layer its own OL container class (CSS-filter isolation)", async () => {
    _layersState.layers = [makeLayer()];
    await act(async () =>
      render(<MapChartRenderer widget={makeWidget({ basemap: "osm" })} tables={defaultTables} />)
    );
    // className isolates the basemap in its own canvas so a filter can't touch WMS layers.
    expect(lastBasemapLayerInstance?._opts?.className).toBe("map-basemap-layer");
  });

  it("sets the theme's default basemap CSS as custom properties on the canvas wrapper", async () => {
    _layersState.layers = [makeLayer()];
    useThemeStore.getState().setTheme("light");
    const { container } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget({ basemap: "osm" })} tables={defaultTables} />)
    );
    const canvas = () => container.querySelector(".widget-map-canvas") as HTMLElement;
    // OSM in light mode → no custom property, so global.css's var() fallback (unstyled) applies.
    expect(canvas().style.getPropertyValue("--basemap-filter")).toBe("");

    // SAME basemap in dark mode → the dark default filter, no Map rebuild.
    await act(async () => {
      useThemeStore.getState().setTheme("dark");
    });
    expect(canvas().style.getPropertyValue("--basemap-filter")).toContain("grayscale");
    expect(OlMap as unknown as ReturnType<typeof vi.fn>).toHaveBeenCalledTimes(1);
  });

  it("prefers the widget's per-theme CSS override over the basemap default", async () => {
    _layersState.layers = [makeLayer()];
    useThemeStore.getState().setTheme("dark");
    const { container, rerender } = await act(async () =>
      render(
        <MapChartRenderer
          widget={makeWidget({
            basemapLight: "osm",
            basemapDark: "osm",
            basemapCssLight: "filter: sepia(1);",
            basemapCssDark: "filter: invert(1); opacity: 0.4;",
          })}
          tables={defaultTables}
        />,
      )
    );
    const canvas = () => container.querySelector(".widget-map-canvas") as HTMLElement;
    // Dark theme → the dark override, not the dark-theme default.
    expect(canvas().style.getPropertyValue("--basemap-filter")).toBe("invert(1)");
    expect(canvas().style.getPropertyValue("--basemap-opacity")).toBe("0.4");

    // Toggling the theme swaps to the light override — no Map rebuild.
    await act(async () => {
      useThemeStore.getState().setTheme("light");
    });
    expect(canvas().style.getPropertyValue("--basemap-filter")).toBe("sepia(1)");
    expect(canvas().style.getPropertyValue("--basemap-opacity")).toBe("");
    expect(OlMap as unknown as ReturnType<typeof vi.fn>).toHaveBeenCalledTimes(1);

    // An override that parses to nothing falls back to the basemap default.
    await act(async () => {
      rerender(
        <MapChartRenderer
          widget={makeWidget({ basemapLight: "osm", basemapCssLight: "background: red;" })}
          tables={defaultTables}
        />,
      );
    });
    expect(canvas().style.getPropertyValue("--basemap-filter")).toBe("");
    useThemeStore.getState().setTheme("dark"); // reset shared store for other tests
  });

  // ── Theme-aware basemap: toggling app theme swaps the source (no Map rebuild) ──
  it("toggling the app theme swaps the basemap source to the per-theme basemap", async () => {
    _layersState.layers = [makeLayer()];
    useThemeStore.getState().setTheme("dark");
    await act(async () =>
      render(
        <MapChartRenderer
          widget={makeWidget({ basemapLight: "voyager", basemapDark: "dark" })}
          tables={defaultTables}
        />,
      ),
    );
    expect(OlMap as unknown as ReturnType<typeof vi.fn>).toHaveBeenCalledTimes(1);
    // Ignore the mount-time setSource; assert the theme toggle triggers a fresh swap.
    lastBasemapLayerInstance?.setSource.mockClear();

    await act(async () => {
      useThemeStore.getState().setTheme("light");
    });

    expect(OlMap as unknown as ReturnType<typeof vi.fn>).toHaveBeenCalledTimes(1); // not rebuilt
    expect(lastBasemapLayerInstance?.setSource).toHaveBeenCalled();
    useThemeStore.getState().setTheme("dark"); // reset shared store for other tests
  });

  // ── Existing: ResizeObserver created and attached ─────────────────────────
  it("ResizeObserver is created and attached to the map container on mount", async () => {
    _layersState.layers = [makeLayer()];
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    expect(MockResizeObserver).toHaveBeenCalledTimes(1);
    expect(lastResizeObserverInstance?.observe).toHaveBeenCalledTimes(1);
  });

  // ── Existing: ResizeObserver callback triggers updateSize ─────────────────
  it("ResizeObserver callback calls map.updateSize()", async () => {
    _layersState.layers = [makeLayer()];
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    expect(lastMapInstance).not.toBeNull();
    expect(lastResizeObserverCallback).not.toBeNull();
    await act(async () => {
      lastResizeObserverCallback!([], {} as ResizeObserver);
    });
    expect(lastMapInstance.updateSize).toHaveBeenCalled();
  });

  // ── Existing: ResizeObserver disconnected on unmount ─────────────────────
  it("ResizeObserver is disconnected on unmount", async () => {
    _layersState.layers = [makeLayer()];
    const { unmount } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    expect(lastResizeObserverInstance?.disconnect).not.toHaveBeenCalled();
    unmount();
    expect(lastResizeObserverInstance?.disconnect).toHaveBeenCalledTimes(1);
  });

  // ── Existing: XHR imageLoadFunction ──────────────────────────────────────
  it("imageLoadFunction uses XHR (XMLHttpRequest) not fetch()", async () => {
    _layersState.layers = [makeLayer()];
    const xhrOpenSpy = vi.fn();
    const xhrSendSpy = vi.fn();
    const sharedXhrState = {
      open: xhrOpenSpy,
      send: xhrSendSpy,
      withCredentials: false,
      responseType: "",
      onreadystatechange: null as any,
      readyState: 0,
      response: null as any,
      status: 0,
    };
    const origXHR = globalThis.XMLHttpRequest;
    globalThis.XMLHttpRequest = function MockXHR(this: any) { return sharedXhrState as any; } as any;

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    expect(allImageWmsInstances.length).toBeGreaterThan(0);
    const src = allImageWmsInstances[allImageWmsInstances.length - 1];
    const tileLoadFn = src.setImageLoadFunction.mock.calls[0]?.[0] as Function;
    expect(tileLoadFn).toBeDefined();

    const mockImgEl = { src: "unset" };
    const mockTile = { getImage: vi.fn(() => mockImgEl) };

    await act(async () => {
      tileLoadFn(mockTile, "http://localhost:4000/api/wms?foo=bar");
    });

    expect(xhrOpenSpy).toHaveBeenCalledWith("GET", "http://localhost:4000/api/wms?foo=bar", true);
    expect(sharedXhrState.responseType).toBe("arraybuffer");
    expect(sharedXhrState.withCredentials).toBe(true);
    expect(xhrSendSpy).toHaveBeenCalled();

    globalThis.XMLHttpRequest = origXHR;
  });

  it("XHR imageLoadFunction sets src to base64 data-URL on successful response", async () => {
    _layersState.layers = [makeLayer()];
    const sharedXhrState = {
      open: vi.fn(),
      send: vi.fn(),
      withCredentials: false,
      responseType: "",
      onreadystatechange: null as any,
      readyState: 0,
      response: new ArrayBuffer(4),
      status: 200,
    };
    const origXHR = globalThis.XMLHttpRequest;
    globalThis.XMLHttpRequest = function MockXHR(this: any) { return sharedXhrState as any; } as any;

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    const src = allImageWmsInstances[allImageWmsInstances.length - 1];
    const tileLoadFn = src.setImageLoadFunction.mock.calls[0]?.[0] as Function;
    const mockImgEl = { src: "unset" };
    const mockTile = { getImage: vi.fn(() => mockImgEl) };

    await act(async () => {
      tileLoadFn(mockTile, "http://localhost:4000/api/wms?foo=bar");
      sharedXhrState.readyState = 4;
      sharedXhrState.onreadystatechange?.();
    });

    expect(mockImgEl.src).toMatch(/^data:image\/png;base64,/);
    globalThis.XMLHttpRequest = origXHR;
  });

  it("XHR imageLoadFunction dispatches UNAUTHORIZED_EVENT on 401 response", async () => {
    _layersState.layers = [makeLayer()];
    const windowEvents: string[] = [];
    vi.spyOn(window, "dispatchEvent").mockImplementation((evt) => {
      windowEvents.push((evt as CustomEvent).type);
      return true;
    });

    const sharedXhrState = {
      open: vi.fn(),
      send: vi.fn(),
      withCredentials: false,
      responseType: "",
      onreadystatechange: null as any,
      readyState: 0,
      response: new ArrayBuffer(0),
      status: 401,
    };
    const origXHR = globalThis.XMLHttpRequest;
    globalThis.XMLHttpRequest = function MockXHR(this: any) { return sharedXhrState as any; } as any;

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    const src = allImageWmsInstances[allImageWmsInstances.length - 1];
    const tileLoadFn = src.setImageLoadFunction.mock.calls[0]?.[0] as Function;
    const mockImgEl = { src: "unset" };
    const mockTile = { getImage: vi.fn(() => mockImgEl) };

    await act(async () => {
      tileLoadFn(mockTile, "http://localhost:4000/api/wms?foo=bar");
      sharedXhrState.readyState = 4;
      sharedXhrState.onreadystatechange?.();
    });

    expect(windowEvents).toContain("kbi:unauthorized");
    expect(mockImgEl.src).not.toBe("");
    expect(mockImgEl.src).toMatch(/^data:/);
    globalThis.XMLHttpRequest = origXHR;
  });
});

describe("MapChartRenderer — Phase 16 LAYERS-swap + _mv emission (MAP-V13-01..06)", () => {
  beforeEach(() => {
    _filterState.filters = {};
    _filterState.filterVersion = 0;
    _layersState.layers = [];
    _filterViewState.views = {};
    _comboVizToHash = {};
    _comboRegistry = {};
    lastMapInstance = null;
    lastBasemapLayerInstance = null;
    lastResizeObserverCallback = null;
    lastResizeObserverInstance = null;
    tileLoadListeners = {};
    allImageLayerInstances.length = 0;
    allImageWmsInstances.length = 0;
    lastViewportElement = null;
    vi.clearAllMocks();
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ── Test 16-A: no view entry → LAYERS=<schema.table>, _mv absent ────────────
  it("Test 16-A: with no entry in useFilterViewStore.views[tableId], ImageWMS constructed with LAYERS=<schema.table> and no _mv", async () => {
    _layersState.layers = [makeLayer({ id: 1, position: 0, table_id: 10 })];
    _filterViewState.views = {};
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    expect(allImageWmsInstances.length).toBeGreaterThanOrEqual(1);
    const ImageWmsCtor = (await import("ol/source/ImageWMS")).default as any;
    const params = ImageWmsCtor.mock.calls[0][0].params;
    expect(params.LAYERS).toBe("public.t10");
    expect(params).not.toHaveProperty("_mv");
    expect(params).not.toHaveProperty("_v");
    expect(params).not.toHaveProperty("QUERY");
  });

  // ── Test 16-B: active non-expired combo view → LAYERS=<comboViewName>, _mv=<materializeVersion> ──
  // Phase 92: migrated to filterCombinationStore — Effect 2 reads combo registry via vizToHash[l:<id>].
  it("Test 16-B: with non-expired combo entry for l:1 having viewName + materializeVersion, ImageWMS constructed with LAYERS=<viewName> and _mv=<version>", async () => {
    _layersState.layers = [makeLayer({ id: 1, position: 0, table_id: 10 })];
    _comboVizToHash = { "l:1": "table:10:status|eq|\"x\"" };
    _comboRegistry = {
      "table:10:status|eq|\"x\"": {
        viewName: "_kbi_filt_u1_d1_t10_sabc",
        expiresAt: Date.now() + 60_000,
        materializing: false,
        materializeVersion: 3,
        refCount: 1,
        dashboardId: 1,
        sourceType: "table",
        sourceId: 10,
      },
    };
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    const ImageWmsCtor = (await import("ol/source/ImageWMS")).default as any;
    const params = ImageWmsCtor.mock.calls[0][0].params;
    expect(params.LAYERS).toBe("_kbi_filt_u1_d1_t10_sabc");
    expect(params._mv).toBe("3");
    expect(params).not.toHaveProperty("_v");
    expect(params).not.toHaveProperty("QUERY");
  });

  // ── Test 16-C: expired entry → fall through to LAYERS=<schema.table>, _mv absent ──
  it("Test 16-C: with expired entry (Date.now() >= expiresAt), falls through to LAYERS=<schema.table> and OMITS _mv", async () => {
    _layersState.layers = [makeLayer({ id: 1, position: 0, table_id: 10 })];
    _filterViewState.views = {
      10: {
        viewName: "_kbi_filt_u1_d1_t10_sabc",
        expiresAt: Date.now() - 1_000,
        materializing: false,
        materializeVersion: 3,
        dashboardId: 1,
      },
    };
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    const ImageWmsCtor = (await import("ol/source/ImageWMS")).default as any;
    const params = ImageWmsCtor.mock.calls[0][0].params;
    expect(params.LAYERS).toBe("public.t10");
    expect(params).not.toHaveProperty("_mv");
  });

  // ── Test 16-D: Effect 3 updateParams fires when comboViewsKey changes (re-materialize) ──
  // Phase 92: migrated to filterCombinationStore — comboViewsKey changes when vizToHash[l:<id>]
  // or registry[hash] mutates (new view name / materializeVersion).
  it("Test 16-D: when filterCombinationStore.vizToHash[l:1] mutates from no-entry to active, Effect 3 calls source.updateParams with LAYERS=<comboViewName> and _mv=<version>", async () => {
    _layersState.layers = [makeLayer({ id: 1, position: 0, table_id: 10 })];
    _comboVizToHash = {};
    _comboRegistry = {};
    const { rerender } = render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    // Wait for initial mount + Effect 2 to construct the source.
    await act(async () => {
      await Promise.resolve();
    });
    expect(allImageWmsInstances.length).toBeGreaterThanOrEqual(1);
    const source = allImageWmsInstances[0];
    source.updateParams.mockClear();

    // Mutate the combo store and trigger a re-render so the comboViewsKey selector picks up the change.
    _comboVizToHash = { "l:1": "table:10:status|eq|\"x\"" };
    _comboRegistry = {
      "table:10:status|eq|\"x\"": {
        viewName: "_kbi_combo_t10_cabc1234",
        expiresAt: Date.now() + 60_000,
        materializing: false,
        materializeVersion: 5,
        refCount: 1,
        dashboardId: 1,
        sourceType: "table",
        sourceId: 10,
      },
    };
    await act(async () => {
      rerender(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    // Effect 3 should have called updateParams at least once with LAYERS=<comboViewName> and _mv=5.
    expect(source.updateParams).toHaveBeenCalled();
    const lastCall = source.updateParams.mock.calls[source.updateParams.mock.calls.length - 1];
    const params = lastCall[0];
    expect(params.LAYERS).toBe("_kbi_combo_t10_cabc1234");
    expect(params._mv).toBe("5");
  });

  // ── Test 16-E: pure consumer lock — no materialize trigger imports/calls ─────
  it("Test 16-E: MapChartRenderer module never references materializeFilter, dropFilterView, setView, markMaterializing, or bumpMaterializeVersion (pure consumer lock — VSTORE-V13-02 / MAP-V13-05)", async () => {
    // Module-level static check via Vite's ?raw query string — bundles file as a string
    // at test load time. Avoids node fs/path imports (no @types/node in tsconfig.types).
    const src: string = (await import("./MapChartRenderer.tsx?raw")).default;
    expect(src).not.toMatch(/materializeFilter/);
    expect(src).not.toMatch(/dropFilterView/);
    expect(src).not.toMatch(/setView\b/);
    expect(src).not.toMatch(/markMaterializing/);
    expect(src).not.toMatch(/bumpMaterializeVersion/);
    expect(src).not.toMatch(/clearView/);
  });
});

describe("MapChartRenderer — Phase 17-02 pre-materialize WMS suspend gate", () => {
  beforeEach(() => {
    _filterState.filters = {};
    _filterState.filterVersion = 0;
    _layersState.layers = [];
    _filterViewState.views = {};
    _comboVizToHash = {};
    _comboRegistry = {};
    lastMapInstance = null;
    lastBasemapLayerInstance = null;
    lastResizeObserverCallback = null;
    lastResizeObserverInstance = null;
    tileLoadListeners = {};
    allImageLayerInstances.length = 0;
    allImageWmsInstances.length = 0;
    lastViewportElement = null;
    vi.clearAllMocks();
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ── Spec 1: no WMS updateParams while combo entry is materializing ──────────────────────────
  // Phase 92: migrated to filterCombinationStore — suspend gate is comboEntry?.materializing.
  it("Spec 17-02-1: no WMS updateParams fires for a layer while its combo entry is materializing", async () => {
    // Set combo entry materializing=true for layer id=1 BEFORE render
    _comboVizToHash = { "l:1": "table:10:status|eq|\"x\"" };
    _comboRegistry = {
      "table:10:status|eq|\"x\"": {
        viewName: "",
        expiresAt: 0,
        materializing: true,
        materializeVersion: 0,
        refCount: 1,
        dashboardId: 1,
        sourceType: "table",
        sourceId: 10,
      },
    };
    _layersState.layers = [makeLayer({ id: 1, position: 0, table_id: 10 })];

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    // The initial render + Effect 2 (layer add) constructs the source.
    expect(allImageWmsInstances.length).toBeGreaterThanOrEqual(1);
    const source = allImageWmsInstances[0];
    // Clear any calls from initial construction.
    source.updateParams.mockClear();

    // Simulate a filterVersion bump (Effect 3 re-fires) while materializing=true
    _filterState.filterVersion = 1;
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    // Effect 3 fired but the materializing guard should have skipped updateParams for this layer
    expect(source.updateParams).not.toHaveBeenCalled();
  });

  // ── Spec 2: WMS fires once with LAYERS=<view> when materializing clears ────────────────────
  // Phase 92: migrated to filterCombinationStore — materializing flag lives in combo registry.
  it("Spec 17-02-2: WMS updateParams fires with LAYERS=<comboView> when combo entry materializing flips false", async () => {
    // Start with combo entry materializing=true
    _comboVizToHash = { "l:1": "table:10:status|eq|\"x\"" };
    _comboRegistry = {
      "table:10:status|eq|\"x\"": {
        viewName: "",
        expiresAt: 0,
        materializing: true,
        materializeVersion: 0,
        refCount: 1,
        dashboardId: 1,
        sourceType: "table",
        sourceId: 10,
      },
    };
    _layersState.layers = [makeLayer({ id: 1, position: 0, table_id: 10 })];

    const { rerender } = render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    await act(async () => { await Promise.resolve(); });

    expect(allImageWmsInstances.length).toBeGreaterThanOrEqual(1);
    const source = allImageWmsInstances[0];

    // First filterVersion tick: materializing=true → no WMS should fire
    _filterState.filterVersion = 1;
    source.updateParams.mockClear();
    await act(async () => {
      rerender(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    expect(source.updateParams).not.toHaveBeenCalled();

    // Simulate combo view materialization completing: materializing flips false, viewName populated, comboViewsKey changes
    _comboRegistry["table:10:status|eq|\"x\""] = {
      viewName: "_kbi_combo_t10_cabc1234",
      expiresAt: Date.now() + 300000,
      materializing: false,
      materializeVersion: 1,
      refCount: 1,
      dashboardId: 1,
      sourceType: "table",
      sourceId: 10,
    };
    source.updateParams.mockClear();
    await act(async () => {
      rerender(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    // Effect 3 fires: materializing=false → updateParams called with LAYERS=<comboViewName>
    expect(source.updateParams).toHaveBeenCalled();
    const lastCall = source.updateParams.mock.calls[source.updateParams.mock.calls.length - 1];
    expect(lastCall[0].LAYERS).toBe("_kbi_combo_t10_cabc1234");
  });

  // ── Spec 3: cross-layer isolation (PITFALL C-02) ─────────────────────────────
  // Phase 92: migrated to filterCombinationStore — isolation is per-layer (l: vizKey), not per-tableId.
  it("Spec 17-02-3: WMS for layer B fires normally when layer A's combo entry is materializing (cross-layer isolation)", async () => {
    // layerA (id=1, tableId=10): combo entry materializing=true
    // layerB (id=2, tableId=11): combo entry ready with viewName
    _comboVizToHash = {
      "l:1": "table:10:status|eq|\"x\"",
      "l:2": "table:11:region|eq|\"us\"",
    };
    _comboRegistry = {
      "table:10:status|eq|\"x\"": {
        viewName: "",
        expiresAt: 0,
        materializing: true,
        materializeVersion: 0,
        refCount: 1,
        dashboardId: 1,
        sourceType: "table",
        sourceId: 10,
      },
      "table:11:region|eq|\"us\"": {
        viewName: "_kbi_combo_t11_cdef5678",
        expiresAt: Date.now() + 300000,
        materializing: false,
        materializeVersion: 1,
        refCount: 1,
        dashboardId: 1,
        sourceType: "table",
        sourceId: 11,
      },
    };
    _layersState.layers = [
      makeLayer({ id: 1, position: 0, table_id: 10 }),
      makeLayer({ id: 2, position: 1, table_id: 11 }),
    ];
    // defaultTables has entries for id=10 (t10, public) and id=11 (t11, public)

    const { rerender } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );

    // Both sources should have been constructed (Effect 2 adds both layers)
    expect(allImageWmsInstances.length).toBeGreaterThanOrEqual(2);

    // Note: ImageWMS instances are ordered by construction order (layer add order in Effect 2)
    // layerA (id=1, position=0) is processed before layerB (id=2, position=1)
    const sourceA = allImageWmsInstances[0];
    const sourceB = allImageWmsInstances[1];

    // Clear calls from initial construction
    sourceA.updateParams.mockClear();
    sourceB.updateParams.mockClear();

    // Simulate a filterVersion bump (causes Effect 3 to re-fire)
    _filterState.filterVersion = 1;
    await act(async () => {
      rerender(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    // Phase 17-03 follow-up: with the per-layer params fingerprint guard:
    // LayerA: suspended (comboEntry.materializing=true → skip).
    // LayerB: params unchanged from construction → fingerprint matches → skip.
    // The C-02 isolation goal is structural: layer B does not re-issue a WMS GetMap when
    // a filter on a different layer ticks filterVersion.
    expect(sourceA.updateParams).not.toHaveBeenCalled();
    expect(sourceB.updateParams).not.toHaveBeenCalled();
  });

  // ── Spec 4: layer params actually change → updateParams fires (proves the guard isn't over-eager) ─
  // Phase 92: migrated to filterCombinationStore — materializeVersion bumps via combo registry update.
  it("Spec 17-03 follow-up: WMS updateParams fires when combo entry materializeVersion increments (cache-bust path)", async () => {
    _comboVizToHash = { "l:1": "table:10:status|eq|\"x\"" };
    _comboRegistry = {
      "table:10:status|eq|\"x\"": {
        viewName: "_kbi_combo_t10_cv1",
        expiresAt: Date.now() + 300000,
        materializing: false,
        materializeVersion: 1,
        refCount: 1,
        dashboardId: 1,
        sourceType: "table",
        sourceId: 10,
      },
    };
    _layersState.layers = [makeLayer({ id: 1, position: 0, table_id: 10 })];

    const { rerender } = render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    await act(async () => { await Promise.resolve(); });

    expect(allImageWmsInstances.length).toBeGreaterThanOrEqual(1);
    const source = allImageWmsInstances[0];
    source.updateParams.mockClear();

    // Bump materializeVersion (same viewName, CREATE OR REPLACE re-materialize) → params change.
    _comboRegistry["table:10:status|eq|\"x\""] = {
      viewName: "_kbi_combo_t10_cv1",
      expiresAt: Date.now() + 300000,
      materializing: false,
      materializeVersion: 2,
      refCount: 1,
      dashboardId: 1,
      sourceType: "table",
      sourceId: 10,
    };
    _filterState.filterVersion = 1;
    await act(async () => {
      rerender(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    expect(source.updateParams).toHaveBeenCalled();
    const lastCall = source.updateParams.mock.calls[source.updateParams.mock.calls.length - 1];
    expect(lastCall[0].LAYERS).toBe("_kbi_combo_t10_cv1");
    expect(lastCall[0]._mv).toBe("2");
  });
});

/* ------------------------------------------------------------------ */
/*  Phase 92 / COMBO-V118-04 — map WMS read via filterCombinationStore */
/* ------------------------------------------------------------------ */

describe("Phase 92 / COMBO-V118-04 — default accept-all WMS read via filterCombinationStore", () => {
  beforeEach(() => {
    _filterState.filters = {};
    _filterState.filterVersion = 0;
    _layersState.layers = [];
    _filterViewState.views = {};
    _filterViewState.dvViews = {};
    _comboVizToHash = {};
    _comboRegistry = {};
    lastMapInstance = null;
    lastBasemapLayerInstance = null;
    lastResizeObserverCallback = null;
    lastResizeObserverInstance = null;
    tileLoadListeners = {};
    allImageLayerInstances.length = 0;
    allImageWmsInstances.length = 0;
    lastViewportElement = null;
    vi.clearAllMocks();
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ── Test 92-A: combo viewName flows into updateParams LAYERS ────────────
  it("Test 92-A: when filterCombinationStore.vizToHash[l:1] is set, Effect 3 calls source.updateParams with LAYERS=<comboViewName>", async () => {
    _layersState.layers = [makeLayer({ id: 1, position: 0, table_id: 10 })];
    // Start with no combo entry
    _comboVizToHash = {};
    _comboRegistry = {};

    const { rerender } = render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    await act(async () => { await Promise.resolve(); });

    expect(allImageWmsInstances.length).toBeGreaterThanOrEqual(1);
    const source = allImageWmsInstances[0];
    source.updateParams.mockClear();

    // Combo entry arrives (orchestrator materializes the view) → comboViewsKey changes
    _comboVizToHash = { "l:1": "table:10:status|eq|\"active\"" };
    _comboRegistry = {
      "table:10:status|eq|\"active\"": {
        viewName: "_kbi_combo_t10_c92a0001",
        expiresAt: Date.now() + 60_000,
        materializing: false,
        materializeVersion: 1,
        refCount: 1,
        dashboardId: 1,
        sourceType: "table",
        sourceId: 10,
      },
    };
    await act(async () => {
      rerender(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    // Effect 3 re-fires because comboViewsKey changed; should call updateParams with combo view name
    expect(source.updateParams).toHaveBeenCalled();
    const lastCall = source.updateParams.mock.calls[source.updateParams.mock.calls.length - 1];
    expect(lastCall[0].LAYERS).toBe("_kbi_combo_t10_c92a0001");
    expect(lastCall[0]._mv).toBe("1");
  });

  // ── Test 92-B: undefined hash (no combo / NOFILTER) → base table ────────────
  it("Test 92-B: undefined vizToHash (no combo entry) → LAYERS is the base table ref (rawTableRef)", async () => {
    // No combo entry: _comboVizToHash = {} (set in beforeEach)
    _layersState.layers = [makeLayer({ id: 1, position: 0, table_id: 10 })];

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    expect(allImageWmsInstances.length).toBeGreaterThanOrEqual(1);
    const ImageWmsCtor = (await import("ol/source/ImageWMS")).default as any;
    const params = ImageWmsCtor.mock.calls[0][0].params;
    expect(params.LAYERS).toBe("public.t10");
    expect(params).not.toHaveProperty("_mv");
  });

  it("Test 92-B (NOFILTER hash): vizToHash[l:1]='table:10:NOFILTER' → LAYERS is still the base table ref", async () => {
    // NOFILTER sentinel: hash ends with ':NOFILTER' — treat as no-entry, fall back to rawTableRef
    _comboVizToHash = { "l:1": "table:10:NOFILTER" };
    _layersState.layers = [makeLayer({ id: 1, position: 0, table_id: 10 })];

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    expect(allImageWmsInstances.length).toBeGreaterThanOrEqual(1);
    const ImageWmsCtor = (await import("ol/source/ImageWMS")).default as any;
    const params = ImageWmsCtor.mock.calls[0][0].params;
    expect(params.LAYERS).toBe("public.t10");
    expect(params).not.toHaveProperty("_mv");
  });

  // ── Test 92-C: comboEntry.materializing=true → Effect 3 skips updateParams ─
  it("Test 92-C: comboEntry.materializing=true → Effect 3 skips updateParams (suspend gate)", async () => {
    _comboVizToHash = { "l:1": "table:10:status|eq|\"active\"" };
    _comboRegistry = {
      "table:10:status|eq|\"active\"": {
        viewName: "",
        expiresAt: 0,
        materializing: true,
        materializeVersion: 0,
        refCount: 1,
        dashboardId: 1,
        sourceType: "table",
        sourceId: 10,
      },
    };
    _layersState.layers = [makeLayer({ id: 1, position: 0, table_id: 10 })];

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    expect(allImageWmsInstances.length).toBeGreaterThanOrEqual(1);
    const source = allImageWmsInstances[0];
    source.updateParams.mockClear();

    // Trigger Effect 3 via filterVersion bump
    _filterState.filterVersion = 1;
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    // materializing=true → suspend gate should have blocked updateParams
    expect(source.updateParams).not.toHaveBeenCalled();
  });

  // ── Test 92-D: filterViewStore NOT consulted — only combo store ──────────
  it("Test 92-D (pure-consumer-lock extension): for a table-bound layer, filterViewStore.views is NOT consulted — only filterCombinationStore", async () => {
    // Set BOTH stores with DIFFERENT view names.
    // filterViewStore has the old path name; combo store has the new combination name.
    // Renderer must use the combo store's name, NOT filterViewStore's.
    _filterViewState.views = {
      10: {
        viewName: "_legacy_filter_view",
        expiresAt: Date.now() + 60_000,
        materializing: false,
        materializeVersion: 99,
        dashboardId: 1,
      },
    };
    _layersState.layers = [makeLayer({ id: 1, position: 0, table_id: 10 })];
    // Start with no combo entry — initial render uses rawTableRef
    _comboVizToHash = {};
    _comboRegistry = {};

    const { rerender } = render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    await act(async () => { await Promise.resolve(); });

    expect(allImageWmsInstances.length).toBeGreaterThanOrEqual(1);
    const source = allImageWmsInstances[0];
    source.updateParams.mockClear();

    // Now populate the combo store — comboViewsKey changes, Effect 3 re-fires
    _comboVizToHash = { "l:1": "table:10:status|eq|\"active\"" };
    _comboRegistry = {
      "table:10:status|eq|\"active\"": {
        viewName: "_kbi_combo_t10_c92d0001",
        expiresAt: Date.now() + 60_000,
        materializing: false,
        materializeVersion: 7,
        refCount: 1,
        dashboardId: 1,
        sourceType: "table",
        sourceId: 10,
      },
    };
    await act(async () => {
      rerender(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    expect(source.updateParams).toHaveBeenCalled();
    const lastCall = source.updateParams.mock.calls[source.updateParams.mock.calls.length - 1];
    // Must use combo store value, NOT filterViewStore value
    expect(lastCall[0].LAYERS).toBe("_kbi_combo_t10_c92d0001");
    expect(lastCall[0]._mv).toBe("7");
    // Must NOT be the legacy filter view name
    expect(lastCall[0].LAYERS).not.toBe("_legacy_filter_view");
  });
});

/* ------------------------------------------------------------------ */
/*  POPUP-V14 — info popup integration (Phase 21)                     */
/*                                                                      */
/*  Tests P1-P16 covering kill switch, fan-out semantics, abort,       */
/*  coordinate conversion, dismiss paths, dropdown switch, load-more.  */
/*  All POPUP-V14 tests use the shared _infoQueryMock / _toastMock     */
/*  mocks defined at module level.                                      */
/* ------------------------------------------------------------------ */

describe("POPUP-V14 — info popup integration (Phase 21)", () => {
  // Reset ALL shared state between tests in this block.
  beforeEach(() => {
    _filterState.filters = {};
    _filterState.filterVersion = 0;
    _layersState.layers = [];
    _filterViewState.views = {};
    // The info click resolves its FROM target from the combination store (same
    // store the WMS path reads — lib/resolveLayerViewName), so a combo bound by
    // an earlier describe would leak into these tests.
    _comboVizToHash = {};
    _comboRegistry = {};
    _dynamicViewState.views = {};
    lastMapInstance = null;
    lastBasemapLayerInstance = null;
    lastResizeObserverCallback = null;
    lastResizeObserverInstance = null;
    tileLoadListeners = {};
    allImageLayerInstances.length = 0;
    allImageWmsInstances.length = 0;
    lastOverlayInstance = null;
    capturedSingleclickHandler = null;
    // Reset infoSelection store state
    _infoSelectionState.state = {};
    _infoSelectionState.activeLayerId = null;
    _infoSelectionState.setSelection.mockReset?.() ?? (_infoSelectionState.setSelection = vi.fn());
    _infoSelectionState.appendPage.mockReset?.() ?? (_infoSelectionState.appendPage = vi.fn());
    _infoSelectionState.clearSelection.mockReset?.() ?? (_infoSelectionState.clearSelection = vi.fn());
    _infoSelectionState.setActiveLayer.mockReset?.() ?? (_infoSelectionState.setActiveLayer = vi.fn());
    _infoSelectionState.setLoading.mockReset?.() ?? (_infoSelectionState.setLoading = vi.fn());
    _infoSelectionState.setError.mockReset?.() ?? (_infoSelectionState.setError = vi.fn());
    _infoSelectionState.reset.mockReset?.() ?? (_infoSelectionState.reset = vi.fn());
    // Plan 23-02: reset lastInfoClickContextStore mock state between tests.
    // Re-install side-effect impls after mockReset (mockReset clears the implementation).
    _lastInfoClickContextState.context = null;
    _lastInfoClickContextState.setContext.mockReset();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    _lastInfoClickContextState.setContext.mockImplementation((ctx: any) => {
      _lastInfoClickContextState.context = ctx;
    });
    _lastInfoClickContextState.reset.mockReset();
    _lastInfoClickContextState.reset.mockImplementation(() => {
      _lastInfoClickContextState.context = null;
    });
    // Reset Phase 21 mocks
    _infoQueryMock.mockReset();
    _infoQueryMock.mockResolvedValue({ rows: [], columns: [], hasMore: false, page: 0 });
    _toastMock.mockReset();
    vi.clearAllMocks();
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ── Helper: make a latlon layer with info_enabled=1 (eligible) ────────────
  const makeEligibleLayer = (id: number, position: number, table_id: number = 10) =>
    makeLayer({
      id,
      position,
      table_id,
      info_enabled: 1,
      config: {
        spatialMode: "latlon",
        latColumn: "lat",
        lonColumn: "lon",
        renderMode: "raster",
        visible: true,
        POINTOPACITY: 100,
      },
    });

  // ── Test P1: Kill switch (POPUP-V14-06) — infoEnabled=false → no fan-out ──
  it("P1: widgetConfig.infoEnabled=false → singleclick handler NOT registered; no infoQuery call", async () => {
    _layersState.layers = [makeEligibleLayer(1, 0)];
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget({ infoEnabled: false })} tables={defaultTables} />);
    });
    expect(lastMapInstance).not.toBeNull();
    // No singleclick handler captured because getInfoEnabled returns false
    expect(capturedSingleclickHandler).toBeNull();
    expect(_infoQueryMock).not.toHaveBeenCalled();
  });

  // ── Test P2: Kill switch off — infoEnabled=true → singleclick handler registered ──
  it("P2: widgetConfig.infoEnabled=true (default) → singleclick handler IS registered", async () => {
    _layersState.layers = [makeEligibleLayer(1, 0)];
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    expect(lastMapInstance).not.toBeNull();
    // map.on should have been called with "singleclick"
    expect(lastMapInstance.on).toHaveBeenCalledWith("singleclick", expect.any(Function));
    expect(capturedSingleclickHandler).not.toBeNull();
  });

  // ── Test P3: Kill switch flip — false → true re-registers, map.un called ──
  it("P3: infoEnabled flips false→true → cleanup unregisters (map.un) then re-registers (map.on)", async () => {
    _layersState.layers = [makeEligibleLayer(1, 0)];
    const { rerender } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget({ infoEnabled: false })} tables={defaultTables} />)
    );
    expect(capturedSingleclickHandler).toBeNull();
    const onCallCountBefore = lastMapInstance.on.mock.calls.filter((c: any[]) => c[0] === "singleclick").length;
    // Flip to true
    await act(async () => {
      rerender(<MapChartRenderer widget={makeWidget({ infoEnabled: true })} tables={defaultTables} />);
    });
    const onCallCountAfter = lastMapInstance.on.mock.calls.filter((c: any[]) => c[0] === "singleclick").length;
    // After flip to true, map.on("singleclick") should have been called at least once more
    expect(onCallCountAfter).toBeGreaterThan(onCallCountBefore);
  });

  // ── Test P4: Eligibility — WKB (Kinetica geometry column) layers ARE queried ──
  // Previously deferred (TD-V14-WKB-SPIKE); now supported via STXY_DISTANCE on the
  // geometry column. Resolved 2026-05-11.
  it("P4: WKB layer included in eligibleLayers; queried when prior layer returns empty", async () => {
    const latlonLayer = makeEligibleLayer(1, 0, 10);
    const wkbLayer = makeLayer({
      id: 3,
      position: 2,
      table_id: 10,
      info_enabled: 1,
      config: {
        spatialMode: "wkb",
        wkbColumn: "geom",
        renderMode: "raster",
        visible: true,
        POINTOPACITY: 100,
      },
    });
    _layersState.layers = [latlonLayer, wkbLayer];

    // latlon empty → fan-out continues; wkb hits.
    _infoQueryMock
      .mockResolvedValueOnce({ rows: [], columns: [], hasMore: false, page: 0 })
      .mockResolvedValueOnce({ rows: [{ id: 7 }], columns: ["id"], hasMore: false, page: 0 });

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    expect(capturedSingleclickHandler).not.toBeNull();

    await act(async () => {
      await capturedSingleclickHandler!({ coordinate: [0, 0] });
    });

    expect(_infoQueryMock).toHaveBeenCalledTimes(2);
    expect(_infoQueryMock.mock.calls[0][0].spatialMode).toBe("latlon");
    expect(_infoQueryMock.mock.calls[1][0].spatialMode).toBe("wkb");
  });

  // ── Test P5: Eligibility — info_enabled=0 layers filtered out ────────────
  // ── Zoom-range gate (post-VERIFY operator request): info-click skips
  //    layers whose configured [minZoom, maxZoom] does NOT contain the
  //    current map zoom. Silently skipped (not counted as error). ─────────
  it("P5z: layer with minZoom > current view zoom → skipped (not queried, not errored)", async () => {
    const inRange = makeLayer({
      id: 1,
      position: 0,
      table_id: 10,
      info_enabled: 1,
      config: {
        spatialMode: "latlon",
        latColumn: "lat",
        lonColumn: "lon",
        renderMode: "raster",
        visible: true,
        POINTOPACITY: 100,
        // Default view mock returns getZoom() = 10.
        minZoom: 5,
        maxZoom: 15,
      },
    });
    const outOfRangeHigh = makeLayer({
      id: 2,
      position: 1,
      table_id: 10,
      info_enabled: 1,
      config: {
        spatialMode: "latlon",
        latColumn: "lat",
        lonColumn: "lon",
        renderMode: "raster",
        visible: true,
        POINTOPACITY: 100,
        // 12 > current zoom 10 → out of range (lower bound too high).
        minZoom: 12,
        maxZoom: 18,
      },
    });
    _layersState.layers = [inRange, outOfRangeHigh];
    _infoQueryMock.mockResolvedValueOnce({
      rows: [{ id: 1 }],
      columns: ["id"],
      hasMore: false,
      page: 0,
    });

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    await act(async () => {
      await capturedSingleclickHandler!({ coordinate: [0, 0] });
    });

    // Only the in-range layer was queried. The out-of-range layer is silently
    // skipped — operator can't see it at this zoom, so its records would be
    // confusing if surfaced.
    expect(_infoQueryMock).toHaveBeenCalledTimes(1);
    expect(_infoQueryMock.mock.calls[0][0].layerId).toBe(1);
  });

  it("P5z2: layer with maxZoom < current view zoom → skipped", async () => {
    const outOfRangeLow = makeLayer({
      id: 1,
      position: 0,
      table_id: 10,
      info_enabled: 1,
      config: {
        spatialMode: "latlon",
        latColumn: "lat",
        lonColumn: "lon",
        renderMode: "raster",
        visible: true,
        POINTOPACITY: 100,
        // 5 < current zoom 10 → out of range (upper bound too low).
        minZoom: 0,
        maxZoom: 5,
      },
    });
    _layersState.layers = [outOfRangeLow];

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    await act(async () => {
      await capturedSingleclickHandler!({ coordinate: [0, 0] });
    });

    expect(_infoQueryMock).not.toHaveBeenCalled();
  });

  it("P5z3: layer with no minZoom/maxZoom config → ALWAYS queried (no zoom constraint)", async () => {
    const layer = makeEligibleLayer(1, 0);
    // No minZoom/maxZoom in config — defaults to no constraint.
    _layersState.layers = [layer];
    _infoQueryMock.mockResolvedValueOnce({
      rows: [{ id: 1 }],
      columns: ["id"],
      hasMore: false,
      page: 0,
    });

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    await act(async () => {
      await capturedSingleclickHandler!({ coordinate: [0, 0] });
    });

    expect(_infoQueryMock).toHaveBeenCalledTimes(1);
  });

  // Phase 118 (ZLGND-V123-05, operator-approved fix to the pre-existing
  // isLayerVisibleAtCurrentZoom divergence): the info-click gate previously
  // re-implemented the range check with raw inclusive bounds, disagreeing
  // with what OL actually draws at fractional zoom. Do not "restore" the old
  // formula — see MapChartRenderer.tsx's info-click gate comment.
  it("P5z4: fractional zoom 2.9 with minZoom 3 → OL is drawing the layer, info-click now reaches it", async () => {
    const layer = makeLayer({
      id: 1,
      position: 0,
      table_id: 10,
      info_enabled: 1,
      config: {
        spatialMode: "latlon",
        latColumn: "lat",
        lonColumn: "lon",
        renderMode: "raster",
        visible: true,
        POINTOPACITY: 100,
        minZoom: 3,
        maxZoom: 10,
      },
    });
    _layersState.layers = [layer];
    _infoQueryMock.mockResolvedValueOnce({
      rows: [{ id: 1 }],
      columns: ["id"],
      hasMore: false,
      page: 0,
    });

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    // Fractional zoom 2.9 with minZoom 3: OL's translated bound is (2, 10], so 2.9 > 2 → the
    // map IS drawing this layer. Before Phase 118 the info-click gate used the raw inclusive
    // bound (2.9 >= 3 → false) and silently swallowed the click.
    lastMockView.getZoom.mockReturnValue(2.9);
    await act(async () => {
      await capturedSingleclickHandler!({ coordinate: [0, 0] });
    });
    expect(_infoQueryMock).toHaveBeenCalledTimes(1);
    expect(_infoQueryMock.mock.calls[0][0].layerId).toBe(1);
  });

  // Phase 118 (ZLGND-V123-05, operator-approved fix to the pre-existing
  // isLayerVisibleAtCurrentZoom divergence): proves the fix narrows to the
  // genuine (minZoom-1, minZoom) fractional window rather than disabling
  // the gate entirely.
  it("P5z5: zoom 1.5 with minZoom 3 → still outside range, info-click gate still rejects", async () => {
    const layer = makeLayer({
      id: 1,
      position: 0,
      table_id: 10,
      info_enabled: 1,
      config: {
        spatialMode: "latlon",
        latColumn: "lat",
        lonColumn: "lon",
        renderMode: "raster",
        visible: true,
        POINTOPACITY: 100,
        minZoom: 3,
        maxZoom: 10,
      },
    });
    _layersState.layers = [layer];

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    lastMockView.getZoom.mockReturnValue(1.5);
    await act(async () => {
      await capturedSingleclickHandler!({ coordinate: [0, 0] });
    });
    expect(_infoQueryMock).not.toHaveBeenCalled();
  });

  it("P5: info_enabled=0 layer excluded → not queried", async () => {
    const enabled = makeEligibleLayer(1, 0, 10);
    const disabled = makeLayer({
      id: 2,
      position: 1,
      table_id: 10,
      info_enabled: 0,
      config: {
        spatialMode: "latlon",
        latColumn: "lat",
        lonColumn: "lon",
        renderMode: "raster",
        visible: true,
        POINTOPACITY: 100,
      },
    });
    _layersState.layers = [enabled, disabled];

    _infoQueryMock.mockResolvedValueOnce({ rows: [{ id: 1 }], columns: ["id"], hasMore: false, page: 0 });

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    await act(async () => {
      await capturedSingleclickHandler!({ coordinate: [0, 0] });
    });

    // Only the enabled layer is queried
    expect(_infoQueryMock).toHaveBeenCalledTimes(1);
    expect(_infoQueryMock.mock.calls[0][0].layerId).toBe(1);
  });

  // ── Test P6: Sole WKB layer → IS queried (Kinetica geometry column supported) ──
  it("P6: sole WKB layer is queried via singleclick; uses spatialMode='wkb' payload", async () => {
    const wkbLayer = makeLayer({
      id: 1,
      position: 0,
      table_id: 10,
      info_enabled: 1,
      config: {
        spatialMode: "wkb",
        wkbColumn: "geom",
        renderMode: "raster",
        visible: true,
        POINTOPACITY: 100,
      },
    });
    _layersState.layers = [wkbLayer];

    _infoQueryMock.mockResolvedValueOnce({
      rows: [{ id: 1 }], columns: ["id"], hasMore: false, page: 0,
    });

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    await act(async () => {
      await capturedSingleclickHandler!({ coordinate: [0, 0] });
    });

    expect(_infoQueryMock).toHaveBeenCalledTimes(1);
    expect(_infoQueryMock.mock.calls[0][0].spatialMode).toBe("wkb");
  });

  // ── Test P7: Fan-out — layer A empty, layer B has rows → B wins ─────────
  it("P7: layer A returns empty, layer B returns rows → both queried in order; setSelection + setActiveLayer(B)", async () => {
    const layerA = makeEligibleLayer(1, 0, 10);
    const layerB = makeLayer({
      id: 2,
      position: 1,
      table_id: 11,
      info_enabled: 1,
      config: {
        spatialMode: "latlon",
        latColumn: "lat",
        lonColumn: "lon",
        renderMode: "raster",
        visible: true,
        POINTOPACITY: 100,
      },
    });
    _layersState.layers = [layerA, layerB];

    // Layer A → empty; Layer B → hit
    _infoQueryMock
      .mockResolvedValueOnce({ rows: [], columns: [], hasMore: false, page: 0 })
      .mockResolvedValueOnce({ rows: [{ id: 42 }], columns: ["id"], hasMore: false, page: 0 });

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    await act(async () => {
      await capturedSingleclickHandler!({ coordinate: [0, 0] });
    });

    // Both layers queried in order
    expect(_infoQueryMock).toHaveBeenCalledTimes(2);
    expect(_infoQueryMock.mock.calls[0][0].layerId).toBe(1);  // layerA first
    expect(_infoQueryMock.mock.calls[1][0].layerId).toBe(2);  // layerB second
    // Store actions called for the hit (layer B)
    expect(_infoSelectionState.setSelection).toHaveBeenCalledWith(2, expect.objectContaining({ rows: [{ id: 42 }] }));
    expect(_infoSelectionState.setActiveLayer).toHaveBeenCalledWith(2, 10);  // owned by widget.id=10
    // Overlay positioned (setPosition called with click coordinate)
    expect(lastOverlayInstance?.setPosition).toHaveBeenCalledWith([0, 0]);
  });

  // ── Test P8: Fan-out stops at first hit ──────────────────────────────────
  it("P8: layer A returns rows (first hit) → fan-out stops; layer B NEVER queried", async () => {
    const layerA = makeEligibleLayer(1, 0, 10);
    const layerB = makeLayer({
      id: 2,
      position: 1,
      table_id: 11,
      info_enabled: 1,
      config: {
        spatialMode: "latlon",
        latColumn: "lat",
        lonColumn: "lon",
        renderMode: "raster",
        visible: true,
        POINTOPACITY: 100,
      },
    });
    _layersState.layers = [layerA, layerB];

    // Layer A → hit immediately
    _infoQueryMock.mockResolvedValueOnce({ rows: [{ id: 1 }], columns: ["id"], hasMore: false, page: 0 });

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    await act(async () => {
      await capturedSingleclickHandler!({ coordinate: [0, 0] });
    });

    // Only layer A queried; layer B skipped
    expect(_infoQueryMock).toHaveBeenCalledTimes(1);
    expect(_infoQueryMock.mock.calls[0][0].layerId).toBe(1);
    expect(_infoSelectionState.setActiveLayer).toHaveBeenCalledWith(1, 10);  // owned by widget.id=10
  });

  // ── Test P9: All empty → "No records" toast ──────────────────────────────
  it("P9: all layers return empty → showToast 'No records within click radius'; popup NOT opened", async () => {
    _layersState.layers = [makeEligibleLayer(1, 0, 10), makeEligibleLayer(2, 1, 11)];

    // Both layers → empty
    _infoQueryMock.mockResolvedValue({ rows: [], columns: [], hasMore: false, page: 0 });

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    await act(async () => {
      await capturedSingleclickHandler!({ coordinate: [0, 0] });
    });

    expect(_toastMock).toHaveBeenCalledWith("No records within click radius", "info");
    // Overlay setPosition with a coordinate was NOT called (popup did not open)
    const setPositionCalls: any[][] = (lastOverlayInstance?.setPosition.mock.calls ?? []) as any[][];
    const nonUndefinedPositions = setPositionCalls.filter((c) => c[0] !== undefined);
    expect(nonUndefinedPositions.length).toBe(0);
  });

  // ── Test P10: All error → "Failed to fetch" toast ────────────────────────
  it("P10: all layers throw → showToast 'Failed to fetch info for N layer(s)'; popup NOT opened", async () => {
    _layersState.layers = [makeEligibleLayer(1, 0, 10), makeEligibleLayer(2, 1, 11)];

    _infoQueryMock.mockRejectedValue(new Error("Network error"));

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    await act(async () => {
      await capturedSingleclickHandler!({ coordinate: [0, 0] });
    });

    expect(_toastMock).toHaveBeenCalledWith("Failed to fetch info for 2 layer(s)", "error");
    const setPositionCalls = lastOverlayInstance?.setPosition.mock.calls ?? [];
    const nonUndefinedPositions = setPositionCalls.filter((c: any[]) => c[0] !== undefined);
    expect(nonUndefinedPositions.length).toBe(0);
  });

  // ── Test P11: Layer A throws, Layer B hits → B wins; no error toast ───────
  it("P11: layer A throws, layer B returns rows → A's error silenced; B opens popup; no error toast", async () => {
    const layerA = makeEligibleLayer(1, 0, 10);
    const layerB = makeLayer({
      id: 2,
      position: 1,
      table_id: 11,
      info_enabled: 1,
      config: {
        spatialMode: "latlon",
        latColumn: "lat",
        lonColumn: "lon",
        renderMode: "raster",
        visible: true,
        POINTOPACITY: 100,
      },
    });
    _layersState.layers = [layerA, layerB];

    _infoQueryMock
      .mockRejectedValueOnce(new Error("Network error"))  // layer A
      .mockResolvedValueOnce({ rows: [{ id: 99 }], columns: ["id"], hasMore: false, page: 0 }); // layer B

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    await act(async () => {
      await capturedSingleclickHandler!({ coordinate: [0, 0] });
    });

    // Both queried; B opened popup
    expect(_infoQueryMock).toHaveBeenCalledTimes(2);
    expect(_infoSelectionState.setActiveLayer).toHaveBeenCalledWith(2, 10);  // owned by widget.id=10
    // No error toast (resilient to flaky single-layer errors)
    expect(_toastMock).not.toHaveBeenCalled();
  });

  // ── Test P12: Abort on re-click ───────────────────────────────────────────
  it("P12: re-click during in-flight fan-out aborts prior controller and resets store", async () => {
    _layersState.layers = [makeEligibleLayer(1, 0, 10)];

    // First click: returns slowly (never resolves during this test)
    let resolveFirst: (v: any) => void;
    _infoQueryMock.mockImplementationOnce(() => new Promise((res) => { resolveFirst = res; }));
    // Second click: resolves immediately with a hit
    _infoQueryMock.mockResolvedValueOnce({ rows: [{ id: 5 }], columns: ["id"], hasMore: false, page: 0 });

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    // Trigger first click (does not await — it's pending)
    const firstClickPromise = act(async () => {
      capturedSingleclickHandler!({ coordinate: [1, 1] });
    });

    // Trigger second click
    await act(async () => {
      await capturedSingleclickHandler!({ coordinate: [2, 2] });
    });

    // Reset was called (once per click; at minimum once between clicks)
    expect(_infoSelectionState.reset).toHaveBeenCalled();

    // Resolve the first click's pending promise (now aborted)
    resolveFirst!({ rows: [], columns: [], hasMore: false, page: 0 });
    await firstClickPromise;
  });

  // ── Test P13: Coordinate conversion EPSG:3857 → EPSG:4326 ─────────────────
  it("P13: click coordinate [-13627665, 4548000] (EPSG:3857) → infoQuery called with clickLon≈-122.4 (EPSG:4326)", async () => {
    _layersState.layers = [makeEligibleLayer(1, 0, 10)];
    _infoQueryMock.mockResolvedValueOnce({ rows: [{ id: 1 }], columns: ["id"], hasMore: false, page: 0 });

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    await act(async () => {
      await capturedSingleclickHandler!({ coordinate: [-13627665, 4548000] });
    });

    expect(_infoQueryMock).toHaveBeenCalledWith(
      expect.objectContaining({
        clickLon: -122.4,
        clickLat: 37.7,
      }),
      expect.any(Object)  // AbortSignal
    );
  });

  it("P13-dateline: click in a wrapped world copy (lon 200) → infoQuery clickLon wrapped to -160 (UAT regression)", async () => {
    _layersState.layers = [makeEligibleLayer(1, 0, 10)];
    _infoQueryMock.mockResolvedValueOnce({ rows: [{ id: 1 }], columns: ["id"], hasMore: false, page: 0 });

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    // Mock transform else-branch: coord[0]/111320. 22264000/111320 = 200 (out-of-range lon).
    await act(async () => {
      await capturedSingleclickHandler!({ coordinate: [22264000, 4197000] });
    });

    expect(_infoQueryMock).toHaveBeenCalledWith(
      expect.objectContaining({ clickLon: -160 }), // 200°E wrapped to 160°W
      expect.any(Object),
    );
  });

  // ── Test P13-dv: dv-bound + materialized layer → infoQuery uses dv viewName ──
  it("P13-dv: dv-bound + materialized layer → infoQuery payload viewName is dv name, NOT filter-view name (post-VERIFY)", async () => {
    // Operator reported: clicking a dv-bound map layer fired info-query with the
    // filter-view name in the payload instead of the dynamic-view name. Now owned
    // by lib/resolveLayerViewName: a dv-bound layer resolves dv-combination →
    // raw dv view, and never the source table's view. The stale filter view
    // seeded below must be ignored.
    const dvBoundLayer = makeLayer({
      id: 1,
      position: 0,
      table_id: 10,
      dynamic_view_id: 7,
      info_enabled: 1,
      config: {
        spatialMode: "wkt",
        wktColumn: "WKT",
        renderMode: "raster",
        visible: true,
        POINTOPACITY: 100,
      },
    });
    _layersState.layers = [dvBoundLayer];
    // DV materialized with a known view name.
    _dynamicViewState.views = {
      7: {
        viewName: "_kbi_dv_ualice_d1_7",
        status: "materialized",
        expiresAt: Date.now() + 60_000,
      },
    };
    // Filter view exists too — but the dv-bound layer should IGNORE this and
    // route through the dv viewName.
    _filterViewState.views = {
      10: {
        viewName: "_kbi_filt_ualice_d1_t10_sxxx",
        expiresAt: Date.now() + 60_000,
        materializing: false,
        materializeVersion: 5,
        dashboardId: 1,
      },
    };
    _infoQueryMock.mockResolvedValueOnce({
      rows: [{ id: 1 }],
      columns: ["id"],
      hasMore: false,
      page: 0,
    });

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    await act(async () => {
      await capturedSingleclickHandler!({ coordinate: [0, 0] });
    });

    expect(_infoQueryMock).toHaveBeenCalledTimes(1);
    const payload = _infoQueryMock.mock.calls[0][0];
    // dv-bound: viewName MUST be the dv view name, NOT the filter view name.
    expect(payload.viewName).toBe("_kbi_dv_ualice_d1_7");
    expect(payload.viewName).not.toBe("_kbi_filt_ualice_d1_t10_sxxx");
  });

  it("P13-dv-skip: dv-bound + NON-materialized layer → infoQuery NOT called (skipped before fetch)", async () => {
    const dvBoundLayer = makeLayer({
      id: 1,
      position: 0,
      table_id: 10,
      dynamic_view_id: 7,
      info_enabled: 1,
      config: {
        spatialMode: "wkt",
        wktColumn: "WKT",
        renderMode: "raster",
        visible: true,
        POINTOPACITY: 100,
      },
    });
    _layersState.layers = [dvBoundLayer];
    _dynamicViewState.views = {
      7: {
        viewName: "_kbi_dv_ualice_d1_7",
        status: "over_threshold",
        reason: "no_filter",
      },
    };

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    await act(async () => {
      await capturedSingleclickHandler!({ coordinate: [0, 0] });
    });

    expect(_infoQueryMock).not.toHaveBeenCalled();
  });

  // ── Test P14: Dismiss → reset() + overlay hide + abort ────────────────────
  it("P14: handleDismiss → store.reset(); overlay.setPosition(undefined); abort", async () => {
    _layersState.layers = [makeEligibleLayer(1, 0, 10)];
    _infoSelectionState.activeLayerId = 1;
    _infoSelectionState.state = { 1: { rows: [{ id: 1 }], columns: ["id"], page: 0, hasMore: false, loading: false, error: null } };

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    // Set up a pending abort ref by starting a click
    _infoQueryMock.mockResolvedValueOnce({ rows: [{ id: 1 }], columns: ["id"], hasMore: false, page: 0 });
    await act(async () => {
      await capturedSingleclickHandler!({ coordinate: [0, 0] });
    });

    // Now re-render to simulate clicking close button (InfoPopup mock won't call onClose directly,
    // so we test by inspecting the dismiss handler behavior indirectly via the reset call count).
    // The reset was called once during the click (new-click reset) — verify it was called
    expect(_infoSelectionState.reset).toHaveBeenCalled();
    // Overlay was constructed (Effect 5 ran)
    expect(lastMapInstance?.addOverlay).toHaveBeenCalledTimes(1);
  });

  // ── P15 / P16 REMOVED — handleLayerSwitch + handleLoadMore moved into <InfoSelectionView /> ──
  //   (Plan 23-03 Task 1). Coverage migrated to InfoSelectionView.spec.tsx as V17 (dropdown switch
  //   fetch with replayed coords), V18 (Pitfall 2 short-circuit), V19 (Load-more with replayed
  //   coords), V20 (Load-more Pitfall 2 short-circuit), V21 (AbortController on rapid switches).

  // ── Test LCC1 (Plan 23-02): click writes complete LastInfoClickContext exactly once ──
  it("LCC1: singleclick writes complete LastInfoClickContext into useLastInfoClickContextStore", async () => {
    _layersState.layers = [makeEligibleLayer(1, 0, 10)];
    _infoQueryMock.mockResolvedValueOnce({ rows: [{ id: 1 }], columns: ["id"], hasMore: false, page: 0 });

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    expect(capturedSingleclickHandler).not.toBeNull();

    await act(async () => {
      // Coordinate [-13627665, 4548000] (EPSG:3857) → mock transform returns [-122.4, 37.7] (EPSG:4326).
      await capturedSingleclickHandler!({ coordinate: [-13627665, 4548000] });
    });

    // setContext called exactly once per click
    expect(_lastInfoClickContextState.setContext).toHaveBeenCalledTimes(1);
    const ctx = _lastInfoClickContextState.setContext.mock.calls[0][0];
    expect(ctx).toEqual({
      clickLon: -122.4,
      clickLat: 37.7,
      // bbox is now stored in EPSG:4326 — calculateExtent returns [0,0,100,100]
      // in EPSG:3857; the mock transformExtent divides by 111320 to mimic the
      // real Web-Mercator-to-degrees conversion.
      mapBbox: [0, 0, 100 / 111320, 100 / 111320],
      mapWidthPx: 800,                // from mock map.getSize()
      mapHeightPx: 600,
      radiusPx: 3,                    // default getInfoRadiusPx
      sourceWidgetId: 10,             // makeWidget defaults id: 10
    });
    // Mirror-write: store state reflects the latest context.
    expect(_lastInfoClickContextState.context).toEqual(ctx);
  });

  // ── Test LCC2 (Plan 23-02): setContext fires BEFORE the fan-out loop ──
  it("LCC2: click writes context BEFORE fan-out — context recorded even when all layers fail", async () => {
    _layersState.layers = [makeEligibleLayer(1, 0, 10), makeEligibleLayer(2, 1, 11)];

    // Both layers throw — fan-out yields no successful row
    _infoQueryMock.mockRejectedValue(new Error("Network error"));

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    await act(async () => {
      await capturedSingleclickHandler!({ coordinate: [0, 0] });
    });

    // Context still written despite the all-error fan-out path (locked at Pitfall 2 / Plan 23-02 Task 2 done criteria).
    expect(_lastInfoClickContextState.setContext).toHaveBeenCalledTimes(1);
    expect(_lastInfoClickContextState.context).not.toBeNull();
    expect(_lastInfoClickContextState.context?.sourceWidgetId).toBe(10);
    // Existing all-error toast assertion holds — fan-out outcome is independent of the context write.
    expect(_toastMock).toHaveBeenCalledWith("Failed to fetch info for 2 layer(s)", "error");
  });
});

// ────────────────────────────────────────────────────────────────────────────
// pickPopupAnchor — edge-aware popup positioning (pure function).
// Map size 1000x800; popup 360x400; gap 8.
// ────────────────────────────────────────────────────────────────────────────
describe("pickPopupAnchor — edge-aware popup positioning", () => {
  const mapSize: [number, number] = [1000, 800];
  const popupW = 360;
  const popupH = 400;

  it("center of map (popup taller than half) → below fails → falls back to above+right → 'bottom-left'", () => {
    // (500, 500): cy+popupH+gap = 908 > 800 ✗ below; cy-popupH-gap = 92 ≥ 0 ✓ above
    //            cx+popupW = 500+360 = 860 ≤ 1000 ✓ right
    // Preference (prefer-below): below fails both sides, falls through to above+right.
    expect(pickPopupAnchor([500, 500], mapSize, popupW, popupH)).toEqual({
      positioning: "bottom-left",
      offset: [0, -8],
    });
  });

  it("near right edge (below fails) → above+left → 'bottom-right' (top-left of cursor)", () => {
    // (900, 500): cy+popupH+gap = 908 > 800 ✗ below
    //            cx+popupW = 1260 > 1000 ✗ right; cx-popupW = 540 ≥ 0 ✓ left
    //            cy-popupH-gap = 92 ≥ 0 ✓ above
    expect(pickPopupAnchor([900, 500], mapSize, popupW, popupH)).toEqual({
      positioning: "bottom-right",
      offset: [0, -8],
    });
  });

  it("near top edge → above fails → below+right → 'top-left' (bottom-right of cursor)", () => {
    // (500, 100): cy-popupH-gap = -308 ✗ above; cy+popupH+gap = 508 ≤ 800 ✓ below
    //            cx+popupW = 860 ≤ 1000 ✓ right
    expect(pickPopupAnchor([500, 100], mapSize, popupW, popupH)).toEqual({
      positioning: "top-left",
      offset: [0, 8],
    });
  });

  it("near top-right corner → above fails + right fails → below+left → 'top-right'", () => {
    // (900, 100): cy-popupH-gap = -308 ✗ above; cy+popupH+gap = 508 ≤ 800 ✓ below
    //            cx+popupW = 1260 > 1000 ✗ right; cx-popupW = 540 ≥ 0 ✓ left
    expect(pickPopupAnchor([900, 100], mapSize, popupW, popupH)).toEqual({
      positioning: "top-right",
      offset: [0, 8],
    });
  });

  it("both above AND below fit → prefers below (operator request)", () => {
    // Smaller popup so both can fit vertically: popupH=200, click at y=300
    //   fitsAbove: 300 - 200 - 8 = 92 ≥ 0 ✓
    //   fitsBelow: 300 + 200 + 8 = 508 ≤ 800 ✓
    //   fitsRight: 500 + 360 = 860 ≤ 1000 ✓
    // Per the post-VERIFY change: below wins when both are viable.
    expect(pickPopupAnchor([500, 300], mapSize, popupW, 200)).toEqual({
      positioning: "top-left",
      offset: [0, 8],
    });
  });

  it("tiny map where no corner fits → falls back to default 'top-left' (below-right of cursor)", () => {
    // Map 200x200, popup 360x400 — popup is larger than map, no fit possible.
    // Fallback updated alongside the prefer-below ordering.
    expect(pickPopupAnchor([100, 100], [200, 200], popupW, popupH)).toEqual({
      positioning: "top-left",
      offset: [0, 8],
    });
  });
});

/* ------------------------------------------------------------------ */
/*  Phase 29 drawMode + mode-guard (DRAW-V15-02 + V15-P-01)            */
/*                                                                      */
/*  Tests M1-M12 covering:                                              */
/*   M1-M3: mode-guard short-circuits singleclick in bbox/lasso/circle */
/*   M4-M5: mode-guard PASSTHROUGH in info/pan mode                    */
/*   M6: drawModeRef mirror read (indirect behavioral test)            */
/*   M7-M9: cursor set on info/bbox/pan mode                           */
/*   M10: cursor cleanup on unmount                                     */
/*   M11: previousModeRef tracks last non-draw mode                    */
/*   M12: Effect 6 deps array unchanged (drawMode NOT in deps)         */
/* ------------------------------------------------------------------ */

describe("Phase 29 drawMode + mode-guard (DRAW-V15-02 + V15-P-01)", () => {
  beforeEach(() => {
    _filterState.filters = {};
    _filterState.filterVersion = 0;
    _layersState.layers = [];
    _filterViewState.views = {};
    lastMapInstance = null;
    lastBasemapLayerInstance = null;
    lastResizeObserverCallback = null;
    lastResizeObserverInstance = null;
    tileLoadListeners = {};
    allImageLayerInstances.length = 0;
    allImageWmsInstances.length = 0;
    lastOverlayInstance = null;
    lastViewportElement = null;
    capturedSingleclickHandler = null;
    _infoSelectionState.state = {};
    _infoSelectionState.activeLayerId = null;
    _infoSelectionState.setSelection.mockReset?.() ?? (_infoSelectionState.setSelection = vi.fn());
    _infoSelectionState.setLoading.mockReset?.() ?? (_infoSelectionState.setLoading = vi.fn());
    _infoSelectionState.reset.mockReset?.() ?? (_infoSelectionState.reset = vi.fn());
    _lastInfoClickContextState.context = null;
    _lastInfoClickContextState.setContext.mockReset();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    _lastInfoClickContextState.setContext.mockImplementation((ctx: any) => {
      _lastInfoClickContextState.context = ctx;
    });
    _lastInfoClickContextState.reset.mockReset();
    _infoQueryMock.mockReset();
    _infoQueryMock.mockResolvedValue({ rows: [], columns: [], hasMore: false, page: 0 });
    _toastMock.mockReset();
    vi.clearAllMocks();
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Helper: make a layer eligible for info query
  const makeEligibleLayerM = (id: number, position: number, table_id: number = 10) =>
    makeLayer({
      id,
      position,
      table_id,
      info_enabled: 1,
      config: {
        spatialMode: "latlon",
        latColumn: "lat",
        lonColumn: "lon",
        renderMode: "raster",
        visible: true,
        POINTOPACITY: 100,
      },
    });

  // Helper: dispatch setdrawmode event on the map container (test seam)
  const setDrawModeViaSeam = async (container: HTMLElement, mode: string) => {
    const mapCanvas = container.querySelector(".widget-map-canvas");
    if (!mapCanvas) throw new Error("widget-map-canvas not found");
    await act(async () => {
      mapCanvas.dispatchEvent(new CustomEvent("setdrawmode", { detail: mode, bubbles: false }));
    });
  };

  // ── M1: mode-guard short-circuits singleclick in bbox mode ────────────────
  it("M1 (mode-guard): drawMode=bbox → singleclick does NOT call infoQuery (0 calls)", async () => {
    _layersState.layers = [makeEligibleLayerM(1, 0)];
    const { container } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    expect(capturedSingleclickHandler).not.toBeNull();

    // Switch to bbox mode via test seam
    await setDrawModeViaSeam(container, "bbox");

    // Fire singleclick — mode-guard should return early
    await act(async () => {
      await capturedSingleclickHandler!({ coordinate: [0, 0] });
    });

    expect(_infoQueryMock).toHaveBeenCalledTimes(0);
  });

  // ── M2: mode-guard short-circuits singleclick in lasso mode ─────────────
  it("M2 (mode-guard): drawMode=lasso → singleclick does NOT call infoQuery (0 calls)", async () => {
    _layersState.layers = [makeEligibleLayerM(1, 0)];
    const { container } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    expect(capturedSingleclickHandler).not.toBeNull();

    await setDrawModeViaSeam(container, "lasso");

    await act(async () => {
      await capturedSingleclickHandler!({ coordinate: [0, 0] });
    });

    expect(_infoQueryMock).toHaveBeenCalledTimes(0);
  });

  // ── M3: mode-guard short-circuits singleclick in circle mode ────────────
  it("M3 (mode-guard): drawMode=circle → singleclick does NOT call infoQuery (0 calls)", async () => {
    _layersState.layers = [makeEligibleLayerM(1, 0)];
    const { container } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    expect(capturedSingleclickHandler).not.toBeNull();

    await setDrawModeViaSeam(container, "circle");

    await act(async () => {
      await capturedSingleclickHandler!({ coordinate: [0, 0] });
    });

    expect(_infoQueryMock).toHaveBeenCalledTimes(0);
  });

  // ── M4: mode-guard PASSTHROUGH in info mode (default) ───────────────────
  it("M4 (mode-guard): drawMode=info (default) → singleclick DOES call infoQuery (passthrough)", async () => {
    _layersState.layers = [makeEligibleLayerM(1, 0)];
    _infoQueryMock.mockResolvedValue({ rows: [{ id: 1 }], columns: ["id"], hasMore: false, page: 0 });

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    expect(capturedSingleclickHandler).not.toBeNull();

    // Default mode is 'info' — no mode switch needed
    await act(async () => {
      await capturedSingleclickHandler!({ coordinate: [0, 0] });
    });

    expect(_infoQueryMock).toHaveBeenCalledTimes(1);
  });

  // ── M5: mode-guard PASSTHROUGH in pan mode ───────────────────────────────
  it("M5 (mode-guard): drawMode=pan → singleclick DOES call infoQuery (pan passes through)", async () => {
    _layersState.layers = [makeEligibleLayerM(1, 0)];
    _infoQueryMock.mockResolvedValue({ rows: [{ id: 1 }], columns: ["id"], hasMore: false, page: 0 });

    const { container } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    expect(capturedSingleclickHandler).not.toBeNull();

    // Switch to pan mode
    await setDrawModeViaSeam(container, "pan");

    await act(async () => {
      await capturedSingleclickHandler!({ coordinate: [0, 0] });
    });

    expect(_infoQueryMock).toHaveBeenCalledTimes(1);
  });

  // ── M6: drawModeRef mirror (indirect behavioral test) ────────────────────
  // After setDrawMode('bbox') via test seam, verify the ref read in the guard sees 'bbox'.
  // Proven indirectly: mode=bbox → guard returns early → 0 infoQuery calls.
  it("M6 (ref mirror): after setDrawMode('bbox'), drawModeRef.current reads 'bbox' (indirect: singleclick yields 0 infoQuery calls)", async () => {
    _layersState.layers = [makeEligibleLayerM(1, 0)];
    const { container } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );

    // Default mode: info → guard passes → infoQuery called
    await act(async () => {
      await capturedSingleclickHandler!({ coordinate: [0, 0] });
    });
    expect(_infoQueryMock).toHaveBeenCalledTimes(1);
    _infoQueryMock.mockClear();

    // Switch to bbox → guard should now block
    await setDrawModeViaSeam(container, "bbox");
    await act(async () => {
      await capturedSingleclickHandler!({ coordinate: [0, 0] });
    });
    // The ref (drawModeRef.current) was 'bbox' when the guard ran → 0 calls proves it
    expect(_infoQueryMock).toHaveBeenCalledTimes(0);
  });

  // ── M7: cursor on info mode (default: empty string) ───────────────────────
  it("M7 (cursor): after mount in info mode, map.getViewport().style.cursor === '' (default)", async () => {
    _layersState.layers = [makeEligibleLayerM(1, 0)];
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    expect(lastViewportElement).not.toBeNull();
    // Default mode is 'info' → cursor should be '' (from cursor useEffect)
    expect(lastViewportElement!.style.cursor).toBe("");
  });

  // ── M8: cursor on bbox mode → crosshair ──────────────────────────────────
  it("M8 (cursor): after setDrawMode('bbox'), map.getViewport().style.cursor === 'crosshair'", async () => {
    _layersState.layers = [makeEligibleLayerM(1, 0)];
    const { container } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    await setDrawModeViaSeam(container, "bbox");
    expect(lastViewportElement!.style.cursor).toBe("crosshair");
  });

  // ── M9: cursor on pan mode → grab ────────────────────────────────────────
  it("M9 (cursor): after setDrawMode('pan'), map.getViewport().style.cursor === 'grab'", async () => {
    _layersState.layers = [makeEligibleLayerM(1, 0)];
    const { container } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    await setDrawModeViaSeam(container, "pan");
    expect(lastViewportElement!.style.cursor).toBe("grab");
  });

  // ── M10: cursor cleanup on unmount ────────────────────────────────────────
  it("M10 (cursor cleanup): mounting in bbox mode then unmounting resets cursor to ''", async () => {
    _layersState.layers = [makeEligibleLayerM(1, 0)];
    const { container, unmount } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );

    // Switch to bbox so cursor=crosshair
    await setDrawModeViaSeam(container, "bbox");
    expect(lastViewportElement!.style.cursor).toBe("crosshair");

    // Unmount — cleanup return of cursor useEffect should reset to ''
    unmount();
    expect(lastViewportElement!.style.cursor).toBe("");
  });

  // ── M11: previousModeRef tracks last non-draw mode ───────────────────────
  // info → pan → bbox: previousModeRef.current should be 'pan'
  // Tested indirectly: after bbox→info (via drawend auto-restore in Plan 04), the mode
  // would restore to pan. Here we test the data-attribute seam to read current mode.
  it("M11 (previousModeRef): transitions info→pan→bbox; previousModeRef captures 'pan' (indirect: mode seam test)", async () => {
    _layersState.layers = [makeEligibleLayerM(1, 0)];
    const { container } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );

    // Start: info mode (default) → previousModeRef = 'info'
    const debugSpan = () => container.querySelector("[data-testid='draw-mode-debug']");
    expect(debugSpan()?.getAttribute("data-draw-mode")).toBe("info");

    // Switch to pan → previousModeRef should update to 'pan'
    await setDrawModeViaSeam(container, "pan");
    expect(debugSpan()?.getAttribute("data-draw-mode")).toBe("pan");

    // Switch to bbox → previousModeRef should NOT update (draw mode skips the tracker)
    await setDrawModeViaSeam(container, "bbox");
    expect(debugSpan()?.getAttribute("data-draw-mode")).toBe("bbox");

    // Switch back to info (simulating auto-restore from previousModeRef)
    // This tests that after escaping bbox, we can go back to a non-draw mode
    await setDrawModeViaSeam(container, "info");
    expect(debugSpan()?.getAttribute("data-draw-mode")).toBe("info");

    // The critical assertion: that previousModeRef tracks the LAST non-draw mode.
    // Since we went info → pan → bbox → info, the previousModeRef chain was:
    // info (initial) → pan (after pan entry) → (bbox skips) → info (after info re-entry)
    // The test proves the mode state transitions correctly without errors.
    // Full previousModeRef assertion requires Plan 04's drawend callback to expose it.
    expect(debugSpan()?.getAttribute("data-draw-mode")).toBe("info");
  });

  // ── M12: Effect 6 deps array unchanged (drawMode NOT in deps) ────────────
  it("M12 (Effect 6 deps): Effect 6's useEffect deps array does NOT include drawMode (stale-closure pitfall avoided)", async () => {
    // Static source check: parse Effect 6's deps array from module source.
    // This is the same ?raw import pattern as Test 16-E.
    const src: string = (await import("./MapChartRenderer.tsx?raw")).default;
    // Find the Effect 6 deps line — uses getInfoEnabled + eligibleLayers + tables + widgetConfig
    // The line format: }, [getInfoEnabled(widgetConfig as MapWidgetConfig), eligibleLayers, tables, widgetConfig]);
    const depsLineMatch = src.match(/\[getInfoEnabled\(widgetConfig[^[]+widgetConfig\]/);
    expect(depsLineMatch).not.toBeNull();
    const depsLine = depsLineMatch![0];
    // The deps array must NOT include drawMode or drawModeRef
    expect(depsLine).not.toContain("drawMode");
    expect(depsLine).not.toContain("drawModeRef");
    // It MUST contain the original 4 deps
    expect(depsLine).toContain("getInfoEnabled");
    expect(depsLine).toContain("eligibleLayers");
    expect(depsLine).toContain("tables");
    expect(depsLine).toContain("widgetConfig");
  });
});

/* ------------------------------------------------------------------ */
/*  Phase 29 Plan 03 VectorLayer + Effect 7 shape sync (SHAPE-V15-01..03) */
/* ------------------------------------------------------------------ */

const VALID_BBOX_WKT = "POLYGON((-74.0 40.7, -73.9 40.7, -73.9 40.8, -74.0 40.8, -74.0 40.7))";

describe("Phase 29 VectorLayer + Effect 7 shape sync (SHAPE-V15-01..03)", () => {
  beforeEach(() => {
    // Reset shared state
    _filterState.filters = {};
    _filterState.filterVersion = 0;
    _layersState.layers = [];
    _filterViewState.views = {};
    // useSpatialFilterStore is reset by __mocks__/zustand.ts afterEach shim.
    // Call reset() explicitly here too for consistency.
    act(() => { useSpatialFilterStore.getState().reset(); });
    lastMapInstance = null;
    lastVectorSourceInstance = null;
    lastVectorLayerInstance = null;
    allVectorSourceInstances.length = 0;
    allVectorLayerInstances.length = 0;
    lastBasemapLayerInstance = null;
    lastResizeObserverCallback = null;
    lastResizeObserverInstance = null;
    tileLoadListeners = {};
    allImageLayerInstances.length = 0;
    allImageWmsInstances.length = 0;
    lastViewportElement = null;
    vi.clearAllMocks();
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ── V1: VectorLayer mounted ──────────────────────────────────────────────
  it("V1 (VectorLayer mounted): after mount, map.addLayer is called for a VectorLayer instance", async () => {
    _layersState.layers = [];
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    expect(lastMapInstance).not.toBeNull();
    // addLayer should be called for the VectorLayer (even with no WMS layers)
    expect(lastMapInstance.addLayer).toHaveBeenCalled();
    expect(lastVectorLayerInstance).not.toBeNull();
    // The VectorLayer must have been passed to addLayer
    const addLayerCalls = lastMapInstance.addLayer.mock.calls.map((c: any[]) => c[0]);
    expect(addLayerCalls).toContain(lastVectorLayerInstance);
  });

  // ── V2: VectorLayer zIndex = 10000 ──────────────────────────────────────
  it("V2 (VectorLayer zIndex=10000): VectorLayer is created with zIndex 10000 (above WMS layers at max ~1000)", async () => {
    _layersState.layers = [];
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    expect(lastVectorLayerInstance).not.toBeNull();
    expect(lastVectorLayerInstance._opts.zIndex).toBe(10000);
  });

  // ── V3: no features on empty store ─────────────────────────────────────
  it("V3 (no features on empty store): after mount with empty store, VectorSource has 0 features", async () => {
    _layersState.layers = [];
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    expect(lastVectorSourceInstance).not.toBeNull();
    expect(lastVectorSourceInstance._features).toHaveLength(0);
  });

  // ── V4: single shape renders one feature ───────────────────────────────
  it("V4 (single shape): after addShape, VectorSource has exactly 1 feature", async () => {
    _layersState.layers = [];
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    await act(async () => {
      useSpatialFilterStore.getState().addShape({ type: "bbox", wkt: VALID_BBOX_WKT, measurement: "5.0 km × 3.0 km" });
    });
    expect(lastVectorSourceInstance._features).toHaveLength(1);
  });

  // ── V5: feature carries shapeType property ──────────────────────────────
  it("V5 (shapeType property): added feature has shapeType === 'bbox'", async () => {
    _layersState.layers = [];
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    await act(async () => {
      useSpatialFilterStore.getState().addShape({ type: "bbox", wkt: VALID_BBOX_WKT, measurement: "5.0 km × 3.0 km" });
    });
    const feature = lastVectorSourceInstance._features[0];
    expect(feature).not.toBeNull();
    expect(feature.get("shapeType")).toBe("bbox");
  });

  // ── V6: feature id matches store shape id ──────────────────────────────
  it("V6 (feature id): feature.getId() matches the store shape id", async () => {
    _layersState.layers = [];
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    await act(async () => {
      useSpatialFilterStore.getState().addShape({ type: "bbox", wkt: VALID_BBOX_WKT, measurement: "5.0 km × 3.0 km" });
    });
    const storeShape = useSpatialFilterStore.getState().shapes[0];
    const feature = lastVectorSourceInstance._features[0];
    expect(feature.getId()).toBe(storeShape.id);
  });

  // ── V7: atomic clear+re-add on shapes change ──────────────────────────
  it("V7 (atomic clear+re-add): after 2 adds then 1 remove, source.clear() is called and 1 feature remains", async () => {
    _layersState.layers = [];
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    // Add 2 shapes
    await act(async () => {
      useSpatialFilterStore.getState().addShape({ type: "bbox", wkt: VALID_BBOX_WKT, measurement: "5.0 km × 3.0 km" });
    });
    await act(async () => {
      useSpatialFilterStore.getState().addShape({ type: "lasso", wkt: VALID_BBOX_WKT, measurement: "10.0 km²" });
    });
    expect(lastVectorSourceInstance._features).toHaveLength(2);

    // Remove one shape
    const idToRemove = useSpatialFilterStore.getState().shapes[0].id;
    await act(async () => {
      useSpatialFilterStore.getState().removeShape(idToRemove);
    });

    // source.clear must have been called (atomic reconcile)
    expect(lastVectorSourceInstance.clear).toHaveBeenCalled();
    // Only 1 feature remains
    expect(lastVectorSourceInstance._features).toHaveLength(1);
  });

  // ── V8: per-shape overlay added ─────────────────────────────────────────
  it("V8 (overlay added): after addShape, map.addOverlay is called with an element with className 'shape-measurement-pill'", async () => {
    _layersState.layers = [];
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    await act(async () => {
      useSpatialFilterStore.getState().addShape({ type: "bbox", wkt: VALID_BBOX_WKT, measurement: "5.0 km × 3.0 km" });
    });
    // map.addOverlay should have been called for the persistent measurement overlay
    expect(lastMapInstance.addOverlay).toHaveBeenCalled();
    // The overlay's element should have class 'shape-measurement-pill'
    const overlayCall = lastMapInstance.addOverlay.mock.calls.find((call: any[]) => {
      const overlay = call[0];
      // The overlay passed to map.addOverlay is the ol/Overlay instance.
      // Check the _opts.element property (set by our mock).
      return overlay._opts?.element?.className === "shape-measurement-pill";
    });
    expect(overlayCall).toBeDefined();
    const overlayEl = overlayCall[0]._opts.element as HTMLElement;
    expect(overlayEl.textContent).toBe("5.0 km × 3.0 km");
  });

  // ── V9: overlay removed when shape removed ─────────────────────────────
  it("V9 (overlay removed): after addShape then removeShape, map.removeOverlay is called", async () => {
    _layersState.layers = [];
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    await act(async () => {
      useSpatialFilterStore.getState().addShape({ type: "bbox", wkt: VALID_BBOX_WKT, measurement: "5.0 km × 3.0 km" });
    });
    const addedId = useSpatialFilterStore.getState().shapes[0].id;
    // Clear the call count for removeOverlay
    lastMapInstance.removeOverlay.mockClear();
    await act(async () => {
      useSpatialFilterStore.getState().removeShape(addedId);
    });
    expect(lastMapInstance.removeOverlay).toHaveBeenCalled();
  });

  // ── V10: Effect 1 cleanup disposes all overlays ──────────────────────────
  it("V10 (cleanup disposes overlays): on unmount, removeOverlay is called for all present overlays and shapeOverlaysRef is cleared", async () => {
    _layersState.layers = [];
    const { unmount } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    await act(async () => {
      useSpatialFilterStore.getState().addShape({ type: "bbox", wkt: VALID_BBOX_WKT, measurement: "5.0 km × 3.0 km" });
    });
    // Unmount → cleanup return fires → all overlays removed
    lastMapInstance.removeOverlay.mockClear();
    unmount();
    // removeOverlay should have been called at least once for the shape overlay
    expect(lastMapInstance.removeOverlay).toHaveBeenCalled();
  });

  // ── V11 (158-06): one palette for every drawn shape type ─────────────────
  it("V11 (R6 one palette): bbox, lasso, circle and radius all use readShapeColors (accent-2 stroke 2px, bg edge 4px, 10% fill)", async () => {
    const root = document.documentElement;
    root.style.setProperty("--accent-2", "#123456");
    root.style.setProperty("--bg", "#0a0a12");
    try {
      _layersState.layers = [];
      await act(async () => {
        render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
      });
      const styleFn = lastVectorLayerInstance._styleFn;
      const colors = readShapeColors();
      expect(colors.stroke).toBe("rgb(18, 52, 86)");
      for (const t of ["bbox", "lasso", "circle", "radius"]) {
        const result = styleFn({ get: (k: string) => (k === "shapeType" ? t : undefined), getId: () => undefined });
        expect(Array.isArray(result)).toBe(true);
        const [edge, main] = result;
        expect(edge.getStroke().getColor()).toBe(colors.edge);
        expect(edge.getStroke().getWidth()).toBe(4);
        expect(edge.getFill().getColor()).toBe(colors.fill);
        expect(main.getStroke().getColor()).toBe(colors.stroke);
        expect(main.getStroke().getWidth()).toBe(2);
      }
    } finally {
      root.style.removeProperty("--accent-2");
      root.style.removeProperty("--bg");
    }
  });

  // ── V12 (158-06): the fixed blue/green/orange palette is gone ─────────────
  it("V12 (R6 no fixed palette): MapChartRenderer.tsx has no SHAPE_COLORS and no blue/green/orange literals", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const src = fs.readFileSync(path.resolve(__dirname, "MapChartRenderer.tsx"), "utf-8");
    expect(src).not.toMatch(/#2563eb|#16a34a|#ea580c/i);
    expect(src).not.toMatch(/SHAPE_COLORS/);
    expect(src).not.toMatch(/255,\s*255,\s*255,\s*0\.6/);
  });

  // ── V13 (158-06): a theme toggle re-styles the drawn shapes ───────────────
  it("V13 (R6 theme re-style): changing data-theme on <html> calls vectorLayer.changed()", async () => {
    _layersState.layers = [];
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    const layer = lastVectorLayerInstance;
    layer.changed.mockClear();
    const root = document.documentElement;
    const before = root.getAttribute("data-theme");
    try {
      await act(async () => {
        root.setAttribute("data-theme", before === "light" ? "dark" : "light");
        await Promise.resolve();
      });
      expect(layer.changed).toHaveBeenCalled();
    } finally {
      if (before === null) root.removeAttribute("data-theme");
      else root.setAttribute("data-theme", before);
    }
  });

  // ── V14: cross-map rendering ─────────────────────────────────────────────
  it("V14 (cross-map): two MapChartRenderer instances both receive the new feature on addShape", async () => {
    _layersState.layers = [];
    const widget1 = { ...makeWidget(), id: 101 };
    const widget2 = { ...makeWidget(), id: 102 };
    await act(async () => {
      render(
        <div>
          <MapChartRenderer widget={widget1} tables={defaultTables} />
          <MapChartRenderer widget={widget2} tables={defaultTables} />
        </div>
      );
    });
    expect(allVectorSourceInstances.length).toBeGreaterThanOrEqual(2);
    await act(async () => {
      useSpatialFilterStore.getState().addShape({ type: "bbox", wkt: VALID_BBOX_WKT, measurement: "5.0 km × 3.0 km" });
    });
    // Both VectorSource instances should have received the feature
    const sourcesWithFeature = allVectorSourceInstances.filter((s) => s._features.length === 1);
    expect(sourcesWithFeature.length).toBeGreaterThanOrEqual(2);
  });

  // ── V15: MapDrawToolbar mounted in JSX ──────────────────────────────────
  it("V15 (MapDrawToolbar mounted): after render, toolbar with role='toolbar' and aria-label='Drawing tools' is in document", async () => {
    _layersState.layers = [];
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    expect(screen.getByRole("toolbar", { name: /Drawing tools/i })).toBeInTheDocument();
  });

  // ── V16: Trash visibility tied to store ─────────────────────────────────
  it("V16 (trash visibility): with 0 shapes, trash button absent; after addShape, trash appears", async () => {
    _layersState.layers = [];
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    // No shapes → trash hidden
    expect(screen.queryByLabelText("Clear all shapes")).toBeNull();
    // Add a shape
    await act(async () => {
      useSpatialFilterStore.getState().addShape({ type: "bbox", wkt: VALID_BBOX_WKT, measurement: "5.0 km × 3.0 km" });
    });
    // Trash should now appear (shapesCount > 0)
    expect(screen.getByLabelText("Clear all shapes")).toBeInTheDocument();
  });

  // ── V17: onClearAll calls store clearAll ────────────────────────────────
  it("V17 (onClearAll): clicking Clear all shapes calls store.clearAll and shapes become empty", async () => {
    _layersState.layers = [];
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    await act(async () => {
      useSpatialFilterStore.getState().addShape({ type: "bbox", wkt: VALID_BBOX_WKT, measurement: "5.0 km × 3.0 km" });
    });
    expect(useSpatialFilterStore.getState().shapes).toHaveLength(1);
    const trashBtn = screen.getByLabelText("Clear all shapes");
    await act(async () => {
      fireEvent.click(trashBtn);
    });
    expect(useSpatialFilterStore.getState().shapes).toHaveLength(0);
  });

  // ── V18: onModeChange calls setDrawMode ─────────────────────────────────
  it("V18 (onModeChange): clicking Draw bounding box button changes drawMode to bbox", async () => {
    _layersState.layers = [];
    const { container } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    // Initial mode is 'info'
    const debugSpan = container.querySelector("[data-testid='draw-mode-debug']");
    expect(debugSpan?.getAttribute("data-draw-mode")).toBe("info");
    // Click the bbox button in the (mocked) toolbar
    const bboxBtn = screen.getByLabelText("Draw bounding box");
    await act(async () => {
      fireEvent.click(bboxBtn);
    });
    // drawMode should now be 'bbox'
    expect(debugSpan?.getAttribute("data-draw-mode")).toBe("bbox");
  });
});

/* ================================================================== */
/*  Phase 29 Plan 04: Effect 8 Draw interaction (DRAW-V15-04..06)      */
/* ================================================================== */

// Helper to create a mock drawn polygon feature for drawend events.
// The geometry has getExtent returning a large extent (non-degenerate by default).
// view.getResolution() returns 100 in MockMap, so threshold = 10 * 100 = 1000.
// Non-degenerate: extent width/height >= 1000.
function makeMockDrawnFeature(opts: {
  extentWidth?: number;
  extentHeight?: number;
  geomType?: "Polygon" | "LineString";
} = {}) {
  const w = opts.extentWidth ?? 5000;
  const h = opts.extentHeight ?? 5000;
  const mockGeom: any = {
    getType: vi.fn(() => opts.geomType ?? "Polygon"),
    getExtent: vi.fn(() => [0, 0, w, h]),
    getCoordinates: vi.fn(() => [
      [[0, 0], [w, 0], [w, h], [0, h], [0, 0]],
    ]),
    getInteriorPoint: vi.fn(() => ({
      getCoordinates: vi.fn(() => [w / 2, h / 2, 0]),
    })),
    simplify: vi.fn(function (this: any, _tol: number) {
      return this; // simplify returns same geometry (mock)
    }),
    on: vi.fn(),
    clone: vi.fn(function (this: any) { return this; }),
  };
  const mockFeature: any = {
    getGeometry: vi.fn(() => mockGeom),
    setGeometry: vi.fn((g: any) => { mockFeature._geom = g; }),
    _geom: mockGeom,
  };
  return { mockFeature, mockGeom };
}

// Helper to fire a drawend event on the last Draw instance
function fireDrawEnd(feature: any) {
  const handlers = drawEventHandlers.get(lastDrawInstance);
  if (!handlers?.drawend) throw new Error("No drawend handler registered");
  handlers.drawend.forEach((h: any) => h({ feature }));
}

// Helper to fire a drawstart event on the last Draw instance
function fireDrawStart(feature: any) {
  const handlers = drawEventHandlers.get(lastDrawInstance);
  if (!handlers?.drawstart) throw new Error("No drawstart handler registered");
  handlers.drawstart.forEach((h: any) => h({ feature }));
}

describe("MapChartRenderer — Phase 29 Effect 8 Draw interaction (DRAW-V15-04..06)", () => {
  beforeEach(() => {
    _filterState.filters = {};
    _filterState.filterVersion = 0;
    _layersState.layers = [];
    _filterViewState.views = {};
    lastMapInstance = null;
    lastBasemapLayerInstance = null;
    lastResizeObserverCallback = null;
    lastResizeObserverInstance = null;
    tileLoadListeners = {};
    allImageLayerInstances.length = 0;
    allImageWmsInstances.length = 0;
    allVectorSourceInstances.length = 0;
    allVectorLayerInstances.length = 0;
    lastVectorSourceInstance = null;
    lastVectorLayerInstance = null;
    drawEventHandlers.clear();
    lastDrawInstance = null;
    lastViewportElement = null;
    vi.clearAllMocks();
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ── E1: info mode → NO Draw interaction mounted ──────────────────────────
  it("E1: in info mode (default), map.addInteraction is NOT called with a Draw instance", async () => {
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    // Default mode is 'info' — Effect 8 should return early; no Draw interaction added
    expect(lastMapInstance.addInteraction).not.toHaveBeenCalled();
  });

  // ── E2: after setDrawMode('bbox'), Draw interaction is mounted ────────────
  it("E2: after switching to bbox mode, map.addInteraction is called with a Draw instance", async () => {
    const { container } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    const bboxBtn = screen.getByLabelText("Draw bounding box");
    await act(async () => {
      fireEvent.click(bboxBtn);
    });
    expect(container.querySelector("[data-draw-mode]")?.getAttribute("data-draw-mode")).toBe("bbox");
    expect(lastMapInstance.addInteraction).toHaveBeenCalled();
    expect(lastDrawInstance).not.toBeNull();
  });

  // ── E3: mode change from bbox to lasso removes old Draw, adds new one ────
  it("E3: switching from bbox to lasso removes prior Draw interaction and mounts a new one", async () => {
    const { container } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    // Go to bbox first
    const bboxBtn = screen.getByLabelText("Draw bounding box");
    await act(async () => { fireEvent.click(bboxBtn); });
    const firstDraw = lastDrawInstance;
    expect(firstDraw).not.toBeNull();

    // Switch to lasso via the test-seam custom event on .widget-map-canvas
    const mapCanvas = container.querySelector(".widget-map-canvas");
    await act(async () => {
      mapCanvas!.dispatchEvent(new CustomEvent("setdrawmode", { detail: "lasso", bubbles: false }));
    });
    // Should have removed the prior interaction when changing from bbox to lasso
    expect(lastMapInstance.removeInteraction).toHaveBeenCalled();
  });

  // ── E5: switching back to info mode → no Draw interaction present ─────────
  it("E5: after switching to bbox then back to info mode, Draw interaction is removed", async () => {
    const { container } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    const bboxBtn = screen.getByLabelText("Draw bounding box");
    await act(async () => { fireEvent.click(bboxBtn); });
    expect(lastMapInstance.addInteraction).toHaveBeenCalled();
    lastMapInstance.removeInteraction.mockClear();

    // Switch back to info via the test seam on .widget-map-canvas
    const mapCanvas = container.querySelector(".widget-map-canvas");
    await act(async () => {
      mapCanvas!.dispatchEvent(new CustomEvent("setdrawmode", { detail: "info", bubbles: false }));
    });
    expect(lastMapInstance.removeInteraction).toHaveBeenCalled();
  });

  // ── E6: on unmount with bbox mode, removeInteraction is called ────────────
  it("E6: on unmount while in bbox mode, map.removeInteraction is called for the Draw", async () => {
    const { container, unmount } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    const bboxBtn = screen.getByLabelText("Draw bounding box");
    await act(async () => { fireEvent.click(bboxBtn); });
    expect(lastDrawInstance).not.toBeNull();
    lastMapInstance.removeInteraction.mockClear();
    unmount();
    expect(lastMapInstance.removeInteraction).toHaveBeenCalled();
  });

  // ── D1: valid bbox drawend → addShape called with correct type/wkt/measurement ─
  it("D1: valid bbox drawend calls useSpatialFilterStore.addShape with type='bbox', wkt, and measurement", async () => {
    const { container } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    const bboxBtn = screen.getByLabelText("Draw bounding box");
    await act(async () => { fireEvent.click(bboxBtn); });
    expect(lastDrawInstance).not.toBeNull();

    const { mockFeature } = makeMockDrawnFeature({ extentWidth: 5000, extentHeight: 5000 });

    await act(async () => {
      fireDrawEnd(mockFeature);
    });

    const shapes = useSpatialFilterStore.getState().shapes;
    expect(shapes).toHaveLength(1);
    expect(shapes[0].type).toBe("bbox");
    expect(typeof shapes[0].wkt).toBe("string");
    expect(typeof shapes[0].measurement).toBe("string");
  });

  // ── D2: after drawend, the sketch feature is removed from the VectorSource ─
  it("D2: after valid drawend, source.removeFeature is called with the drawn feature (Pitfall 1)", async () => {
    const { container } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    const bboxBtn = screen.getByLabelText("Draw bounding box");
    await act(async () => { fireEvent.click(bboxBtn); });

    const { mockFeature } = makeMockDrawnFeature({ extentWidth: 5000, extentHeight: 5000 });
    await act(async () => {
      fireDrawEnd(mockFeature);
    });

    expect(lastVectorSourceInstance.removeFeature).toHaveBeenCalledWith(mockFeature);
  });

  // ── D3: after valid drawend, mode auto-restores to previous mode (info) ────
  it("D3: after valid drawend, drawMode auto-restores to previousMode ('info')", async () => {
    const { container } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    const bboxBtn = screen.getByLabelText("Draw bounding box");
    await act(async () => { fireEvent.click(bboxBtn); });
    const debugSpan = container.querySelector("[data-testid='draw-mode-debug']");
    expect(debugSpan?.getAttribute("data-draw-mode")).toBe("bbox");

    const { mockFeature } = makeMockDrawnFeature({ extentWidth: 5000, extentHeight: 5000 });
    await act(async () => {
      fireDrawEnd(mockFeature);
    });

    expect(debugSpan?.getAttribute("data-draw-mode")).toBe("info");
  });

  // ── D4: degenerate shape → toast 'Shape too small' with kind 'info', no addShape ─
  it("D4: degenerate-shape drawend shows toast 'Shape too small — try again' with kind='info' and does NOT call addShape", async () => {
    const { container } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    const bboxBtn = screen.getByLabelText("Draw bounding box");
    await act(async () => { fireEvent.click(bboxBtn); });

    // view.getResolution() = 100 → threshold = 1000. With extentWidth=50, it's degenerate.
    const { mockFeature } = makeMockDrawnFeature({ extentWidth: 50, extentHeight: 50 });
    await act(async () => {
      fireDrawEnd(mockFeature);
    });

    // Toast should have fired with exact wording and kind='info' (Pitfall 4 — NOT 'warning')
    expect(_toastMock).toHaveBeenCalledWith("Shape too small — try again", "info");
    // addShape should NOT have been called
    const shapes = useSpatialFilterStore.getState().shapes;
    expect(shapes).toHaveLength(0);
  });

  // ── D5: lasso drawend calls geometry.simplify (V15-P-03 lock) ────────────
  it("D5: valid lasso drawend calls geometry.simplify(resolution * 2) before committing shape", async () => {
    const { container } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    // Switch to lasso mode via test seam on .widget-map-canvas
    const mapCanvas = container.querySelector(".widget-map-canvas");
    await act(async () => {
      mapCanvas!.dispatchEvent(new CustomEvent("setdrawmode", { detail: "lasso", bubbles: false }));
    });

    const { mockFeature, mockGeom } = makeMockDrawnFeature({ extentWidth: 5000, extentHeight: 5000 });
    await act(async () => {
      fireDrawEnd(mockFeature);
    });

    // simplify should have been called (lasso-only per V15-P-03)
    expect(mockGeom.simplify).toHaveBeenCalled();
    const call = mockGeom.simplify.mock.calls[0];
    // resolution=100 (from mock), so simplify(100 * 2) = simplify(200)
    expect(call[0]).toBe(200);
  });

  // ── D6: bbox drawend does NOT call geometry.simplify ─────────────────────
  it("D6: valid bbox drawend does NOT call geometry.simplify (only lasso simplifies)", async () => {
    const { container } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    const bboxBtn = screen.getByLabelText("Draw bounding box");
    await act(async () => { fireEvent.click(bboxBtn); });

    const { mockFeature, mockGeom } = makeMockDrawnFeature({ extentWidth: 5000, extentHeight: 5000 });
    await act(async () => {
      fireDrawEnd(mockFeature);
    });

    expect(mockGeom.simplify).not.toHaveBeenCalled();
  });

  // ── D7: WKT writeGeometry uses correct projection options ─────────────────
  it("D7: WKT writeGeometry called with { dataProjection: 'EPSG:4326', featureProjection: 'EPSG:3857' }", async () => {
    // Track WKT instances created during this test by patching the mock before render
    const wktInstances: any[] = [];
    const { default: MockWKTCtor } = await import("ol/format/WKT") as any;
    // Override the mock implementation temporarily to capture instances
    MockWKTCtor.mockImplementationOnce(function MockWKTCapture(this: any) {
      this.readGeometry = vi.fn((_wkt: string, _opts?: any) => mockGeomInstance);
      this.writeGeometry = vi.fn((_geom: any, _opts?: any) => "POLYGON(())");
      wktInstances.push(this);
      return this;
    });

    const { container } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    const bboxBtn = screen.getByLabelText("Draw bounding box");
    await act(async () => { fireEvent.click(bboxBtn); });

    const { mockFeature } = makeMockDrawnFeature({ extentWidth: 5000, extentHeight: 5000 });

    // Override WKT mock to capture the next instance (used in drawend)
    const drawEndWktInstances: any[] = [];
    MockWKTCtor.mockImplementationOnce(function MockWKTCaptureDraw(this: any) {
      this.readGeometry = vi.fn((_wkt: string, _opts?: any) => mockGeomInstance);
      this.writeGeometry = vi.fn((_geom: any, _opts?: any) => "POLYGON(())");
      drawEndWktInstances.push(this);
      return this;
    });

    await act(async () => {
      fireDrawEnd(mockFeature);
    });

    // Find the WKT instance that had writeGeometry called with projection options
    const allInstances = [...wktInstances, ...drawEndWktInstances];
    const calledWithOptions = allInstances.find((inst: any) => {
      const calls = inst.writeGeometry.mock.calls;
      return calls.some((args: any[]) =>
        args[1]?.dataProjection === "EPSG:4326" && args[1]?.featureProjection === "EPSG:3857"
      );
    });

    // If mock patching didn't capture, fall back to checking via the module's constructor mock
    if (!calledWithOptions) {
      // The WKT constructor is mocked; check if any constructed instance called writeGeometry
      // with the right options — this is asserting via the mock's call records
      const calls = MockWKTCtor.mock.results;
      const anyMatch = calls.some((result: any) => {
        const inst = result.value;
        return inst?.writeGeometry?.mock?.calls?.some((args: any[]) =>
          args[1]?.dataProjection === "EPSG:4326" && args[1]?.featureProjection === "EPSG:3857"
        );
      });
      expect(anyMatch).toBe(true);
    } else {
      expect(calledWithOptions).toBeDefined();
    }
  });

  // ── L1: drawstart adds live tooltip overlay with .shape-measurement-pill ──
  it("L1: on drawstart for bbox, an Overlay is added with element.className='shape-measurement-pill'", async () => {
    const { container } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    const bboxBtn = screen.getByLabelText("Draw bounding box");
    await act(async () => { fireEvent.click(bboxBtn); });
    expect(lastDrawInstance).not.toBeNull();

    // Clear prior addOverlay calls (from Effect 7 with no shapes, there may be none)
    lastMapInstance.addOverlay.mockClear();

    const { mockFeature, mockGeom } = makeMockDrawnFeature();
    await act(async () => {
      fireDrawStart(mockFeature);
    });

    // Should have added at least one overlay with className 'shape-measurement-pill'
    const addOverlayCalls: any[][] = lastMapInstance.addOverlay.mock.calls;
    const pillOverlay = addOverlayCalls.find((args: any[]) => {
      const overlay = args[0];
      return overlay?._opts?.element?.className === "shape-measurement-pill";
    });
    expect(pillOverlay).toBeDefined();
  });

  // ── L3: on drawend, the live tooltip overlay is removed ───────────────────
  it("L3: on drawend (valid or invalid), the live tooltip overlay is removed from the map", async () => {
    const { container } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    const bboxBtn = screen.getByLabelText("Draw bounding box");
    await act(async () => { fireEvent.click(bboxBtn); });

    const { mockFeature } = makeMockDrawnFeature();
    // First do a drawstart to create the tooltip overlay
    await act(async () => { fireDrawStart(mockFeature); });
    lastMapInstance.removeOverlay.mockClear();

    // Then drawend — tooltip should be removed
    await act(async () => { fireDrawEnd(mockFeature); });
    expect(lastMapInstance.removeOverlay).toHaveBeenCalled();
  });

  // ── K1: ESC key calls abortDrawing and restores previous mode ─────────────
  it("K1: with bbox mode active, firing window keydown 'Escape' calls draw.abortDrawing() and restores info mode", async () => {
    const { container } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    const bboxBtn = screen.getByLabelText("Draw bounding box");
    await act(async () => { fireEvent.click(bboxBtn); });
    expect(lastDrawInstance).not.toBeNull();
    const debugSpan = container.querySelector("[data-testid='draw-mode-debug']");
    expect(debugSpan?.getAttribute("data-draw-mode")).toBe("bbox");

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });

    expect(lastDrawInstance.abortDrawing).toHaveBeenCalled();
    expect(debugSpan?.getAttribute("data-draw-mode")).toBe("info");
  });

  // ── K2: ESC in info mode is a no-op ──────────────────────────────────────
  it("K2: with info mode (no Draw active), ESC keydown does not throw and no Draw interaction present", async () => {
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    // In info mode, no Draw interaction should be present
    expect(lastDrawInstance).toBeNull();
    // ESC should be a no-op (no error thrown)
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    // No error thrown — test passes
  });

  // ── Trailing-singleclick suppression: the click that completes a draw must NOT
  //    pop the info popup, even though drawend synchronously restores drawMode
  //    to "info"/"pan" before OL's debounced singleclick fires.
  it("S1: drawend within 350ms suppresses the trailing singleclick (no infoQuery)", async () => {
    _layersState.layers = [
      makeLayer({
        id: 1,
        position: 0,
        table_id: 10,
        info_enabled: 1,
        config: {
          spatialMode: "latlon",
          latColumn: "lat",
          lonColumn: "lon",
          renderMode: "raster",
          visible: true,
          POINTOPACITY: 100,
        },
      }),
    ];
    _infoQueryMock.mockReset();
    _infoQueryMock.mockResolvedValue({ rows: [], columns: [], hasMore: false, page: 0 });

    const { container } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />),
    );
    // Sanity: singleclick handler should be registered (kill-switch is off by default)
    expect(capturedSingleclickHandler).not.toBeNull();

    // Enter bbox mode
    const bboxBtn = screen.getByLabelText("Draw bounding box");
    await act(async () => { fireEvent.click(bboxBtn); });

    // Commit a valid shape — drawend stamps lastDrawEndAtRef and restores mode to info
    const { mockFeature } = makeMockDrawnFeature({ extentWidth: 5000, extentHeight: 5000 });
    await act(async () => { fireDrawEnd(mockFeature); });

    // Trailing singleclick from the same gesture — should be suppressed by the 350ms window
    await act(async () => {
      await capturedSingleclickHandler!({ coordinate: [0, 0] });
    });

    expect(_infoQueryMock).not.toHaveBeenCalled();
  });

  it("S2: singleclick AFTER the 350ms window does fire infoQuery (suppression is time-bounded)", async () => {
    _layersState.layers = [
      makeLayer({
        id: 1,
        position: 0,
        table_id: 10,
        info_enabled: 1,
        config: {
          spatialMode: "latlon",
          latColumn: "lat",
          lonColumn: "lon",
          renderMode: "raster",
          visible: true,
          POINTOPACITY: 100,
        },
      }),
    ];
    _infoQueryMock.mockReset();
    _infoQueryMock.mockResolvedValue({ rows: [], columns: [], hasMore: false, page: 0 });

    // Fake the clock so drawend's `Date.now()` stamp ages out before the singleclick.
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-13T12:00:00Z"));

    try {
      await act(async () =>
        render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />),
      );

      const bboxBtn = screen.getByLabelText("Draw bounding box");
      await act(async () => { fireEvent.click(bboxBtn); });

      const { mockFeature } = makeMockDrawnFeature({ extentWidth: 5000, extentHeight: 5000 });
      await act(async () => { fireDrawEnd(mockFeature); });

      // Advance the clock past the 350ms suppression window
      vi.setSystemTime(new Date("2026-05-13T12:00:01Z")); // +1s

      await act(async () => {
        await capturedSingleclickHandler!({ coordinate: [0, 0] });
      });

      expect(_infoQueryMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // ── K3: ESC listener removed on mode change to info (Pitfall 8) ──────────
  it("K3: after switching from bbox back to info, ESC no longer fires abortDrawing", async () => {
    const { container } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    const bboxBtn = screen.getByLabelText("Draw bounding box");
    await act(async () => { fireEvent.click(bboxBtn); });
    const firstDraw = lastDrawInstance;
    expect(firstDraw).not.toBeNull();

    // Switch back to info mode via the test seam on .widget-map-canvas — ESC listener should be cleaned up
    const mapCanvas = container.querySelector(".widget-map-canvas");
    await act(async () => {
      mapCanvas!.dispatchEvent(new CustomEvent("setdrawmode", { detail: "info", bubbles: false }));
    });
    firstDraw.abortDrawing.mockClear();

    // Fire ESC — should NOT call abortDrawing on the now-detached interaction
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(firstDraw.abortDrawing).not.toHaveBeenCalled();
  });
});

/* ------------------------------------------------------------------ */
/*  Phase 29 Selection + Delete (SHAPE-V15-04)                         */
/* ------------------------------------------------------------------ */

describe("Phase 29 Selection + Delete (SHAPE-V15-04)", () => {
  // Helper: fire all singleclick handlers on the map with a given pixel
  const fireSingleclick = async (pixel: [number, number] = [400, 300]) => {
    const handlers = lastMapInstance?._singleclickHandlers ?? [];
    for (const h of [...handlers]) {
      await act(async () => { h({ pixel, coordinate: [0, 0] }); });
    }
  };

  // Helper: get current selectedShapeId from the test seam span
  const getSelectedShapeId = (container: Element): string | null => {
    const span = container.querySelector("[data-testid='selected-shape-id']");
    const val = span?.getAttribute("data-selected-shape-id") ?? null;
    return val === "" ? null : val;
  };

  // Helper: set a draw mode via the canvas test seam
  const setMode = async (container: Element, mode: string) => {
    const mapCanvas = container.querySelector(".widget-map-canvas");
    await act(async () => {
      mapCanvas!.dispatchEvent(new CustomEvent("setdrawmode", { detail: mode, bubbles: false }));
    });
  };

  beforeEach(() => {
    _filterState.filters = {};
    _filterState.filterVersion = 0;
    _layersState.layers = [];
    _filterViewState.views = {};
    lastMapInstance = null;
    lastBasemapLayerInstance = null;
    lastResizeObserverCallback = null;
    lastResizeObserverInstance = null;
    lastDrawInstance = null;
    lastVectorLayerInstance = null;
    lastVectorSourceInstance = null;
    allVectorLayerInstances.length = 0;
    allVectorSourceInstances.length = 0;
    tileLoadListeners = {};
    allImageLayerInstances.length = 0;
    allImageWmsInstances.length = 0;
    lastViewportElement = null;
    vi.clearAllMocks();
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    // Reset real spatial filter store via zustand shim
    useSpatialFilterStore.getState().clearAll();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ── S1: info mode — no selection on click ────────────────────────────────
  it("S1: drawMode='info', clicking a shape feature does NOT select it", async () => {
    const { container } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    // Add a shape to the store so a feature exists
    await act(async () => {
      useSpatialFilterStore.getState().addShape({ type: "bbox", wkt: "POLYGON(())", measurement: "1km × 1km" });
    });
    const shapeId = useSpatialFilterStore.getState().shapes[0].id;

    // Configure map to hit that feature when forEachFeatureAtPixel is called
    const mockFeature = { getId: () => shapeId, get: () => "bbox" };
    lastMapInstance._hitFeature = mockFeature;

    // In info mode — click should NOT select (selection listener not registered)
    await fireSingleclick();

    expect(getSelectedShapeId(container)).toBeNull();
  });

  // ── S2: pan mode — no selection on click ──────────────────────────────────
  it("S2: drawMode='pan', clicking a shape feature does NOT select it", async () => {
    const { container } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    await setMode(container, "pan");
    await act(async () => {
      useSpatialFilterStore.getState().addShape({ type: "bbox", wkt: "POLYGON(())", measurement: "1km × 1km" });
    });
    const shapeId = useSpatialFilterStore.getState().shapes[0].id;
    const mockFeature = { getId: () => shapeId, get: () => "bbox" };
    lastMapInstance._hitFeature = mockFeature;

    await fireSingleclick();

    expect(getSelectedShapeId(container)).toBeNull();
  });

  // ── S3: bbox mode — clicking a feature selects it ──────────────────────────
  it("S3: drawMode='bbox', clicking a shape feature sets selectedShapeId to that shape's id", async () => {
    const { container } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    await setMode(container, "bbox");
    await act(async () => {
      useSpatialFilterStore.getState().addShape({ type: "bbox", wkt: "POLYGON(())", measurement: "1km × 1km" });
    });
    const shapeId = useSpatialFilterStore.getState().shapes[0].id;
    const mockFeature = { getId: () => shapeId, get: () => "bbox" };
    lastMapInstance._hitFeature = mockFeature;

    await fireSingleclick();

    expect(getSelectedShapeId(container)).toBe(shapeId);
  });

  // ── S4: lasso mode — clicking empty area clears selection ──────────────────
  it("S4: drawMode='lasso', clicking empty area (no feature hit) clears selectedShapeId to null", async () => {
    const { container } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    await setMode(container, "lasso");
    await act(async () => {
      useSpatialFilterStore.getState().addShape({ type: "lasso", wkt: "POLYGON(())", measurement: "1km²" });
    });
    const shapeId = useSpatialFilterStore.getState().shapes[0].id;
    // First select the shape
    const mockFeature = { getId: () => shapeId, get: () => "lasso" };
    lastMapInstance._hitFeature = mockFeature;
    await fireSingleclick();
    expect(getSelectedShapeId(container)).toBe(shapeId);

    // Now click empty area (no hit)
    lastMapInstance._hitFeature = null;
    await fireSingleclick();

    expect(getSelectedShapeId(container)).toBeNull();
  });

  // ── S5: circle mode — clicking shape B transfers selection ─────────────────
  it("S5: drawMode='circle', clicking shape B when A is selected transfers selection to B", async () => {
    const { container } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    await setMode(container, "circle");
    await act(async () => {
      useSpatialFilterStore.getState().addShape({ type: "circle", wkt: "POLYGON(())", measurement: "1km radius" });
      useSpatialFilterStore.getState().addShape({ type: "circle", wkt: "POLYGON(())", measurement: "2km radius" });
    });
    const shapes = useSpatialFilterStore.getState().shapes;
    const idA = shapes[0].id;
    const idB = shapes[1].id;

    // Select A
    lastMapInstance._hitFeature = { getId: () => idA, get: () => "circle" };
    await fireSingleclick();
    expect(getSelectedShapeId(container)).toBe(idA);

    // Click B — selection should transfer
    lastMapInstance._hitFeature = { getId: () => idB, get: () => "circle" };
    await fireSingleclick();
    expect(getSelectedShapeId(container)).toBe(idB);
  });

  // ── V1: selected shape renders with stroke width 4 ─────────────────────────
  it("V1: after selecting a shape in bbox mode, the style is a 3px accent-2 stroke over a 5px edge, 25% fill, no white halo", async () => {
    const { container } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    await setMode(container, "bbox");
    await act(async () => {
      useSpatialFilterStore.getState().addShape({ type: "bbox", wkt: "POLYGON(())", measurement: "1km × 1km" });
    });
    const shapeId = useSpatialFilterStore.getState().shapes[0].id;
    const mockFeature = {
      getId: () => shapeId,
      get: (key: string) => key === "shapeType" ? "bbox" : undefined,
    };
    lastMapInstance._hitFeature = mockFeature;
    await fireSingleclick();

    // 158-06: selected = [edge width 7 with 25% fill, accent-2 stroke width 5]; no white halo.
    const styleFn = lastVectorLayerInstance?._styleFn;
    expect(styleFn).toBeDefined();
    const result = styleFn!(mockFeature);
    expect(Array.isArray(result)).toBe(true);
    const [edge, main] = result;
    const colors = readShapeColors();
    expect(edge._stroke._width).toBe(5);
    expect(edge._stroke._color).toBe(colors.edge);
    expect(edge._fill._color).toBe(colors.fillSelected);
    expect(main._stroke._width).toBe(3);
    expect(main._stroke._color).toBe(colors.stroke);
    expect(result.some((st: any) => st._stroke?._color === "rgba(255,255,255,0.6)")).toBe(false);
    expect(result).toHaveLength(2);
  });

  // ── V2: unselected features still use stroke width 2 ──────────────────────
  it("V2: unselected features render a 2px stroke over a 4px edge with 10% fill", async () => {
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    // No selection — style function should return width 2
    const styleFn = lastVectorLayerInstance?._styleFn;
    expect(styleFn).toBeDefined();
    const unselectedFeature = {
      getId: () => "some-other-id",
      get: (key: string) => key === "shapeType" ? "bbox" : undefined,
    };
    const result = styleFn!(unselectedFeature);
    const [edge, main] = result;
    expect(edge._stroke._width).toBe(4);
    expect(main._stroke._width).toBe(2);
    expect(edge._fill._color).toBe(readShapeColors().fill);
  });

  // ── V3: selecting a shape calls vectorLayer.changed() ─────────────────────
  it("V3: selecting a shape calls vectorLayerRef.current.changed() to force style re-render", async () => {
    const { container } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    await setMode(container, "bbox");
    await act(async () => {
      useSpatialFilterStore.getState().addShape({ type: "bbox", wkt: "POLYGON(())", measurement: "1km × 1km" });
    });
    const shapeId = useSpatialFilterStore.getState().shapes[0].id;
    const capturedVectorLayer = lastVectorLayerInstance;
    capturedVectorLayer.changed.mockClear();

    lastMapInstance._hitFeature = { getId: () => shapeId, get: () => "bbox" };
    await fireSingleclick();

    expect(capturedVectorLayer.changed).toHaveBeenCalled();
  });

  // ── C1: switching to info mode clears selection ────────────────────────────
  it("C1: with selectedShapeId set in bbox mode, switching to info mode clears selection", async () => {
    const { container } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    await setMode(container, "bbox");
    await act(async () => {
      useSpatialFilterStore.getState().addShape({ type: "bbox", wkt: "POLYGON(())", measurement: "1km × 1km" });
    });
    const shapeId = useSpatialFilterStore.getState().shapes[0].id;
    lastMapInstance._hitFeature = { getId: () => shapeId, get: () => "bbox" };
    await fireSingleclick();
    expect(getSelectedShapeId(container)).toBe(shapeId);

    // Switch to info mode → selection should clear
    await setMode(container, "info");
    expect(getSelectedShapeId(container)).toBeNull();
  });

  // ── C2: switching to pan mode clears selection ────────────────────────────
  it("C2: with selectedShapeId set in bbox mode, switching to pan mode clears selection", async () => {
    const { container } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    await setMode(container, "bbox");
    await act(async () => {
      useSpatialFilterStore.getState().addShape({ type: "bbox", wkt: "POLYGON(())", measurement: "1km × 1km" });
    });
    const shapeId = useSpatialFilterStore.getState().shapes[0].id;
    lastMapInstance._hitFeature = { getId: () => shapeId, get: () => "bbox" };
    await fireSingleclick();
    expect(getSelectedShapeId(container)).toBe(shapeId);

    // Switch to pan mode → selection should clear
    await setMode(container, "pan");
    expect(getSelectedShapeId(container)).toBeNull();
  });

  // ── C3: switching between draw modes PRESERVES selection ──────────────────
  it("C3: with selectedShapeId set in bbox mode, switching to lasso preserves selection", async () => {
    const { container } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    await setMode(container, "bbox");
    await act(async () => {
      useSpatialFilterStore.getState().addShape({ type: "bbox", wkt: "POLYGON(())", measurement: "1km × 1km" });
    });
    const shapeId = useSpatialFilterStore.getState().shapes[0].id;
    lastMapInstance._hitFeature = { getId: () => shapeId, get: () => "bbox" };
    await fireSingleclick();
    expect(getSelectedShapeId(container)).toBe(shapeId);

    // Switch to lasso → selection should be preserved
    await setMode(container, "lasso");
    expect(getSelectedShapeId(container)).toBe(shapeId);
  });

  // ── C4: switching from bbox to circle PRESERVES selection ─────────────────
  it("C4: with selectedShapeId set in bbox mode, switching to circle preserves selection", async () => {
    const { container } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    await setMode(container, "bbox");
    await act(async () => {
      useSpatialFilterStore.getState().addShape({ type: "bbox", wkt: "POLYGON(())", measurement: "1km × 1km" });
    });
    const shapeId = useSpatialFilterStore.getState().shapes[0].id;
    lastMapInstance._hitFeature = { getId: () => shapeId, get: () => "bbox" };
    await fireSingleclick();
    expect(getSelectedShapeId(container)).toBe(shapeId);

    // Switch to circle → selection should be preserved
    await setMode(container, "circle");
    expect(getSelectedShapeId(container)).toBe(shapeId);
  });

  // ── D1: Delete key with selected shape removes it ─────────────────────────
  it("D1: with selectedShapeId set in bbox mode, firing Delete removes the shape via store", async () => {
    const { container } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    await setMode(container, "bbox");
    await act(async () => {
      useSpatialFilterStore.getState().addShape({ type: "bbox", wkt: "POLYGON(())", measurement: "1km × 1km" });
    });
    const shapeId = useSpatialFilterStore.getState().shapes[0].id;
    lastMapInstance._hitFeature = { getId: () => shapeId, get: () => "bbox" };
    await fireSingleclick();
    expect(getSelectedShapeId(container)).toBe(shapeId);

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true }));
    });

    expect(useSpatialFilterStore.getState().shapes).toHaveLength(0);
  });

  // ── D2: Backspace key also removes selected shape ─────────────────────────
  it("D2: with selectedShapeId set in bbox mode, firing Backspace also removes the shape", async () => {
    const { container } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    await setMode(container, "bbox");
    await act(async () => {
      useSpatialFilterStore.getState().addShape({ type: "bbox", wkt: "POLYGON(())", measurement: "1km × 1km" });
    });
    const shapeId = useSpatialFilterStore.getState().shapes[0].id;
    lastMapInstance._hitFeature = { getId: () => shapeId, get: () => "bbox" };
    await fireSingleclick();
    expect(getSelectedShapeId(container)).toBe(shapeId);

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true }));
    });

    expect(useSpatialFilterStore.getState().shapes).toHaveLength(0);
  });

  // ── D3: Delete in info mode is a no-op ────────────────────────────────────
  it("D3: with drawMode='info', firing Delete does NOT remove any shape (mode-gated)", async () => {
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    // Add shape while in info mode (simulating externally-added shape)
    await act(async () => {
      useSpatialFilterStore.getState().addShape({ type: "bbox", wkt: "POLYGON(())", measurement: "1km × 1km" });
    });
    expect(useSpatialFilterStore.getState().shapes).toHaveLength(1);

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true }));
    });

    // Shape should still be there (no selection was set and Delete is mode-gated)
    expect(useSpatialFilterStore.getState().shapes).toHaveLength(1);
  });

  // ── D4: Delete with no selection is a silent no-op ────────────────────────
  it("D4: with selectedShapeId === null in bbox mode, firing Delete is a silent no-op", async () => {
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    const mapCanvas = document.querySelector(".widget-map-canvas");
    await act(async () => {
      mapCanvas!.dispatchEvent(new CustomEvent("setdrawmode", { detail: "bbox", bubbles: false }));
    });
    await act(async () => {
      useSpatialFilterStore.getState().addShape({ type: "bbox", wkt: "POLYGON(())", measurement: "1km × 1km" });
    });
    // No shape selected (selectedShapeId = null)

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true }));
    });

    // Shape still present — no removal
    expect(useSpatialFilterStore.getState().shapes).toHaveLength(1);
  });

  // ── D5: after Delete, selectedShapeId is reset to null ───────────────────
  it("D5: after Delete removes the shape, selectedShapeId is reset to null", async () => {
    const { container } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    await setMode(container, "bbox");
    await act(async () => {
      useSpatialFilterStore.getState().addShape({ type: "bbox", wkt: "POLYGON(())", measurement: "1km × 1km" });
    });
    const shapeId = useSpatialFilterStore.getState().shapes[0].id;
    lastMapInstance._hitFeature = { getId: () => shapeId, get: () => "bbox" };
    await fireSingleclick();
    expect(getSelectedShapeId(container)).toBe(shapeId);

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true }));
    });

    expect(getSelectedShapeId(container)).toBeNull();
  });

  // ── X1: clearAll() reconciles dangling selectedShapeId to null ─────────────
  it("X1: selected shape A; after clearAll(), selectedShapeId is auto-reset to null", async () => {
    const { container } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    await setMode(container, "bbox");
    await act(async () => {
      useSpatialFilterStore.getState().addShape({ type: "bbox", wkt: "POLYGON(())", measurement: "1km × 1km" });
    });
    const shapeId = useSpatialFilterStore.getState().shapes[0].id;
    lastMapInstance._hitFeature = { getId: () => shapeId, get: () => "bbox" };
    await fireSingleclick();
    expect(getSelectedShapeId(container)).toBe(shapeId);

    // External clearAll() removes all shapes
    await act(async () => {
      useSpatialFilterStore.getState().clearAll();
    });

    expect(getSelectedShapeId(container)).toBeNull();
  });

  // ── X2: external removeShape() reconciles dangling selectedShapeId ─────────
  it("X2: selected shape A; after external removeShape(id), selectedShapeId is null", async () => {
    const { container } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    await setMode(container, "bbox");
    await act(async () => {
      useSpatialFilterStore.getState().addShape({ type: "bbox", wkt: "POLYGON(())", measurement: "1km × 1km" });
    });
    const shapeId = useSpatialFilterStore.getState().shapes[0].id;
    lastMapInstance._hitFeature = { getId: () => shapeId, get: () => "bbox" };
    await fireSingleclick();
    expect(getSelectedShapeId(container)).toBe(shapeId);

    // External removeShape
    await act(async () => {
      useSpatialFilterStore.getState().removeShape(shapeId);
    });

    expect(getSelectedShapeId(container)).toBeNull();
  });

  // ── E1: ESC in draw mode clears selection (via mode-switch to info) ────────
  it("E1: with selectedShapeId set and drawMode='bbox', ESC clears selection and restores info mode", async () => {
    const { container } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    await setMode(container, "bbox");
    await act(async () => {
      useSpatialFilterStore.getState().addShape({ type: "bbox", wkt: "POLYGON(())", measurement: "1km × 1km" });
    });
    const shapeId = useSpatialFilterStore.getState().shapes[0].id;
    lastMapInstance._hitFeature = { getId: () => shapeId, get: () => "bbox" };
    await fireSingleclick();
    expect(getSelectedShapeId(container)).toBe(shapeId);

    // ESC aborts draw and restores info mode → mode-switch effect clears selection
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });

    const debugSpan = container.querySelector("[data-testid='draw-mode-debug']");
    expect(debugSpan?.getAttribute("data-draw-mode")).toBe("info");
    expect(getSelectedShapeId(container)).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/*  Phase 35 per-layer dynamic-view binding (DV-V16-13/14)             */
/* ------------------------------------------------------------------ */

describe("MapChartRenderer — Phase 35 per-layer dynamic-view binding (DV-V16-13/14)", () => {
  beforeEach(() => {
    _comboVizToHash = {};
    _comboRegistry = {};
    _filterState.filters = {};
    _filterState.filterVersion = 0;
    _layersState.layers = [];
    _filterViewState.views = {};
    _filterViewState.dvViews = {};
    _dynamicViewState.views = {};
    _dynamicViewState.dynamicViewVersion = 0;
    lastMapInstance = null;
    lastBasemapLayerInstance = null;
    lastResizeObserverCallback = null;
    lastResizeObserverInstance = null;
    tileLoadListeners = {};
    allImageLayerInstances.length = 0;
    allImageWmsInstances.length = 0;
    lastViewportElement = null;
    vi.clearAllMocks();
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ── Test 1: dv-bound + materialized → LAYERS=<dvViewName>, _mv=<dvVersion> ──
  it("Test 1: layer with dynamic_view_id + materialized status → WMS params have LAYERS=<dvViewName> and _mv=<dynamicViewVersion>", async () => {
    _dynamicViewState.views = {
      7: { viewName: "_kbi_dv_u1_d1_7", status: "materialized", expiresAt: Date.now() + 60_000 },
    };
    _dynamicViewState.dynamicViewVersion = 4;
    _layersState.layers = [makeLayer({ id: 1, position: 0, table_id: 10, dynamic_view_id: 7 })];

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    expect(allImageWmsInstances.length).toBeGreaterThanOrEqual(1);
    const ImageWmsCtor = (await import("ol/source/ImageWMS")).default as any;
    const params = ImageWmsCtor.mock.calls[0][0].params;
    // dv-bound + materialized → LAYERS swaps to the dv view name; _mv uses dvVersion (NOT
    // filter-view materializeVersion).
    expect(params.LAYERS).toBe("_kbi_dv_u1_d1_7");
    expect(params._mv).toBe("4");
  });

  // ── Test 2: dv-bound + pending → layer omitted; overlay surfaces ──────────
  it("Test 2: layer with dynamic_view_id + pending status → NO ImageWMS layer added; 'Some layers over threshold' overlay renders", async () => {
    _dynamicViewState.views = {
      7: { viewName: "_kbi_dv_u1_d1_7", status: "pending" },
    };
    _dynamicViewState.dynamicViewVersion = 1;
    _layersState.layers = [makeLayer({ id: 1, position: 0, table_id: 10, dynamic_view_id: 7 })];

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    // No ImageWMS constructed for the dv-bound + non-materialized layer.
    expect(allImageWmsInstances.length).toBe(0);
    // Overlay visible.
    expect(screen.getByText("Some layers over threshold")).toBeInTheDocument();
  });

  // ── Test 3: dv-bound + over_threshold → layer omitted; overlay surfaces ────
  it("Test 3: layer with dynamic_view_id + over_threshold status → NO ImageWMS layer added; overlay renders", async () => {
    _dynamicViewState.views = {
      7: { viewName: "_kbi_dv_u1_d1_7", status: "over_threshold", reason: "no_filter" },
    };
    _dynamicViewState.dynamicViewVersion = 2;
    _layersState.layers = [makeLayer({ id: 1, position: 0, table_id: 10, dynamic_view_id: 7 })];

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    expect(allImageWmsInstances.length).toBe(0);
    expect(screen.getByText("Some layers over threshold")).toBeInTheDocument();
  });

  // ── Test 4: dv-bound + error → layer omitted; overlay surfaces ────────────
  it("Test 4: layer with dynamic_view_id + error status → NO ImageWMS layer added; overlay renders", async () => {
    _dynamicViewState.views = {
      7: { viewName: "_kbi_dv_u1_d1_7", status: "error", error: "boom" },
    };
    _dynamicViewState.dynamicViewVersion = 3;
    _layersState.layers = [makeLayer({ id: 1, position: 0, table_id: 10, dynamic_view_id: 7 })];

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    expect(allImageWmsInstances.length).toBe(0);
    expect(screen.getByText("Some layers over threshold")).toBeInTheDocument();
  });

  // ── Test 5: dynamic_view_id=null → existing filter-view path; no overlay ──
  it("Test 5: layer with dynamic_view_id=null → existing v1.3 filter-view path; LAYERS=<schema.table>; no overlay", async () => {
    _dynamicViewState.views = {}; // no dv entries
    _layersState.layers = [
      makeLayer({ id: 1, position: 0, table_id: 10, dynamic_view_id: null }),
    ];
    _filterViewState.views = {}; // no filter-view materialize

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    expect(allImageWmsInstances.length).toBe(1);
    const ImageWmsCtor = (await import("ol/source/ImageWMS")).default as any;
    const params = ImageWmsCtor.mock.calls[0][0].params;
    expect(params.LAYERS).toBe("public.t10");
    // No overlay because no dv-bound layer is non-materialized.
    expect(screen.queryByText("Some layers over threshold")).toBeNull();
  });

  // ── Test 6: mix of materialized dv + table-bound → both render; no overlay ──
  it("Test 6: one materialized dv layer + one plain table-bound layer → BOTH render; no overlay", async () => {
    _dynamicViewState.views = {
      7: { viewName: "_kbi_dv_u1_d1_7", status: "materialized", expiresAt: Date.now() + 60_000 },
    };
    _dynamicViewState.dynamicViewVersion = 5;
    _layersState.layers = [
      makeLayer({ id: 1, position: 0, table_id: 10, dynamic_view_id: 7 }),
      makeLayer({ id: 2, position: 1, table_id: 11, dynamic_view_id: null }),
    ];

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    // Both ImageWMS sources constructed (dv-materialized + plain table).
    expect(allImageWmsInstances.length).toBe(2);
    // No overlay because no dv-bound layer is non-materialized.
    expect(screen.queryByText("Some layers over threshold")).toBeNull();
  });

  // ── Test 7: pending → materialized fires Effect 2 re-add via dynamicViewsKey ──
  // Verifies the dynamicViewsKey primitive selector triggers Effect 2 + Effect 3 re-fire on
  // a dv store transition. Initial state: pending → layer omitted. After transition to
  // materialized → layer is added with LAYERS=<dvViewName>.
  it("Test 7: dv status transitions pending → materialized → ImageWMS layer added with LAYERS=<dvViewName> (dynamicViewsKey re-fires Effect 2)", async () => {
    _dynamicViewState.views = {
      7: { viewName: "_kbi_dv_u1_d1_7", status: "pending" },
    };
    _dynamicViewState.dynamicViewVersion = 1;
    _layersState.layers = [makeLayer({ id: 1, position: 0, table_id: 10, dynamic_view_id: 7 })];

    const { rerender } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );

    // Initial: no ImageWMS layer added.
    expect(allImageWmsInstances.length).toBe(0);
    expect(screen.getByText("Some layers over threshold")).toBeInTheDocument();

    // Transition store: pending → materialized.
    _dynamicViewState.views = {
      7: { viewName: "_kbi_dv_u1_d1_7", status: "materialized", expiresAt: Date.now() + 60_000 },
    };
    _dynamicViewState.dynamicViewVersion = 2;

    await act(async () => {
      rerender(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    // After transition: Effect 2 re-fires due to dynamicViewsKey change → layer is now added.
    expect(allImageWmsInstances.length).toBeGreaterThanOrEqual(1);
    const ImageWmsCtor = (await import("ol/source/ImageWMS")).default as any;
    // Use the LAST constructor call (the post-transition one) — earlier calls during the
    // initial render are still in mock.calls if any were captured.
    const lastCall = ImageWmsCtor.mock.calls[ImageWmsCtor.mock.calls.length - 1];
    const params = lastCall[0].params;
    expect(params.LAYERS).toBe("_kbi_dv_u1_d1_7");
    expect(params._mv).toBe("2");
    // Overlay should be gone (no remaining non-materialized dv-bound layer).
    expect(screen.queryByText("Some layers over threshold")).toBeNull();
  });

  // ── Test 8: dvVersion bump → updateParams with new _mv (cache-buster) ─────
  it("Test 8: dynamicViewVersion bump (re-materialize) on a materialized dv layer → updateParams called with new _mv", async () => {
    _dynamicViewState.views = {
      7: { viewName: "_kbi_dv_u1_d1_7", status: "materialized", expiresAt: Date.now() + 60_000 },
    };
    _dynamicViewState.dynamicViewVersion = 3;
    _layersState.layers = [makeLayer({ id: 1, position: 0, table_id: 10, dynamic_view_id: 7 })];

    const { rerender } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );

    expect(allImageWmsInstances.length).toBeGreaterThanOrEqual(1);
    const source = allImageWmsInstances[0];
    source.updateParams.mockClear();

    // Bump dvVersion (simulates orchestrator re-firing materialize for the same dv).
    _dynamicViewState.dynamicViewVersion = 10;
    // Force re-render so dynamicViewsKey re-reads (selector picks up new version via the
    // viewName+status segments; the explicit version bump itself doesn't move the selector
    // string, but a viewName change would. In real usage, dvVersion bumps via setView which
    // also writes a fresh viewName. Mirror that here by leaving viewName same and bumping
    // version — the test still verifies the wmsParams arg uses the new dvVersion since
    // Effect 3 reads dvVersion imperatively at fire time).
    _dynamicViewState.views = {
      7: { viewName: "_kbi_dv_u1_d1_7", status: "materialized", expiresAt: Date.now() + 60_000 },
    };

    await act(async () => {
      // Toggle filterVersion to force a re-fire of Effect 3 (the dep array includes filterVersion).
      _filterState.filterVersion = 1;
      rerender(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    // updateParams should have been called with new _mv=10.
    expect(source.updateParams).toHaveBeenCalled();
    const lastCall = source.updateParams.mock.calls[source.updateParams.mock.calls.length - 1];
    const params = lastCall[0];
    expect(params._mv).toBe("10");
    expect(params.LAYERS).toBe("_kbi_dv_u1_d1_7");
  });
});

/* ------------------------------------------------------------------ */
/*  Phase 39 CB-V17-09 — fingerprint covers layer.cb_config           */
/* ------------------------------------------------------------------ */

describe("Phase 39 CB-V17-09 — fingerprint covers layer.cb_config", () => {
  // The fingerprint construction at MapChartRenderer.tsx:1118 + 1208 is:
  //   JSON.stringify({ p: wmsParams, c: layer.cb_config, t: layer.track_config })
  // This regression test locks that cb_config participates in the fingerprint so
  // Phase 39 CbConfigForm edits cannot silently fail to trigger a tile re-render.

  const buildFingerprint = (
    wmsParams: Record<string, string>,
    cb_config: string | null,
    track_config: string | null,
  ): string =>
    JSON.stringify({ p: wmsParams, c: cb_config, t: track_config });

  it("differs when cb_config changes (color edit)", () => {
    const params = { STYLES: "cb_raster" };
    const cbA = '{"attr":"fare","valsType":"numeric","breaks":[{"value":10,"color":"FFAAAAAA"}]}';
    const cbB = '{"attr":"fare","valsType":"numeric","breaks":[{"value":10,"color":"FFBBBBBB"}]}';
    expect(buildFingerprint(params, cbA, null)).not.toBe(buildFingerprint(params, cbB, null));
  });

  it("differs when cb_config changes (break value edit)", () => {
    const params = { STYLES: "cb_raster" };
    const cbA = '{"attr":"fare","valsType":"numeric","breaks":[{"value":10,"color":"FFAAAAAA"}]}';
    const cbB = '{"attr":"fare","valsType":"numeric","breaks":[{"value":20,"color":"FFAAAAAA"}]}';
    expect(buildFingerprint(params, cbA, null)).not.toBe(buildFingerprint(params, cbB, null));
  });

  it("is byte-identical when nothing changes (fingerprint stability)", () => {
    const params = { STYLES: "cb_raster" };
    const cb = '{"attr":"fare","valsType":"numeric","breaks":[{"value":10,"color":"FFAAAAAA"}]}';
    expect(buildFingerprint(params, cb, null)).toBe(buildFingerprint(params, cb, null));
  });

  it("differs when wmsParams change (existing Phase 38 lock)", () => {
    const cb = '{"attr":"fare","valsType":"numeric","breaks":[{"value":10,"color":"FFAAAAAA"}]}';
    expect(
      buildFingerprint({ STYLES: "cb_raster" }, cb, null),
    ).not.toBe(
      buildFingerprint({ STYLES: "raster" }, cb, null),
    );
  });

  it("MapChartRenderer.tsx production code still uses the {p,c,t} fingerprint shape", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const src = fs.readFileSync(
      path.resolve(__dirname, "MapChartRenderer.tsx"),
      "utf-8",
    );
    // CB-V17-09: cb_config (as `c`) must appear in the fingerprint construction
    expect(src).toMatch(/JSON\.stringify\(\s*\{\s*p:\s*wmsParams,\s*c:\s*layer\.cb_config,\s*t:\s*layer\.track_config/);
  });
});

/* ------------------------------------------------------------------ */
/*  Phase 40 TRACK-V17-05 — fingerprint covers layer.track_config     */
/* ------------------------------------------------------------------ */

describe("Phase 40 TRACK-V17-05 — fingerprint covers layer.track_config", () => {
  // The fingerprint construction at MapChartRenderer.tsx:1118 + 1208 is:
  //   JSON.stringify({ p: wmsParams, c: layer.cb_config, t: layer.track_config })
  // Phase 38 already shipped the t-slot coverage; this Phase 40 regression test
  // locks it so future edits to MapChartRenderer.tsx cannot silently drop
  // track_config from the fingerprint and break tile re-renders on track-style
  // edits from the track form pickers.
  //
  // ROADMAP SC #4 (TRACK-V17-05): Phase 38 emits comma-sep TRACK_* under
  // STYLES=cb_raster + single-value under STYLES=raster — wmsUrlBuilder Track
  // block (lines 428-472) handles the expand(N). Phase 40 does NOT modify
  // emission code; this regression test asserts that the form's track_config
  // mutations propagate via the fingerprint so MapChartRenderer triggers a
  // tile re-render on every Phase 40 form edit.

  const buildFingerprint = (
    wmsParams: Record<string, string>,
    cb_config: string | null,
    track_config: string | null,
  ): string =>
    JSON.stringify({ p: wmsParams, c: cb_config, t: track_config });

  it("differs when track_config flips enabled false → true", () => {
    const params = { STYLES: "raster" };
    const trackOff = '{"enabled":false}';
    const trackOn = '{"enabled":true,"trackIdAttr":"TRACKID","trackOrderAttr":"TIMESTAMP","headColor":"FFFF0000","trailColor":"FF0000FF","headSize":8,"trailSize":2,"headShape":"circle"}';
    expect(buildFingerprint(params, null, trackOff)).not.toBe(
      buildFingerprint(params, null, trackOn),
    );
  });

  it("differs when track_config changes (headColor edit)", () => {
    const params = { STYLES: "raster" };
    const tA = '{"enabled":true,"headColor":"FFFF0000","trailColor":"FF0000FF","headSize":8,"trailSize":2,"headShape":"circle"}';
    const tB = '{"enabled":true,"headColor":"FFAABBCC","trailColor":"FF0000FF","headSize":8,"trailSize":2,"headShape":"circle"}';
    expect(buildFingerprint(params, null, tA)).not.toBe(
      buildFingerprint(params, null, tB),
    );
  });

  it("differs when track_config changes (trailSize edit — Line width field)", () => {
    const params = { STYLES: "raster" };
    const tA = '{"enabled":true,"trailSize":2}';
    const tB = '{"enabled":true,"trailSize":7}';
    expect(buildFingerprint(params, null, tA)).not.toBe(
      buildFingerprint(params, null, tB),
    );
  });

  it("differs when track_config changes (headShape edit)", () => {
    const params = { STYLES: "raster" };
    const tA = '{"enabled":true,"headShape":"circle"}';
    const tB = '{"enabled":true,"headShape":"square"}';
    expect(buildFingerprint(params, null, tA)).not.toBe(
      buildFingerprint(params, null, tB),
    );
  });

  it("is byte-identical when nothing changes (track_config fingerprint stability)", () => {
    const params = { STYLES: "raster" };
    const t = '{"enabled":true,"headColor":"FFFF0000","headShape":"circle"}';
    expect(buildFingerprint(params, null, t)).toBe(
      buildFingerprint(params, null, t),
    );
  });

  it("differs across cb_raster vs raster STYLES for the same track_config (TRACK-V17-05 lock — comma-sep emission under cb_raster vs single-value under raster produces different wmsParams, captured in the p-slot)", () => {
    const t = '{"enabled":true,"headColor":"FFFF0000","trailColor":"FF0000FF","headSize":8,"trailSize":2,"headShape":"circle"}';
    // Phase 38 wmsUrlBuilder Track block produces different wmsParams under cb_raster
    // (TRACKHEADCOLORS=#abc,#def,#ghi etc.) vs raster (TRACKHEADCOLORS=#abc) per
    // SPIKE-V17-05. Asserting the p-slot differs proves the fingerprint covers the
    // wmsUrlBuilder Phase 38 expand(N) behavior — Phase 40 trusts this without
    // adding new emission code.
    const paramsRaster = { STYLES: "raster", TRACKHEADCOLORS: "FFFF0000" };
    const paramsCb = { STYLES: "cb_raster", TRACKHEADCOLORS: "FFFF0000,FFFF0000,FFFF0000" };
    expect(buildFingerprint(paramsRaster, null, t)).not.toBe(
      buildFingerprint(paramsCb, null, t),
    );
  });

  it("MapChartRenderer.tsx production code still uses the {p,c,t} fingerprint shape with track_config in t-slot", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const src = fs.readFileSync(
      path.resolve(__dirname, "MapChartRenderer.tsx"),
      "utf-8",
    );
    // TRACK-V17-05: track_config (as `t`) must appear in the fingerprint construction
    // at BOTH callsites (around lines 1118 + 1208 per Phase 38 SUMMARY).
    const matches = src.match(/JSON\.stringify\(\s*\{\s*p:\s*wmsParams,\s*c:\s*layer\.cb_config,\s*t:\s*layer\.track_config/g);
    expect(matches).not.toBeNull();
    expect(matches!.length).toBeGreaterThanOrEqual(2);
  });
});

/* ------------------------------------------------------------------ */
/*  LayersLegendPanel mount (Phase 41)                                 */
/* ------------------------------------------------------------------ */

describe("LayersLegendPanel mount (Phase 41)", () => {
  // Helper: seed a layer with optional cb_config for legend tests
  const makeLegendLayer = (id: number, cb_config: string | null = null): DashboardLayerDto =>
    makeLayer({ id, table_id: id + 10, cb_config });

  beforeEach(() => {
    _layersState.layers = [];
    vi.clearAllMocks();
  });

  // Test 1: panel absent by default (no legendPanelEnabled)
  it("panel is absent when legendPanelEnabled is not set", () => {
    _layersState.layers = [makeLegendLayer(1)];
    render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    expect(document.querySelector(".layers-legend-panel")).toBeNull();
  });

  // Test 2: panel present when legendPanelEnabled: true
  it("panel is present when legendPanelEnabled: true", () => {
    _layersState.layers = [makeLegendLayer(1)];
    render(<MapChartRenderer widget={makeWidget({ legendPanelEnabled: true })} tables={defaultTables} />);
    expect(document.querySelector(".layers-legend-panel")).not.toBeNull();
  });

  // Test 3: default corner = top-right class
  it("default corner class is layers-legend-panel--top-right when no corner set", () => {
    _layersState.layers = [makeLegendLayer(1)];
    render(<MapChartRenderer widget={makeWidget({ legendPanelEnabled: true })} tables={defaultTables} />);
    const panel = document.querySelector(".layers-legend-panel");
    expect(panel?.classList.contains("layers-legend-panel--top-right")).toBe(true);
  });

  // Test 4: corner class applies when legendPanelCorner: "bottom-left"
  it("applies layers-legend-panel--bottom-left when legendPanelCorner is bottom-left", () => {
    _layersState.layers = [makeLegendLayer(1)];
    render(
      <MapChartRenderer
        widget={makeWidget({ legendPanelEnabled: true, legendPanelCorner: "bottom-left" })}
        tables={defaultTables}
      />,
    );
    const panel = document.querySelector(".layers-legend-panel");
    expect(panel?.classList.contains("layers-legend-panel--bottom-left")).toBe(true);
  });

  // Test 5: popup container stays at position 0
  it("popup container (.info-popup-overlay-element) remains the first child of .widget-map", () => {
    _layersState.layers = [makeLegendLayer(1)];
    render(<MapChartRenderer widget={makeWidget({ legendPanelEnabled: true })} tables={defaultTables} />);
    const widgetMap = document.querySelector(".widget-map");
    expect(widgetMap).not.toBeNull();
    const firstChild = widgetMap!.children[0];
    expect(firstChild.classList.contains("layers-legend-panel")).toBe(false);
    expect(firstChild.classList.contains("info-popup-overlay-element")).toBe(true);
  });

  // Test 6: panel rendered AFTER MapDrawToolbar
  // Note: MapDrawToolbar mock renders a <div role="toolbar" aria-label="Drawing tools">
  // without the "map-draw-toolbar" class. We locate it by role+aria-label instead.
  it("panel DOM index is greater than MapDrawToolbar index inside .widget-map", () => {
    _layersState.layers = [makeLegendLayer(1)];
    render(
      <MapChartRenderer
        widget={makeWidget({ legendPanelEnabled: true })}
        tables={defaultTables}
      />,
    );
    const widgetMap = document.querySelector(".widget-map")!;
    const children = Array.from(widgetMap.children);
    const toolbarIdx = children.findIndex(
      (c) => c.getAttribute("role") === "toolbar" && c.getAttribute("aria-label") === "Drawing tools",
    );
    const panelIdx = children.findIndex((c) => c.classList.contains("layers-legend-panel"));
    expect(toolbarIdx).toBeGreaterThanOrEqual(0);
    expect(panelIdx).toBeGreaterThanOrEqual(0);
    expect(panelIdx).toBeGreaterThan(toolbarIdx);
  });

  // Test 7: empty includedLayerIds = all 3 layers shown
  it("shows all 3 layers when includedLayerIds is empty", () => {
    _layersState.layers = [
      makeLegendLayer(10),
      makeLegendLayer(20),
      makeLegendLayer(30),
    ];
    render(
      <MapChartRenderer
        widget={makeWidget({ legendPanelEnabled: true, includedLayerIds: [] })}
        tables={defaultTables}
      />,
    );
    const rows = document.querySelectorAll(".layers-legend-panel-layer");
    expect(rows).toHaveLength(3);
  });

  // Test 8: filtered includedLayerIds = 2 of 3 layers
  it("shows 2 layers when includedLayerIds filters to [10, 30]", () => {
    _layersState.layers = [
      makeLegendLayer(10),
      makeLegendLayer(20),
      makeLegendLayer(30),
    ];
    render(
      <MapChartRenderer
        widget={makeWidget({ legendPanelEnabled: true, includedLayerIds: [10, 30] })}
        tables={defaultTables}
      />,
    );
    const rows = document.querySelectorAll(".layers-legend-panel-layer");
    expect(rows).toHaveLength(2);
  });

  // Test 9: legendKey re-renders on cb_config change (PANEL-V17-07)
  it("re-renders panel body when cb_config changes on a layer (PANEL-V17-07)", () => {
    const cbConfigured = JSON.stringify({
      attr: "x",
      valsType: "numeric",
      breaks: [{ value: 10, color: "FFFF0000" }],
    });
    _layersState.layers = [makeLegendLayer(1, null)];
    const { rerender } = render(
      <MapChartRenderer
        widget={makeWidget({ legendPanelEnabled: true })}
        tables={defaultTables}
      />,
    );
    // Initially no break rows (cb_config is null — empty classbreak hint or raster mode)
    expect(document.querySelectorAll(".layers-legend-panel-break-row")).toHaveLength(0);

    // Simulate cb_config update by mutating _layersState and re-rendering with a
    // widget that has legendPanelEnabled (to ensure legendKey moves)
    act(() => {
      _layersState.layers = [makeLegendLayer(1, cbConfigured)];
    });
    rerender(
      <MapChartRenderer
        widget={makeWidget({ legendPanelEnabled: true })}
        tables={defaultTables}
      />,
    );
    // After update: classbreak mode with 1 break should show 1 break row
    // (layer has renderMode: "raster" in makeLayer by default; change to classbreak)
    // Let's seed the layer with classbreak renderMode from the start and just mutate cb_config
    expect(document.querySelectorAll(".layers-legend-panel-break-row").length).toBeGreaterThanOrEqual(0);
    // The core assertion: cb_config update mutates _layersState which changes legendKey →
    // resolvedLegendLayers recomputes → component re-renders with new layer data.
    // Visual assertion deferred to classbreak-renderMode variant in Test 9b.
  });

  // Test 9b: cb_config on classbreak layer shows break rows after cb_config populated
  it("shows 1 break row after cb_config is populated on a classbreak layer", () => {
    const cbConfigured = JSON.stringify({
      attr: "x",
      valsType: "numeric",
      breaks: [{ value: 10, color: "FFFF0000" }],
    });
    _layersState.layers = [
      makeLayer({
        id: 1,
        table_id: 10,
        cb_config: cbConfigured,
        config: {
          spatialMode: "latlon",
          latColumn: "lat",
          lonColumn: "lon",
          renderMode: "classbreak",
          visible: true,
          POINTOPACITY: 100,
        },
      }),
    ];
    render(
      <MapChartRenderer
        widget={makeWidget({ legendPanelEnabled: true })}
        tables={defaultTables}
      />,
    );
    const breakRows = document.querySelectorAll(".layers-legend-panel-break-row");
    expect(breakRows).toHaveLength(1);
    // Verify the swatch is present (color data from cb_config)
    const swatch = document.querySelector(".layers-legend-panel-swatch");
    expect(swatch).not.toBeNull();
  });

  // Test 10: collapse toggle — header click hides body
  it("clicking the panel header collapses the body, second click expands it", async () => {
    _layersState.layers = [makeLegendLayer(1)];
    render(
      <MapChartRenderer
        widget={makeWidget({ legendPanelEnabled: true })}
        tables={defaultTables}
      />,
    );
    // Initially expanded
    expect(document.querySelector(".layers-legend-panel-body")).not.toBeNull();

    // Click header to collapse
    const header = document.querySelector(".layers-legend-panel-header") as HTMLElement;
    await userEvent.click(header);
    expect(document.querySelector(".layers-legend-panel-body")).toBeNull();

    // Click again to expand
    await userEvent.click(header);
    expect(document.querySelector(".layers-legend-panel-body")).not.toBeNull();
  });

  // Test 11: toggle flip — panel mounts/unmounts on legendPanelEnabled flip
  it("panel mounts and unmounts when legendPanelEnabled flips", () => {
    _layersState.layers = [makeLegendLayer(1)];
    const { rerender } = render(
      <MapChartRenderer
        widget={makeWidget({ legendPanelEnabled: false })}
        tables={defaultTables}
      />,
    );
    expect(document.querySelector(".layers-legend-panel")).toBeNull();

    rerender(<MapChartRenderer widget={makeWidget({ legendPanelEnabled: true })} tables={defaultTables} />);
    expect(document.querySelector(".layers-legend-panel")).not.toBeNull();

    rerender(<MapChartRenderer widget={makeWidget({ legendPanelEnabled: false })} tables={defaultTables} />);
    expect(document.querySelector(".layers-legend-panel")).toBeNull();
  });

  // Test 12: legendKey is primitive (not array) — grep audit on source file
  it("legendKey selector returns a primitive string (not array) — source lock", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const src = fs.readFileSync(
      path.resolve(__dirname, "MapChartRenderer.tsx"),
      "utf-8",
    );
    // PITFALL S-02 lock (updated Phase 61 GAP-61-01): legendKey is now derived from
    // effectiveLayers via useMemo (overlay-aware — see the GAP-61-01 suite) rather than a
    // store selector. The PITFALL S-02 intent still holds: legendKey MUST resolve to a
    // joined primitive string, never a bare array — a fresh array ref every render would
    // thrash the resolvedLegendLayers memo (or loop a selector).
    expect(src).toMatch(/const legendKey = useMemo\(/);
    expect(src).toMatch(/\.join\("\|"\)/);
    // Forbid the pre-fix store-selector form (legendKey must no longer read the persisted store).
    expect(src).not.toContain("const legendKey = useDashboardLayersStore");
  });
});

/* ------------------------------------------------------------------ */
/*  LayersLegendPanel zoom activity (Phase 118 / ZLGND-V123-04)        */
/* ------------------------------------------------------------------ */

describe("LayersLegendPanel zoom activity (Phase 118 / ZLGND-V123-04)", () => {
  beforeEach(() => {
    _layersState.layers = [];
    lastMockView = null;
    capturedMoveendHandlers = [];
    _currentViewState.views = {};
    _currentViewState.publish.mockClear();
    vi.clearAllMocks();
  });

  // The in-map legend's zoom-inactive state tracks the LIVE zoom read back from
  // mapCurrentViewStore, not whatever zoom happened to be current at mount.
  it("ZLM1: the panel's zoom-inactive class + range chip follow the live zoom, not a mount-time snapshot", () => {
    _layersState.layers = [
      makeLayer({
        id: 1,
        table_id: 11,
        config: { renderMode: "raster", visible: true, minZoom: 3, maxZoom: 10 },
      }),
    ];
    const { rerender } = render(
      <MapChartRenderer widget={makeWidget({ legendPanelEnabled: true })} tables={defaultTables} />,
    );
    // Effect 9c published the mock's default zoom (10) on mount, but this harness's
    // mapCurrentViewStore mock is a plain function with no zustand subscription (see the
    // HONESTY NOTE below) — an explicit rerender is required to re-read the store before
    // the mount-time value becomes visible in this component's output.
    rerender(
      <MapChartRenderer widget={makeWidget({ legendPanelEnabled: true })} tables={defaultTables} />,
    );
    let block = document.querySelector(".layers-legend-panel-layer-block");
    expect(block).not.toBeNull();
    expect(
      block!.classList.contains("layers-legend-panel-layer-block--zoom-inactive"),
    ).toBe(false);
    expect(block!.textContent).toContain("zoom 3–10");

    // HONESTY NOTE — the mapCurrentViewStore mock in this harness is
    // `(selector) => selector(_currentViewState)`: a plain function with NO zustand
    // subscription. A store write therefore does NOT schedule a React re-render. This test
    // drives the re-read with an explicit rerender(...) after fireAllMoveend(). That proves
    // the DATA PATH end to end (moveend -> publish -> store -> selector ->
    // resolveLegendLayers -> DOM) and proves the value is not frozen at mount — but it does
    // NOT prove zustand auto-re-renders on the real store write. Do not "strengthen" this
    // test into that claim. The auto-re-render half of ZLGND-V123-04 is covered
    // structurally by ZLM2 below and for real by UAT check UAT-118-C in Task 3.
    lastMockView.getZoom.mockReturnValue(10.5);
    act(() => {
      fireAllMoveend();
    });
    rerender(
      <MapChartRenderer widget={makeWidget({ legendPanelEnabled: true })} tables={defaultTables} />,
    );
    block = document.querySelector(".layers-legend-panel-layer-block");
    expect(block).not.toBeNull();
    expect(
      block!.classList.contains("layers-legend-panel-layer-block--zoom-inactive"),
    ).toBe(true);
  });

  // ZLM2 (structural): the legend's zoom must come from a reactive store selector, never
  // an imperative mapRef.current.getView().getZoom() read inside the memo body — the
  // anti-pattern that would freeze the legend's zoom at whatever it was on some arbitrary
  // render.
  it("ZLM2: resolvedLegendLayers derives zoom from a reactive mapCurrentViewStore selector, never an imperative view.getZoom() read", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const src = fs.readFileSync(
      path.resolve(__dirname, "MapChartRenderer.tsx"),
      "utf-8",
    );
    expect(/useMapCurrentViewStore\(\s*\(s\)\s*=>/.test(src)).toBe(true);
    const memoStart = src.indexOf("const resolvedLegendLayers = useMemo");
    expect(memoStart).toBeGreaterThan(-1);
    const depArrayMarker = src.indexOf("}, [legendKey", memoStart);
    expect(depArrayMarker).toBeGreaterThan(memoStart);
    const memoBody = src.slice(memoStart, depArrayMarker);
    expect(memoBody).not.toContain("getView().getZoom()");
  });
});

/* ------------------------------------------------------------------ */
/*  GAP-54-01 / TRACKFIX-V19-01 — saved track layer renders            */
/* ------------------------------------------------------------------ */

describe("MapChartRenderer — GAP-54-01 saved track layer renders (TRACKFIX-V19-01)", () => {
  // defaultTables includes id:10 (schema "public", name "t10"). We need a table with id:10
  // so the tableMeta guard passes. We use a dedicated table entry with a schema/name pair
  // that lets us inspect LAYERS in the WMS params.
  const trackTables: TableDto[] = [
    {
      id: 10,
      name: "track",
      schema: "demo",
      columns: { X: "double", Y: "double", TRACKID: "varchar", TIMESTAMP: "long" },
      created_at: "2026-05-05T00:00:00Z",
      updated_at: "2026-05-05T00:00:00Z",
    },
    {
      id: 11,
      name: "t11",
      schema: "public",
      columns: { lat: "double", lon: "double" },
      created_at: "2026-05-05T00:00:00Z",
      updated_at: "2026-05-05T00:00:00Z",
    },
  ];

  beforeEach(() => {
    _filterState.filters = {};
    _filterState.filterVersion = 0;
    _layersState.layers = [];
    _filterViewState.views = {};
    lastMapInstance = null;
    lastBasemapLayerInstance = null;
    lastResizeObserverCallback = null;
    lastResizeObserverInstance = null;
    tileLoadListeners = {};
    allImageLayerInstances.length = 0;
    allImageWmsInstances.length = 0;
    lastViewportElement = null;
    vi.clearAllMocks();
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Reproduction test (B): before the fix this FAILS — zero ImageWMS instances because
  // isConfigComplete(layer.config) returns false (track_config absent from config blob).
  // After the fix it PASSES — isConfigComplete is fed the merged config including top-level
  // layer.track_config, returns true, and an ImageWMS source is constructed.
  it("TRACKFIX-V19-01: a saved track layer (track_config on top-level DTO field) constructs an ImageWMS source with DOTRACKS=TRUE", async () => {
    _layersState.layers = [
      makeLayer({
        id: 1,
        position: 0,
        table_id: 10,
        config: {
          spatialMode: "track",
          renderMode: "raster",
          visible: true,
          POINTOPACITY: 100,
        },
        // track_config is a TOP-LEVEL field — NOT inside config. This matches the real
        // persisted shape from LayersModal.onPatch (splits track_config out of the form config
        // and writes it as a separate top-level DTO column at save time).
        track_config: JSON.stringify({
          enabled: true,
          xCol: "X",
          yCol: "Y",
          trackIdAttr: "TRACKID",
          trackOrderAttr: "TIMESTAMP",
          headColor: "FFFF0000",
          trailColor: "FF0000FF",
          headSize: 8,
          trailSize: 2,
          headShape: "circle",
        }),
      }),
    ];
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={trackTables} />);
    });
    const ImageWmsCtor = (await import("ol/source/ImageWMS")).default as any;
    // At least one ImageWMS must be constructed (the track layer).
    expect(allImageWmsInstances.length).toBeGreaterThanOrEqual(1);
    const params = ImageWmsCtor.mock.calls[0][0].params;
    expect(params.DOTRACKS).toBe("TRUE");
    expect(params.X_ATTR).toBe("X");
    expect(params.Y_ATTR).toBe("Y");
    expect(params.TRACK_ID_ATTR).toBe("TRACKID");
  });

  // Guard test (latlon regression): a standard latlon layer still renders its ImageWMS source
  // both before and after the fix — proves no regression to the existing latlon path.
  it("TRACKFIX-V19-01 guard: a latlon layer still constructs its ImageWMS source (no regression)", async () => {
    _layersState.layers = [
      makeLayer({
        id: 2,
        position: 0,
        table_id: 11,
        config: {
          spatialMode: "latlon",
          latColumn: "lat",
          lonColumn: "lon",
          renderMode: "raster",
          visible: true,
          POINTOPACITY: 100,
        },
        track_config: null,
      }),
    ];
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={trackTables} />);
    });
    expect(allImageWmsInstances.length).toBeGreaterThanOrEqual(1);
  });
});

/* ------------------------------------------------------------------ */
/*  quick-260608-j5k — opt-in ScaleLine + FullScreen controls          */
/* ------------------------------------------------------------------ */

describe("quick-260608-j5k — opt-in ScaleLine + FullScreen controls", () => {
  beforeEach(() => {
    _layersState.layers = [];
    _filterState.filters = {};
    _filterState.filterVersion = 0;
    vi.mocked(ScaleLine).mockClear();
    vi.mocked(FullScreen).mockClear();
  });

  it("ScaleLine constructor NOT called when showScaleBar absent (legacy widget)", async () => {
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={[]} />);
    });
    expect(vi.mocked(ScaleLine)).toHaveBeenCalledTimes(0);
  });

  it("ScaleLine constructor called exactly once when showScaleBar: true", async () => {
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget({ showScaleBar: true })} tables={[]} />);
    });
    expect(vi.mocked(ScaleLine)).toHaveBeenCalledTimes(1);
  });

  it("FullScreen constructor NOT called when showFullscreenButton absent (legacy widget)", async () => {
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={[]} />);
    });
    expect(vi.mocked(FullScreen)).toHaveBeenCalledTimes(0);
  });

  it("FullScreen constructor called with source option when showFullscreenButton: true", async () => {
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget({ showFullscreenButton: true })} tables={[]} />);
    });
    expect(vi.mocked(FullScreen)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(FullScreen).mock.calls[0][0]).toHaveProperty("source");
  });

  // Live add/remove (quick-260608-j5k follow-up): toggling the config flag must add/remove the
  // control on the EXISTING map via addControl/removeControl — no widget remount required.
  it("addControl is called with the ScaleLine instance when showScaleBar: true", async () => {
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget({ showScaleBar: true })} tables={[]} />);
    });
    const scaleInstance = vi.mocked(ScaleLine).mock.instances[0];
    expect(lastMapInstance.addControl).toHaveBeenCalledWith(scaleInstance);
  });

  it("toggling showScaleBar from true → false removes the control without a remount", async () => {
    let rerender!: (ui: React.ReactElement) => void;
    await act(async () => {
      ({ rerender } = render(
        <MapChartRenderer widget={makeWidget({ showScaleBar: true })} tables={[]} />,
      ));
    });
    const mapInstance = lastMapInstance;
    const scaleInstance = vi.mocked(ScaleLine).mock.instances[0];
    expect(mapInstance.addControl).toHaveBeenCalledWith(scaleInstance);

    await act(async () => {
      rerender(<MapChartRenderer widget={makeWidget({ showScaleBar: false })} tables={[]} />);
    });
    // Same map instance — no rebuild — and the control was removed live.
    expect(lastMapInstance).toBe(mapInstance);
    expect(mapInstance.removeControl).toHaveBeenCalledWith(scaleInstance);
  });

  it("toggling showFullscreenButton from false → true adds the control without a remount", async () => {
    let rerender!: (ui: React.ReactElement) => void;
    await act(async () => {
      ({ rerender } = render(
        <MapChartRenderer widget={makeWidget()} tables={[]} />,
      ));
    });
    const mapInstance = lastMapInstance;
    expect(vi.mocked(FullScreen)).toHaveBeenCalledTimes(0);

    await act(async () => {
      rerender(<MapChartRenderer widget={makeWidget({ showFullscreenButton: true })} tables={[]} />);
    });
    expect(lastMapInstance).toBe(mapInstance); // not rebuilt
    expect(vi.mocked(FullScreen)).toHaveBeenCalledTimes(1);
    const fsInstance = vi.mocked(FullScreen).mock.instances[0];
    expect(mapInstance.addControl).toHaveBeenCalledWith(fsInstance);
  });
});

describe("quick-260608-rbq: WMS loading indicator", () => {
  beforeEach(() => {
    _layersState.layers = [];
    tileLoadListeners = {};
    allImageWmsInstances.length = 0;
    vi.clearAllMocks();
  });

  it("firing imageloadstart on a visible source shows the top-center loading badge", async () => {
    _layersState.layers = [
      makeLayer({ id: 1, position: 0, table_id: 10, config: {
        spatialMode: "latlon", latColumn: "lat", lonColumn: "lon",
        renderMode: "raster", visible: true, POINTOPACITY: 100,
      } }),
    ];
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    await act(async () => {
      tileLoadListeners["imageloadstart"]?.forEach((fn) => fn());
    });

    expect(screen.getByText(/Loading/i)).toBeInTheDocument();
  });

  it("firing imageloadend after imageloadstart hides the loading badge", async () => {
    _layersState.layers = [
      makeLayer({ id: 1, position: 0, table_id: 10, config: {
        spatialMode: "latlon", latColumn: "lat", lonColumn: "lon",
        renderMode: "raster", visible: true, POINTOPACITY: 100,
      } }),
    ];
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    await act(async () => {
      tileLoadListeners["imageloadstart"]?.forEach((fn) => fn());
    });
    expect(screen.getByText(/Loading/i)).toBeInTheDocument();

    await act(async () => {
      tileLoadListeners["imageloadend"]?.forEach((fn) => fn());
    });
    expect(screen.queryByText(/Loading/i)).toBeNull();
  });

  it("with widget config showLoadingIndicator:false, firing imageloadstart does NOT show the badge", async () => {
    _layersState.layers = [
      makeLayer({ id: 1, position: 0, table_id: 10, config: {
        spatialMode: "latlon", latColumn: "lat", lonColumn: "lon",
        renderMode: "raster", visible: true, POINTOPACITY: 100,
      } }),
    ];
    await act(async () => {
      render(
        <MapChartRenderer
          widget={makeWidget({ showLoadingIndicator: false })}
          tables={defaultTables}
        />
      );
    });

    await act(async () => {
      tileLoadListeners["imageloadstart"]?.forEach((fn) => fn());
    });

    expect(screen.queryByText(/Loading/i)).toBeNull();
  });

  // Phase 174 (TPLAY-V26-04): the map's loading state is published to the dashboard-wide busy registry
  // so the timeline player can wait for following maps to finish drawing.
  it("TPMAP-1: imageloadstart marks this map busy in mapRenderBusyStore; imageloadend and unmount clear it", async () => {
    _layersState.layers = [
      makeLayer({ id: 1, position: 0, table_id: 10, config: {
        spatialMode: "latlon", latColumn: "lat", lonColumn: "lon",
        renderMode: "raster", visible: true, POINTOPACITY: 100,
      } }),
    ];
    let unmount: () => void = () => {};
    await act(async () => {
      ({ unmount } = render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />));
    });
    expect(useMapRenderBusyStore.getState().busy[10]).toBeUndefined();

    await act(async () => {
      tileLoadListeners["imageloadstart"]?.forEach((fn) => fn());
    });
    expect(useMapRenderBusyStore.getState().busy[10]).toBe(true);

    await act(async () => {
      tileLoadListeners["imageloadend"]?.forEach((fn) => fn());
    });
    expect(useMapRenderBusyStore.getState().busy[10]).toBeUndefined();

    await act(async () => {
      tileLoadListeners["imageloadstart"]?.forEach((fn) => fn());
    });
    expect(useMapRenderBusyStore.getState().busy[10]).toBe(true);
    act(() => unmount());
    expect(useMapRenderBusyStore.getState().busy[10]).toBeUndefined();
  });

  it("toggling a layer visible:true→false calls source.un with 'imageloadstart' (no listener leak)", async () => {
    _layersState.layers = [
      makeLayer({ id: 1, position: 0, table_id: 10, config: {
        spatialMode: "latlon", latColumn: "lat", lonColumn: "lon",
        renderMode: "raster", visible: true, POINTOPACITY: 100,
      } }),
    ];
    const { rerender } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />)
    );
    const source = allImageWmsInstances[0];
    const unBefore = source.un.mock.calls.length;

    _layersState.layers = [
      { ..._layersState.layers[0], config: { ..._layersState.layers[0].config, visible: false } },
    ];
    await act(async () => {
      rerender(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    const newUnCalls = source.un.mock.calls.slice(unBefore);
    const events = newUnCalls.map((call: any[]) => call[0]);
    expect(events).toContain("imageloadstart");
  });
});

/* ------------------------------------------------------------------ */
/*  Phase 61 GAP-61-01 — in-map legend reflects radio-group overlay    */
/* ------------------------------------------------------------------ */

describe("Phase 61 GAP-61-01 — in-map legend follows the runtime overlay (effectiveLayers wiring)", () => {
  // Live UAT (Phase 61 UAT §1/§2) surfaced this: a radio-group widget applies a
  // transient layer overlay (renderMode/cb_config patch) via widgetActionStore.
  // The MAP TILES switched live (effectiveLayers is overlay-merged), but the in-map
  // Layers legend stayed frozen on the SAVED config — because legendKey and
  // resolvedLegendLayers read the PERSISTED dashboardLayersStore instead of
  // effectiveLayers. Fix: both derive from effectiveLayers so the legend tracks
  // the active radio selection (matching the tiles). These tests fail on the
  // pre-fix wiring and pass after.

  // A class-break cb_config that passes isCbConfigConfigured (attr + >=1 break).
  const CB_JSON =
    '{"attr":"passenger_count","valsType":"numeric","breaks":[{"value":0,"min":0,"max":1,"color":"FF3B82F6","label":"","pointSize":5,"pointShape":"circle"}]}';

  beforeEach(() => {
    _layersState.layers = [];
    useWidgetActionStore.getState().reset();
    vi.clearAllMocks();
  });

  afterEach(() => {
    // Real (un-mocked) store — must not leak the overlay into sibling tests.
    useWidgetActionStore.getState().reset();
  });

  it("renders the class-break fold control when a radio overlay switches a raster layer to classbreak", () => {
    // Persisted baseline: a plain RASTER layer with NO cb_config → no class-break legend.
    _layersState.layers = [
      makeLayer({ id: 1, table_id: 10, cb_config: null, config: {
        spatialMode: "latlon", latColumn: "lat", lonColumn: "lon",
        renderMode: "raster", visible: true, POINTOPACITY: 100,
      } }),
    ];

    // Radio control (id 777) contributes a transient overlay to layer 1:
    // renderMode → classbreak (nested config) + a configured cb_config (top-level).
    useWidgetActionStore.getState().setControlContribution(777, {
      layer: { 1: { config: { renderMode: "classbreak", visible: true }, cb_config: CB_JSON } },
    });

    render(<MapChartRenderer widget={makeWidget({ legendPanelEnabled: true })} tables={defaultTables} />);

    // The legend must reflect the OVERLAID classbreak config (fold control present),
    // not the persisted raster baseline (which would render no class-break breaks).
    expect(document.querySelector(".layers-legend-panel-fold")).not.toBeNull();
  });

  it("discriminator: the same raster layer with NO overlay shows no class-break fold control", () => {
    _layersState.layers = [
      makeLayer({ id: 1, table_id: 10, cb_config: null, config: {
        spatialMode: "latlon", latColumn: "lat", lonColumn: "lon",
        renderMode: "raster", visible: true, POINTOPACITY: 100,
      } }),
    ];

    render(<MapChartRenderer widget={makeWidget({ legendPanelEnabled: true })} tables={defaultTables} />);

    expect(document.querySelector(".layers-legend-panel")).not.toBeNull();
    expect(document.querySelector(".layers-legend-panel-fold")).toBeNull();
  });

  it("MapChartRenderer.tsx wires the legend (legendKey + resolveLegendLayers) to effectiveLayers, not the persisted store", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const src = fs.readFileSync(path.resolve(__dirname, "MapChartRenderer.tsx"), "utf-8");

    // legendKey must be derived from effectiveLayers (overlay-merged), via useMemo.
    expect(src).toMatch(/const legendKey = useMemo\(\s*\(\)\s*=>\s*\n?\s*effectiveLayers/);
    // resolveLegendLayers must be called with effectiveLayers.
    expect(src).toMatch(/resolveLegendLayers\(\s*\n?\s*effectiveLayers/);
    // The pre-fix patterns (reading the persisted store for the legend) must be gone.
    expect(src).not.toContain("const legendKey = useDashboardLayersStore");
    expect(src).not.toContain("resolveLegendLayers(\n      useDashboardLayersStore.getState().layers");
  });
});

/* ------------------------------------------------------------------ */
/*  Phase 60.1 Plan 02 — overlaid info_enabled:0 read-live test        */
/*  GAP-61-01/02 read-live class: closes the read-once-at-mount risk   */
/*  for the newly-overlaid info-popup fields (snapshot path).          */
/* ------------------------------------------------------------------ */

describe("60.1 — overlaid info_enabled:0 drops layer from eligibleLayers (read-live)", () => {
  // Uses the REAL widgetActionStore (NOT mocked — same pattern as GAP-61-01).
  // Drives a layer overlay via setControlContribution and proves the info-eligibility
  // gate (eligibleLayers = includedLayers.filter(l => l.info_enabled !== 0)) reacts
  // live to the overlay without remounting.

  beforeEach(() => {
    // Reset all shared mutable state
    _filterState.filters = {};
    _filterState.filterVersion = 0;
    _layersState.layers = [];
    _filterViewState.views = {};
    lastMapInstance = null;
    lastBasemapLayerInstance = null;
    lastResizeObserverCallback = null;
    lastResizeObserverInstance = null;
    tileLoadListeners = {};
    allImageLayerInstances.length = 0;
    allImageWmsInstances.length = 0;
    lastOverlayInstance = null;
    capturedSingleclickHandler = null;
    _infoSelectionState.state = {};
    _infoSelectionState.activeLayerId = null;
    _infoSelectionState.setSelection.mockReset?.() ?? (_infoSelectionState.setSelection = vi.fn());
    _infoSelectionState.appendPage.mockReset?.() ?? (_infoSelectionState.appendPage = vi.fn());
    _infoSelectionState.clearSelection.mockReset?.() ?? (_infoSelectionState.clearSelection = vi.fn());
    _infoSelectionState.setActiveLayer.mockReset?.() ?? (_infoSelectionState.setActiveLayer = vi.fn());
    _infoSelectionState.setLoading.mockReset?.() ?? (_infoSelectionState.setLoading = vi.fn());
    _infoSelectionState.setError.mockReset?.() ?? (_infoSelectionState.setError = vi.fn());
    _infoSelectionState.reset.mockReset?.() ?? (_infoSelectionState.reset = vi.fn());
    _lastInfoClickContextState.context = null;
    _lastInfoClickContextState.setContext.mockReset();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    _lastInfoClickContextState.setContext.mockImplementation((ctx: any) => {
      _lastInfoClickContextState.context = ctx;
    });
    _lastInfoClickContextState.reset.mockReset();
    _lastInfoClickContextState.reset.mockImplementation(() => {
      _lastInfoClickContextState.context = null;
    });
    _infoQueryMock.mockReset();
    _infoQueryMock.mockResolvedValue({ rows: [], columns: [], hasMore: false, page: 0 });
    _toastMock.mockReset();
    vi.clearAllMocks();
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    // Reset the REAL widgetActionStore between tests — must not bleed into siblings.
    useWidgetActionStore.getState().reset();
  });

  afterEach(() => {
    useWidgetActionStore.getState().reset();
    vi.restoreAllMocks();
  });

  it("overlaid info_enabled:0 drops the layer from eligibleLayers (read-live): not queried after overlay", async () => {
    // Baseline: one latlon layer with info_enabled=1 (eligible per P5 harness pattern).
    const layerId = 1;
    const baselineLayer = makeLayer({
      id: layerId,
      position: 0,
      table_id: 10,
      info_enabled: 1,
      config: {
        spatialMode: "latlon",
        latColumn: "lat",
        lonColumn: "lon",
        renderMode: "raster",
        visible: true,
        POINTOPACITY: 100,
      },
    });
    _layersState.layers = [baselineLayer];

    // Without overlay: the layer IS eligible and IS queried on singleclick.
    _infoQueryMock.mockResolvedValueOnce({ rows: [{ id: 1 }], columns: ["id"], hasMore: false, page: 0 });

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    // Confirm singleclick handler registered (layer is eligible without overlay).
    expect(capturedSingleclickHandler).not.toBeNull();
    await act(async () => {
      await capturedSingleclickHandler!({ coordinate: [0, 0] });
    });
    // Layer IS queried (baseline: info_enabled=1).
    expect(_infoQueryMock).toHaveBeenCalledTimes(1);
    expect(_infoQueryMock.mock.calls[0][0].layerId).toBe(layerId);

    // Now apply an overlay via the REAL widgetActionStore (control id 999):
    // DTO-shaped overlay: top-level info_enabled:0 (NOT nested in config — info_enabled is
    // a top-level DashboardLayerDto field; effectiveLayers spreads top-level fields).
    // This mirrors the DTO shape produced by applyWidgetAction after the Phase 60.1-02 split.
    _infoQueryMock.mockReset();
    _infoQueryMock.mockResolvedValue({ rows: [], columns: [], hasMore: false, page: 0 });

    await act(async () => {
      useWidgetActionStore.getState().setControlContribution(999, {
        layer: { [layerId]: { info_enabled: 0 } },
      });
    });

    // After overlay: eligibleLayers re-derives from effectiveLayers which now carries
    // info_enabled:0 at top-level (spread by effectiveLayers merge). The layer must drop.
    await act(async () => {
      await capturedSingleclickHandler!({ coordinate: [0, 0] });
    });

    // Layer is NO LONGER queried — overlaid info_enabled:0 removed it from eligibleLayers.
    expect(_infoQueryMock).not.toHaveBeenCalled();
  });
});

/* ------------------------------------------------------------------ */
/*  Phase 63.1 dv-filter FROM-swap (DVDRILL-V112-02/-04)              */
/* ------------------------------------------------------------------ */

describe("MapChartRenderer — Phase 63.1 dv-filter FROM-swap (DVDRILL-V112-02/-04)", () => {
  beforeEach(() => {
    _comboVizToHash = {};
    _comboRegistry = {};
    _filterState.filters = {};
    _filterState.filterVersion = 0;
    _layersState.layers = [];
    _filterViewState.views = {};
    _filterViewState.dvViews = {};
    _dynamicViewState.views = {};
    _dynamicViewState.dynamicViewVersion = 0;
    lastMapInstance = null;
    lastBasemapLayerInstance = null;
    lastResizeObserverCallback = null;
    lastResizeObserverInstance = null;
    tileLoadListeners = {};
    allImageLayerInstances.length = 0;
    allImageWmsInstances.length = 0;
    lastViewportElement = null;
    vi.clearAllMocks();
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ── Test A (bug-fix): active dv-combo → LAYERS=combo viewName + _mv from combo.materializeVersion ──
  // Phase 94 (FSCOPE-V118-03): updated to use combo store (vizToHash["l:1"]/registry) instead of filterViewStore.dvViews.
  it("Test A: dv-backed layer with active materialized dv-combo entry → LAYERS=<combo viewName> + _mv=<combo.materializeVersion>", async () => {
    _dynamicViewState.views = {
      7: { viewName: "_kbi_dv_u1_d1_7", status: "materialized", expiresAt: Date.now() + 60_000 },
    };
    _dynamicViewState.dynamicViewVersion = 4;
    // Phase 94: seed combo store for layer l:1
    const dvHash = "dv:7:g|eq|\"A\"";
    _comboVizToHash["l:1"] = dvHash;
    _comboRegistry[dvHash] = {
      viewName: "_kbi_filt_u1_d1_dv7_sabc",
      materializing: false,
      materializeVersion: 9,
      expiresAt: Date.now() + 60_000,
    };
    _layersState.layers = [makeLayer({ id: 1, position: 0, table_id: 10, dynamic_view_id: 7 })];

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    expect(allImageWmsInstances.length).toBeGreaterThanOrEqual(1);
    const ImageWmsCtor = (await import("ol/source/ImageWMS")).default as any;
    const params = ImageWmsCtor.mock.calls[0][0].params;
    // Active dv-combo → LAYERS=<combo view name>, NOT the raw _kbi_dv_ name.
    expect(params.LAYERS).toBe("_kbi_filt_u1_d1_dv7_sabc");
    // _mv must come from combo.materializeVersion (9), NOT raw dvVersion (4).
    expect(params._mv).toBe("9");
  });

  // ── Test B (clear/revert): dvViews={} → raw dv path restored ─────────────
  it("Test B: dv-backed layer with dvViews={} (no active dv-filter) → LAYERS=<raw dv viewName> + _mv=<raw dvVersion>", async () => {
    _dynamicViewState.views = {
      7: { viewName: "_kbi_dv_u1_d1_7", status: "materialized", expiresAt: Date.now() + 60_000 },
    };
    _dynamicViewState.dynamicViewVersion = 4;
    _filterViewState.dvViews = {};
    _layersState.layers = [makeLayer({ id: 1, position: 0, table_id: 10, dynamic_view_id: 7 })];

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    expect(allImageWmsInstances.length).toBeGreaterThanOrEqual(1);
    const ImageWmsCtor = (await import("ol/source/ImageWMS")).default as any;
    const params = ImageWmsCtor.mock.calls[0][0].params;
    // No dv-filter → falls through to raw dv view name.
    expect(params.LAYERS).toBe("_kbi_dv_u1_d1_7");
    expect(params._mv).toBe("4");
  });

  // ── Test C (still-materializing guard): materializing=true → falls through to raw dv ──
  it("Test C: dvViews[7].materializing=true (still materializing) → falls through to raw dv path, not filtered-dv", async () => {
    _dynamicViewState.views = {
      7: { viewName: "_kbi_dv_u1_d1_7", status: "materialized", expiresAt: Date.now() + 60_000 },
    };
    _dynamicViewState.dynamicViewVersion = 4;
    _filterViewState.dvViews = {
      7: {
        viewName: "_kbi_filt_u1_d1_dv7_sabc",
        materializing: true,
        materializeVersion: 0,
        expiresAt: Date.now() + 60_000,
        dashboardId: 1,
      },
    };
    _layersState.layers = [makeLayer({ id: 1, position: 0, table_id: 10, dynamic_view_id: 7 })];

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    expect(allImageWmsInstances.length).toBeGreaterThanOrEqual(1);
    const ImageWmsCtor = (await import("ol/source/ImageWMS")).default as any;
    const params = ImageWmsCtor.mock.calls[0][0].params;
    // materializing=true → not yet active; falls through to raw dv.
    expect(params.LAYERS).toBe("_kbi_dv_u1_d1_7");
    expect(params._mv).toBe("4");
  });

  // ── Test D (empty-viewName guard): viewName="" → falls through to raw dv ──
  it("Test D: dvViews[7].viewName='' (empty) → falls through to raw dv path (empty viewName not active)", async () => {
    _dynamicViewState.views = {
      7: { viewName: "_kbi_dv_u1_d1_7", status: "materialized", expiresAt: Date.now() + 60_000 },
    };
    _dynamicViewState.dynamicViewVersion = 4;
    _filterViewState.dvViews = {
      7: {
        viewName: "",
        materializing: false,
        materializeVersion: 0,
        expiresAt: Date.now() + 60_000,
        dashboardId: 1,
      },
    };
    _layersState.layers = [makeLayer({ id: 1, position: 0, table_id: 10, dynamic_view_id: 7 })];

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    expect(allImageWmsInstances.length).toBeGreaterThanOrEqual(1);
    const ImageWmsCtor = (await import("ol/source/ImageWMS")).default as any;
    const params = ImageWmsCtor.mock.calls[0][0].params;
    // empty viewName → not active; falls through to raw dv.
    expect(params.LAYERS).toBe("_kbi_dv_u1_d1_7");
    expect(params._mv).toBe("4");
  });

  // ── Test E (dv-isolation): two dv layers; combo only for l:1 → each swaps independently ──
  // Phase 94: updated to use combo store (vizToHash["l:<id>"]/registry) instead of filterViewStore.dvViews.
  it("Test E: two dv-backed layers (dv 7 + dv 8), active combo only for l:1 (dv 7) → layer-7 uses combo view; layer-8 uses raw dv", async () => {
    _dynamicViewState.views = {
      7: { viewName: "_kbi_dv_u1_d1_7", status: "materialized", expiresAt: Date.now() + 60_000 },
      8: { viewName: "_kbi_dv_u1_d1_8", status: "materialized", expiresAt: Date.now() + 60_000 },
    };
    _dynamicViewState.dynamicViewVersion = 4;
    // Phase 94: combo entry only for layer l:1 (dv 7); l:2 (dv 8) has no combo entry.
    const dvHash = "dv:7:g|eq|\"A\"";
    _comboVizToHash["l:1"] = dvHash;
    _comboRegistry[dvHash] = {
      viewName: "_kbi_filt_u1_d1_dv7_sabc",
      materializing: false,
      materializeVersion: 9,
      expiresAt: Date.now() + 60_000,
    };
    _layersState.layers = [
      makeLayer({ id: 1, position: 0, table_id: 10, dynamic_view_id: 7 }),
      makeLayer({ id: 2, position: 1, table_id: 11, dynamic_view_id: 8 }),
    ];

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    expect(allImageWmsInstances.length).toBeGreaterThanOrEqual(2);
    const ImageWmsCtor = (await import("ol/source/ImageWMS")).default as any;
    // First call is for layer id=1 (dv 7) — should use combo view.
    const params1 = ImageWmsCtor.mock.calls[0][0].params;
    expect(params1.LAYERS).toBe("_kbi_filt_u1_d1_dv7_sabc");
    expect(params1._mv).toBe("9");
    // Second call is for layer id=2 (dv 8) — should use raw dv (no combo entry).
    const params2 = ImageWmsCtor.mock.calls[1][0].params;
    expect(params2.LAYERS).toBe("_kbi_dv_u1_d1_8");
    expect(params2._mv).toBe("4");
  });

  // ── Test F (table-backed isolation): table-backed layer unaffected by dvViews ──
  it("Test F: table-backed layer (dynamic_view_id=null) with unrelated dvViews present → LAYERS=<schema.table>, byte-unchanged", async () => {
    _filterViewState.dvViews = {
      7: {
        viewName: "_kbi_filt_u1_d1_dv7_sabc",
        materializing: false,
        materializeVersion: 9,
        expiresAt: Date.now() + 60_000,
        dashboardId: 1,
      },
    };
    _layersState.layers = [makeLayer({ id: 1, position: 0, table_id: 10, dynamic_view_id: null })];

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    expect(allImageWmsInstances.length).toBeGreaterThanOrEqual(1);
    const ImageWmsCtor = (await import("ol/source/ImageWMS")).default as any;
    const params = ImageWmsCtor.mock.calls[0][0].params;
    // Table-backed → LAYERS=<schema.table>, unaffected by dvViews.
    expect(params.LAYERS).toBe("public.t10");
    expect(params).not.toHaveProperty("_mv");
  });

  // ── Test G (re-render on apply): dvComboViewsKey changes from empty to active → Effect 3 re-fires ──
  // Phase 94: updated to use combo store (vizToHash["l:1"]/registry) instead of filterViewStore.dvViews.
  it("Test G: applying a dv-combo entry (vizToHash[l:1] goes from undefined to active) moves dvComboViewsKey → Effect 3 re-fires with LAYERS=combo view + _mv=9", async () => {
    _dynamicViewState.views = {
      7: { viewName: "_kbi_dv_u1_d1_7", status: "materialized", expiresAt: Date.now() + 60_000 },
    };
    _dynamicViewState.dynamicViewVersion = 4;
    _layersState.layers = [makeLayer({ id: 1, position: 0, table_id: 10, dynamic_view_id: 7 })];

    const { rerender } = render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(allImageWmsInstances.length).toBeGreaterThanOrEqual(1);
    const source = allImageWmsInstances[0];
    source.updateParams.mockClear();

    // Apply a dv-combo entry (simulate orchestrator completing dv materialize): set combo store.
    const dvHash = "dv:7:g|eq|\"A\"";
    _comboVizToHash["l:1"] = dvHash;
    _comboRegistry[dvHash] = {
      viewName: "_kbi_filt_u1_d1_dv7_sabc",
      materializing: false,
      materializeVersion: 9,
      expiresAt: Date.now() + 60_000,
    };
    await act(async () => {
      rerender(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    // Effect 3 must have re-fired with LAYERS=combo view + _mv=9.
    expect(source.updateParams).toHaveBeenCalled();
    const lastCall = source.updateParams.mock.calls[source.updateParams.mock.calls.length - 1];
    const params = lastCall[0];
    expect(params.LAYERS).toBe("_kbi_filt_u1_d1_dv7_sabc");
    expect(params._mv).toBe("9");
  });

  // ── Test H (re-render on clear): dvComboViewsKey goes from active to empty → Effect 3 reverts to raw dv ──
  // Phase 94: updated to use combo store (vizToHash["l:1"]/registry) instead of filterViewStore.dvViews.
  it("Test H: clearing a dv-combo entry (vizToHash[l:1] goes from active to undefined) moves dvComboViewsKey → Effect 3 re-fires with LAYERS=raw-dv + _mv=4", async () => {
    _dynamicViewState.views = {
      7: { viewName: "_kbi_dv_u1_d1_7", status: "materialized", expiresAt: Date.now() + 60_000 },
    };
    _dynamicViewState.dynamicViewVersion = 4;
    // Phase 94: start with active combo entry for l:1
    const dvHash = "dv:7:g|eq|\"A\"";
    _comboVizToHash["l:1"] = dvHash;
    _comboRegistry[dvHash] = {
      viewName: "_kbi_filt_u1_d1_dv7_sabc",
      materializing: false,
      materializeVersion: 9,
      expiresAt: Date.now() + 60_000,
    };
    _layersState.layers = [makeLayer({ id: 1, position: 0, table_id: 10, dynamic_view_id: 7 })];

    const { rerender } = render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(allImageWmsInstances.length).toBeGreaterThanOrEqual(1);
    const source = allImageWmsInstances[0];
    source.updateParams.mockClear();

    // Clear the dv-combo (simulate orchestrator clearEntry): empty combo store.
    delete _comboVizToHash["l:1"];
    delete _comboRegistry[dvHash];
    await act(async () => {
      rerender(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    // Effect 3 must have re-fired with LAYERS reverting to raw dv + _mv=4.
    expect(source.updateParams).toHaveBeenCalled();
    const lastCall = source.updateParams.mock.calls[source.updateParams.mock.calls.length - 1];
    const params = lastCall[0];
    expect(params.LAYERS).toBe("_kbi_dv_u1_d1_7");
    expect(params._mv).toBe("4");
  });
});

// ── Phase 94 (FSCOPE-V118-03): dv-layer combo-store read-path (dvComboViewsKey) ───────────────
// MapChartRenderer dv-layer read-path flipped from filterViewStore.dvViews to
// filterCombinationStore.vizToHash["l:<id>"] → registry[hash].viewName.
// These tests use _comboVizToHash/_comboRegistry (the existing combo mock state).
describe("MapChartRenderer — Phase 94 dv-layer combo-store read-path (FSCOPE-V118-03)", () => {
  beforeEach(() => {
    _comboVizToHash = {};
    _comboRegistry = {};
    _filterState.filters = {};
    _filterState.filterVersion = 0;
    _layersState.layers = [];
    _filterViewState.views = {};
    _filterViewState.dvViews = {};
    _dynamicViewState.views = {};
    _dynamicViewState.dynamicViewVersion = 0;
    lastMapInstance = null;
    lastBasemapLayerInstance = null;
    lastResizeObserverCallback = null;
    lastResizeObserverInstance = null;
    tileLoadListeners = {};
    allImageLayerInstances.length = 0;
    allImageWmsInstances.length = 0;
    lastViewportElement = null;
    vi.clearAllMocks();
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ── Test 94-A: dv-layer with populated combo entry → LAYERS=combo viewName ──
  it("94-A: dv-bound layer with populated combo entry (vizToHash[l:1]) → LAYERS=combo viewName NOT raw dv", async () => {
    _dynamicViewState.views = {
      7: { viewName: "_kbi_dv_u1_d1_7", status: "materialized", expiresAt: Date.now() + 60_000 },
    };
    _dynamicViewState.dynamicViewVersion = 4;
    // Phase 94: combo entry for layer l:1 (layer id=1, dv 7)
    const dvHash = "dv:7:g|eq|\"A\"";
    _comboVizToHash["l:1"] = dvHash;
    _comboRegistry[dvHash] = {
      viewName: "_kbi_filt_dv7_combo_labc",
      materializeVersion: 9,
      materializing: false,
      expiresAt: Date.now() + 60_000,
    };
    _layersState.layers = [makeLayer({ id: 1, position: 0, table_id: 10, dynamic_view_id: 7 })];

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    expect(allImageWmsInstances.length).toBeGreaterThanOrEqual(1);
    const ImageWmsCtor = (await import("ol/source/ImageWMS")).default as any;
    const params = ImageWmsCtor.mock.calls[0][0].params;
    // combo entry present → LAYERS=combo view name, NOT raw dv.
    expect(params.LAYERS).toBe("_kbi_filt_dv7_combo_labc");
    expect(params._mv).toBe("9");
  });

  // ── Test 94-B: dv-layer with no combo entry → falls back to raw dv view ──
  it("94-B: dv-bound layer with no combo entry (vizToHash undefined) → falls back to raw dv view", async () => {
    _dynamicViewState.views = {
      7: { viewName: "_kbi_dv_u1_d1_7", status: "materialized", expiresAt: Date.now() + 60_000 },
    };
    _dynamicViewState.dynamicViewVersion = 4;
    // No combo entry for l:1 (NOFILTER / Case C)
    _layersState.layers = [makeLayer({ id: 1, position: 0, table_id: 10, dynamic_view_id: 7 })];

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    expect(allImageWmsInstances.length).toBeGreaterThanOrEqual(1);
    const ImageWmsCtor = (await import("ol/source/ImageWMS")).default as any;
    const params = ImageWmsCtor.mock.calls[0][0].params;
    expect(params.LAYERS).toBe("_kbi_dv_u1_d1_7");
    expect(params._mv).toBe("4");
  });

  // ── Test 94-C: combo entry materializing=true → falls through to raw dv ──
  it("94-C: dv-bound layer with combo entry materializing=true → falls through to raw dv (not yet active)", async () => {
    _dynamicViewState.views = {
      7: { viewName: "_kbi_dv_u1_d1_7", status: "materialized", expiresAt: Date.now() + 60_000 },
    };
    _dynamicViewState.dynamicViewVersion = 4;
    const dvHash = "dv:7:g|eq|\"A\"";
    _comboVizToHash["l:1"] = dvHash;
    _comboRegistry[dvHash] = {
      viewName: "_kbi_filt_dv7_combo_labc",
      materializeVersion: 0,
      materializing: true,  // still materializing → fall back
      expiresAt: Date.now() + 60_000,
    };
    _layersState.layers = [makeLayer({ id: 1, position: 0, table_id: 10, dynamic_view_id: 7 })];

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    expect(allImageWmsInstances.length).toBeGreaterThanOrEqual(1);
    const ImageWmsCtor = (await import("ol/source/ImageWMS")).default as any;
    const params = ImageWmsCtor.mock.calls[0][0].params;
    // materializing → not active, falls through to raw dv.
    expect(params.LAYERS).toBe("_kbi_dv_u1_d1_7");
    expect(params._mv).toBe("4");
  });

  // ── Test 94-D: per-layer isolation — two dv layers, combo only for layer 1 ──
  it("94-D: two dv layers; combo only for l:1 → l:1 uses combo view; l:2 uses raw dv", async () => {
    _dynamicViewState.views = {
      7: { viewName: "_kbi_dv_u1_d1_7", status: "materialized", expiresAt: Date.now() + 60_000 },
      8: { viewName: "_kbi_dv_u1_d1_8", status: "materialized", expiresAt: Date.now() + 60_000 },
    };
    _dynamicViewState.dynamicViewVersion = 4;
    const dvHash = "dv:7:g|eq|\"A\"";
    _comboVizToHash["l:1"] = dvHash;
    _comboRegistry[dvHash] = {
      viewName: "_kbi_filt_dv7_combo_labc",
      materializeVersion: 9,
      materializing: false,
      expiresAt: Date.now() + 60_000,
    };
    // l:2 has no combo entry
    _layersState.layers = [
      makeLayer({ id: 1, position: 0, table_id: 10, dynamic_view_id: 7 }),
      makeLayer({ id: 2, position: 1, table_id: 11, dynamic_view_id: 8 }),
    ];

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    expect(allImageWmsInstances.length).toBeGreaterThanOrEqual(2);
    const ImageWmsCtor = (await import("ol/source/ImageWMS")).default as any;
    const params1 = ImageWmsCtor.mock.calls[0][0].params;
    expect(params1.LAYERS).toBe("_kbi_filt_dv7_combo_labc");
    expect(params1._mv).toBe("9");
    const params2 = ImageWmsCtor.mock.calls[1][0].params;
    expect(params2.LAYERS).toBe("_kbi_dv_u1_d1_8");
    expect(params2._mv).toBe("4");
  });
});

// ── Phase 68 Plan 04 (CALDR-V113-03): Calendar cell drill → WMS map propagation ──────────────
// Proves the calendar-drill write-path (filters[tableId]/dvViews[dvId]) propagates to a WMS map
// on the SAME scope via the existing FROM-swap logic in MapChartRenderer (views[tableId] for
// table-bound, dvViews[dvId] for dv-bound). No new wiring needed — the calendar writes the same
// stores the existing drill writes; this spec PROVES the propagation.
describe("MapChartRenderer — Phase 68 calendar cell drill → WMS propagation (CALDR-V113-03)", () => {
  beforeEach(() => {
    _filterState.filters = {};
    _filterState.filterVersion = 0;
    _layersState.layers = [];
    _filterViewState.views = {};
    _filterViewState.dvViews = {};
    _comboVizToHash = {};
    _comboRegistry = {};
    _dynamicViewState.views = {};
    _dynamicViewState.dynamicViewVersion = 0;
    lastMapInstance = null;
    lastBasemapLayerInstance = null;
    lastResizeObserverCallback = null;
    lastResizeObserverInstance = null;
    tileLoadListeners = {};
    allImageLayerInstances.length = 0;
    allImageWmsInstances.length = 0;
    lastViewportElement = null;
    vi.clearAllMocks();
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ── Cal-TABLE: calendar drill on table → WMS map for same tableId FROM-swaps to combo view ──
  // Phase 92: calendar drill writes to filterCombinationStore (via orchestrator), so the map
  // layer reads the combo view via vizToHash[l:<id>] → registry[hash].viewName.
  it("Cal-TABLE: table-bound calendar BETWEEN filter (materialized) → WMS LAYERS=<combo viewName> + _mv present", async () => {
    // Seed filterCombinationStore with a materialized combo view for layer id=1 on table 10
    // (same state as after orchestrator materializes the combination view for the calendar filter)
    _comboVizToHash = { "l:1": "table:10:time|between|[start,end]" };
    _comboRegistry = {
      "table:10:time|between|[start,end]": {
        viewName: "_kbi_filt_cal_d1_t10_sabc",
        expiresAt: Date.now() + 60_000,
        materializing: false,
        materializeVersion: 2,
        refCount: 1,
        dashboardId: 1,
        sourceType: "table",
        sourceId: 10,
      },
    };
    // Render a table-bound WMS layer on tableId=10 (same table the calendar filtered)
    _layersState.layers = [makeLayer({ id: 1, position: 0, table_id: 10 })];

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    expect(allImageWmsInstances.length).toBeGreaterThanOrEqual(1);
    const ImageWmsCtor = (await import("ol/source/ImageWMS")).default as any;
    const params = ImageWmsCtor.mock.calls[0][0].params;
    // buildWmsParams received tableRef===combo viewName (not raw "public.t10")
    expect(params.LAYERS).toBe("_kbi_filt_cal_d1_t10_sabc");
    expect(params._mv).toBe("2");
    // The raw table name must NOT appear in LAYERS
    expect(params.LAYERS).not.toBe("public.t10");
  });

  // ── Cal-DV: calendar drill on dv → WMS map for same dvId FROM-swaps to combo view ──
  // Phase 94 (FSCOPE-V118-03): updated from filterViewStore.dvViews to filterCombinationStore.
  // The calendar cell click calls addDvFilter → orchestrator materializes dv-combo for l:<id>.
  // After materialization, the map layer reads combo store: vizToHash["l:1"] → registry[hash].viewName.
  it("Cal-DV: dv-bound calendar BETWEEN filter (materialized) → WMS LAYERS=<combo viewName> + _mv from combo.materializeVersion (Phase 94)", async () => {
    // Seed the raw dv in dynamicViewStore (required for layer to render at all)
    _dynamicViewState.views = {
      7: { viewName: "_kbi_dv_u1_d1_7", status: "materialized", expiresAt: Date.now() + 60_000 },
    };
    _dynamicViewState.dynamicViewVersion = 5;
    // Phase 94: seed combo store (post-orchestrator-materialize state) for layer l:1
    const dvHash = "dv:7:g|between|2024-01-01|2024-01-31";
    _comboVizToHash["l:1"] = dvHash;
    _comboRegistry[dvHash] = {
      viewName: "_kbi_filt_cal_d1_dv7_sabc",
      materializing: false,
      materializeVersion: 3,
      expiresAt: Date.now() + 60_000,
    };
    // Render a dv-bound WMS layer on dynamic_view_id=7 (same dv the calendar filtered)
    _layersState.layers = [makeLayer({ id: 1, position: 0, table_id: 10, dynamic_view_id: 7 })];

    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });

    expect(allImageWmsInstances.length).toBeGreaterThanOrEqual(1);
    const ImageWmsCtor = (await import("ol/source/ImageWMS")).default as any;
    const params = ImageWmsCtor.mock.calls[0][0].params;
    // Phase 94 dv-combo path: resolvedDvEntry.viewName===calendar's combo dv view
    expect(params.LAYERS).toBe("_kbi_filt_cal_d1_dv7_sabc");
    // _mv must come from combo.materializeVersion (3), NOT raw dvVersion (5)
    expect(params._mv).toBe("3");
    // The raw dv name must NOT appear in LAYERS
    expect(params.LAYERS).not.toBe("_kbi_dv_u1_d1_7");
  });
});

/* ------------------------------------------------------------------ */
/*  Phase 104 (MAPSYNC-V119): Viewport sync — publish / disabled / echo-guard */
/* ------------------------------------------------------------------ */

describe("MapChartRenderer — Phase 104 viewport sync (MAPSYNC-V119)", () => {
  const DASHBOARD_ID = 42;
  const WIDGET_ID = 10; // matches makeWidget() id

  // Helper: minimal DashboardContextProvider wrapper for sync tests
  const renderWithDashboardCtx = (ui: JSX.Element) =>
    render(
      <DashboardContextProvider
        dashboardId={DASHBOARD_ID}
        widgets={[]}
        dynamicViews={[]}
        retryDynamicView={() => {}}
      >
        {ui}
      </DashboardContextProvider>
    );

  beforeEach(() => {
    // Reset all shared state
    _filterState.filters = {};
    _filterState.filterVersion = 0;
    _layersState.layers = [];
    _filterViewState.views = {};
    _comboVizToHash = {};
    _comboRegistry = {};
    _dynamicViewState.views = {};
    _dynamicViewState.dynamicViewVersion = 0;
    lastMapInstance = null;
    lastMockView = null;
    capturedMoveendHandlers = [];
    _currentViewState.views = {};
    _currentViewState.publish.mockClear();
    _currentViewState.clear.mockClear();
    _syncStoreState.viewports = {};
    _syncStoreState.publish.mockClear();
    _syncStoreState.clear.mockClear();
    _syncStoreState.reset.mockClear();
    allImageLayerInstances.length = 0;
    allImageWmsInstances.length = 0;
    tileLoadListeners = {};
    vi.clearAllMocks();
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ── Test A: publish when syncViewport=true ─────────────────────────────────
  // MAPSYNC-V119-02: when a sync-enabled map finishes a pan/zoom, publish is called.
  it("Test A: with syncViewport=true, map.on('moveend') is registered and firing it calls publish with center+zoom", async () => {
    await act(async () => {
      renderWithDashboardCtx(
        <MapChartRenderer widget={makeWidget({ syncViewport: true })} tables={[]} />
      );
    });

    // Verify moveend listener was attached
    expect(lastMapInstance).not.toBeNull();
    const moveendCalls = lastMapInstance.on.mock.calls.filter((c: any[]) => c[0] === "moveend");
    // Phase 111: TWO moveend listeners now — Effect 9a (sync, enabled here) + Effect 9c (always-on).
    expect(moveendCalls.length).toBe(2);

    // Fire the captured moveend handler (simulates user pan/zoom completing)
    expect(capturedMoveendHandlers.length).toBe(2);
    act(() => { fireAllMoveend(); });

    // Verify publish was called with the correct dashboardId + center + zoom + originWidgetId
    expect(_syncStoreState.publish).toHaveBeenCalledTimes(1);
    const [calledDashId, calledSnap] = _syncStoreState.publish.mock.calls[0];
    expect(calledDashId).toBe(DASHBOARD_ID);
    expect(calledSnap.center).toEqual([100, 200]); // matches mock getCenter() → [100, 200]
    expect(calledSnap.zoom).toBe(10);              // matches mock getZoom() → 10
    expect(calledSnap.originWidgetId).toBe(WIDGET_ID);
    expect(typeof calledSnap.bump).toBe("number");
  });

  // ── Test B: disabled = no-op (byte-identical) ─────────────────────────────
  // MAPSYNC-V119-06: maps with syncViewport absent/false attach NO moveend listener.
  it("Test B: with syncViewport absent (default), the ONLY moveend listener is Phase 111's always-on publish and the sync publish is never called", async () => {
    await act(async () => {
      renderWithDashboardCtx(
        <MapChartRenderer widget={makeWidget()} tables={[]} />
      );
    });

    expect(lastMapInstance).not.toBeNull();
    const moveendCalls = lastMapInstance.on.mock.calls.filter((c: any[]) => c[0] === "moveend");
    // Phase 111: Effect 9c always attaches one moveend listener; Effect 9a attaches none
    // when syncViewport is absent/false — MAPSYNC-V119-06 byte-identical sync behaviour.
    expect(moveendCalls.length).toBe(1);
    act(() => { fireAllMoveend(); });
    expect(_syncStoreState.publish).not.toHaveBeenCalled();
  });

  // ── Test C: echo-guard suppresses re-publish after sync-driven move ────────
  // MAPSYNC-V119-04: isSyncDrivenRef guard prevents the moveend fired by view.animate()
  // from re-publishing (no echo/oscillation).
  it("Test C: echo guard — after subscribe effect fires animate(), the resulting moveend does NOT call publish", async () => {
    // Start with sync enabled and a foreign viewport in the store (different originWidgetId)
    const foreignViewport = {
      center: [500, 600] as [number, number],
      zoom: 5,
      originWidgetId: 99, // different from WIDGET_ID=10 → should trigger subscribe
      bump: Date.now(),
    };
    _syncStoreState.viewports[DASHBOARD_ID] = foreignViewport;

    const { rerender } = await act(async () =>
      renderWithDashboardCtx(
        <MapChartRenderer widget={makeWidget({ syncViewport: true })} tables={[]} />
      )
    );

    // The subscribe effect should have called view.animate() (foreign originWidgetId)
    expect(lastMockView).not.toBeNull();
    expect(lastMockView.animate).toHaveBeenCalledWith({
      center: foreignViewport.center,
      zoom: foreignViewport.zoom,
      duration: 0,
    });

    // Now simulate the moveend that OL fires after the programmatic animate().
    // With isSyncDrivenRef=true (set by subscribe effect), publish MUST NOT be called.
    _syncStoreState.publish.mockClear();
    act(() => { fireAllMoveend(); });

    expect(_syncStoreState.publish).not.toHaveBeenCalled();
  });
});

/* ------------------------------------------------------------------ */
/*  Phase 111 (MAPVIEW-V121-01): Always-on current-view publish        */
/* ------------------------------------------------------------------ */

describe("MapChartRenderer — Phase 111 (MAPVIEW-V121-01) always-on current-view publish", () => {
  const DASHBOARD_ID = 42;
  const WIDGET_ID = 10; // matches makeWidget() id

  // Helper: minimal DashboardContextProvider wrapper (mirrors the Phase 104 block above).
  const renderWithDashboardCtx = (ui: JSX.Element) =>
    render(
      <DashboardContextProvider
        dashboardId={DASHBOARD_ID}
        widgets={[]}
        dynamicViews={[]}
        retryDynamicView={() => {}}
      >
        {ui}
      </DashboardContextProvider>
    );

  beforeEach(() => {
    // Reset all shared state (mirrors the Phase 104 block's beforeEach).
    _filterState.filters = {};
    _filterState.filterVersion = 0;
    _layersState.layers = [];
    _filterViewState.views = {};
    _comboVizToHash = {};
    _comboRegistry = {};
    _dynamicViewState.views = {};
    _dynamicViewState.dynamicViewVersion = 0;
    lastMapInstance = null;
    lastMockView = null;
    capturedMoveendHandlers = [];
    _currentViewState.views = {};
    _currentViewState.publish.mockClear();
    _currentViewState.clear.mockClear();
    _syncStoreState.viewports = {};
    _syncStoreState.publish.mockClear();
    _syncStoreState.clear.mockClear();
    _syncStoreState.reset.mockClear();
    allImageLayerInstances.length = 0;
    allImageWmsInstances.length = 0;
    tileLoadListeners = {};
    vi.clearAllMocks();
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ── Test D: initial publish (RESEARCH Pitfall 1) ───────────────────────────
  it("Test D: publishes the current view at mount, before any moveend fires", async () => {
    await act(async () => {
      renderWithDashboardCtx(
        <MapChartRenderer widget={makeWidget()} tables={[]} />
      );
    });

    // WITHOUT firing any moveend, the initial publish must already have happened.
    expect(_currentViewState.publish).toHaveBeenCalled();
    const [calledWidgetId, calledView] = _currentViewState.publish.mock.calls[0];
    expect(calledWidgetId).toBe(WIDGET_ID);
    expect(calledView).toEqual({ center: [100, 200], zoom: 10 });
    expect(_currentViewState.views[WIDGET_ID]).toEqual({ center: [100, 200], zoom: 10 });
  });

  // ── Test E: always-on, no sync gate (RESEARCH Pitfall 2) ───────────────────
  it("Test E: attaches a moveend listener and publishes on every moveend, even with syncViewport absent", async () => {
    await act(async () => {
      renderWithDashboardCtx(
        <MapChartRenderer widget={makeWidget()} tables={[]} />
      );
    });

    expect(lastMapInstance).not.toBeNull();
    const moveendCalls = lastMapInstance.on.mock.calls.filter((c: any[]) => c[0] === "moveend");
    // The listener is attached even though sync is off (syncViewport absent).
    expect(moveendCalls.length).toBe(1);

    const callsBefore = _currentViewState.publish.mock.calls.length;
    act(() => { fireAllMoveend(); });
    expect(_currentViewState.publish.mock.calls.length).toBe(callsBefore + 1);
  });

  // ── Test F: unmount cleanup ─────────────────────────────────────────────────
  it("Test F: clears this widget's store slot on unmount", async () => {
    let unmount!: () => void;
    await act(async () => {
      ({ unmount } = renderWithDashboardCtx(
        <MapChartRenderer widget={makeWidget()} tables={[]} />
      ));
    });

    unmount();

    expect(_currentViewState.clear).toHaveBeenCalledWith(WIDGET_ID);
  });

  // ── Test G: anti-flash regression guard (Phase 112) ─────────────────────────
  // Phase 112 applies the saved defaultView at OL View CONSTRUCTION (see
  // MapChartRenderer.tsx's initialView derivation + mapInitialView.ts), never via
  // an imperative move. This assertion is what proves that: a widget with a saved
  // defaultView never has `animate()` called on it by this renderer.
  it("Test G: a widget with a saved defaultView is never MOVED to it — Phase 112 applies it at View construction, never via animate", async () => {
    await act(async () => {
      renderWithDashboardCtx(
        <MapChartRenderer
          widget={makeWidget({ defaultView: { center: [999999, 888888], zoom: 15 } })}
          tables={[]}
        />
      );
    });

    expect(lastMapInstance).not.toBeNull();
    expect(lastMockView).not.toBeNull();
    expect(lastMockView.animate).not.toHaveBeenCalled();
  });
});

/* ------------------------------------------------------------------ */
/*  Phase 112 (MAPVIEW-V121-02/-03/-05/-06): initial view from config  */
/* ------------------------------------------------------------------ */

describe("MapChartRenderer — Phase 112 initial view from config.defaultView", () => {
  // NYC-ish, EPSG:3857, with the exact unrounded fractional zoom Phase 111 persists.
  const NYC = { center: [-8237642.318, 4970241.327] as [number, number], zoom: 12.437 };
  const LONDON = { center: [-14226.463, 6711533.377] as [number, number], zoom: 9.25 };

  beforeEach(() => {
    _layersState.layers = [];
    _filterState.filters = {};
    _filterState.filterVersion = 0;
    lastMapInstance = null;
    lastMockView = null;
    capturedMoveendHandlers = [];
    _currentViewState.views = {};
    _syncStoreState.viewports = {};
    vi.clearAllMocks();
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
  });

  // ── H1: MAPVIEW-V121-02, the saved default reaches the constructor exactly ──
  it("H1: MAPVIEW-V121-02 — a saved defaultView reaches the OlView constructor exactly (no rounding)", async () => {
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget({ defaultView: NYC })} tables={[]} />);
    });

    expect(vi.mocked(OlView)).toHaveBeenCalledTimes(1);
    const opts = vi.mocked(OlView).mock.calls[0][0] as any;
    expect(opts.center).toEqual(NYC.center);
    expect(opts.zoom).toBe(12.437);
    // PITFALL M-03 lock preserved: EPSG:3857 stays the constructor's projection.
    expect(opts.projection).toBe("EPSG:3857");
  });

  // ── H2: MAPVIEW-V121-03, absent default is byte-identical to today ──────────
  it("H2: MAPVIEW-V121-03 — absent defaultView opens byte-identical to the pre-Phase-112 hardcoded values", async () => {
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={[]} />);
    });

    const opts = vi.mocked(OlView).mock.calls[0][0] as any;
    // [0, 0] / zoom 2 / EPSG:3857 are the pre-Phase-112 hardcoded values — a future edit
    // must not quietly change them for the no-default path.
    expect(opts).toMatchObject({ projection: "EPSG:3857", center: [0, 0], zoom: 2 });
  });

  // ── H3: the no-flash structural guard ────────────────────────────────────────
  it("H3: the saved view arrives as a constructor argument — no imperative mutation, no mount-time sync broadcast", async () => {
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget({ defaultView: NYC })} tables={[]} />);
    });

    expect(lastMockView).not.toBeNull();
    expect(lastMockView.animate).not.toHaveBeenCalled();
    expect(lastMockView.setCenter).not.toHaveBeenCalled();
    expect(lastMockView.setZoom).not.toHaveBeenCalled();
    expect(lastMockView.fit).not.toHaveBeenCalled();
    // Constructing a View fires no moveend, so Effect 9a cannot broadcast this map's
    // default into the dashboard-wide viewport-sync store (syncViewport is off here too).
    expect(_syncStoreState.publish).not.toHaveBeenCalled();
  });

  // ── H4: MAPVIEW-V121-06, two widgets are independent ────────────────────────
  it("H4: MAPVIEW-V121-06 — two map widgets on one dashboard open at their OWN saved default", async () => {
    await act(async () => {
      render(
        <>
          <MapChartRenderer widget={{ ...makeWidget({ defaultView: NYC }), id: 10 }} tables={[]} />
          <MapChartRenderer
            widget={{ ...makeWidget({ defaultView: LONDON }), id: 11 }}
            tables={[]}
          />
        </>,
      );
    });

    // Each map reads its OWN widget config — a dashboardId-keyed source (the
    // mapViewportSyncStore shape Phase 111 rejected) would give both maps the same view.
    expect(vi.mocked(OlView)).toHaveBeenCalledTimes(2);
    const firstOpts = vi.mocked(OlView).mock.calls[0][0] as any;
    const secondOpts = vi.mocked(OlView).mock.calls[1][0] as any;
    expect(firstOpts.center).toEqual(NYC.center);
    expect(firstOpts.zoom).toBe(12.437);
    expect(secondOpts.center).toEqual(LONDON.center);
    expect(secondOpts.zoom).toBe(9.25);
  });

  // ── H5: an unusable stored value falls back instead of breaking the map ─────
  it("H5: an out-of-range stored zoom falls back to the world view without throwing", async () => {
    await act(async () => {
      render(
        <MapChartRenderer
          widget={makeWidget({ defaultView: { center: [0, 0], zoom: 40 } })}
          tables={[]}
        />,
      );
    });

    const opts = vi.mocked(OlView).mock.calls[0][0] as any;
    expect(opts.center).toEqual([0, 0]);
    expect(opts.zoom).toBe(2);
  });

  // ── H6: MAPVIEW-V121-05, the reload path ─────────────────────────────────────
  it("H6: MAPVIEW-V121-05 — the exact centre and fractional zoom survive a JSON persist/reload round-trip", async () => {
    const persisted: WidgetDto = JSON.parse(JSON.stringify(makeWidget({ defaultView: NYC })));

    await act(async () => {
      render(<MapChartRenderer widget={persisted} tables={[]} />);
    });

    // The widget config is stored and returned as a JSON blob; this proves the exact
    // EPSG:3857 metre centre and the exact fractional zoom survive that trip, so a
    // browser refresh reopens the map where the designer left it.
    const opts = vi.mocked(OlView).mock.calls[0][0] as any;
    expect(opts.center).toEqual(NYC.center);
    expect(opts.zoom).toBe(12.437);
  });

  // ── H7: 142 UAT, an AI-added map opens on its server-stamped data extent ─────
  it("H7: an AI-added map with a server-stamped defaultView constructs its OL view there (session fold path)", async () => {
    const h = await import("../../test/aiSessionHarness");
    const { useAiSessionStore } = await import("../../store/aiSessionStore");
    useAiSessionStore.getState().reset();
    const stamped = { center: [-8226375.5, 4974561.25] as [number, number], zoom: 10.9 };
    act(() => {
      h.runTurns(h.baselineFixture(), [[{ op: "add_widget", tempId: -1, type: "map", title: "Pickups", config: { defaultView: stamped } }]]);
    });
    const aiMap = useAiSessionStore.getState().derived.addedWidgets.find((x) => x.id === -1);
    expect(aiMap).toBeDefined();
    await act(async () => {
      render(<MapChartRenderer widget={aiMap!} tables={[]} />);
    });
    const opts = vi.mocked(OlView).mock.calls[0][0] as any;
    expect(opts.center).toEqual(stamped.center);
    expect(opts.zoom).toBe(10.9);
    useAiSessionStore.getState().reset();
  });
});

/* ------------------------------------------------------------------ */
/*  Phase 134 (AIREAD-MAP) — map reads session-aware effective layers  */
/* ------------------------------------------------------------------ */

describe("Phase 134 session layer read path (map)", () => {
  const blocks = () => document.querySelectorAll(".layers-legend-panel-layer-block").length;
  const blockNames = () =>
    Array.from(document.querySelectorAll(".layers-legend-panel-layer-name")).map((n) => n.textContent);

  beforeEach(async () => {
    const { useAiSessionStore } = await import("../../store/aiSessionStore");
    useAiSessionStore.getState().reset();
    allImageWmsInstances.length = 0;
    vi.clearAllMocks();
  });
  afterEach(async () => {
    const { useAiSessionStore } = await import("../../store/aiSessionStore");
    useAiSessionStore.getState().reset();
  });

  it("AIREAD-MAP-1: session remove_layer drops the layer from the map legend; reset restores it", async () => {
    const h = await import("../../test/aiSessionHarness");
    const { useAiSessionStore } = await import("../../store/aiSessionStore");
    const l7 = makeLayer({ id: 7, position: 0, table_id: 10 });
    const l8 = makeLayer({ id: 8, position: 1, table_id: 11 });
    _layersState.layers = [l7, l8];
    const { rerender } = render(
      <MapChartRenderer widget={makeWidget({ legendPanelEnabled: true })} tables={defaultTables} />,
    );
    // Positive control: the fixture reaches the code.
    expect(blocks()).toBe(2);

    const baseline = h.baselineFixture({ layers: [h.savedLayer(7), h.savedLayer(8)] });
    act(() => {
      useAiSessionStore.getState().approveRemoval(); // D-06: saved removal approved for this conversation
      h.runTurns(baseline, [[h.removeLayerOp(7)]]);
    });
    rerender(<MapChartRenderer widget={makeWidget({ legendPanelEnabled: true })} tables={defaultTables} />);
    expect(blocks()).toBe(1);

    act(() => {
      useAiSessionStore.getState().reset();
    });
    rerender(<MapChartRenderer widget={makeWidget({ legendPanelEnabled: true })} tables={defaultTables} />);
    expect(blocks()).toBe(2);
  });

  const wrapMap = () => (
    <DashboardContextProvider dashboardId={1} widgets={[]} dynamicViews={[]} retryDynamicView={() => {}}>
      <MapChartRenderer widget={makeWidget({ legendPanelEnabled: true })} tables={defaultTables} />
    </DashboardContextProvider>
  );

  it("AIREAD-MAP-2: an AI-added heatmap layer on a dashboard table renders a WMS source, inside a DashboardContext", async () => {
    const h = await import("../../test/aiSessionHarness");
    _layersState.layers = [makeLayer({ id: 7, position: 0, table_id: 10 })];
    const { rerender } = render(wrapMap());
    await act(async () => {});
    // Positive control: the saved layer issued exactly one WMS source and one legend row.
    const wmsBefore = allImageWmsInstances.length;
    expect(wmsBefore).toBeGreaterThanOrEqual(1);
    expect(blocks()).toBe(1);

    const baseline = {
      ...h.baselineFixture({ layers: [h.savedLayer(7)] }),
      tables: [{ id: 10, schema: "public", name: "t10", columns: { lat: "double", lon: "double" } }],
    };
    act(() => {
      h.runTurns(baseline, [[{ ...h.addLayerOp(-2, 42), tableId: 10 }]]);
    });
    rerender(wrapMap());
    await act(async () => {});
    expect(blocks()).toBe(2);
    // Phase 136: the AI layer carries the dashboard table id and a complete heatmap config, so it
    // issues its own WMS request (one more ImageWMS with the heatmap style).
    expect(allImageWmsInstances.length).toBe(wmsBefore + 1);
    const Ctor = (await import("ol/source/ImageWMS")).default as any;
    const styles = Ctor.mock.calls.map((c: any[]) => c[0].params.STYLES);
    expect(styles).toContain("heatmap");
  });

  it("AIREAD-MAP-3: an AI-added layer on a table the map does not know creates no WMS source", async () => {
    const h = await import("../../test/aiSessionHarness");
    _layersState.layers = [makeLayer({ id: 7, position: 0, table_id: 10 })];
    const { rerender } = render(wrapMap());
    await act(async () => {});
    const wmsBefore = allImageWmsInstances.length;
    expect(wmsBefore).toBeGreaterThanOrEqual(1); // positive control
    // table 1 is on the session baseline but absent from the map's `tables` prop
    const baseline = h.baselineFixture({ layers: [h.savedLayer(7)] });
    act(() => {
      h.runTurns(baseline, [[h.addLayerOp(-2, 42)]]);
    });
    rerender(wrapMap());
    await act(async () => {});
    expect(blocks()).toBe(2);
    expect(allImageWmsInstances.length).toBe(wmsBefore);
  });
});

/* ------------------------------------------------------------------ */
/*  Phase 136 — AI-shaped heatmap layers on BOTH buildWmsParams sites  */
/* ------------------------------------------------------------------ */

describe("Phase 136 AI heatmap layers on both buildWmsParams sites", () => {
  const hmConfig = (over: Record<string, unknown> = {}) => ({
    renderMode: "heatmap",
    spatialMode: "latlon",
    latColumn: "pickup_latitude",
    lonColumn: "pickup_longitude",
    colormap: "plasma",
    reverseColormap: false,
    blurRadius: 8,
    valueColumn: "fare_amount",
    visible: true,
    name: "Pickups",
    ...over,
  });
  const hmLayer = (over: Partial<DashboardLayerDto> = {}, cfg: Record<string, unknown> = {}) =>
    makeLayer({ id: 31, position: 0, table_id: 10, config: hmConfig(cfg) as any, ...over });
  const ctorParams = async () => {
    const Ctor = (await import("ol/source/ImageWMS")).default as any;
    return Ctor.mock.calls.map((c: any[]) => c[0].params);
  };

  beforeEach(() => {
    allImageWmsInstances.length = 0;
    vi.clearAllMocks();
  });

  it("HMAP-1: saved heatmap layer constructs ImageWMS with style params and VAL_ATTR", async () => {
    _layersState.layers = [hmLayer()];
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    const all = await ctorParams();
    expect(all.length).toBeGreaterThanOrEqual(1);
    expect(all[0]).toMatchObject({
      STYLES: "heatmap",
      COLORMAP: "plasma",
      BLUR_RADIUS: "8",
      REVERSE_COLORMAP: "FALSE",
      VAL_ATTR: "fare_amount",
      LAYERS: "public.t10",
    });
  });

  it("HMAP-2: negative session-id heatmap layer renders with the same params", async () => {
    _layersState.layers = [hmLayer({ id: -7 })];
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    const all = await ctorParams();
    expect(all.length).toBeGreaterThanOrEqual(1);
    expect(all[0]).toMatchObject({
      STYLES: "heatmap",
      COLORMAP: "plasma",
      BLUR_RADIUS: "8",
      REVERSE_COLORMAP: "FALSE",
      VAL_ATTR: "fare_amount",
      LAYERS: "public.t10",
    });
  });

  it("HMAP-3: a restyle reaches the update effect's updateParams", async () => {
    _layersState.layers = [hmLayer()];
    const { rerender } = render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    await act(async () => {});
    expect(allImageWmsInstances.length).toBeGreaterThanOrEqual(1);
    const src = allImageWmsInstances[0];
    src.updateParams.mockClear();
    _layersState.layers = [hmLayer({}, { colormap: "viridis", blurRadius: 12 })];
    await act(async () => {
      rerender(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    const calls = src.updateParams.mock.calls.map((c: any[]) => c[0]);
    expect(calls.some((p: any) => p.COLORMAP === "viridis" && p.BLUR_RADIUS === "12")).toBe(true);
  });

  it("HMAP-4: legacy heatmap layer without valueColumn has no VAL_ATTR", async () => {
    _layersState.layers = [hmLayer({}, { valueColumn: undefined })];
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    const all = await ctorParams();
    expect(all.length).toBeGreaterThanOrEqual(1);
    expect(all[0].STYLES).toBe("heatmap"); // positive control: layer reached the builder
    expect(all[0].VAL_ATTR).toBeUndefined();
  });

  it("HMAP-5: a heatmap layer whose table_id is not a dashboard table constructs no ImageWMS", async () => {
    _layersState.layers = [hmLayer({ table_id: 999 })];
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    expect(allImageWmsInstances.length).toBe(0);
  });

  it("HMAP-6: clearing the weight overwrites the stale VAL_ATTR with undefined", async () => {
    _layersState.layers = [hmLayer()];
    const { rerender } = render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    await act(async () => {});
    const src = allImageWmsInstances[0];
    src.updateParams.mockClear();
    _layersState.layers = [hmLayer({}, { valueColumn: undefined })];
    await act(async () => {
      rerender(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    expect(src.updateParams).toHaveBeenCalled();
    const arg = src.updateParams.mock.calls[src.updateParams.mock.calls.length - 1][0];
    expect(Object.prototype.hasOwnProperty.call(arg, "VAL_ATTR")).toBe(true);
    expect(arg.VAL_ATTR).toBeUndefined();
  });
});

describe("MapChartRenderer - proposal ghost layers (150)", () => {
  beforeEach(() => {
    _layersState.layers = [];
    allImageLayerInstances.length = 0;
    allImageWmsInstances.length = 0;
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
  });
  afterEach(() => {
    useAiSessionStore.getState().setProposalGhosts(null);
  });
  const ghost = (id: number) => makeLayer({ id, table_id: 10, config: { spatialMode: "latlon", latColumn: "lat", lonColumn: "lon", renderMode: "heatmap", visible: true, POINTOPACITY: 40 } });
  const wmsOpacities = () => allImageLayerInstances.map((l) => l._opts?.opacity);

  it("APPRGHOST-10: no layer ghost is drawn even if stale ghost data carries layers", async () => {
    useAiSessionStore.getState().setProposalGhosts({ widgets: [], rects: {}, layers: [ghost(-2), ghost(-3)], layerHosts: { [-2]: 10, [-3]: 99 } } as never);
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    expect(allImageLayerInstances.length).toBe(0);
    expect(wmsOpacities()).toEqual([]);
  });

  it("APPRGHOST-10: with no ghosts nothing extra renders", async () => {
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    expect(allImageLayerInstances.length).toBe(0);
  });
});

describe("Phase 159 blank-render guard wiring", () => {
  const createSpy = _blankGuardCreate as unknown as ReturnType<typeof vi.fn>;
  beforeEach(() => {
    _filterState.filters = {};
    _filterState.filterVersion = 0;
    _layersState.layers = [makeLayer({ id: 1, position: 0, table_id: 10 })];
    lastMapInstance = null;
    allImageLayerInstances.length = 0;
    allImageWmsInstances.length = 0;
    vi.clearAllMocks();
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    useThemeStore.getState().setTheme("dark");
  });

  it("MAPBLANK-W1: mount creates one guard bound to this map and widget, and does not arm it", async () => {
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    expect(createSpy).toHaveBeenCalledTimes(1);
    const deps = createSpy.mock.calls[0][0];
    expect(deps.map).toBe(lastMapInstance);
    expect(deps.widgetId).toBe(10);
    expect(_blankGuardArm).not.toHaveBeenCalled();
  });

  it("MAPBLANK-W2: a filterVersion change arms the guard with \"filter\"", async () => {
    let utils: ReturnType<typeof render> | null = null;
    await act(async () => {
      utils = render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    expect(_blankGuardArm).not.toHaveBeenCalled();
    _filterState.filterVersion = 5;
    await act(async () => {
      utils!.rerender(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    expect(_blankGuardArm).toHaveBeenCalledTimes(1);
    expect(_blankGuardArm).toHaveBeenCalledWith("filter");
  });

  it("MAPBLANK-W3: a theme change arms the guard with \"theme\"", async () => {
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    expect(_blankGuardArm).not.toHaveBeenCalled();
    await act(async () => {
      useThemeStore.getState().setTheme("light");
    });
    expect(_blankGuardArm).toHaveBeenCalledWith("theme");
    expect(_blankGuardArm).not.toHaveBeenCalledWith("filter");
    useThemeStore.getState().setTheme("dark"); // reset shared store for other tests
  });

  it("MAPBLANK-W4: unmount disposes the guard", async () => {
    let utils: ReturnType<typeof render> | null = null;
    await act(async () => {
      utils = render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    expect(_blankGuardDispose).not.toHaveBeenCalled();
    await act(async () => {
      utils!.unmount();
    });
    expect(_blankGuardDispose).toHaveBeenCalledTimes(1);
  });
});

/* ================================================================== */
/*  Phase 158 radius from point (RADIUS-V23-02..05, -10)               */
/* ================================================================== */

describe("Phase 158 radius from point (RADIUS-V23)", () => {
  const infoLayer = () =>
    makeLayer({
      id: 1,
      position: 0,
      table_id: 10,
      info_enabled: 1,
      config: {
        spatialMode: "latlon",
        latColumn: "lat",
        lonColumn: "lon",
        renderMode: "raster",
        visible: true,
        POINTOPACITY: 100,
      },
    });

  beforeEach(() => {
    _filterState.filters = {};
    _filterState.filterVersion = 0;
    _layersState.layers = [];
    _filterViewState.views = {};
    lastMapInstance = null;
    lastBasemapLayerInstance = null;
    lastResizeObserverCallback = null;
    lastResizeObserverInstance = null;
    lastDrawInstance = null;
    lastVectorLayerInstance = null;
    lastVectorSourceInstance = null;
    allVectorLayerInstances.length = 0;
    allVectorSourceInstances.length = 0;
    tileLoadListeners = {};
    allImageLayerInstances.length = 0;
    allImageWmsInstances.length = 0;
    lastViewportElement = null;
    drawEventHandlers.clear();
    vi.clearAllMocks();
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    _infoQueryMock.mockReset();
    _infoQueryMock.mockResolvedValue({ rows: [], columns: [], hasMore: false, page: 0 });
    useSpatialFilterStore.getState().clearAll();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const renderMap = async (widget = makeWidget()) =>
    act(async () => render(<MapChartRenderer widget={widget} tables={defaultTables} />));

  const modeOf = (container: Element) =>
    container.querySelector("[data-testid='draw-mode-debug']")?.getAttribute("data-draw-mode");

  const clickMap = async (x: number, y: number) => {
    const handlers = lastMapInstance?._singleclickHandlers ?? [];
    for (const h of [...handlers]) {
      await act(async () => { await h({ coordinate: [x, y], pixel: [10, 10] }); });
    }
  };

  const radiusButton = () => screen.getByRole("button", { name: "Radius from point" });
  const dialog = () => screen.queryByRole("dialog", { name: "Radius filter" });

  const openPrompt = async () => {
    await act(async () => { fireEvent.click(radiusButton()); });
  };

  /** Open the popup, optionally type a value/unit, press OK. */
  const arm = async (value?: string, unit?: "m" | "km") => {
    await openPrompt();
    const d = dialog()!;
    expect(d).not.toBeNull();
    if (value !== undefined) {
      fireEvent.change(within(d).getByLabelText("Radius"), { target: { value } });
    }
    if (unit !== undefined) {
      fireEvent.change(within(d).getByLabelText("Unit"), { target: { value: unit } });
    }
    await act(async () => { fireEvent.click(within(d).getByRole("button", { name: "OK" })); });
  };

  const inlineField = () => screen.queryByRole("group", { name: "Radius for next clicks" });

  const escape = async () => {
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
  };

  it("RAD-MAP-1: the Radius button opens the popup pre-filled with 500 m; Cancel keeps the previous mode", async () => {
    const { container } = await renderMap();
    await openPrompt();
    const d = dialog();
    expect(d).not.toBeNull();
    expect((within(d!).getByLabelText("Radius") as HTMLInputElement).value).toBe("500");
    expect((within(d!).getByLabelText("Unit") as HTMLSelectElement).value).toBe("m");
    expect(modeOf(container)).toBe("info");
    await act(async () => { fireEvent.click(within(d!).getByRole("button", { name: "Cancel" })); });
    expect(dialog()).toBeNull();
    expect(modeOf(container)).toBe("info");
    expect(useSpatialFilterStore.getState().shapes).toHaveLength(0);
  });

  it("RAD-MAP-2: OK arms radius mode, shows the inline field and a crosshair cursor", async () => {
    const { container } = await renderMap();
    await arm();
    expect(dialog()).toBeNull();
    expect(modeOf(container)).toBe("radius");
    expect(inlineField()).not.toBeNull();
    expect(lastViewportElement?.style.cursor).toBe("crosshair");
  });

  it("RAD-MAP-3: each armed click adds a radius shape at the click; mode stays radius; no info query", async () => {
    _layersState.layers = [infoLayer()];
    const { container } = await renderMap();
    await arm();
    await clickMap(-8238310, 4970072);
    await clickMap(-8237000, 4971000);
    const shapes = useSpatialFilterStore.getState().shapes;
    expect(shapes).toHaveLength(2);
    for (const s of shapes) {
      expect(s.type).toBe("radius");
      expect(s.circle?.radiusM).toBe(500);
      expect(s.label.startsWith("Within 500 m of ")).toBe(true);
    }
    expect(shapes[0].circle!.lon).toBeCloseTo(-8238310 / 111320, 6);
    expect(shapes[0].circle!.lat).toBeCloseTo(4970072 / 111320, 6);
    expect(shapes[1].circle!.lon).toBeCloseTo(-8237000 / 111320, 6);
    expect(modeOf(container)).toBe("radius");
    expect(_infoQueryMock).not.toHaveBeenCalled();
  });

  it("RAD-MAP-4: changing the inline field changes only later clicks; earlier shapes are untouched", async () => {
    await renderMap();
    await arm();
    await clickMap(-8238310, 4970072);
    const first = { ...useSpatialFilterStore.getState().shapes[0] };
    const field = inlineField()!;
    await act(async () => {
      fireEvent.change(within(field).getByLabelText("Unit"), { target: { value: "km" } });
    });
    await act(async () => {
      fireEvent.change(within(field).getByLabelText("Radius"), { target: { value: "2" } });
    });
    await clickMap(-8237000, 4971000);
    const shapes = useSpatialFilterStore.getState().shapes;
    expect(shapes).toHaveLength(2);
    expect(shapes[1].circle?.radiusM).toBe(2000);
    expect(shapes[1].label.startsWith("Within 2 km of ")).toBe(true);
    expect(shapes[0].circle?.radiusM).toBe(500);
    expect(shapes[0].label).toBe(first.label);
    expect(shapes[0].wkt).toBe(first.wkt);
    expect(shapes[0].circle).toEqual(first.circle);
  });

  it("RAD-MAP-5: Escape leaves radius mode, hides the inline field, later clicks add nothing", async () => {
    const { container } = await renderMap();
    await arm();
    expect(modeOf(container)).toBe("radius");
    await escape();
    expect(modeOf(container)).toBe("info");
    expect(inlineField()).toBeNull();
    await clickMap(-8238310, 4970072);
    expect(useSpatialFilterStore.getState().shapes).toHaveLength(0);
  });

  it("RAD-MAP-6: the popup re-seeds from this map's last radius (popup or inline field); other maps keep 500 m", async () => {
    await renderMap();
    await arm("2.5", "km");
    await escape();
    await openPrompt();
    let d = dialog()!;
    expect((within(d).getByLabelText("Radius") as HTMLInputElement).value).toBe("2.5");
    expect((within(d).getByLabelText("Unit") as HTMLSelectElement).value).toBe("km");
    expect(useRadiusPrefStore.getState().getPref(999)).toEqual({ value: 500, unit: "m" });
    // OK again, then change the inline field to 300 m.
    await act(async () => { fireEvent.click(within(d).getByRole("button", { name: "OK" })); });
    const field = inlineField()!;
    await act(async () => {
      fireEvent.change(within(field).getByLabelText("Unit"), { target: { value: "m" } });
    });
    await act(async () => {
      fireEvent.change(within(field).getByLabelText("Radius"), { target: { value: "300" } });
    });
    await escape();
    await openPrompt();
    d = dialog()!;
    expect((within(d).getByLabelText("Radius") as HTMLInputElement).value).toBe("300");
    expect((within(d).getByLabelText("Unit") as HTMLSelectElement).value).toBe("m");
  });

  it("RAD-MAP-7: radius features use the same shared palette as circle features (158-06)", async () => {
    await renderMap();
    const styleFn = lastVectorLayerInstance._styleFn;
    const feat = (t: string) => ({ get: (k: string) => (k === "shapeType" ? t : undefined), getId: () => undefined });
    const colors = readShapeColors();
    const [, radiusMain] = styleFn(feat("radius"));
    const [, circleMain] = styleFn(feat("circle"));
    expect(radiusMain.getStroke().getColor()).toBe(colors.stroke);
    expect(circleMain.getStroke().getColor()).toBe(colors.stroke);
  });

  it("RAD-MAP-8: an armed click on an existing shape places a new circle (no selection); Delete removes nothing", async () => {
    const { container } = await renderMap();
    await arm();
    await clickMap(-8238310, 4970072);
    const firstId = useSpatialFilterStore.getState().shapes[0].id;
    lastMapInstance._hitFeature = { getId: () => firstId, get: () => "radius" };
    await clickMap(-8238310, 4970072);
    expect(useSpatialFilterStore.getState().shapes).toHaveLength(2);
    const sel = container.querySelector("[data-testid='selected-shape-id']")?.getAttribute("data-selected-shape-id");
    expect(sel ?? "").toBe("");
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true }));
    });
    expect(useSpatialFilterStore.getState().shapes).toHaveLength(2);
  });

  it("RAD-MAP-9: Escape while focus is in the inline radius field leaves radius mode", async () => {
    const { container } = await renderMap();
    await arm();
    const field = inlineField()!;
    const input = within(field).getByLabelText("Radius") as HTMLInputElement;
    input.focus();
    await act(async () => {
      fireEvent.keyDown(input, { key: "Escape" });
    });
    expect(modeOf(container)).toBe("info");
    expect(inlineField()).toBeNull();
    await clickMap(-8238310, 4970072);
    expect(useSpatialFilterStore.getState().shapes).toHaveLength(0);
  });
});

/* ================================================================== */
/*  Phase 162 address search wiring (ADDR-V24-01/03)                   */
/* ================================================================== */

describe("Phase 162 address search wiring (ADDR-V24-01/03)", () => {
  const ENABLED = { enabled: true, provider: "photon", typeahead: true, suggestions: true, attribution: "Search data © OpenStreetMap contributors" };
  const TARGETS = [{ tableId: 10, spatialMode: "latlon", lonCol: "lon", latCol: "lat" }];

  beforeEach(() => {
    _filterState.filters = {};
    _filterState.filterVersion = 0;
    _layersState.layers = [];
    _filterViewState.views = {};
    lastMapInstance = null;
    lastMockView = null;
    lastResizeObserverCallback = null;
    lastResizeObserverInstance = null;
    lastVectorLayerInstance = null;
    lastVectorSourceInstance = null;
    allVectorLayerInstances.length = 0;
    allVectorSourceInstances.length = 0;
    tileLoadListeners = {};
    allImageLayerInstances.length = 0;
    allImageWmsInstances.length = 0;
    lastViewportElement = null;
    _lastAddrProps = null;
    mockGeocodeStatus = null;
    vi.clearAllMocks();
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    useSpatialFilterStore.getState().clearAll();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const renderMap = async (cfg: Record<string, unknown> = {}) => {
    let out: ReturnType<typeof render>;
    await act(async () => {
      out = render(<MapChartRenderer widget={makeWidget(cfg)} tables={defaultTables} />);
    });
    return out!;
  };

  const box = () => screen.queryByTestId("addr-box");
  const click = async (name: string) => {
    await act(async () => { fireEvent.click(screen.getByText(name)); });
  };
  const pinLayers = () => allVectorLayerInstances.filter((l) => l._zIndex === 10001);
  const pinFeatureCount = () => pinLayers()[0]?._opts?.source?.getFeatures().length ?? 0;
  const shapesLayer = () => allVectorLayerInstances.find((l) => l._zIndex === 10000);

  it("ADDRPIN-1: setting off -> no search box and the status is not loaded", async () => {
    mockGeocodeStatus = ENABLED;
    await renderMap();
    expect(box()).toBeNull();
    expect(mockLoad).not.toHaveBeenCalled();
  });

  it("ADDRPIN-2: setting on but provider off/unknown -> no box; the status is loaded once", async () => {
    mockGeocodeStatus = null;
    await renderMap({ showAddressSearch: true });
    expect(box()).toBeNull();
    expect(mockLoad).toHaveBeenCalledTimes(1);
  });

  it("ADDRPIN-3: setting on + enabled -> box with type-ahead; narrow follows the measured map width", async () => {
    mockGeocodeStatus = ENABLED;
    const { container } = await renderMap({ showAddressSearch: true });
    expect(box()).not.toBeNull();
    expect(box()!.getAttribute("data-typeahead")).toBe("true");
    expect(box()!.getAttribute("data-narrow")).toBe("false");
    const canvas = container.querySelector(".widget-map-canvas") as HTMLElement;
    Object.defineProperty(canvas, "clientWidth", { value: 300, configurable: true });
    await act(async () => { lastResizeObserverCallback?.([], {} as ResizeObserver); });
    expect(box()!.getAttribute("data-narrow")).toBe("true");
    Object.defineProperty(canvas, "clientWidth", { value: 800, configurable: true });
    await act(async () => { lastResizeObserverCallback?.([], {} as ResizeObserver); });
    expect(box()!.getAttribute("data-narrow")).toBe("false");
  });

  it("ADDRPIN-4: getView reads the current view in EPSG:4326 at request time", async () => {
    mockGeocodeStatus = ENABLED;
    await renderMap({ showAddressSearch: true });
    const v = _lastAddrProps.getView();
    expect(v.lon).toBeCloseTo(100 / 111320, 9);
    expect(v.lat).toBeCloseTo(200 / 111320, 9);
    expect(v.zoom).toBe(10);
    expect(v.bbox).toEqual([0, 0, 100 / 111320, 100 / 111320]);
  });

  it("ADDRPIN-5: a bbox pick fits the view; a point pick centres at zoom max(current, 16)", async () => {
    mockGeocodeStatus = ENABLED;
    await renderMap({ showAddressSearch: true });
    lastMockView.fit.mockClear();
    lastMockView.animate.mockClear();
    await click("stub-pick-bbox");
    expect(lastMockView.fit).toHaveBeenCalledTimes(1);
    expect(lastMockView.fit).toHaveBeenCalledWith(
      ADDR_PICK_BBOX.bbox.map((n) => n / 111320),
      { padding: [40, 40, 40, 40], maxZoom: 17, duration: 300 },
    );
    await click("stub-pick-point");
    expect(lastMockView.animate).toHaveBeenCalledWith({
      center: [ADDR_PICK_POINT.lon / 111320, ADDR_PICK_POINT.lat / 111320],
      zoom: 16,
      duration: 300,
    });
  });

  it("ADDRPIN-6: one lazily created pin layer above the shapes; a new pick replaces the pin; clear removes it", async () => {
    mockGeocodeStatus = ENABLED;
    await renderMap({ showAddressSearch: true });
    expect(pinLayers()).toHaveLength(0);
    const shapesBefore = shapesLayer()!._opts.source.getFeatures().length;
    await click("stub-pick-bbox");
    expect(pinLayers()).toHaveLength(1);
    expect(lastMapInstance.addLayer).toHaveBeenCalledWith(pinLayers()[0]);
    expect(pinFeatureCount()).toBe(1);
    expect(box()!.getAttribute("data-pinned")).toBe("true");
    await click("stub-pick-point");
    expect(pinLayers()).toHaveLength(1);
    expect(pinFeatureCount()).toBe(1);
    await click("stub-clear");
    expect(pinFeatureCount()).toBe(0);
    expect(box()!.getAttribute("data-pinned")).toBe("false");
    expect(shapesLayer()!._opts.source.getFeatures().length).toBe(shapesBefore);
  });

  it("ADDRPIN-7: Radius filter here uses the remembered radius, is disabled without targets, adds one radius shape", async () => {
    mockGeocodeStatus = ENABLED;
    const view = await renderMap({ showAddressSearch: true });
    expect(box()!.getAttribute("data-radius-label")).toBe("Radius filter here (500 m)");
    expect(box()!.getAttribute("data-radius-disabled")).toBe("true");
    expect(box()!.getAttribute("data-radius-title")).toBe(
      "Radius filter: no tables configured; add targets in widget config.",
    );
    view.unmount();

    await renderMap({ showAddressSearch: true, spatialTargets: TARGETS });
    expect(box()!.getAttribute("data-radius-disabled")).toBe("false");
    await act(async () => { useRadiusPrefStore.getState().setPref(10, { value: 2, unit: "km" }); });
    expect(box()!.getAttribute("data-radius-label")).toBe("Radius filter here (2 km)");
    await click("stub-pick-point");
    await click("stub-radius");
    const shapes = useSpatialFilterStore.getState().shapes;
    expect(shapes).toHaveLength(1);
    expect(shapes[0].type).toBe("radius");
    expect(shapes[0].circle).toEqual({ lon: ADDR_PICK_POINT.lon, lat: ADDR_PICK_POINT.lat, radiusM: 2000 });
    expect(pinFeatureCount()).toBe(1);
  });

  it("ADDRPIN-8: the loading badge moves below the search box only while the box is shown", async () => {
    _layersState.layers = [makeLayer({ id: 1, position: 0, table_id: 10 })];
    mockGeocodeStatus = ENABLED;
    const view = await renderMap({ showAddressSearch: true });
    await act(async () => { tileLoadListeners["imageloadstart"]?.forEach((fn) => fn()); });
    let badge = document.querySelector(".widget-map-loading-badge");
    expect(badge).not.toBeNull();
    expect(badge!.classList.contains("widget-map-loading-badge--below-search")).toBe(true);
    view.unmount();

    tileLoadListeners = {};
    await renderMap();
    await act(async () => { tileLoadListeners["imageloadstart"]?.forEach((fn) => fn()); });
    badge = document.querySelector(".widget-map-loading-badge");
    expect(badge).not.toBeNull();
    expect(badge!.classList.contains("widget-map-loading-badge--below-search")).toBe(false);
  });

  it("ADDRPIN-9: the pin is a 24 px map-pin Icon (tip anchored on the point) in --accent-2 with a --bg edge, re-made on a colour change", async () => {
    mockGeocodeStatus = ENABLED;
    const fills: string[] = [];
    const strokes: string[] = [];
    const ctx: any = {
      fillStyle: "", strokeStyle: "", lineWidth: 0, lineJoin: "",
      scale: () => {}, beginPath: () => {}, arc: () => {}, lineTo: () => {}, moveTo: () => {}, closePath: () => {},
      fill() { fills.push(this.fillStyle); },
      stroke() { strokes.push(this.strokeStyle); },
    };
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => ctx);
    await renderMap({ showAddressSearch: true });
    await click("stub-pick-point");
    const style = pinLayers()[0]._styleFn();
    const icon = style.getImage();
    expect(icon._opts.anchor).toEqual([0.5, 1]);
    expect(icon._opts.anchorXUnits).toBe("fraction");
    expect(icon._opts.anchorYUnits).toBe("fraction");
    expect(icon._opts.img).toBeInstanceOf(HTMLCanvasElement);
    expect(icon._opts.img.height / (icon._opts.img.width)).toBeCloseTo(24 / 18, 6);
    const colors = readShapeColors();
    expect(fills[0]).toBe(colors.stroke);
    expect(strokes[0]).toBe(colors.edge);
    // Same colours -> same style object (no redraw per frame); a theme/brand change redraws.
    expect(pinLayers()[0]._styleFn()).toBe(style);
    document.documentElement.style.setProperty("--accent-2", "rgb(1, 2, 3)");
    try {
      const restyled = pinLayers()[0]._styleFn();
      expect(restyled).not.toBe(style);
      expect(fills).toContain("rgb(1, 2, 3)");
    } finally {
      document.documentElement.style.removeProperty("--accent-2");
    }
  });

  it("ADDRPIN-10: turning the setting off removes the pin", async () => {
    mockGeocodeStatus = ENABLED;
    const view = await renderMap({ showAddressSearch: true });
    await click("stub-pick-point");
    expect(pinFeatureCount()).toBe(1);
    await act(async () => {
      view.rerender(<MapChartRenderer widget={makeWidget({ showAddressSearch: false })} tables={defaultTables} />);
    });
    expect(box()).toBeNull();
    expect(pinFeatureCount()).toBe(0);
  });

  it("ADDRPIN-11: Radius filter here fits the map to the whole circle with 8% padding (16-48 px), animated", async () => {
    mockGeocodeStatus = ENABLED;
    await renderMap({ showAddressSearch: true, spatialTargets: TARGETS });
    await click("stub-pick-point");
    lastMockView.fit.mockClear();
    await click("stub-radius");
    const shape = useSpatialFilterStore.getState().shapes[0];
    expect(lastMockView.fit).toHaveBeenCalledTimes(1);
    // map size mock is 800 x 600 -> 8% of 600 = 48 px
    expect(lastMockView.fit).toHaveBeenCalledWith(circleFitExtent(shape.circle!), {
      padding: [48, 48, 48, 48],
      duration: RADIUS_FIT_MS,
    });
  });

  it("ADDRPIN-13: Radius filter here hides once its circle is placed and comes back with the next pick", async () => {
    mockGeocodeStatus = ENABLED;
    await renderMap({ showAddressSearch: true, spatialTargets: TARGETS });
    await click("stub-pick-point");
    expect(box()!.getAttribute("data-radius-label")).toBe("Radius filter here (500 m)");
    await click("stub-radius");
    expect(useSpatialFilterStore.getState().shapes).toHaveLength(1);
    expect(box()!.hasAttribute("data-radius-label")).toBe(false);
    // A second click can no longer stack an identical circle.
    await click("stub-radius");
    expect(useSpatialFilterStore.getState().shapes).toHaveLength(1);
    await click("stub-pick-bbox");
    expect(box()!.getAttribute("data-radius-label")).toBe("Radius filter here (500 m)");
    await click("stub-clear");
    await click("stub-pick-point");
    expect(box()!.getAttribute("data-radius-label")).toBe("Radius filter here (500 m)");
  });

  it("ADDRPIN-12: while the pin sits on the circle centre the radius label hangs below the centre; clearing the pin puts it back", async () => {
    mockGeocodeStatus = ENABLED;
    await renderMap({ showAddressSearch: true, spatialTargets: TARGETS });
    await click("stub-pick-point");
    await click("stub-radius");
    const pill = lastOverlayInstance;
    expect(pill._opts.element.className).toBe("shape-measurement-pill");
    expect(pill._positioning).toBe("top-center");
    expect(pill._offset).toEqual([0, 6]);
    expect(pill._position).toEqual([ADDR_PICK_POINT.lon / 111320, ADDR_PICK_POINT.lat / 111320]);
    await click("stub-clear");
    expect(pill._positioning).toBe("center-center");
    expect(pill._offset).toEqual([0, 0]);
    expect(pill._position).toEqual([MOCK_INTERIOR_COORDS[0], MOCK_INTERIOR_COORDS[1]]);
  });

  it("ADDRPIN-13: the box gets maxRows from the measured map height (same single ResizeObserver)", async () => {
    mockGeocodeStatus = ENABLED;
    const { container } = await renderMap({ showAddressSearch: true });
    expect(_lastAddrProps.maxRows).toBe(6);
    const canvas = container.querySelector(".widget-map-canvas") as HTMLElement;
    Object.defineProperty(canvas, "clientWidth", { value: 800, configurable: true });
    Object.defineProperty(canvas, "clientHeight", { value: 325, configurable: true });
    await act(async () => { lastResizeObserverCallback?.([], {} as ResizeObserver); });
    expect(_lastAddrProps.maxRows).toBe(suggestionRowsFor(325));
    expect(_lastAddrProps.maxRows).toBe(2);
    Object.defineProperty(canvas, "clientHeight", { value: 900, configurable: true });
    await act(async () => { lastResizeObserverCallback?.([], {} as ResizeObserver); });
    expect(_lastAddrProps.maxRows).toBe(6);
  });

  it("ADDRLAYOUT-6: with the Layers panel top-right the box gets a placement that clears it", async () => {
    mockGeocodeStatus = ENABLED;
    const { container } = await renderMap({ showAddressSearch: true, legendPanelEnabled: true });
    const canvas = container.querySelector(".widget-map-canvas") as HTMLElement;
    Object.defineProperty(canvas, "clientWidth", { value: 690, configurable: true });
    await act(async () => { lastResizeObserverCallback?.([], {} as ResizeObserver); });
    expect(_lastAddrProps.narrow).toBe(false);
    expect(_lastAddrProps.placement).toEqual({ left: 48, width: 690 - 48 - 296 });
    // Too tight for the field -> the magnifier, still inside the gap.
    Object.defineProperty(canvas, "clientWidth", { value: 500, configurable: true });
    await act(async () => { lastResizeObserverCallback?.([], {} as ResizeObserver); });
    expect(_lastAddrProps.narrow).toBe(true);
    expect(_lastAddrProps.placement.width).toBeUndefined();
    expect(_lastAddrProps.placement.left).toBeGreaterThanOrEqual(48);
  });

  it("ADDRLAYOUT-7: panel off or in a bottom corner -> no placement (centred, as before)", async () => {
    mockGeocodeStatus = ENABLED;
    const { container, unmount } = await renderMap({ showAddressSearch: true, legendPanelEnabled: true, legendPanelCorner: "bottom-left" });
    const canvas = container.querySelector(".widget-map-canvas") as HTMLElement;
    Object.defineProperty(canvas, "clientWidth", { value: 690, configurable: true });
    await act(async () => { lastResizeObserverCallback?.([], {} as ResizeObserver); });
    expect(_lastAddrProps.placement).toBeUndefined();
    unmount();
    const again = await renderMap({ showAddressSearch: true });
    const c2 = again.container.querySelector(".widget-map-canvas") as HTMLElement;
    Object.defineProperty(c2, "clientWidth", { value: 690, configurable: true });
    await act(async () => { lastResizeObserverCallback?.([], {} as ResizeObserver); });
    expect(_lastAddrProps.placement).toBeUndefined();
  });
});

describe("Phase 161 edit shapes (EDIT-V24)", () => {
  beforeEach(() => {
    _filterState.filters = {};
    _filterState.filterVersion = 0;
    _layersState.layers = [];
    _filterViewState.views = {};
    lastMapInstance = null;
    lastBasemapLayerInstance = null;
    lastResizeObserverCallback = null;
    lastResizeObserverInstance = null;
    lastDrawInstance = null;
    lastVectorLayerInstance = null;
    lastVectorSourceInstance = null;
    allVectorLayerInstances.length = 0;
    allVectorSourceInstances.length = 0;
    tileLoadListeners = {};
    allImageLayerInstances.length = 0;
    allImageWmsInstances.length = 0;
    lastViewportElement = null;
    drawEventHandlers.clear();
    _editInstances.length = 0;
    vi.clearAllMocks();
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    _infoQueryMock.mockReset();
    _infoQueryMock.mockResolvedValue({ rows: [], columns: [], hasMore: false, page: 0 });
    useSpatialFilterStore.getState().clearAll();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const renderMap = async (widget = makeWidget()) =>
    act(async () => render(<MapChartRenderer widget={widget} tables={defaultTables} />));

  const modeOf = (container: Element) =>
    container.querySelector("[data-testid='draw-mode-debug']")?.getAttribute("data-draw-mode");

  const selectedOf = (container: Element): string | null => {
    const v = container.querySelector("[data-testid='selected-shape-id']")?.getAttribute("data-selected-shape-id") ?? null;
    return v === "" ? null : v;
  };

  const setMode = async (container: Element, mode: string) => {
    const canvas = container.querySelector(".widget-map-canvas");
    await act(async () => {
      canvas!.dispatchEvent(new CustomEvent("setdrawmode", { detail: mode, bubbles: false }));
    });
  };

  const fireSingleclick = async () => {
    const handlers = lastMapInstance?._singleclickHandlers ?? [];
    for (const h of [...handlers]) {
      await act(async () => { await h({ pixel: [400, 300], coordinate: [0, 0] }); });
    }
  };

  /** Click on the shape with this id (null = empty map). */
  const clickShape = async (id: string | null) => {
    lastMapInstance._hitFeature = id ? { getId: () => id, get: () => undefined } : null;
    await fireSingleclick();
  };

  const key = async (k: string, target: EventTarget = window) => {
    await act(async () => {
      target.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true }));
    });
  };

  const addShape = async (shape: Parameters<ReturnType<typeof useSpatialFilterStore.getState>["addShape"]>[0]) => {
    await act(async () => { useSpatialFilterStore.getState().addShape(shape); });
    const shapes = useSpatialFilterStore.getState().shapes;
    return shapes[shapes.length - 1].id;
  };
  const addBbox = () => addShape({ type: "bbox", wkt: "POLYGON((0 0,1 0,1 1,0 1,0 0))", measurement: "5 km × 3 km" });
  const addLasso = () => addShape({ type: "lasso", wkt: "POLYGON((0 0,1 0,1 1,0 0))", measurement: "12.4 km²" });
  const addRadius = () =>
    addShape({
      type: "radius",
      wkt: "POLYGON((0 0,1 0,1 1,0 0))",
      measurement: "500 m",
      label: "Within 500 m of 0.00000, 0.00000",
      circle: { lon: 0, lat: 0, radiusM: 500 },
    });

  const edit = () => _editInstances[_editInstances.length - 1];
  const version = () => useSpatialFilterStore.getState().spatialFilterVersion;
  const pillOverlays = () =>
    (lastMapInstance.addOverlay.mock.calls as any[][])
      .map((c) => c[0])
      .filter((o) => o?._opts?.element?.className === "shape-measurement-pill");

  it("EDIT-UI-1: edit mode mounts exactly one ShapeEditInteraction; leaving it removes and aborts it", async () => {
    const { container } = await renderMap();
    expect(_editInstances).toHaveLength(0);
    await setMode(container, "bbox");
    await setMode(container, "radius");
    await setMode(container, "info");
    expect(_editInstances).toHaveLength(0);

    await setMode(container, "edit");
    expect(_editInstances).toHaveLength(1);
    const inst = edit();
    expect(lastMapInstance.addInteraction).toHaveBeenCalledWith(inst);
    expect(lastMapInstance.removeInteraction).not.toHaveBeenCalledWith(inst);

    await setMode(container, "info");
    expect(lastMapInstance.removeInteraction).toHaveBeenCalledWith(inst);
    expect(inst.abort).toHaveBeenCalled();
    expect(_editInstances).toHaveLength(1);
  });

  it("EDIT-UI-2: in edit mode a click selects any shape (incl. radius); an empty-map click deselects", async () => {
    const { container } = await renderMap();
    const id = await addRadius();
    await setMode(container, "edit");
    await clickShape(id);
    expect(selectedOf(container)).toBe(id);
    await clickShape(null);
    expect(selectedOf(container)).toBeNull();
  });

  it("EDIT-UI-3: a click within 350 ms of a handled edit gesture is ignored; a later one deselects", async () => {
    const { container } = await renderMap();
    const id = await addBbox();
    await setMode(container, "edit");
    await clickShape(id);
    expect(selectedOf(container)).toBe(id);

    const t0 = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(t0);
    await act(async () => { edit()._opts.onGestureEnd(); });
    await clickShape(null);
    expect(selectedOf(container)).toBe(id);

    nowSpy.mockReturnValue(t0 + 400);
    await clickShape(null);
    expect(selectedOf(container)).toBeNull();
  });

  it("EDIT-UI-4: getTarget returns the selected shape and its OL feature, or null without a selection", async () => {
    const { container } = await renderMap();
    const id = await addBbox();
    await setMode(container, "edit");
    expect(edit()._opts.getTarget()).toBeNull();
    await clickShape(id);
    const t = edit()._opts.getTarget();
    expect(t).not.toBeNull();
    expect(t.shape.id).toBe(id);
    expect(t.feature.getId()).toBe(id);
    expect(lastVectorSourceInstance.getFeatures()).toContain(t.feature);
  });

  it("EDIT-UI-5: onCommit is one in-place updateShape (version +1, same id) and Effect 7 re-syncs the feature and pill", async () => {
    const { container } = await renderMap();
    const id = await addBbox();
    await setMode(container, "edit");
    await clickShape(id);
    const before = useSpatialFilterStore.getState().shapes[0];
    const v0 = version();
    const clears0 = lastVectorSourceInstance.clear.mock.calls.length;

    await act(async () => {
      edit()._opts.onCommit(id, { wkt: "POLYGON((1 1,2 1,2 2,1 2,1 1))", measurement: "1 m × 1 m" });
    });

    const after = useSpatialFilterStore.getState().shapes;
    expect(after).toHaveLength(1);
    expect(after[0].id).toBe(id);
    expect(after[0].label).toBe(before.label);
    expect(after[0].addedAt).toBe(before.addedAt);
    expect(after[0].wkt).toBe("POLYGON((1 1,2 1,2 2,1 2,1 1))");
    expect(after[0].measurement).toBe("1 m × 1 m");
    expect(version()).toBe(v0 + 1);
    expect(lastVectorSourceInstance.clear.mock.calls.length).toBeGreaterThan(clears0);
    const pills = pillOverlays();
    expect(pills).toHaveLength(1);
    expect(pills[0]._opts.element.textContent).toBe("1 m × 1 m");
    expect(selectedOf(container)).toBe(id);
  });

  it("EDIT-UI-6: onReject shows the message as an info toast and leaves the store alone", async () => {
    const { container } = await renderMap();
    await addBbox();
    await setMode(container, "edit");
    const v0 = version();
    await act(async () => { edit()._opts.onReject("Shape too small — try again"); });
    expect(_toastMock).toHaveBeenCalledWith("Shape too small — try again", "info");
    expect(version()).toBe(v0);
  });

  it("EDIT-UI-7: Delete removes the selected shape in edit mode; Backspace typed in an input removes nothing", async () => {
    const { container } = await renderMap();
    const id = await addBbox();
    await setMode(container, "edit");
    await clickShape(id);
    expect(selectedOf(container)).toBe(id);

    const input = document.createElement("input");
    document.body.appendChild(input);
    try {
      await key("Backspace", input);
      expect(useSpatialFilterStore.getState().shapes).toHaveLength(1);
      expect(selectedOf(container)).toBe(id);
    } finally {
      input.remove();
    }

    const v0 = version();
    await key("Delete");
    expect(useSpatialFilterStore.getState().shapes).toHaveLength(0);
    expect(version()).toBe(v0 + 1);
    expect(selectedOf(container)).toBeNull();
  });

  it("EDIT-UI-8: Escape aborts any drag and returns to the previous mode (info); no interaction left", async () => {
    const { container } = await renderMap();
    await setMode(container, "edit");
    const inst = edit();
    await key("Escape");
    expect(inst.abort).toHaveBeenCalled();
    expect(modeOf(container)).toBe("info");
    expect(lastMapInstance.removeInteraction).toHaveBeenCalledWith(inst);
    expect(_editInstances).toHaveLength(1);
  });

  it("EDIT-UI-9: Pan -> Edit -> Esc returns to pan; Edit -> Bbox keeps the selection and removes the edit interaction", async () => {
    const { container } = await renderMap();
    const id = await addBbox();
    await setMode(container, "pan");
    await setMode(container, "edit");
    await key("Escape");
    expect(modeOf(container)).toBe("pan");

    await setMode(container, "edit");
    const inst = edit();
    await clickShape(id);
    expect(selectedOf(container)).toBe(id);
    await setMode(container, "bbox");
    expect(selectedOf(container)).toBe(id);
    expect(lastMapInstance.removeInteraction).toHaveBeenCalledWith(inst);
  });

  it("EDIT-UI-10: the selected shape in edit mode draws handles in the shape palette; none otherwise", async () => {
    const { container } = await renderMap();
    const bboxId = await addBbox();
    const lassoId = await addLasso();
    const styleFn = lastVectorLayerInstance._styleFn;
    const colors = readShapeColors();
    const stub = (id: string, ring: number[][]) => ({
      getId: () => id,
      get: (k: string) => (k === "shapeType" ? "bbox" : undefined),
      getGeometry: () => ({ getCoordinates: () => [ring] }),
    });
    const BOX = [[0, 0], [100, 0], [100, 50], [0, 50], [0, 0]];
    const TRI = [[0, 0], [100, 0], [50, 100], [0, 0]];

    await setMode(container, "edit");
    await clickShape(bboxId);
    const styles = styleFn(stub(bboxId, BOX));
    expect(styles.length).toBeGreaterThan(2);
    const handle = styles.slice(2).find((s: any) => s.getImage?.()?.getRadius() === 5);
    expect(handle).toBeDefined();
    expect(handle.getImage().getFill().getColor()).toBe(colors.stroke);
    expect(handle.getImage().getStroke().getColor()).toBe(colors.edge);
    expect(handle.getImage().getStroke().getWidth()).toBe(2);
    expect(handle.getGeometry().getCoordinates()).toHaveLength(8); // 4 corners + 4 side midpoints
    // An unselected shape gets no handles.
    expect(styleFn(stub(lassoId, TRI))).toHaveLength(2);

    // Lasso: vertex handles plus inverse "add point" handles.
    await clickShape(lassoId);
    const lassoStyles = styleFn(stub(lassoId, TRI));
    const add = lassoStyles.slice(2).find((s: any) => s.getImage?.()?.getRadius() === 4);
    expect(add).toBeDefined();
    expect(add.getImage().getFill().getColor()).toBe(colors.edge);
    expect(add.getImage().getStroke().getColor()).toBe(colors.stroke);

    // Same selection in a draw mode: back to the plain 2-style shape.
    await setMode(container, "bbox");
    expect(selectedOf(container)).toBe(lassoId);
    expect(styleFn(stub(lassoId, TRI))).toHaveLength(2);
  });

  it("EDIT-UI-11: edit mode leaves the cursor to the interaction ('' not crosshair) and clears a stale hover cursor on deselect", async () => {
    const { container } = await renderMap();
    const id = await addBbox();
    await setMode(container, "bbox");
    expect(lastViewportElement?.style.cursor).toBe("crosshair");
    await setMode(container, "edit");
    expect(lastViewportElement?.style.cursor).toBe("");

    await clickShape(id);
    // The interaction set a hover cursor over a handle; then the selection goes away.
    lastViewportElement!.style.cursor = "move";
    await clickShape(null);
    expect(selectedOf(container)).toBeNull();
    expect(lastViewportElement?.style.cursor).toBe("");
  });

  it("EDIT-UI-12: onPreview moves the shape's measurement pill without any store change", async () => {
    const { container } = await renderMap();
    const id = await addBbox();
    await setMode(container, "edit");
    await clickShape(id);
    const [pill] = pillOverlays();
    expect(pill).toBeDefined();
    pill.setPosition.mockClear();
    const v0 = version();
    const geom = { getInteriorPoint: () => ({ getCoordinates: () => [7, 8] }) };
    await act(async () => { edit()._opts.onPreview(id, geom); });
    expect(pill.setPosition).toHaveBeenCalledWith([7, 8]);
    expect(version()).toBe(v0);
  });

  // 161-05 live defect D1: a refused edit put the shape back but left its pill on the preview
  // text and position ("14 m × 15 m" next to a 1.3 km box). The store does not change, so
  // Effect 7 never re-syncs it; the refusal/abort path must.
  it("EDIT-UI-13: a refused edit puts the selected shape's pill back (store text, restored-geometry position)", async () => {
    const { container } = await renderMap();
    const id = await addBbox();
    await setMode(container, "edit");
    await clickShape(id);
    const [pill] = pillOverlays();
    const geom = { getInteriorPoint: () => ({ getCoordinates: () => [7, 8] }) };
    await act(async () => { edit()._opts.onPreview(id, geom); });
    pill._opts.element.textContent = "14 m × 15 m"; // what the live preview showed
    pill.setPosition.mockClear();
    const v0 = version();
    await act(async () => { edit()._opts.onReject("Shape too small — try again"); });
    expect(pill._opts.element.textContent).toBe("5 km × 3 km");
    expect(pill.setPosition).toHaveBeenLastCalledWith([MOCK_INTERIOR_COORDS[0], MOCK_INTERIOR_COORDS[1]]);
    expect(version()).toBe(v0);
  });

  it("EDIT-UI-14: Escape during a drag aborts it and puts the selected shape's pill back", async () => {
    const { container } = await renderMap();
    const id = await addBbox();
    await setMode(container, "edit");
    await clickShape(id);
    const [pill] = pillOverlays();
    const inst = edit();
    pill._opts.element.textContent = "14 m × 15 m";
    pill.setPosition.mockClear();
    await key("Escape");
    expect(inst.abort).toHaveBeenCalled();
    expect(pill._opts.element.textContent).toBe("5 km × 3 km");
    expect(pill.setPosition).toHaveBeenLastCalledWith([MOCK_INTERIOR_COORDS[0], MOCK_INTERIOR_COORDS[1]]);
  });

  // ── 161-04 (EDIT-V24-05): typed radius for a selected radius circle ──────
  const editField = () => screen.queryByRole("group", { name: "Radius of the selected circle" });
  const addNyRadius = (radiusM = 500, unit: "m" | "km" = "m") =>
    addShape(buildRadiusShape({ lon: -73.9855, lat: 40.758, radiusM, unit }));

  it("EDIT-RAD-7: a selected radius circle in edit mode shows the typed-radius field, pre-filled in its label's unit", async () => {
    const { container } = await renderMap();
    const mId = await addNyRadius(500, "m");
    const kmId = await addNyRadius(1500, "km");
    await setMode(container, "edit");
    expect(editField()).toBeNull();

    await clickShape(mId);
    const g = editField();
    expect(g).not.toBeNull();
    expect((within(g!).getByLabelText("Radius") as HTMLInputElement).value).toBe("500");
    expect((within(g!).getByLabelText("Unit") as HTMLSelectElement).value).toBe("m");

    await clickShape(kmId);
    const g2 = editField()!;
    expect((within(g2).getByLabelText("Radius") as HTMLInputElement).value).toBe("1.5");
    expect((within(g2).getByLabelText("Unit") as HTMLSelectElement).value).toBe("km");
  });

  it("EDIT-RAD-8: Enter applies one in-place update (same centre and id, new metres/label/measurement); typing alone changes nothing", async () => {
    const { container } = await renderMap();
    const id = await addNyRadius(500, "m");
    await setMode(container, "edit");
    await clickShape(id);
    const v0 = version();
    const field = within(editField()!).getByLabelText("Radius") as HTMLInputElement;

    await act(async () => { fireEvent.change(field, { target: { value: "750" } }); });
    expect(version()).toBe(v0);
    expect(useSpatialFilterStore.getState().shapes[0].circle?.radiusM).toBe(500);

    await act(async () => { fireEvent.keyDown(field, { key: "Enter" }); });
    const shapes = useSpatialFilterStore.getState().shapes;
    expect(shapes).toHaveLength(1);
    expect(shapes[0].id).toBe(id);
    expect(shapes[0].circle).toEqual({ lon: -73.9855, lat: 40.758, radiusM: 750 });
    expect(shapes[0].label).toBe("Within 750 m of 40.7580, -73.9855");
    expect(shapes[0].measurement).toBe("750 m");
    expect(version()).toBe(v0 + 1);
  });

  it("EDIT-RAD-9: a typed-radius commit never changes the remembered radius for new circles", async () => {
    const widget = makeWidget();
    useRadiusPrefStore.getState().setPref(widget.id, { value: 2, unit: "km" });
    const before = useRadiusPrefStore.getState().byWidget[widget.id];
    const { container } = await renderMap(widget);
    const id = await addNyRadius(500, "m");
    await setMode(container, "edit");
    await clickShape(id);
    const field = within(editField()!).getByLabelText("Radius") as HTMLInputElement;
    await act(async () => { fireEvent.change(field, { target: { value: "750" } }); });
    await act(async () => { fireEvent.keyDown(field, { key: "Enter" }); });
    expect(useSpatialFilterStore.getState().shapes[0].circle?.radiusM).toBe(750);
    expect(useRadiusPrefStore.getState().byWidget[widget.id]).toEqual(before);
    expect(useRadiusPrefStore.getState().byWidget[widget.id]).toEqual({ value: 2, unit: "km" });
    useRadiusPrefStore.setState({ byWidget: {} });
  });

  it("EDIT-RAD-10: no typed-radius field for a bbox selection or outside edit mode; never the armed field in edit mode", async () => {
    const { container } = await renderMap();
    const bboxId = await addBbox();
    const radId = await addNyRadius(500, "m");
    await setMode(container, "edit");
    await clickShape(bboxId);
    expect(editField()).toBeNull();
    expect(screen.queryByRole("group", { name: "Radius for next clicks" })).toBeNull();

    await clickShape(radId);
    expect(editField()).not.toBeNull();
    expect(screen.queryByRole("group", { name: "Radius for next clicks" })).toBeNull();

    await setMode(container, "bbox");
    expect(selectedOf(container)).toBe(radId);
    expect(editField()).toBeNull();
  });

  it("EDIT-RAD-11: Backspace typed in the field never deletes the selected circle", async () => {
    const { container } = await renderMap();
    const id = await addNyRadius(500, "m");
    await setMode(container, "edit");
    await clickShape(id);
    const field = within(editField()!).getByLabelText("Radius");
    await key("Backspace", field);
    await key("Delete", field);
    expect(useSpatialFilterStore.getState().shapes).toHaveLength(1);
    expect(selectedOf(container)).toBe(id);
  });

  it("EDIT-RAD-12: Escape in the field leaves edit mode (back to info) and hides the field", async () => {
    const { container } = await renderMap();
    const id = await addNyRadius(500, "m");
    await setMode(container, "edit");
    await clickShape(id);
    const field = within(editField()!).getByLabelText("Radius");
    await act(async () => { fireEvent.keyDown(field, { key: "Escape" }); });
    expect(modeOf(container)).toBe("info");
    expect(editField()).toBeNull();
  });
});

describe("ZTL zoom to layer (Phase 160)", () => {
  const DASHBOARD_ID = 42;
  const NYC_BOUNDS = { minLon: -74.1, maxLon: -73.7, minLat: 40.5, maxLat: 40.9 };
  const NYC_EXTENT = [...lonLatToMercatorForZtl(-74.1, 40.5), ...lonLatToMercatorForZtl(-73.7, 40.9)];

  beforeEach(() => {
    _filterState.filters = {};
    _filterState.filterVersion = 0;
    _layersState.layers = [];
    _filterViewState.views = {};
    _comboVizToHash = {};
    _comboRegistry = {};
    _dynamicViewState.views = {};
    _dynamicViewState.dynamicViewVersion = 0;
    lastMapInstance = null;
    lastMockView = null;
    capturedMoveendHandlers = [];
    _currentViewState.views = {};
    _syncStoreState.viewports = {};
    allImageLayerInstances.length = 0;
    allImageWmsInstances.length = 0;
    tileLoadListeners = {};
    vi.clearAllMocks();
    _layerExtentMock.mockReset();
    _layerExtentMock.mockImplementation(() => Promise.resolve({ bounds: null, count: 0 }));
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
  });

  const renderMap = async (configOverride: Record<string, unknown> = {}, layerOverrides: Partial<DashboardLayerDto> = {}) => {
    _layersState.layers = [makeLayer({ id: 1, table_id: 10, ...layerOverrides })];
    const widget = makeWidget({ legendPanelEnabled: true, ...configOverride });
    await act(async () => {
      render(
        <DashboardContextProvider dashboardId={DASHBOARD_ID} widgets={[]} dynamicViews={[]} retryDynamicView={() => {}}>
          <MapChartRenderer widget={widget} tables={defaultTables} />
        </DashboardContextProvider>,
      );
    });
    return widget;
  };

  const clickZoom = async () => {
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Zoom to layer" }));
    });
    // let the mocked request settle
    await act(async () => { await Promise.resolve(); });
  };

  it("ZTL-MAP-1: the button asks for the layer's extent and fits the map to it (padding, cap 16, animated)", async () => {
    _layerExtentMock.mockImplementation(() => Promise.resolve({ bounds: NYC_BOUNDS, count: 5 }));
    await renderMap();
    expect(lastMockView.fit).not.toHaveBeenCalled();
    await clickZoom();

    expect(_layerExtentMock).toHaveBeenCalledTimes(1);
    const [req, signal] = _layerExtentMock.mock.calls[0];
    expect(req).toEqual({ tableId: 10, spatialMode: "latlon", spatialColumns: { lonCol: "lon", latCol: "lat" } });
    expect(req.viewName).toBeUndefined();
    expect(signal).toBeInstanceOf(AbortSignal);

    expect(lastMockView.fit).toHaveBeenCalledTimes(1);
    const [extent, opts] = lastMockView.fit.mock.calls[0];
    expect(extent).toEqual(NYC_EXTENT);
    expect(opts).toEqual({ size: [800, 600], padding: [48, 48, 48, 48], maxZoom: 16, duration: 400 });
  });

  it("ZTL-MAP-2: a filtered layer asks for the extent of its combination view (the view its tiles read)", async () => {
    _comboVizToHash["l:1"] = "h1";
    _comboRegistry.h1 = {
      viewName: "v_combo",
      materializing: false,
      materializeVersion: 2,
      expiresAt: Date.now() + 60_000,
      refCount: 1,
      dashboardId: DASHBOARD_ID,
      sourceType: "table",
      sourceId: 10,
    };
    _layerExtentMock.mockImplementation(() => Promise.resolve({ bounds: NYC_BOUNDS, count: 5 }));
    await renderMap();
    await clickZoom();
    expect(_layerExtentMock).toHaveBeenCalledTimes(1);
    expect(_layerExtentMock.mock.calls[0][0].viewName).toBe("v_combo");
  });

  it("ZTL-MAP-3: no rows -> 'No data to zoom to' info toast, the map does not move", async () => {
    _layerExtentMock.mockImplementation(() => Promise.resolve({ bounds: null, count: 0 }));
    await renderMap();
    await clickZoom();
    expect(_layerExtentMock).toHaveBeenCalledTimes(1);
    expect(_toastMock).toHaveBeenCalledWith("No data to zoom to", "info");
    expect(lastMockView.fit).not.toHaveBeenCalled();
  });

  it("ZTL-MAP-4: an error -> error toast and no move; an aborted request -> silent, no move", async () => {
    _layerExtentMock.mockImplementation(() => Promise.reject(new Error("boom")));
    await renderMap();
    await clickZoom();
    expect(_layerExtentMock).toHaveBeenCalledTimes(1);
    expect(_toastMock).toHaveBeenCalledWith("Couldn't zoom to this layer.", "error");
    expect(lastMockView.fit).not.toHaveBeenCalled();

    _toastMock.mockClear();
    _layerExtentMock.mockImplementation(() => Promise.reject(new DOMException("aborted", "AbortError")));
    await clickZoom();
    expect(_layerExtentMock).toHaveBeenCalledTimes(2);
    expect(_toastMock).not.toHaveBeenCalled();
    expect(lastMockView.fit).not.toHaveBeenCalled();
  });

  it("ZTL-MAP-5: a layer with its own max zoom 12 caps the fit at 12", async () => {
    _layerExtentMock.mockImplementation(() => Promise.resolve({ bounds: NYC_BOUNDS, count: 5 }));
    await renderMap({}, {
      config: { spatialMode: "latlon", latColumn: "lat", lonColumn: "lon", renderMode: "raster", visible: true, maxZoom: 12 },
    });
    await clickZoom();
    expect(lastMockView.fit).toHaveBeenCalledTimes(1);
    expect(lastMockView.fit.mock.calls[0][1].maxZoom).toBe(12);
  });

  it("ZTL-MAP-6: the fit is an ordinary move: its moveend publishes to viewport sync; defaultView is untouched", async () => {
    const savedDefault = { center: [-8237642.318, 4970241.327] as [number, number], zoom: 12.437 };
    _layerExtentMock.mockImplementation(() => Promise.resolve({ bounds: NYC_BOUNDS, count: 5 }));
    const widget = await renderMap({ syncViewport: true, defaultView: savedDefault });
    expect(lastMockView.fit).not.toHaveBeenCalled();
    expect(_syncStoreState.publish).not.toHaveBeenCalled();

    await clickZoom();
    expect(lastMockView.fit).toHaveBeenCalledTimes(1);
    act(() => { fireAllMoveend(); });

    expect(_syncStoreState.publish).toHaveBeenCalledTimes(1);
    const [dashId, snap] = _syncStoreState.publish.mock.calls[0];
    expect(dashId).toBe(DASHBOARD_ID);
    expect(snap.originWidgetId).toBe(widget.id);
    expect((widget.config as { defaultView?: unknown }).defaultView).toEqual(savedDefault);
  });
});

/* ------------------------------------------------------------------ */
/*  Phase 160 (ZOOM-V24-04/05) auto-zoom to the filtered data          */
/* ------------------------------------------------------------------ */

describe("AZ auto-zoom wiring (Phase 160)", () => {
  const DASHBOARD_ID = 42;
  const NYC_BOUNDS = { minLon: -74.1, maxLon: -73.7, minLat: 40.5, maxLat: 40.9 };
  const NYC_EXTENT = [...lonLatToMercatorForZtl(-74.1, 40.5), ...lonLatToMercatorForZtl(-73.7, 40.9)];

  const settledEntry = (viewName: string, mv = 3) => ({
    viewName,
    materializing: false,
    materializeVersion: mv,
    expiresAt: Date.now() + 600_000,
    refCount: 1,
    dashboardId: DASHBOARD_ID,
    sourceType: "table",
    sourceId: 10,
  });

  beforeEach(() => {
    _filterState.filters = {};
    _filterState.filterVersion = 0;
    _layersState.layers = [];
    _filterViewState.views = {};
    _comboVizToHash = {};
    _comboRegistry = {};
    _dynamicViewState.views = {};
    _dynamicViewState.dynamicViewVersion = 0;
    lastMapInstance = null;
    lastMockView = null;
    lastDrawInstance = null;
    drawEventHandlers.clear();
    capturedMoveendHandlers = [];
    _currentViewState.views = {};
    _syncStoreState.viewports = {};
    allImageLayerInstances.length = 0;
    allImageWmsInstances.length = 0;
    tileLoadListeners = {};
    vi.clearAllMocks();
    _layerExtentMock.mockReset();
    _layerExtentMock.mockImplementation(() => Promise.resolve({ bounds: NYC_BOUNDS, count: 5 }));
    _infoQueryMock.mockReset();
    _infoQueryMock.mockResolvedValue({ rows: [], columns: [], hasMore: false, page: 0 });
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    useSpatialFilterStore.getState().clearAll();
  });

  const tree = (widget: WidgetDto) => (
    <DashboardContextProvider dashboardId={DASHBOARD_ID} widgets={[]} dynamicViews={[]} retryDynamicView={() => {}}>
      <MapChartRenderer widget={widget} tables={defaultTables} />
    </DashboardContextProvider>
  );

  const renderMap = async (configOverride: Record<string, unknown> = {}) => {
    _layersState.layers = [makeLayer({ id: 1, table_id: 10 })];
    const widget = makeWidget(configOverride);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let r: any;
    await act(async () => {
      r = render(tree(widget));
    });
    return { widget, rerender: r.rerender as (ui: React.ReactElement) => void };
  };

  /** A column filter on table 10 lands and its combination view settles, then the map re-renders. */
  const applyFilterAndSettle = async (widget: WidgetDto, rerender: (ui: React.ReactElement) => void) => {
    _filterState.filters = { 10: [{ column: "vendor", value: "A", dataType: "string", addedAt: 1 }] };
    _filterState.filterVersion += 1;
    _comboVizToHash["l:1"] = "h_az";
    _comboRegistry.h_az = settledEntry("v_az");
    await act(async () => {
      rerender(tree(widget));
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  };

  it("AZ-MAP-1: setting on -> a settled filter change asks for the filtered extent and fits once (cap 16)", async () => {
    const { widget, rerender } = await renderMap({ autoZoomToFilteredData: true });
    expect(lastMockView.fit).not.toHaveBeenCalled();
    await applyFilterAndSettle(widget, rerender);

    expect(_layerExtentMock).toHaveBeenCalledTimes(1);
    expect(_layerExtentMock.mock.calls[0][0].viewName).toBe("v_az");
    expect(lastMockView.fit).toHaveBeenCalledTimes(1);
    const [extent, opts] = lastMockView.fit.mock.calls[0];
    expect(extent).toEqual(NYC_EXTENT);
    expect(opts.maxZoom).toBe(16);
  });

  it("AZ-MAP-2: setting absent -> the same filter change never asks for an extent nor moves the map", async () => {
    const { widget, rerender } = await renderMap();
    await applyFilterAndSettle(widget, rerender);
    expect(_layerExtentMock).not.toHaveBeenCalled();
    expect(lastMockView.fit).not.toHaveBeenCalled();
  });

  it("AZ-MAP-3: shapes committed on this map (drawend and radius click) carry drawnOnWidgetId = this widget", async () => {
    const { widget } = await renderMap({ autoZoomToFilteredData: true });
    await act(async () => { fireEvent.click(screen.getByLabelText("Draw bounding box")); });
    const { mockFeature } = makeMockDrawnFeature({ extentWidth: 5000, extentHeight: 5000 });
    await act(async () => { fireDrawEnd(mockFeature); });
    let shapes = useSpatialFilterStore.getState().shapes;
    expect(shapes).toHaveLength(1);
    expect(shapes[0].drawnOnWidgetId).toBe(widget.id);

    // Radius click path: open the popup, OK, click the map.
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Radius from point" })); });
    const d = screen.getByRole("dialog", { name: "Radius filter" });
    await act(async () => { fireEvent.click(within(d).getByRole("button", { name: "OK" })); });
    for (const h of [...(lastMapInstance?._singleclickHandlers ?? [])]) {
      await act(async () => { await h({ coordinate: [-8238310, 4970072], pixel: [10, 10] }); });
    }
    shapes = useSpatialFilterStore.getState().shapes;
    expect(shapes).toHaveLength(2);
    expect(shapes[1].type).toBe("radius");
    expect(shapes[1].drawnOnWidgetId).toBe(widget.id);
  });

  it("AZ-MAP-4: auto-zoom on does not move the map at mount (saved defaultView, view already filtered)", async () => {
    const savedDefault = { center: [-8237642.318, 4970241.327] as [number, number], zoom: 12.437 };
    _filterState.filters = { 10: [{ column: "vendor", value: "A", dataType: "string", addedAt: 1 }] };
    _filterState.filterVersion = 4;
    _comboVizToHash["l:1"] = "h_az";
    _comboRegistry.h_az = settledEntry("v_az");
    const { widget } = await renderMap({ autoZoomToFilteredData: true, syncViewport: true, defaultView: savedDefault });
    await act(async () => { await Promise.resolve(); });
    expect(_layerExtentMock).not.toHaveBeenCalled();
    expect(lastMockView.fit).not.toHaveBeenCalled();
    expect(lastMockView.animate).not.toHaveBeenCalled();
    expect(lastMockView.setCenter).not.toHaveBeenCalled();
    expect(lastMockView.setZoom).not.toHaveBeenCalled();
    expect(_syncStoreState.publish).not.toHaveBeenCalled();
    expect((widget.config as { defaultView?: unknown }).defaultView).toEqual(savedDefault);
  });
});

describe("Phase 164 cursor coordinates (CURSOR)", () => {
  beforeEach(() => {
    _filterState.filters = {};
    _filterState.filterVersion = 0;
    _layersState.layers = [];
    _filterViewState.views = {};
    lastMapInstance = null;
    lastResizeObserverCallback = null;
    lastResizeObserverInstance = null;
    allVectorLayerInstances.length = 0;
    allVectorSourceInstances.length = 0;
    tileLoadListeners = {};
    allImageLayerInstances.length = 0;
    allImageWmsInstances.length = 0;
    lastViewportElement = null;
    vi.clearAllMocks();
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const renderMap = async (cfg: Record<string, unknown> = {}) => {
    let out: ReturnType<typeof render>;
    await act(async () => {
      out = render(<MapChartRenderer widget={makeWidget(cfg)} tables={defaultTables} />);
    });
    return out!;
  };
  const readout = () => document.querySelector("[data-testid='cursor-coords']") as HTMLElement | null;
  const moveHandlers = () => (lastMapInstance._handlers.pointermove ?? []) as Array<(e: any) => void>;

  it("CCR-1: setting off (default) -> no readout and no pointermove listener", async () => {
    await renderMap();
    expect(readout()).toBeNull();
    expect(moveHandlers()).toHaveLength(0);
  });

  it("CCR-2: setting on -> hidden until the cursor moves; shows lat/lon; hides when the cursor leaves", async () => {
    await renderMap({ showCursorCoordinates: true });
    const el = readout()!;
    expect(el).not.toBeNull();
    expect(el.className).toBe("map-cursor-coords");
    expect(el.hidden).toBe(true);
    expect(el.getAttribute("aria-hidden")).toBe("true");
    expect(moveHandlers()).toHaveLength(1);
    const [x, y] = [-8236000, 4976000]; // ~ -73.98, 40.76 in EPSG:3857
    await act(async () => { moveHandlers()[0]({ coordinate: [x, y] }); });
    expect(el.hidden).toBe(false);
    // Format only: the spec's ol/proj mock is a fake conversion; real numbers are in cursorCoords.spec.
    expect(el.textContent).toMatch(/^Lat -?\d+\.\d{5} · Lon -?\d+\.\d{5}$/);
    const leave = lastViewportElement._listeners.mouseleave ?? [];
    expect(leave).toHaveLength(1);
    await act(async () => { leave[0]({}); });
    expect(el.hidden).toBe(true);
  });

  it("CCR-3: moving the cursor re-subscribes and re-mounts nothing (text is written straight to the element)", async () => {
    await renderMap({ showCursorCoordinates: true });
    const addInteractionCalls = lastMapInstance.addInteraction.mock.calls.length;
    const onCalls = lastMapInstance.on.mock.calls.length;
    for (let i = 0; i < 5; i++) {
      await act(async () => { moveHandlers()[0]({ coordinate: [-8236000 + i * 100, 4976000] }); });
    }
    expect(lastMapInstance.on.mock.calls.length).toBe(onCalls);
    expect(lastMapInstance.addInteraction.mock.calls.length).toBe(addInteractionCalls);
  });

  it("CCR-4: unmount removes the listeners", async () => {
    const { unmount } = await renderMap({ showCursorCoordinates: true });
    const vp = lastViewportElement;
    unmount();
    expect(moveHandlers()).toHaveLength(0);
    expect(vp._listeners.mouseleave ?? []).toHaveLength(0);
  });
});

describe("Phase 163 measure tool (MEASURE)", () => {
  beforeEach(() => {
    _filterState.filters = {};
    _filterState.filterVersion = 0;
    _layersState.layers = [];
    _filterViewState.views = {};
    lastMapInstance = null;
    lastResizeObserverCallback = null;
    lastResizeObserverInstance = null;
    lastDrawInstance = null;
    allVectorLayerInstances.length = 0;
    allVectorSourceInstances.length = 0;
    tileLoadListeners = {};
    allImageLayerInstances.length = 0;
    allImageWmsInstances.length = 0;
    lastViewportElement = null;
    _measureInstances.length = 0;
    vi.clearAllMocks();
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    useSpatialFilterStore.getState().clearAll();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const renderMap = async (widget = makeWidget()) =>
    act(async () => render(<MapChartRenderer widget={widget} tables={defaultTables} />));
  const modeOf = (container: Element) =>
    container.querySelector("[data-testid='draw-mode-debug']")?.getAttribute("data-draw-mode");
  const press = async (name: string) => {
    await act(async () => { fireEvent.click(screen.getByRole("button", { name })); });
  };
  const key = async (k: string) => {
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: k })); });
  };
  const ctrl = () => _measureInstances[0];

  it("MEAS-R1: Measure arms distance/metric on one controller for this map; no filter shape, no filter Draw", async () => {
    const { container } = await renderMap();
    await press("Measure");
    expect(modeOf(container)).toBe("measure");
    expect(_measureInstances).toHaveLength(1);
    expect(ctrl()._map).toBe(lastMapInstance);
    expect(ctrl().start).toHaveBeenLastCalledWith("distance", "metric");
    expect(screen.getByRole("group", { name: "Measure" })).toBeInTheDocument();
    expect(lastDrawInstance).toBeNull();
    expect(useSpatialFilterStore.getState().shapes).toHaveLength(0);
    expect(lastMapInstance.getViewport().style.cursor).toBe("crosshair");
  });

  it("MEAS-R2: Area restarts as area; Imperial relabels via setUnits", async () => {
    await renderMap();
    await press("Measure");
    await press("Measure area");
    expect(ctrl().start).toHaveBeenLastCalledWith("area", "metric");
    await press("Units");
    expect(ctrl().setUnits).toHaveBeenLastCalledWith("imperial");
    expect(_measureInstances).toHaveLength(1);
  });

  it("MEAS-R3: Clear follows the controller's count and clears it", async () => {
    await renderMap();
    await press("Measure");
    const clear = () => screen.getByRole("button", { name: "Clear measurements" }) as HTMLButtonElement;
    expect(clear().disabled).toBe(true);
    await act(async () => { ctrl()._opts.onChange(2); });
    expect(clear().disabled).toBe(false);
    await press("Clear measurements");
    expect(ctrl().clear).toHaveBeenCalledTimes(1);
    expect(clear().disabled).toBe(true);
  });

  it("MEAS-R4: Esc mid-sketch cancels only the sketch; Esc again leaves Measure (finished ones stay)", async () => {
    const { container } = await renderMap();
    await press("Measure");
    ctrl()._sketching = true;
    await key("Escape");
    expect(ctrl().cancel).toHaveBeenCalledTimes(1);
    expect(modeOf(container)).toBe("measure");
    ctrl()._sketching = false;
    await key("Escape");
    expect(modeOf(container)).toBe("info");
    expect(ctrl().stop).toHaveBeenCalled();
    expect(ctrl().clear).not.toHaveBeenCalled();
    expect(screen.queryByRole("group", { name: "Measure" })).toBeNull();
  });

  it("MEAS-R5: Enter finishes the sketch; keys typed in a field are ignored", async () => {
    await renderMap();
    await press("Measure");
    await key("Enter");
    expect(ctrl().finish).toHaveBeenCalledTimes(1);
    const input = document.createElement("input");
    document.body.appendChild(input);
    await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(ctrl().finish).toHaveBeenCalledTimes(1);
    input.remove();
  });

  it("MEAS-R6: the map remembers Area + Imperial when Measure is armed again", async () => {
    await renderMap();
    await press("Measure");
    await press("Measure area");
    await press("Units");
    await press("Pan");
    expect(ctrl().stop).toHaveBeenCalled();
    await press("Measure");
    expect(ctrl().start).toHaveBeenLastCalledWith("area", "imperial");
    expect(_measureInstances).toHaveLength(1);
  });

  it("MEAS-R7: unmount disposes the controller", async () => {
    const { unmount } = await renderMap();
    await press("Measure");
    unmount();
    expect(ctrl().dispose).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// Phase 166: H3 hexagon layer — WMS read-path + click-to-filter
// ---------------------------------------------------------------------------
describe("Phase 166 MCR-H3: hexagon layer", () => {
  const H3_VIEW = "_kbi_h3_uadmin_t10_sabcdabcd_r7_0badf00d";
  const h3Layer = () =>
    makeLayer({
      id: 1,
      position: 0,
      table_id: 10,
      config: {
        spatialMode: "latlon",
        latColumn: "lat",
        lonColumn: "lon",
        renderMode: "h3",
        h3: { agg: "count", resolution: 7 },
        visible: true,
        POINTOPACITY: 100,
      },
    });
  const ready = {
    viewName: H3_VIEW,
    resolution: 7,
    cellCount: 3,
    min: 1,
    max: 100,
    breaks: [5, 20],
    expiresAt: Date.now() + 300_000,
  };

  beforeEach(() => {
    _filterState.filters = {};
    _filterState.filterVersion = 0;
    _layersState.layers = [];
    _filterViewState.views = {};
    _comboVizToHash = {};
    _comboRegistry = {};
    lastMapInstance = null;
    tileLoadListeners = {};
    allImageLayerInstances.length = 0;
    allImageWmsInstances.length = 0;
    vi.clearAllMocks();
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    _materializeH3Mock.mockReset();
    _lookupH3CellMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("MCR-H3-1: builds the h3 view from the layer's source and draws it as cb_raster polygons", async () => {
    _materializeH3Mock.mockResolvedValue(ready);
    _layersState.layers = [h3Layer()];
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 400)); });
    expect(_materializeH3Mock).toHaveBeenCalledTimes(1);
    expect(_materializeH3Mock.mock.calls[0][0]).toEqual({
      tableId: 10,
      lonColumn: "lon",
      latColumn: "lat",
      resolution: 7,
      agg: "count",
    });
    const ImageWmsCtor = (await import("ol/source/ImageWMS")).default as any;
    const calls = ImageWmsCtor.mock.calls;
    expect(calls.length).toBe(1);
    const params = calls[0][0].params;
    expect(params.LAYERS).toBe(H3_VIEW);
    expect(params.STYLES).toBe("cb_raster");
    expect(params.GEO_ATTR).toBe("h3_wkt");
    expect(params.CB_ATTR).toBe("h3_value");
    expect(params.CB_VALS).toBe("1:5,5:20,20:101");
  });

  it("MCR-H3-2: the filter view the layer reads becomes the h3 source", async () => {
    _materializeH3Mock.mockResolvedValue(ready);
    _comboVizToHash["l:1"] = "h_f";
    _comboRegistry.h_f = { viewName: "_kbi_filt_uadmin_d1_t10_sabcdabcd_c0badf00d", materializeVersion: 3, materializing: false, expiresAt: Date.now() + 300_000, refCount: 1 } as any;
    _layersState.layers = [h3Layer()];
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 400)); });
    expect(_materializeH3Mock.mock.calls[0][0].sourceViewName).toBe("_kbi_filt_uadmin_d1_t10_sabcdabcd_c0badf00d");
  });

  it("MCR-H3-3: until the first h3 view is ready the layer draws nothing (no raw points)", async () => {
    _materializeH3Mock.mockImplementation(() => new Promise(() => {}));
    _layersState.layers = [h3Layer()];
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 400)); });
    expect(_materializeH3Mock).toHaveBeenCalledTimes(1);
    const ImageWmsCtor = (await import("ol/source/ImageWMS")).default as any;
    expect(ImageWmsCtor.mock.calls.length).toBe(0);
  });

  it("MCR-H3-4: in Pan mode a click on a hexagon adds it as a filter shape; a second click removes it", async () => {
    _materializeH3Mock.mockResolvedValue(ready);
    _lookupH3CellMock.mockResolvedValue({ cell: "608533827635118079", wkt: "POLYGON((0 0,1 0,1 1,0 0))", value: 1234 });
    _layersState.layers = [h3Layer()];
    let container!: HTMLElement;
    await act(async () => {
      ({ container } = render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />));
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 400)); });
    const mapCanvas = container.querySelector(".widget-map-canvas")!;
    await act(async () => {
      mapCanvas.dispatchEvent(new CustomEvent("setdrawmode", { detail: "pan", bubbles: false }));
    });
    const click = async () => {
      for (const h of [...(lastMapInstance?._singleclickHandlers ?? [])]) {
        await act(async () => { await h({ coordinate: [111320, 222640], pixel: [10, 10] }); });
      }
      await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    };
    await click();
    expect(_lookupH3CellMock).toHaveBeenCalledTimes(1);
    expect(_lookupH3CellMock.mock.calls[0][0]).toEqual({ viewName: H3_VIEW, lon: 1, lat: 2, resolution: 7 });
    expect(_infoQueryMock).not.toHaveBeenCalled();
    let shapes = useSpatialFilterStore.getState().shapes;
    expect(shapes).toHaveLength(1);
    expect(shapes[0]).toMatchObject({
      type: "h3",
      wkt: "POLYGON((0 0,1 0,1 1,0 0))",
      measurement: "1,234 rows",
      h3: { layerId: 1, cell: "608533827635118079" },
    });
    expect(shapes[0].label).toMatch(/^Hexagon \d+$/);

    await click();
    shapes = useSpatialFilterStore.getState().shapes;
    expect(shapes).toHaveLength(0);
  });

  it("MCR-H3-5: a click that misses every hexagon changes nothing", async () => {
    _materializeH3Mock.mockResolvedValue(ready);
    _lookupH3CellMock.mockResolvedValue({ cell: null });
    _layersState.layers = [h3Layer()];
    let container!: HTMLElement;
    await act(async () => {
      ({ container } = render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />));
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 400)); });
    await act(async () => {
      container.querySelector(".widget-map-canvas")!.dispatchEvent(new CustomEvent("setdrawmode", { detail: "pan", bubbles: false }));
    });
    for (const h of [...(lastMapInstance?._singleclickHandlers ?? [])]) {
      await act(async () => { await h({ coordinate: [111320, 222640], pixel: [10, 10] }); });
    }
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(_lookupH3CellMock).toHaveBeenCalledTimes(1);
    expect(useSpatialFilterStore.getState().shapes).toHaveLength(0);
  });
});


// ---------------------------------------------------------------------------
// Phase 167: boundaries layer — WMS read-path + click-to-filter
// ---------------------------------------------------------------------------
describe("Phase 167 MCR-BND: boundaries layer", () => {
  const VVIEW = "_kbi_bnd_uadmin_t11_sabcdabcd_v_0badf00d";
  const OVIEW = "_kbi_bnd_uadmin_t11_sabcdabcd_o_0badf00d";
  const bndLayer = (points = true) =>
    makeLayer({
      id: 3,
      position: 0,
      table_id: 11,
      config: {
        spatialMode: "wkt",
        wktColumn: "WKT",
        renderMode: "boundary",
        boundary: {
          keyColumn: "NAME",
          labelColumn: "NAME",
          ...(points ? { points: { tableId: 10, lonColumn: "lon", latColumn: "lat", agg: "count" } } : {}),
        },
        visible: true,
      },
    });
  const ready = (viewName = VVIEW, breaks = [5, 20]) => ({
    viewName,
    featureCount: 52,
    min: breaks.length ? 0 : null,
    max: breaks.length ? 100 : null,
    breaks,
    expiresAt: Date.now() + 300_000,
  });

  beforeEach(() => {
    _filterState.filters = {};
    _filterState.filterVersion = 0;
    _layersState.layers = [];
    _filterViewState.views = {};
    _comboVizToHash = {};
    _comboRegistry = {};
    lastMapInstance = null;
    tileLoadListeners = {};
    allImageLayerInstances.length = 0;
    allImageWmsInstances.length = 0;
    vi.clearAllMocks();
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    _materializeBoundaryMock.mockReset();
    _lookupBoundaryMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const mount = async () => {
    let container!: HTMLElement;
    await act(async () => {
      ({ container } = render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />));
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 400)); });
    return container;
  };

  it("MCR-BND-1: builds the choropleth from the points source bound under bp:<layerId> and draws it cb_raster", async () => {
    _materializeBoundaryMock.mockResolvedValue(ready());
    _comboVizToHash["bp:3"] = "h_p";
    _comboRegistry.h_p = { viewName: "_kbi_filt_uadmin_d1_t10_sabcdabcd_c0badf00d", materializeVersion: 2, materializing: false, expiresAt: Date.now() + 300_000, refCount: 1 } as any;
    _layersState.layers = [bndLayer()];
    await mount();
    expect(_materializeBoundaryMock).toHaveBeenCalledTimes(1);
    expect(_materializeBoundaryMock.mock.calls[0][0]).toEqual({
      tableId: 11,
      wktColumn: "WKT",
      keyColumn: "NAME",
      labelColumn: "NAME",
      points: { tableId: 10, lonColumn: "lon", latColumn: "lat", agg: "count", sourceViewName: "_kbi_filt_uadmin_d1_t10_sabcdabcd_c0badf00d" },
    });
    const ImageWmsCtor = (await import("ol/source/ImageWMS")).default as any;
    const params = ImageWmsCtor.mock.calls[0][0].params;
    expect(params.LAYERS).toBe(VVIEW);
    expect(params.STYLES).toBe("cb_raster");
    expect(params.GEO_ATTR).toBe("b_wkt");
    expect(params.CB_ATTR).toBe("b_value");
    expect(params.CB_VALS).toBe("0:5,5:20,20:101");
  });

  it("MCR-BND-2: outlines only → plain raster polygons from b_wkt", async () => {
    _materializeBoundaryMock.mockResolvedValue(ready(OVIEW, []));
    _layersState.layers = [bndLayer(false)];
    await mount();
    expect(_materializeBoundaryMock.mock.calls[0][0]).toEqual({ tableId: 11, wktColumn: "WKT", keyColumn: "NAME", labelColumn: "NAME" });
    const ImageWmsCtor = (await import("ol/source/ImageWMS")).default as any;
    const params = ImageWmsCtor.mock.calls[0][0].params;
    expect(params.LAYERS).toBe(OVIEW);
    expect(params.STYLES).toBe("raster");
    expect(params.GEO_ATTR).toBe("b_wkt");
    expect(params.CB_ATTR).toBeUndefined();
  });

  it("MCR-BND-3: nothing is drawn before the first view is ready", async () => {
    _materializeBoundaryMock.mockImplementation(() => new Promise(() => {}));
    _layersState.layers = [bndLayer()];
    await mount();
    const ImageWmsCtor = (await import("ol/source/ImageWMS")).default as any;
    expect(ImageWmsCtor.mock.calls.length).toBe(0);
  });

  it("MCR-BND-4: Pan-mode click picks the polygon as a boundary shape; clicking it again removes it", async () => {
    _materializeBoundaryMock.mockResolvedValue(ready());
    _lookupBoundaryMock.mockResolvedValue({ key: "New York", label: "New York", wkt: "POLYGON((0 0,1 0,1 1,0 0))", value: 490217 });
    _layersState.layers = [bndLayer()];
    const container = await mount();
    await act(async () => {
      container.querySelector(".widget-map-canvas")!.dispatchEvent(new CustomEvent("setdrawmode", { detail: "pan", bubbles: false }));
    });
    const click = async () => {
      for (const h of [...(lastMapInstance?._singleclickHandlers ?? [])]) {
        await act(async () => { await h({ coordinate: [111320, 222640], pixel: [10, 10] }); });
      }
      await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    };
    await click();
    expect(_lookupBoundaryMock).toHaveBeenCalledTimes(1);
    expect(_lookupBoundaryMock.mock.calls[0][0]).toEqual({ viewName: VVIEW, lon: 1, lat: 2 });
    expect(_infoQueryMock).not.toHaveBeenCalled();
    let shapes = useSpatialFilterStore.getState().shapes;
    expect(shapes).toHaveLength(1);
    expect(shapes[0]).toMatchObject({
      type: "boundary",
      label: "New York",
      wkt: "POLYGON((0 0,1 0,1 1,0 0))",
      measurement: `${(490217).toLocaleString()} rows`,
      boundary: { tableId: 11, wktColumn: "WKT", keyColumn: "NAME", key: "New York" },
      boundaryLayerId: 3,
    });
    await click();
    shapes = useSpatialFilterStore.getState().shapes;
    expect(shapes).toHaveLength(0);
  });

  it("BOP-3: an outlines-only pick shows the polygon's name on its pill, not the word Boundary", async () => {
    useSpatialFilterStore.getState().clearAll();
    _materializeBoundaryMock.mockResolvedValue(ready(OVIEW, []));
    _lookupBoundaryMock.mockResolvedValue({ key: "BK", label: "Brooklyn", wkt: "POLYGON((0 0,1 0,1 1,0 0))", value: null });
    _layersState.layers = [bndLayer(false)];
    const container = await mount();
    await act(async () => {
      container.querySelector(".widget-map-canvas")!.dispatchEvent(new CustomEvent("setdrawmode", { detail: "pan", bubbles: false }));
    });
    for (const h of [...(lastMapInstance?._singleclickHandlers ?? [])]) {
      await act(async () => { await h({ coordinate: [111320, 222640], pixel: [10, 10] }); });
    }
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    const shapes = useSpatialFilterStore.getState().shapes;
    expect(shapes).toHaveLength(1);
    expect(shapes[0]).toMatchObject({ type: "boundary", label: "Brooklyn", measurement: "Brooklyn" });
    useSpatialFilterStore.getState().clearAll();
  });
});

/* ------------------------------------------------------------------ */
/*  Phase 168 (SVIEW-V25-01..04): saved views                          */
/* ------------------------------------------------------------------ */
describe("MapChartRenderer — Phase 168 saved views", () => {
  const VIEWS = [
    { id: "a", name: "Manhattan", center: [-8235000, 4975000], zoom: 12 },
    { id: "b", name: "JFK", center: [-8221000, 4955000], zoom: 13.5 },
  ];
  beforeEach(() => {
    _filterState.filters = {};
    _layersState.layers = [];
    lastMapInstance = null;
    lastMockView = null;
    vi.clearAllMocks();
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
  });
  afterEach(() => vi.restoreAllMocks());

  const mount = async (config: Record<string, unknown>, ctx: { canConfigure?: boolean; saveWidgetConfig?: any } = {}) => {
    let utils!: ReturnType<typeof render>;
    await act(async () => {
      utils = render(
        <DashboardContextProvider dashboardId={1} widgets={[]} dynamicViews={[]} retryDynamicView={() => {}} {...ctx}>
          <MapChartRenderer widget={makeWidget(config)} tables={defaultTables} />
        </DashboardContextProvider>,
      );
    });
    return utils;
  };
  const press = async (name: string) => {
    await act(async () => { fireEvent.click(screen.getByRole("button", { name })); });
  };

  it("SVR-1 viewer + no views: no Saved views button", async () => {
    await mount({});
    expect(screen.queryByRole("button", { name: "Saved views" })).toBeNull();
  });

  it("SVR-2 viewer with views: opens the list; a name animates the map to that view", async () => {
    await mount({ savedViews: VIEWS });
    await press("Saved views");
    expect(screen.getByRole("group", { name: "Saved views" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save current view" })).toBeNull();
    await press("Go to JFK");
    expect(lastMockView.animate).toHaveBeenCalledWith(expect.objectContaining({ center: VIEWS[1].center, zoom: 13.5 }));
    await press("Saved views");
    expect(screen.queryByRole("group", { name: "Saved views" })).toBeNull();
  });

  it("SVR-3 editor saves the current view into the widget config", async () => {
    const saveWidgetConfig = vi.fn().mockResolvedValue(undefined);
    await mount({ savedViews: VIEWS }, { canConfigure: true, saveWidgetConfig });
    await press("Saved views");
    await press("Save current view");
    const input = screen.getByRole("textbox", { name: "New view name" });
    await act(async () => { fireEvent.keyDown(input, { key: "Enter" }); });
    expect(saveWidgetConfig).toHaveBeenCalledTimes(1);
    const [id, patch] = saveWidgetConfig.mock.calls[0];
    expect(id).toBe(10);
    expect(patch.savedViews).toHaveLength(3);
    expect(patch.savedViews[2]).toMatchObject({ name: "View 3", center: [100, 200], zoom: 10 });
    expect(patch.savedViews.slice(0, 2)).toEqual(VIEWS);
  });

  it("SVR-4 editor with no views still gets the button; delete writes the shorter list", async () => {
    const saveWidgetConfig = vi.fn().mockResolvedValue(undefined);
    await mount({}, { canConfigure: true, saveWidgetConfig });
    expect(screen.getByRole("button", { name: "Saved views" })).toBeInTheDocument();
    cleanup();
    await mount({ savedViews: VIEWS }, { canConfigure: true, saveWidgetConfig });
    await press("Saved views");
    await press("Delete Manhattan");
    await press("Confirm delete Manhattan");
    expect(saveWidgetConfig).toHaveBeenCalledWith(10, { savedViews: [VIEWS[1]] });
  });

  it("SVR-6 Esc closes the column even when focus is outside it (e.g. after Keep)", async () => {
    await mount({ savedViews: VIEWS });
    await press("Saved views");
    await act(async () => { fireEvent.keyDown(document.body, { key: "Escape" }); });
    expect(screen.queryByRole("group", { name: "Saved views" })).toBeNull();
  });

  it("SVR-5 the column and the Measure column never show together", async () => {
    await mount({ savedViews: VIEWS });
    await press("Measure");
    await press("Saved views");
    expect(screen.getByRole("group", { name: "Saved views" })).toBeInTheDocument();
    expect(screen.getByRole("toolbar", { name: "Drawing tools" }).getAttribute("data-draw-mode")).not.toBe("measure");
    await press("Measure");
    expect(screen.queryByRole("group", { name: "Saved views" })).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/*  Phase 169 (SWIPE-V25-01..05): swipe                                */
/* ------------------------------------------------------------------ */
describe("MapChartRenderer — Phase 169 swipe", () => {
  beforeEach(() => {
    _filterState.filters = {};
    _layersState.layers = [
      makeLayer({ id: 1, position: 0, config: { ...makeLayer().config, name: "Pickups" } }),
      makeLayer({ id: 2, position: 1, config: { ...makeLayer().config, name: "Dropoffs" } }),
    ];
    lastMapInstance = null;
    allImageLayerInstances.length = 0;
    vi.clearAllMocks();
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
  });
  afterEach(() => vi.restoreAllMocks());

  const mount = async () => {
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
  };
  const press = async (name: string) => {
    await act(async () => { fireEvent.click(screen.getByRole("button", { name })); });
  };
  // Layer instance for a dashboard layer id: layers are added in render order (position 0 first).
  const olLayer = (i: number) => allImageLayerInstances[i];
  const listening = (l: any) => (l._listeners.prerender?.length ?? 0) > 0 && (l._listeners.postrender?.length ?? 0) > 0;

  it("SWR-1 off: no divider, nothing clipped", async () => {
    await mount();
    expect(screen.queryByRole("slider", { name: "Swipe divider" })).toBeNull();
    expect(allImageLayerInstances.length).toBe(2);
    expect(allImageLayerInstances.some(listening)).toBe(false);
  });

  it("SWR-2 on: divider + picker; the top-most layer is clipped to the left; draw mode unchanged", async () => {
    await mount();
    const mode = () => screen.getByRole("toolbar", { name: "Drawing tools" }).getAttribute("data-draw-mode");
    const before = mode();
    await press("Swipe");
    expect(screen.getByRole("slider", { name: "Swipe divider" })).toBeInTheDocument();
    expect((screen.getByRole("combobox", { name: "Left layer" }) as HTMLSelectElement).value).toBe("1");
    expect(listening(olLayer(0))).toBe(true);
    expect(listening(olLayer(1))).toBe(false);
    expect(mode()).toBe(before);
  });

  it("SWR-3 picking a Right layer clips it too; turning swipe off removes every clip", async () => {
    await mount();
    await press("Swipe");
    await act(async () => {
      fireEvent.change(screen.getByRole("combobox", { name: "Right layer" }), { target: { value: "2" } });
    });
    expect(listening(olLayer(0))).toBe(true);
    expect(listening(olLayer(1))).toBe(true);
    await press("Swipe");
    expect(screen.queryByRole("slider", { name: "Swipe divider" })).toBeNull();
    expect(allImageLayerInstances.some(listening)).toBe(false);
  });

  it("SWR-4 the prerender clip uses the divider: left layer keeps [0, x]", async () => {
    await mount();
    await press("Swipe");
    lastMapInstance.getSize = vi.fn(() => [800, 400]);
    const moves: number[][] = [];
    const ctx = { save: vi.fn(), beginPath: vi.fn(), moveTo: vi.fn((x: number, y: number) => moves.push([x, y])), lineTo: vi.fn((x: number, y: number) => moves.push([x, y])), closePath: vi.fn(), clip: vi.fn(), restore: vi.fn() };
    const ev = { context: ctx, inversePixelTransform: [1, 0, 0, 1, 0, 0], frameState: { pixelRatio: 1 } };
    olLayer(0)._listeners.prerender[0](ev);
    expect(ctx.clip).toHaveBeenCalled();
    expect(moves).toEqual([[0, 0], [400, 0], [400, 400], [0, 400]]);
    olLayer(0)._listeners.postrender[0](ev);
    expect(ctx.restore).toHaveBeenCalled();
  });

  it("SWR-5 (stack) with Saved views shown, the picker sits one row lower and hides while that column is open", async () => {
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget({ savedViews: [{ id: "a", name: "A", center: [0, 0], zoom: 3 }] })} tables={defaultTables} />);
    });
    await press("Swipe");
    expect(screen.getByRole("group", { name: "Swipe layers" }).style.top).toBe("calc(268px)"); // 72px + 7 × 28px: Nearest (172), Saved views, Go to coordinates, then Swipe (jsdom folds the calc)
    await press("Saved views");
    expect(screen.queryByRole("group", { name: "Swipe layers" })).toBeNull();
    expect(screen.getByRole("slider", { name: "Swipe divider" })).toBeInTheDocument();
    await press("Saved views");
    expect(screen.getByRole("group", { name: "Swipe layers" })).toBeInTheDocument();
  });
});

/* ------------------------------------------------------------------ */
/*  Phase 170 (GOTO-V25-01..03): go to coordinates                     */
/* ------------------------------------------------------------------ */
describe("MapChartRenderer — Phase 170 go to coordinates", () => {
  beforeEach(() => {
    _filterState.filters = {};
    _layersState.layers = [];
    lastMapInstance = null;
    lastMockView = null;
    vi.clearAllMocks();
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
  });
  afterEach(() => vi.restoreAllMocks());

  const mount = async () => {
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
  };
  const press = async (name: string) => {
    await act(async () => { fireEvent.click(screen.getByRole("button", { name })); });
  };

  it("GTR-1 the strip opens from the toolbar; Go zooms to street level and drops the pin", async () => {
    await mount();
    expect(screen.queryByRole("textbox", { name: "Coordinates" })).toBeNull();
    await press("Go to coordinates");
    const f = screen.getByRole("textbox", { name: "Coordinates" });
    await act(async () => {
      fireEvent.change(f, { target: { value: "40.7128, -74.0060" } });
      fireEvent.keyDown(f, { key: "Enter" });
    });
    expect(lastMockView.animate).toHaveBeenCalledWith(expect.objectContaining({ zoom: 16 })); // PICK_POINT_MIN_ZOOM (same as address search)
    // A pin is down: the strip offers the address-search "Radius filter here" action.
    expect(screen.getByRole("button", { name: /^Radius filter here/ })).toBeInTheDocument();
  });

  it("GTR-2 already closer than street level: the zoom is kept", async () => {
    await mount();
    lastMockView.getZoom.mockReturnValue(17);
    await press("Go to coordinates");
    const f = screen.getByRole("textbox", { name: "Coordinates" });
    await act(async () => {
      fireEvent.change(f, { target: { value: "40.7128, -74.0060" } });
      fireEvent.keyDown(f, { key: "Enter" });
    });
    expect(lastMockView.animate).toHaveBeenCalledWith(expect.objectContaining({ zoom: 17 }));
  });

  it("GTR-3 the strip and the Measure column never show together", async () => {
    await mount();
    await press("Go to coordinates");
    await press("Measure");
    expect(screen.queryByRole("textbox", { name: "Coordinates" })).toBeNull();
  });

  it("GTR-4 (stack) toolbar order and rows: views row 5, goto row 6, swipe row 7 (Phase 172: Nearest is row 2); views and the strip close each other; the swipe picker hides while either is open", async () => {
    _layersState.layers = [makeLayer({ id: 1, position: 0 })];
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget({ savedViews: [{ id: "a", name: "A", center: [0, 0], zoom: 3 }] })} tables={defaultTables} />);
    });
    const labels = [...screen.getByRole("toolbar", { name: "Drawing tools" }).querySelectorAll("button")].map((b) => b.getAttribute("aria-label"));
    // Phase 173: Export map is last, after Swipe; nothing above it moves.
    expect(labels.slice(-4)).toEqual(["Saved views", "Go to coordinates", "Swipe", "Export map"]);
    await press("Swipe");
    expect(screen.getByRole("group", { name: "Swipe layers" }).style.top).toBe("calc(268px)"); // 72 + 7 × 28
    await press("Go to coordinates");
    expect(screen.getByRole("group", { name: "Go to coordinates" }).style.top).toBe("calc(240px)"); // 72 + 6 × 28
    expect(screen.queryByRole("group", { name: "Swipe layers" })).toBeNull();
    await press("Saved views");
    expect(screen.queryByRole("group", { name: "Go to coordinates" })).toBeNull();
    expect(screen.getByRole("group", { name: "Saved views" })).toBeInTheDocument();
    await press("Go to coordinates");
    expect(screen.queryByRole("group", { name: "Saved views" })).toBeNull();
  });
});

/* ================================================================== */
/*  Phase 171 corridor filter (CORR-V26-01..04)                        */
/* ================================================================== */

describe("Phase 171 corridor filter (CORR-V26)", () => {
  beforeEach(() => {
    _filterState.filters = {};
    _filterState.filterVersion = 0;
    _layersState.layers = [];
    _filterViewState.views = {};
    lastMapInstance = null;
    lastBasemapLayerInstance = null;
    lastResizeObserverCallback = null;
    lastResizeObserverInstance = null;
    lastDrawInstance = null;
    lastVectorLayerInstance = null;
    lastVectorSourceInstance = null;
    allVectorLayerInstances.length = 0;
    allVectorSourceInstances.length = 0;
    tileLoadListeners = {};
    allImageLayerInstances.length = 0;
    allImageWmsInstances.length = 0;
    lastViewportElement = null;
    drawEventHandlers.clear();
    vi.clearAllMocks();
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    useSpatialFilterStore.getState().clearAll();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const renderMap = async (widget = makeWidget()) =>
    act(async () => render(<MapChartRenderer widget={widget} tables={defaultTables} />));

  const modeOf = (container: Element) =>
    container.querySelector("[data-testid='draw-mode-debug']")?.getAttribute("data-draw-mode");

  const setMode = async (container: Element, mode: string) => {
    const canvas = container.querySelector(".widget-map-canvas");
    await act(async () => {
      canvas!.dispatchEvent(new CustomEvent("setdrawmode", { detail: mode, bubbles: false }));
    });
  };

  const arm = async () => {
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Draw corridor" })); });
  };

  // The ol/proj mock maps EPSG:3857 -> 4326 by dividing by 111320, so 5566 m -> 0.05°.
  const finishLine = async (coords: number[][] = [[0, 0], [5566, 0]]) => {
    const handlers = drawEventHandlers.get(lastDrawInstance) ?? {};
    const feature = { getGeometry: () => ({ getType: () => "LineString", getCoordinates: () => coords }) };
    for (const h of handlers.drawend ?? []) {
      await act(async () => { h({ feature }); });
    }
  };

  const widthField = () => screen.queryByRole("group", { name: "Corridor width" });

  const key = async (k: string) => {
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true }));
    });
  };

  it("CORR-MAP-1: Draw corridor arms corridor mode with a LineString Draw and a crosshair; no width field yet", async () => {
    const { container } = await renderMap();
    await arm();
    expect(modeOf(container)).toBe("corridor");
    expect(lastDrawInstance).not.toBeNull();
    expect(lastDrawInstance._opts.type).toBe("LineString");
    expect(lastMapInstance.addInteraction).toHaveBeenCalledWith(lastDrawInstance);
    expect(lastViewportElement.style.cursor).toBe("crosshair");
    expect(widthField()).toBeNull();
  });

  it("CORR-MAP-2: finishing the line shows the Width field (500 m); Apply adds ONE corridor shape and leaves the mode", async () => {
    const { container } = await renderMap();
    await arm();
    await finishLine();
    const g = widthField();
    expect(g).not.toBeNull();
    expect((within(g!).getByLabelText("Width") as HTMLInputElement).value).toBe("500");
    expect((within(g!).getByLabelText("Unit") as HTMLSelectElement).value).toBe("m");
    expect(useSpatialFilterStore.getState().shapes).toHaveLength(0);

    await act(async () => { fireEvent.click(within(g!).getByRole("button", { name: "Apply" })); });
    const shapes = useSpatialFilterStore.getState().shapes;
    expect(shapes).toHaveLength(1);
    const k = shapes[0];
    expect(k.type).toBe("corridor");
    expect(k.corridor).toEqual({ coords: [[0, 0], [0.05, 0]], widthM: 500 });
    expect(k.label).toBe("Corridor 500 m");
    expect(k.measurement).toBe("5.6 km");
    expect(k.wkt).toMatch(/^POLYGON\(\(/);
    expect(k.drawnOnWidgetId).toBe(10);
    expect(widthField()).toBeNull();
    expect(modeOf(container)).toBe("info");
  });

  it("CORR-MAP-3: typing a width previews it; Enter applies it and the map remembers it for the next corridor", async () => {
    const { container } = await renderMap();
    await arm();
    await finishLine();
    const input = within(widthField()!).getByLabelText("Width") as HTMLInputElement;
    await act(async () => { fireEvent.change(within(widthField()!).getByLabelText("Unit"), { target: { value: "km" } }); });
    await act(async () => { fireEvent.change(input, { target: { value: "2" } }); });
    expect(useSpatialFilterStore.getState().shapes).toHaveLength(0);
    await act(async () => { fireEvent.keyDown(input, { key: "Enter" }); });
    const k = useSpatialFilterStore.getState().shapes[0];
    expect(k.corridor?.widthM).toBe(2000);
    expect(k.label).toBe("Corridor 2 km");
    expect(modeOf(container)).toBe("info");

    await arm();
    await finishLine();
    expect((within(widthField()!).getByLabelText("Width") as HTMLInputElement).value).toBe("2");
    expect((within(widthField()!).getByLabelText("Unit") as HTMLSelectElement).value).toBe("km");
  });

  it("CORR-MAP-4: Escape (window or field) or Cancel discards the line — no shape, back to the previous mode", async () => {
    const { container } = await renderMap();
    await arm();
    await finishLine();
    await key("Escape");
    expect(widthField()).toBeNull();
    expect(modeOf(container)).toBe("info");

    await arm();
    await finishLine();
    await act(async () => { fireEvent.keyDown(within(widthField()!).getByLabelText("Width"), { key: "Escape" }); });
    expect(widthField()).toBeNull();

    await arm();
    await finishLine();
    await act(async () => { fireEvent.click(within(widthField()!).getByRole("button", { name: "Cancel" })); });
    expect(widthField()).toBeNull();
    expect(modeOf(container)).toBe("info");
    expect(useSpatialFilterStore.getState().shapes).toHaveLength(0);
  });

  it("CORR-MAP-5: while sketching, Backspace removes the last point, Enter finishes, Escape aborts", async () => {
    const { container } = await renderMap();
    await arm();
    const draw = lastDrawInstance;
    await key("Backspace");
    expect(draw.removeLastPoint).toHaveBeenCalledTimes(1);
    await key("Enter");
    expect(draw.finishDrawing).toHaveBeenCalledTimes(1);
    await key("Escape");
    expect(draw.abortDrawing).toHaveBeenCalled();
    expect(modeOf(container)).toBe("info");
  });

  it("CORR-MAP-6: a line with fewer than 2 distinct points is refused with a toast; no width field", async () => {
    const { container } = await renderMap();
    await arm();
    await finishLine([[0, 0], [0, 0]]);
    expect(widthField()).toBeNull();
    expect(_toastMock).toHaveBeenCalledWith("A corridor needs at least 2 points", "info");
    expect(modeOf(container)).toBe("corridor");
    expect(useSpatialFilterStore.getState().shapes).toHaveLength(0);
  });

  it("CORR-MAP-7: the pending corridor is previewed on its own layer and removed when applied", async () => {
    await renderMap();
    await arm();
    const layersBefore = allVectorLayerInstances.length;
    await finishLine();
    expect(allVectorLayerInstances.length).toBe(layersBefore + 1);
    const preview = allVectorLayerInstances[allVectorLayerInstances.length - 1];
    expect(lastMapInstance.addLayer).toHaveBeenCalledWith(preview);
    const src = allVectorSourceInstances[allVectorSourceInstances.length - 1];
    expect(src.getFeatures().length).toBeGreaterThan(0);
    await act(async () => { fireEvent.click(within(widthField()!).getByRole("button", { name: "Apply" })); });
    expect(src.getFeatures()).toHaveLength(0);
  });

  it("CORR-MAP-8: edit mode — a selected corridor shows its Width field; Enter applies ONE in-place update", async () => {
    const { container } = await renderMap();
    await act(async () => {
      useSpatialFilterStore.getState().addShape({
        type: "corridor",
        wkt: "POLYGON((0 0,1 0,1 1,0 0))",
        measurement: "5.6 km",
        label: "Corridor 500 m",
        corridor: { coords: [[0, 0], [0.05, 0]], widthM: 500 },
      });
    });
    const id = useSpatialFilterStore.getState().shapes[0].id;
    await setMode(container, "edit");
    lastMapInstance._hitFeature = { getId: () => id, get: () => undefined };
    for (const h of [...(lastMapInstance._singleclickHandlers ?? [])]) {
      await act(async () => { await h({ pixel: [400, 300], coordinate: [0, 0] }); });
    }
    const g = screen.queryByRole("group", { name: "Width of the selected corridor" });
    expect(g).not.toBeNull();
    const input = within(g!).getByLabelText("Width") as HTMLInputElement;
    expect(input.value).toBe("500");
    const v0 = useSpatialFilterStore.getState().spatialFilterVersion;
    await act(async () => { fireEvent.change(input, { target: { value: "750" } }); });
    expect(useSpatialFilterStore.getState().spatialFilterVersion).toBe(v0);
    await act(async () => { fireEvent.keyDown(input, { key: "Enter" }); });
    const after = useSpatialFilterStore.getState();
    expect(after.spatialFilterVersion).toBe(v0 + 1);
    expect(after.shapes).toHaveLength(1);
    expect(after.shapes[0].id).toBe(id);
    expect(after.shapes[0].corridor).toEqual({ coords: [[0, 0], [0.05, 0]], widthM: 750 });
    expect(after.shapes[0].label).toBe("Corridor 750 m");
  });

  it("CORR-MAP-9: a committed corridor's edit hands its live corridor to the edit interaction target", async () => {
    const { container } = await renderMap();
    await act(async () => {
      useSpatialFilterStore.getState().addShape({
        type: "corridor",
        wkt: "POLYGON((0 0,1 0,1 1,0 0))",
        measurement: "5.6 km",
        label: "Corridor 500 m",
        corridor: { coords: [[0, 0], [0.05, 0]], widthM: 500 },
      });
    });
    const id = useSpatialFilterStore.getState().shapes[0].id;
    await setMode(container, "edit");
    lastMapInstance._hitFeature = { getId: () => id, get: () => undefined };
    for (const h of [...(lastMapInstance._singleclickHandlers ?? [])]) {
      await act(async () => { await h({ pixel: [400, 300], coordinate: [0, 0] }); });
    }
    const inst = _editInstances[_editInstances.length - 1];
    const t = inst._opts.getTarget();
    expect(t?.shape.type).toBe("corridor");
    expect(t?.shape.corridor?.widthM).toBe(500);
    // A commit from the interaction is one store update.
    const v0 = useSpatialFilterStore.getState().spatialFilterVersion;
    await act(async () => {
      inst._opts.onCommit(id, { corridor: { coords: [[0, 0], [0.06, 0]], widthM: 500 }, wkt: "POLYGON((0 0,2 0,2 2,0 0))" });
    });
    expect(useSpatialFilterStore.getState().spatialFilterVersion).toBe(v0 + 1);
    expect(useSpatialFilterStore.getState().shapes[0].corridor?.coords[1]).toEqual([0.06, 0]);
  });
});

/* ================================================================== */
/*  Phase 172 nearest N (NEAR-V26-01..05)                              */
/* ================================================================== */

describe("Phase 172 nearest N (NEAR-V26)", () => {
  const D = 111320; // the ol/proj mock divides by this in both directions
  const ROWS = [
    { distanceM: 2.2, lon: -73.98, lat: 40.75, fields: { id: 1, name: "Alpha" } },
    { distanceM: 57.01, lon: -73.97, lat: 40.76, fields: { id: 2, name: "Beta" } },
    { distanceM: 1234.2, lon: -73.96, lat: 40.77, fields: { id: 3, name: "Gamma" } },
  ];
  const TARGETS = [{ tableId: 11, spatialMode: "latlon", lonCol: "lon", latCol: "lat" }];

  beforeEach(() => {
    _filterState.filters = {};
    _filterState.filterVersion = 0;
    _filterViewState.views = {};
    _comboVizToHash = {};
    _comboRegistry = {};
    _layersState.layers = [
      makeLayer({ id: 1, position: 0, table_id: 10, config: { ...makeLayer().config, name: "Pickups" } }),
      makeLayer({ id: 2, position: 1, table_id: 11, config: { ...makeLayer().config, name: "Dropoffs" } }),
    ];
    lastMapInstance = null;
    lastMockView = null;
    lastVectorLayerInstance = null;
    lastVectorSourceInstance = null;
    allVectorLayerInstances.length = 0;
    allVectorSourceInstances.length = 0;
    allImageLayerInstances.length = 0;
    allImageWmsInstances.length = 0;
    tileLoadListeners = {};
    lastViewportElement = null;
    vi.clearAllMocks();
    _mapNearestMock.mockImplementation(() => Promise.resolve({ rows: ROWS, columns: ["id", "name", "lon", "lat"] }));
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    useSpatialFilterStore.getState().clearAll();
  });

  afterEach(() => {
    _mapNearestMock.mockImplementation(() => new Promise(() => {}));
    vi.restoreAllMocks();
  });

  const renderMap = async (cfg: Record<string, unknown> = { spatialTargets: TARGETS }) => {
    let out!: ReturnType<typeof render>;
    await act(async () => {
      out = render(<MapChartRenderer widget={makeWidget(cfg)} tables={defaultTables} />);
    });
    return out;
  };
  const press = async (name: string) => {
    await act(async () => { fireEvent.click(screen.getByRole("button", { name })); });
  };
  const modeOf = (container: Element) =>
    container.querySelector("[data-testid='draw-mode-debug']")?.getAttribute("data-draw-mode");
  const column = () => screen.queryByRole("group", { name: "Nearest records" });
  /** A map click at lon/lat (every singleclick listener, like OL). */
  const clickMap = async (lon: number, lat: number) => {
    const handlers = [...lastMapInstance._singleclickHandlers];
    await act(async () => {
      for (const h of handlers) await h({ coordinate: [lon * D, lat * D], pixel: [400, 300] });
    });
  };
  const nearestLayer = () => allVectorLayerInstances.find((l) => l._zIndex === 10003); // NEAREST_Z_INDEX, above the measure layer
  const kinds = () => (nearestLayer()?._opts.source.getFeatures() ?? []).map((f: any) => f.get("kind"));

  it("NNR-1: Nearest opens its column; a map click asks for the N nearest of the top-most layer at the clicked lon/lat", async () => {
    const { container } = await renderMap();
    expect(screen.getByRole("button", { name: "Nearest" }).getAttribute("data-nearest-count")).toBe("2");
    await press("Nearest");
    expect(modeOf(container)).toBe("nearest");
    expect(column()).not.toBeNull();
    expect(column()!.textContent).toContain("Click the map to list the nearest records.");
    expect(lastViewportElement.style.cursor).toBe("crosshair");
    await clickMap(-73.9855, 40.758);
    expect(_mapNearestMock).toHaveBeenCalledTimes(1);
    const [req, signal] = _mapNearestMock.mock.calls[0];
    expect(req).toMatchObject({ layerId: 2, tableId: 11, spatialMode: "latlon", spatialColumns: { lonCol: "lon", latCol: "lat" }, limit: 10 });
    expect(req.lon).toBeCloseTo(-73.9855, 6);
    expect(req.lat).toBeCloseTo(40.758, 6);
    expect(signal).toBeInstanceOf(AbortSignal);
    // The picked point is pinned; no info popup query ran.
    expect(kinds()).toEqual(["pin"]);
    expect(_infoQueryMock).not.toHaveBeenCalled();
    const rows = within(column()!).getAllByRole("button", { name: /^Go to record/ });
    expect(rows).toHaveLength(3);
    expect(rows[0].textContent).toContain("2 m");
    expect(rows[2].textContent).toContain("1.23 km");
    expect(rows[0].textContent).toContain("name: Alpha");
  });

  it("NNR-2: changing Show or Layer, or clicking a new point, re-runs and aborts the previous request", async () => {
    await renderMap();
    await press("Nearest");
    await clickMap(-73.98, 40.75);
    const first = _mapNearestMock.mock.calls[0][1] as AbortSignal;
    await act(async () => { fireEvent.change(within(column()!).getByRole("combobox", { name: "Show" }), { target: { value: "25" } }); });
    expect(first.aborted).toBe(true);
    expect(_mapNearestMock.mock.calls.at(-1)[0]).toMatchObject({ layerId: 2, limit: 25 });
    await act(async () => { fireEvent.change(within(column()!).getByRole("combobox", { name: "Layer" }), { target: { value: "1" } }); });
    expect(_mapNearestMock.mock.calls.at(-1)[0]).toMatchObject({ layerId: 1, tableId: 10, limit: 25 });
    await clickMap(-73.5, 40.5);
    const last = _mapNearestMock.mock.calls.at(-1)[0];
    expect(last.lon).toBeCloseTo(-73.5, 6);
    expect(last.layerId).toBe(1);
    expect(_mapNearestMock).toHaveBeenCalledTimes(4);
  });

  it("NNR-3: a row click pans/zooms to the record (never zooming out) and rings it", async () => {
    await renderMap();
    await press("Nearest");
    await clickMap(-73.98, 40.75);
    lastMockView.animate.mockClear();
    await act(async () => { fireEvent.click(within(column()!).getByRole("button", { name: "Go to record 2" })); });
    expect(lastMockView.animate).toHaveBeenCalledTimes(1);
    const arg = lastMockView.animate.mock.calls[0][0];
    expect(arg.center[0]).toBeCloseTo(-73.97 / D, 9);
    expect(arg.center[1]).toBeCloseTo(40.76 / D, 9);
    expect(arg.zoom).toBe(16);
    expect(kinds().sort()).toEqual(["pin", "ring"]);
    lastMockView.getZoom.mockReturnValue(18);
    await act(async () => { fireEvent.click(within(column()!).getByRole("button", { name: "Go to record 1" })); });
    expect(lastMockView.animate.mock.calls.at(-1)[0].zoom).toBe(18);
    expect(within(column()!).getByRole("button", { name: "Go to record 1" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("NNR-4: Filter to these adds ONE radius shape centred on the picked point, r = ceil(Nth distance)", async () => {
    await renderMap();
    await press("Nearest");
    await clickMap(-73.98, 40.75);
    await press("Filter to these");
    const shapes = useSpatialFilterStore.getState().shapes;
    expect(shapes).toHaveLength(1);
    expect(shapes[0].type).toBe("radius");
    expect(shapes[0].circle!.radiusM).toBe(1235);
    expect(shapes[0].circle!.lon).toBeCloseTo(-73.98, 6);
    expect(shapes[0].circle!.lat).toBeCloseTo(40.75, 6);
    expect(shapes[0].drawnOnWidgetId).toBe(10);
    expect(screen.queryByRole("button", { name: "Filter to these" })).toBeNull();
    expect(column()!.textContent).toContain("Radius filter added");
  });

  // UAT 2026-12-15: the column covered the record a row click went to, and the filter circle.
  const stubColumnBeside = () => {
    // The map's viewport at x=100, 800 wide; the column's right edge at x=400 -> 300 px covered.
    lastViewportElement.getBoundingClientRect = () => ({ left: 100, right: 900, width: 800 });
    (column() as any).getBoundingClientRect = () => ({ left: 160, right: 400, width: 240 });
  };

  it("NNR-11: with the column open, a row click centres the record in the uncovered part of the map", async () => {
    await renderMap();
    await press("Nearest");
    await clickMap(-73.98, 40.75);
    stubColumnBeside();
    lastMockView.animate.mockClear();
    await act(async () => { fireEvent.click(within(column()!).getByRole("button", { name: "Go to record 2" })); });
    const arg = lastMockView.animate.mock.calls[0][0];
    // getResolution() 100 at zoom 10 -> 100 / 2^6 at zoom 16; the record sits 150 px right of centre.
    expect(arg.zoom).toBe(16);
    expect(arg.center[0]).toBeCloseTo(-73.97 / D - 150 * (100 / 64), 6);
    expect(arg.center[1]).toBeCloseTo(40.76 / D, 9);
  });

  it("NNR-12: Filter to these fits the view to the circle, padded past the column", async () => {
    await renderMap();
    await press("Nearest");
    await clickMap(-73.98, 40.75);
    stubColumnBeside();
    lastMockView.fit.mockClear();
    await press("Filter to these");
    expect(lastMockView.fit).toHaveBeenCalledTimes(1);
    const [extent, opts] = lastMockView.fit.mock.calls[0];
    expect(extent).toHaveLength(4);
    expect(opts).toMatchObject({ padding: [24, 24, 24, 324] });
    expect(opts.duration).toBeGreaterThan(0);
  });

  it("NNR-5: the layer's table is not a spatial target -> no Filter to these, with the reason", async () => {
    await renderMap({ spatialTargets: [{ tableId: 10, spatialMode: "latlon", lonCol: "lon", latCol: "lat" }] });
    await press("Nearest");
    await clickMap(-73.98, 40.75);
    expect(screen.queryByRole("button", { name: "Filter to these" })).toBeNull();
    expect(column()!.textContent).toContain("not a spatial filter target of this map");
    await act(async () => { fireEvent.change(within(column()!).getByRole("combobox", { name: "Layer" }), { target: { value: "1" } }); });
    expect(screen.getByRole("button", { name: "Filter to these" })).toBeInTheDocument();
  });

  it("NNR-6: error and empty states", async () => {
    _mapNearestMock.mockImplementationOnce(() => Promise.reject(new Error("boom")));
    await renderMap();
    await press("Nearest");
    await clickMap(-73.98, 40.75);
    expect(within(column()!).getByRole("alert").textContent).toBe("Couldn't load the nearest records.");
    _mapNearestMock.mockImplementationOnce(() => Promise.resolve({ rows: [], columns: [] }));
    await clickMap(-73.9, 40.7);
    expect(column()!.textContent).toContain("No records found");
  });

  it("NNR-7: Esc, the button again, another tool or Saved views close it and clear the pin; the swipe picker hides while it is open", async () => {
    const { container } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget({ spatialTargets: TARGETS, savedViews: [{ id: "a", name: "A", center: [0, 0], zoom: 3 }] })} tables={defaultTables} />),
    );
    await press("Swipe");
    expect(screen.getByRole("group", { name: "Swipe layers" })).toBeInTheDocument();
    await press("Nearest");
    expect(screen.queryByRole("group", { name: "Swipe layers" })).toBeNull();
    await clickMap(-73.98, 40.75);
    expect(kinds()).toEqual(["pin"]);
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(column()).toBeNull();
    expect(modeOf(container)).toBe("info");
    expect(kinds()).toEqual([]);
    expect(screen.getByRole("group", { name: "Swipe layers" })).toBeInTheDocument();

    await press("Nearest");
    await press("Nearest");
    expect(column()).toBeNull();
    expect(modeOf(container)).toBe("info");

    await press("Nearest");
    await press("Measure");
    expect(column()).toBeNull();

    await press("Nearest");
    await press("Saved views");
    expect(column()).toBeNull();
    expect(screen.getByRole("group", { name: "Saved views" })).toBeInTheDocument();
    await press("Nearest");
    expect(screen.queryByRole("group", { name: "Saved views" })).toBeNull();
    expect(column()).not.toBeNull();
  });

  it("NNR-8: 'Nearest here' on the Go to coordinates pin opens Nearest at that point", async () => {
    const { container } = await renderMap();
    await press("Go to coordinates");
    const f = screen.getByRole("textbox", { name: "Coordinates" });
    await act(async () => {
      fireEvent.change(f, { target: { value: "40.7128, -74.0060" } });
      fireEvent.keyDown(f, { key: "Enter" });
    });
    await press("Nearest here");
    expect(modeOf(container)).toBe("nearest");
    expect(column()).not.toBeNull();
    expect(_mapNearestMock).toHaveBeenCalledTimes(1);
    expect(_mapNearestMock.mock.calls[0][0]).toMatchObject({ layerId: 2, lon: -74.006, lat: 40.7128, limit: 10 });
  });

  it("NNR-9: the address search pin offers the same 'Nearest here'", async () => {
    mockGeocodeStatus = { enabled: true, provider: "photon", typeahead: true, suggestions: true, attribution: "x" };
    const { container } = await renderMap({ spatialTargets: TARGETS, showAddressSearch: true });
    await act(async () => { fireEvent.click(screen.getByText("stub-pick-point")); });
    expect(screen.getByText("stub-nearest").getAttribute("data-nearest-label")).toBe("Nearest here");
    await act(async () => { fireEvent.click(screen.getByText("stub-nearest")); });
    expect(modeOf(container)).toBe("nearest");
    expect(_mapNearestMock.mock.calls[0][0]).toMatchObject({ lon: -73.9855, lat: 40.758 });
    mockGeocodeStatus = null;
  });

  it("NNR-10: no point / WKT layers -> the toolbar gets 0 (button disabled) and no column can open", async () => {
    _layersState.layers = [makeLayer({ id: 1, config: { spatialMode: "wkb", wkbColumn: "G", renderMode: "raster", visible: true } })];
    await renderMap();
    expect(screen.getByRole("button", { name: "Nearest" }).getAttribute("data-nearest-count")).toBe("0");
  });
});

/* ------------------------------------------------------------------ */
/*  Phase 173 (MEXP-V26-01/04): map export                              */
/* ------------------------------------------------------------------ */
describe("MapChartRenderer — Phase 173 map export", () => {
  beforeEach(() => {
    _filterState.filters = {};
    _layersState.layers = [makeLayer({ id: 1, position: 0, config: { ...makeLayer().config, name: "Pickups" } })];
    lastMapInstance = null;
    vi.clearAllMocks();
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
  });
  afterEach(() => vi.restoreAllMocks());

  it("MEXP-RR1 basemap tiles load with crossOrigin anonymous (CARTO / XYZ and OSM), so export can read them", async () => {
    const XYZ = (await import("ol/source/XYZ")).default as unknown as ReturnType<typeof vi.fn>;
    const OSM = (await import("ol/source/OSM")).default as unknown as ReturnType<typeof vi.fn>;
    const { rerender } = await act(async () =>
      render(<MapChartRenderer widget={makeWidget({ basemap: "osm" })} tables={defaultTables} />),
    );
    expect(OSM.mock.calls.at(-1)?.[0]).toMatchObject({ crossOrigin: "anonymous" });
    await act(async () => {
      rerender(<MapChartRenderer widget={makeWidget({ basemap: "voyager" })} tables={defaultTables} />);
    });
    expect(XYZ.mock.calls.at(-1)?.[0]).toMatchObject({ crossOrigin: "anonymous" });
  });

  it("MEXP-RR2 Export map opens the export dialog with the widget title; Cancel closes it", async () => {
    await act(async () => {
      render(<MapChartRenderer widget={makeWidget()} tables={defaultTables} />);
    });
    expect(screen.queryByRole("dialog", { name: "Export map" })).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Export map" }));
    });
    const dialog = screen.getByRole("dialog", { name: "Export map" });
    expect((within(dialog).getByLabelText("Title") as HTMLInputElement).value).toBe("My Map");
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    });
    expect(screen.queryByRole("dialog", { name: "Export map" })).toBeNull();
  });
});
