/**
 * Phase 90 Plan 03 (COMBO-V118-01 / COMBO-V118-03): useCombinationOrchestrator spec.
 *
 * 11 scenarios covering:
 *   1  No trigger widgets → zero POSTs
 *   2  Single widget, no active filters (NOFILTER) → zero POSTs; vizToHash undefined
 *   3  Single widget, one active filter → ONE POST with correct combinationKey; registry entry
 *   4  Two widgets, same hash → ONE POST; both vizToHash point to same hash; refCount 2
 *   5  Two widgets, different hashes → TWO POSTs; two distinct registry entries
 *   6  Hash gone on tick 2 → release; dropCombinationView called when refCount reaches 0
 *   7  markMaterializing race guard → second tick skips POST when materializing:true
 *   8  Ceiling exceeded → at most N unique hashes; over-ceiling widgets fallback; toast once
 *   9  NOFILTER sentinel guard → no markMaterializing, no POST, setVizHash undefined
 *  10  filterVersion dep isolation → combinationVersion bump does NOT re-fire orchestrator
 *  11  Unmount abort → AbortController aborted; no setEntry after unmount
 *
 * Phase 93.5 spatial scenarios (SC1-SC6) + sole-trigger grep gate.
 */

import * as fs from "fs";
import * as path from "path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";
import type { Mock } from "vitest";

import { useCombinationOrchestrator } from "./useCombinationOrchestrator";
import { useFilterStore } from "../store/filterStore";
import { useFilterCombinationStore } from "../store/filterCombinationStore";
import { useAuthStore } from "../store/auth";
import { useToastStore } from "../store/toast";
import { useSpatialFilterStore, type Shape } from "../store/spatialFilterStore";
import { stableComboHash } from "../lib/stableComboHash";
import { SPATIAL_DRAWS_SENTINEL } from "../components/charts/filterSourceTypes";
import type { WidgetDto, DashboardLayerDto, DynamicViewRow } from "../api/client";
import { dvSourceComboHash } from "../lib/dvSourceCombo";
import type { ActiveFilter } from "../store/filterStore";

// ---------------------------------------------------------------------------
// Mock the client module
// ---------------------------------------------------------------------------
vi.mock("../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/client")>();
  return {
    ...actual,
    materializeFilter: vi.fn(),
    dropCombinationView: vi.fn(),
  };
});

import { materializeFilter, dropCombinationView } from "../api/client";

// ---------------------------------------------------------------------------
// Factories
// ---------------------------------------------------------------------------
const DASH_ID = 42;
const TABLE_A = 100;
const TABLE_B = 200;

/** Build a map widget with an eligible latlon spatial target for the given tableId. */
function makeMapWidgetWithTarget(id: number, tableId: number): WidgetDto {
  return {
    id,
    dashboard_id: DASH_ID,
    title: `Map ${id}`,
    type: "map",
    position: id,
    config: {
      spatialTargets: [
        { tableId, spatialMode: "latlon", lonCol: "lon", latCol: "lat" },
      ],
    },
    created_at: "2026-06-01T00:00:00Z",
    updated_at: "2026-06-01T00:00:00Z",
  };
}

function makeWidget(overrides: {
  id: number;
  type?: string;
  tableId?: number;
  filterSelection?: { sourceMode: "all" | "allowlist"; allowedSourceWidgetIds: (number | string)[] };
  respondToFilters?: boolean;
}): WidgetDto {
  return {
    id: overrides.id,
    dashboard_id: DASH_ID,
    title: `Widget ${overrides.id}`,
    type: overrides.type ?? "bar",
    position: 0,
    config: {
      ...(overrides.tableId !== undefined ? { tableId: overrides.tableId } : {}),
      ...(overrides.filterSelection ? { filterSelection: overrides.filterSelection } : {}),
      ...(overrides.respondToFilters !== undefined ? { respondToFilters: overrides.respondToFilters } : {}),
    },
    created_at: "2026-06-01T00:00:00Z",
    updated_at: "2026-06-01T00:00:00Z",
  };
}

function makeLayer(overrides: {
  id: number;
  tableId?: number;
  dynamic_view_id?: number | null;
  filter_scope?: { sourceMode: "all" | "allowlist"; allowedSourceWidgetIds: number[] };
}): DashboardLayerDto {
  return {
    id: overrides.id,
    dashboard_id: DASH_ID,
    table_id: overrides.tableId ?? TABLE_A,
    layer_type: "KineticaWms",
    position: 0,
    config: {},
    info_enabled: 0,
    info_columns: null,
    info_template: null,
    dynamic_view_id: overrides.dynamic_view_id ?? null,
    cb_config: null,
    track_config: null,
    ...(overrides.filter_scope ? { filter_scope: overrides.filter_scope } : {}),
    created_at: "2026-06-01T00:00:00Z",
    updated_at: "2026-06-01T00:00:00Z",
  };
}

const FILTER_A: ActiveFilter = {
  column: "status",
  value: "active",
  dataType: "string",
  addedAt: 1000,
};

const FILTER_B: ActiveFilter = {
  column: "region",
  value: "west",
  dataType: "string",
  addedAt: 2000,
};

// Bump spatialFilterVersion to trigger the orchestrator (mirrors bumpFilterVersion)
function bumpSpatialFilterVersion() {
  act(() => {
    useSpatialFilterStore.setState((s) => ({ spatialFilterVersion: s.spatialFilterVersion + 1 }));
  });
}

// Set shapes + bump spatialFilterVersion atomically
function setShapes(shapes: Shape[]) {
  act(() => {
    useSpatialFilterStore.setState({ shapes, spatialFilterVersion: shapes.length > 0 ? 1 : 0 });
  });
}

// Advance the 300ms debounce using fake timers
function advanceDebounce() {
  act(() => {
    vi.advanceTimersByTime(310);
  });
}

// Bump filterVersion to trigger the orchestrator
function bumpFilterVersion() {
  act(() => {
    useFilterStore.setState((s) => ({ filterVersion: s.filterVersion + 1 }));
  });
}

// ---------------------------------------------------------------------------
// Setup / teardown
// ---------------------------------------------------------------------------
describe("useCombinationOrchestrator (Phase 90 COMBO-V118-01/03)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    // Reset stores to clean baseline
    useFilterCombinationStore.getState().reset();
    useFilterStore.setState({ filters: {}, dvFilters: {}, filterVersion: 0 });
    useAuthStore.setState({ maxCombinationViewsPerTable: 10 } as Parameters<typeof useAuthStore.setState>[0]);
    // Default: materializeFilter resolves to a view; dropCombinationView resolves OK
    (materializeFilter as Mock).mockReset();
    (materializeFilter as Mock).mockResolvedValue({ viewName: "_kbi_combo_v", expiresAt: 9_999_999_999 });
    (dropCombinationView as Mock).mockReset();
    (dropCombinationView as Mock).mockResolvedValue({});
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // -------------------------------------------------------------------------
  // Scenario 1: No trigger widgets → zero POSTs
  // -------------------------------------------------------------------------
  it("1: empty widgets array → zero POSTs fired", async () => {
    renderHook(() => useCombinationOrchestrator(DASH_ID, [], []));
    bumpFilterVersion();
    advanceDebounce();
    // Let all microtasks settle
    await act(async () => {
      await Promise.resolve();
    });
    expect(materializeFilter).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // Scenario 2: Single widget, no active filters → NOFILTER → zero POSTs
  // -------------------------------------------------------------------------
  it("2: single widget with no active filters → NOFILTER → zero POSTs; vizToHash undefined", async () => {
    const w = makeWidget({ id: 1, tableId: TABLE_A });
    // No filters in store for TABLE_A → resolveFilterSet returns [] → NOFILTER hash
    renderHook(() => useCombinationOrchestrator(DASH_ID, [w], []));
    bumpFilterVersion();
    advanceDebounce();
    await act(async () => {
      await Promise.resolve();
    });

    expect(materializeFilter).not.toHaveBeenCalled();
    // vizToHash for this widget should be undefined (deleted or never set)
    const state = useFilterCombinationStore.getState();
    const vizVal = state.vizToHash["w:1"];
    expect(vizVal === undefined || !("w:1" in state.vizToHash)).toBe(true);
  });

  // -------------------------------------------------------------------------
  // Scenario 3: Single widget, one active filter → ONE POST with correct combinationKey
  // -------------------------------------------------------------------------
  it("3: single widget with one active filter → ONE POST with correct combinationKey; registry entry present", async () => {
    const w = makeWidget({ id: 1, tableId: TABLE_A });
    useFilterStore.setState({ filters: { [TABLE_A]: [FILTER_A] } } as Parameters<typeof useFilterStore.setState>[0]);

    renderHook(() => useCombinationOrchestrator(DASH_ID, [w], []));
    bumpFilterVersion();
    advanceDebounce();

    await waitFor(() => {
      expect(materializeFilter).toHaveBeenCalledTimes(1);
    });

    const expectedHash = stableComboHash("table", TABLE_A, [FILTER_A]);
    const call = (materializeFilter as Mock).mock.calls[0][0];
    expect(call.combinationKey).toBe(expectedHash);
    expect(call.tableId).toBe(TABLE_A);
    expect(call.dashboardId).toBe(DASH_ID);

    // Wait for setEntry (async .then resolves)
    await waitFor(() => {
      const registry = useFilterCombinationStore.getState().registry;
      expect(registry[expectedHash]).toBeDefined();
      expect(registry[expectedHash]!.viewName).toBe("_kbi_combo_v");
      expect(registry[expectedHash]!.materializing).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // Scenario 4: Two widgets, same hash → ONE POST; both vizToHash same hash; refCount 2
  // -------------------------------------------------------------------------
  it("4: two widgets on same table with accept-all (same resolved set) → ONE POST; refCount 2", async () => {
    const w1 = makeWidget({ id: 1, tableId: TABLE_A });
    const w2 = makeWidget({ id: 2, tableId: TABLE_A });
    useFilterStore.setState({ filters: { [TABLE_A]: [FILTER_A] } } as Parameters<typeof useFilterStore.setState>[0]);

    renderHook(() => useCombinationOrchestrator(DASH_ID, [w1, w2], []));
    bumpFilterVersion();
    advanceDebounce();

    await waitFor(() => {
      expect(materializeFilter).toHaveBeenCalledTimes(1);
    });

    const expectedHash = stableComboHash("table", TABLE_A, [FILTER_A]);

    // Wait for both vizToHash entries to resolve
    await waitFor(() => {
      const state = useFilterCombinationStore.getState();
      expect(state.vizToHash["w:1"]).toBe(expectedHash);
      expect(state.vizToHash["w:2"]).toBe(expectedHash);
    });

    // refCount should be 2 (both widgets acquired)
    await waitFor(() => {
      const entry = useFilterCombinationStore.getState().registry[expectedHash];
      expect(entry).toBeDefined();
      expect(entry!.refCount).toBe(2);
    });
  });

  // -------------------------------------------------------------------------
  // Scenario 5: Two widgets, different hashes → TWO POSTs
  // -------------------------------------------------------------------------
  it("5: two widgets with different hashes → TWO POSTs; two distinct registry entries", async () => {
    // w1 accepts all filters (FILTER_A + filterWithSource),
    // w2's allowlist only matches filterWithSource (sourceWidgetId=99)
    const w1 = makeWidget({ id: 1, tableId: TABLE_A });
    const w2 = makeWidget({
      id: 2,
      tableId: TABLE_A,
      filterSelection: { sourceMode: "allowlist", allowedSourceWidgetIds: [99] },
    });
    const filterWithSource: ActiveFilter = { ...FILTER_B, sourceWidgetId: 99 };
    useFilterStore.setState({
      filters: { [TABLE_A]: [FILTER_A, filterWithSource] },
    } as Parameters<typeof useFilterStore.setState>[0]);

    (materializeFilter as Mock)
      .mockResolvedValueOnce({ viewName: "_kbi_combo_v1", expiresAt: 9_999_999_999 })
      .mockResolvedValueOnce({ viewName: "_kbi_combo_v2", expiresAt: 9_999_999_999 });

    renderHook(() => useCombinationOrchestrator(DASH_ID, [w1, w2], []));
    bumpFilterVersion();
    advanceDebounce();

    await waitFor(() => {
      expect(materializeFilter).toHaveBeenCalledTimes(2);
    });

    // Each call has a distinct combinationKey
    const keys = (materializeFilter as Mock).mock.calls.map((c: unknown[]) => (c[0] as { combinationKey: string }).combinationKey);
    expect(keys[0]).not.toBe(keys[1]);

    await waitFor(() => {
      const reg = useFilterCombinationStore.getState().registry;
      const allKeys = Object.keys(reg);
      expect(allKeys.length).toBeGreaterThanOrEqual(2);
    });
  });

  // -------------------------------------------------------------------------
  // Scenario 6: Hash gone on tick 2 → release; dropCombinationView called
  // -------------------------------------------------------------------------
  it("6: widget removed on tick 2 → release; dropCombinationView fired when refCount hits 0", async () => {
    const w1 = makeWidget({ id: 1, tableId: TABLE_A });
    useFilterStore.setState({ filters: { [TABLE_A]: [FILTER_A] } } as Parameters<typeof useFilterStore.setState>[0]);

    const { rerender } = renderHook(
      ({ widgets }: { widgets: WidgetDto[] }) =>
        useCombinationOrchestrator(DASH_ID, widgets, []),
      { initialProps: { widgets: [w1] } },
    );

    // Tick 1: establish the combo
    bumpFilterVersion();
    advanceDebounce();
    await waitFor(() => expect(materializeFilter).toHaveBeenCalledTimes(1));

    const expectedHash = stableComboHash("table", TABLE_A, [FILTER_A]);
    await waitFor(() => {
      expect(useFilterCombinationStore.getState().registry[expectedHash]).toBeDefined();
    });

    // Record view name before removal
    const viewName = useFilterCombinationStore.getState().registry[expectedHash]?.viewName;
    expect(viewName).toBeTruthy();

    // Tick 2: remove w1 from widgets list
    act(() => {
      rerender({ widgets: [] });
    });
    bumpFilterVersion();
    advanceDebounce();

    await waitFor(() => {
      expect(dropCombinationView).toHaveBeenCalledWith(
        expect.objectContaining({ viewName }),
      );
    });

    // Registry entry should be gone
    expect(useFilterCombinationStore.getState().registry[expectedHash]).toBeUndefined();
  });

  // -------------------------------------------------------------------------
  // Scenario 7: markMaterializing race guard → second tick skips POST
  // -------------------------------------------------------------------------
  it("7: second tick while first POST in-flight → markMaterializing guard skips duplicate POST", async () => {
    const w = makeWidget({ id: 1, tableId: TABLE_A });
    useFilterStore.setState({ filters: { [TABLE_A]: [FILTER_A] } } as Parameters<typeof useFilterStore.setState>[0]);

    const expectedHash = stableComboHash("table", TABLE_A, [FILTER_A]);

    // Pre-seed registry with materializing:true (simulates in-flight POST from prior tick)
    act(() => {
      useFilterCombinationStore.getState().markMaterializing(
        expectedHash,
        DASH_ID,
        "table",
        TABLE_A,
      );
    });

    // Make materializeFilter never resolve (simulates in-flight)
    (materializeFilter as Mock).mockReturnValue(new Promise(() => {}));

    renderHook(() => useCombinationOrchestrator(DASH_ID, [w], []));
    bumpFilterVersion();
    advanceDebounce();
    await act(async () => {
      await Promise.resolve();
    });

    // materializeFilter should NOT be called (markMaterializing guard active)
    expect(materializeFilter).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // Scenario 8: Ceiling exceeded → fallback + toast once per table
  // -------------------------------------------------------------------------
  it("8: N+1 unique hashes → ceil(N) unique POSTs; over-ceiling widgets get fallback; toast shown once with 'info'", async () => {
    const CEILING = 2;
    act(() => {
      useAuthStore.setState({ maxCombinationViewsPerTable: CEILING } as Parameters<typeof useAuthStore.setState>[0]);
    });

    // 3 widgets with 3 distinct filter combinations (CEILING+1 = 3)
    const filterC: ActiveFilter = { column: "col1", value: "A", dataType: "string", sourceWidgetId: 10, addedAt: 3000 };
    const filterD: ActiveFilter = { column: "col2", value: "B", dataType: "string", sourceWidgetId: 20, addedAt: 4000 };
    const filterE: ActiveFilter = { column: "col3", value: "C", dataType: "string", sourceWidgetId: 30, addedAt: 5000 };

    const w1 = makeWidget({
      id: 1,
      tableId: TABLE_A,
      filterSelection: { sourceMode: "allowlist", allowedSourceWidgetIds: [10] },
    });
    const w2 = makeWidget({
      id: 2,
      tableId: TABLE_A,
      filterSelection: { sourceMode: "allowlist", allowedSourceWidgetIds: [20] },
    });
    const w3 = makeWidget({
      id: 3,
      tableId: TABLE_A,
      filterSelection: { sourceMode: "allowlist", allowedSourceWidgetIds: [30] },
    });

    useFilterStore.setState({
      filters: { [TABLE_A]: [filterC, filterD, filterE] },
    } as Parameters<typeof useFilterStore.setState>[0]);

    // Spy on toastStore's showToast
    const origShowToast = useToastStore.getState().showToast;
    const toastSpy = vi.fn();
    useToastStore.setState({ showToast: toastSpy } as Parameters<typeof useToastStore.setState>[0]);

    (materializeFilter as Mock)
      .mockResolvedValueOnce({ viewName: "_kbi_combo_v1", expiresAt: 9_999_999_999 })
      .mockResolvedValueOnce({ viewName: "_kbi_combo_v2", expiresAt: 9_999_999_999 });

    renderHook(() => useCombinationOrchestrator(DASH_ID, [w1, w2, w3], []));
    bumpFilterVersion();
    advanceDebounce();

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // At most CEILING POSTs fired (ceiling=2 → at most 2 unique hashes)
    expect((materializeFilter as Mock).mock.calls.length).toBeLessThanOrEqual(CEILING);

    // Toast fired exactly ONCE for this table
    expect(toastSpy).toHaveBeenCalledTimes(1);
    expect(toastSpy).toHaveBeenCalledWith(
      expect.stringContaining("exceed the limit"),
      "info",
    );

    // Restore
    useToastStore.setState({ showToast: origShowToast } as Parameters<typeof useToastStore.setState>[0]);
  });

  // -------------------------------------------------------------------------
  // Phase 96-01 GAP 1 — CEILING-NO-STUCK: fallback placeholder must resolve, not stick
  // -------------------------------------------------------------------------
  it("CEILING-NO-STUCK: pre-seeded stale fallback materializing:true (no controller) → cleared; STEP D fires fresh POST; vizs resolve", async () => {
    const CEILING = 2;
    act(() => {
      useAuthStore.setState({ maxCombinationViewsPerTable: CEILING } as Parameters<typeof useAuthStore.setState>[0]);
    });

    const filterC: ActiveFilter = { column: "col1", value: "A", dataType: "string", sourceWidgetId: 10, addedAt: 3000 };
    const filterD: ActiveFilter = { column: "col2", value: "B", dataType: "string", sourceWidgetId: 20, addedAt: 4000 };
    const filterE: ActiveFilter = { column: "col3", value: "C", dataType: "string", sourceWidgetId: 30, addedAt: 5000 };

    const w1 = makeWidget({ id: 1, tableId: TABLE_A, filterSelection: { sourceMode: "allowlist", allowedSourceWidgetIds: [10] } });
    const w2 = makeWidget({ id: 2, tableId: TABLE_A, filterSelection: { sourceMode: "allowlist", allowedSourceWidgetIds: [20] } });
    const w3 = makeWidget({ id: 3, tableId: TABLE_A, filterSelection: { sourceMode: "allowlist", allowedSourceWidgetIds: [30] } });

    useFilterStore.setState({ filters: { [TABLE_A]: [filterC, filterD, filterE] } } as Parameters<typeof useFilterStore.setState>[0]);

    // Pre-seed the fallback hash as materializing:true with no controller.
    // Without the GAP 1 fix, STEP D sees liveEntry (materializing:true) and skips the POST —
    // leaving every over-ceiling viz permanently stuck on "Filtering…".
    const allFilters: ActiveFilter[] = [filterC, filterD, filterE];
    const fallbackHash = stableComboHash("table", TABLE_A, allFilters);
    useFilterCombinationStore.getState().markMaterializing(fallbackHash, DASH_ID, "table", TABLE_A);
    // No AbortController → orphaned placeholder

    const origShowToast = useToastStore.getState().showToast;
    useToastStore.setState({ showToast: vi.fn() } as Parameters<typeof useToastStore.setState>[0]);

    renderHook(() => useCombinationOrchestrator(DASH_ID, [w1, w2, w3], []));
    bumpFilterVersion();
    advanceDebounce();

    // STEP B clears the stale fallback placeholder; STEP D fires a fresh POST.
    await waitFor(() => {
      expect(materializeFilter).toHaveBeenCalled();
    }, { timeout: 1000 });

    // After the POST resolves, the fallback entry must NOT be materializing.
    await waitFor(() => {
      const reg = useFilterCombinationStore.getState().registry[fallbackHash];
      // Either the entry was cleared and re-created (materializing:false), or
      // it was never re-seeded (no entry → also not stuck).
      expect(reg?.materializing ?? false).toBe(false);
    }, { timeout: 1000 });

    useToastStore.setState({ showToast: origShowToast } as Parameters<typeof useToastStore.setState>[0]);
  });

  // -------------------------------------------------------------------------
  // Phase 96-01 GAP 1 — ORPHANED-CLEARED: over-ceiling removed hash must be cleared
  // -------------------------------------------------------------------------
  it("ORPHANED-CLEARED: over-ceiling removed hash with stale materializing:true (no controller) → cleared after STEP B", async () => {
    const CEILING = 2;
    act(() => {
      useAuthStore.setState({ maxCombinationViewsPerTable: CEILING } as Parameters<typeof useAuthStore.setState>[0]);
    });

    const filterC: ActiveFilter = { column: "col1", value: "A", dataType: "string", sourceWidgetId: 10, addedAt: 3000 };
    const filterD: ActiveFilter = { column: "col2", value: "B", dataType: "string", sourceWidgetId: 20, addedAt: 4000 };
    const filterE: ActiveFilter = { column: "col3", value: "C", dataType: "string", sourceWidgetId: 30, addedAt: 5000 };

    const w1 = makeWidget({ id: 1, tableId: TABLE_A, filterSelection: { sourceMode: "allowlist", allowedSourceWidgetIds: [10] } });
    const w2 = makeWidget({ id: 2, tableId: TABLE_A, filterSelection: { sourceMode: "allowlist", allowedSourceWidgetIds: [20] } });
    const w3 = makeWidget({ id: 3, tableId: TABLE_A, filterSelection: { sourceMode: "allowlist", allowedSourceWidgetIds: [30] } });

    useFilterStore.setState({ filters: { [TABLE_A]: [filterC, filterD, filterE] } } as Parameters<typeof useFilterStore.setState>[0]);

    // Pre-seed one of the per-viz hashes as materializing:true (no controller).
    // After ceiling remap, this hash is removed from hashMap — without GAP 1 fix it stays
    // orphaned in the registry as materializing:true forever.
    const orphanHash = stableComboHash("table", TABLE_A, [filterE]);
    useFilterCombinationStore.getState().markMaterializing(orphanHash, DASH_ID, "table", TABLE_A);

    const origShowToast = useToastStore.getState().showToast;
    useToastStore.setState({ showToast: vi.fn() } as Parameters<typeof useToastStore.setState>[0]);

    renderHook(() => useCombinationOrchestrator(DASH_ID, [w1, w2, w3], []));
    bumpFilterVersion();
    advanceDebounce();

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // The orphaned hash must have been cleared (no longer materializing).
    await waitFor(() => {
      const reg = useFilterCombinationStore.getState().registry[orphanHash];
      expect(reg?.materializing ?? false).toBe(false);
    }, { timeout: 1000 });

    useToastStore.setState({ showToast: origShowToast } as Parameters<typeof useToastStore.setState>[0]);
  });

  // -------------------------------------------------------------------------
  // Scenario 9: NOFILTER sentinel guard (explicit markMaterializing not called)
  // -------------------------------------------------------------------------
  it("9: NOFILTER sentinel guard → no markMaterializing, no POST, setVizHash undefined", async () => {
    const w = makeWidget({ id: 1, tableId: TABLE_A });
    // No filters → resolveFilterSet returns [] → NOFILTER hash
    useFilterStore.setState({ filters: {} } as Parameters<typeof useFilterStore.setState>[0]);

    // Track markMaterializing calls via counting
    let markMaterializingCallCount = 0;
    const origMark = useFilterCombinationStore.getState().markMaterializing;
    const markSpy = vi.fn((...args: Parameters<typeof origMark>) => {
      markMaterializingCallCount++;
      origMark(...args);
    });
    useFilterCombinationStore.setState({ markMaterializing: markSpy } as Parameters<typeof useFilterCombinationStore.setState>[0]);

    renderHook(() => useCombinationOrchestrator(DASH_ID, [w], []));
    bumpFilterVersion();
    advanceDebounce();
    await act(async () => {
      await Promise.resolve();
    });

    expect(materializeFilter).not.toHaveBeenCalled();
    expect(markMaterializingCallCount).toBe(0);

    // vizToHash for this widget should be undefined (deleted or never set)
    const state = useFilterCombinationStore.getState();
    const vizVal = state.vizToHash["w:1"];
    expect(vizVal === undefined || !("w:1" in state.vizToHash)).toBe(true);

    // Restore
    useFilterCombinationStore.setState({ markMaterializing: origMark } as Parameters<typeof useFilterCombinationStore.setState>[0]);
  });

  // -------------------------------------------------------------------------
  // Scenario 10: filterVersion dep isolation — combinationVersion bump does NOT re-fire
  // -------------------------------------------------------------------------
  it("10: combinationVersion-not-in-deps — bumping combinationVersion does NOT re-fire orchestrator", async () => {
    const w = makeWidget({ id: 1, tableId: TABLE_A });
    useFilterStore.setState({ filters: { [TABLE_A]: [FILTER_A] } } as Parameters<typeof useFilterStore.setState>[0]);

    renderHook(() => useCombinationOrchestrator(DASH_ID, [w], []));

    // Tick 1: establish the combo
    bumpFilterVersion();
    advanceDebounce();

    await waitFor(() => expect(materializeFilter).toHaveBeenCalledTimes(1));

    const expectedHash = stableComboHash("table", TABLE_A, [FILTER_A]);
    await waitFor(() => {
      expect(useFilterCombinationStore.getState().registry[expectedHash]).toBeDefined();
    });

    // Clear the mock after the initial successful tick
    (materializeFilter as Mock).mockClear();

    // Now bump combinationVersion by calling setEntry on the existing hash.
    // This mimics what happens after a successful materialize (setEntry bumps combinationVersion).
    // If combinationVersion were in deps, the orchestrator would re-fire.
    act(() => {
      const existing = useFilterCombinationStore.getState().registry[expectedHash];
      if (existing) {
        useFilterCombinationStore.getState().setEntry(expectedHash, {
          ...existing,
          materializeVersion: existing.materializeVersion + 1,
        });
      }
    });

    // Advance timers — if combinationVersion were in deps, the orchestrator would re-fire
    advanceDebounce();
    await act(async () => {
      await Promise.resolve();
    });

    // materializeFilter must NOT have been called again (no re-fire loop)
    expect(materializeFilter).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // Scenario 11: Unmount abort
  // -------------------------------------------------------------------------
  it("11: unmount during in-flight POST → AbortController aborted; no setEntry called after unmount", async () => {
    const w = makeWidget({ id: 1, tableId: TABLE_A });
    useFilterStore.setState({ filters: { [TABLE_A]: [FILTER_A] } } as Parameters<typeof useFilterStore.setState>[0]);

    let capturedSignal: AbortSignal | undefined;
    let resolvePromise!: (val: { viewName: string; expiresAt: number }) => void;
    const neverResolvingPromise = new Promise<{ viewName: string; expiresAt: number }>((resolve) => {
      resolvePromise = resolve;
    });

    (materializeFilter as Mock).mockImplementation(
      (_args: unknown, signal: AbortSignal) => {
        capturedSignal = signal;
        return neverResolvingPromise;
      },
    );

    // Spy on setEntry to detect post-unmount calls
    const origSetEntry = useFilterCombinationStore.getState().setEntry;
    const setEntrySpy = vi.fn((...args: Parameters<typeof origSetEntry>) => origSetEntry(...args));
    useFilterCombinationStore.setState({ setEntry: setEntrySpy } as Parameters<typeof useFilterCombinationStore.setState>[0]);

    const expectedHash = stableComboHash("table", TABLE_A, [FILTER_A]);

    const { unmount } = renderHook(() =>
      useCombinationOrchestrator(DASH_ID, [w], []),
    );

    bumpFilterVersion();
    advanceDebounce();

    await waitFor(() => {
      expect(materializeFilter).toHaveBeenCalledTimes(1);
      expect(capturedSignal).toBeDefined();
    });

    // Signal should NOT be aborted yet
    expect(capturedSignal!.aborted).toBe(false);

    // Clear setEntry calls before unmount
    setEntrySpy.mockClear();

    // Unmount the hook
    act(() => {
      unmount();
    });

    // Signal should now be aborted (unmount cleanup fires AbortController)
    expect(capturedSignal!.aborted).toBe(true);

    // Now resolve the promise (simulates late server response after unmount)
    act(() => {
      resolvePromise({ viewName: "_late_response", expiresAt: 9_999_999_999 });
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // setEntry should NOT have been called with new data after unmount
    // (the .then handler guards on ctrl.signal.aborted)
    const setCalls = setEntrySpy.mock.calls.filter(
      (call: Parameters<typeof origSetEntry>) => call[0] === expectedHash,
    );
    expect(setCalls.length).toBe(0);

    // Restore
    useFilterCombinationStore.setState({ setEntry: origSetEntry } as Parameters<typeof useFilterCombinationStore.setState>[0]);
  });
});

// ---------------------------------------------------------------------------
// Phase 92 — layer enumeration (READ-V118-02 / COMBO-V118-04)
// ---------------------------------------------------------------------------
describe("Phase 92 — layer enumeration (READ-V118-02 / COMBO-V118-04)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    useFilterCombinationStore.getState().reset();
    useFilterStore.setState({ filters: {}, dvFilters: {}, filterVersion: 0 });
    useAuthStore.setState({ maxCombinationViewsPerTable: 10 } as Parameters<typeof useAuthStore.setState>[0]);
    (materializeFilter as Mock).mockReset();
    (materializeFilter as Mock).mockResolvedValue({ viewName: "_kbi_combo_v", expiresAt: 9_999_999_999 });
    (dropCombinationView as Mock).mockReset();
    (dropCombinationView as Mock).mockResolvedValue({});
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // -------------------------------------------------------------------------
  // L1: single table-bound layer with one active filter → ONE POST; vizToHash["l:<id>"] set
  // -------------------------------------------------------------------------
  it("L1: single table-bound layer with one active filter → ONE POST; vizToHash['l:1'] set", async () => {
    useFilterStore.setState({ filters: { [TABLE_A]: [FILTER_A] } } as Parameters<typeof useFilterStore.setState>[0]);
    const layer = makeLayer({ id: 1, tableId: TABLE_A });

    renderHook(() => useCombinationOrchestrator(DASH_ID, [], [layer]));
    bumpFilterVersion();
    advanceDebounce();

    await waitFor(() => {
      expect(materializeFilter).toHaveBeenCalledTimes(1);
    });

    const expectedHash = stableComboHash("table", TABLE_A, [FILTER_A]);
    const call = (materializeFilter as Mock).mock.calls[0][0];
    expect(call.combinationKey).toBe(expectedHash);
    expect(call.tableId).toBe(TABLE_A);

    await waitFor(() => {
      const state = useFilterCombinationStore.getState();
      expect(state.vizToHash["l:1"]).toBe(expectedHash);
    });
  });

  // -------------------------------------------------------------------------
  // L2: dv-bound layer (dynamic_view_id !== null) → NO POST; vizToHash["l:<id>"] absent
  // -------------------------------------------------------------------------
  it("L2: dv-bound layer (dynamic_view_id !== null) is SKIPPED → no POST, vizToHash['l:1'] absent", async () => {
    useFilterStore.setState({ filters: { [TABLE_A]: [FILTER_A] } } as Parameters<typeof useFilterStore.setState>[0]);
    const dvLayer = makeLayer({ id: 1, tableId: TABLE_A, dynamic_view_id: 7 });

    renderHook(() => useCombinationOrchestrator(DASH_ID, [], [dvLayer]));
    bumpFilterVersion();
    advanceDebounce();

    await act(async () => {
      await Promise.resolve();
    });

    expect(materializeFilter).not.toHaveBeenCalled();
    const state = useFilterCombinationStore.getState();
    expect(state.vizToHash["l:1"]).toBeUndefined();
  });

  // -------------------------------------------------------------------------
  // L3: layer + widget on same table, default accept-all → ONE POST (shared); refCount 2
  // -------------------------------------------------------------------------
  it("L3: layer + widget on same table, default accept-all → ONE POST (shared); refCount 2", async () => {
    useFilterStore.setState({ filters: { [TABLE_A]: [FILTER_A] } } as Parameters<typeof useFilterStore.setState>[0]);
    const widget = makeWidget({ id: 1, tableId: TABLE_A });
    const layer = makeLayer({ id: 2, tableId: TABLE_A });

    renderHook(() => useCombinationOrchestrator(DASH_ID, [widget], [layer]));
    bumpFilterVersion();
    advanceDebounce();

    await waitFor(() => {
      expect(materializeFilter).toHaveBeenCalledTimes(1);
    });

    const expectedHash = stableComboHash("table", TABLE_A, [FILTER_A]);

    await waitFor(() => {
      const state = useFilterCombinationStore.getState();
      expect(state.vizToHash["w:1"]).toBe(expectedHash);
      expect(state.vizToHash["l:2"]).toBe(expectedHash);
    });

    await waitFor(() => {
      const entry = useFilterCombinationStore.getState().registry[expectedHash];
      expect(entry).toBeDefined();
      expect(entry!.refCount).toBe(2);
    });
  });

  // -------------------------------------------------------------------------
  // L4: layer NOFILTER (no active filters on its table) → no POST; vizToHash["l:<id>"] undefined
  // -------------------------------------------------------------------------
  it("L4: layer NOFILTER (no active filters on table) → no POST; vizToHash['l:1'] undefined", async () => {
    useFilterStore.setState({ filters: {} } as Parameters<typeof useFilterStore.setState>[0]);
    const layer = makeLayer({ id: 1, tableId: TABLE_A });

    renderHook(() => useCombinationOrchestrator(DASH_ID, [], [layer]));
    bumpFilterVersion();
    advanceDebounce();

    await act(async () => {
      await Promise.resolve();
    });

    expect(materializeFilter).not.toHaveBeenCalled();
    const state = useFilterCombinationStore.getState();
    const vizVal = state.vizToHash["l:1"];
    expect(vizVal === undefined || !("l:1" in state.vizToHash)).toBe(true);
  });

  // -------------------------------------------------------------------------
  // L5: layer removed on tick 2 → release + dropCombinationView when refCount hits 0
  // -------------------------------------------------------------------------
  it("L5: layer removed on tick 2 → release + dropCombinationView when refCount hits 0", async () => {
    useFilterStore.setState({ filters: { [TABLE_A]: [FILTER_A] } } as Parameters<typeof useFilterStore.setState>[0]);
    const layer = makeLayer({ id: 1, tableId: TABLE_A });

    const { rerender } = renderHook(
      ({ layers }: { layers: ReturnType<typeof makeLayer>[] }) =>
        useCombinationOrchestrator(DASH_ID, [], layers),
      { initialProps: { layers: [layer] } },
    );

    // Tick 1: establish the combo
    bumpFilterVersion();
    advanceDebounce();
    await waitFor(() => expect(materializeFilter).toHaveBeenCalledTimes(1));

    const expectedHash = stableComboHash("table", TABLE_A, [FILTER_A]);
    await waitFor(() => {
      expect(useFilterCombinationStore.getState().registry[expectedHash]).toBeDefined();
    });

    const viewName = useFilterCombinationStore.getState().registry[expectedHash]?.viewName;
    expect(viewName).toBeTruthy();

    // Tick 2: remove the layer
    act(() => {
      rerender({ layers: [] });
    });
    bumpFilterVersion();
    advanceDebounce();

    await waitFor(() => {
      expect(dropCombinationView).toHaveBeenCalledWith(
        expect.objectContaining({ viewName }),
      );
    });

    expect(useFilterCombinationStore.getState().registry[expectedHash]).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Phase 93.5 — spatial in combination model (SPATIAL-V118-01)
// ---------------------------------------------------------------------------

// Shared shape fixture
const SHAPE_1 = {
  id: "shape-1",
  type: "bbox" as const,
  wkt: "POLYGON((0 0,1 0,1 1,0 1,0 0))",
  label: "Bbox 1",
  measurement: "1km × 1km",
  addedAt: 5000,
};

const SHAPE_2 = {
  id: "shape-2",
  type: "bbox" as const,
  wkt: "POLYGON((2 2,3 2,3 3,2 3,2 2))",
  label: "Bbox 2",
  measurement: "1km × 1km",
  addedAt: 6000,
};

describe("Phase 93.5 — spatial in combination model (SPATIAL-V118-01)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    useFilterCombinationStore.getState().reset();
    useFilterStore.setState({ filters: {}, dvFilters: {}, filterVersion: 0 });
    useSpatialFilterStore.getState().reset();
    useAuthStore.setState({ maxCombinationViewsPerTable: 10 } as Parameters<typeof useAuthStore.setState>[0]);
    (materializeFilter as Mock).mockReset();
    (materializeFilter as Mock).mockResolvedValue({ viewName: "_kbi_combo_spatial_v", expiresAt: 9_999_999_999 });
    (dropCombinationView as Mock).mockReset();
    (dropCombinationView as Mock).mockResolvedValue({});
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // -------------------------------------------------------------------------
  // SC1: Accept-all shared view — SPATIAL-V118-01 SC1
  // Chart widget (accept-all) + map widget (with spatialTarget) + layer on TABLE_A.
  // One column filter + one shape → ONE POST carrying spatial + column, both vizKeys share hash.
  // -------------------------------------------------------------------------
  it("SC1: accept-all — chart + map layer share ONE spatial combo view", async () => {
    // Map widget provides the spatial target for TABLE_A
    const mapWidget = makeMapWidgetWithTarget(10, TABLE_A);
    // Chart widget (accept-all, default cfg)
    const chartWidget = makeWidget({ id: 11, type: "bar", tableId: TABLE_A });
    // Layer on TABLE_A (accept-all by default)
    const layer = makeLayer({ id: 20, tableId: TABLE_A });

    useFilterStore.setState({ filters: { [TABLE_A]: [FILTER_A] } } as Parameters<typeof useFilterStore.setState>[0]);
    setShapes([SHAPE_1]);

    renderHook(() => useCombinationOrchestrator(DASH_ID, [mapWidget, chartWidget], [layer]));
    bumpFilterVersion();
    advanceDebounce();

    await waitFor(() => {
      // Should be ONE POST total (chart + layer share the same hash)
      expect(materializeFilter).toHaveBeenCalledTimes(1);
    });

    const call = (materializeFilter as Mock).mock.calls[0][0];
    // Must carry spatialFilters
    expect(call.spatialFilters).toBeDefined();
    expect(call.spatialFilters).toHaveLength(1);
    expect(call.spatialFilters[0].wkt).toBe(SHAPE_1.wkt);
    expect(call.spatialFilters[0].id).toBe(SHAPE_1.id);
    // Must carry spatialTarget
    expect(call.spatialTarget).toBeDefined();
    expect(call.spatialTarget.tableId).toBe(TABLE_A);
    expect(call.spatialTarget.spatialMode).toBe("latlon");
    // combinationKey must be the spatial-extended hash
    const expectedHash = stableComboHash("table", TABLE_A, [FILTER_A], [SHAPE_1]);
    expect(call.combinationKey).toBe(expectedHash);

    // Both chart vizKey and layer vizKey point to the SAME hash
    await waitFor(() => {
      const state = useFilterCombinationStore.getState();
      expect(state.vizToHash["w:11"]).toBe(expectedHash);
      expect(state.vizToHash["l:20"]).toBe(expectedHash);
    });
  });

  // -------------------------------------------------------------------------
  // Phase 158 (RADIUS-V23-06): a radius shape carries its circle to materialize.
  // The layer path (l:<id>) is the view both MapChartRenderer WMS sites FROM-swap to.
  // -------------------------------------------------------------------------
  it("RAD-WIRE-1: a radius shape reaches materialize with its circle (map layer path)", async () => {
    const mapWidget = makeMapWidgetWithTarget(10, TABLE_A);
    const layer = makeLayer({ id: 20, tableId: TABLE_A });
    const circle = { lon: -74.006, lat: 40.7128, radiusM: 500 };
    const radius = {
      id: "shape-r",
      type: "radius",
      wkt: "POLYGON((-74 40,-74.01 40,-74.01 41,-74 40))",
      label: "Within 500 m of 40.7128, -74.0060",
      measurement: "500 m",
      addedAt: 7000,
      circle,
    } as Shape;
    setShapes([radius]);

    renderHook(() => useCombinationOrchestrator(DASH_ID, [mapWidget], [layer]));
    bumpFilterVersion();
    advanceDebounce();

    await waitFor(() => {
      expect(materializeFilter).toHaveBeenCalledTimes(1);
    });
    const call = (materializeFilter as Mock).mock.calls[0][0];
    expect(call.spatialFilters[0]).toEqual({ id: "shape-r", wkt: radius.wkt, circle });
  });

  it("RAD-WIRE-2: a bbox shape is sent exactly as {id, wkt} (no circle key)", async () => {
    const mapWidget = makeMapWidgetWithTarget(10, TABLE_A);
    const layer = makeLayer({ id: 20, tableId: TABLE_A });
    setShapes([SHAPE_1]);

    renderHook(() => useCombinationOrchestrator(DASH_ID, [mapWidget], [layer]));
    bumpFilterVersion();
    advanceDebounce();

    await waitFor(() => {
      expect(materializeFilter).toHaveBeenCalledTimes(1);
    });
    const call = (materializeFilter as Mock).mock.calls[0][0];
    expect(Object.keys(call.spatialFilters[0]).sort()).toEqual(["id", "wkt"]);
  });

  // -------------------------------------------------------------------------
  // SC2: One POST per table, carries spatial — SPATIAL-V118-01 SC2
  // Default accept-all + single shape + NO column filter → spatial-only hash, NOT NOFILTER.
  // -------------------------------------------------------------------------
  it("SC2: spatial-only (no column filter) → ONE POST with spatialFilters present", async () => {
    const mapWidget = makeMapWidgetWithTarget(10, TABLE_A);
    const chartWidget = makeWidget({ id: 11, type: "bar", tableId: TABLE_A });

    // No column filters for TABLE_A
    useFilterStore.setState({ filters: {} } as Parameters<typeof useFilterStore.setState>[0]);
    setShapes([SHAPE_1]);

    renderHook(() => useCombinationOrchestrator(DASH_ID, [mapWidget, chartWidget], []));
    bumpFilterVersion();
    advanceDebounce();

    await waitFor(() => {
      expect(materializeFilter).toHaveBeenCalledTimes(1);
    });

    const call = (materializeFilter as Mock).mock.calls[0][0];
    expect(call.spatialFilters).toBeDefined();
    expect(call.spatialFilters).toHaveLength(1);
    expect(call.spatialTarget).toBeDefined();

    // Hash is NOT NOFILTER (spatial-only hash is a real hash)
    const expectedHash = stableComboHash("table", TABLE_A, [], [SHAPE_1]);
    expect(call.combinationKey).toBe(expectedHash);
    expect(expectedHash).not.toContain("NOFILTER");
  });

  // -------------------------------------------------------------------------
  // SC3: Exclude vs accept → distinct hashes — SPATIAL-V118-01 SC3
  // Widget A: accept-all (accepts spatial via sentinel).
  // Widget B: allowlist with NO sentinel (excludes spatial).
  // No column filter → B resolves to NOFILTER (undefined in vizToHash), A has spatial hash.
  // -------------------------------------------------------------------------
  it("SC3: exclude vs accept — excluding viz gets no spatial in hash, accepting viz does", async () => {
    const mapWidget = makeMapWidgetWithTarget(10, TABLE_A);
    // Widget A: accept-all (accepts spatial)
    const widgetA = makeWidget({ id: 11, type: "bar", tableId: TABLE_A });
    // Widget B: allowlist with empty list (excludes ALL, including spatial sentinel)
    const widgetB = makeWidget({
      id: 12,
      type: "bar",
      tableId: TABLE_A,
      filterSelection: { sourceMode: "allowlist", allowedSourceWidgetIds: [] },
    });

    // No column filters
    useFilterStore.setState({ filters: {} } as Parameters<typeof useFilterStore.setState>[0]);
    setShapes([SHAPE_1]);

    renderHook(() => useCombinationOrchestrator(DASH_ID, [mapWidget, widgetA, widgetB], []));
    bumpFilterVersion();
    advanceDebounce();

    await act(async () => { await Promise.resolve(); });
    await act(async () => { await Promise.resolve(); });

    // Widget A accepts spatial → has a hash (spatial-only hash)
    // Widget B excludes all → NOFILTER → vizToHash["w:12"] is undefined
    const state = useFilterCombinationStore.getState();
    const hashA = state.vizToHash["w:11"];
    const hashB = state.vizToHash["w:12"];

    expect(hashA).toBeDefined();
    expect(hashA).not.toContain("NOFILTER");

    // B has no spatial and no column filters → NOFILTER → undefined in vizToHash
    expect(hashB === undefined || !("w:12" in state.vizToHash)).toBe(true);

    // A and B hash must differ (A has spatial, B does not)
    if (hashA && hashB) {
      expect(hashA).not.toBe(hashB);
    }
  });

  // -------------------------------------------------------------------------
  // SC4: Dedup across spatial + DROP on shape removal — SPATIAL-V118-01 SC4
  // Two widgets both accept-all on TABLE_A, one shape → ONE POST (shared hash, refCount 2).
  // Remove shape → orchestrator re-fires → old spatial hash released → dropCombinationView.
  // -------------------------------------------------------------------------
  it("SC4: dedup across spatial (ONE POST); removing shape drops old spatial hash", async () => {
    const mapWidget = makeMapWidgetWithTarget(10, TABLE_A);
    const w1 = makeWidget({ id: 11, type: "bar", tableId: TABLE_A });
    const w2 = makeWidget({ id: 12, type: "bar", tableId: TABLE_A });

    useFilterStore.setState({ filters: { [TABLE_A]: [FILTER_A] } } as Parameters<typeof useFilterStore.setState>[0]);
    setShapes([SHAPE_1]);

    const { rerender } = renderHook(
      ({ widgets }: { widgets: WidgetDto[] }) =>
        useCombinationOrchestrator(DASH_ID, widgets, []),
      { initialProps: { widgets: [mapWidget, w1, w2] } },
    );
    bumpFilterVersion();
    advanceDebounce();

    await waitFor(() => {
      // Only ONE POST (shared hash)
      expect(materializeFilter).toHaveBeenCalledTimes(1);
    });

    const spatialHash = stableComboHash("table", TABLE_A, [FILTER_A], [SHAPE_1]);
    await waitFor(() => {
      const entry = useFilterCombinationStore.getState().registry[spatialHash];
      expect(entry).toBeDefined();
      expect(entry!.refCount).toBe(2);
    });

    // Record view name for DROP assertion
    const spatialViewName = useFilterCombinationStore.getState().registry[spatialHash]?.viewName;
    expect(spatialViewName).toBeTruthy();

    // Remove the shape — bump spatialFilterVersion
    (materializeFilter as Mock).mockResolvedValue({ viewName: "_kbi_combo_column_only_v", expiresAt: 9_999_999_999 });
    act(() => {
      useSpatialFilterStore.setState({ shapes: [], spatialFilterVersion: 2 });
    });
    advanceDebounce();

    await waitFor(() => {
      // Drop must have been called for the old spatial hash view
      expect(dropCombinationView).toHaveBeenCalledWith(
        expect.objectContaining({ viewName: spatialViewName }),
      );
    });

    // Old spatial hash entry should be gone from registry
    await waitFor(() => {
      expect(useFilterCombinationStore.getState().registry[spatialHash]).toBeUndefined();
    });
  });

  // -------------------------------------------------------------------------
  // SC5: No eligible target → spatial NOT folded — Pitfall 1
  // Table B has no map widget (no spatial target) → hash stays column-only.
  // -------------------------------------------------------------------------
  it("SC5: no eligible target for TABLE_B → column-only hash, no spatialFilters in args", async () => {
    // No map widget for TABLE_B → aggregateSpatialTargetsByTable returns nothing for TABLE_B
    const chartWidget = makeWidget({ id: 20, type: "bar", tableId: TABLE_B });
    const chartWidget2 = makeWidget({ id: 21, type: "bar", tableId: TABLE_B });

    useFilterStore.setState({ filters: { [TABLE_B]: [FILTER_A] } } as Parameters<typeof useFilterStore.setState>[0]);
    // Shape drawn, but no eligible target → must NOT be folded
    setShapes([SHAPE_1]);

    renderHook(() => useCombinationOrchestrator(DASH_ID, [chartWidget, chartWidget2], []));
    bumpFilterVersion();
    advanceDebounce();

    await waitFor(() => {
      expect(materializeFilter).toHaveBeenCalledTimes(1);
    });

    const call = (materializeFilter as Mock).mock.calls[0][0];
    // No spatialFilters in args (no eligible target)
    expect(call.spatialFilters).toBeUndefined();
    expect(call.spatialTarget).toBeUndefined();
    // combinationKey is column-only (no spatial segment)
    const expectedColumnOnlyHash = stableComboHash("table", TABLE_B, [FILTER_A]);
    expect(call.combinationKey).toBe(expectedColumnOnlyHash);

    // Both widgets share the same column-only hash
    await waitFor(() => {
      const state = useFilterCombinationStore.getState();
      expect(state.vizToHash["w:20"]).toBe(expectedColumnOnlyHash);
      expect(state.vizToHash["w:21"]).toBe(expectedColumnOnlyHash);
    });
  });

  // -------------------------------------------------------------------------
  // SC6: Phase 96-01 GAP 2 — Records IS now enumerated by the orchestrator.
  // A "records" widget on TABLE_A with active filters → ONE POST; vizToHash["w:30"] set.
  // -------------------------------------------------------------------------
  it("SC6: records widget with active filter → ONE POST; vizToHash set (Phase 96-01: records no longer in NON_TRIGGER_TYPES)", async () => {
    const recordsWidget = makeWidget({ id: 30, type: "records", tableId: TABLE_A });

    useFilterStore.setState({ filters: { [TABLE_A]: [FILTER_A] } } as Parameters<typeof useFilterStore.setState>[0]);

    renderHook(() => useCombinationOrchestrator(DASH_ID, [recordsWidget], []));
    bumpFilterVersion();
    advanceDebounce();

    await waitFor(() => {
      expect(materializeFilter).toHaveBeenCalledTimes(1);
    });

    // vizToHash must have an entry for the records widget
    const expectedHash = stableComboHash("table", TABLE_A, [FILTER_A]);
    const state = useFilterCombinationStore.getState();
    expect(state.vizToHash["w:30"]).toBe(expectedHash);
  });

  // SC6b: Phase 96-01 GAP 2 — records + bar on same table → ONE shared POST; refCount 2.
  it("SC6b: bar + records on TABLE_A → ONE POST (shared hash); refCount 2", async () => {
    const recordsWidget = makeWidget({ id: 30, type: "records", tableId: TABLE_A });
    const barWidget = makeWidget({ id: 31, type: "bar", tableId: TABLE_A });

    useFilterStore.setState({ filters: { [TABLE_A]: [FILTER_A] } } as Parameters<typeof useFilterStore.setState>[0]);

    renderHook(() => useCombinationOrchestrator(DASH_ID, [recordsWidget, barWidget], []));
    bumpFilterVersion();
    advanceDebounce();

    // Only ONE POST — both widgets share the same combination hash.
    await waitFor(() => {
      expect(materializeFilter).toHaveBeenCalledTimes(1);
    });

    // Both vizToHash entries must equal the same hash (shared entry, refCount 2).
    const expectedHash = stableComboHash("table", TABLE_A, [FILTER_A]);
    await waitFor(() => {
      const state = useFilterCombinationStore.getState();
      expect(state.vizToHash["w:30"]).toBe(expectedHash);
      expect(state.vizToHash["w:31"]).toBe(expectedHash);
    });
  });

  // SC6c: records widget + bar on same table → same vizToHash, refCount 2.
  it("SC6c: records + bar same TABLE_A → same vizToHash value; ONE POST (refCount 2)", async () => {
    const recordsWidget = makeWidget({ id: 30, type: "records", tableId: TABLE_A });
    const barWidget = makeWidget({ id: 31, type: "bar", tableId: TABLE_A });

    useFilterStore.setState({ filters: { [TABLE_A]: [FILTER_A] } } as Parameters<typeof useFilterStore.setState>[0]);

    renderHook(() => useCombinationOrchestrator(DASH_ID, [recordsWidget, barWidget], []));
    bumpFilterVersion();
    advanceDebounce();

    await waitFor(() => {
      expect(materializeFilter).toHaveBeenCalledTimes(1);
    });

    const expectedHash = stableComboHash("table", TABLE_A, [FILTER_A]);
    await waitFor(() => {
      const state = useFilterCombinationStore.getState();
      // Both widgets share the same hash value.
      expect(state.vizToHash["w:30"]).toBe(state.vizToHash["w:31"]);
      expect(state.vizToHash["w:30"]).toBe(expectedHash);
    });
  });

  // -------------------------------------------------------------------------
  // SC7: Phase 109.2 (FSCOPE-V120-05) — calendar/timeline/numericline are no longer in
  // NON_TRIGGER_TYPES; each mints its own scoped vizToHash binding.
  // -------------------------------------------------------------------------
  it("SC7: calendar widget with active filter -> ONE POST; vizToHash set (Phase 109.2: calendar no longer in NON_TRIGGER_TYPES)", async () => {
    const calendarWidget = makeWidget({ id: 40, type: "calendar", tableId: TABLE_A });
    useFilterStore.setState({ filters: { [TABLE_A]: [FILTER_A] } } as Parameters<typeof useFilterStore.setState>[0]);
    renderHook(() => useCombinationOrchestrator(DASH_ID, [calendarWidget], []));
    bumpFilterVersion();
    advanceDebounce();
    await waitFor(() => {
      expect(materializeFilter).toHaveBeenCalledTimes(1);
    });
    const expectedHash = stableComboHash("table", TABLE_A, [FILTER_A]);
    expect(useFilterCombinationStore.getState().vizToHash["w:40"]).toBe(expectedHash);
  });

  it("SC7: timeline widget with active filter -> ONE POST; vizToHash set (Phase 109.2: timeline no longer in NON_TRIGGER_TYPES)", async () => {
    const timelineWidget = makeWidget({ id: 42, type: "timeline", tableId: TABLE_A });
    useFilterStore.setState({ filters: { [TABLE_A]: [FILTER_A] } } as Parameters<typeof useFilterStore.setState>[0]);
    renderHook(() => useCombinationOrchestrator(DASH_ID, [timelineWidget], []));
    bumpFilterVersion();
    advanceDebounce();
    await waitFor(() => {
      expect(materializeFilter).toHaveBeenCalledTimes(1);
    });
    const expectedHash = stableComboHash("table", TABLE_A, [FILTER_A]);
    expect(useFilterCombinationStore.getState().vizToHash["w:42"]).toBe(expectedHash);
  });

  it("SC7: numericline widget with active filter -> ONE POST; vizToHash set (Phase 109.2: numericline no longer in NON_TRIGGER_TYPES)", async () => {
    const numericlineWidget = makeWidget({ id: 43, type: "numericline", tableId: TABLE_A });
    useFilterStore.setState({ filters: { [TABLE_A]: [FILTER_A] } } as Parameters<typeof useFilterStore.setState>[0]);
    renderHook(() => useCombinationOrchestrator(DASH_ID, [numericlineWidget], []));
    bumpFilterVersion();
    advanceDebounce();
    await waitFor(() => {
      expect(materializeFilter).toHaveBeenCalledTimes(1);
    });
    const expectedHash = stableComboHash("table", TABLE_A, [FILTER_A]);
    expect(useFilterCombinationStore.getState().vizToHash["w:43"]).toBe(expectedHash);
  });

  // SC7b: legacy respondToFilters:false calendar -> NOFILTER (undefined vizToHash) despite
  // active filters (coalesceCalendarFilterSelection -> empty allow-list = respond to none).
  it("SC7b: legacy respondToFilters:false calendar -> resolves to NOFILTER (respond to none), vizToHash undefined", async () => {
    const calendarWidget = makeWidget({ id: 41, type: "calendar", tableId: TABLE_A, respondToFilters: false });
    useFilterStore.setState({ filters: { [TABLE_A]: [FILTER_A] } } as Parameters<typeof useFilterStore.setState>[0]);
    renderHook(() => useCombinationOrchestrator(DASH_ID, [calendarWidget], []));
    bumpFilterVersion();
    advanceDebounce();
    await waitFor(() => {
      expect(useFilterCombinationStore.getState().vizToHash["w:41"]).toBeUndefined();
    });
    expect(materializeFilter).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // SOLE-TRIGGER GREP GATE
  // After Phase 93.5 + Phase 96-01 GAP 2:
  //   (a) The map-only hook file no longer exists.
  //   (b) The orchestrator is the ONLY hook that calls materializeFilter with BOTH
  //       spatialFilters AND combinationKey (grep the orchestrator source).
  //   (c) Records is no longer a self-contained legacy island — the orchestrator owns
  //       records widgets too. WidgetRenderer RecordsTableRenderer section must NOT
  //       contain its own materializeFilter / dropFilterView call sites.
  // -------------------------------------------------------------------------
  it("SOLE-TRIGGER GATE: map-only hook file deleted; orchestrator is sole spatial+combinationKey caller; RecordsTableRenderer has no materialize call sites", () => {
    const hooksDir = path.resolve(__dirname);

    // (a) The deleted hook file must not exist
    const deletedHookPath = path.join(hooksDir, "useMapOnlySpatialMaterialize.ts");
    expect(fs.existsSync(deletedHookPath)).toBe(false);

    // (b) The orchestrator file must contain both "spatialFilters" and "combinationKey"
    //     in the same materializeFilter call (confirming it is the sole spatial+combo caller)
    const orchestratorPath = path.join(hooksDir, "useCombinationOrchestrator.ts");
    const orchestratorSrc = fs.readFileSync(orchestratorPath, "utf-8");

    expect(orchestratorSrc).toContain("spatialFilters");
    expect(orchestratorSrc).toContain("combinationKey: hash");

    // (c) No OTHER hook file in this directory calls materializeFilter with spatialFilters
    const hookFiles = fs.readdirSync(hooksDir)
      .filter((f) => f.endsWith(".ts") && !f.endsWith(".spec.ts") && f !== "useCombinationOrchestrator.ts");

    for (const file of hookFiles) {
      const src = fs.readFileSync(path.join(hooksDir, file), "utf-8");
      if (src.includes("materializeFilter") && src.includes("spatialFilters")) {
        throw new Error(
          `Sole-trigger gate FAILED: ${file} calls materializeFilter with spatialFilters. ` +
          "Only useCombinationOrchestrator should own the spatial+combination path."
        );
      }
    }

    // (d) Phase 96-01 GAP 2: The RecordsTableRenderer section of WidgetRenderer.tsx
    //     (everything after the RecordsTableRenderer boundary) must contain zero
    //     materializeFilter / dropFilterView / setView / clearView call sites.
    //     These have been migrated to the orchestrator (sole-trigger contract).
    const widgetRendererPath = path.resolve(
      hooksDir,
      "../components/charts/WidgetRenderer.tsx",
    );
    const widgetRendererSrc = fs.readFileSync(widgetRendererPath, "utf-8");
    // Find the RecordsTableRenderer boundary (arrow function component declaration)
    const recordsBoundaryIdx = widgetRendererSrc.indexOf("const RecordsTableRenderer =");
    expect(recordsBoundaryIdx).toBeGreaterThan(0);
    const recordsSection = widgetRendererSrc.slice(recordsBoundaryIdx);
    // These call patterns must not appear in the RecordsTableRenderer section
    const forbiddenPatterns = [
      /(?<!\/\/.*)materializeFilter\(/,
      /(?<!\/\/.*)dropFilterView\(/,
    ];
    for (const pattern of forbiddenPatterns) {
      if (pattern.test(recordsSection)) {
        throw new Error(
          `Sole-trigger gate FAILED: RecordsTableRenderer still contains '${pattern.source}'. ` +
          "Phase 96-01 GAP 2 requires orchestrator-only materialize; RecordsTableRenderer must be a pure consumer."
        );
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Phase 94 — dv-bound combination orchestration (FSCOPE-V118-03)
// ---------------------------------------------------------------------------

import { useDynamicViewStore } from "../store/dynamicViewStore";
import { NOFILTER_SENTINEL } from "../lib/stableComboHash";

const DV_ID = 7;

/** Build a dv-bound trigger widget. vizKey is "w:<id>" */
function makeDvWidget(overrides: {
  id: number;
  type?: string;
  dynamicViewId: number;
  filterSelection?: { sourceMode: "all" | "allowlist"; allowedSourceWidgetIds: (number | string)[] };
}): WidgetDto {
  return {
    id: overrides.id,
    dashboard_id: DASH_ID,
    title: `DvWidget ${overrides.id}`,
    type: overrides.type ?? "bar",
    position: 0,
    config: {
      dynamicViewId: overrides.dynamicViewId,
      ...(overrides.filterSelection ? { filterSelection: overrides.filterSelection } : {}),
    },
    created_at: "2026-06-01T00:00:00Z",
    updated_at: "2026-06-01T00:00:00Z",
  };
}

/** Build a dv-bound layer. vizKey is "l:<id>" */
function makeDvLayer(overrides: {
  id: number;
  dynamic_view_id: number;
  filter_scope?: { sourceMode: "all" | "allowlist"; allowedSourceWidgetIds: number[] };
}): DashboardLayerDto {
  return {
    id: overrides.id,
    dashboard_id: DASH_ID,
    table_id: TABLE_A,
    layer_type: "KineticaWms",
    position: 0,
    config: {},
    info_enabled: 0,
    info_columns: null,
    info_template: null,
    dynamic_view_id: overrides.dynamic_view_id,
    cb_config: null,
    track_config: null,
    ...(overrides.filter_scope ? { filter_scope: overrides.filter_scope } : {}),
    created_at: "2026-06-01T00:00:00Z",
    updated_at: "2026-06-01T00:00:00Z",
  };
}

/** Seed the dynamicViewStore with a "materialized" dv entry */
function seedDvMaterialized(dvId: number, viewName = `_kbi_dv_${dvId}`) {
  act(() => {
    useDynamicViewStore.setState((s) => ({
      views: {
        ...s.views,
        [dvId]: {
          status: "materialized",
          viewName,
        },
      },
      dynamicViewVersion: s.dynamicViewVersion + 1,
    }));
  });
}

describe("Phase 94 — dv-bound combination orchestration (FSCOPE-V118-03)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    useFilterCombinationStore.getState().reset();
    useFilterStore.setState({ filters: {}, dvFilters: {}, filterVersion: 0 });
    useDynamicViewStore.getState().reset();
    useAuthStore.setState({ maxCombinationViewsPerTable: 10, dvFilterScopeDisabled: false } as Parameters<typeof useAuthStore.setState>[0]);
    (materializeFilter as Mock).mockReset();
    (materializeFilter as Mock).mockResolvedValue({ viewName: "_kbi_combo_dv_v", expiresAt: 9_999_999_999 });
    (dropCombinationView as Mock).mockReset();
    (dropCombinationView as Mock).mockResolvedValue({});
  });

  afterEach(() => {
    vi.useRealTimers();
    // Phase 96-01 GAP 3: reset dvFilterScopeDisabled so it doesn't leak into other tests.
    useAuthStore.setState({ dvFilterScopeDisabled: false } as Parameters<typeof useAuthStore.setState>[0]);
  });

  // -------------------------------------------------------------------------
  // CASE A (regression): table-bound viz with active filters still materializes
  // via stableComboHash("table", ...). dv changes did NOT alter the table path.
  // -------------------------------------------------------------------------
  it("A: table-bound widget with active filters → ONE POST with sourceType 'table' (regression)", async () => {
    const w = makeWidget({ id: 1, tableId: TABLE_A });
    useFilterStore.setState({ filters: { [TABLE_A]: [FILTER_A] } } as Parameters<typeof useFilterStore.setState>[0]);

    renderHook(() => useCombinationOrchestrator(DASH_ID, [w], []));
    bumpFilterVersion();
    advanceDebounce();

    await waitFor(() => {
      expect(materializeFilter).toHaveBeenCalledTimes(1);
    });

    const call = (materializeFilter as Mock).mock.calls[0][0];
    expect(call.tableId).toBe(TABLE_A);
    expect(call.dynamicViewId).toBeUndefined();
    expect(call.combinationKey).toBeDefined();
    // combinationKey must use stableComboHash("table", ...)
    const expectedHash = stableComboHash("table", TABLE_A, [FILTER_A]);
    expect(call.combinationKey).toBe(expectedHash);

    // Registry entry has sourceType "table"
    await waitFor(() => {
      const entry = useFilterCombinationStore.getState().registry[expectedHash];
      expect(entry?.sourceType).toBe("table");
    });
  });

  // -------------------------------------------------------------------------
  // CASE B: dv-bound widget (config.dynamicViewId set, dv "materialized") with
  // non-empty dvFilters[dvId] → exactly ONE materializeFilter call with
  // { dynamicViewId, filters: resolved, combinationKey: hash }; NO spatialFilters.
  // registry sourceType "dv", sourceId = dvId; vizToHash["w:<id>"] = dv hash.
  // -------------------------------------------------------------------------
  it("B: dv-bound widget with active dvFilters → ONE POST with dynamicViewId + combinationKey; sourceType 'dv'", async () => {
    const w = makeDvWidget({ id: 10, dynamicViewId: DV_ID });
    seedDvMaterialized(DV_ID);

    const dvFilter: ActiveFilter = {
      column: "status",
      value: "active",
      dataType: "string",
      addedAt: 1000,
      sourceWidgetId: 10,
    };
    act(() => {
      useFilterStore.setState((s) => ({
        dvFilters: { ...s.dvFilters, [DV_ID]: [dvFilter] },
        filterVersion: s.filterVersion + 1,
      }));
    });

    renderHook(() => useCombinationOrchestrator(DASH_ID, [w], []));
    bumpFilterVersion();
    advanceDebounce();

    await waitFor(() => {
      expect(materializeFilter).toHaveBeenCalledTimes(1);
    });

    const call = (materializeFilter as Mock).mock.calls[0][0];
    // Must have dynamicViewId, NOT tableId
    expect(call.dynamicViewId).toBe(DV_ID);
    expect(call.tableId).toBeUndefined();
    // combinationKey must be a dv-sourced hash
    const expectedHash = stableComboHash("dv", DV_ID, [dvFilter]);
    expect(call.combinationKey).toBe(expectedHash);
    // NO spatialFilters (dv path is column-only)
    expect(call.spatialFilters).toBeUndefined();
    expect(call.spatialTarget).toBeUndefined();
    // dashboardId present
    expect(call.dashboardId).toBe(DASH_ID);

    // Registry entry has sourceType "dv", sourceId = dvId
    await waitFor(() => {
      const entry = useFilterCombinationStore.getState().registry[expectedHash];
      expect(entry).toBeDefined();
      expect(entry!.sourceType).toBe("dv");
      expect(entry!.sourceId).toBe(DV_ID);
      expect(entry!.viewName).toBe("_kbi_combo_dv_v");
    });

    // vizToHash["w:10"] = the dv hash (NOTE: vizKey uses "w:" prefix, NOT "dv:")
    await waitFor(() => {
      const state = useFilterCombinationStore.getState();
      expect(state.vizToHash[`w:${w.id}`]).toBe(expectedHash);
    });
  });

  // -------------------------------------------------------------------------
  // CASE C: dv-bound widget with EMPTY dvFilters[dvId] → resolveFilterSet(cfg, []) = []
  // → hash ends :NOFILTER → NO materializeFilter call; vizToHash["w:<id>"] = undefined.
  // -------------------------------------------------------------------------
  it("C: dv-bound widget with EMPTY dvFilters → NOFILTER → no POST; vizToHash['w:10'] absent/undefined", async () => {
    const w = makeDvWidget({ id: 10, dynamicViewId: DV_ID });
    seedDvMaterialized(DV_ID);
    // No dvFilters for DV_ID → dvFilters[DV_ID] = [] (empty)

    renderHook(() => useCombinationOrchestrator(DASH_ID, [w], []));
    bumpFilterVersion();
    advanceDebounce();

    await act(async () => {
      await Promise.resolve();
    });

    // No POST — NOFILTER hash means no combo materialization
    expect(materializeFilter).not.toHaveBeenCalled();

    // vizToHash["w:10"] must be absent or undefined (NOFILTER → cleared/not set)
    const state = useFilterCombinationStore.getState();
    const vizVal = state.vizToHash["w:10"];
    expect(vizVal === undefined || !("w:10" in state.vizToHash)).toBe(true);

    // Verify the hash would indeed end with NOFILTER_SENTINEL
    const hash = stableComboHash("dv", DV_ID, []);
    expect(hash.endsWith(`:${NOFILTER_SENTINEL}`)).toBe(true);
  });

  // -------------------------------------------------------------------------
  // dv NOT-materialized gate: dv status "pending" → dv-bound widget skipped
  // -------------------------------------------------------------------------
  it("dv-not-materialized gate: dv 'pending' → widget skipped (no materializeFilter, no vizToHash entry)", async () => {
    const w = makeDvWidget({ id: 10, dynamicViewId: DV_ID });
    // Seed dv as "pending" (not materialized)
    act(() => {
      useDynamicViewStore.setState((s) => ({
        views: {
          ...s.views,
          [DV_ID]: {
            status: "pending",
            viewName: `_kbi_dv_${DV_ID}`, // viewName is always populated even in pending state
          },
        },
        dynamicViewVersion: s.dynamicViewVersion + 1,
      }));
    });

    const dvFilter: ActiveFilter = { column: "col", value: "val", dataType: "string", addedAt: 1000 };
    act(() => {
      useFilterStore.setState((s) => ({
        dvFilters: { ...s.dvFilters, [DV_ID]: [dvFilter] },
        filterVersion: s.filterVersion + 1,
      }));
    });

    renderHook(() => useCombinationOrchestrator(DASH_ID, [w], []));
    bumpFilterVersion();
    advanceDebounce();

    await act(async () => {
      await Promise.resolve();
    });

    expect(materializeFilter).not.toHaveBeenCalled();
    const state = useFilterCombinationStore.getState();
    expect(state.vizToHash["w:10"]).toBeUndefined();
  });

  // -------------------------------------------------------------------------
  // dv-bound LAYER with active dvFilters → materializeFilter with dynamicViewId;
  // vizToHash["l:<id>"] set; sourceType "dv".
  // -------------------------------------------------------------------------
  it("dv-bound layer with active dvFilters → ONE POST with dynamicViewId; vizToHash['l:20'] set", async () => {
    const layer = makeDvLayer({ id: 20, dynamic_view_id: DV_ID });
    seedDvMaterialized(DV_ID);

    const dvFilter: ActiveFilter = {
      column: "region",
      value: "west",
      dataType: "string",
      addedAt: 2000,
    };
    act(() => {
      useFilterStore.setState((s) => ({
        dvFilters: { ...s.dvFilters, [DV_ID]: [dvFilter] },
        filterVersion: s.filterVersion + 1,
      }));
    });

    renderHook(() => useCombinationOrchestrator(DASH_ID, [], [layer]));
    bumpFilterVersion();
    advanceDebounce();

    await waitFor(() => {
      expect(materializeFilter).toHaveBeenCalledTimes(1);
    });

    const call = (materializeFilter as Mock).mock.calls[0][0];
    expect(call.dynamicViewId).toBe(DV_ID);
    expect(call.tableId).toBeUndefined();
    expect(call.spatialFilters).toBeUndefined();

    const expectedHash = stableComboHash("dv", DV_ID, [dvFilter]);
    expect(call.combinationKey).toBe(expectedHash);

    await waitFor(() => {
      const state = useFilterCombinationStore.getState();
      expect(state.vizToHash["l:20"]).toBe(expectedHash);
    });

    await waitFor(() => {
      const entry = useFilterCombinationStore.getState().registry[expectedHash];
      expect(entry?.sourceType).toBe("dv");
      expect(entry?.sourceId).toBe(DV_ID);
    });
  });

  // -------------------------------------------------------------------------
  // dv + table shared-store refCount: dv combo + table combo coexist without
  // cross-contamination; cleanup loops iterate all entries regardless of sourceType.
  // -------------------------------------------------------------------------
  it("dv + table shared-store refCount: both coexist in registry; distinct hashes; no cross-contamination", async () => {
    // Table-bound widget
    const tableWidget = makeWidget({ id: 1, tableId: TABLE_A });
    useFilterStore.setState({ filters: { [TABLE_A]: [FILTER_A] } } as Parameters<typeof useFilterStore.setState>[0]);

    // dv-bound widget
    const dvWidget = makeDvWidget({ id: 10, dynamicViewId: DV_ID });
    seedDvMaterialized(DV_ID);
    const dvFilter: ActiveFilter = { column: "col", value: "val", dataType: "string", addedAt: 1000 };
    act(() => {
      useFilterStore.setState((s) => ({
        dvFilters: { ...s.dvFilters, [DV_ID]: [dvFilter] },
        filterVersion: s.filterVersion + 1,
      }));
    });

    (materializeFilter as Mock)
      .mockResolvedValueOnce({ viewName: "_kbi_combo_table_v", expiresAt: 9_999_999_999 })
      .mockResolvedValueOnce({ viewName: "_kbi_combo_dv_v2", expiresAt: 9_999_999_999 });

    renderHook(() => useCombinationOrchestrator(DASH_ID, [tableWidget, dvWidget], []));
    bumpFilterVersion();
    advanceDebounce();

    await waitFor(() => {
      expect(materializeFilter).toHaveBeenCalledTimes(2);
    });

    const tableHash = stableComboHash("table", TABLE_A, [FILTER_A]);
    const dvHash = stableComboHash("dv", DV_ID, [dvFilter]);

    // Both hashes must be distinct
    expect(tableHash).not.toBe(dvHash);

    await waitFor(() => {
      const reg = useFilterCombinationStore.getState().registry;
      expect(reg[tableHash]).toBeDefined();
      expect(reg[dvHash]).toBeDefined();
      // No cross-contamination of sourceType
      expect(reg[tableHash]!.sourceType).toBe("table");
      expect(reg[dvHash]!.sourceType).toBe("dv");
    });
  });

  // -------------------------------------------------------------------------
  // NO spatial on dv: even when shapes exist, dv materializeFilter call has no
  // spatialFilters key (resolveSpatialShapes is never called for dv vizs).
  // -------------------------------------------------------------------------
  it("NO spatial on dv: dv materializeFilter call has NO spatialFilters even when shapes exist", async () => {
    const mapWidget = makeMapWidgetWithTarget(5, TABLE_A); // provides spatial target for TABLE_A
    const dvWidget = makeDvWidget({ id: 10, dynamicViewId: DV_ID });
    seedDvMaterialized(DV_ID);

    const dvFilter: ActiveFilter = { column: "col", value: "val", dataType: "string", addedAt: 1000 };
    act(() => {
      useFilterStore.setState((s) => ({
        dvFilters: { ...s.dvFilters, [DV_ID]: [dvFilter] },
        filterVersion: s.filterVersion + 1,
      }));
    });
    // Add a shape — should NOT affect dv path
    setShapes([SHAPE_1]);

    renderHook(() => useCombinationOrchestrator(DASH_ID, [mapWidget, dvWidget], []));
    bumpFilterVersion();
    advanceDebounce();

    await waitFor(() => {
      // At least one POST fired (could be 1 or 2 depending on whether table widget exists)
      expect(materializeFilter).toHaveBeenCalled();
    });

    // Find the dv call (the one with dynamicViewId)
    const dvCall = (materializeFilter as Mock).mock.calls
      .map((c: unknown[]) => c[0] as Record<string, unknown>)
      .find((c) => c.dynamicViewId === DV_ID);

    expect(dvCall).toBeDefined();
    expect(dvCall!.spatialFilters).toBeUndefined();
    expect(dvCall!.spatialTarget).toBeUndefined();
    // combinationKey is a dv hash (no spatial segment)
    const expectedHash = stableComboHash("dv", DV_ID, [dvFilter]);
    expect(dvCall!.combinationKey).toBe(expectedHash);
  });

  // -------------------------------------------------------------------------
  // Phase 96-01 GAP 3 — DV-DISABLE: dvFilterScopeDisabled=true → accept-all (ignore saved allowlist)
  // -------------------------------------------------------------------------
  it("DV-DISABLE: dvFilterScopeDisabled=true → both dv widgets treated as accept-all; same hash; ONE POST", async () => {
    // wA has a non-matching allowlist (would normally exclude the dvFilter → NOFILTER)
    // wB has no filterSelection (accept-all).
    // With dvScopeDisabled, both must resolve to accept-all → same hash → ONE POST.
    const dvFilter: ActiveFilter = {
      column: "status", value: "active", dataType: "string", addedAt: 1000, sourceWidgetId: 99,
    };

    const wA = makeDvWidget({
      id: 10,
      dynamicViewId: DV_ID,
      filterSelection: { sourceMode: "allowlist", allowedSourceWidgetIds: [99] },
    });
    const wB = makeDvWidget({ id: 11, dynamicViewId: DV_ID }); // accept-all by default

    seedDvMaterialized(DV_ID);
    act(() => {
      useFilterStore.setState((s) => ({
        dvFilters: { ...s.dvFilters, [DV_ID]: [dvFilter] },
        filterVersion: s.filterVersion + 1,
      }));
      // Enable dvScopeDisabled
      useAuthStore.setState({ dvFilterScopeDisabled: true } as Parameters<typeof useAuthStore.setState>[0]);
    });

    renderHook(() => useCombinationOrchestrator(DASH_ID, [wA, wB], []));
    bumpFilterVersion();
    advanceDebounce();

    await waitFor(() => {
      expect(materializeFilter).toHaveBeenCalledTimes(1);
    });

    // Both vizToHash entries must be equal (accept-all hash = stableComboHash("dv", DV_ID, [dvFilter]))
    const expectedHash = stableComboHash("dv", DV_ID, [dvFilter]);
    await waitFor(() => {
      const state = useFilterCombinationStore.getState();
      expect(state.vizToHash["w:10"]).toBe(expectedHash);
      expect(state.vizToHash["w:11"]).toBe(expectedHash);
    });
  });

  it("DV-DISABLE flag-off: dvFilterScopeDisabled=false → saved filterSelection still respected; non-matching allowlist → NOFILTER", async () => {
    const dvFilter: ActiveFilter = {
      column: "status", value: "active", dataType: "string", addedAt: 1000, sourceWidgetId: 99,
    };

    // wA allowlist [99] matches sourceWidgetId 99 → should get the hash
    const wA = makeDvWidget({
      id: 10,
      dynamicViewId: DV_ID,
      filterSelection: { sourceMode: "allowlist", allowedSourceWidgetIds: [99] },
    });
    // wB allowlist [50] does NOT match sourceWidgetId 99 → resolveFilterSet returns [] → NOFILTER
    const wB = makeDvWidget({
      id: 11,
      dynamicViewId: DV_ID,
      filterSelection: { sourceMode: "allowlist", allowedSourceWidgetIds: [50] },
    });

    seedDvMaterialized(DV_ID);
    act(() => {
      useFilterStore.setState((s) => ({
        dvFilters: { ...s.dvFilters, [DV_ID]: [dvFilter] },
        filterVersion: s.filterVersion + 1,
      }));
      // Flag OFF — saved filterSelection applies
      useAuthStore.setState({ dvFilterScopeDisabled: false } as Parameters<typeof useAuthStore.setState>[0]);
    });

    renderHook(() => useCombinationOrchestrator(DASH_ID, [wA, wB], []));
    bumpFilterVersion();
    advanceDebounce();

    await waitFor(() => {
      expect(materializeFilter).toHaveBeenCalledTimes(1);
    });

    const expectedHash = stableComboHash("dv", DV_ID, [dvFilter]);
    await waitFor(() => {
      const state = useFilterCombinationStore.getState();
      // wA (matching allowlist) gets the hash
      expect(state.vizToHash["w:10"]).toBe(expectedHash);
      // wB (non-matching allowlist) is NOFILTER → vizToHash absent/undefined
      const wBVal = state.vizToHash["w:11"];
      expect(wBVal === undefined || !("w:11" in state.vizToHash)).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // Sole-trigger grep gate (Phase 94 dv path)
  // -------------------------------------------------------------------------
  it("SOLE-TRIGGER-DV GATE: orchestrator contains stableComboHash('dv') and markMaterializing dv call; dvFilterScopeDisabled data-path wired", () => {
    const orchestratorPath = path.resolve(__dirname, "useCombinationOrchestrator.ts");
    const src = fs.readFileSync(orchestratorPath, "utf-8");

    // Must contain the dv hash call
    expect(src).toContain('stableComboHash("dv"');
    // Must contain the markMaterializing dv call
    expect(src).toContain('"dv", dvId');
    // Phase 96-01 GAP 3: must contain dvFilterScopeDisabled read (data-path wired)
    expect(src).toContain("dvFilterScopeDisabled");
  });
});

describe("DVCOMBO orchestrator — dv source combination", () => {
  const DVS: DynamicViewRow[] = [
    {
      id: 5, dashboard_id: DASH_ID, source_table_id: 7, name: "Avg", template_sql: "SELECT 1 FROM {view}",
      max_records: 1000, columns_json: null, created_at: "", updated_at: "",
    } as unknown as DynamicViewRow,
  ];
  const F7: ActiveFilter = { column: "vendor", value: "A", dataType: "string", addedAt: 1, sourceWidgetId: 1 } as ActiveFilter;

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    useFilterCombinationStore.getState().reset();
    useFilterStore.setState({ filters: {}, dvFilters: {}, filterVersion: 0 });
    useDynamicViewStore.getState().reset();
    useAuthStore.setState({ maxCombinationViewsPerTable: 10, dvFilterScopeDisabled: false } as Parameters<typeof useAuthStore.setState>[0]);
    (materializeFilter as Mock).mockReset();
    (materializeFilter as Mock).mockResolvedValue({ viewName: "_kbi_filt_dv_src", expiresAt: 9_999_999_999 });
    (dropCombinationView as Mock).mockReset();
    (dropCombinationView as Mock).mockResolvedValue({});
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const setF7 = (filters: ActiveFilter[]) =>
    act(() => {
      useFilterStore.setState((s) => ({ filters: { ...s.filters, 7: filters }, filterVersion: s.filterVersion + 1 }));
    });

  it("DVCOMBO-O1: dv source combination is materialized once (table path, no dynamicViewId) and bound to dv:<id>", async () => {
    setF7([F7]);
    renderHook(() => useCombinationOrchestrator(DASH_ID, [], [], DVS));
    bumpFilterVersion();
    advanceDebounce();
    const hash = dvSourceComboHash(7, [F7])!;
    await waitFor(() => expect(materializeFilter).toHaveBeenCalledTimes(1));
    const arg = (materializeFilter as Mock).mock.calls[0][0];
    expect(arg).toMatchObject({ dashboardId: DASH_ID, tableId: 7, combinationKey: hash });
    expect(arg.filters).toEqual([F7]);
    expect(arg.dynamicViewId).toBeUndefined();
    expect(useFilterCombinationStore.getState().vizToHash["dv:5"]).toBe(hash);
    await waitFor(() => expect(useFilterCombinationStore.getState().registry[hash]?.refCount).toBe(1));
  });

  it("DVCOMBO-O2: an unscoped table widget on the same table shares the dv's combination (one POST, refCount 2)", async () => {
    setF7([F7]);
    const w = makeWidget({ id: 1, tableId: 7 });
    renderHook(() => useCombinationOrchestrator(DASH_ID, [w], [], DVS));
    bumpFilterVersion();
    advanceDebounce();
    const hash = dvSourceComboHash(7, [F7])!;
    await waitFor(() => expect(useFilterCombinationStore.getState().registry[hash]?.refCount).toBe(2));
    expect(materializeFilter).toHaveBeenCalledTimes(1);
  });

  it("DVCOMBO-O3: clearing the source-table filters releases + drops the dv combination", async () => {
    setF7([F7]);
    renderHook(() => useCombinationOrchestrator(DASH_ID, [], [], DVS));
    bumpFilterVersion();
    advanceDebounce();
    const hash = dvSourceComboHash(7, [F7])!;
    await waitFor(() => expect(useFilterCombinationStore.getState().registry[hash]?.refCount).toBe(1));
    setF7([]);
    advanceDebounce();
    await waitFor(() => expect(dropCombinationView).toHaveBeenCalledWith({ dashboardId: DASH_ID, viewName: "_kbi_filt_dv_src" }));
    expect(useFilterCombinationStore.getState().vizToHash["dv:5"]).toBeUndefined();
    expect(useFilterCombinationStore.getState().registry[hash]).toBeUndefined();
  });

  it("DVCOMBO-O4: removing the dv from the list releases + drops its combination", async () => {
    setF7([F7]);
    const { rerender } = renderHook(({ dvs }) => useCombinationOrchestrator(DASH_ID, [], [], dvs), {
      initialProps: { dvs: DVS },
    });
    bumpFilterVersion();
    advanceDebounce();
    const hash = dvSourceComboHash(7, [F7])!;
    await waitFor(() => expect(useFilterCombinationStore.getState().registry[hash]?.refCount).toBe(1));
    rerender({ dvs: [] });
    advanceDebounce();
    await waitFor(() => expect(dropCombinationView).toHaveBeenCalledTimes(1));
    expect(useFilterCombinationStore.getState().vizToHash["dv:5"]).toBeUndefined();
  });

  it("DVCOMBO-O5: a failed dv-source materialize surfaces dv status 'error' and does not re-fire until the filter changes", async () => {
    (materializeFilter as Mock).mockRejectedValue(new Error("kinetica boom"));
    setF7([F7]);
    renderHook(() => useCombinationOrchestrator(DASH_ID, [], [], DVS));
    bumpFilterVersion();
    advanceDebounce();
    await waitFor(() => expect(useDynamicViewStore.getState().views[5]?.status).toBe("error"));
    expect(useDynamicViewStore.getState().views[5]?.error).toBe("kinetica boom");
    // setError bumped dynamicViewVersion (an orchestrator dep) -> a tick runs; must NOT re-POST.
    advanceDebounce();
    await act(async () => { await Promise.resolve(); });
    expect(materializeFilter).toHaveBeenCalledTimes(1);
  });
});

describe("DVCOMBO-SP orchestrator — dv source combination includes spatial draws", () => {
  const DVS: DynamicViewRow[] = [
    {
      id: 5, dashboard_id: DASH_ID, source_table_id: 7, name: "Avg", template_sql: "SELECT 1 FROM {view}",
      max_records: 100000, columns_json: null, created_at: "", updated_at: "",
    } as unknown as DynamicViewRow,
  ];
  const F7: ActiveFilter = { column: "vendor", value: "A", dataType: "string", addedAt: 1, sourceWidgetId: 1 } as ActiveFilter;
  const CIRCLE = { id: "c1", type: "circle" as const, wkt: "POLYGON((0 0,1 0,1 1,0 0))", label: "Circle 1", measurement: "1.9 km", addedAt: 1 };
  const MAPW = makeMapWidgetWithTarget(1, 7);

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    useFilterCombinationStore.getState().reset();
    useSpatialFilterStore.getState().reset();
    useFilterStore.setState({ filters: {}, dvFilters: {}, filterVersion: 0 });
    useDynamicViewStore.getState().reset();
    useAuthStore.setState({ maxCombinationViewsPerTable: 10, dvFilterScopeDisabled: false } as Parameters<typeof useAuthStore.setState>[0]);
    (materializeFilter as Mock).mockReset();
    (materializeFilter as Mock).mockResolvedValue({ viewName: "_kbi_filt_dv_sp", expiresAt: 9_999_999_999 });
    (dropCombinationView as Mock).mockReset();
    (dropCombinationView as Mock).mockResolvedValue({});
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("DVCOMBO-SP1: spatial-only draw -> dv source combo materialized WITH spatialFilters + spatialTarget, bound to dv:<id>", async () => {
    renderHook(() => useCombinationOrchestrator(DASH_ID, [MAPW], [], DVS));
    setShapes([CIRCLE]);
    advanceDebounce();
    const hash = dvSourceComboHash(7, [], [CIRCLE])!;
    expect(hash).toBeDefined();
    await waitFor(() => expect(materializeFilter).toHaveBeenCalledTimes(1));
    const arg = (materializeFilter as Mock).mock.calls[0][0];
    expect(arg).toMatchObject({ tableId: 7, combinationKey: hash });
    expect(arg.spatialFilters).toEqual([{ id: "c1", wkt: CIRCLE.wkt }]);
    expect(arg.spatialTarget).toMatchObject({ tableId: 7, spatialMode: "latlon", lonCol: "lon", latCol: "lat" });
    expect(useFilterCombinationStore.getState().vizToHash["dv:5"]).toBe(hash);
  });

  it("DVCOMBO-SP2: column + spatial -> ONE combined combination (columns and shapes in the same POST/hash)", async () => {
    useFilterStore.setState((s) => ({ filters: { ...s.filters, 7: [F7] }, filterVersion: s.filterVersion + 1 }));
    renderHook(() => useCombinationOrchestrator(DASH_ID, [MAPW], [], DVS));
    setShapes([CIRCLE]);
    advanceDebounce();
    const hash = dvSourceComboHash(7, [F7], [CIRCLE])!;
    await waitFor(() => expect(materializeFilter).toHaveBeenCalled());
    const calls = (materializeFilter as Mock).mock.calls.map((c) => c[0]);
    const dvCalls = calls.filter((a) => a.combinationKey === hash);
    expect(dvCalls).toHaveLength(1);
    expect(dvCalls[0].filters).toEqual([F7]);
    expect(dvCalls[0].spatialFilters).toHaveLength(1);
    expect(hash).not.toBe(dvSourceComboHash(7, [F7]));
    expect(useFilterCombinationStore.getState().vizToHash["dv:5"]).toBe(hash);
  });

  it("DVCOMBO-SP3: clearing the draw -> dv:<id> unbound, combination released + dropped (back to no_filter)", async () => {
    renderHook(() => useCombinationOrchestrator(DASH_ID, [MAPW], [], DVS));
    setShapes([CIRCLE]);
    advanceDebounce();
    const hash = dvSourceComboHash(7, [], [CIRCLE])!;
    await waitFor(() => expect(useFilterCombinationStore.getState().registry[hash]?.refCount).toBe(1));
    setShapes([]);
    advanceDebounce();
    await waitFor(() => expect(dropCombinationView).toHaveBeenCalledWith({ dashboardId: DASH_ID, viewName: "_kbi_filt_dv_sp" }));
    expect(useFilterCombinationStore.getState().vizToHash["dv:5"]).toBeUndefined();
    expect(useFilterCombinationStore.getState().registry[hash]).toBeUndefined();
  });

  it("DVCOMBO-SP4: no eligible spatial target on the source table -> draw ignored (column-only fallback, no combo)", async () => {
    renderHook(() => useCombinationOrchestrator(DASH_ID, [makeMapWidgetWithTarget(1, 999)], [], DVS));
    setShapes([CIRCLE]);
    advanceDebounce();
    await act(async () => { await Promise.resolve(); });
    expect(materializeFilter).not.toHaveBeenCalled();
    expect(useFilterCombinationStore.getState().vizToHash["dv:5"]).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Phase 139 plan 11 (D-23): AI views (negative ids) send aiNonce/aiGen on the dv filter materialize.
// ---------------------------------------------------------------------------
describe("Phase 139 — AI-view drill filters (ORCHDV-1..3)", () => {
  const AI_ID = -3;
  const aiRow = (): DynamicViewRow =>
    ({
      id: AI_ID, dashboard_id: DASH_ID, source_table_id: TABLE_A, name: "Trips", template_sql: "", max_records: 100000,
      columns_json: null, created_at: "", updated_at: "", aggregated: true,
      ai: { nonce: "0a1b2c3d", gen: 1, spec: { baseTableId: TABLE_A }, baseLabel: "demo.trips" },
    }) as DynamicViewRow;
  const dvFilter: ActiveFilter = { column: "status", value: "active", dataType: "string", addedAt: 1000, sourceWidgetId: 10 };
  const setDvFilter = (id: number) =>
    act(() => {
      useFilterStore.setState((s) => ({ dvFilters: { ...s.dvFilters, [id]: [dvFilter] }, filterVersion: s.filterVersion + 1 }));
    });

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    useFilterCombinationStore.getState().reset();
    useFilterStore.setState({ filters: {}, dvFilters: {}, filterVersion: 0 });
    useDynamicViewStore.getState().reset();
    useAuthStore.setState({ maxCombinationViewsPerTable: 10, dvFilterScopeDisabled: false } as Parameters<typeof useAuthStore.setState>[0]);
    (materializeFilter as Mock).mockReset();
    (materializeFilter as Mock).mockResolvedValue({ viewName: "_kbi_combo_dv_v", expiresAt: 9_999_999_999 });
  });
  afterEach(() => vi.useRealTimers());

  it("ORCHDV-1: negative dv id sends aiNonce and aiGen from the session row", async () => {
    const w = makeDvWidget({ id: 10, dynamicViewId: AI_ID });
    seedDvMaterialized(AI_ID);
    setDvFilter(AI_ID);
    const rows = [aiRow()];
    renderHook(() => useCombinationOrchestrator(DASH_ID, [w], [], rows));
    bumpFilterVersion();
    advanceDebounce();
    await waitFor(() => expect(materializeFilter).toHaveBeenCalledTimes(1));
    expect((materializeFilter as Mock).mock.calls[0][0]).toEqual({
      dashboardId: DASH_ID, dynamicViewId: AI_ID, filters: [dvFilter],
      combinationKey: stableComboHash("dv", AI_ID, [dvFilter]), aiNonce: "0a1b2c3d", aiGen: 1,
    });
  });

  it("ORCHDV-2: a positive dv id sends no aiNonce/aiGen keys", async () => {
    const w = makeDvWidget({ id: 10, dynamicViewId: DV_ID });
    seedDvMaterialized(DV_ID);
    setDvFilter(DV_ID);
    renderHook(() => useCombinationOrchestrator(DASH_ID, [w], [], []));
    bumpFilterVersion();
    advanceDebounce();
    await waitFor(() => expect(materializeFilter).toHaveBeenCalledTimes(1));
    const call = (materializeFilter as Mock).mock.calls[0][0];
    expect(Object.keys(call).sort()).toEqual(["combinationKey", "dashboardId", "dynamicViewId", "filters"]);
  });

  it("ORCHDV-3: a negative dv id with no session row sends no request and does not crash", async () => {
    const w = makeDvWidget({ id: 10, dynamicViewId: AI_ID });
    seedDvMaterialized(AI_ID);
    setDvFilter(AI_ID);
    renderHook(() => useCombinationOrchestrator(DASH_ID, [w], [], []));
    bumpFilterVersion();
    advanceDebounce();
    await act(async () => { await Promise.resolve(); });
    expect(materializeFilter).not.toHaveBeenCalled();
    expect(useFilterCombinationStore.getState().registry[stableComboHash("dv", AI_ID, [dvFilter])]).toBeUndefined();
  });

  it("ORCHDV-4 (gap C): a gen change on an AI view (undo/redo) re-requests the filter view with the new aiGen and replaces the stale entry", async () => {
    const w = makeDvWidget({ id: 10, dynamicViewId: AI_ID });
    seedDvMaterialized(AI_ID);
    setDvFilter(AI_ID);
    const hash = stableComboHash("dv", AI_ID, [dvFilter]);
    (materializeFilter as Mock).mockResolvedValueOnce({ viewName: "_kbi_combo_gen0", expiresAt: 9_999_999_999 });
    (materializeFilter as Mock).mockResolvedValueOnce({ viewName: "_kbi_combo_gen1", expiresAt: 9_999_999_999 });
    const withGen = (gen: number): DynamicViewRow => ({ ...aiRow(), ai: { ...aiRow().ai!, gen } });
    const { rerender } = renderHook(({ rows }) => useCombinationOrchestrator(DASH_ID, [w], [], rows), { initialProps: { rows: [withGen(0)] } });
    bumpFilterVersion();
    advanceDebounce();
    await waitFor(() => expect(materializeFilter).toHaveBeenCalledTimes(1));
    await act(async () => { await Promise.resolve(); });
    expect((materializeFilter as Mock).mock.calls[0][0]).toMatchObject({ aiGen: 0 });
    expect(useFilterCombinationStore.getState().registry[hash]?.viewName).toBe("_kbi_combo_gen0");

    // undo then redo: same id, new generation (no filter change, no filterVersion bump)
    rerender({ rows: [withGen(1)] });
    advanceDebounce();
    await waitFor(() => expect(materializeFilter).toHaveBeenCalledTimes(2));
    await act(async () => { await Promise.resolve(); });
    expect((materializeFilter as Mock).mock.calls[1][0]).toMatchObject({ dynamicViewId: AI_ID, aiNonce: "0a1b2c3d", aiGen: 1 });
    expect(useFilterCombinationStore.getState().registry[hash]?.viewName).toBe("_kbi_combo_gen1");
    expect(useFilterCombinationStore.getState().vizToHash["w:10"]).toBe(hash);
    expect(useFilterCombinationStore.getState().registry[hash]?.refCount).toBe(1);
  });
});

describe("139 UAT issue 1 — dv-bound widgets never bind to a TABLE combination", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    useFilterCombinationStore.getState().reset();
    useFilterStore.setState({ filters: {}, dvFilters: {}, filterVersion: 0 });
    useDynamicViewStore.getState().reset();
    useAuthStore.setState({ maxCombinationViewsPerTable: 10, dvFilterScopeDisabled: false } as Parameters<typeof useAuthStore.setState>[0]);
    (materializeFilter as Mock).mockReset();
    (materializeFilter as Mock).mockResolvedValue({ viewName: "_kbi_combo_t_v", expiresAt: 9_999_999_999 });
    (dropCombinationView as Mock).mockReset();
    (dropCombinationView as Mock).mockResolvedValue({});
  });
  afterEach(() => { vi.useRealTimers(); });

  // Dual-write shape (ChartConfigPanel + 139 makeSessionWidget): a dv-bound widget ALSO carries its base tableId.
  const dualWrite = (id: number, dvId: number): WidgetDto => {
    const w = makeDvWidget({ id, dynamicViewId: dvId });
    return { ...w, config: { ...w.config, tableId: TABLE_A } };
  };

  for (const [label, dvId] of [["AI view", -101], ["saved view", DV_ID]] as const) {
    it(`DVTBL-1 (${label}): a base-table filter while the view is pending does not map the widget to the table's filter view`, async () => {
      act(() => { useDynamicViewStore.setState((s) => ({ views: { ...s.views, [dvId]: { status: "pending", viewName: `_kbi_dv_${dvId}` } }, dynamicViewVersion: s.dynamicViewVersion + 1 })); });
      useFilterStore.setState({ filters: { [TABLE_A]: [FILTER_A] } } as Parameters<typeof useFilterStore.setState>[0]);
      renderHook(() => useCombinationOrchestrator(DASH_ID, [dualWrite(10, dvId)], [], []));
      bumpFilterVersion();
      advanceDebounce();
      await act(async () => { await Promise.resolve(); });
      const tableHash = stableComboHash("table", TABLE_A, [FILTER_A]);
      expect(useFilterCombinationStore.getState().vizToHash["w:10"]).not.toBe(tableHash);
      expect((materializeFilter as Mock).mock.calls.some((c) => c[0]?.tableId === TABLE_A)).toBe(false);
    });
  }
});

// ---------------------------------------------------------------------------
// Phase 166: an H3 hexagon layer ignores its OWN picked cells (keeps drawing every hexagon);
// every other widget / layer still filters on them.
// ---------------------------------------------------------------------------
describe("Phase 166 H3ORC: hexagon picks", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    useFilterCombinationStore.getState().reset();
    useFilterStore.setState({ filters: {}, dvFilters: {}, filterVersion: 0 });
    useSpatialFilterStore.getState().reset();
    useAuthStore.setState({ maxCombinationViewsPerTable: 10 } as Parameters<typeof useAuthStore.setState>[0]);
    (materializeFilter as Mock).mockReset();
    (materializeFilter as Mock).mockResolvedValue({ viewName: "_kbi_combo_h3_v", expiresAt: 9_999_999_999 });
    (dropCombinationView as Mock).mockReset();
    (dropCombinationView as Mock).mockResolvedValue({});
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const HEX: Shape = {
    id: "hex-1",
    type: "h3",
    wkt: "POLYGON((0 0,1 0,1 1,0 1,0 0))",
    label: "Hexagon 1",
    measurement: "12 rows",
    addedAt: 7000,
    h3: { layerId: 20, cell: "608533827635118079" },
  };

  it("H3ORC-1: the h3 layer that owns the pick stays unfiltered; a chart on the same table filters", async () => {
    const mapWidget = makeMapWidgetWithTarget(10, TABLE_A);
    const chartWidget = makeWidget({ id: 11, type: "bar", tableId: TABLE_A });
    const hexLayer = { ...makeLayer({ id: 20, tableId: TABLE_A }), config: { renderMode: "h3", spatialMode: "latlon" } };
    setShapes([HEX]);

    renderHook(() => useCombinationOrchestrator(DASH_ID, [mapWidget, chartWidget], [hexLayer]));
    bumpFilterVersion();
    advanceDebounce();

    await waitFor(() => {
      expect(materializeFilter).toHaveBeenCalledTimes(1);
    });
    const call = (materializeFilter as Mock).mock.calls[0][0];
    expect(call.spatialFilters).toEqual([{ id: "hex-1", wkt: HEX.wkt }]);
    await waitFor(() => {
      const state = useFilterCombinationStore.getState();
      expect(state.vizToHash["w:11"]).toBe(stableComboHash("table", TABLE_A, [], [HEX]));
      expect(state.vizToHash["l:20"]).toBeUndefined();
    });
  });

  it("H3ORC-2: a different layer on the same table still filters on the pick", async () => {
    const mapWidget = makeMapWidgetWithTarget(10, TABLE_A);
    const hexLayer = { ...makeLayer({ id: 20, tableId: TABLE_A }), config: { renderMode: "h3", spatialMode: "latlon" } };
    const pointsLayer = { ...makeLayer({ id: 21, tableId: TABLE_A }), config: { renderMode: "raster", spatialMode: "latlon" } };
    setShapes([HEX]);

    renderHook(() => useCombinationOrchestrator(DASH_ID, [mapWidget], [hexLayer, pointsLayer]));
    bumpFilterVersion();
    advanceDebounce();

    await waitFor(() => {
      const state = useFilterCombinationStore.getState();
      expect(state.vizToHash["l:21"]).toBe(stableComboHash("table", TABLE_A, [], [HEX]));
      expect(state.vizToHash["l:20"]).toBeUndefined();
    });
  });
});

// ---------------------------------------------------------------------------
// Phase 167: a boundaries layer's POINTS source = the points table's combination for that layer
// (its filter scope, minus its OWN polygon picks), bound under vizKey bp:<layerId>.
// ---------------------------------------------------------------------------
describe("Phase 167 BNDORC: boundaries layer points source", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    useFilterCombinationStore.getState().reset();
    useFilterStore.setState({ filters: {}, dvFilters: {}, filterVersion: 0 });
    useSpatialFilterStore.getState().reset();
    useAuthStore.setState({ maxCombinationViewsPerTable: 10 } as Parameters<typeof useAuthStore.setState>[0]);
    (materializeFilter as Mock).mockReset();
    (materializeFilter as Mock).mockResolvedValue({ viewName: "_kbi_combo_bnd_v", expiresAt: 9_999_999_999 });
    (dropCombinationView as Mock).mockReset();
    (dropCombinationView as Mock).mockResolvedValue({});
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const REF = { tableId: TABLE_B, wktColumn: "WKT", keyColumn: "NAME", key: "New York" };
  const PICK: Shape = {
    id: "bnd-1",
    type: "boundary",
    wkt: "POLYGON((0 0,1 0,1 1,0 1,0 0))",
    label: "New York",
    measurement: "12 rows",
    addedAt: 7000,
    boundary: REF,
    boundaryLayerId: 30,
  };
  const LASSO: Shape = {
    id: "lasso-1",
    type: "lasso",
    wkt: "POLYGON((5 5,6 5,6 6,5 6,5 5))",
    label: "Lasso 2",
    measurement: "1 km²",
    addedAt: 8000,
  };
  const boundaryLayer = (points = true) => ({
    ...makeLayer({ id: 30, tableId: TABLE_B }),
    config: {
      renderMode: "boundary",
      spatialMode: "wkt",
      wktColumn: "WKT",
      boundary: {
        keyColumn: "NAME",
        ...(points ? { points: { tableId: TABLE_A, lonColumn: "lon", latColumn: "lat", agg: "count" } } : {}),
      },
    },
  });

  it("BNDORC-1: a pick filters other widgets by reference (empty wkt); the layer's own points source ignores it", async () => {
    const mapWidget = makeMapWidgetWithTarget(10, TABLE_A);
    const chartWidget = makeWidget({ id: 11, type: "bar", tableId: TABLE_A });
    setShapes([PICK]);

    renderHook(() => useCombinationOrchestrator(DASH_ID, [mapWidget, chartWidget], [boundaryLayer()]));
    bumpFilterVersion();
    advanceDebounce();

    await waitFor(() => {
      expect(materializeFilter).toHaveBeenCalledTimes(1);
    });
    const call = (materializeFilter as Mock).mock.calls[0][0];
    expect(call.tableId).toBe(TABLE_A);
    expect(call.spatialFilters).toEqual([{ id: "bnd-1", wkt: "", boundary: REF }]);
    await waitFor(() => {
      const state = useFilterCombinationStore.getState();
      expect(state.vizToHash["w:11"]).toBe(stableComboHash("table", TABLE_A, [], [PICK]));
      expect(state.vizToHash["bp:30"]).toBeUndefined();
    });
  });

  it("BNDORC-2: the points source keeps the dashboard's column filters and other shapes", async () => {
    const mapWidget = makeMapWidgetWithTarget(10, TABLE_A);
    const chartWidget = makeWidget({ id: 11, type: "bar", tableId: TABLE_A });
    act(() => {
      useFilterStore.setState({ filters: { [TABLE_A]: [FILTER_A] } });
    });
    setShapes([PICK, LASSO]);

    renderHook(() => useCombinationOrchestrator(DASH_ID, [mapWidget, chartWidget], [boundaryLayer()]));
    bumpFilterVersion();
    advanceDebounce();

    await waitFor(() => {
      const state = useFilterCombinationStore.getState();
      expect(state.vizToHash["bp:30"]).toBe(stableComboHash("table", TABLE_A, [FILTER_A], [LASSO]));
      expect(state.vizToHash["w:11"]).toBe(stableComboHash("table", TABLE_A, [FILTER_A], [PICK, LASSO]));
    });
    const bpHash = useFilterCombinationStore.getState().vizToHash["bp:30"]!;
    expect(useFilterCombinationStore.getState().registry[bpHash]).toBeDefined();
  });

  it("BNDORC-3: an outlines-only boundaries layer binds no points source", async () => {
    const mapWidget = makeMapWidgetWithTarget(10, TABLE_A);
    act(() => {
      useFilterStore.setState({ filters: { [TABLE_A]: [FILTER_A] } });
    });

    renderHook(() => useCombinationOrchestrator(DASH_ID, [mapWidget], [boundaryLayer(false)]));
    bumpFilterVersion();
    advanceDebounce();
    await act(async () => { await Promise.resolve(); });
    expect(Object.keys(useFilterCombinationStore.getState().vizToHash).some((k) => k.startsWith("bp:"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Phase 174 (TPLAY-V26-02/04): timeline player support.
//   TPORC-1: each tick records the filterVersion it processed (the player's "materialize started" gate).
//   TPORC-2/3: a timeline with Player controls ON keeps its full range (not narrowed by its own band) —
//              every other widget still follows the band. OFF keeps the existing self-narrowing.
// ---------------------------------------------------------------------------
describe("useCombinationOrchestrator — timeline player (Phase 174)", () => {
  const BAND: ActiveFilter = {
    column: "t", value: ["2024-01-01", "2024-01-02"], dataType: "datetime", operator: "between",
    sourceWidgetId: 7, addedAt: 3000,
  };
  function timeline(playerControls?: boolean): WidgetDto {
    return {
      id: 7, dashboard_id: DASH_ID, title: "TL", type: "timeline", position: 0,
      config: { tableId: TABLE_A, ...(playerControls === undefined ? {} : { playerControls }) },
      created_at: "2026-06-01T00:00:00Z", updated_at: "2026-06-01T00:00:00Z",
    };
  }

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    useFilterCombinationStore.getState().reset();
    useFilterStore.setState({ filters: {}, dvFilters: {}, filterVersion: 0 });
    useAuthStore.setState({ maxCombinationViewsPerTable: 10 } as Parameters<typeof useAuthStore.setState>[0]);
    (materializeFilter as Mock).mockReset();
    (materializeFilter as Mock).mockResolvedValue({ viewName: "_kbi_combo_v", expiresAt: 9_999_999_999 });
    (dropCombinationView as Mock).mockReset();
    (dropCombinationView as Mock).mockResolvedValue({});
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("TPORC-1: a tick records the filterVersion it processed (orchestratedFilterVersion)", async () => {
    renderHook(() => useCombinationOrchestrator(DASH_ID, [makeWidget({ id: 1, tableId: TABLE_A })], []));
    bumpFilterVersion();
    bumpFilterVersion();
    expect(useFilterCombinationStore.getState().orchestratedFilterVersion).toBe(0);
    advanceDebounce();
    await act(async () => { await Promise.resolve(); });
    expect(useFilterCombinationStore.getState().orchestratedFilterVersion).toBe(2);
  });

  it("TPORC-2: Player controls ON → the timeline is not narrowed by its own band; a bar on the table still is", async () => {
    act(() => {
      useFilterStore.setState({ filters: { [TABLE_A]: [BAND] } } as Parameters<typeof useFilterStore.setState>[0]);
    });
    renderHook(() => useCombinationOrchestrator(DASH_ID, [timeline(true), makeWidget({ id: 1, tableId: TABLE_A })], []));
    bumpFilterVersion();
    advanceDebounce();
    await waitFor(() => {
      expect(useFilterCombinationStore.getState().vizToHash["w:1"]).toBe(stableComboHash("table", TABLE_A, [BAND]));
    });
    expect(useFilterCombinationStore.getState().vizToHash["w:7"]).toBeUndefined();
  });

  it("TPORC-3: Player controls OFF (default) → the timeline still follows its own band (unchanged)", async () => {
    act(() => {
      useFilterStore.setState({ filters: { [TABLE_A]: [BAND] } } as Parameters<typeof useFilterStore.setState>[0]);
    });
    renderHook(() => useCombinationOrchestrator(DASH_ID, [timeline()], []));
    bumpFilterVersion();
    advanceDebounce();
    await waitFor(() => {
      expect(useFilterCombinationStore.getState().vizToHash["w:7"]).toBe(stableComboHash("table", TABLE_A, [BAND]));
    });
  });

  it("TPORC-4: turning Player controls on re-runs the orchestrator without a filter change", async () => {
    act(() => {
      useFilterStore.setState({ filters: { [TABLE_A]: [BAND] } } as Parameters<typeof useFilterStore.setState>[0]);
    });
    const { rerender } = renderHook(({ ws }: { ws: WidgetDto[] }) => useCombinationOrchestrator(DASH_ID, ws, []), {
      initialProps: { ws: [timeline(false)] },
    });
    bumpFilterVersion();
    advanceDebounce();
    await waitFor(() => {
      expect(useFilterCombinationStore.getState().vizToHash["w:7"]).toBe(stableComboHash("table", TABLE_A, [BAND]));
    });
    rerender({ ws: [timeline(true)] });
    advanceDebounce();
    await waitFor(() => {
      expect(useFilterCombinationStore.getState().vizToHash["w:7"]).toBeUndefined();
    });
  });
});

// ---------------------------------------------------------------------------
// Polish (live UAT 2026-12-15): a dv-bound timeline with Player controls ON is not narrowed by its own band
// (the dv loop mirrors the table loop's excludeOwnTimelineBand).
// ---------------------------------------------------------------------------
describe("useCombinationOrchestrator — dv-bound timeline player self-exclusion (polish)", () => {
  const BAND: ActiveFilter = {
    column: "t", value: ["2024-01-01", "2024-01-02"], dataType: "datetime", operator: "between",
    sourceWidgetId: 7, addedAt: 3000,
  };
  const OTHER: ActiveFilter = { column: "status", value: "active", dataType: "string", sourceWidgetId: 3, addedAt: 4000 };
  function dvTimeline(playerControls?: boolean): WidgetDto {
    return {
      id: 7, dashboard_id: DASH_ID, title: "TL", type: "timeline", position: 0,
      config: { dynamicViewId: DV_ID, ...(playerControls === undefined ? {} : { playerControls }) },
      created_at: "2026-06-01T00:00:00Z", updated_at: "2026-06-01T00:00:00Z",
    };
  }
  function seed(filters: ActiveFilter[]) {
    act(() => {
      useFilterStore.setState((s) => ({ dvFilters: { ...s.dvFilters, [DV_ID]: filters }, filterVersion: s.filterVersion + 1 }));
    });
  }

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    useFilterCombinationStore.getState().reset();
    useFilterStore.setState({ filters: {}, dvFilters: {}, filterVersion: 0 });
    useDynamicViewStore.getState().reset();
    useAuthStore.setState({ maxCombinationViewsPerTable: 10, dvFilterScopeDisabled: false } as Parameters<typeof useAuthStore.setState>[0]);
    (materializeFilter as Mock).mockReset();
    (materializeFilter as Mock).mockResolvedValue({ viewName: "_kbi_combo_dv_v", expiresAt: 9_999_999_999 });
    (dropCombinationView as Mock).mockReset();
    (dropCombinationView as Mock).mockResolvedValue({});
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("OWNX-O1: Player controls ON → the dv combination excludes the timeline's own band", async () => {
    seedDvMaterialized(DV_ID);
    seed([BAND, OTHER]);
    renderHook(() => useCombinationOrchestrator(DASH_ID, [dvTimeline(true)], []));
    bumpFilterVersion();
    advanceDebounce();
    await waitFor(() => {
      expect(useFilterCombinationStore.getState().vizToHash["w:7"]).toBe(stableComboHash("dv", DV_ID, [OTHER]));
    });
  });

  it("OWNX-O2: Player controls ON with only its own band → NOFILTER (reads the raw dv)", async () => {
    seedDvMaterialized(DV_ID);
    seed([BAND]);
    renderHook(() => useCombinationOrchestrator(DASH_ID, [dvTimeline(true)], []));
    bumpFilterVersion();
    advanceDebounce();
    await act(async () => { await Promise.resolve(); });
    expect(useFilterCombinationStore.getState().vizToHash["w:7"]).toBeUndefined();
    expect(materializeFilter).not.toHaveBeenCalled();
  });

  it("OWNX-O3: Player controls OFF → unchanged (the band narrows the dv-bound timeline)", async () => {
    seedDvMaterialized(DV_ID);
    seed([BAND, OTHER]);
    renderHook(() => useCombinationOrchestrator(DASH_ID, [dvTimeline()], []));
    bumpFilterVersion();
    advanceDebounce();
    await waitFor(() => {
      expect(useFilterCombinationStore.getState().vizToHash["w:7"]).toBe(stableComboHash("dv", DV_ID, [BAND, OTHER]));
    });
  });
});
