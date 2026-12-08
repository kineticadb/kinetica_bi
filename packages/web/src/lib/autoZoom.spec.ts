/**
 * Phase 160 (ZOOM-V24-04/05): auto-zoom to the filtered data — pure decision rules.
 *
 * decideAutoZoom turns "settled view keys per visible layer" + "the last filter cause" into
 * "which layers to fit". classifyFilterChange / classifyShapeChange turn store diffs into a
 * cause. layerViewState reads the same stores as the tiles (real zustand stores here).
 */
import { describe, it, expect, beforeEach } from "vitest";
import type { DashboardLayerDto } from "../api/client";
import {
  AUTO_ZOOM_CAUSE_TTL_MS,
  classifyFilterChange,
  classifyShapeChange,
  decideAutoZoom,
  filterSignature,
  layerViewState,
} from "./autoZoom";
import { useFilterCombinationStore } from "../store/filterCombinationStore";
import { useDynamicViewStore } from "../store/dynamicViewStore";

const S = (key: string | null) => ({ pending: false, key });
const change = (at = 0) => ({ kind: "change" as const, at });

const layer = (overrides: Partial<DashboardLayerDto> = {}): DashboardLayerDto =>
  ({
    id: 1,
    dashboard_id: 1,
    table_id: 10,
    layer_type: "KineticaWms",
    position: 0,
    config: { spatialMode: "latlon", latColumn: "lat", lonColumn: "lon", visible: true },
    info_enabled: 1,
    info_columns: null,
    info_template: null,
    dynamic_view_id: null,
    cb_config: null,
    track_config: null,
    created_at: "",
    updated_at: "",
    ...overrides,
  }) as DashboardLayerDto;

const entry = (over: Record<string, unknown> = {}) => ({
  viewName: "v_combo",
  expiresAt: Date.now() + 600_000,
  materializing: false,
  materializeVersion: 3,
  refCount: 1,
  dashboardId: 1,
  sourceType: "table" as const,
  sourceId: 10,
  ...over,
});

describe("autoZoom decision rules (Phase 160)", () => {
  it("AZ-1: the first settle only records a baseline, never zooms", () => {
    const r = decideAutoZoom({ baseline: null, current: { 1: S("v#1") }, cause: change(0), now: 1 });
    expect(r.ready).toBe(true);
    expect(r.nextBaseline).toEqual({ 1: "v#1" });
    expect(r.zoomLayerIds).toEqual([]);
    expect(r.consumeCause).toBe(false);
  });

  it("AZ-2: a filter change that settled a new view on layer 1 zooms layer 1 and consumes the cause", () => {
    const r = decideAutoZoom({
      baseline: { 1: null, 2: null },
      current: { 1: S("v#1"), 2: S(null) },
      cause: change(0),
      now: 10,
    });
    expect(r.ready).toBe(true);
    expect(r.zoomLayerIds).toEqual([1]);
    expect(r.consumeCause).toBe(true);
    expect(r.nextBaseline).toEqual({ 1: "v#1", 2: null });
  });

  it("AZ-3: while any layer is still materializing nothing is decided and the cause is kept", () => {
    const baseline = { 1: null, 2: null };
    const r = decideAutoZoom({
      baseline,
      current: { 1: S("v#1"), 2: { pending: true, key: null } },
      cause: change(0),
      now: 10,
    });
    expect(r.ready).toBe(false);
    expect(r.nextBaseline).toBe(baseline);
    expect(r.zoomLayerIds).toEqual([]);
    expect(r.consumeCause).toBe(false);
  });

  it("AZ-4: a shape drawn on this map (own-shape) consumes the cause without zooming", () => {
    const r = decideAutoZoom({
      baseline: { 1: null },
      current: { 1: S("v#1") },
      cause: { kind: "own-shape", at: 0 },
      now: 10,
    });
    expect(r.zoomLayerIds).toEqual([]);
    expect(r.consumeCause).toBe(true);
  });

  it("AZ-5: a clear consumes the cause without zooming, even if a layer got a new view", () => {
    const r = decideAutoZoom({
      baseline: { 1: "a#1" },
      current: { 1: S("b#1") },
      cause: { kind: "clear", at: 0 },
      now: 10,
    });
    expect(r.zoomLayerIds).toEqual([]);
    expect(r.consumeCause).toBe(true);
  });

  it("AZ-6: a layer that became unfiltered (key -> null) is not a candidate", () => {
    const r = decideAutoZoom({ baseline: { 1: "v#1" }, current: { 1: S(null) }, cause: change(0), now: 10 });
    expect(r.zoomLayerIds).toEqual([]);
    expect(r.consumeCause).toBe(true);
    expect(r.nextBaseline).toEqual({ 1: null });
  });

  it("AZ-7: a view change with no cause (TTL refresh) never zooms but updates the baseline", () => {
    const r = decideAutoZoom({ baseline: { 1: "v#1" }, current: { 1: S("v#2") }, cause: null, now: 10 });
    expect(r.zoomLayerIds).toEqual([]);
    expect(r.consumeCause).toBe(false);
    expect(r.nextBaseline).toEqual({ 1: "v#2" });
  });

  it("AZ-8: a cause older than AUTO_ZOOM_CAUSE_TTL_MS is dropped without zooming", () => {
    const r = decideAutoZoom({
      baseline: { 1: null },
      current: { 1: S("v#1") },
      cause: change(0),
      now: AUTO_ZOOM_CAUSE_TTL_MS + 1,
    });
    expect(r.zoomLayerIds).toEqual([]);
    expect(r.consumeCause).toBe(true);
  });

  it("AZ-9: a valid cause with nothing changed yet waits (no zoom, cause kept)", () => {
    const r = decideAutoZoom({ baseline: { 1: null }, current: { 1: S(null) }, cause: change(0), now: 10 });
    expect(r.ready).toBe(true);
    expect(r.zoomLayerIds).toEqual([]);
    expect(r.consumeCause).toBe(false);
  });

  it("AZ-10: a newly visible layer is baselined, never a candidate", () => {
    const r = decideAutoZoom({
      baseline: { 1: null },
      current: { 1: S(null), 2: S("v#1") },
      cause: change(0),
      now: 10,
    });
    expect(r.zoomLayerIds).toEqual([]);
    expect(r.consumeCause).toBe(false);
    expect(r.nextBaseline).toEqual({ 1: null, 2: "v#1" });
  });

  it("AZ-11: classifyShapeChange tells own shapes, other maps' shapes and clears apart", () => {
    expect(classifyShapeChange([], [{ id: "a", drawnOnWidgetId: 7 }], 7)).toBe("own-shape");
    expect(classifyShapeChange([], [{ id: "a", drawnOnWidgetId: 7 }], 8)).toBe("change");
    expect(classifyShapeChange([], [{ id: "a" }], 7)).toBe("change");
    expect(classifyShapeChange([{ id: "a", drawnOnWidgetId: 7 }], [], 7)).toBe("clear");
    expect(
      classifyShapeChange(
        [{ id: "a", drawnOnWidgetId: 7 }, { id: "b", drawnOnWidgetId: 99 }],
        [{ id: "b", drawnOnWidgetId: 99 }],
        7,
      ),
    ).toBe("own-shape");
    expect(classifyShapeChange([{ id: "a" }], [{ id: "a" }], 7)).toBeNull();
  });

  it("AZ-12: classifyFilterChange over filterSignature: change, clear, mixed, dv lists, no-op", () => {
    const f = { column: "vendor", value: "A", dataType: "string", addedAt: 1 };
    const g = { column: "vendor", value: "B", dataType: "string", addedAt: 2 };
    const empty = filterSignature({}, {});
    const t1 = filterSignature({ 1: [f] }, {});
    expect(classifyFilterChange(empty, t1)).toBe("change");
    expect(classifyFilterChange(t1, filterSignature({ 1: [] }, {}))).toBe("clear");
    expect(classifyFilterChange(t1, empty)).toBe("clear");
    expect(
      classifyFilterChange(filterSignature({ 1: [f], 2: [f] }, {}), filterSignature({ 2: [g] }, {})),
    ).toBe("change");
    expect(classifyFilterChange(empty, filterSignature({}, { 5: [f] }))).toBe("change");
    expect(classifyFilterChange(filterSignature({}, { 5: [f] }), empty)).toBe("clear");
    expect(classifyFilterChange(t1, filterSignature({ 1: [f] }, {}))).toBeNull();
  });

  describe("AZ-13 layerViewState", () => {
    beforeEach(() => {
      useFilterCombinationStore.getState().reset();
      useDynamicViewStore.setState({ views: {} });
    });

    it("AZ-13: reads the combination / dv stores like the tiles do", () => {
      // no hash
      expect(layerViewState(layer())).toEqual({ pending: false, key: null });
      // NOFILTER hash
      useFilterCombinationStore.getState().setVizHash("l:1", "table:10:NOFILTER");
      expect(layerViewState(layer())).toEqual({ pending: false, key: null });
      // materializing entry
      useFilterCombinationStore.getState().setVizHash("l:1", "h1");
      useFilterCombinationStore.getState().setEntry("h1", entry({ materializing: true }));
      expect(layerViewState(layer()).pending).toBe(true);
      // settled entry
      useFilterCombinationStore.getState().setEntry("h1", entry());
      expect(layerViewState(layer())).toEqual({ pending: false, key: "v_combo#3" });
      // dv layer whose dv is pending
      useDynamicViewStore.setState({ views: { 5: { viewName: "dv5", status: "pending" } } });
      expect(layerViewState(layer({ id: 2, dynamic_view_id: 5 })).pending).toBe(true);
    });
  });
});
