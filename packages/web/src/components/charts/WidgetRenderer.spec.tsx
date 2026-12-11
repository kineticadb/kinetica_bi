/**
 * Phase 9 FILT-02 + Phase 15-02 — AggregatedWidgetRenderer integration spec.
 *
 * Verifies the wiring between useFilterStore and AggregatedWidgetRenderer:
 *   - SC-1 / table isolation (filter for table A vs B does not leak SQL)
 *   - SC-4 / clearFilters re-fetches with unfiltered SQL (PITFALL S-02 lock)
 *   - SC-5 / in-flight fetches abort cleanly via AbortController on filter change
 *   - AbortError silenced in catch — no red error UI flash on filter change
 *   - FILT-V13-01: FROM-swap on materialize success
 *   - FILT-V13-03: no materialize when filters empty
 *   - FILT-V13-04: FilteringBadge appears during materialize, disappears after setView
 *
 * The Zustand reset shim at __mocks__/zustand.ts is auto-activated via the
 * spec-file path glob (src/**\/*.spec.{ts,tsx}) and resets useFilterStore
 * between tests.
 *
 * Phase 15-02: All AggregatedWidgetRenderer renders MUST be wrapped in
 * <DashboardContextProvider dashboardId={N}> — useDashboardContext() throws otherwise.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { stopAllExportTracking } from "../../store/exportTracker";
import { useWidgetActionStore } from "../../store/widgetActionStore";
import { render, waitFor, act, screen, fireEvent } from "@testing-library/react";
import WidgetRenderer, { resolveAggregatedDrillTarget } from "./WidgetRenderer";
import { useFilterStore } from "../../store/filterStore";
import { useFilterViewStore } from "../../store/filterViewStore";
import { useAuthStore } from "../../store/auth";
import { useSpatialFilterStore } from "../../store/spatialFilterStore";
// Phase 35 Plan 05 (DV-V16-13/14): dynamic-view store + Retry context wiring tests
import { useDynamicViewStore } from "../../store/dynamicViewStore";
import { DashboardContextProvider } from "../DashboardContext";
import { FilteringBadge } from "../FilteringBadge";
import * as clientModule from "../../api/client";
// Phase 77-01 (COLAPPLY-V115-01): column display config store — used directly (real store, no mock).
import { useColumnDisplayConfigStore } from "../../store/columnDisplayConfigStore";
import type { FormatSpecNumber } from "../../lib/columnFormatter";

// Phase 91 (READ-V118-01 / COMBO-V118-04): filterCombinationStore mock state.
// These let-bindings drive the selector-aware mock; reset in beforeEach.
// vizKey convention: "w:<widgetId>" — must match what AggregatedWidgetRenderer computes.
let mockVizToHash: Record<string, string | undefined> = {};
let mockRegistry: Record<string, { viewName: string; expiresAt: number; materializing: boolean }> = {};
let mockCombinationVersion = 0;

// Selector-aware mock for useFilterCombinationStore.
// Mirrors the TimelineRenderer.spec.tsx pattern (lines 97-113).
vi.mock("../../store/filterCombinationStore", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const useFilterCombinationStore = ((selector?: (s: unknown) => unknown) => {
    const state = {
      vizToHash: mockVizToHash,
      registry: mockRegistry,
      combinationVersion: mockCombinationVersion,
    };
    return selector ? selector(state) : state;
  }) as unknown as { getState: () => unknown };
  useFilterCombinationStore.getState = () => ({
    vizToHash: mockVizToHash,
    registry: mockRegistry,
    combinationVersion: mockCombinationVersion,
    clearEntry: vi.fn(),
  });
  return { ...actual, useFilterCombinationStore };
});

// Phase 15-02: mock materializeFilter + dropFilterView alongside runSql.
// vi.spyOn still works on vi.fn() mocks — existing tests use spyOn pattern.
vi.mock("../../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/client")>();
  return {
    ...actual,
    runSql: vi.fn(),
    materializeFilter: vi.fn(),
    dropFilterView: vi.fn(),
    // Phase 77-01: default no-op so loadConfig never makes real HTTP calls.
    // Tests that need config data use upsertColumn on the real store directly.
    listColumnDisplayConfig: vi.fn().mockResolvedValue([]),
    // Phase 131-07: background export client calls (dialog Start/poll/cancel).
    startExport: vi.fn(),
    cancelExportJob: vi.fn(),
    getExportJob: vi.fn(),
  };
});
vi.mock("../../lib/exportDownload", async (o) => ({
  ...(await o<typeof import("../../lib/exportDownload")>()),
  startExportDownload: vi.fn(),
}));
afterEach(() => {
  stopAllExportTracking();
});

// Clear all mock call histories between tests to prevent cross-test contamination.
// vi.restoreAllMocks() restores spies but does NOT clear vi.fn() call counts.
// Phase 91: also reset combo store mock state.
beforeEach(() => {
  vi.clearAllMocks();
  mockVizToHash = {};
  mockRegistry = {};
  mockCombinationVersion = 0;
});

// Phase 15-02: wrap helper — all AggregatedWidgetRenderer renders need this provider.
// Phase 30: also supply widgets to satisfy the extended DashboardContextProvider signature.
// Phase 35 Plan 03 (DV-V16-13): dynamicViews required prop — default [] keeps
// existing tests green without touching every wrap() call site.
// Phase 35 Plan 05 (DV-V16-13/14): retryDynamicView required prop — default no-op
// keeps existing tests green. Renderer Retry button in error state calls this fn.
const wrap = (
  ui: React.ReactNode,
  dashboardId = 1,
  widgets: import("../../api/client").WidgetDto[] = [],
  dynamicViews: import("../../api/client").DynamicViewRow[] = [],
  retryDynamicView: (dynamicViewId: number) => void = () => {}
) => (
  <DashboardContextProvider
    dashboardId={dashboardId}
    widgets={widgets}
    dynamicViews={dynamicViews}
    retryDynamicView={retryDynamicView}
  >{ui}</DashboardContextProvider>
);

// Aggregated widget factory for the new Phase 15-02 describe blocks.
const makeAggregatedWidget = (overrides: Partial<import("../../api/client").WidgetDto> = {}): import("../../api/client").WidgetDto => ({
  id: 1,
  dashboard_id: 1,
  title: "Test",
  type: "bar",
  position: 0,
  config: { sql: "SELECT g, COUNT(*) AS value FROM ki_home.taxi GROUP BY g LIMIT 100", tableId: 99 },
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
  ...overrides,
});

// Phase 11: OL modules must be mocked at the import level — jsdom cannot render canvas.
// WidgetRenderer now imports MapChartRenderer (for case "map") which in turn imports ol/*.
// These mocks prevent canvas/WebGL errors in the existing test suite.

// ResizeObserver is not available in jsdom — stub it globally so MapChartRenderer's
// Effect 1 (which creates a ResizeObserver on mount) does not throw.
vi.stubGlobal("ResizeObserver", vi.fn().mockImplementation(function MockResizeObserver(this: any) {
  this.observe = vi.fn();
  this.disconnect = vi.fn();
  return this;
}));

vi.mock("ol/Map", () => ({
  default: vi.fn().mockImplementation(function MockMap(this: any) {
    this.setTarget = vi.fn();
    this.dispose = vi.fn();
    this.addLayer = vi.fn();
    this.removeLayer = vi.fn();
    // Phase 111 (MAPVIEW-V121-01): getCenter/getZoom needed — Effect 9c's always-on
    // publish calls both unconditionally at mount, for every map widget.
    this.getView = vi.fn(() => ({
      fit: vi.fn(),
      calculateExtent: vi.fn(() => [0, 0, 100, 100]),
      getCenter: vi.fn(() => [0, 0] as [number, number]),
      getZoom: vi.fn(() => 2),
    }));
    this.updateSize = vi.fn();
    // Phase 21: addOverlay / removeOverlay / on / un / getSize needed for InfoPopup integration
    this.addOverlay = vi.fn();
    this.removeOverlay = vi.fn();
    this.on = vi.fn();
    this.un = vi.fn();
    this.getSize = vi.fn(() => [800, 600]);
    // Phase 29: getViewport needed for cursor management useEffect in MapChartRenderer
    this.getViewport = vi.fn(() => ({ style: { cursor: "" } }));
    return this;
  }),
}));
// Phase 21: ol/Overlay and ol/proj mocks (needed by MapChartRenderer Effect 5 + Effect 6)
vi.mock("ol/Overlay", () => ({
  default: vi.fn().mockImplementation(function MockOverlay(this: any) {
    this.setPosition = vi.fn();
    this.getPosition = vi.fn(() => undefined);
    return this;
  }),
}));
vi.mock("ol/proj", () => ({
  transform: vi.fn((coord: any) => coord),
}));
vi.mock("ol/View", () => ({ default: vi.fn().mockImplementation(function MockView(this: any) { return this; }) }));
vi.mock("ol/layer/Tile", () => ({ default: vi.fn().mockImplementation(function MockTileLayer(this: any) { this.setSource = vi.fn(); return this; }) }));
vi.mock("ol/source/OSM", () => ({ default: vi.fn().mockImplementation(function MockOSM(this: any) { return this; }) }));
vi.mock("ol/source/XYZ", () => ({ default: vi.fn().mockImplementation(function MockXYZ(this: any) { return this; }) }));
vi.mock("ol/source/TileWMS", () => ({
  default: vi.fn().mockImplementation(function MockTileWMS(this: any) {
    this.updateParams = vi.fn();
    this.refresh = vi.fn();
    this.setTileLoadFunction = vi.fn();
    this.on = vi.fn();
    return this;
  }),
}));
vi.mock("ol/layer/Image", () => ({ default: vi.fn().mockImplementation(function MockImageLayer(this: any) { this.setSource = vi.fn(); return this; }) }));
vi.mock("ol/source/ImageWMS", () => ({
  default: vi.fn().mockImplementation(function MockImageWMS(this: any) {
    this.updateParams = vi.fn();
    this.refresh = vi.fn();
    this.setImageLoadFunction = vi.fn();
    this.on = vi.fn();
    this.un = vi.fn();
    return this;
  }),
}));
vi.mock("ol/TileState", () => ({ default: { ERROR: 3, LOADING: 1, LOADED: 2, EMPTY: 0 } }));
// Phase 21: store + config + component mocks needed by MapChartRenderer Phase 21 additions
vi.mock("../../store/infoSelectionStore", () => ({
  useInfoSelectionStore: Object.assign(
    (selector: (s: any) => any) => selector({ state: {}, activeLayerId: null }),
    {
      getState: () => ({
        state: {}, activeLayerId: null,
        setSelection: vi.fn(), appendPage: vi.fn(), clearSelection: vi.fn(),
        setActiveLayer: vi.fn(), setLoading: vi.fn(), setError: vi.fn(), reset: vi.fn(),
      }),
    }
  ),
}));
vi.mock("../../lib/mapInfoConfig", () => ({
  getInfoEnabled: (_cfg: any) => true,
  getInfoRadiusPx: (_cfg: any) => 3,
  getInfoPopupWidthPx: (_cfg: any) => 360,
  getInfoPopupHeightPx: (_cfg: any) => 400,
  getShowShapeMeasurements: (_cfg: any) => true,
  // quick-260608-j5k: opt-in controls — default false so legacy tests are byte-identical
  getShowScaleBar: (_cfg: any) => false,
  getShowFullscreenButton: (_cfg: any) => false,
  getShowAddressSearch: (_cfg: any) => false,
  getShowCursorCoordinates: (_cfg: any) => false,
  getShowLoadingIndicator: (_cfg: any) => true,
  // Phase 104 (MAPSYNC-V119-06): opt-in sync — default false (legacy byte-identical)
  getSyncViewportEnabled: (_cfg: any) => false,
  // Phase 160 (ZOOM-V24-04): opt-in auto-zoom — off, so these specs are unaffected.
  getAutoZoomToFilteredData: () => false,
  // Phase 112 (MAPVIEW-V121-02/-03): mirrors the real getDefaultView passthrough.
  getDefaultView: (_cfg: any) => undefined,
  DEFAULT_INFO_ENABLED: true,
  DEFAULT_INFO_RADIUS_PX: 3,
  DEFAULT_INFO_POPUP_WIDTH_PX: 360,
  DEFAULT_INFO_POPUP_HEIGHT_PX: 400,
  DEFAULT_SHOW_SHAPE_MEASUREMENTS: true,
  DEFAULT_SHOW_SCALE_BAR: false,
  DEFAULT_SHOW_FULLSCREEN_BUTTON: false,
  DEFAULT_SHOW_LOADING_INDICATOR: true,
  DEFAULT_SYNC_VIEWPORT: false,
}));
vi.mock("./InfoPopup", () => ({ default: vi.fn(() => null) }));
// Phase 104 (MAPSYNC-V119): no-op mock — sync is disabled by default (getSyncViewportEnabled=false above).
vi.mock("../../store/mapViewportSyncStore", () => {
  const state = { viewports: {}, publish: vi.fn(), clear: vi.fn(), reset: vi.fn() };
  const hook = (selector: (s: any) => any) => selector(state);
  (hook as any).getState = () => state;
  return { useMapViewportSyncStore: hook };
});
// Phase 12-02: bboxHelper deleted — mock removed (file no longer exists)
import type { WidgetDto } from "../../api/client";

// Helper: build a minimal aggregated widget. tableId is the key for filter subscription.
const makeWidget = (overrides: Partial<WidgetDto> = {}): WidgetDto => ({
  id: 1,
  dashboard_id: 1,
  title: "Test Widget",
  type: "bar",
  position: 0,
  config: {
    sql: "SELECT category, COUNT(*) AS value FROM sales GROUP BY category ORDER BY value DESC LIMIT 100",
    tableId: 42,
    metricColumn: "id",
    aggregation: "COUNT",
    groupByColumn: "category",
  },
  created_at: "2026-05-04T00:00:00Z",
  updated_at: "2026-05-04T00:00:00Z",
  ...overrides,
});

// A minimal Kinetica response shape that parseKineticaResponse treats as 0 rows.
// `column_headers` present + zero data keys -> dataKeys.length === 0 -> early return [].
const EMPTY_RESPONSE = {
  column_headers: [] as string[],
  column_datatypes: [] as string[],
};

describe("AggregatedWidgetRenderer — filter subscription (FILT-02)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("re-fetches when filterVersion advances after filter is added for widget's tableId (PITFALL S-02 lock)", async () => {
    // Phase 15-02: filterVersion advances → chart-query Effect 2 re-fires.
    // WHERE clause injection is gone; FROM-swap happens AFTER materialize resolves.
    // This test locks that adding a filter causes at least a re-fetch (filterVersion → Effect 2).
    const runSqlSpy = vi
      .spyOn(clientModule, "runSql")
      .mockResolvedValue(EMPTY_RESPONSE as unknown as Record<string, unknown>);
    // materializeFilter must not throw (dropFilterView is called for clear path)
    vi.spyOn(clientModule, "materializeFilter").mockResolvedValue({
      viewName: "_kbi_filt_test",
      expiresAt: Date.now() + 300000,
    });
    vi.spyOn(clientModule, "dropFilterView").mockResolvedValue({ dropped: true });

    render(wrap(<WidgetRenderer widget={makeWidget()} />));

    // Initial fetch — no filters, baseline SQL (no WHERE, no FROM-swap)
    await waitFor(() => expect(runSqlSpy).toHaveBeenCalledTimes(1));
    expect(runSqlSpy.mock.calls[0][0]).not.toContain("WHERE");

    // Add a filter for tableId=42 — filterVersion advances → chart-query re-fires immediately
    act(() => {
      useFilterStore.getState().addFilter(42, {
        column: "region",
        value: "EAST",
        dataType: "string",
        addedAt: 0,
      });
    });
    // At minimum a second runSql call fires (filterVersion bump → Effect 2)
    await waitFor(() => expect(runSqlSpy).toHaveBeenCalledTimes(2));
    // Phase 15-02: no WHERE injection — the SQL itself is never modified client-side anymore
    expect(runSqlSpy.mock.calls[1][0]).not.toContain("WHERE region");
  });

  it("does NOT leak filter SQL when filter is added for a DIFFERENT tableId (PITFALL C-04 / C-02)", async () => {
    const runSqlSpy = vi
      .spyOn(clientModule, "runSql")
      .mockResolvedValue(EMPTY_RESPONSE as unknown as Record<string, unknown>);
    vi.spyOn(clientModule, "materializeFilter").mockResolvedValue({ viewName: "_kbi_filt_test", expiresAt: Date.now() + 300000 });
    vi.spyOn(clientModule, "dropFilterView").mockResolvedValue({ dropped: true });

    render(wrap(<WidgetRenderer widget={makeWidget()} />));
    await waitFor(() => expect(runSqlSpy).toHaveBeenCalledTimes(1));

    // Add a filter for tableId=99 (NOT the widget's table=42).
    act(() => {
      useFilterStore.getState().addFilter(99, {
        column: "x",
        value: "leaked-value",
        dataType: "string",
        addedAt: 0,
      });
    });

    // Allow any pending re-render to flush.
    await new Promise((r) => setTimeout(r, 50));

    // The TRUE isolation guarantee: widget's SQL must NEVER contain table-99's filter value.
    for (const call of runSqlSpy.mock.calls) {
      const sql = call[0] as string;
      expect(sql).not.toContain("leaked-value");
    }
  });

  it("re-fetches when clearFilters fires (PITFALL S-02 lock — guards 'clear is no-op' bug)", async () => {
    const runSqlSpy = vi
      .spyOn(clientModule, "runSql")
      .mockResolvedValue(EMPTY_RESPONSE as unknown as Record<string, unknown>);
    vi.spyOn(clientModule, "materializeFilter").mockResolvedValue({ viewName: "_kbi_filt_test", expiresAt: Date.now() + 300000 });
    vi.spyOn(clientModule, "dropFilterView").mockResolvedValue({ dropped: true });

    render(wrap(<WidgetRenderer widget={makeWidget()} />));
    await waitFor(() => expect(runSqlSpy).toHaveBeenCalledTimes(1));

    act(() => {
      useFilterStore.getState().addFilter(42, {
        column: "region",
        value: "EAST",
        dataType: "string",
        addedAt: 0,
      });
    });
    await waitFor(() => expect(runSqlSpy).toHaveBeenCalledTimes(2));

    act(() => {
      useFilterStore.getState().clearFilters(42);
    });
    // clearFilters advances filterVersion → Effect 2 re-fires → third runSql call
    await waitFor(() => expect(runSqlSpy).toHaveBeenCalledTimes(3));
    // Third call must NOT contain WHERE (it never does in Phase 15-02)
    expect(runSqlSpy.mock.calls[2][0]).not.toContain("WHERE");
  });

  it("aborts in-flight fetch when filter changes before response arrives (FILT-02 SC-5)", async () => {
    // Track AbortSignal state across calls; never resolve the promises so the
    // second fetch fires while the first is still pending.
    const signals: AbortSignal[] = [];
    const runSqlSpy = vi
      .spyOn(clientModule, "runSql")
      .mockImplementation(((_sql: string, _opts?: Record<string, unknown>, signal?: AbortSignal) => {
        if (signal) signals.push(signal);
        return new Promise(() => {}); // never resolves
      }) as unknown as typeof clientModule.runSql);
    vi.spyOn(clientModule, "materializeFilter").mockResolvedValue({ viewName: "_kbi_filt_test", expiresAt: Date.now() + 300000 });
    vi.spyOn(clientModule, "dropFilterView").mockResolvedValue({ dropped: true });

    render(wrap(<WidgetRenderer widget={makeWidget()} />));
    await waitFor(() => expect(runSqlSpy).toHaveBeenCalledTimes(1));

    // Add a filter — this fires the cleanup of the chart-query Effect 2, aborting signals[0].
    act(() => {
      useFilterStore.getState().addFilter(42, {
        column: "region",
        value: "EAST",
        dataType: "string",
        addedAt: 0,
      });
    });
    await waitFor(() => expect(runSqlSpy).toHaveBeenCalledTimes(2));

    expect(signals).toHaveLength(2);
    expect(signals[0].aborted).toBe(true); // first fetch aborted by cleanup
    expect(signals[1].aborted).toBe(false); // second fetch still in flight
  });

  it("silences AbortError — no red error UI on filter change", async () => {
    const abortError = new Error("aborted");
    abortError.name = "AbortError";
    let rejectFn: ((err: Error) => void) | null = null;

    const runSqlSpy = vi
      .spyOn(clientModule, "runSql")
      .mockImplementationOnce(
        () => new Promise((_, reject) => {
          rejectFn = reject;
        })
      )
      .mockResolvedValueOnce(EMPTY_RESPONSE as unknown as Record<string, unknown>);
    vi.spyOn(clientModule, "materializeFilter").mockResolvedValue({ viewName: "_kbi_filt_test", expiresAt: Date.now() + 300000 });
    vi.spyOn(clientModule, "dropFilterView").mockResolvedValue({ dropped: true });

    const { container } = render(wrap(<WidgetRenderer widget={makeWidget()} />));
    await waitFor(() => expect(runSqlSpy).toHaveBeenCalledTimes(1));

    // Trigger cleanup of the in-flight fetch by adding a filter, then reject the
    // pending promise with AbortError — simulates fetch settling after abort().
    act(() => {
      useFilterStore.getState().addFilter(42, {
        column: "region",
        value: "EAST",
        dataType: "string",
        addedAt: 0,
      });
    });
    await act(async () => {
      rejectFn?.(abortError);
      // Let the microtask queue drain so the catch handler runs.
      await Promise.resolve();
    });

    await waitFor(() => expect(runSqlSpy).toHaveBeenCalledTimes(2));

    // The error UI (`.widget-error`) must NOT appear — AbortError was silenced.
    expect(container.querySelector(".widget-error")).toBeNull();
  });
});

// ----- Phase 10: drill-down click integration (DRILL-01, DRILL-04) -----

/** Build a Kinetica response with the given column headers and column-arrays of values. */
const buildResponse = (
  headers: string[],
  columns: unknown[][],
): Record<string, unknown> => {
  const out: Record<string, unknown> = {
    column_headers: headers,
    column_datatypes: headers.map(() => "string"),
  };
  headers.forEach((_, idx) => {
    out[`column_${idx + 1}`] = columns[idx];
  });
  return out;
};

describe("AggregatedWidgetRenderer — drill-down click (DRILL-01, DRILL-04)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("dispatches addFilter when a TableRenderer row is clicked with drillDownColumn configured", async () => {
    const runSqlSpy = vi
      .spyOn(clientModule, "runSql")
      .mockResolvedValue(
        buildResponse(["region", "value"], [["EAST", "WEST"], [10, 20]]) as Record<string, unknown>,
      );
    vi.spyOn(clientModule, "materializeFilter").mockResolvedValue({ viewName: "_kbi_filt_test", expiresAt: Date.now() + 300000 });
    vi.spyOn(clientModule, "dropFilterView").mockResolvedValue({ dropped: true });

    const widget = makeWidget({
      type: "table",
      config: {
        sql: "SELECT region, COUNT(*) AS value FROM sales GROUP BY region ORDER BY value DESC LIMIT 100",
        tableId: 42,
        drillDownColumn: "region",
        drillDownColumnType: "string",
      },
    });
    const { container } = render(wrap(<WidgetRenderer widget={widget} />));

    await waitFor(() => expect(runSqlSpy).toHaveBeenCalled());
    // Wait for the table rows to render
    await waitFor(() => {
      const rows = container.querySelectorAll("tbody tr");
      expect(rows.length).toBe(2);
    });

    // Click the first row (EAST)
    const firstRow = container.querySelectorAll("tbody tr")[0] as HTMLTableRowElement;
    await act(async () => {
      firstRow.click();
      // Wait for the 300ms dim-then-dispatch sequencing (PITFALL C-03)
      await new Promise((r) => setTimeout(r, 350));
    });

    const filters = useFilterStore.getState().filters[42] ?? [];
    expect(filters).toHaveLength(1);
    expect(filters[0].column).toBe("region");
    expect(filters[0].value).toBe("EAST");
    expect(filters[0].dataType).toBe("string");
  });

  it("TableRenderer renders one column per group-by column for a multi-column Data Table", async () => {
    const runSqlSpy = vi.spyOn(clientModule, "runSql").mockResolvedValue(
      buildResponse(
        ["technology", "emirate", "value"],
        [["4G", "5G"], ["Dubai", "Abu Dhabi"], [600, 500]],
      ) as Record<string, unknown>,
    );

    const widget = makeWidget({
      type: "table",
      config: {
        sql: "SELECT technology, emirate, COUNT(*) AS value FROM t GROUP BY technology, emirate ORDER BY value DESC LIMIT 100",
        tableId: 42,
        groupByColumns: ["technology", "emirate"],
      },
    });
    const { container } = render(wrap(<WidgetRenderer widget={widget} />));

    await waitFor(() => expect(runSqlSpy).toHaveBeenCalled());
    await waitFor(() => expect(container.querySelectorAll("tbody tr").length).toBe(2));

    // Header: one <th> per group column, then the value column.
    const headers = Array.from(container.querySelectorAll("thead th")).map((th) => th.textContent);
    expect(headers).toEqual(["TECHNOLOGY", "EMIRATE", "value"]);

    // First row: both group values as separate cells, then the value cell.
    const firstRowCells = Array.from(
      container.querySelectorAll("tbody tr")[0].querySelectorAll("td"),
    );
    expect(firstRowCells).toHaveLength(3);
    expect(firstRowCells[0].textContent).toBe("4G");
    expect(firstRowCells[1].textContent).toBe("Dubai");
  });

  it("TMM-8 TableRenderer renders one column per metric (primary first), each bar scaled to its own max", async () => {
    vi.spyOn(clientModule, "runSql").mockResolvedValue(
      buildResponse(
        ["site", "value_2", "value"],
        [["A", "B"], [2, 8], [50, 100]],
      ) as Record<string, unknown>,
    );
    const widget = makeWidget({
      type: "table",
      config: {
        sql: "SELECT site, AVG(mttr) AS value_2, SUM(outages) AS value FROM t GROUP BY site ORDER BY value DESC LIMIT 100",
        tableId: 42,
        groupByColumns: ["site"],
        metricColumn: "outages",
        aggregation: "SUM",
        extraMetrics: [{ column: "mttr", aggregation: "AVG" }],
      },
    });
    const { container } = render(wrap(<WidgetRenderer widget={widget} />));
    await waitFor(() => expect(container.querySelectorAll("tbody tr").length).toBe(2));

    const headers = Array.from(container.querySelectorAll("thead th")).map((th) => th.textContent);
    expect(headers).toEqual(["SITE", "SUM(outages)", "AVG(mttr)"]);

    const row0 = Array.from(container.querySelectorAll("tbody tr")[0].querySelectorAll("td"));
    expect(row0.map((td) => td.textContent)).toEqual(["A", "50", "2"]);
    const widths = (tr: Element) =>
      Array.from(tr.querySelectorAll(".widget-table-cell-bar-fill")).map((el) => (el as HTMLElement).style.width);
    expect(widths(container.querySelectorAll("tbody tr")[0])).toEqual(["50%", "25%"]);
    expect(widths(container.querySelectorAll("tbody tr")[1])).toEqual(["100%", "100%"]);
  });

  it("TMM-9 an extra metric whose alias is missing from the result (skipped at build) renders no column", async () => {
    vi.spyOn(clientModule, "runSql").mockResolvedValue(
      buildResponse(["site", "value_3", "value"], [["A"], [7], [1]]) as Record<string, unknown>,
    );
    const widget = makeWidget({
      type: "table",
      config: {
        sql: "SELECT site, MAX(x) AS value_3, SUM(y) AS value FROM t GROUP BY site",
        tableId: 42,
        groupByColumns: ["site"],
        metricColumn: "y",
        aggregation: "SUM",
        extraMetrics: [{ column: "", aggregation: "SUM" }, { column: "x", aggregation: "MAX" }],
      },
    });
    const { container } = render(wrap(<WidgetRenderer widget={widget} />));
    await waitFor(() => expect(container.querySelectorAll("tbody tr").length).toBe(1));
    expect(Array.from(container.querySelectorAll("thead th")).map((th) => th.textContent)).toEqual([
      "SITE", "SUM(y)", "MAX(x)",
    ]);
  });

  // Quick 261116-bti: bar time bucketing — Auto re-picks the interval at render time.
  const STORED = "SELECT DATE_TRUNC('month', ts) AS ts, SUM(fare) AS value FROM trips GROUP BY DATE_TRUNC('month', ts) ORDER BY DATE_TRUNC('month', ts) DESC LIMIT 100";
  const timeBar = (extra: Record<string, unknown>) =>
    makeWidget({
      type: "bar",
      config: { sql: STORED, tableId: 42, groupByColumns: ["ts"], groupByColumn: "ts", metricColumn: "fare", aggregation: "SUM", ...extra },
    });
  const isProbe = (sql: string) => sql.startsWith("SELECT EXTRACT(EPOCH FROM MIN(ts))");
  const lo = Date.UTC(2015, 2, 5) / 1000;

  it("BTI-9 Auto probes MIN/MAX over the RAW source, then runs the chart with the re-picked unit (3 days / target 50 -> day)", async () => {
    const spy = vi.spyOn(clientModule, "runSql").mockImplementation(async (sql: string) =>
      (isProbe(sql)
        ? buildResponse(["lo", "hi"], [[lo], [lo + 3 * 86400]])
        : buildResponse(["ts", "value"], [["2015-03-07 00:00:00.000", "2015-03-05 00:00:00.000"], [3, 5]])) as never,
    );
    render(wrap(<WidgetRenderer widget={timeBar({ timeInterval: "auto", timeTargetBars: 50 })} />));
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(2));
    const calls = spy.mock.calls.map((c) => c[0] as string);
    expect(calls[0]).toBe("SELECT EXTRACT(EPOCH FROM MIN(ts)) AS lo, EXTRACT(EPOCH FROM MAX(ts)) AS hi FROM trips");
    expect(calls[1]).toBe(STORED.replaceAll("'month'", "'day'"));
  });

  it("BTI-10 a fixed interval runs the stored SQL without a probe; a failed probe falls back to the stored unit", async () => {
    const spy = vi.spyOn(clientModule, "runSql").mockResolvedValue(
      buildResponse(["ts", "value"], [["2015-03-01 00:00:00.000"], [1]]) as never,
    );
    const { unmount } = render(wrap(<WidgetRenderer widget={timeBar({ timeInterval: "month" })} />));
    await waitFor(() => expect(spy).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 50));
    expect(spy.mock.calls.map((c) => c[0])).toEqual([STORED]);
    unmount();
    spy.mockReset();
    spy.mockImplementation(async (sql: string) => {
      if (isProbe(sql)) throw new Error("probe failed");
      return buildResponse(["ts", "value"], [["2015-03-01 00:00:00.000"], [1]]) as never;
    });
    render(wrap(<WidgetRenderer widget={timeBar({ timeInterval: "auto" })} />));
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(2));
    expect(spy.mock.calls[1][0]).toBe(STORED);
  });

  // ── Phase 17-03: synchronous markMaterializing in dispatchDrillDown ─────────────
  // Regression spec: pre-17-03, markMaterializing was buried inside Effect 1's 300ms setTimeout,
  // leaving a window where Effect 2 (chart SQL), Effect 3 (WMS), and RecordsTableRenderer effects
  // raced ahead and fired queries against raw FROM/LAYERS. Now markMaterializing is called inline
  // with addFilter, so the entry exists with materializing=true by the time any subscriber re-renders.
  it("Phase 17-03: drill-down click flips entry.materializing=true SYNCHRONOUSLY with addFilter (no race window)", async () => {
    const { useFilterViewStore } = await import("../../store/filterViewStore");
    vi.spyOn(clientModule, "runSql").mockResolvedValue(
      buildResponse(["region", "value"], [["EAST", "WEST"], [10, 20]]) as Record<string, unknown>,
    );
    // Slow materialize so we can observe the post-addFilter / pre-POST window.
    vi.spyOn(clientModule, "materializeFilter").mockImplementation(
      () => new Promise(() => {}), // never resolves — keeps materializing=true
    );

    const widget = makeWidget({
      type: "table",
      config: {
        sql: "SELECT region, COUNT(*) AS value FROM sales GROUP BY region",
        tableId: 42,
        drillDownColumn: "region",
        drillDownColumnType: "string",
      },
    });
    const { container } = render(wrap(<WidgetRenderer widget={widget} />));
    await waitFor(() => expect(container.querySelectorAll("tbody tr").length).toBe(2));

    // Sanity: no entry exists pre-click.
    expect(useFilterViewStore.getState().views[42]).toBeUndefined();

    const firstRow = container.querySelectorAll("tbody tr")[0] as HTMLTableRowElement;
    await act(async () => {
      firstRow.click();
      await new Promise((r) => setTimeout(r, 350)); // through the click's 300ms dim setTimeout
    });

    // Both stores updated atomically inside dispatchDrillDown — chip exists AND entry has materializing=true.
    const filters = useFilterStore.getState().filters[42] ?? [];
    expect(filters).toHaveLength(1);
    const entry = useFilterViewStore.getState().views[42];
    expect(entry).toBeDefined();
    expect(entry!.materializing).toBe(true);
    // viewName is the placeholder empty string until setView fires (which never resolves in this test).
    expect(entry!.viewName).toBe("");
  });

  it("does NOT dispatch addFilter when drillDownColumn is empty (legacy widget — graceful no-op)", async () => {
    const runSqlSpy = vi
      .spyOn(clientModule, "runSql")
      .mockResolvedValue(
        buildResponse(["region", "value"], [["EAST"], [10]]) as Record<string, unknown>,
      );
    vi.spyOn(clientModule, "materializeFilter").mockResolvedValue({ viewName: "_kbi_filt_test", expiresAt: Date.now() + 300000 });
    vi.spyOn(clientModule, "dropFilterView").mockResolvedValue({ dropped: true });

    const widget = makeWidget({
      type: "table",
      config: {
        sql: "SELECT region, COUNT(*) AS value FROM sales GROUP BY region",
        tableId: 42,
        // drillDownColumn intentionally absent — legacy widget path
      },
    });
    const { container } = render(wrap(<WidgetRenderer widget={widget} />));
    await waitFor(() => expect(runSqlSpy).toHaveBeenCalled());
    await waitFor(() => {
      expect(container.querySelectorAll("tbody tr").length).toBe(1);
    });

    const firstRow = container.querySelectorAll("tbody tr")[0] as HTMLTableRowElement;
    await act(async () => {
      firstRow.click();
      await new Promise((r) => setTimeout(r, 350));
    });

    expect(useFilterStore.getState().filters[42] ?? []).toHaveLength(0);
  });

  it("RecordsTableRenderer applies widget-table-row-active class to rows matching active filter", async () => {
    const runSqlSpy = vi
      .spyOn(clientModule, "runSql")
      .mockResolvedValue(
        buildResponse(["region", "amount"], [["EAST", "WEST"], [10, 20]]) as Record<string, unknown>,
      );
    vi.spyOn(clientModule, "materializeFilter").mockResolvedValue({ viewName: "_kbi_filt_test", expiresAt: Date.now() + 300000 });
    vi.spyOn(clientModule, "dropFilterView").mockResolvedValue({ dropped: true });

    // Pre-populate filter BEFORE render
    act(() => {
      useFilterStore.getState().addFilter(42, {
        column: "region",
        value: "EAST",
        dataType: "string",
        addedAt: 0,
      });
    });

    const widget = makeWidget({
      type: "records",
      config: {
        table: "sales",
        tableId: 42,
        columns: "region, amount",
        drillDownColumn: "region",
        drillDownColumnType: "string",
        pageSize: 25,
      },
    });
    // RecordsTableRenderer has its own renderer path (short-circuits AggregatedWidgetRenderer)
    // so wrap() is needed because WidgetRenderer dispatches through AggregatedWidgetRenderer for
    // non-records types but records go through RecordsTableRenderer. However, DashboardContext
    // is needed for WidgetRenderer-level rendering consistency.
    const { container } = render(wrap(<WidgetRenderer widget={widget} />));
    await waitFor(() => expect(runSqlSpy).toHaveBeenCalled());
    await waitFor(() => {
      expect(container.querySelectorAll("tbody tr").length).toBe(2);
    });

    const rows = container.querySelectorAll("tbody tr");
    // Row 0: region="EAST" — should be tinted
    expect(rows[0].className).toContain("widget-table-row-active");
    // Row 1: region="WEST" — should NOT be tinted
    expect(rows[1].className).not.toContain("widget-table-row-active");
  });

  // ── Phase 17-03: empty-string placeholder fallthrough in RecordsTableRenderer ────
  // Regression spec for the "SELECT * FROM  LIMIT 25 OFFSET 0" bug: pre-17-03,
  // RecordsTableRenderer used `viewName ?? table` which only fell through on null/undefined.
  // The placeholder entry created by markMaterializing has viewName="" (empty string), which
  // `??` keeps verbatim — producing broken SQL with an empty FROM. The fix uses `||` so empty
  // string falls through to `table`. This spec drives the post-error path where the entry exists
  // with materializing=false but viewName is still the empty placeholder.
  it("Phase 17-03: RecordsTableRenderer renders raw FROM <table> when entry has viewName='' placeholder (post-error fallthrough)", async () => {
    const { useFilterViewStore } = await import("../../store/filterViewStore");
    const runSqlSpy = vi.spyOn(clientModule, "runSql").mockResolvedValue(
      buildResponse(["region", "amount"], [["EAST", "WEST"], [10, 20]]) as Record<string, unknown>,
    );
    vi.spyOn(clientModule, "materializeFilter").mockResolvedValue({ viewName: "_kbi_filt_test", expiresAt: Date.now() + 300000 });
    vi.spyOn(clientModule, "dropFilterView").mockResolvedValue({ dropped: true });

    // Pre-populate filter chip AND entry with empty-string placeholder + materializing=false
    // (simulating post-clearMaterializing-on-error state).
    act(() => {
      useFilterStore.getState().addFilter(42, {
        column: "region",
        value: "EAST",
        dataType: "string",
        addedAt: 0,
      });
      useFilterViewStore.setState({
        views: {
          42: { viewName: "", expiresAt: 0, materializing: false, materializeVersion: 0, dashboardId: 1 },
        },
      });
    });

    const widget = makeWidget({
      type: "records",
      config: {
        table: "sales",
        tableId: 42,
        columns: "region, amount",
        drillDownColumn: "region",
        drillDownColumnType: "string",
        pageSize: 25,
      },
    });
    render(wrap(<WidgetRenderer widget={widget} />));

    // The page-fetch effect must run with FROM <table> (raw), not FROM (empty).
    await waitFor(() => expect(runSqlSpy).toHaveBeenCalled());
    const sqlString = String(runSqlSpy.mock.calls[0][0]);
    // Must NOT be the broken empty-FROM form.
    expect(sqlString).not.toMatch(/FROM\s+(?:LIMIT|ORDER|$)/i);
    // Must include FROM sales (the raw table fallback).
    expect(sqlString).toMatch(/FROM\s+sales/);
  });

  it("toast fires on first add with buildChipText format (column = 'value')", async () => {
    const { useToastStore } = await import("../../store/toast");
    const callLog: Array<[string, string | undefined]> = [];
    const realShowToast = useToastStore.getState().showToast;
    useToastStore.setState({
      showToast: (msg: string, kind?: "permission" | "info" | "error") => {
        callLog.push([msg, kind]);
        realShowToast(msg, kind);
      },
    } as Partial<ReturnType<typeof useToastStore.getState>>);

    vi.spyOn(clientModule, "runSql").mockResolvedValue(
      buildResponse(["region", "value"], [["EAST"], [10]]) as Record<string, unknown>,
    );
    vi.spyOn(clientModule, "materializeFilter").mockResolvedValue({ viewName: "_kbi_filt_test", expiresAt: Date.now() + 300000 });
    vi.spyOn(clientModule, "dropFilterView").mockResolvedValue({ dropped: true });

    const widget = makeWidget({
      type: "table",
      config: {
        sql: "SELECT region, COUNT(*) AS value FROM sales GROUP BY region",
        tableId: 42,
        drillDownColumn: "region",
        drillDownColumnType: "string",
      },
    });
    const { container } = render(wrap(<WidgetRenderer widget={widget} />));
    await waitFor(() => {
      expect(container.querySelectorAll("tbody tr").length).toBe(1);
    });

    const firstRow = container.querySelectorAll("tbody tr")[0] as HTMLTableRowElement;
    await act(async () => {
      firstRow.click();
      await new Promise((r) => setTimeout(r, 350));
    });

    const drillToastCalls = callLog.filter(([msg]) => msg === "region = 'EAST'");
    expect(drillToastCalls.length).toBe(1);
    // kind should be "info" (or undefined which defaults to info)
    const [, kind] = drillToastCalls[0];
    expect(kind === undefined || kind === "info").toBe(true);
  });

  it("toast SUPPRESSED on dedupe (re-click already-active value)", async () => {
    const callLog: string[] = [];
    const { useToastStore } = await import("../../store/toast");
    const realShowToast = useToastStore.getState().showToast;
    useToastStore.setState({
      showToast: (msg: string, kind?: "permission" | "info" | "error") => {
        callLog.push(msg);
        realShowToast(msg, kind);
      },
    } as Partial<ReturnType<typeof useToastStore.getState>>);

    // Pre-populate the same filter the click would attempt
    act(() => {
      useFilterStore.getState().addFilter(42, {
        column: "region",
        value: "EAST",
        dataType: "string",
        addedAt: 0,
      });
    });

    vi.spyOn(clientModule, "runSql").mockResolvedValue(
      buildResponse(["region", "value"], [["EAST"], [10]]) as Record<string, unknown>,
    );
    vi.spyOn(clientModule, "materializeFilter").mockResolvedValue({ viewName: "_kbi_filt_test", expiresAt: Date.now() + 300000 });
    vi.spyOn(clientModule, "dropFilterView").mockResolvedValue({ dropped: true });

    const widget = makeWidget({
      type: "table",
      config: {
        sql: "SELECT region, COUNT(*) AS value FROM sales GROUP BY region",
        tableId: 42,
        drillDownColumn: "region",
        drillDownColumnType: "string",
      },
    });
    const { container } = render(wrap(<WidgetRenderer widget={widget} />));
    await waitFor(() => {
      expect(container.querySelectorAll("tbody tr").length).toBe(1);
    });

    const firstRow = container.querySelectorAll("tbody tr")[0] as HTMLTableRowElement;
    await act(async () => {
      firstRow.click();
      await new Promise((r) => setTimeout(r, 350));
    });

    // Drill confirmation toast must NOT fire on dedupe (chip change is the feedback — but
    // here there's no chip change either; it's a true no-op)
    expect(callLog).not.toContain("region = 'EAST'");
  });

  it("toast SUPPRESSED on replace (same column different value)", async () => {
    const callLog: string[] = [];
    const { useToastStore } = await import("../../store/toast");
    const realShowToast = useToastStore.getState().showToast;
    useToastStore.setState({
      showToast: (msg: string, kind?: "permission" | "info" | "error") => {
        callLog.push(msg);
        realShowToast(msg, kind);
      },
    } as Partial<ReturnType<typeof useToastStore.getState>>);

    // Pre-populate a DIFFERENT value for the same column — click will REPLACE
    act(() => {
      useFilterStore.getState().addFilter(42, {
        column: "region",
        value: "WEST",
        dataType: "string",
        addedAt: 0,
      });
    });

    vi.spyOn(clientModule, "runSql").mockResolvedValue(
      buildResponse(["region", "value"], [["EAST"], [10]]) as Record<string, unknown>,
    );
    vi.spyOn(clientModule, "materializeFilter").mockResolvedValue({ viewName: "_kbi_filt_test", expiresAt: Date.now() + 300000 });
    vi.spyOn(clientModule, "dropFilterView").mockResolvedValue({ dropped: true });

    const widget = makeWidget({
      type: "table",
      config: {
        sql: "SELECT region, COUNT(*) AS value FROM sales GROUP BY region",
        tableId: 42,
        drillDownColumn: "region",
        drillDownColumnType: "string",
      },
    });
    const { container } = render(wrap(<WidgetRenderer widget={widget} />));
    await waitFor(() => {
      expect(container.querySelectorAll("tbody tr").length).toBe(1);
    });

    const firstRow = container.querySelectorAll("tbody tr")[0] as HTMLTableRowElement;
    await act(async () => {
      firstRow.click();
      await new Promise((r) => setTimeout(r, 350));
    });

    // Replace must succeed in the store
    const filters = useFilterStore.getState().filters[42] ?? [];
    expect(filters).toHaveLength(1);
    expect(filters[0].value).toBe("EAST");
    // ...but NO drill confirmation toast for the new value (chip change is the feedback)
    expect(callLog).not.toContain("region = 'EAST'");
  });
});

// ----- Phase 11: map widget routing (MAP-01) -----

describe("WidgetRenderer — map widget routing", () => {
  it("renders MapChartRenderer for widget.type === 'map' (bypasses aggregated SQL pipeline)", () => {
    const mapWidget: WidgetDto = {
      id: 99,
      dashboard_id: 1,
      title: "My Map",
      type: "map",
      position: 0,
      config: {
        tableId: 42,
        spatialMode: "latlon",
        latColumn: "",
        lonColumn: "",
        renderMode: "raster",
        basemap: "osm",
      },
      created_at: "2026-05-05T00:00:00Z",
      updated_at: "2026-05-05T00:00:00Z",
    };

    // Map widgets should NOT trigger runSql (they use WMS tiles, not aggregated SQL).
    const runSqlSpy = vi.spyOn(clientModule, "runSql");

    render(<WidgetRenderer widget={mapWidget} />);

    // MapChartRenderer renders the reconfigure overlay (old Phase 11 config — includedLayerIds absent)
    // Phase 12-05: old-config widgets with spatialMode set but includedLayerIds absent render this overlay.
    expect(screen.getByText(/This map needs to be reconfigured/i)).toBeInTheDocument();

    // No SQL fetch should be triggered for a map widget
    expect(runSqlSpy).not.toHaveBeenCalled();
  });

  // Phase 23 Plan 03 (CARD-V14-01): info-card routing — widget.type='info-card' bypasses
  // AggregatedWidgetRenderer (no SQL pipeline) and renders InfoCardRenderer (.widget-info-card).
  it("renders InfoCardRenderer for widget.type === 'info-card' (bypasses aggregated SQL pipeline)", () => {
    const infoCardWidget: WidgetDto = {
      id: 77,
      dashboard_id: 1,
      title: "Info",
      type: "info-card",
      position: 0,
      config: {},
      created_at: "2026-05-09T00:00:00Z",
      updated_at: "2026-05-09T00:00:00Z",
    };

    // Info-card widgets should NOT trigger runSql (they use POST /api/info/query, not SQL).
    const runSqlSpy = vi.spyOn(clientModule, "runSql");

    const { container } = render(<WidgetRenderer widget={infoCardWidget} tables={[]} />);

    // The .widget-info-card outer wrapper is rendered by InfoCardRenderer.
    expect(container.querySelector(".widget-info-card")).not.toBeNull();
    // No SQL fetch should be triggered for an info-card widget.
    expect(runSqlSpy).not.toHaveBeenCalled();
  });
});

// ----- Phase 15-02: materialize trigger + FROM-swap + badge + toast routing -----

describe("AggregatedWidgetRenderer — FILT-V13-01 (FROM-swap on materialize success)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    useFilterStore.getState().reset();
    useFilterViewStore.getState().reset();
  });

  it("substitutes FROM <table> with FROM <view> when combo entry has viewName (Phase 91: reads filterCombinationStore)", async () => {
    // Phase 91: Effect 1 table branch is gone — the orchestrator populates filterCombinationStore.
    // Simulate the orchestrator having run: pre-seed mockVizToHash + mockRegistry.
    // Widget id=1 (makeAggregatedWidget default), tableId=99, vizKey="w:1".
    const comboHash = "table:99:g|eq|\"A\"";
    mockVizToHash["w:1"] = comboHash;
    mockRegistry[comboHash] = {
      viewName: "_kbi_combo_c1234abcd",
      expiresAt: Date.now() + 5 * 60 * 1000,
      materializing: false,
    };

    vi.spyOn(clientModule, "runSql").mockResolvedValue(EMPTY_RESPONSE as unknown as Record<string, unknown>);
    vi.spyOn(clientModule, "dropFilterView").mockResolvedValue({ dropped: true });

    const widget = makeAggregatedWidget();
    render(wrap(<WidgetRenderer widget={widget} />));

    // runSql must have been called with the combo view name swapped in via FROM-swap.
    // materializeFilter is NOT called — orchestrator owns the table path after Phase 91.
    await waitFor(() => {
      const calls = (clientModule.runSql as ReturnType<typeof vi.fn>).mock.calls;
      const swapped = calls.some((args: unknown[]) =>
        typeof args[0] === "string" && (args[0] as string).includes("FROM _kbi_combo_c1234abcd")
      );
      expect(swapped).toBe(true);
    });
    expect(clientModule.materializeFilter).not.toHaveBeenCalled();
  });
});

describe("AggregatedWidgetRenderer — FILT-V13-03 (no filters → no materialize round-trip)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    useFilterStore.getState().reset();
    useFilterViewStore.getState().reset();
  });

  it("does NOT call materializeFilter when useFilterStore.filters[tableId] is empty", async () => {
    vi.spyOn(clientModule, "runSql").mockResolvedValue(EMPTY_RESPONSE as unknown as Record<string, unknown>);
    vi.spyOn(clientModule, "dropFilterView").mockResolvedValue({ dropped: true });

    const widget = makeAggregatedWidget();
    render(wrap(<WidgetRenderer widget={widget} />));

    // Wait through the debounce window — materializeFilter must NEVER fire
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(clientModule.materializeFilter).not.toHaveBeenCalled();

    // runSql should have been called with the RAW table SQL (no view swap)
    const calls = (clientModule.runSql as ReturnType<typeof vi.fn>).mock.calls;
    const rawTable = calls.some((args: unknown[]) =>
      typeof args[0] === "string" && (args[0] as string).includes("FROM ki_home.taxi")
    );
    expect(rawTable).toBe(true);
  });
});

describe("AggregatedWidgetRenderer — FILT-V13-04 (Filtering badge during materialize)", () => {
  // Phase 91: AggregatedWidgetRenderer no longer calls filterViewStore.markMaterializing for
  // table-bound widgets (the orchestrator owns combination view materialization).
  // FilteringBadge reads from filterViewStore.views[tableId]?.materializing — the badge will
  // be driven by the orchestrator's writes to filterCombinationStore in subsequent phases.
  // For now, the badge behavior (Phase 95 COMM-V118-01) is out of Phase 91 scope.
  // This test verifies the basic rendering wiring is intact (badge does not error when rendered).
  afterEach(() => {
    vi.restoreAllMocks();
    useFilterStore.getState().reset();
    useFilterViewStore.getState().reset();
  });

  it("FilteringBadge renders null (not materializing) when combo entry is absent / materializing=false", async () => {
    vi.spyOn(clientModule, "runSql").mockResolvedValue(EMPTY_RESPONSE as unknown as Record<string, unknown>);
    vi.spyOn(clientModule, "dropFilterView").mockResolvedValue({ dropped: true });

    const widget = makeAggregatedWidget();
    render(wrap(
      <>
        <FilteringBadge tableId={99} />
        <WidgetRenderer widget={widget} />
      </>
    ));

    // Badge must not crash and must not show "Filtering..." (no filterViewStore.markMaterializing fires
    // for table widgets in Phase 91 — orchestrator-owned path).
    await new Promise((r) => setTimeout(r, 100));
    expect(screen.queryByText("Filtering...")).toBeNull();
  });
});

describe("AggregatedWidgetRenderer — toast routing on materialize failure", () => {
  // Phase 91: AggregatedWidgetRenderer no longer calls materializeFilter for table widgets.
  // Toast on materialize failure is now handled by the orchestrator (useCombinationOrchestrator).
  // This describe block is kept as a no-op placeholder; the orchestrator-side toast is tested
  // in useCombinationOrchestrator.spec.ts. The dv path still calls materializeFilter — see DV tests.
  afterEach(() => {
    vi.restoreAllMocks();
    useFilterStore.getState().reset();
    useFilterViewStore.getState().reset();
  });

  it("Phase 91: materializeFilter is NOT called from AggregatedWidgetRenderer for table-bound widgets (orchestrator owns toast/error)", async () => {
    vi.spyOn(clientModule, "runSql").mockResolvedValue(EMPTY_RESPONSE as unknown as Record<string, unknown>);
    vi.spyOn(clientModule, "dropFilterView").mockResolvedValue({ dropped: true });

    useFilterStore.getState().addFilter(99, {
      column: "g", value: "A", dataType: "string", addedAt: Date.now(),
    });

    render(wrap(<WidgetRenderer widget={makeAggregatedWidget()} />));

    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(clientModule.materializeFilter).not.toHaveBeenCalled();
  });
});

// ----- Phase 15-03: RecordsTableRenderer FROM-swap consumer (FILT-V13-02) -----

const makeRecordsWidget = (overrides: Partial<WidgetDto> = {}): WidgetDto => ({
  id: 2,
  dashboard_id: 1,
  title: "Records",
  type: "records",
  position: 1,
  config: { table: "ki_home.taxi", tableId: 99, columns: "g,value", pageSize: 25 },
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
  ...overrides,
});

describe("RecordsTableRenderer — FILT-V13-02 (FROM-swap on page + count queries)", () => {
  beforeEach(() => {
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockReset();
    useFilterStore.getState().reset();
    useFilterViewStore.getState().reset();
  });

  it("queries raw FROM <table> when no view entry exists for the tableId", async () => {
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue({
      column_headers: ["g", "value"],
      column_1: ["A"],
      column_2: [10],
    });

    render(wrap(<WidgetRenderer widget={makeRecordsWidget()} />));

    await waitFor(() => {
      const calls = (clientModule.runSql as ReturnType<typeof vi.fn>).mock.calls;
      const rawPage = calls.some(
        (args) => typeof args[0] === "string" && args[0].includes("FROM ki_home.taxi") && args[0].includes("LIMIT 25")
      );
      const rawCount = calls.some(
        (args) => typeof args[0] === "string" && args[0].includes("SELECT COUNT(*) AS total FROM ki_home.taxi")
      );
      expect(rawPage).toBe(true);
      expect(rawCount).toBe(true);
    });
  });

  it("queries FROM <viewName> on page-fetch SQL when viewName is set", async () => {
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue({
      column_headers: ["g", "value"],
      column_1: ["A"],
      column_2: [10],
    });
    // Phase 96-01: RecordsTableRenderer reads filterCombinationStore, not filterViewStore.
    // Seed a combo entry for vizKey "w:2" (makeRecordsWidget id=2).
    const comboHash = "table:99:g|eq|A";
    mockVizToHash["w:2"] = comboHash;
    mockRegistry[comboHash] = { viewName: "_kbi_filt_v1", expiresAt: Date.now() + 300000, materializing: false };

    render(wrap(<WidgetRenderer widget={makeRecordsWidget()} />));

    await waitFor(() => {
      const calls = (clientModule.runSql as ReturnType<typeof vi.fn>).mock.calls;
      const swappedPage = calls.some(
        (args) => typeof args[0] === "string" && args[0].includes("FROM _kbi_filt_v1") && args[0].includes("LIMIT 25")
      );
      expect(swappedPage).toBe(true);
    });
  });

  it("queries FROM <viewName> on COUNT(*) SQL when viewName is set (count narrows)", async () => {
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue({
      column_headers: ["total"],
      column_1: [12345],
    });
    // Phase 96-01: seed combo store for vizKey "w:2".
    const comboHash = "table:99:g|eq|A";
    mockVizToHash["w:2"] = comboHash;
    mockRegistry[comboHash] = { viewName: "_kbi_filt_v1", expiresAt: Date.now() + 300000, materializing: false };

    render(wrap(<WidgetRenderer widget={makeRecordsWidget()} />));

    await waitFor(() => {
      const calls = (clientModule.runSql as ReturnType<typeof vi.fn>).mock.calls;
      const swappedCount = calls.some(
        (args) => typeof args[0] === "string" && args[0] === "SELECT COUNT(*) AS total FROM _kbi_filt_v1"
      );
      expect(swappedCount).toBe(true);
    });
  });

  it("re-fires COUNT(*) effect when viewName changes (Pitfall 7 — dep array fix)", async () => {
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue({
      column_headers: ["total"],
      column_1: [50000],
    });

    const { rerender } = render(wrap(<WidgetRenderer widget={makeRecordsWidget()} />));

    // Initial mount — count should fire with raw table (no combo entry yet)
    await waitFor(() => {
      const calls = (clientModule.runSql as ReturnType<typeof vi.fn>).mock.calls;
      const initialCount = calls.some(
        (args) => typeof args[0] === "string" && args[0] === "SELECT COUNT(*) AS total FROM ki_home.taxi"
      );
      expect(initialCount).toBe(true);
    });

    // Phase 96-01: activate view via combo store — bump combinationVersion so
    // recordsComboKey selector change drives the dep-array re-fire (Pitfall 7 pattern).
    const comboHash = "table:99:g|eq|A";
    mockVizToHash["w:2"] = comboHash;
    mockRegistry[comboHash] = { viewName: "_kbi_filt_v1", expiresAt: Date.now() + 300000, materializing: false };
    mockCombinationVersion = 1;
    rerender(wrap(<WidgetRenderer widget={makeRecordsWidget()} />));

    await waitFor(() => {
      const calls = (clientModule.runSql as ReturnType<typeof vi.fn>).mock.calls;
      const swappedCount = calls.some(
        (args) => typeof args[0] === "string" && args[0] === "SELECT COUNT(*) AS total FROM _kbi_filt_v1"
      );
      expect(swappedCount).toBe(true);
    });
  });

  // Phase 96-01 GAP 2: RecordsTableRenderer is no longer a materialize trigger — the
  // combination orchestrator is the SOLE trigger. RecordsTableRenderer is a pure consumer:
  // it reads the combo store via vizToHash and never calls materializeFilter or dropFilterView.
  it("does NOT call materializeFilter when active column chip filters exist (Phase 96-01: orchestrator is sole trigger)", async () => {
    (clientModule.materializeFilter as ReturnType<typeof vi.fn>).mockReset();
    (clientModule.dropFilterView as ReturnType<typeof vi.fn>).mockReset();
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue({
      column_headers: ["g", "value"],
      column_1: ["A"],
      column_2: [10],
    });

    useFilterStore.getState().addFilter(99, {
      column: "g", value: "A", dataType: "string", addedAt: Date.now(),
    });

    render(wrap(<WidgetRenderer widget={makeRecordsWidget()} />));

    // Wait well past any debounce window
    await new Promise((resolve) => setTimeout(resolve, 600));

    // RecordsTableRenderer must NOT call materializeFilter — orchestrator owns table materializes.
    expect(clientModule.materializeFilter).not.toHaveBeenCalled();
    // Neither should it call dropFilterView.
    expect(clientModule.dropFilterView).not.toHaveBeenCalled();
  });

  it("does NOT call dropFilterView when no column filters AND no spatial shapes apply (Phase 96-01: orchestrator is sole trigger)", async () => {
    (clientModule.materializeFilter as ReturnType<typeof vi.fn>).mockReset();
    (clientModule.dropFilterView as ReturnType<typeof vi.fn>).mockReset();
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue({
      column_headers: ["g", "value"],
      column_1: ["A"],
      column_2: [10],
    });

    // No column filters, no shapes.
    useFilterStore.getState().reset();
    useSpatialFilterStore.getState().reset();

    render(wrap(<WidgetRenderer widget={makeRecordsWidget()} />));

    await new Promise((resolve) => setTimeout(resolve, 600));

    // RecordsTableRenderer must NOT call dropFilterView — orchestrator owns all DROP calls.
    expect(clientModule.materializeFilter).not.toHaveBeenCalled();
    expect(clientModule.dropFilterView).not.toHaveBeenCalled();
  });
});

// ----- Phase 15-04: TTL recovery — proactive (LIFE-V13-01) + reactive (LIFE-V13-02) -----

describe("AggregatedWidgetRenderer — LIFE-V13-01 (proactive TTL expiry)", () => {
  beforeEach(() => {
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockReset();
    (clientModule.materializeFilter as ReturnType<typeof vi.fn>).mockReset();
    (clientModule.dropFilterView as ReturnType<typeof vi.fn>).mockReset();
    useFilterStore.getState().reset();
    useFilterViewStore.getState().reset();
  });

  it("clears expired combo entry BEFORE running chart query (Phase 91: clearEntry via filterCombinationStore)", async () => {
    // Phase 91: proactive expiry now calls filterCombinationStore.getState().clearEntry(comboHash).
    // Seed an expired combo entry in the mock state.
    const comboHash = "table:99:g|eq|\"A\"";
    mockVizToHash["w:1"] = comboHash;
    mockRegistry[comboHash] = {
      viewName: "_kbi_combo_c_expired",
      expiresAt: Date.now() - 1000, // 1 second ago — expired
      materializing: false,
    };

    // Track clearEntry calls via a spy on the mock's getState().clearEntry.
    // The clearEntry spy is fresh per beforeEach (vi.clearAllMocks() clears vi.fn() mocks).
    const { useFilterCombinationStore } = await import("../../store/filterCombinationStore");
    const clearEntrySpy = vi.fn();
    (useFilterCombinationStore as unknown as { getState: () => Record<string, unknown> }).getState = () => ({
      vizToHash: mockVizToHash,
      registry: mockRegistry,
      combinationVersion: mockCombinationVersion,
      clearEntry: clearEntrySpy,
    });

    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue({
      column_headers: ["g", "value"], column_1: ["A"], column_2: [10],
    });

    render(wrap(<WidgetRenderer widget={makeAggregatedWidget()} />));

    // Wait for clearEntry to be fired (effect runs on mount; clearEntry is called synchronously within effect)
    await waitFor(() => {
      expect(clearEntrySpy).toHaveBeenCalledWith(comboHash);
    }, { timeout: 500 });
  });

  it("does NOT clear entry when expiresAt is in the future (no proactive trigger)", async () => {
    // Seed a non-expired combo entry.
    const comboHash = "table:99:g|eq|\"A\"";
    mockVizToHash["w:1"] = comboHash;
    mockRegistry[comboHash] = {
      viewName: "_kbi_combo_c_fresh",
      expiresAt: Date.now() + 60000, // 60s in future
      materializing: false,
    };

    const { useFilterCombinationStore } = await import("../../store/filterCombinationStore");
    const clearEntrySpy = vi.fn();
    (useFilterCombinationStore as unknown as { getState: () => Record<string, unknown> }).getState = () => ({
      vizToHash: mockVizToHash,
      registry: mockRegistry,
      combinationVersion: mockCombinationVersion,
      clearEntry: clearEntrySpy,
    });

    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue({
      column_headers: ["g", "value"], column_1: ["A"], column_2: [10],
    });

    render(wrap(<WidgetRenderer widget={makeAggregatedWidget()} />));

    // Wait through any microtask flush — clearEntry must NOT have been called.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(clearEntrySpy).not.toHaveBeenCalled();
  });
});

describe("RecordsTableRenderer — LIFE-V13-01 (proactive TTL expiry, both effects)", () => {
  beforeEach(() => {
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockReset();
    useFilterStore.getState().reset();
    useFilterViewStore.getState().reset();
  });

  it("page-fetch effect clears expired combo entry before running its runSql", async () => {
    // Phase 96-01: RecordsTableRenderer now reads filterCombinationStore, not filterViewStore.
    // Seed an expired combo entry for vizKey "w:2" (makeRecordsWidget id=2).
    const comboHash = "table:99:g|eq|A";
    mockVizToHash["w:2"] = comboHash;
    mockRegistry[comboHash] = { viewName: "_kbi_filt_v1", expiresAt: Date.now() - 1000, materializing: false };

    const { useFilterCombinationStore } = await import("../../store/filterCombinationStore");
    const clearEntrySpy = vi.fn();
    (useFilterCombinationStore as unknown as { getState: () => Record<string, unknown> }).getState = () => ({
      vizToHash: mockVizToHash,
      registry: mockRegistry,
      combinationVersion: mockCombinationVersion,
      clearEntry: clearEntrySpy,
    });

    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue({
      column_headers: ["g", "value"], column_1: ["A"], column_2: [10],
    });

    render(wrap(<WidgetRenderer widget={makeRecordsWidget()} />));

    // Page-fetch effect must call clearEntry for the expired hash.
    await waitFor(() => {
      expect(clearEntrySpy).toHaveBeenCalledWith(comboHash);
    }, { timeout: 500 });
  });
});

describe("AggregatedWidgetRenderer — LIFE-V13-02 (reactive isViewNotFoundError max-1-retry)", () => {
  beforeEach(() => {
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockReset();
    (clientModule.materializeFilter as ReturnType<typeof vi.fn>).mockReset();
    (clientModule.dropFilterView as ReturnType<typeof vi.fn>).mockReset();
    useFilterStore.getState().reset();
    useFilterViewStore.getState().reset();
  });

  it("Phase 91: on view-not-found, calls clearEntry(comboHash) + falls through to raw base table (no inline re-materialize)", async () => {
    // Phase 91: LIFE-V13-02 no longer calls materializeFilter inline for table widgets.
    // Instead: clearEntry(comboHash) signals the orchestrator to re-materialize; widget queries
    // raw base table immediately (no flash of error). Pitfall 3 lock: max 1 retry per invocation.
    const comboHash = "table:99:g|eq|\"A\"";
    mockVizToHash["w:1"] = comboHash;
    mockRegistry[comboHash] = {
      viewName: "_kbi_combo_c_stale",
      expiresAt: Date.now() + 60000,
      materializing: false,
    };

    const { useFilterCombinationStore } = await import("../../store/filterCombinationStore");
    const clearEntrySpy = vi.fn();
    (useFilterCombinationStore as unknown as { getState: () => Record<string, unknown> }).getState = () => ({
      vizToHash: mockVizToHash,
      registry: mockRegistry,
      combinationVersion: mockCombinationVersion,
      clearEntry: clearEntrySpy,
    });

    let runSqlCallCount = 0;
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockImplementation((sql: string) => {
      runSqlCallCount++;
      // First call (with the combo view name) → view-not-found.
      if (sql.includes("FROM _kbi_combo_c_stale") && runSqlCallCount === 1) {
        return Promise.reject(new Error("SqlEngine: Object '_kbi_combo_c_stale' not found (S/SDc:1513)"));
      }
      return Promise.resolve({
        column_headers: ["g", "value"], column_1: ["A"], column_2: [10],
      });
    });

    render(wrap(<WidgetRenderer widget={makeAggregatedWidget()} />));

    // clearEntry must have fired for the stale hash.
    await waitFor(() => {
      expect(clearEntrySpy).toHaveBeenCalledWith(comboHash);
    }, { timeout: 1500 });

    // runSql must have been called twice: first with the combo view (rejected), then with raw table.
    await waitFor(() => {
      const calls = (clientModule.runSql as ReturnType<typeof vi.fn>).mock.calls;
      const rawCall = calls.some(
        (args) => typeof args[0] === "string" && !(args[0] as string).includes("_kbi_combo_c_stale")
      );
      expect(rawCall).toBe(true);
    }, { timeout: 1500 });

    // materializeFilter must NOT have been called — orchestrator owns table materialize.
    expect(clientModule.materializeFilter).not.toHaveBeenCalled();
  });

  it("max-1-retry — second view-not-found for base-table falls through silently (Pitfall 3 lock: no infinite loop)", async () => {
    // Phase 91: after clearEntry the widget queries the base table.
    // If the base table query also fails (non-view error), it just surfaces normally.
    // The retried=true flag prevents a second LIFE-V13-02 loop.
    const comboHash = "table:99:g|eq|\"A\"";
    mockVizToHash["w:1"] = comboHash;
    mockRegistry[comboHash] = {
      viewName: "_kbi_combo_c_stale",
      expiresAt: Date.now() + 60000,
      materializing: false,
    };

    const { useFilterCombinationStore } = await import("../../store/filterCombinationStore");
    (useFilterCombinationStore as unknown as { getState: () => Record<string, unknown> }).getState = () => ({
      vizToHash: mockVizToHash,
      registry: mockRegistry,
      combinationVersion: mockCombinationVersion,
      clearEntry: vi.fn(),
    });

    let runSqlCallCount = 0;
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockImplementation(() => {
      runSqlCallCount++;
      if (runSqlCallCount <= 2) {
        return Promise.reject(new Error("SqlEngine: Object 'whatever' not found (S/SDc:1513)"));
      }
      return Promise.resolve({ column_headers: ["g", "value"], column_1: ["A"], column_2: [10] });
    });

    render(wrap(<WidgetRenderer widget={makeAggregatedWidget()} />));

    // Wait for the retry fallthrough to complete — must not loop infinitely.
    await waitFor(() => {
      expect((clientModule.runSql as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThanOrEqual(2);
    }, { timeout: 2500 });

    // Phase 91: materializeFilter NOT called.
    expect(clientModule.materializeFilter).not.toHaveBeenCalled();
  });

  it("non-view-not-found error → no clearEntry, no retry, error surfaces normally", async () => {
    // Seed combo entry (widget queries combo view first).
    const comboHash = "table:99:g|eq|\"A\"";
    mockVizToHash["w:1"] = comboHash;
    mockRegistry[comboHash] = {
      viewName: "_kbi_combo_c1",
      expiresAt: Date.now() + 60000,
      materializing: false,
    };

    const { useFilterCombinationStore } = await import("../../store/filterCombinationStore");
    const clearEntrySpy = vi.fn();
    (useFilterCombinationStore as unknown as { getState: () => Record<string, unknown> }).getState = () => ({
      vizToHash: mockVizToHash,
      registry: mockRegistry,
      combinationVersion: mockCombinationVersion,
      clearEntry: clearEntrySpy,
    });

    (clientModule.runSql as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("Internal server error"));

    render(wrap(<WidgetRenderer widget={makeAggregatedWidget()} />));

    // Error surfaces normally (non-view-not-found).
    await waitFor(() => {
      expect(screen.getByText("Internal server error")).toBeInTheDocument();
    }, { timeout: 1500 });

    // clearEntry must NOT have been called (non-recoverable error, not a view-not-found).
    expect(clearEntrySpy).not.toHaveBeenCalled();
  });
});

// ----- Phase 17-02: pre-materialize suspend gate -----

describe("AggregatedWidgetRenderer — Phase 17-02 / Phase 91 combo-store suspend gate", () => {
  // Phase 91: the suspend gate for table-bound widgets moved from filterViewStore.materializing
  // to comboEntry?.materializing (read imperatively from filterCombinationStore.getState()).
  // Tests updated to seed mockRegistry instead of filterViewStore.
  beforeEach(() => {
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockReset();
    (clientModule.materializeFilter as ReturnType<typeof vi.fn>).mockReset();
    (clientModule.dropFilterView as ReturnType<typeof vi.fn>).mockReset();
    useFilterStore.getState().reset();
    useFilterViewStore.getState().reset();
  });

  it("Phase 91: no chart SQL fires when comboEntry.materializing=true (suspend gate from combo store)", async () => {
    // Seed combo entry with materializing=true (simulates orchestrator in flight).
    const comboHash = "table:99:g|eq|\"A\"";
    mockVizToHash["w:1"] = comboHash;
    mockRegistry[comboHash] = {
      viewName: "",  // empty while materializing
      expiresAt: 0,
      materializing: true,
    };

    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue(EMPTY_RESPONSE as unknown as Record<string, unknown>);

    render(wrap(<WidgetRenderer widget={makeAggregatedWidget()} />));

    // Wait briefly — runSql must NOT fire while materializing=true.
    await new Promise((r) => setTimeout(r, 100));
    expect(clientModule.runSql).not.toHaveBeenCalled();
  });

  it("Phase 91: Effect 2 fires with combo viewName via FROM-swap when materializing=false (no over-suppression)", async () => {
    // Seed a ready combo entry (materializing=false, viewName populated).
    const comboHash = "table:99:g|eq|\"A\"";
    mockVizToHash["w:1"] = comboHash;
    mockRegistry[comboHash] = {
      viewName: "_kbi_combo_c_present",
      expiresAt: Date.now() + 300000,
      materializing: false,
    };

    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue(EMPTY_RESPONSE as unknown as Record<string, unknown>);

    render(wrap(<WidgetRenderer widget={makeAggregatedWidget()} />));

    // Effect 2 should fire with the combo view name substituted via FROM-swap.
    await waitFor(() => {
      const calls = (clientModule.runSql as ReturnType<typeof vi.fn>).mock.calls;
      const swapped = calls.some(
        (args) => typeof args[0] === "string" && (args[0] as string).includes("_kbi_combo_c_present")
      );
      expect(swapped).toBe(true);
    }, { timeout: 1500 });
  });

  it("Phase 91: when no combo entry (NOFILTER / first-tick), chart queries base table immediately", async () => {
    // mockVizToHash is empty → orchestrator not yet run → base table path.
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue(EMPTY_RESPONSE as unknown as Record<string, unknown>);

    render(wrap(<WidgetRenderer widget={makeAggregatedWidget()} />));

    // runSql should fire immediately with raw FROM <table>.
    await waitFor(() => {
      const calls = (clientModule.runSql as ReturnType<typeof vi.fn>).mock.calls;
      const rawCall = calls.some(
        (args) => typeof args[0] === "string" && (args[0] as string).includes("FROM ki_home.taxi")
      );
      expect(rawCall).toBe(true);
    }, { timeout: 1500 });

    // materializeFilter must NOT have been called.
    expect(clientModule.materializeFilter).not.toHaveBeenCalled();
  });
});

// ============================================================================
// COMBO-V118-04 — default accept-all → byte-identical read behavior (Phase 91)
// ============================================================================
// Proves: table-bound AggregatedWidgetRenderer reads its view name from
// filterCombinationStore (vizToHash → registry), NOT from filterViewStore.
// Default accept-all config means all widgets on a table share the same hash →
// one combo view → byte-identical to v1.17 read behavior (different view name
// suffix _c<hash8> vs _kbi_filt_..., but same data source).
describe("COMBO-V118-04 — default accept-all → byte-identical read behavior", () => {
  beforeEach(() => {
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockReset();
    (clientModule.materializeFilter as ReturnType<typeof vi.fn>).mockReset();
    useFilterStore.getState().reset();
    useFilterViewStore.getState().reset();
  });

  it("table-bound widget reads combo viewName via FROM-swap (not filterViewStore)", async () => {
    // Pre-seed combo store with a real entry. Also pre-seed filterViewStore with a DIFFERENT
    // view name to prove the table-path reads from combo, not filterViewStore.
    const comboHash = "table:99:g|eq|\"A\"";
    mockVizToHash["w:1"] = comboHash;
    mockRegistry[comboHash] = {
      viewName: "_kbi_combo_c1234abcd",
      expiresAt: Date.now() + 300000,
      materializing: false,
    };
    // filterViewStore view with a DIFFERENT name — must NOT appear in any runSql call.
    useFilterViewStore.getState().setView(
      99,
      { viewName: "_kbi_filt_legacy_view", expiresAt: Date.now() + 300000 },
      1
    );

    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue(EMPTY_RESPONSE as unknown as Record<string, unknown>);

    const widget = makeAggregatedWidget(); // widget.id=1, config.tableId=99
    render(wrap(<WidgetRenderer widget={widget} />));

    // runSql must be called with the COMBO view name, not the legacy filterViewStore view name.
    await waitFor(() => {
      const calls = (clientModule.runSql as ReturnType<typeof vi.fn>).mock.calls;
      const usedCombo = calls.some(
        (args) => typeof args[0] === "string" && (args[0] as string).includes("FROM _kbi_combo_c1234abcd")
      );
      expect(usedCombo).toBe(true);
    }, { timeout: 1000 });

    // The legacy filterViewStore view name must NOT appear in any SQL call.
    const allSqlCalls = (clientModule.runSql as ReturnType<typeof vi.fn>).mock.calls;
    for (const [sql] of allSqlCalls) {
      expect(String(sql)).not.toContain("_kbi_filt_legacy_view");
    }
  });

  it("NOFILTER (vizToHash undefined / no entry) → base table, no FROM-swap", async () => {
    // mockVizToHash is empty → no combo hash → base table path.
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue(EMPTY_RESPONSE as unknown as Record<string, unknown>);

    const widget = makeAggregatedWidget();
    render(wrap(<WidgetRenderer widget={widget} />));

    await waitFor(() => {
      const calls = (clientModule.runSql as ReturnType<typeof vi.fn>).mock.calls;
      const rawTable = calls.some(
        (args) => typeof args[0] === "string" && (args[0] as string).includes("FROM ki_home.taxi")
      );
      expect(rawTable).toBe(true);
    }, { timeout: 1000 });

    // No combo view name suffix should appear.
    const allSqlCalls = (clientModule.runSql as ReturnType<typeof vi.fn>).mock.calls;
    for (const [sql] of allSqlCalls) {
      expect(String(sql)).not.toContain("_kbi_combo_");
    }
  });

  it("materializing combo → suspend gate, no runSql fires during materialization window", async () => {
    // Seed combo entry with materializing=true (orchestrator in flight).
    const comboHash = "table:99:g|eq|\"A\"";
    mockVizToHash["w:1"] = comboHash;
    mockRegistry[comboHash] = {
      viewName: "",  // empty while materializing
      expiresAt: 0,
      materializing: true,
    };

    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue(EMPTY_RESPONSE as unknown as Record<string, unknown>);

    const widget = makeAggregatedWidget();
    render(wrap(<WidgetRenderer widget={widget} />));

    // Wait briefly — runSql must NOT fire while materializing=true.
    await new Promise((r) => setTimeout(r, 100));
    expect(clientModule.runSql).not.toHaveBeenCalled();
  });

  it("Phase 94: dv-bound widget reads combo viewName from filterCombinationStore (NOT filterViewStore.dvViews)", async () => {
    // Phase 94 (FSCOPE-V118-03): the combo store IS now consulted for dv-bound widgets.
    // When a dv-combination entry exists in the combo store, it takes precedence over the raw dv view.
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue(EMPTY_RESPONSE as unknown as Record<string, unknown>);

    const dvBoundWidget = makeAggregatedWidget({
      id: 1,
      config: {
        sql: "SELECT g, COUNT(*) AS value FROM ki_home.taxi GROUP BY g LIMIT 100",
        tableId: 99,
        dynamicViewId: 7,
      },
    });

    // Set up dv store: materialized with a known viewName (raw dv fallback).
    useDynamicViewStore.getState().setView(7, {
      viewName: "_kbi_dv_u1_d1_7",
      status: "materialized",
      expiresAt: Date.now() + 300000,
    });

    // Pre-populate combo store with a dv-combination entry (simulates orchestrator having run).
    const dvHash = "dv:7:g|eq|\"A\"";
    mockVizToHash["w:1"] = dvHash;
    mockRegistry[dvHash] = {
      viewName: "_kbi_filt_dv7_c1234abcd",
      expiresAt: Date.now() + 300000,
      materializing: false,
    };

    render(wrap(<WidgetRenderer widget={dvBoundWidget} />, 1, [], [
      { id: 7, dashboard_id: 1, source_table_id: 99, name: "DV", template_sql: "SELECT * FROM {view}", max_records: 10000, columns_json: null, created_at: "", updated_at: "" },
    ]));

    // runSql must be called with the DV COMBO view name (not the raw dv view).
    await waitFor(() => {
      const calls = (clientModule.runSql as ReturnType<typeof vi.fn>).mock.calls;
      const usedCombo = calls.some(
        (args) => typeof args[0] === "string" && (args[0] as string).includes("FROM _kbi_filt_dv7_c1234abcd")
      );
      expect(usedCombo).toBe(true);
    }, { timeout: 1000 });

    // Raw dv view name must NOT appear (combo takes precedence).
    const allSqlCalls = (clientModule.runSql as ReturnType<typeof vi.fn>).mock.calls;
    for (const [sql] of allSqlCalls) {
      expect(String(sql)).not.toContain("FROM _kbi_dv_u1_d1_7");
    }
  });

  it("Phase 94: dv-bound widget with NO combo entry (Case C) falls back to raw dv view", async () => {
    // When vizToHash["w:<id>"] is undefined (NOFILTER/no-combo), fall back to raw dv view.
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue(EMPTY_RESPONSE as unknown as Record<string, unknown>);

    const dvBoundWidget = makeAggregatedWidget({
      id: 1,
      config: {
        sql: "SELECT g, COUNT(*) AS value FROM ki_home.taxi GROUP BY g LIMIT 100",
        tableId: 99,
        dynamicViewId: 7,
      },
    });

    // Set up dv store: materialized with a known viewName.
    useDynamicViewStore.getState().setView(7, {
      viewName: "_kbi_dv_u1_d1_7",
      status: "materialized",
      expiresAt: Date.now() + 300000,
    });
    // mockVizToHash is empty — no combo entry → Case C (no dvFilters / NOFILTER)

    render(wrap(<WidgetRenderer widget={dvBoundWidget} />, 1, [], [
      { id: 7, dashboard_id: 1, source_table_id: 99, name: "DV", template_sql: "SELECT * FROM {view}", max_records: 10000, columns_json: null, created_at: "", updated_at: "" },
    ]));

    // runSql must be called with the raw dv view name (combo fallback).
    await waitFor(() => {
      const calls = (clientModule.runSql as ReturnType<typeof vi.fn>).mock.calls;
      const usedRaw = calls.some(
        (args) => typeof args[0] === "string" && (args[0] as string).includes("FROM _kbi_dv_u1_d1_7")
      );
      expect(usedRaw).toBe(true);
    }, { timeout: 1000 });
  });

  it("Phase 94: dv-bound widget with combo entry materializing=true → suspend gate fires (no runSql)", async () => {
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue(EMPTY_RESPONSE as unknown as Record<string, unknown>);

    const dvBoundWidget = makeAggregatedWidget({
      id: 1,
      config: {
        sql: "SELECT g, COUNT(*) AS value FROM ki_home.taxi GROUP BY g LIMIT 100",
        tableId: 99,
        dynamicViewId: 7,
      },
    });

    useDynamicViewStore.getState().setView(7, {
      viewName: "_kbi_dv_u1_d1_7",
      status: "materialized",
      expiresAt: Date.now() + 300000,
    });

    // Seed combo entry with materializing=true — suspend gate should fire.
    const dvHash = "dv:7:g|eq|\"A\"";
    mockVizToHash["w:1"] = dvHash;
    mockRegistry[dvHash] = {
      viewName: "",
      expiresAt: 0,
      materializing: true,
    };

    render(wrap(<WidgetRenderer widget={dvBoundWidget} />, 1, [], [
      { id: 7, dashboard_id: 1, source_table_id: 99, name: "DV", template_sql: "SELECT * FROM {view}", max_records: 10000, columns_json: null, created_at: "", updated_at: "" },
    ]));

    // runSql must NOT fire while dv combo is materializing.
    await new Promise((r) => setTimeout(r, 100));
    expect(clientModule.runSql).not.toHaveBeenCalled();
  });
});

describe("Phase 30 — spatial materialize trigger (MAT-V15-01/02/03 — Phase 91 updated)", () => {
  // Phase 91: AggregatedWidgetRenderer Effect 1 table branch is REMOVED.
  // The orchestrator (useCombinationOrchestrator) now owns ALL table-bound materialize calls.
  // These tests are updated to reflect: AggregatedWidgetRenderer NEVER calls materializeFilter
  // or dropFilterView for table-bound widgets. That responsibility lives in the orchestrator hook.
  // RecordsTableRenderer's own Effect 1 (still present) continues calling these for records widgets.

  const tableId = 99;

  beforeEach(() => {
    useSpatialFilterStore.getState().reset();
    useFilterViewStore.getState().reset();
    (clientModule.runSql as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({});
    (clientModule.materializeFilter as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      viewName: "_kbi_filt_x",
      expiresAt: Date.now() + 60_000,
    });
    (clientModule.dropFilterView as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ dropped: true });
  });

  it("Phase 91: AggregatedWidgetRenderer does NOT call materializeFilter for table-bound widgets — even with column filters (orchestrator owns it)", async () => {
    const widget = makeAggregatedWidget({ id: 1, config: { sql: "SELECT 1", tableId } });
    act(() => {
      useFilterStore.getState().addFilter(tableId, {
        column: "zone", value: "East", dataType: "string", sourceWidgetId: 1, addedAt: 0,
      });
    });
    render(wrap(<WidgetRenderer widget={widget} />, 1, []));
    // Wait through the Effect 1 debounce window (300ms) plus a buffer.
    await new Promise((r) => setTimeout(r, 500));
    // materializeFilter must NOT be called from AggregatedWidgetRenderer (orchestrator owns it).
    expect(clientModule.materializeFilter).not.toHaveBeenCalled();
  });

  it("Phase 91: AggregatedWidgetRenderer does NOT call materializeFilter even with spatial shapes + eligible target", async () => {
    const targetWidget: import("../../api/client").WidgetDto = {
      id: 100, dashboard_id: 1, title: "Map", type: "map", position: 0,
      config: { spatialTargets: [{ tableId, spatialMode: "latlon", lonCol: "lon", latCol: "lat" }] } as unknown as Record<string, unknown>,
      created_at: "2026-05-12T00:00:00Z", updated_at: "2026-05-12T00:00:00Z",
    };
    const widget = makeAggregatedWidget({ id: 1, config: { sql: "SELECT 1", tableId } });
    act(() => {
      useFilterStore.getState().addFilter(tableId, {
        column: "zone", value: "East", dataType: "string", sourceWidgetId: 1, addedAt: 0,
      });
      useSpatialFilterStore.getState().addShape({
        type: "bbox", wkt: "POLYGON((0 0,1 0,1 1,0 1,0 0))", measurement: "1km × 1km",
      });
    });
    render(wrap(<WidgetRenderer widget={widget} />, 1, [targetWidget]));
    await new Promise((r) => setTimeout(r, 500));
    expect(clientModule.materializeFilter).not.toHaveBeenCalled();
  });

  it("Phase 91: AggregatedWidgetRenderer does NOT call dropFilterView for table-bound widgets (no Effect 1 table branch)", async () => {
    const widget = makeAggregatedWidget({ id: 1, config: { sql: "SELECT 1", tableId } });
    render(wrap(<WidgetRenderer widget={widget} />, 1, []));
    await new Promise((r) => setTimeout(r, 500));
    // dropFilterView must NOT be called from AggregatedWidgetRenderer for table-bound widgets.
    expect(clientModule.dropFilterView).not.toHaveBeenCalled();
  });
});

// ============================================================================
// Phase 35 Plan 05 (DV-V16-13/14): dynamic-view branches — 5-state + orphan
// ============================================================================
//
// AggregatedWidgetRenderer + RecordsTableRenderer status-aware rendering when
// widget.config.dynamicViewId is set. Covers:
//   1) undefined/pending → loading skeleton
//   2) materialized → fromSwap(sql, dvViewName) + runSql
//   3) over_threshold → "Too much data — narrow your filters to enable this view."
//   4) error → error + Retry (calls retryDynamicView(dynamicViewId))
//   5) orphan (dvId set + not in dashboardContext.dynamicViews) → "deleted" message
//   + Effect 1 regression (filter-view materialize trigger UNCHANGED)
//   + Effect 2 suspend-gate extension (dvStatus === "pending" suspends chart query)
//
// Locks (Phase 35 context):
// - Over-threshold message verbatim ROADMAP (single, regardless of reason)
// - Orphan message verbatim
// - Retry calls retryDynamicView(dynamicViewId) from DashboardContext
// - Effect 1 dep array unchanged [sql, filterVersion, dashboardId, tableId, spatialFilterVersion]
// ============================================================================

const makeDvRow = (overrides: Partial<import("../../api/client").DynamicViewRow> = {}): import("../../api/client").DynamicViewRow => ({
  id: 7,
  dashboard_id: 1,
  source_table_id: 99,
  name: "Top vendors",
  template_sql: "SELECT * FROM {view}",
  max_records: 10000,
  columns_json: null,
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
  ...overrides,
});

describe("AggregatedWidgetRenderer — Phase 35 dynamic-view branches (DV-V16-13/14)", () => {
  beforeEach(() => {
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockReset();
    (clientModule.materializeFilter as ReturnType<typeof vi.fn>).mockReset();
    (clientModule.dropFilterView as ReturnType<typeof vi.fn>).mockReset();
    useFilterStore.getState().reset();
    useFilterViewStore.getState().reset();
    useDynamicViewStore.getState().reset();
  });

  const dvBoundWidget: WidgetDto = makeAggregatedWidget({
    id: 1,
    config: {
      sql: "SELECT g, COUNT(*) AS value FROM ki_home.taxi GROUP BY g LIMIT 100",
      tableId: 99,
      dynamicViewId: 7,
    },
  });

  it("renders loading skeleton when dvStatus undefined (no store entry yet)", async () => {
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue(EMPTY_RESPONSE as unknown as Record<string, unknown>);
    // No setView call → dvEntry === undefined → loading skeleton expected.
    // DashboardContext.dynamicViews contains id 7 so orphan check fails (not orphan).
    const { container } = render(
      wrap(<WidgetRenderer widget={dvBoundWidget} />, 1, [], [makeDvRow({ id: 7 })])
    );

    // Defensive: the widget body shows "Loading..." (existing widget-placeholder UI).
    // We expect at least one Loading state visible before any data resolves.
    expect(container.querySelector(".widget-placeholder")).not.toBeNull();
    expect(container.textContent).toMatch(/Loading/i);
    // No runSql call should be made — dv branch short-circuits BEFORE runSql.
    await new Promise((r) => setTimeout(r, 50));
    expect(clientModule.runSql).not.toHaveBeenCalled();
  });

  it("renders loading skeleton when dvStatus = pending", async () => {
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue(EMPTY_RESPONSE as unknown as Record<string, unknown>);
    act(() => {
      useDynamicViewStore.getState().markPending(7, "_kbi_dv_u1_d1_7");
    });

    const { container } = render(
      wrap(<WidgetRenderer widget={dvBoundWidget} />, 1, [], [makeDvRow({ id: 7 })])
    );

    expect(container.textContent).toMatch(/Loading/i);
    await new Promise((r) => setTimeout(r, 50));
    expect(clientModule.runSql).not.toHaveBeenCalled();
  });

  it("calls fromSwap+runSql with dv viewName when materialized", async () => {
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue(EMPTY_RESPONSE as unknown as Record<string, unknown>);
    act(() => {
      useDynamicViewStore.getState().setView(7, {
        viewName: "_kbi_dv_u1_d1_7",
        status: "materialized",
        expiresAt: Date.now() + 300000,
      });
    });

    render(wrap(<WidgetRenderer widget={dvBoundWidget} />, 1, [], [makeDvRow({ id: 7 })]));

    await waitFor(() => {
      expect(clientModule.runSql).toHaveBeenCalled();
    });
    const calls = (clientModule.runSql as ReturnType<typeof vi.fn>).mock.calls;
    const swapped = calls.some(
      (args) => typeof args[0] === "string" && (args[0] as string).includes("_kbi_dv_u1_d1_7")
    );
    expect(swapped).toBe(true);
  });

  it("renders DV-V16-14 verbatim over-threshold empty state (no runSql)", async () => {
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue(EMPTY_RESPONSE as unknown as Record<string, unknown>);
    act(() => {
      useDynamicViewStore.getState().setView(7, {
        viewName: "_kbi_dv_u1_d1_7",
        status: "over_threshold",
        reason: "exceeds_max_records",
      });
    });

    const { container } = render(
      wrap(<WidgetRenderer widget={dvBoundWidget} />, 1, [], [makeDvRow({ id: 7 })])
    );

    expect(
      screen.getByText("Too much data — narrow your filters to enable this view.")
    ).toBeInTheDocument();
    expect(container.querySelector(".widget-over-threshold")).not.toBeNull();
    await new Promise((r) => setTimeout(r, 50));
    expect(clientModule.runSql).not.toHaveBeenCalled();
  });

  it("no_filter over-threshold shows a 'Load full table' CTA that calls retryDynamicView(id)", async () => {
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue(EMPTY_RESPONSE as unknown as Record<string, unknown>);
    const retrySpy = vi.fn();
    act(() => {
      useDynamicViewStore.getState().setView(7, {
        viewName: "_kbi_dv_u1_d1_7",
        status: "over_threshold",
        reason: "no_filter",
      });
    });

    render(
      wrap(<WidgetRenderer widget={dvBoundWidget} />, 1, [], [makeDvRow({ id: 7 })], retrySpy)
    );

    expect(
      screen.getByText("No filter applied — load the full table, or apply a filter to narrow it.")
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /load full table/i }));
    expect(retrySpy).toHaveBeenCalledWith(7);
    await new Promise((r) => setTimeout(r, 50));
    expect(clientModule.runSql).not.toHaveBeenCalled();
  });

  it("renders error state with Retry button calling retryDynamicView(id)", async () => {
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue(EMPTY_RESPONSE as unknown as Record<string, unknown>);
    const retrySpy = vi.fn();
    act(() => {
      useDynamicViewStore.getState().setError(7, "boom");
      // Ensure entry has viewName populated (setError defaults to "" when no prior entry)
    });

    render(
      wrap(<WidgetRenderer widget={dvBoundWidget} />, 1, [], [makeDvRow({ id: 7 })], retrySpy)
    );

    expect(screen.getByText(/boom/)).toBeInTheDocument();
    const btn = screen.getByRole("button", { name: /retry/i });
    expect(btn).toBeInTheDocument();
    fireEvent.click(btn);
    expect(retrySpy).toHaveBeenCalledWith(7);
  });

  it("renders orphan empty state when dvId set, no store entry, not in dashboard list", async () => {
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue(EMPTY_RESPONSE as unknown as Record<string, unknown>);
    const orphanWidget: WidgetDto = makeAggregatedWidget({
      id: 1,
      config: {
        sql: "SELECT g, COUNT(*) AS value FROM ki_home.taxi GROUP BY g LIMIT 100",
        tableId: 99,
        dynamicViewId: 99, // 99 not in dynamicViews list
      },
    });

    // DashboardContext.dynamicViews has id 7 only — widget references 99 = orphan.
    const { container } = render(
      wrap(<WidgetRenderer widget={orphanWidget} />, 1, [], [makeDvRow({ id: 7 })])
    );

    expect(
      screen.getByText("This dynamic view was deleted. Reconfigure the widget.")
    ).toBeInTheDocument();
    expect(container.querySelector(".widget-orphan-dynamic-view")).not.toBeNull();
    await new Promise((r) => setTimeout(r, 50));
    expect(clientModule.runSql).not.toHaveBeenCalled();
  });

  it("Phase 91: table-bound widget (no dynamicViewId) reads combo viewName — uses filterCombinationStore path", async () => {
    // Phase 91: table-bound widgets no longer read from filterViewStore.views[tableId].
    // Seed the combo store instead. filterViewStore.setView with a different name proves
    // the table path reads from combo, not filterViewStore.
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue(EMPTY_RESPONSE as unknown as Record<string, unknown>);
    (clientModule.dropFilterView as ReturnType<typeof vi.fn>).mockResolvedValue({ dropped: true });

    // Seed combo store with widget id=1, tableId=99.
    const comboHash = "table:99:g|eq|\"A\"";
    mockVizToHash["w:1"] = comboHash;
    mockRegistry[comboHash] = {
      viewName: "_kbi_combo_c_legacy_test",
      expiresAt: Date.now() + 300000,
      materializing: false,
    };
    // Also seed a filterViewStore view with a different name — must NOT appear in SQL.
    useFilterViewStore.getState().setView(
      99,
      { viewName: "_kbi_filt_legacy_x", expiresAt: Date.now() + 300000 },
      1
    );

    render(wrap(<WidgetRenderer widget={makeAggregatedWidget()} />, 1, [], []));

    await waitFor(() => {
      expect(clientModule.runSql).toHaveBeenCalled();
    });
    const calls = (clientModule.runSql as ReturnType<typeof vi.fn>).mock.calls;
    const usedCombo = calls.some(
      (args) => typeof args[0] === "string" && (args[0] as string).includes("_kbi_combo_c_legacy_test")
    );
    expect(usedCombo).toBe(true);
    // Legacy filterViewStore view must NOT appear.
    for (const [sql] of calls) {
      expect(String(sql)).not.toContain("_kbi_filt_legacy_x");
    }
  });

  it("Phase 63: dv-bound widget's Effect 1 does NOT fire a TABLE-keyed materialize off filters[sourceTableId]", async () => {
    // v1.12 semantic change (63-CONTEXT § "Materialize trigger + dv read-path swap"):
    // pre-v1.12, a dv-bound widget's Effect 1 was conceived to materialize a TABLE-keyed
    // filter view (the old `{view}` substitution model). v1.12 replaces that: the dv-bound
    // widget's Effect 1 takes the dv branch — it materializes a dv-filter view FROM the dv
    // (off dvFilters[dvId]), NOT a table-keyed view off filters[sourceTableId]. A stray
    // table filter on the source table id must NOT trigger a materialize from this dv widget
    // (dv-isolated scope; the source table's filters are owned by source-table widgets).
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue(EMPTY_RESPONSE as unknown as Record<string, unknown>);
    (clientModule.materializeFilter as ReturnType<typeof vi.fn>).mockResolvedValue({
      viewName: "_kbi_filt_for_dv",
      expiresAt: Date.now() + 300000,
    });
    (clientModule.dropFilterView as ReturnType<typeof vi.fn>).mockResolvedValue({ dropped: true });

    act(() => {
      // A table filter on the SOURCE table id (99) — should be ignored by the dv widget.
      useFilterStore.getState().addFilter(99, {
        column: "g", value: "A", dataType: "string", addedAt: Date.now(),
      });
      useDynamicViewStore.getState().setView(7, {
        viewName: "_kbi_dv_u1_d1_7",
        status: "materialized",
        expiresAt: Date.now() + 300000,
      });
    });

    render(wrap(<WidgetRenderer widget={dvBoundWidget} />, 1, [], [makeDvRow({ id: 7 })]));

    // Wait through Effect 1's 300ms debounce.
    await new Promise((r) => setTimeout(r, 450));

    // No materialize fired: the dv has NO dv filter (dvFilters[7] empty) so the dv branch
    // drops/clears; and the table filter on filters[99] is NOT consumed by the dv widget.
    const matCalls = (clientModule.materializeFilter as ReturnType<typeof vi.fn>).mock.calls;
    // No table-keyed materialize (tableId-bearing call) fired by the dv widget.
    expect(matCalls.find(([args]) => (args as { tableId?: number }).tableId === 99)).toBeUndefined();
    // No dv materialize either (no dv filter present).
    expect(matCalls.find(([args]) => (args as { dynamicViewId?: number }).dynamicViewId === 7)).toBeUndefined();
  });

  it("suspend-gate: chart-query (runSql) does NOT fire when dvStatus = pending even with filter view ready", async () => {
    // Research finding #7 lock: Effect 2's suspend-gate extends to dvStatus === "pending"
    // for dv-bound widgets — prevents stale-viewName race during cascade.
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue(EMPTY_RESPONSE as unknown as Record<string, unknown>);
    (clientModule.materializeFilter as ReturnType<typeof vi.fn>).mockResolvedValue({
      viewName: "_kbi_filt_ready",
      expiresAt: Date.now() + 300000,
    });
    (clientModule.dropFilterView as ReturnType<typeof vi.fn>).mockResolvedValue({ dropped: true });

    // Pre-seed filter view (so filter materialize is "complete" / materializing=false)
    useFilterViewStore.getState().setView(
      99,
      { viewName: "_kbi_filt_ready", expiresAt: Date.now() + 300000 },
      1
    );
    // Dynamic view is still pending — chart query MUST be suspended.
    act(() => {
      useDynamicViewStore.getState().markPending(7, "_kbi_dv_u1_d1_7");
    });

    render(wrap(<WidgetRenderer widget={dvBoundWidget} />, 1, [], [makeDvRow({ id: 7 })]));

    // Give effects time to settle.
    await new Promise((r) => setTimeout(r, 100));

    // Suspend gate engaged → no chart-query runSql fired against either view name.
    const calls = (clientModule.runSql as ReturnType<typeof vi.fn>).mock.calls;
    const fired = calls.some(
      (args) => typeof args[0] === "string" && (args[0] as string).includes("FROM")
    );
    expect(fired).toBe(false);
  });
});

describe("RecordsTableRenderer — Phase 35 dynamic-view branches (DV-V16-13/14)", () => {
  beforeEach(() => {
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockReset();
    (clientModule.materializeFilter as ReturnType<typeof vi.fn>).mockReset();
    (clientModule.dropFilterView as ReturnType<typeof vi.fn>).mockReset();
    useFilterStore.getState().reset();
    useFilterViewStore.getState().reset();
    useDynamicViewStore.getState().reset();
  });

  const dvBoundRecordsWidget: WidgetDto = makeRecordsWidget({
    id: 2,
    config: { table: "ki_home.taxi", tableId: 99, columns: "g,value", pageSize: 25, dynamicViewId: 7 },
  });

  it("renders loading skeleton when dvStatus undefined (no store entry yet) — no page/count fetch", async () => {
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue({
      column_headers: ["g", "value"],
      column_1: ["A"],
      column_2: [10],
    });

    const { container } = render(
      wrap(<WidgetRenderer widget={dvBoundRecordsWidget} />, 1, [], [makeDvRow({ id: 7 })])
    );

    expect(container.textContent).toMatch(/Loading/i);
    await new Promise((r) => setTimeout(r, 50));
    // Neither page-fetch nor count-fetch should fire while dv pending/undefined
    expect(clientModule.runSql).not.toHaveBeenCalled();
  });

  it("queries FROM <dvViewName> on page-fetch + count when dvStatus = materialized", async () => {
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue({
      column_headers: ["g", "value"],
      column_1: ["A"],
      column_2: [10],
    });
    act(() => {
      useDynamicViewStore.getState().setView(7, {
        viewName: "_kbi_dv_records_7",
        status: "materialized",
        expiresAt: Date.now() + 300000,
      });
    });

    render(wrap(<WidgetRenderer widget={dvBoundRecordsWidget} />, 1, [], [makeDvRow({ id: 7 })]));

    await waitFor(() => {
      const calls = (clientModule.runSql as ReturnType<typeof vi.fn>).mock.calls;
      const swappedPage = calls.some(
        (args) => typeof args[0] === "string"
          && (args[0] as string).includes("FROM _kbi_dv_records_7")
          && (args[0] as string).includes("LIMIT 25")
      );
      const swappedCount = calls.some(
        (args) => typeof args[0] === "string"
          && (args[0] as string) === "SELECT COUNT(*) AS total FROM _kbi_dv_records_7"
      );
      expect(swappedPage).toBe(true);
      expect(swappedCount).toBe(true);
    });
  });

  it("records: no_filter over-threshold shows the 'Load full table' CTA (no page/count fetch)", async () => {
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue({
      column_headers: ["g", "value"],
      column_1: ["A"],
      column_2: [10],
    });
    const retrySpy = vi.fn();
    act(() => {
      useDynamicViewStore.getState().setView(7, {
        viewName: "_kbi_dv_records_7",
        status: "over_threshold",
        reason: "no_filter",
      });
    });

    render(wrap(<WidgetRenderer widget={dvBoundRecordsWidget} />, 1, [], [makeDvRow({ id: 7 })], retrySpy));

    expect(
      screen.getByText("No filter applied — load the full table, or apply a filter to narrow it.")
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /load full table/i }));
    expect(retrySpy).toHaveBeenCalledWith(7);
    await new Promise((r) => setTimeout(r, 50));
    expect(clientModule.runSql).not.toHaveBeenCalled();
  });

  it("renders error state with Retry button calling retryDynamicView(id)", async () => {
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue({
      column_headers: ["g", "value"],
      column_1: ["A"],
      column_2: [10],
    });
    const retrySpy = vi.fn();
    act(() => {
      useDynamicViewStore.getState().setError(7, "records boom");
    });

    render(
      wrap(<WidgetRenderer widget={dvBoundRecordsWidget} />, 1, [], [makeDvRow({ id: 7 })], retrySpy)
    );

    expect(screen.getByText(/records boom/)).toBeInTheDocument();
    const btn = screen.getByRole("button", { name: /retry/i });
    fireEvent.click(btn);
    expect(retrySpy).toHaveBeenCalledWith(7);
  });

  it("renders orphan empty state when dvId set, no store entry, not in dashboard list", async () => {
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue({
      column_headers: ["g", "value"],
      column_1: ["A"],
      column_2: [10],
    });
    const orphanWidget: WidgetDto = makeRecordsWidget({
      id: 2,
      config: {
        table: "ki_home.taxi", tableId: 99, columns: "g,value", pageSize: 25, dynamicViewId: 99,
      },
    });

    render(wrap(<WidgetRenderer widget={orphanWidget} />, 1, [], [makeDvRow({ id: 7 })]));

    expect(
      screen.getByText("This dynamic view was deleted. Reconfigure the widget.")
    ).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 50));
    expect(clientModule.runSql).not.toHaveBeenCalled();
  });

  it("pagination works on materialized dv: clicking Next fires a new page-fetch with dv viewName + correct OFFSET", async () => {
    // First page: 25 rows (data.length === pageSize → canNext true).
    const pageRows = Array.from({ length: 25 }, (_, i) => `row${i}`);
    const pageValues = Array.from({ length: 25 }, (_, i) => i + 1);
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockImplementation((sql: string) => {
      if (typeof sql === "string" && sql.startsWith("SELECT COUNT(*)")) {
        return Promise.resolve({ column_headers: ["total"], column_1: [100] });
      }
      return Promise.resolve({
        column_headers: ["g", "value"],
        column_1: pageRows,
        column_2: pageValues,
      });
    });

    act(() => {
      useDynamicViewStore.getState().setView(7, {
        viewName: "_kbi_dv_records_7",
        status: "materialized",
        expiresAt: Date.now() + 300000,
      });
    });

    const { container } = render(
      wrap(<WidgetRenderer widget={dvBoundRecordsWidget} />, 1, [], [makeDvRow({ id: 7 })])
    );

    // Wait for initial page-fetch + count-fetch.
    await waitFor(() => {
      const calls = (clientModule.runSql as ReturnType<typeof vi.fn>).mock.calls;
      const pageOne = calls.some(
        (args) => typeof args[0] === "string"
          && (args[0] as string).includes("FROM _kbi_dv_records_7")
          && (args[0] as string).includes("OFFSET 0")
      );
      expect(pageOne).toBe(true);
    });

    // Click Next.
    const nextBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Next"
    ) as HTMLButtonElement | undefined;
    expect(nextBtn).toBeDefined();
    await act(async () => {
      nextBtn!.click();
    });

    // Wait for second page-fetch with OFFSET 25 against the dv viewName.
    await waitFor(() => {
      const calls = (clientModule.runSql as ReturnType<typeof vi.fn>).mock.calls;
      const pageTwo = calls.some(
        (args) => typeof args[0] === "string"
          && (args[0] as string).includes("FROM _kbi_dv_records_7")
          && (args[0] as string).includes("OFFSET 25")
      );
      expect(pageTwo).toBe(true);
    });
  });
});

// ─── Phase 44 Plan 03: datafilter branch + drill-down back-compat ─────────────

// Mock DataFilterRenderer so WidgetRenderer tests don't need its full React/fetch setup.
vi.mock("./DataFilterRenderer", () => ({
  default: (props: { widget: WidgetDto; tables: any[] }) => (
    <div
      data-testid="datafilter-renderer"
      data-widget-id={String(props.widget.id)}
      data-tables-count={String((props.tables ?? []).length)}
    />
  ),
}));

function makeDataFilterWidget(overrides: Partial<WidgetDto> = {}): WidgetDto {
  return {
    id: 42,
    dashboard_id: 1,
    title: "Data Filter",
    type: "datafilter",
    position: 0,
    config: { tableId: 1, tableRef: "ki_home.trips", filterFields: [] },
    created_at: "",
    updated_at: "",
    ...overrides,
  };
}

function renderDFInContext(
  widget: WidgetDto,
  tables: import("../../api/client").TableDto[] = [],
) {
  return render(
    <DashboardContextProvider
      dashboardId={1}
      widgets={[widget]}
      dynamicViews={[]}
      retryDynamicView={() => {}}
    >
      <WidgetRenderer widget={widget} tables={tables} />
    </DashboardContextProvider>,
  );
}

describe("WidgetRenderer Phase 44 — datafilter short-circuit + drill-down back-compat", () => {
  it("short-circuits to <DataFilterRenderer /> for widget.type === 'datafilter'", () => {
    const w = makeDataFilterWidget({ id: 42 });
    renderDFInContext(w, []);
    expect(screen.getByTestId("datafilter-renderer")).toBeInTheDocument();
    expect(
      screen.getByTestId("datafilter-renderer").getAttribute("data-widget-id"),
    ).toBe("42");
    // AggregatedWidgetRenderer would render "Select a table..." for a widget with no SQL
    expect(screen.queryByText(/Select a table/)).toBeNull();
  });

  it("datafilter type does NOT fall through to AggregatedWidgetRenderer", () => {
    const w = makeDataFilterWidget();
    renderDFInContext(w, []);
    expect(screen.getByTestId("datafilter-renderer")).toBeTruthy();
    // No SQL loading state (AggregatedWidgetRenderer would render loading/placeholder)
    expect(screen.queryByText(/Select a table/)).toBeNull();
  });

  it("Phase 44 ActiveFilter literal back-compat — dispatchDrillDown has NO operator key (static assertion)", async () => {
    const fs = await import("node:fs/promises");
    const path = await import("node:path");
    const filePath = path.resolve(
      process.cwd(),
      "src/components/charts/WidgetRenderer.tsx",
    );
    const src = await fs.readFile(filePath, "utf-8");

    // Extract dispatchDrillDown function body
    const fnStart = src.indexOf("function dispatchDrillDown");
    const fnEnd = src.indexOf("function parseKineticaResponse");
    expect(fnStart).toBeGreaterThan(-1);
    expect(fnEnd).toBeGreaterThan(fnStart);
    const dispatchBody = src.slice(fnStart, fnEnd);

    // Confirm the 5 expected keys ARE present
    expect(dispatchBody).toContain("column,");
    expect(dispatchBody).toContain("value: value as ActiveFilter");
    expect(dispatchBody).toContain("dataType,");
    expect(dispatchBody).toContain("sourceWidgetId: widgetId,");
    expect(dispatchBody).toContain("addedAt: Date.now(),");

    // Confirm NO operator: field was added to dispatchDrillDown's ActiveFilter literal
    // (Phase 44 back-compat lock: drill-down callers rely on the default "eq" behavior)
    expect(dispatchBody).not.toMatch(/\boperator:\s*"/);
  });
});

// ─── Phase 42 Plan 02: Legend branch in WidgetRenderer ─────────────────────────

vi.mock("./LegendRenderer", () => ({
  default: (props: { widget: WidgetDto; onConfigureWidget?: (w: WidgetDto) => void }) => {
    return (
      <div
        data-testid="mocked-legend-renderer"
        data-widget-id={String(props.widget.id)}
        data-has-on-configure={String(typeof props.onConfigureWidget === "function")}
      />
    );
  },
}));

// AggregatedWidgetRenderer is already hoisted above; for the legend-branch tests
// we need to ensure it throws if accidentally mounted for a legend widget.
// We use a separate describe so the mock is scoped here.
// Note: since AggregatedWidgetRenderer is defined inline in WidgetRenderer.tsx,
// we verify the absence of legend-related rendering instead of mocking it.

import { getChartType, getAllChartTypes } from "./registry";
import { registerAllChartTypes } from "./definitions/index";

function makeLegendWidget(overrides: Partial<WidgetDto> = {}): WidgetDto {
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

function renderLegendInContext(widget: WidgetDto, onConfigureWidget?: (w: WidgetDto) => void) {
  return render(
    <DashboardContextProvider dashboardId={1} widgets={[widget]} dynamicViews={[]} retryDynamicView={() => {}}>
      <WidgetRenderer widget={widget} onConfigureWidget={onConfigureWidget} />
    </DashboardContextProvider>,
  );
}

describe("WidgetRenderer Phase 42 legend branch", () => {
  it("Test 12: registerAllChartTypes registers the legend definition", () => {
    registerAllChartTypes();
    const def = getChartType("legend");
    expect(def).toBeTruthy();
    expect(def?.type).toBe("legend");
    expect(def?.label).toBe("Legend");
    expect(def?.icon).toBe("LG");
    expect(def?.fields).toEqual([]);
    expect(def?.defaultConfig).toEqual({});
    expect(def?.usesAggregation).toBe(false);
    expect(def?.supportsDrillDown).toBe(false);
    expect(def?.CustomConfigPanel).toBeTruthy();
  });

  it("Test 13: legend appears in getAllChartTypes()", () => {
    registerAllChartTypes();
    const types = getAllChartTypes().map((c) => c.type);
    expect(types).toContain("legend");
  });

  it("Test 14: WidgetRenderer renders LegendRenderer for type=legend", () => {
    const w = makeLegendWidget({ id: 100 });
    renderLegendInContext(w);
    expect(screen.getByTestId("mocked-legend-renderer")).toBeTruthy();
    expect(
      screen.getByTestId("mocked-legend-renderer").getAttribute("data-widget-id"),
    ).toBe("100");
  });

  it("Test 15: onConfigureWidget threads through to LegendRenderer", () => {
    const w = makeLegendWidget({ id: 100 });
    const onConfig = vi.fn();
    renderLegendInContext(w, onConfig);
    expect(
      screen.getByTestId("mocked-legend-renderer").getAttribute("data-has-on-configure"),
    ).toBe("true");
  });

  it("Test 16: legend type does NOT fall through to AggregatedWidgetRenderer", () => {
    // The mocked LegendRenderer renders the test-id; if WidgetRenderer falls through
    // to AggregatedWidgetRenderer, the type="legend" widget would try to run SQL from
    // widget.config.sql (undefined) and render "Select a table..." placeholder instead
    // of the mocked-legend-renderer test-id.
    const w = makeLegendWidget({ id: 100 });
    renderLegendInContext(w);
    // Mocked LegendRenderer is in the DOM — no fallthrough
    expect(screen.getByTestId("mocked-legend-renderer")).toBeTruthy();
    // Aggregated "Select a table" placeholder must NOT appear
    expect(screen.queryByText(/Select a table/)).toBeNull();
  });
});

// ----- FK4: RecordsTableRenderer CSV download -----

// Kinetica columnar payload factory for records CSV tests
const buildCsvResponse = (
  headers: string[],
  rows: unknown[][],
): Record<string, unknown> => {
  const out: Record<string, unknown> = {
    column_headers: headers,
    column_datatypes: headers.map(() => "string"),
  };
  // rows[rowIdx][colIdx] — transpose to columnar
  headers.forEach((_, colIdx) => {
    out[`column_${colIdx + 1}`] = rows.map((r) => r[colIdx]);
  });
  return out;
};

const makeCsvRecordsWidget = (overrides: Partial<WidgetDto> = {}): WidgetDto => ({
  id: 5,
  dashboard_id: 1,
  title: "Sales Report",
  type: "records",
  position: 0,
  config: {
    table: "sales",
    tableId: 50,
    columns: "region,amount",
    pageSize: 25,
    enableCsvDownload: true,
  },
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
  ...overrides,
});

describe("RecordsTableRenderer CSV download", () => {
  beforeEach(() => {
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockReset();
    useFilterStore.getState().reset();
    useFilterViewStore.getState().reset();
    // Stub DOM Blob/URL APIs — jsdom does not implement createObjectURL
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:x");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("button is hidden when config.enableCsvDownload is false", async () => {
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue(
      buildCsvResponse(["region", "amount"], [["EAST", 100]]),
    );
    const widget = makeCsvRecordsWidget({ config: { table: "sales", tableId: 50, columns: "region,amount", pageSize: 25, enableCsvDownload: false } });
    render(wrap(<WidgetRenderer widget={widget} />));
    await waitFor(() => screen.queryByText(/Showing/) !== null);
    expect(screen.queryByText("Download")).toBeNull();
  });

  it("button is visible by default (enableCsvDownload omitted → default true)", async () => {
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue(
      buildCsvResponse(["region", "amount"], [["EAST", 100]]),
    );
    // No enableCsvDownload key in config — should default to true
    const widget = makeCsvRecordsWidget({ config: { table: "sales", tableId: 50, columns: "region,amount", pageSize: 25 } });
    render(wrap(<WidgetRenderer widget={widget} />));
    await waitFor(() => screen.getByText("Download"));
    expect(screen.getByText("Download")).toBeTruthy();
  });

  it("export issues SELECT with only configured columns in order + active sort via runSql", async () => {
    // Page fetch + count response
    (clientModule.runSql as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(buildCsvResponse(["region", "amount"], [["EAST", 100]])) // page fetch
      .mockResolvedValueOnce({ column_headers: ["total"], column_datatypes: ["long"], column_1: [1] }) // count
      .mockResolvedValueOnce(buildCsvResponse(["region", "amount"], [["EAST", 100]])); // CSV export fetch

    const widget = makeCsvRecordsWidget();
    render(wrap(<WidgetRenderer widget={widget} />));
    await waitFor(() => screen.getByText("Download"));
    await waitFor(() => screen.getByText(/^Showing .+ of [\d,]+$/));

    await act(async () => {
      fireEvent.click(screen.getByText("Download"));
      // Allow async export to complete
      await new Promise((r) => setTimeout(r, 50));
    });

    const calls = (clientModule.runSql as ReturnType<typeof vi.fn>).mock.calls;
    // Find the export call (SELECT with region,amount NOT containing COUNT)
    const exportCall = calls.find(
      (args) =>
        typeof args[0] === "string" &&
        args[0].includes("FROM sales") &&
        !args[0].includes("COUNT") &&
        // Export call will be the 3rd call (after page + count)
        calls.indexOf(args) >= 2,
    );
    expect(exportCall).toBeDefined();
    const exportSql = exportCall![0] as string;
    // Must include both columns in order
    expect(exportSql).toMatch(/SELECT region, amount FROM sales/);
  });

  // ---- Phase 127-04 RLCSV tests ----
  const cntResp = (n: number) => ({ column_headers: ["total"], column_datatypes: ["long"], column_1: [n] });
  const rowsN = (n: number, hasMore?: boolean) => ({
    ...buildCsvResponse(["region", "amount"], Array.from({ length: n }, (_, i) => [`R${i}`, i])),
    ...(hasMore === undefined ? {} : { has_more_records: hasMore }),
  });
  const rlcsvSetup = async (
    cap: number,
    count: number,
    exports: unknown[],
    extraCfg: Record<string, unknown> = {},
    opts: { viaDialog?: boolean } = {},
  ) => {
    const showToastMock = vi.fn();
    const { useToastStore: toastStore } = await import("../../store/toast");
    toastStore.setState({ showToast: showToastMock } as Parameters<typeof toastStore.setState>[0]);
    const m = clientModule.runSql as ReturnType<typeof vi.fn>;
    m.mockResolvedValueOnce(rowsN(2)).mockResolvedValueOnce(cntResp(count));
    for (const e of exports) m.mockResolvedValueOnce(e);
    const widget = makeCsvRecordsWidget({
      config: { table: "sales", tableId: 50, columns: "region,amount", pageSize: 25, csvDownloadRowCap: cap, ...extraCfg },
    });
    render(wrap(<WidgetRenderer widget={widget} />));
    await waitFor(() => screen.getByText("Download"));
    await waitFor(() => screen.getByText(/^Showing .+ of [\d,]+$/));
    await act(async () => {
      fireEvent.click(screen.getByText("Download"));
      await new Promise((r) => setTimeout(r, 100));
    });
    if (opts.viaDialog) {
      // Phase 131 D-01: count above the cap opens the dialog; its partial button runs the in-browser path.
      expect(screen.getByRole("dialog")).toBeTruthy();
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: /^Download first [\d,]+ rows now$/ }));
        await new Promise((r) => setTimeout(r, 100));
      });
    } else {
      expect(screen.queryByRole("dialog")).toBeNull();
    }
    const exportCalls = m.mock.calls.slice(2).map((c) => c[0] as string);
    return { showToastMock, exportCalls, m };
  };

  afterEach(() => {
    useAuthStore.setState({ csvInBrowserMaxRows: 100000 });
  });

  it("RLCSV-continue-on-has-more: short page flagged has_more keeps paging from offset", async () => {
    const { exportCalls, showToastMock } = await rlcsvSetup(10, 10, [rowsN(4, true), rowsN(6, false)]);
    expect(exportCalls).toHaveLength(2);
    expect(exportCalls[1]).toContain("OFFSET 4");
    expect(showToastMock.mock.calls.find((a: unknown[]) => a[1] === "info")).toBeUndefined();
  });

  it("RLCSV-stop-when-exhausted: short page with has_more false stops", async () => {
    const { exportCalls } = await rlcsvSetup(10, 10, [rowsN(3, false)]);
    expect(exportCalls).toHaveLength(1);
  });

  it("RLCSV-legacy-short-page: no has_more field falls back to short-page stop", async () => {
    const { exportCalls } = await rlcsvSetup(10, 10, [rowsN(3)]);
    expect(exportCalls).toHaveLength(1);
  });

  it("RLCSV-ceiling-clamp: csvInBrowserMaxRows clamps a larger widget cap", async () => {
    useAuthStore.setState({ csvInBrowserMaxRows: 3 });
    const { exportCalls, showToastMock } = await rlcsvSetup(1000000, 10, [rowsN(3, false)], {}, { viaDialog: true });
    expect(exportCalls[0]).toContain("LIMIT 3 OFFSET 0");
    expect(showToastMock).toHaveBeenCalledWith("Downloaded the first 3 of 10 rows", "info");
  });

  it("RLCSV-cap-message: cap reached with rows left out reports N of M", async () => {
    const { showToastMock } = await rlcsvSetup(2, 10, [rowsN(2, false)], {}, { viaDialog: true });
    expect(showToastMock).toHaveBeenCalledWith("Downloaded the first 2 of 10 rows", "info");
    expect(showToastMock.mock.calls.some((a: unknown[]) => String(a[0]).includes("Capped at"))).toBe(false);
  });

  it("RLCSV-no-false-cap: exactly-full download is not reported as truncated", async () => {
    const { showToastMock } = await rlcsvSetup(2, 2, [rowsN(2, false)]);
    expect(showToastMock.mock.calls.find((a: unknown[]) => a[1] === "info")).toBeUndefined();
  });

  it("RLCSV-progress: button shows rows exported so far", async () => {
    const showToastMock = vi.fn();
    const { useToastStore: toastStore } = await import("../../store/toast");
    toastStore.setState({ showToast: showToastMock } as Parameters<typeof toastStore.setState>[0]);
    (clientModule.runSql as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(rowsN(2))
      .mockResolvedValueOnce(cntResp(10))
      .mockResolvedValueOnce(rowsN(4, true))
      .mockImplementationOnce(() => new Promise(() => {}));
    const widget = makeCsvRecordsWidget({
      config: { table: "sales", tableId: 50, columns: "region,amount", pageSize: 25, csvDownloadRowCap: 10 },
    });
    render(wrap(<WidgetRenderer widget={widget} />));
    await waitFor(() => screen.getByText("Download"));
    await waitFor(() => screen.getByText(/^Showing .+ of [\d,]+$/));
    await act(async () => {
      fireEvent.click(screen.getByText("Download"));
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(screen.getByText("Exporting… 4 rows")).toBeTruthy();
  });

  it("RLCSV-count-cw: total-count query applies customWhere", async () => {
    const { m } = await rlcsvSetup(10, 10, [rowsN(1, false)], { customWhere: "amount > 5" });
    const countSql = m.mock.calls.map((c) => c[0] as string).find((q) => q.includes("COUNT(*)"));
    expect(countSql).toContain("amount > 5");
  });

  const rlrecRender = async (page: unknown) => {
    (clientModule.runSql as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(page)
      .mockResolvedValueOnce({ column_headers: ["total"], column_datatypes: ["long"], column_1: [50] })
      .mockResolvedValueOnce(page); // re-fetch at the learned page cap (RLREC-limited)
    render(wrap(<WidgetRenderer widget={makeCsvRecordsWidget()} />));
    await waitFor(() => screen.getByText(/Showing/));
  };

  it("RLREC-limited: page cut short by the server shows a Limited-to note", async () => {
    await rlrecRender({ ...buildCsvResponse(["region", "amount"], [["E", 1], ["W", 2]]), has_more_records: true });
    const note = await screen.findByTestId("records-limited-note");
    expect(note.textContent).toBe("Limited to 2 rows per page");
    expect(note.getAttribute("title")).toContain("KINETICA_MAX_ROWS_PER_QUERY");
    expect(note.getAttribute("title")).toContain("page size");
  });

  it("RLREC-page-clamp: page size clamps to the deploy max so Next does not skip rows", async () => {
    useAuthStore.setState({ maxRowsPerQuery: 3 });
    try {
      const m = clientModule.runSql as ReturnType<typeof vi.fn>;
      m.mockImplementation((sql: string) =>
        Promise.resolve(
          sql.includes("COUNT(*)")
            ? { column_headers: ["total"], column_datatypes: ["long"], column_1: [10] }
            : buildCsvResponse(["region", "amount"], [["E", 1], ["W", 2], ["N", 3]]),
        ),
      );
      render(wrap(<WidgetRenderer widget={makeCsvRecordsWidget()} />));
      await waitFor(() => screen.getByText(/Showing 1–3 of 10/));
      expect(screen.getByText(/Page 1 of 4/)).toBeTruthy();
      expect(screen.getByTestId("records-limited-note").textContent).toBe("Limited to 3 rows per page");
      await act(async () => { fireEvent.click(screen.getByText("Next")); });
      await waitFor(() => screen.getByText(/Showing 4–6 of 10/));
      const pageSqls = m.mock.calls.map((c) => c[0] as string).filter((q) => !q.includes("COUNT(*)"));
      expect(pageSqls.some((q) => q.includes("LIMIT 3 OFFSET 3"))).toBe(true);
      expect(pageSqls.some((q) => q.includes("OFFSET 25"))).toBe(false);
    } finally {
      useAuthStore.setState({ maxRowsPerQuery: 20000 });
    }
  });

  it("RLREC-learned-cap: stale /me max still pages contiguously once the server cuts a page", async () => {
    // Store still holds the default (e.g. tab open across an admin restart that lowered the max).
    useAuthStore.setState({ maxRowsPerQuery: 20000 });
    const m = clientModule.runSql as ReturnType<typeof vi.fn>;
    m.mockImplementation((sql: string) =>
      Promise.resolve(
        sql.includes("COUNT(*)")
          ? { column_headers: ["total"], column_datatypes: ["long"], column_1: [10] }
          : { ...buildCsvResponse(["region", "amount"], [["E", 1], ["W", 2], ["N", 3]]), has_more_records: true },
      ),
    );
    render(wrap(<WidgetRenderer widget={makeCsvRecordsWidget()} />));
    await waitFor(() => screen.getByText(/Page 1 of 4/));
    expect(screen.getByTestId("records-limited-note").textContent).toBe("Limited to 3 rows per page");
    await act(async () => { fireEvent.click(screen.getByText("Next")); });
    await waitFor(() => screen.getByText(/Showing 4–6 of 10/));
    const pageSqls = m.mock.calls.map((c) => c[0] as string).filter((q) => !q.includes("COUNT(*)"));
    expect(pageSqls.some((q) => q.includes("LIMIT 3 OFFSET 3"))).toBe(true);
    expect(pageSqls.some((q) => q.includes("OFFSET 25"))).toBe(false);
  });

  it("RLREC-not-limited: has_more false shows no note", async () => {
    await rlrecRender({ ...buildCsvResponse(["region", "amount"], [["E", 1]]), has_more_records: false });
    expect(screen.queryByTestId("records-limited-note")).toBeNull();
  });

  it("RLREC-legacy: no has_more field shows no note", async () => {
    await rlrecRender(buildCsvResponse(["region", "amount"], [["E", 1]]));
    expect(screen.queryByTestId("records-limited-note")).toBeNull();
  });

  it("abort-on-unmount: AbortController signal aborts when component unmounts during export", async () => {
    let capturedSignal: AbortSignal | undefined;

    // Page fetch (resolves)
    (clientModule.runSql as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(buildCsvResponse(["region", "amount"], [["EAST", 100]])) // page
      .mockResolvedValueOnce({ column_headers: ["total"], column_datatypes: ["long"], column_1: [1] }) // count
      .mockImplementationOnce((_sql: string, _opts: unknown, signal: AbortSignal) => {
        // Capture signal; return a promise that never resolves (simulates slow export)
        capturedSignal = signal;
        return new Promise(() => {});
      });

    const widget = makeCsvRecordsWidget();
    const { unmount } = render(wrap(<WidgetRenderer widget={widget} />));
    await waitFor(() => screen.getByText("Download"));
    await waitFor(() => screen.getByText(/^Showing .+ of [\d,]+$/));

    // Start export (will hang on the export runSql call)
    await act(async () => {
      fireEvent.click(screen.getByText("Download"));
      // Give time for page/count calls to resolve and export call to start
      await new Promise((r) => setTimeout(r, 50));
    });

    // Unmount — should abort the export
    act(() => {
      unmount();
    });

    // Signal captured from the export call must now be aborted
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal!.aborted).toBe(true);
  });

  // ---- Phase 131-07 EXPTRIG tests ----
  const trigRender = async (count: number | "fail", cap: number, cfg: Record<string, unknown> = {}) => {
    const m = clientModule.runSql as ReturnType<typeof vi.fn>;
    m.mockResolvedValueOnce(rowsN(2));
    if (count === "fail") m.mockRejectedValueOnce(new Error("count failed"));
    else m.mockResolvedValueOnce(cntResp(count));
    m.mockResolvedValue(rowsN(2, false)); // any export page
    const widget = makeCsvRecordsWidget({
      config: { table: "sales", tableId: 50, columns: "region,amount", pageSize: 25, csvDownloadRowCap: cap, ...cfg },
    });
    render(wrap(<WidgetRenderer widget={widget} />));
    await waitFor(() => screen.getByText("Download"));
    if (count === "fail") await new Promise((r) => setTimeout(r, 50));
    else await waitFor(() => screen.getByText(/^Showing .+ of [\d,]+$/));
    return { m, widget };
  };
  const clickDownload = async () => {
    await act(async () => {
      fireEvent.click(screen.getByText("Download"));
      await new Promise((r) => setTimeout(r, 100));
    });
  };

  it("EXPTRIG-under-cap: count at or below the cap keeps the one-click in-browser download", async () => {
    const { m } = await trigRender(5, 10);
    const before = m.mock.calls.length;
    await clickDownload();
    expect(screen.queryByRole("dialog")).toBeNull();
    const after = m.mock.calls.slice(before).map((c) => c[0] as string);
    expect(after.some((q) => q.includes("SELECT region, amount FROM sales"))).toBe(true);
  });

  it("EXPTRIG-over-cap: count above the cap opens the dialog and issues no export SELECT", async () => {
    const { m } = await trigRender(10, 2);
    const before = m.mock.calls.length;
    await clickDownload();
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain("Export records");
    expect(m.mock.calls.length).toBe(before);
  });

  it("EXPTRIG-unknown-count: a failed count query opens the dialog", async () => {
    await trigRender("fail", 10);
    await clickDownload();
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("EXPTRIG-request: Start export sends the filterSelection-scoped filters and the table sort", async () => {
    const fA = { column: "region", value: "EAST", dataType: "string", sourceWidgetId: 11, addedAt: 1 };
    const fB = { column: "amount", value: "5", dataType: "string", sourceWidgetId: 12, addedAt: 2 };
    useFilterStore.setState({ filters: { 50: [fA, fB] } } as never);
    (clientModule.startExport as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "job1", status: "running", widgetId: 5, dashboardId: 1, rowsWritten: 0, totalRows: 10, fileBytes: null,
      errorCode: null, errorMessage: null, createdAt: "2026-10-07 10:00:00", startedAt: null, finishedAt: null,
      expiresAt: null, compress: false, name: "x", dashboardName: null, widgetTitle: null,
    });
    (clientModule.getExportJob as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    await trigRender(10, 2, {
      filterSelection: { sourceMode: "allowlist", allowedSourceWidgetIds: [11] },
      sortField: "amount",
      sortDirection: "desc",
    });
    await clickDownload();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Start export" }));
      await new Promise((r) => setTimeout(r, 50));
    });
    const start = clientModule.startExport as ReturnType<typeof vi.fn>;
    expect(start).toHaveBeenCalledTimes(1);
    const body = start.mock.calls[0][0];
    expect(body.widgetId).toBe(5);
    expect(body.filters).toEqual([fA]);
    expect(body.sortField).toBe("amount");
    expect(body.sortDir).toBe("desc");
    expect(body.options).toMatchObject({ compress: false, format: "raw" });
    expect(body.options.name).toMatch(/^.+ \d{4}-\d{2}-\d{2} \d{4}$/);
  });

  it("EXPTRIG-override-note: an active widget-action override shows the saved-settings note", async () => {
    useWidgetActionStore.setState({ widgetOverrides: { 5: { pageSize: 10 } } } as never);
    try {
      await trigRender(10, 2);
      await clickDownload();
      expect(screen.getByRole("dialog").textContent).toContain(
        "Exports use the saved widget settings. Filters and sort are included; widget-action overrides are not.",
      );
    } finally {
      useWidgetActionStore.setState({ widgetOverrides: {} } as never);
    }
  });

  it("EXPTRIG-close: Close removes the dialog and Download is enabled again", async () => {
    await trigRender(10, 2);
    await clickDownload();
    await act(async () => {
      fireEvent.click(screen.getAllByRole("button", { name: "Close" })[0]);
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect((screen.getByText("Download") as HTMLButtonElement).disabled).toBe(false);
  });
});

// ============================================================================
// Phase 63 Plan 03 (DVDRILL-V112-01/02/04): dv-aware drill dispatch + isolation
// ============================================================================
//
// THE v1.12 bug fix: drilling a dynamic-view-backed widget must route the filter
// into dvFilters[dynamicViewId] — NOT filters[sourceTableId] (the reported bug).
// Covers:
//   - isolation/bug-fix: dv drill populates dvFilters[7], leaves filters[42] EMPTY
//   - markDvMaterializing flips dvViews[7].materializing = true synchronously
//   - table-backed drill still lands in filters[tableId] (regression — path unchanged)
//   - dv-isolated scope: a dv drill does NOT touch a same-source source-table widget
// ============================================================================

describe("WidgetRenderer Phase 63 — dv-aware drill dispatch (DVDRILL-V112-01/02)", () => {
  beforeEach(() => {
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockReset();
    (clientModule.materializeFilter as ReturnType<typeof vi.fn>).mockReset();
    (clientModule.dropFilterView as ReturnType<typeof vi.fn>).mockReset();
    useFilterStore.getState().reset();
    useFilterViewStore.getState().reset();
    useDynamicViewStore.getState().reset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // A dv-backed TABLE widget (config.dynamicViewId = 7, config.tableId = 42) with a
  // materialized dv view + drillDownColumn configured.
  const makeDvDrillWidget = (): WidgetDto =>
    makeWidget({
      type: "table",
      config: {
        sql: "SELECT region, COUNT(*) AS value FROM sales GROUP BY region ORDER BY value DESC LIMIT 100",
        tableId: 42,
        dynamicViewId: 7,
        drillDownColumn: "region",
        drillDownColumnType: "string",
      },
    });

  const renderDvDrillRows = async () => {
    vi.spyOn(clientModule, "runSql").mockResolvedValue(
      buildResponse(["region", "value"], [["EAST", "WEST"], [10, 20]]) as Record<string, unknown>,
    );
    vi.spyOn(clientModule, "materializeFilter").mockImplementation(
      () => new Promise(() => {}), // never resolves — keeps materializing observable
    );
    vi.spyOn(clientModule, "dropFilterView").mockResolvedValue({ dropped: true });

    // dv must be materialized so the dv-bound widget renders its data + drillEnabled is active.
    act(() => {
      useDynamicViewStore.getState().setView(7, {
        viewName: "_kbi_dv_u1_d1_7",
        status: "materialized",
        expiresAt: Date.now() + 300000,
      });
    });

    const { container } = render(
      wrap(<WidgetRenderer widget={makeDvDrillWidget()} />, 1, [], [makeDvRow({ id: 7 })]),
    );
    await waitFor(() => {
      const rows = container.querySelectorAll("tbody tr");
      expect(rows.length).toBe(2);
    });
    return container;
  };

  it("THE BUG-FIX: dv drill populates dvFilters[7] AND leaves filters[42] EMPTY", async () => {
    const container = await renderDvDrillRows();

    const firstRow = container.querySelectorAll("tbody tr")[0] as HTMLTableRowElement;
    await act(async () => {
      firstRow.click();
      await new Promise((r) => setTimeout(r, 350)); // through the 300ms dim setTimeout
    });

    // dv slice has the filter…
    const dvFilters = useFilterStore.getState().dvFilters[7] ?? [];
    expect(dvFilters).toHaveLength(1);
    expect(dvFilters[0].column).toBe("region");
    expect(dvFilters[0].value).toBe("EAST");

    // …and the source table slice STAYS EMPTY (the reported bug is killed).
    const tableFilters = useFilterStore.getState().filters[42] ?? [];
    expect(tableFilters).toHaveLength(0);
  });

  it("dv drill flips dvViews[7].materializing synchronously via dispatchDrillDown (Phase 94: Effect 1 gone but click-handler markDvMaterializing retained for RecordsTableRenderer)", async () => {
    const container = await renderDvDrillRows();

    // No dv-filter view entry pre-click.
    expect(useFilterViewStore.getState().dvViews[7]).toBeUndefined();

    const firstRow = container.querySelectorAll("tbody tr")[0] as HTMLTableRowElement;
    await act(async () => {
      firstRow.click();
      await new Promise((r) => setTimeout(r, 350));
    });

    // dispatchDrillDown still calls markDvMaterializing synchronously (needed for
    // RecordsTableRenderer's legacy dvViews suspend gate — see Phase 94 authorized exception).
    const dvEntry = useFilterViewStore.getState().dvViews[7];
    expect(dvEntry).toBeDefined();
    expect(dvEntry!.materializing).toBe(true);
    // NOTE: AggregatedWidgetRenderer (this widget type) no longer reads dvViews[7].materializing
    // in Effect 2 (Phase 94: dvFilterMaterializing selector retired; dv-combo suspend gate added).
    // Table-keyed filter-view store must NOT have been touched by a dv drill.
    expect(useFilterViewStore.getState().views[42]).toBeUndefined();
  });

  it("table-backed drill still lands in filters[tableId] (regression — table path unchanged)", async () => {
    vi.spyOn(clientModule, "runSql").mockResolvedValue(
      buildResponse(["region", "value"], [["EAST", "WEST"], [10, 20]]) as Record<string, unknown>,
    );
    vi.spyOn(clientModule, "materializeFilter").mockImplementation(() => new Promise(() => {}));
    vi.spyOn(clientModule, "dropFilterView").mockResolvedValue({ dropped: true });

    // No dynamicViewId — pure table-backed widget.
    const widget = makeWidget({
      type: "table",
      config: {
        sql: "SELECT region, COUNT(*) AS value FROM sales GROUP BY region ORDER BY value DESC LIMIT 100",
        tableId: 42,
        drillDownColumn: "region",
        drillDownColumnType: "string",
      },
    });
    const { container } = render(wrap(<WidgetRenderer widget={widget} />));
    await waitFor(() => expect(container.querySelectorAll("tbody tr").length).toBe(2));

    const firstRow = container.querySelectorAll("tbody tr")[0] as HTMLTableRowElement;
    await act(async () => {
      firstRow.click();
      await new Promise((r) => setTimeout(r, 350));
    });

    // Table path: filter lands in filters[42]; dvFilters untouched.
    const tableFilters = useFilterStore.getState().filters[42] ?? [];
    expect(tableFilters).toHaveLength(1);
    expect(tableFilters[0].value).toBe("EAST");
    expect(useFilterStore.getState().dvFilters[7] ?? []).toHaveLength(0);
    // Table filter-view store flipped (markMaterializing), dv view store untouched.
    expect(useFilterViewStore.getState().views[42]?.materializing).toBe(true);
    expect(useFilterViewStore.getState().dvViews[7]).toBeUndefined();
  });
});

// ============================================================================
// Phase 63 Plan 03 (DVDRILL-V112-02) — REPOINTED for Phase 94:
// ============================================================================
//
// Phase 94 (FSCOPE-V118-03): AggregatedWidgetRenderer Effect 1 dv-branch is REMOVED.
// The orchestrator (useCombinationOrchestrator) is now the SOLE materialize trigger.
// These tests are repointed to assert: AggregatedWidgetRenderer NEVER calls
// materializeFilter or dropFilterView for the dv path (mirrors the Phase 91 repoint
// of the table-path tests).
// ============================================================================

describe("AggregatedWidgetRenderer Phase 63 — dv-filter materialize trigger (Phase 94 repoint: orchestrator owns it)", () => {
  beforeEach(() => {
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockReset();
    (clientModule.materializeFilter as ReturnType<typeof vi.fn>).mockReset();
    (clientModule.dropFilterView as ReturnType<typeof vi.fn>).mockReset();
    useFilterStore.getState().reset();
    useFilterViewStore.getState().reset();
    useDynamicViewStore.getState().reset();
  });

  const dvBoundWidget: WidgetDto = makeAggregatedWidget({
    id: 1,
    config: {
      sql: "SELECT g, COUNT(*) AS value FROM ki_home.taxi GROUP BY g LIMIT 100",
      tableId: 99,
      dynamicViewId: 7,
    },
  });

  it("Phase 94: AggregatedWidgetRenderer NEVER calls materializeFilter for dv path (orchestrator owns it)", async () => {
    // Phase 94: Effect 1 dv-branch is REMOVED. Even with a dv filter active + dv materialized,
    // AggregatedWidgetRenderer must NOT call materializeFilter. Orchestrator owns the dv materialize.
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue(EMPTY_RESPONSE as unknown as Record<string, unknown>);
    (clientModule.materializeFilter as ReturnType<typeof vi.fn>).mockResolvedValue({
      viewName: "_kbi_filt_dv7_sX",
      expiresAt: Date.now() + 300000,
    });
    (clientModule.dropFilterView as ReturnType<typeof vi.fn>).mockResolvedValue({ dropped: true });

    act(() => {
      useDynamicViewStore.getState().setView(7, {
        viewName: "_kbi_dv_u1_d1_7",
        status: "materialized",
        expiresAt: Date.now() + 300000,
      });
      // dv filter present — previously this would have triggered Effect 1 dv-branch.
      // Phase 94: NO trigger from AggregatedWidgetRenderer.
      useFilterStore.getState().addDvFilter(7, {
        column: "g", value: "A", dataType: "string", addedAt: Date.now(),
      });
    });

    render(wrap(<WidgetRenderer widget={dvBoundWidget} />, 1, [], [makeDvRow({ id: 7 })]));

    // Wait 500ms (longer than the debounce) — materializeFilter must NEVER be called by this renderer.
    await new Promise((r) => setTimeout(r, 500));

    // AggregatedWidgetRenderer must NOT call materializeFilter for the dv path.
    const dvMatCalls = (clientModule.materializeFilter as ReturnType<typeof vi.fn>).mock.calls
      .filter(([args]) => (args as { dynamicViewId?: number }).dynamicViewId === 7);
    expect(dvMatCalls).toHaveLength(0);

    // dropFilterView must also NOT be called for the dv path by AggregatedWidgetRenderer.
    const dvDropCalls = (clientModule.dropFilterView as ReturnType<typeof vi.fn>).mock.calls
      .filter(([args]) => (args as { dynamicViewId?: number }).dynamicViewId === 7);
    expect(dvDropCalls).toHaveLength(0);
  });

  it("Phase 94: AggregatedWidgetRenderer NEVER calls materializeFilter for dv path — empty dvFilters case", async () => {
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue(EMPTY_RESPONSE as unknown as Record<string, unknown>);
    (clientModule.dropFilterView as ReturnType<typeof vi.fn>).mockResolvedValue({ dropped: true });

    act(() => {
      useDynamicViewStore.getState().setView(7, {
        viewName: "_kbi_dv_u1_d1_7",
        status: "materialized",
        expiresAt: Date.now() + 300000,
      });
      // dvFilters empty — previously this would have called dropFilterView + clearDvView.
      // Phase 94: NO dropFilterView from AggregatedWidgetRenderer.
    });

    render(wrap(<WidgetRenderer widget={dvBoundWidget} />, 1, [], [makeDvRow({ id: 7 })]));

    // Wait 500ms — neither materializeFilter nor dropFilterView must be called for dv path.
    await new Promise((r) => setTimeout(r, 500));

    const dvDropCalls = (clientModule.dropFilterView as ReturnType<typeof vi.fn>).mock.calls
      .filter(([args]) => (args as { dynamicViewId?: number }).dynamicViewId === 7);
    expect(dvDropCalls).toHaveLength(0);

    const dvMatCalls = (clientModule.materializeFilter as ReturnType<typeof vi.fn>).mock.calls
      .filter(([args]) => (args as { dynamicViewId?: number }).dynamicViewId === 7);
    expect(dvMatCalls).toHaveLength(0);
  });

  it("gate holds: dvStatus !== materialized + a dv filter → materializeFilter NOT called for the dv", async () => {
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue(EMPTY_RESPONSE as unknown as Record<string, unknown>);
    (clientModule.materializeFilter as ReturnType<typeof vi.fn>).mockResolvedValue({
      viewName: "_kbi_filt_dv7_sX",
      expiresAt: Date.now() + 300000,
    });
    (clientModule.dropFilterView as ReturnType<typeof vi.fn>).mockResolvedValue({ dropped: true });

    act(() => {
      // dv NOT materialized (pending) — the gate must block any dv-path calls.
      useDynamicViewStore.getState().markPending(7, "_kbi_dv_u1_d1_7");
      useFilterStore.getState().addDvFilter(7, { column: "g", value: "A", dataType: "string", addedAt: Date.now() });
    });

    render(wrap(<WidgetRenderer widget={dvBoundWidget} />, 1, [], [makeDvRow({ id: 7 })]));

    // Give the 300ms debounce time to (not) fire.
    await new Promise((r) => setTimeout(r, 500));

    const matCalls = (clientModule.materializeFilter as ReturnType<typeof vi.fn>).mock.calls;
    expect(matCalls.find(([args]) => (args as { dynamicViewId?: number }).dynamicViewId === 7)).toBeUndefined();
  });
});

// ============================================================================
// Phase 63 Plan 03 (DVDRILL-V112-04) — UPDATED for Phase 94:
// dv read-path FROM-swap precedence (now reads filterCombinationStore)
// ============================================================================
//
// Phase 94 (FSCOPE-V118-03): AggregatedWidgetRenderer effectiveViewName dv branch
// now reads filterCombinationStore.vizToHash["w:<id>"] → registry[hash].viewName,
// falling back to the raw dv view (dvViewName). The old filterViewStore.dvViews read
// path is RETIRED — these tests are updated to use mockVizToHash/mockRegistry.
// ============================================================================

describe("AggregatedWidgetRenderer Phase 63 — dv read-path FROM-swap precedence (Phase 94: reads combo store)", () => {
  beforeEach(() => {
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockReset();
    (clientModule.materializeFilter as ReturnType<typeof vi.fn>).mockReset();
    (clientModule.dropFilterView as ReturnType<typeof vi.fn>).mockReset();
    useFilterStore.getState().reset();
    useFilterViewStore.getState().reset();
    useDynamicViewStore.getState().reset();
    // Clear combo mock state for each test
    Object.keys(mockVizToHash).forEach((k) => delete mockVizToHash[k]);
    Object.keys(mockRegistry).forEach((k) => delete mockRegistry[k]);
  });

  const dvBoundWidget: WidgetDto = makeAggregatedWidget({
    id: 1,
    config: {
      sql: "SELECT g, COUNT(*) AS value FROM ki_home.taxi GROUP BY g LIMIT 100",
      tableId: 99,
      dynamicViewId: 7,
    },
  });

  it("FROM-swaps to the dv-combination view name when a combo entry is present (Phase 94)", async () => {
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue(EMPTY_RESPONSE as unknown as Record<string, unknown>);
    (clientModule.dropFilterView as ReturnType<typeof vi.fn>).mockResolvedValue({ dropped: true });
    act(() => {
      useDynamicViewStore.getState().setView(7, {
        viewName: "_kbi_dv_u1_d1_7",
        status: "materialized",
        expiresAt: Date.now() + 300000,
      });
    });

    // Phase 94: seed combo store with dv-combination entry (simulates orchestrator having run).
    const dvHash = "dv:7:g|eq|\"A\"";
    mockVizToHash["w:1"] = dvHash;
    mockRegistry[dvHash] = {
      viewName: "_kbi_filt_dv7_sABC",
      expiresAt: Date.now() + 300000,
      materializing: false,
    };

    render(wrap(<WidgetRenderer widget={dvBoundWidget} />, 1, [], [makeDvRow({ id: 7 })]));

    await waitFor(() => expect(clientModule.runSql).toHaveBeenCalled());
    const calls = (clientModule.runSql as ReturnType<typeof vi.fn>).mock.calls;
    const usedFiltered = calls.some(
      (args) => typeof args[0] === "string" && (args[0] as string).includes("_kbi_filt_dv7_sABC"),
    );
    const usedRaw = calls.some(
      (args) => typeof args[0] === "string" && (args[0] as string).includes("_kbi_dv_u1_d1_7"),
    );
    expect(usedFiltered).toBe(true);
    // Precedence: the combo view wins over the raw dv view.
    expect(usedRaw).toBe(false);
  });

  it("reverts to the raw dv view when there is no combo entry (NOFILTER / Case C) (Phase 94)", async () => {
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue(EMPTY_RESPONSE as unknown as Record<string, unknown>);
    (clientModule.dropFilterView as ReturnType<typeof vi.fn>).mockResolvedValue({ dropped: true });
    act(() => {
      useDynamicViewStore.getState().setView(7, {
        viewName: "_kbi_dv_u1_d1_7",
        status: "materialized",
        expiresAt: Date.now() + 300000,
      });
      // No combo entry (mockVizToHash cleared in beforeEach) → falls back to the raw dv view.
    });

    render(wrap(<WidgetRenderer widget={dvBoundWidget} />, 1, [], [makeDvRow({ id: 7 })]));

    await waitFor(() => expect(clientModule.runSql).toHaveBeenCalled());
    const calls = (clientModule.runSql as ReturnType<typeof vi.fn>).mock.calls;
    const usedRaw = calls.some(
      (args) => typeof args[0] === "string" && (args[0] as string).includes("_kbi_dv_u1_d1_7"),
    );
    expect(usedRaw).toBe(true);
  });

  it("over_threshold dv with a dv filter present → existing empty-state UX, no runSql crash", async () => {
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue(EMPTY_RESPONSE as unknown as Record<string, unknown>);
    (clientModule.dropFilterView as ReturnType<typeof vi.fn>).mockResolvedValue({ dropped: true });
    act(() => {
      useDynamicViewStore.getState().setView(7, {
        viewName: "_kbi_dv_u1_d1_7",
        status: "over_threshold",
        reason: "exceeds_max_records",
      });
      // Stray dv filter present — must not cause a runSql against a non-existent FROM.
      useFilterStore.getState().addDvFilter(7, { column: "g", value: "A", dataType: "string", addedAt: Date.now() });
    });

    const { container } = render(
      wrap(<WidgetRenderer widget={dvBoundWidget} />, 1, [], [makeDvRow({ id: 7 })]),
    );

    expect(container.querySelector(".widget-over-threshold")).not.toBeNull();
    await new Promise((r) => setTimeout(r, 50));
    expect(clientModule.runSql).not.toHaveBeenCalled();
  });
});

describe("RecordsTableRenderer Phase 63 — dv read-path FROM-swap precedence", () => {
  beforeEach(() => {
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockReset();
    (clientModule.materializeFilter as ReturnType<typeof vi.fn>).mockReset();
    (clientModule.dropFilterView as ReturnType<typeof vi.fn>).mockReset();
    useFilterStore.getState().reset();
    useFilterViewStore.getState().reset();
    useDynamicViewStore.getState().reset();
  });

  const dvBoundRecordsWidget: WidgetDto = makeRecordsWidget({
    id: 2,
    config: { table: "ki_home.taxi", tableId: 99, columns: "g,value", pageSize: 25, dynamicViewId: 7 },
  });

  it("page-fetch + count FROM-swap to the filtered-dv view when present", async () => {
    // Phase 96-01: RecordsTableRenderer reads filterCombinationStore for dv-combo views.
    // The effectiveViewName for dv branch = comboEntry?.viewName || recordsDvViewName.
    // Seed a combo entry so comboEntry?.viewName wins over recordsDvViewName.
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue({
      column_headers: ["g", "value"],
      column_1: ["A"],
      column_2: [10],
    });
    (clientModule.dropFilterView as ReturnType<typeof vi.fn>).mockResolvedValue({ dropped: true });
    const comboHash = "dv:7:g|eq|A";
    mockVizToHash["w:2"] = comboHash;
    mockRegistry[comboHash] = { viewName: "_kbi_filt_records_dv7", expiresAt: Date.now() + 300000, materializing: false };
    act(() => {
      useDynamicViewStore.getState().setView(7, {
        viewName: "_kbi_dv_records_7",
        status: "materialized",
        expiresAt: Date.now() + 300000,
      });
    });

    render(wrap(<WidgetRenderer widget={dvBoundRecordsWidget} />, 1, [], [makeDvRow({ id: 7 })]));

    await waitFor(() => {
      const calls = (clientModule.runSql as ReturnType<typeof vi.fn>).mock.calls;
      const swappedPage = calls.some(
        (args) => typeof args[0] === "string"
          && (args[0] as string).includes("FROM _kbi_filt_records_dv7")
          && (args[0] as string).includes("LIMIT 25"),
      );
      const swappedCount = calls.some(
        (args) => typeof args[0] === "string"
          && (args[0] as string) === "SELECT COUNT(*) AS total FROM _kbi_filt_records_dv7",
      );
      expect(swappedPage).toBe(true);
      expect(swappedCount).toBe(true);
    });
    // Raw dv view must NOT be used while the filtered-dv view is present.
    const calls = (clientModule.runSql as ReturnType<typeof vi.fn>).mock.calls;
    const usedRaw = calls.some(
      (args) => typeof args[0] === "string" && (args[0] as string).includes("_kbi_dv_records_7"),
    );
    expect(usedRaw).toBe(false);
  });

  it("page-fetch reverts to raw dv view when the dv-filter view is cleared", async () => {
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue({
      column_headers: ["g", "value"],
      column_1: ["A"],
      column_2: [10],
    });
    (clientModule.dropFilterView as ReturnType<typeof vi.fn>).mockResolvedValue({ dropped: true });
    act(() => {
      useDynamicViewStore.getState().setView(7, {
        viewName: "_kbi_dv_records_7",
        status: "materialized",
        expiresAt: Date.now() + 300000,
      });
    });

    render(wrap(<WidgetRenderer widget={dvBoundRecordsWidget} />, 1, [], [makeDvRow({ id: 7 })]));

    await waitFor(() => {
      const calls = (clientModule.runSql as ReturnType<typeof vi.fn>).mock.calls;
      const usedRaw = calls.some(
        (args) => typeof args[0] === "string" && (args[0] as string).includes("_kbi_dv_records_7"),
      );
      expect(usedRaw).toBe(true);
    });
  });
});

// ─── Phase 67 Plan 03: calendar branch wired to CalendarRenderer ───────────────

// Mock CalendarRenderer so WidgetRenderer tests don't need its full fetch/SVG setup.
vi.mock("./CalendarRenderer", () => ({
  default: (props: { widget: WidgetDto; tables: any[] }) => (
    <div
      data-testid="calendar-renderer"
      data-widget-id={String(props.widget.id)}
      data-tables-count={String((props.tables ?? []).length)}
    />
  ),
}));

function makeCalendarWidget(overrides: Partial<WidgetDto> = {}): WidgetDto {
  return {
    id: 55,
    dashboard_id: 1,
    title: "Sales Heatmap",
    type: "calendar",
    position: 0,
    config: { tableId: 7, tableRef: "demo.sales", timeCol: "ts" },
    created_at: "",
    updated_at: "",
    ...overrides,
  };
}

function renderCalendarInContext(
  widget: WidgetDto,
  tables: import("../../api/client").TableDto[] = [],
) {
  return render(
    <DashboardContextProvider
      dashboardId={1}
      widgets={[widget]}
      dynamicViews={[]}
      retryDynamicView={() => {}}
    >
      <WidgetRenderer widget={widget} tables={tables} />
    </DashboardContextProvider>,
  );
}

describe("WidgetRenderer Phase 67 — calendar short-circuit to CalendarRenderer (CAL-V113-04)", () => {
  it("short-circuits to <CalendarRenderer /> for widget.type === 'calendar'", () => {
    const w = makeCalendarWidget({ id: 55 });
    renderCalendarInContext(w, []);
    expect(screen.getByTestId("calendar-renderer")).toBeInTheDocument();
    expect(
      screen.getByTestId("calendar-renderer").getAttribute("data-widget-id"),
    ).toBe("55");
    // Old placeholder must NOT appear
    expect(screen.queryByText(/Calendar Heatmap — renderer coming in Phase 67/)).toBeNull();
    // AggregatedWidgetRenderer would render "Select a table..." for a widget with no SQL
    expect(screen.queryByText(/Select a table/)).toBeNull();
  });

  it("calendar type does NOT fall through to AggregatedWidgetRenderer", () => {
    const w = makeCalendarWidget();
    renderCalendarInContext(w, []);
    expect(screen.getByTestId("calendar-renderer")).toBeTruthy();
    // No SQL loading state (AggregatedWidgetRenderer renders this for unconfigured widgets)
    expect(screen.queryByText(/Select a table/)).toBeNull();
  });

  it("passes the tables prop through to CalendarRenderer", () => {
    const tables: import("../../api/client").TableDto[] = [
      { id: 7, name: "sales", schema: "demo", columns: { ts: "timestamp" } } as any,
    ];
    const w = makeCalendarWidget({ id: 55 });
    renderCalendarInContext(w, tables);
    expect(
      screen.getByTestId("calendar-renderer").getAttribute("data-tables-count"),
    ).toBe("1");
  });

  it("CalendarRenderer.tsx does NOT import materializeFilter or dropFilterView (sole-materialize-trigger invariant — static assertion)", async () => {
    // Phase 91: materializeFilter in WidgetRenderer.tsx is now authorized only in
    // (a) AggregatedWidgetRenderer's dv branch and (b) RecordsTableRenderer's table path.
    // AggregatedWidgetRenderer's table combination materialize is owned by useCombinationOrchestrator.
    // CalendarRenderer (and all other chart renderers) must never import materializeFilter.
    const fs = await import("node:fs/promises");
    const path = await import("node:path");
    const filePath = path.resolve(
      process.cwd(),
      "src/components/charts/CalendarRenderer.tsx",
    );
    const source = await fs.readFile(filePath, "utf-8");
    // Assert on import lines only (comments may mention these names for documentation).
    // Mirrors DataFilterRenderer.spec.tsx static assertion pattern.
    const importLines = source
      .split("\n")
      .filter((line) => line.trimStart().startsWith("import"))
      .join("\n");
    expect(importLines).not.toMatch(/materializeFilter|dropFilterView/);
  });
});

// ---------------------------------------------------------------------------
// Phase 77-01 (COLAPPLY-V115-01) — RecordsTable column display config
// ---------------------------------------------------------------------------

// TABLE_ID used throughout this describe block — matches makeRecordsWidget default (99).
const RECORDS_TABLE_ID = 99;

// A minimal number format spec that produces thousands separators.
const NUMBER_SPEC: FormatSpecNumber = {
  kind: "number",
  thousandsSep: true,
  decimals: 0,
  currency: false,
  percent: false,
};

// Records widget factory for this block.
const makeRecordsWidgetForConfig = (overrides: Partial<WidgetDto> = {}): WidgetDto => ({
  id: 20,
  dashboard_id: 1,
  title: "RecordsConfig Test",
  type: "records",
  position: 5,
  config: {
    table: "ki_home.sales",
    tableId: RECORDS_TABLE_ID,
    columns: "amount,name",
    pageSize: 25,
  },
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
  ...overrides,
});

describe("RecordsTable column display config (COLAPPLY-V115-01)", () => {
  beforeEach(() => {
    // Reset SQL mock — seed a two-row response: amount=1234567/9876543, name="Alice"/"Bob"
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockReset();
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue(
      buildResponse(
        ["amount", "name"],
        [[1234567, 9876543], ["Alice", "Bob"]],
      ) as Record<string, unknown>,
    );
    vi.spyOn(clientModule, "materializeFilter").mockResolvedValue({
      viewName: "_kbi_filt_test",
      expiresAt: Date.now() + 300000,
    });
    vi.spyOn(clientModule, "dropFilterView").mockResolvedValue({ dropped: true });
    // Default: loadConfig returns empty (no config entries). Individual tests override this.
    vi.spyOn(clientModule, "listColumnDisplayConfig").mockResolvedValue([]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ------------------------------------------------------------------
  // Test 1: header shows the saved display label (not the raw column name)
  // ------------------------------------------------------------------
  it("header renders the saved display label for a configured column (sort arrow preserved on active sort)", async () => {
    // Spy on listColumnDisplayConfig to return a label for "amount".
    // loadConfig calls listColumnDisplayConfig then setConfig — this is how the store gets seeded.
    vi.spyOn(clientModule, "listColumnDisplayConfig").mockResolvedValue([
      {
        table_id: RECORDS_TABLE_ID,
        column_name: "amount",
        label: "Revenue",
        format_spec: null,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ]);

    const widget = makeRecordsWidgetForConfig({
      config: {
        table: "ki_home.sales",
        tableId: RECORDS_TABLE_ID,
        columns: "amount,name",
        sortField: "amount",
        sortDirection: "asc",
        pageSize: 25,
      },
    });

    const { container } = render(wrap(<WidgetRenderer widget={widget} />));

    // Wait for loadConfig to complete AND data to load
    await waitFor(() => {
      const headers = Array.from(container.querySelectorAll("thead th")).map(
        (th) => th.textContent ?? "",
      );
      expect(headers.some((h) => h.includes("Revenue"))).toBe(true);
    });

    const headers = Array.from(container.querySelectorAll("thead th")).map(
      (th) => th.textContent ?? "",
    );

    // "amount" column must show the label "Revenue" (not raw "amount")
    expect(headers.some((h) => h.includes("Revenue"))).toBe(true);
    expect(headers.some((h) => h === "amount" || h.startsWith("amount "))).toBe(false);

    // Sort arrow must still appear on the active sort column header
    const revenueHeader = headers.find((h) => h.includes("Revenue")) ?? "";
    expect(revenueHeader).toMatch(/▲|▼/);
  });

  // ------------------------------------------------------------------
  // Test 2: cell values are formatted using the saved formatter
  // ------------------------------------------------------------------
  it("cell value renders through the saved formatter and differs from raw String(value)", async () => {
    // Return a number format spec for "amount" from the API.
    vi.spyOn(clientModule, "listColumnDisplayConfig").mockResolvedValue([
      {
        table_id: RECORDS_TABLE_ID,
        column_name: "amount",
        label: null,
        format_spec: NUMBER_SPEC,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ]);

    const widget = makeRecordsWidgetForConfig();
    const { container } = render(wrap(<WidgetRenderer widget={widget} />));

    // Wait for formatted cell to appear
    await waitFor(() => {
      const cells = Array.from(container.querySelectorAll("tbody td")).map(
        (td) => td.textContent ?? "",
      );
      // Raw value would be "1234567" — formatted with thousands sep becomes "1,234,567"
      expect(cells.some((c) => c === "1,234,567")).toBe(true);
    });

    const cells = Array.from(container.querySelectorAll("tbody td")).map(
      (td) => td.textContent ?? "",
    );

    expect(cells.some((c) => c === "1,234,567")).toBe(true);
    // Raw string should NOT appear in the "amount" column cells
    expect(cells.some((c) => c === "1234567")).toBe(false);
  });

  // ------------------------------------------------------------------
  // Test 3: raw fallback when column has no config entry
  // ------------------------------------------------------------------
  it("header shows raw column name and cell shows raw value when no config exists for the column", async () => {
    // listColumnDisplayConfig returns [] (default mock) → no config for "name"
    const widget = makeRecordsWidgetForConfig();
    const { container } = render(wrap(<WidgetRenderer widget={widget} />));

    await waitFor(() => {
      expect(container.querySelectorAll("thead th").length).toBeGreaterThan(0);
    });

    const headers = Array.from(container.querySelectorAll("thead th")).map(
      (th) => th.textContent ?? "",
    );
    // "name" column: no config → raw column name
    expect(headers.some((h) => h === "name" || h.startsWith("name "))).toBe(true);

    await waitFor(() => {
      expect(container.querySelectorAll("tbody tr").length).toBeGreaterThan(0);
    });

    const cells = Array.from(container.querySelectorAll("tbody td")).map(
      (td) => td.textContent ?? "",
    );
    // No format spec → raw value passthrough
    expect(cells.some((c) => c === "Alice")).toBe(true);
  });

  // ------------------------------------------------------------------
  // Test 4: dv-bound widget (tableId undefined) → raw names + raw values
  // ------------------------------------------------------------------
  it("dv-bound widget (tableId undefined) renders raw column name and raw value without crashing", async () => {
    const DV_ID = 5;

    // Seed a dynamic view entry so the widget renders (not orphan state).
    act(() => {
      useDynamicViewStore.getState().setView(DV_ID, {
        viewName: "_kbi_dv_5",
        status: "materialized",
      });
    });

    // Seed config for a hypothetical tableId — should NOT affect dv-bound rendering
    vi.spyOn(clientModule, "listColumnDisplayConfig").mockResolvedValue([
      {
        table_id: RECORDS_TABLE_ID,
        column_name: "amount",
        label: "Should Not Appear",
        format_spec: NUMBER_SPEC,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ]);

    const dvWidget = makeRecordsWidgetForConfig({
      id: 21,
      config: {
        // No tableId — dv-bound
        table: "ki_home.sales",
        dynamicViewId: DV_ID,
        columns: "amount,name",
        pageSize: 25,
      },
    });

    // Pass the dynamic view in the dashboard context so it's not orphan
    const { container } = render(
      <DashboardContextProvider
        dashboardId={1}
        widgets={[dvWidget]}
        dynamicViews={[{ id: DV_ID, name: "dv_5", table_id: RECORDS_TABLE_ID, template: "", max_records: 10000 } as any]}
        retryDynamicView={() => {}}
      >
        <WidgetRenderer widget={dvWidget} />
      </DashboardContextProvider>,
    );

    await waitFor(() => {
      expect(container.querySelectorAll("thead th").length).toBeGreaterThan(0);
    });

    const headers = Array.from(container.querySelectorAll("thead th")).map(
      (th) => th.textContent ?? "",
    );

    // dv-bound: raw col name "amount" (no label override, tableId undefined)
    expect(headers.some((h) => h === "amount" || h.startsWith("amount "))).toBe(true);
    expect(headers.some((h) => h.includes("Should Not Appear"))).toBe(false);

    await waitFor(() => {
      expect(container.querySelectorAll("tbody tr").length).toBeGreaterThan(0);
    });

    const cells = Array.from(container.querySelectorAll("tbody td")).map(
      (td) => td.textContent ?? "",
    );
    // Raw value "1234567" (no thousands formatting — tableId is undefined)
    expect(cells.some((c) => c === "1234567")).toBe(true);
  });

  // ------------------------------------------------------------------
  // Test 5: configVersion-driven live re-render — header updates after upsertColumn
  // ------------------------------------------------------------------
  it("header updates live after upsertColumn bumps configVersion (configVersion-driven re-render)", async () => {
    // Initial render with NO config for "amount" (listColumnDisplayConfig returns [])
    const widget = makeRecordsWidgetForConfig();
    const { container } = render(wrap(<WidgetRenderer widget={widget} />));

    await waitFor(() => {
      expect(container.querySelectorAll("thead th").length).toBeGreaterThan(0);
    });

    // Confirm raw label initially
    const headersBefore = Array.from(container.querySelectorAll("thead th")).map(
      (th) => th.textContent ?? "",
    );
    expect(headersBefore.some((h) => h === "amount" || h.startsWith("amount "))).toBe(true);

    // Mutate config directly — upsert bypasses loadConfig, bumps configVersion → re-render fires
    act(() => {
      useColumnDisplayConfigStore.getState().upsertColumn(
        RECORDS_TABLE_ID,
        "amount",
        "New Label",
        null,
      );
    });

    // Headers should now show "New Label" (configVersion subscription triggers re-render)
    await waitFor(() => {
      const headersAfter = Array.from(container.querySelectorAll("thead th")).map(
        (th) => th.textContent ?? "",
      );
      expect(headersAfter.some((h) => h.includes("New Label"))).toBe(true);
    });
  });
});

// ---------------------------------------------------------------------------
// Phase 77-02 (COLAPPLY-V115-02) — Chart tooltip value format, series/axis label fallback chains
// ---------------------------------------------------------------------------

// Strategy: mock recharts components to render their key label props as visible DOM text.
// This avoids SVG introspection difficulties while still asserting the fallback chains.
vi.mock("recharts", async (importOriginal) => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { createElement: h, cloneElement } = require("react");
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    // Give ResponsiveContainer fixed dimensions so Recharts renders children.
    ResponsiveContainer: ({ children }: { children: unknown }) =>
      h("div", { style: { width: 800, height: 400 }, "data-testid": "responsive-container" }, children),
    // Render Bar name= as a visible span so we can query it.
    Bar: ({ name, children }: { name?: string; children?: unknown }) =>
      h("div", { "data-testid": "recharts-bar", "data-name": name },
        h("span", { "data-testid": "bar-series-name" }, name),
        children,
      ),
    // Render XAxis label= as a visible span.
    XAxis: ({ label }: { label?: { value?: string } | string }) => {
      const labelText = typeof label === "object" && label !== null ? (label as { value?: string }).value : (label as string | undefined);
      return h("div", { "data-testid": "recharts-xaxis" },
        h("span", { "data-testid": "xaxis-label" }, labelText ?? ""),
      );
    },
    // Render YAxis label= as a visible span.
    YAxis: ({ label }: { label?: { value?: string } | string }) => {
      const labelText = typeof label === "object" && label !== null ? (label as { value?: string }).value : (label as string | undefined);
      return h("div", { "data-testid": "recharts-yaxis" },
        h("span", { "data-testid": "yaxis-label" }, labelText ?? ""),
      );
    },
    // Render Tooltip content= prop with synthetic active/payload so formatter is exercised.
    Tooltip: ({ content }: { content?: { type?: unknown; props?: Record<string, unknown> } }) => {
      if (!content) return null;
      // Inject synthetic recharts-style active/payload/label props via cloneElement
      const synthetic = cloneElement(content as Parameters<typeof cloneElement>[0], {
        active: true,
        payload: [{ name: "value", value: 1234, color: "var(--chart-1)" }],
        label: "CategoryA",
      });
      return h("div", { "data-testid": "recharts-tooltip" }, synthetic);
    },
    CartesianGrid: () => null,
    Legend: () => null,
    BarChart: ({ children }: { children?: unknown }) => h("div", { "data-testid": "recharts-barchart" }, children),
    LineChart: ({ children }: { children?: unknown }) => h("div", { "data-testid": "recharts-linechart" }, children),
    AreaChart: ({ children }: { children?: unknown }) => h("div", { "data-testid": "recharts-areachart" }, children),
    Area: ({ name }: { name?: string }) =>
      h("div", { "data-testid": "recharts-area", "data-name": name },
        h("span", { "data-testid": "area-series-name" }, name),
      ),
    Line: ({ name }: { name?: string }) =>
      h("div", { "data-testid": "recharts-line", "data-name": name },
        h("span", { "data-testid": "line-series-name" }, name),
      ),
    Cell: () => null,
    // Surface the LabelList `formatter` output (applied to a synthetic value) so we can
    // assert on-bar value labels run through the metric formatter (COLAPPLY-V115-02 follow-up).
    LabelList: ({ formatter }: { formatter?: (v: unknown) => unknown }) =>
      formatter
        ? h("span", { "data-testid": "labellist-formatted" }, String(formatter(1234)))
        : null,
    PieChart: ({ children }: { children?: unknown }) => h("div", { "data-testid": "recharts-piechart" }, children),
    // Render each slice's `label` function output so we can assert the metric formatter is
    // applied to pie slice labels (COLAPPLY-V115-02 follow-up). The label renderer now returns
    // an SVG <text> element (inside-slice placement) — render it as a child; its textContent is
    // the formatted value. Pass the row through as label props (value lives on the row).
    Pie: ({ data, label, children }: { data?: Array<Record<string, unknown>>; label?: unknown; children?: unknown }) =>
      h("div", { "data-testid": "recharts-pie" },
        typeof label === "function"
          ? (Array.isArray(data) ? data : []).map((d, i) =>
              h("span", { key: i, "data-testid": "pie-slice-label" },
                (label as (e: Record<string, unknown>) => unknown)(d)))
          : null,
        children,
      ),
  };
});

// Bar chart widget factory for chart-renderer tests.
const CHART_TABLE_ID = 77;
const CHART_METRIC_COL = "fare_amount";
const CHART_GROUP_COL = "region";

const makeBarWidget = (overrides: Partial<WidgetDto> = {}): WidgetDto => ({
  id: 77,
  dashboard_id: 1,
  title: "Bar Test",
  type: "bar",
  position: 10,
  config: {
    sql: `SELECT region, SUM(fare_amount) AS value FROM demo.trips GROUP BY region LIMIT 100`,
    tableId: CHART_TABLE_ID,
    groupByColumn: CHART_GROUP_COL,
    metricColumn: CHART_METRIC_COL,
    aggregation: "SUM",
  },
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
  ...overrides,
});

// Kinetica response with one row of chart data.
const CHART_RESPONSE = {
  column_headers: ["region", "value"],
  column_datatypes: ["varchar", "double"],
  column_1: ["East"],
  column_2: [1234],
};

describe("BarRenderer chart tooltip, series/axis label fallback chains (COLAPPLY-V115-02)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(clientModule, "runSql").mockResolvedValue(CHART_RESPONSE as unknown as Record<string, unknown>);
    vi.spyOn(clientModule, "materializeFilter").mockResolvedValue({ viewName: "_kbi_filt_test", expiresAt: Date.now() + 300000 });
    vi.spyOn(clientModule, "dropFilterView").mockResolvedValue({ dropped: true });
    // Default no-op so loadConfig never makes real HTTP calls.
    vi.spyOn(clientModule, "listColumnDisplayConfig").mockResolvedValue([]);
  });

  // ------------------------------------------------------------------
  // Test 1: series name fallback — yFieldLabel wins
  // ------------------------------------------------------------------
  it("series name uses config.yFieldLabel when set (yFieldLabel wins over resolved metric label)", async () => {
    const widget = makeBarWidget({
      config: {
        ...makeBarWidget().config,
        yFieldLabel: "Custom Metric Label",
      },
    });

    const { getByTestId } = render(wrap(<WidgetRenderer widget={widget} />));
    await waitFor(() => expect(getByTestId("recharts-barchart")).toBeTruthy());

    const seriesName = getByTestId("bar-series-name").textContent ?? "";
    expect(seriesName).toBe("Custom Metric Label");
  });

  // ------------------------------------------------------------------
  // Test 2: series name fallback — resolved metric label when yFieldLabel not set
  // ------------------------------------------------------------------
  it("series name falls back to resolved metric column label when yFieldLabel is unset", async () => {
    // Seed a label for metricColumn (fare_amount → "Fare Revenue")
    vi.spyOn(clientModule, "listColumnDisplayConfig").mockResolvedValue([
      {
        table_id: CHART_TABLE_ID,
        column_name: CHART_METRIC_COL,
        label: "Fare Revenue",
        format_spec: null,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ]);

    const widget = makeBarWidget();
    const { getByTestId } = render(wrap(<WidgetRenderer widget={widget} />));
    await waitFor(() => expect(getByTestId("recharts-barchart")).toBeTruthy());

    // Wait for loadConfig to populate the store
    await waitFor(() => {
      const seriesName = getByTestId("bar-series-name").textContent ?? "";
      expect(seriesName).toBe("Fare Revenue");
    });
  });

  // ------------------------------------------------------------------
  // Test 3: series name fallback — resolveLabel returns raw column name when no stored label
  // ------------------------------------------------------------------
  it("series name and value-axis title read '<Aggregation> of <column>' when yFieldLabel is unset and no label is stored", async () => {
    // 142 UAT: same rule as the line chart (resolveLineMetricTitle); a raw column name hid the aggregation
    // (a COUNT bar read "vendor_id").
    const widget = makeBarWidget();
    const { getByTestId } = render(wrap(<WidgetRenderer widget={widget} />));
    await waitFor(() => expect(getByTestId("recharts-barchart")).toBeTruthy());

    expect(getByTestId("bar-series-name").textContent ?? "").toBe("Sum of fare_amount");
    expect(getByTestId("yaxis-label").textContent ?? "").toBe("Sum of fare_amount");
  });

  it("BARTITLE-COUNT: a COUNT bar titles its value axis 'Count of <column>'; yAxisLabel still wins", async () => {
    const count = makeBarWidget({ config: { ...makeBarWidget().config, metricColumn: "vendor_id", aggregation: "COUNT" } });
    const { getByTestId, unmount } = render(wrap(<WidgetRenderer widget={count} />));
    await waitFor(() => expect(getByTestId("recharts-barchart")).toBeTruthy());
    expect(getByTestId("yaxis-label").textContent ?? "").toBe("Count of vendor_id");
    unmount();
    const titled = makeBarWidget({ config: { ...count.config, yAxisLabel: "Trips" } });
    const r2 = render(wrap(<WidgetRenderer widget={titled} />));
    await waitFor(() => expect(r2.getByTestId("recharts-barchart")).toBeTruthy());
    expect(r2.getByTestId("yaxis-label").textContent ?? "").toBe("Trips");
  });

  // ------------------------------------------------------------------
  // Test 4: Bar X axis title — user-set label wins over resolved
  // ------------------------------------------------------------------
  it("Bar X-axis title uses config.xAxisLabel when set (user label wins over resolved)", async () => {
    const widget = makeBarWidget({
      config: { ...makeBarWidget().config, xAxisLabel: "My X Label" },
    });

    const { getByTestId } = render(wrap(<WidgetRenderer widget={widget} />));
    await waitFor(() => expect(getByTestId("recharts-barchart")).toBeTruthy());

    const xLabel = getByTestId("xaxis-label").textContent ?? "";
    expect(xLabel).toBe("My X Label");
  });

  // ------------------------------------------------------------------
  // Test 5: Bar X axis title — falls back to resolved groupByColumn label
  // ------------------------------------------------------------------
  it("Bar X-axis title falls back to resolved groupByColumn label when config.xAxisLabel is unset", async () => {
    vi.spyOn(clientModule, "listColumnDisplayConfig").mockResolvedValue([
      {
        table_id: CHART_TABLE_ID,
        column_name: CHART_GROUP_COL,
        label: "Sales Region",
        format_spec: null,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ]);

    const widget = makeBarWidget();
    const { getByTestId } = render(wrap(<WidgetRenderer widget={widget} />));
    await waitFor(() => expect(getByTestId("recharts-barchart")).toBeTruthy());

    await waitFor(() => {
      const xLabel = getByTestId("xaxis-label").textContent ?? "";
      expect(xLabel).toBe("Sales Region");
    });
  });

  // ------------------------------------------------------------------
  // Test 6: dv-bound / legacy fallback — no tableId → series = raw y, no axis title
  // ------------------------------------------------------------------
  it("dv-bound widget (no tableId, no groupByColumn/metricColumn) uses raw y key for series name", async () => {
    const dvWidget: WidgetDto = {
      id: 78,
      dashboard_id: 1,
      title: "DV Bar",
      type: "bar",
      position: 11,
      config: {
        sql: "SELECT cat, SUM(val) AS value FROM demo.t GROUP BY cat",
        // No tableId, no groupByColumn, no metricColumn
      },
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };

    const { getByTestId } = render(wrap(<WidgetRenderer widget={dvWidget} />));
    await waitFor(() => expect(getByTestId("recharts-barchart")).toBeTruthy());

    const seriesName = getByTestId("bar-series-name").textContent ?? "";
    // No tableId → resolveLabel not called → raw y ("value")
    expect(seriesName).toBe("value");
  });

  // ------------------------------------------------------------------
  // Test 7: configVersion-driven re-render — series name updates after upsertColumn
  // ------------------------------------------------------------------
  it("series name updates live after upsertColumn bumps configVersion (configVersion-driven re-render)", async () => {
    const widget = makeBarWidget();
    const { getByTestId } = render(wrap(<WidgetRenderer widget={widget} />));

    await waitFor(() => expect(getByTestId("recharts-barchart")).toBeTruthy());

    // Initial: no stored label → series name = raw column name ("fare_amount" via resolveLabel)
    expect(getByTestId("bar-series-name").textContent).toBe("Sum of fare_amount"); // default title before a label exists (142: line-chart rule)

    // Mutate config directly — upsertColumn bumps configVersion → re-render fires
    act(() => {
      useColumnDisplayConfigStore.getState().upsertColumn(
        CHART_TABLE_ID,
        CHART_METRIC_COL,
        "Live Metric",
        null,
      );
    });

    await waitFor(() => {
      expect(getByTestId("bar-series-name").textContent).toBe("Live Metric");
    });
  });

  // ------------------------------------------------------------------
  // Test 8: tooltip content uses ColumnFormatTooltip with formatted value
  // ------------------------------------------------------------------
  it("tooltip renders formatted value via resolveFormatter (ColumnFormatTooltip wired)", async () => {
    // Seed a currency format spec for metricColumn
    vi.spyOn(clientModule, "listColumnDisplayConfig").mockResolvedValue([
      {
        table_id: CHART_TABLE_ID,
        column_name: CHART_METRIC_COL,
        label: null,
        format_spec: { kind: "number", thousandsSep: true, decimals: 0, currency: "$", percent: false },
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ]);

    const widget = makeBarWidget();
    const { getByTestId } = render(wrap(<WidgetRenderer widget={widget} />));

    await waitFor(() => expect(getByTestId("recharts-tooltip")).toBeTruthy());

    // Wait for loadConfig to populate store, then tooltip should show formatted value
    await waitFor(() => {
      const tooltipText = getByTestId("recharts-tooltip").textContent ?? "";
      // $1,234 (thousandsSep=true, currency="$", decimals=0)
      expect(tooltipText).toContain("$1,234");
    });
  });

  // ------------------------------------------------------------------
  // Test 8: pie slice labels run the metric value through resolveFormatter
  // (COLAPPLY-V115-02 follow-up — raw 1234 → "$1,234", not "1234")
  // ------------------------------------------------------------------
  it("pie slice labels are formatted via the metric column formatter", async () => {
    vi.spyOn(clientModule, "listColumnDisplayConfig").mockResolvedValue([
      {
        table_id: CHART_TABLE_ID,
        column_name: CHART_METRIC_COL,
        label: null,
        format_spec: { kind: "number", thousandsSep: true, decimals: 0, currency: "$", percent: false },
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ]);

    const widget = makeBarWidget({ type: "pie" });
    const { getAllByTestId } = render(wrap(<WidgetRenderer widget={widget} />));

    await waitFor(() => {
      const labels = getAllByTestId("pie-slice-label").map((n) => n.textContent ?? "");
      // The raw metric value 1234 renders as "$1,234", not "1234".
      expect(labels.some((t) => t === "$1,234")).toBe(true);
    });
  });

  // ------------------------------------------------------------------
  // Test 9: on-bar value labels (showValueLabels) also run through the metric formatter
  // ------------------------------------------------------------------
  it("bar value labels are formatted via the metric column formatter when shown", async () => {
    vi.spyOn(clientModule, "listColumnDisplayConfig").mockResolvedValue([
      {
        table_id: CHART_TABLE_ID,
        column_name: CHART_METRIC_COL,
        label: null,
        format_spec: { kind: "number", thousandsSep: true, decimals: 0, currency: "$", percent: false },
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ]);

    const widget = makeBarWidget({
      config: { ...makeBarWidget().config, showValueLabels: true },
    });
    const { getByTestId } = render(wrap(<WidgetRenderer widget={widget} />));

    await waitFor(() => {
      // Synthetic 1234 → "$1,234" via the column formatter (not the plain toLocaleString default).
      expect(getByTestId("labellist-formatted").textContent).toBe("$1,234");
    });
  });
});

// ────────────────────────────────────────────────────────────────────────────
// resolveAggregatedDrillTarget — aggregated charts drill on the GROUP-BY column,
// never a diverged drillDownColumn that isn't in the aggregated row (the reported
// `Device_Manufacturer = 'undefined'` bug).
// ────────────────────────────────────────────────────────────────────────────
describe("resolveAggregatedDrillTarget (drill on group-by column)", () => {
  it("uses the group-by column even when drillDownColumn diverges (no undefined)", () => {
    const row = { Location_City: "NYC", value: 5 };
    const out = resolveAggregatedDrillTarget(row, "Location_City", "Device_Manufacturer", "string");
    expect(out.column).toBe("Location_City");
    expect(out.value).toBe("NYC"); // NOT undefined
    expect(out.dataType).toBe("string"); // inferred (diverged → not the persisted type)
  });

  it("keeps the persisted type when group-by and drill-down agree", () => {
    const row = { region: "East", value: 9 };
    const out = resolveAggregatedDrillTarget(row, "region", "region", "string");
    expect(out.column).toBe("region");
    expect(out.value).toBe("East");
    expect(out.dataType).toBe("string");
  });

  it("infers number type for a numeric group-by category", () => {
    const row = { year: 2024, value: 3 };
    const out = resolveAggregatedDrillTarget(row, "year", "something_else", "string");
    expect(out.column).toBe("year");
    expect(out.value).toBe(2024);
    expect(out.dataType).toBe("number");
  });

  it("falls back to drillDownColumn when there is no group-by column", () => {
    const row = { city: "LA", value: 1 };
    const out = resolveAggregatedDrillTarget(row, "", "city", "string");
    expect(out.column).toBe("city");
    expect(out.value).toBe("LA");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Phase 98 Plan 02 (VIZSQL-V119-02/03) — customWhere WHERE injection in RecordsTableRenderer
// ─────────────────────────────────────────────────────────────────────────────

describe("Phase 98-02 — RecordsTableRenderer customWhere page-fetch SQL injection", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("injects WHERE (<predicate>) before LIMIT when customWhere is set", async () => {
    const runSqlSpy = vi
      .spyOn(clientModule, "runSql")
      .mockResolvedValue(EMPTY_RESPONSE as unknown as Record<string, unknown>);

    const widget = makeWidget({
      type: "records",
      config: {
        table: "events",
        tableId: 42,
        columns: "id, name",
        pageSize: 25,
        customWhere: "q = 1",
      },
    });

    render(wrap(<WidgetRenderer widget={widget} />));

    // Page-fetch effect fires; assert SQL contains WHERE clause before LIMIT
    await waitFor(() => expect(runSqlSpy).toHaveBeenCalled());
    const sql: string = String(runSqlSpy.mock.calls[0][0]);
    expect(sql).toContain("WHERE (q = 1)");
    // WHERE must appear before LIMIT
    expect(sql.indexOf("WHERE")).toBeLessThan(sql.indexOf("LIMIT"));
  });

  it("byte-identical SQL when customWhere is absent (VIZSQL-V119-03)", async () => {
    const runSqlSpy = vi
      .spyOn(clientModule, "runSql")
      .mockResolvedValue(EMPTY_RESPONSE as unknown as Record<string, unknown>);

    const widget = makeWidget({
      type: "records",
      config: {
        table: "events",
        tableId: 42,
        columns: "id, name",
        pageSize: 25,
        // No customWhere key
      },
    });

    render(wrap(<WidgetRenderer widget={widget} />));

    await waitFor(() => expect(runSqlSpy).toHaveBeenCalled());
    const sql: string = String(runSqlSpy.mock.calls[0][0]);
    // No WHERE clause injected
    expect(sql).not.toContain("WHERE");
    // Standard form: SELECT <cols> FROM <table> LIMIT <pageSize> OFFSET 0
    expect(sql).toBe("SELECT id, name FROM events LIMIT 25 OFFSET 0");
  });
});

// ── Phase 101 (YAXIS-V119-04): bar renderer byte-identical + spread tests ──
// Mode-output math (absent→{}, smart→['auto','auto'], log→[posMin,'auto']+scale+allowDataOverflow,
// no-positive→{}) is runtime-locked in src/lib/yAxisScale.spec.ts (plan 101-01). These tests
// verify only that the STRUCTURAL WIRING is correct in WidgetRenderer's BarRenderer: the spread
// reaches BOTH value-axis elements (horizontal XAxis + vertical YAxis) and NOT the category axes.
describe("Phase 101 — BarRenderer yAxisScaleProps wiring (static-source assertions)", () => {
  it("value axes derive scale props only via yAxisScaleProps (byte-identical when absent)", () => {
    const { readFileSync } = require("node:fs");
    const { resolve } = require("node:path");
    const src = readFileSync(resolve(__dirname, "WidgetRenderer.tsx"), "utf-8");
    // yAxisScaleProps must be imported
    expect(src).toMatch(/import.*yAxisScaleProps.*from.*yAxisScale/);
    // helper must be called and result assigned to scaleProps
    expect(src).toMatch(/scaleProps\s*=\s*yAxisScaleProps\(/);
    // No hardcoded domain or scale literals on axis elements (props must come from helper)
    expect(src).not.toMatch(/domain=\{\[0/);
    expect(src).not.toMatch(/scale="log"/);
  });

  it("scale-props spread reaches both value axes (horizontal XAxis + vertical YAxis), not category axes", () => {
    const { readFileSync } = require("node:fs");
    const { resolve } = require("node:path");
    const src = readFileSync(resolve(__dirname, "WidgetRenderer.tsx"), "utf-8");
    // 2 value-axis elements must carry {...scaleProps} in BarRenderer
    const spreadMatches = src.match(/\{\.\.\.(scaleProps)\}/g) ?? [];
    expect(spreadMatches.length).toBeGreaterThanOrEqual(2);
    // The category YAxis (type="category") must NOT carry scaleProps
    const categoryYAxisBlock = src.match(/YAxis\s+type="category"[^>]*\/?>/g) ?? [];
    for (const block of categoryYAxisBlock) {
      expect(block).not.toContain("scaleProps");
    }
    // The category XAxis (dataKey={x} in vertical layout) must NOT carry scaleProps
    // Assert by verifying that {dataKey={x}...} lines don't have the spread
    const xAxisCategoryBlock = src.match(/XAxis\s+dataKey=\{x\}[^>]*\/?>/g) ?? [];
    for (const block of xAxisCategoryBlock) {
      expect(block).not.toContain("scaleProps");
    }
  });

  it("BarRenderer reads config.yAxisScale and coalesces empty string to undefined", () => {
    const { readFileSync } = require("node:fs");
    const { resolve } = require("node:path");
    const src = readFileSync(resolve(__dirname, "WidgetRenderer.tsx"), "utf-8");
    // yAxisScale is read from config
    expect(src).toMatch(/yAxisScale/);
    // '' coalesced to undefined so absent/empty → no-props path
    expect(src).toMatch(/\|\|\s*undefined/);
  });
});

// ── Phase 102 Plan 03 (BARGRP-V119-02/03/04): BarRenderer multi-series branch ──
// Tests 1-6 all use static-source assertions (readFileSync) because recharts doesn't
// expose component props in JSDOM — mirrors the Phase 101 pattern above.
describe("Phase 102 Plan 03 — BarRenderer multi-series branch (BARGRP-V119-02/03/04)", () => {
  const { resolve } = require("node:path");

  // ── Test 1 (BARGRP-V119-04): single-series path is byte-identical ──
  // The EXISTING single-<Bar dataKey={y}>, <Cell> loop, and <LabelList> MUST all remain
  // in the source file, gated so they only render when NOT in multi-series mode.
  it("Test 1 (BARGRP-V119-04): single-series path contains dataKey={y}, <Cell loop, <LabelList (byte-identical guard)", () => {
    const { readFileSync } = require("node:fs");
    const src = readFileSync(resolve(__dirname, "WidgetRenderer.tsx"), "utf-8");
    // Single-series <Bar> uses the resolved y key (not a literal "value")
    expect(src).toMatch(/dataKey=\{y\}/);
    // Cell loop exists inside the bar renderer
    expect(src).toMatch(/data\.map\([^)]*=>\s*\(\s*<Cell/);
    // LabelList is present
    expect(src).toMatch(/<LabelList/);
  });

  // ── Test 2 (BARGRP-V119-02): multi-series branch maps top.series to <Bar> with conditional stackId ──
  it("Test 2 (BARGRP-V119-02): multi-series branch maps top.series to <Bar>, stackId conditionally applied (never empty string)", () => {
    const { readFileSync } = require("node:fs");
    const src = readFileSync(resolve(__dirname, "WidgetRenderer.tsx"), "utf-8");
    // Multi-series: top.series.map( -> <Bar dataKey=
    expect(src).toMatch(/top\.series\.map\(/);
    // stackId: "stacked" literal exists (for stacked mode)
    expect(src).toMatch(/stackId:\s*"stacked"/);
    // Conditional spread: stacked ? { stackId: "stacked" } : {} (or equivalent)
    expect(src).toMatch(/stacked\s*\?/);
    // NEVER an empty-string stackId (grouped mode omits the prop entirely)
    expect(src).not.toMatch(/stackId=""/);
    expect(src).not.toMatch(/stackId:\s*""/);
    // isMultiColumnBarGroupBy must be imported and used
    expect(src).toMatch(/isMultiColumnBarGroupBy/);
  });

  // ── Test 3 (BARGRP-V119-03): truncation note uses config-hint + bar-truncated-note testid ──
  it("Test 3 (BARGRP-V119-03): truncation note has data-testid='bar-truncated-note', uses className config-hint, NOT config-hint-warning", () => {
    const { readFileSync } = require("node:fs");
    const src = readFileSync(resolve(__dirname, "WidgetRenderer.tsx"), "utf-8");
    // data-testid must be present
    expect(src).toMatch(/data-testid="bar-truncated-note"/);
    // Guarded by multiSeries && top.truncated
    expect(src).toMatch(/multiSeries.*top\.truncated|top\.truncated.*multiSeries/);
    // className must be config-hint, NEVER config-hint-warning
    expect(src).toMatch(/className="config-hint"/);
    expect(src).not.toMatch(/config-hint-warning/);
    // Color via theme token, not hardcoded hex
    expect(src).toMatch(/var\(--accent-text\)/);
  });

  // ── Test 4 (BARGRP-V119-02): colors from themeColorsFor, compound labels, NO Cell/LabelList in multi branch ──
  it("Test 4 (BARGRP-V119-02): multi-series uses themeColorsFor + BAR_SERIES_SEPARATOR; <Cell and <LabelList remain only in single-series guard", () => {
    const { readFileSync } = require("node:fs");
    const src = readFileSync(resolve(__dirname, "WidgetRenderer.tsx"), "utf-8");
    // themeColorsFor must be imported and called in BarRenderer
    expect(src).toMatch(/themeColorsFor\(/);
    // BAR_SERIES_SEPARATOR is imported (from barGroupedSeries)
    expect(src).toMatch(/BAR_SERIES_SEPARATOR/);
    // toBarPivotInput must be imported
    expect(src).toMatch(/toBarPivotInput/);
    // Cell and LabelList are still in the source (for single-series), not removed entirely
    expect(src).toMatch(/<Cell/);
    expect(src).toMatch(/<LabelList/);
  });

  // ── Test 5 (BARGRP-V119-02): drill-down on bucket reads payload["bucket"], dispatches groupByColumns[0] ──
  it("Test 5 (BARGRP-V119-02): multi-series drill uses payload[\"bucket\"] and column: groupByColumns[0]", () => {
    const { readFileSync } = require("node:fs");
    const src = readFileSync(resolve(__dirname, "WidgetRenderer.tsx"), "utf-8");
    // Drill reads ["bucket"] from payload in multi-series branch
    expect(src).toMatch(/\["bucket"\]/);
    // Dispatches with groupByColumns[0] as the column
    expect(src).toMatch(/groupByColumns\[0\]/);
  });

  // ── Test 6 (BARGRP-V119-02): ColumnFormatTooltip gets groupByColumns[0] in multi mode, not "bucket" ──
  it("Test 6 (BARGRP-V119-02): ColumnFormatTooltip receives groupByColumns[0] (not 'bucket') in multi-series mode", () => {
    const { readFileSync } = require("node:fs");
    const src = readFileSync(resolve(__dirname, "WidgetRenderer.tsx"), "utf-8");
    // ColumnFormatTooltip groupByColumn prop is conditional in multi mode
    expect(src).toMatch(/groupByColumn=\{multiSeries\s*\?/);
    // It uses groupByColumns[0] not "bucket"
    expect(src).toMatch(/groupByColumns\[0\]/);
    // "bucket" must NOT be passed as a groupByColumn prop literal
    expect(src).not.toMatch(/groupByColumn="bucket"/);
  });

  // ── Invariant: BarRenderer adds NO materialize/dropFilterView calls ──
  it("Invariant: BarRenderer does not call materializeFilter or dropFilterView", () => {
    const { readFileSync } = require("node:fs");
    const src = readFileSync(resolve(__dirname, "WidgetRenderer.tsx"), "utf-8");
    // Extract only the BarRenderer function body (between BarRenderer definition and LineRenderer)
    const barStart = src.indexOf("const BarRenderer = (");
    const lineStart = src.indexOf("const LineRenderer = (");
    const barBody = barStart !== -1 && lineStart !== -1 ? src.slice(barStart, lineStart) : "";
    expect(barBody).not.toMatch(/materializeFilter/);
    expect(barBody).not.toMatch(/dropFilterView/);
  });
});

// Min bar size → scroll region (so bars aren't squeezed too thin to read).
describe("BarRenderer — minBarSize scroll region", () => {
  afterEach(() => vi.restoreAllMocks());

  const CATS = ["a", "b", "c", "d", "e", "f"];
  const VALS = [10, 20, 30, 40, 50, 60];
  const barWidget = (config: Record<string, unknown>) =>
    makeWidget({
      type: "bar",
      config: {
        sql: "SELECT category, COUNT(*) AS value FROM sales GROUP BY category ORDER BY value DESC LIMIT 100",
        tableId: 42,
        groupByColumn: "category",
        metricColumn: "value",
        ...config,
      },
    });

  it("minBarSize=0 (default) → no scroll region (byte-identical fit-to-container path)", async () => {
    const runSqlSpy = vi
      .spyOn(clientModule, "runSql")
      .mockResolvedValue(buildResponse(["category", "value"], [CATS, VALS]) as Record<string, unknown>);
    const { container } = render(wrap(<WidgetRenderer widget={barWidget({ minBarSize: 0 })} />));
    await waitFor(() => expect(runSqlSpy).toHaveBeenCalled());
    // Wait for the bar chart to render (data settled), then assert the fit-to-container path.
    await waitFor(() => expect(container.querySelector('[data-testid="bar-chart"]')).not.toBeNull());
    expect(container.querySelector('[data-testid="bar-scroll-region"]')).toBeNull();
  });

  it("vertical bars + minBarSize>0 → horizontal scroll region with min-width sized to the categories", async () => {
    const runSqlSpy = vi
      .spyOn(clientModule, "runSql")
      .mockResolvedValue(buildResponse(["category", "value"], [CATS, VALS]) as Record<string, unknown>);
    const { container } = render(wrap(<WidgetRenderer widget={barWidget({ minBarSize: 24, horizontal: false })} />));
    await waitFor(() => expect(runSqlSpy).toHaveBeenCalled());
    const region = await waitFor(() => {
      const el = container.querySelector('[data-testid="bar-scroll-region"]') as HTMLElement | null;
      expect(el).not.toBeNull();
      return el!;
    });
    // Vertical bars scroll horizontally, never vertically.
    expect(region.style.overflowX).toBe("auto");
    expect(region.style.overflowY).toBe("hidden");
    // Inner box carries the computed min-width: 6 cats * (1*24 + max(12,8)) = 216px.
    const inner = region.firstElementChild as HTMLElement;
    expect(inner.style.minWidth).toBe("216px");
    expect(inner.style.minHeight).toBe("");
  });

  it("horizontal bars + minBarSize>0 → vertical scroll region with min-height sized to the categories", async () => {
    const runSqlSpy = vi
      .spyOn(clientModule, "runSql")
      .mockResolvedValue(buildResponse(["category", "value"], [CATS, VALS]) as Record<string, unknown>);
    const { container } = render(wrap(<WidgetRenderer widget={barWidget({ minBarSize: 24, horizontal: true })} />));
    await waitFor(() => expect(runSqlSpy).toHaveBeenCalled());
    const region = await waitFor(() => {
      const el = container.querySelector('[data-testid="bar-scroll-region"]') as HTMLElement | null;
      expect(el).not.toBeNull();
      return el!;
    });
    // Horizontal bars scroll vertically, never horizontally.
    expect(region.style.overflowY).toBe("auto");
    expect(region.style.overflowX).toBe("hidden");
    const inner = region.firstElementChild as HTMLElement;
    expect(inner.style.minHeight).toBe("216px");
    expect(inner.style.minWidth).toBe("");
  });
});

// ─── Heatmap: routed from INSIDE AggregatedWidgetRenderer's switch ────────────
//
// Unlike calendar/timeline (which short-circuit before the aggregated path and
// own their own fetch), heatmap deliberately rides the shared aggregated
// contract. That is what gives it filters, dv binding, FROM-swap and materialize
// for free — so the thing worth pinning here is that it stays ON that path and
// receives the fetched rows, not how it draws them (HeatmapRenderer.spec.tsx
// owns the SVG).

// Mocked so this spec asserts ROUTING + the props handed over.
vi.mock("./HeatmapRenderer", () => ({
  default: (props: Record<string, unknown>) => (
    <div
      data-testid="heatmap-renderer"
      data-row-count={String(((props.data as unknown[]) ?? []).length)}
      data-truncation={JSON.stringify(props.truncation ?? null)}
      data-group-by={String(
        (((props.config as Record<string, unknown>)?.groupByColumns as string[]) ?? []).join(","),
      )}
      // Every prop other than data/config — drillProps would show up here as
      // widgetId/tableId/drillDownColumn/... so an exact-set assertion catches
      // a drill thread AND any future prop leak.
      data-extra-props={Object.keys(props)
        .filter((k) => k !== "data" && k !== "config")
        .sort()
        .join(",")}
    />
  ),
}));

const HEATMAP_SQL =
  "SELECT day_name, hour_of_day, AVG(dl_speed) AS value FROM demo.cells " +
  "GROUP BY day_name, hour_of_day ORDER BY value DESC LIMIT 5000";

const makeHeatmapWidget = (overrides: Partial<WidgetDto> = {}): WidgetDto =>
  makeWidget({
    id: 77,
    type: "heatmap",
    config: {
      sql: HEATMAP_SQL,
      tableId: 42,
      metricColumn: "dl_speed",
      aggregation: "AVG",
      groupByColumns: ["day_name", "hour_of_day"],
    },
    ...overrides,
  });

const heatmapResponse = {
  column_headers: ["day_name", "hour_of_day", "value"],
  column_1: ["Monday", "Monday", "Tuesday"],
  column_2: [0, 1, 0],
  column_3: [10, 20, 30],
};

describe("WidgetRenderer — heatmap rides the shared aggregated path", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("routes widget.type === 'heatmap' to <HeatmapRenderer /> with the fetched intersection rows", async () => {
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue(heatmapResponse);

    render(wrap(<WidgetRenderer widget={makeHeatmapWidget()} />));

    await waitFor(() => expect(screen.getByTestId("heatmap-renderer")).toBeInTheDocument());
    const el = screen.getByTestId("heatmap-renderer");
    // All three (x,y) rows arrive as `data` — the renderer owns no fetch of its own.
    expect(el.getAttribute("data-row-count")).toBe("3");
    // groupByColumns must reach the renderer; it resolves x/y columns from them.
    expect(el.getAttribute("data-group-by")).toBe("day_name,hour_of_day");
    // It must NOT fall through to the unconfigured placeholder.
    expect(screen.queryByText(/Select a table/)).toBeNull();
  });

  it("issues the widget's own GROUP BY query, once", async () => {
    const spy = clientModule.runSql as ReturnType<typeof vi.fn>;
    spy.mockResolvedValue(heatmapResponse);

    render(wrap(<WidgetRenderer widget={makeHeatmapWidget()} />));

    await waitFor(() => expect(screen.getByTestId("heatmap-renderer")).toBeInTheDocument());
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0]).toContain("GROUP BY day_name, hour_of_day");
    // No client-side WHERE injection on the aggregated path.
    expect(spy.mock.calls[0][0]).not.toContain("WHERE");
  });

  it("threads NO drill props — a cell is a 2-dimension intersection, not one column", async () => {
    // supportsDrillDown is false for heatmap: the generic drill dispatches ONE
    // column, so a cell click would silently filter on X only and misrepresent
    // what the operator clicked. Pinned at the wiring level, not just the registry.
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue(heatmapResponse);

    render(wrap(<WidgetRenderer widget={makeHeatmapWidget()} />));

    await waitFor(() => expect(screen.getByTestId("heatmap-renderer")).toBeInTheDocument());
    // Exactly `data` + `config` + the Phase 127 `truncation` banner prop: no widgetId/tableId/drillDownColumn/dashboardId.
    expect(screen.getByTestId("heatmap-renderer").getAttribute("data-extra-props")).toBe("truncation");
  });

  it("RLMETA-1: has_more_records/total_number_of_records FIRST in the payload do not zero the row count", async () => {
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue({
      has_more_records: false,
      total_number_of_records: 3,
      ...heatmapResponse,
    });

    render(wrap(<WidgetRenderer widget={makeHeatmapWidget()} />));

    await waitFor(() => expect(screen.getByTestId("heatmap-renderer")).toBeInTheDocument());
    expect(screen.getByTestId("heatmap-renderer").getAttribute("data-row-count")).toBe("3");
  });

  it("RLMETA-2: has_more_records true LAST in the payload is ignored as a data column", async () => {
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue({
      ...heatmapResponse,
      total_number_of_records: 3,
      has_more_records: true,
    });

    render(wrap(<WidgetRenderer widget={makeHeatmapWidget()} />));

    await waitFor(() => expect(screen.getByTestId("heatmap-renderer")).toBeInTheDocument());
    expect(screen.getByTestId("heatmap-renderer").getAttribute("data-row-count")).toBe("3");
  });

  // ── Phase 127 plan 06: real-signal truncation ─────────────────────────────
  const gridRes = (n: number, extra: Record<string, unknown> = {}) => ({
    column_headers: ["day_name", "hour_of_day", "value"],
    column_1: Array.from({ length: n }, (_, i) => `d${i}`),
    column_2: Array.from({ length: n }, () => 0),
    column_3: Array.from({ length: n }, (_, i) => i),
    ...extra,
  });
  const lastSql = () => {
    const calls = (clientModule.runSql as ReturnType<typeof vi.fn>).mock.calls;
    return calls[calls.length - 1][0] as string;
  };

  it("RLHM-wire-bump: heatmap SQL LIMIT 5000 is sent as LIMIT 5001", async () => {
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue(heatmapResponse);
    render(wrap(<WidgetRenderer widget={makeHeatmapWidget()} />));
    await waitFor(() => expect(screen.getByTestId("heatmap-renderer")).toBeInTheDocument());
    expect(lastSql()).toMatch(/LIMIT 5001$/);
  });

  it("RLHM-wire-full-5000: exactly 5,000 rows draw whole with no banner", async () => {
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue(gridRes(5000));
    render(wrap(<WidgetRenderer widget={makeHeatmapWidget()} />));
    await waitFor(() => expect(screen.getByTestId("heatmap-renderer").getAttribute("data-row-count")).toBe("5000"));
    expect(screen.getByTestId("heatmap-renderer").getAttribute("data-truncation")).toBe("null");
  });

  it("RLHM-wire-over: 5,001 rows -> 5,000 shown + result-limit truncation", async () => {
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue(gridRes(5001));
    render(wrap(<WidgetRenderer widget={makeHeatmapWidget()} />));
    await waitFor(() => expect(screen.getByTestId("heatmap-renderer").getAttribute("data-row-count")).toBe("5000"));
    expect(screen.getByTestId("heatmap-renderer").getAttribute("data-truncation")).toBe(
      '{"shown":5000,"reason":"result-limit"}',
    );
  });

  it("RLHM-wire-server-cut: LIMIT 2500 cut to 1,000 by the server -> deployment-max", async () => {
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue(
      gridRes(1000, { has_more_records: true }),
    );
    const w = makeHeatmapWidget({
      config: { ...makeHeatmapWidget().config, sql: HEATMAP_SQL.replace("LIMIT 5000", "LIMIT 2500") },
    });
    render(wrap(<WidgetRenderer widget={w} />));
    await waitFor(() => expect(screen.getByTestId("heatmap-renderer").getAttribute("data-row-count")).toBe("1000"));
    expect(screen.getByTestId("heatmap-renderer").getAttribute("data-truncation")).toBe(
      '{"shown":1000,"reason":"deployment-max"}',
    );
  });

  it("RLHM-wire-retry: the view-not-found retry path also sends the bumped SQL", async () => {
    const comboHash = 'table:42:day_name|eq|"A"';
    mockVizToHash["w:77"] = comboHash;
    mockRegistry[comboHash] = { viewName: "_kbi_combo_c_stale", expiresAt: Date.now() + 60000, materializing: false };
    const { useFilterCombinationStore } = await import("../../store/filterCombinationStore");
    (useFilterCombinationStore as unknown as { getState: () => Record<string, unknown> }).getState = () => ({
      vizToHash: mockVizToHash,
      registry: mockRegistry,
      combinationVersion: mockCombinationVersion,
      clearEntry: vi.fn(),
    });
    const spy = clientModule.runSql as ReturnType<typeof vi.fn>;
    spy.mockReset();
    spy.mockImplementation((sql: string) =>
      sql.includes("_kbi_combo_c_stale")
        ? Promise.reject(new Error("SqlEngine: Object '_kbi_combo_c_stale' not found (S/SDc:1513)"))
        : Promise.resolve(heatmapResponse),
    );
    render(wrap(<WidgetRenderer widget={makeHeatmapWidget()} />));
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(2));
    const [first, second] = spy.mock.calls.map((c) => c[0] as string);
    expect(first).toMatch(/_kbi_combo_c_stale.*LIMIT 5001$/);
    expect(second).not.toContain("_kbi_combo_c_stale");
    expect(second).toMatch(/LIMIT 5001$/);
  });

  it("RLCHART-limited: a server-cut bar chart shows 'Limited to N rows'", async () => {
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockResolvedValue({
      column_headers: ["g", "value"], column_1: ["A", "B"], column_2: [1, 2], has_more_records: true,
    });
    render(wrap(<WidgetRenderer widget={makeAggregatedWidget()} />));
    const note = await screen.findByTestId("chart-limited-note");
    expect(note.textContent).toBe("Limited to 2 rows");
    expect(note.getAttribute("title")).toContain("KINETICA_MAX_ROWS_PER_QUERY");
  });

  it("RLCHART-not-limited: no note when the server did not cut the result", async () => {
    const spy = clientModule.runSql as ReturnType<typeof vi.fn>;
    spy.mockResolvedValue({ column_headers: ["g", "value"], column_1: ["A"], column_2: [1], has_more_records: false });
    render(wrap(<WidgetRenderer widget={makeAggregatedWidget()} />));
    await waitFor(() => expect(spy).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByTestId("chart-limited-note")).toBeNull();
  });

  it("RLCHART-bar-sql-untouched: a non-heatmap widget's SQL is sent unmodified", async () => {
    const spy = clientModule.runSql as ReturnType<typeof vi.fn>;
    spy.mockResolvedValue({ column_headers: ["g", "value"], column_1: ["A"], column_2: [1] });
    render(wrap(<WidgetRenderer widget={makeAggregatedWidget()} />));
    await waitFor(() => expect(spy).toHaveBeenCalled());
    expect(lastSql()).toMatch(/LIMIT 100$/);
  });
});

// ---- Phase 165: Download menu (CSV | GeoJSON) for records tables with spatial columns ----
describe("RecordsTableRenderer Download menu (Phase 165)", () => {
  const geoTable = (columns: Record<string, string>): import("../../api/client").TableDto => ({
    id: 50, name: "sales", schema: "", columns, created_at: "", updated_at: "",
  });
  const LATLON = geoTable({ region: "string", amount: "double", pickup_latitude: "double", pickup_longitude: "double" });
  const PLAIN = geoTable({ region: "string", amount: "double" });
  const cnt = (n: number) => ({ column_headers: ["total"], column_datatypes: ["long"], column_1: [n] });

  beforeEach(() => {
    (clientModule.runSql as ReturnType<typeof vi.fn>).mockReset();
    useFilterStore.getState().reset();
    useFilterViewStore.getState().reset();
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:x");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    useAuthStore.setState({ exportLimits: { maxRows: null, maxFileMb: null, maxConcurrentPerUser: 2 } });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const renderTable = async (tables: import("../../api/client").TableDto[], count = 1, cfg: Record<string, unknown> = {}) => {
    const m = clientModule.runSql as ReturnType<typeof vi.fn>;
    m.mockResolvedValueOnce(buildCsvResponse(["region", "amount"], [["EAST", 100]]))
      .mockResolvedValueOnce(cnt(count))
      .mockResolvedValue(buildCsvResponse(["region", "amount"], [["EAST", 100]]));
    const widget = makeCsvRecordsWidget(Object.keys(cfg).length ? { config: { ...makeCsvRecordsWidget().config, ...cfg } } : {});
    render(wrap(<WidgetRenderer widget={widget} tables={tables} />));
    await waitFor(() => screen.getByText(/^Showing .+ of [\d,]+$/));
    return m;
  };

  it("DLMENU-1: spatial table -> menu button with aria-haspopup/aria-expanded; no menu until clicked", async () => {
    await renderTable([LATLON]);
    const btn = screen.getByRole("button", { name: "Download ▾" });
    expect(btn).toHaveAttribute("aria-haspopup", "menu");
    expect(btn).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.click(btn);
    expect(btn).toHaveAttribute("aria-expanded", "true");
    const menu = screen.getByRole("menu");
    expect(menu.className).toBe("download-menu");
    const items = screen.getAllByRole("menuitem");
    expect(items.map((i) => i.textContent)).toEqual(["CSV", "GeoJSON"]);
    items.forEach((i) => expect(i.className).toBe("download-menu-item"));
  });

  it("DLMENU-2: plain table keeps the plain Download button (no menu semantics)", async () => {
    await renderTable([PLAIN]);
    const btn = screen.getByRole("button", { name: "Download" });
    expect(btn).not.toHaveAttribute("aria-haspopup");
    expect(screen.queryByRole("button", { name: "Download ▾" })).toBeNull();
  });

  it("DLMENU-4: Escape and outside mousedown close the menu", async () => {
    await renderTable([LATLON]);
    const btn = screen.getByRole("button", { name: "Download ▾" });
    fireEvent.click(btn);
    expect(screen.getByRole("menu")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(btn).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(btn);
    expect(screen.getByRole("menu")).toBeTruthy();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.click(btn);
    fireEvent.mouseDown(screen.getByRole("menuitem", { name: "CSV" }));
    expect(screen.getByRole("menu")).toBeTruthy(); // inside mousedown keeps it open
  });

  it("DLMENU-5: CSV item = today's behaviour (small table downloads in-browser, no dialog), menu closes", async () => {
    const m = await renderTable([LATLON], 1);
    fireEvent.click(screen.getByRole("button", { name: "Download ▾" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "CSV" }));
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(m.mock.calls.slice(2).some((c) => /SELECT region, amount FROM sales/.test(c[0] as string))).toBe(true);
  });

  it("DLMENU-6: CSV item on a large table opens the dialog with CSV selected", async () => {
    await renderTable([LATLON], 5_000_000);
    fireEvent.click(screen.getByRole("button", { name: "Download ▾" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "CSV" }));
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(screen.getByRole("radio", { name: "CSV" })).toBeChecked();
  });

  it("DLMENU-7: GeoJSON item always opens the dialog (even small tables) with GeoJSON preselected", async () => {
    const m = await renderTable([LATLON], 1);
    fireEvent.click(screen.getByRole("button", { name: "Download ▾" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "GeoJSON" }));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(screen.getByRole("radio", { name: "GeoJSON" })).toBeChecked();
    expect(m.mock.calls.length).toBe(2); // no in-browser CSV fetch
  });

  it("DLMENU-8: .download-menu rules exist in global.css (menu opens upward, opaque panel)", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const css = readFileSync(resolve(__dirname, "../../styles/global.css"), "utf8");
    const rule = (sel: string) => css.match(new RegExp(`\\n${sel.replace(/\./g, "\\.")}\\s*\\{([^}]*)\\}`))?.[1] ?? "";
    expect(rule(".download-menu")).toContain("bottom:");
    expect(rule(".download-menu")).toContain("var(--panel-solid)");
    expect(rule(".download-menu-item")).not.toBe("");
    expect(rule(".download-menu-container")).toContain("position: relative");
  });
});
