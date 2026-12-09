/**
 * Phase 160 (ZOOM-V24-04/05): when the per-map setting is on, turn a settled filter change into
 * ONE fit to the union of the filtered extents of the visible layers whose view changed.
 *
 * - Causes come from filterStore (filterVersion) and spatialFilterStore (shape ids + who drew
 *   them); the first render only records signatures, so mounting never records a cause.
 * - The decision (lib/autoZoom.decideAutoZoom) waits until no visible layer is materializing;
 *   the first settle is only a baseline, so opening a dashboard never zooms.
 * - Extents come from POST /api/map/layer-extent (the same FROM view as the tiles, via
 *   buildLayerExtentRequest). No rows / errors are silent. A newer decision or unmount aborts
 *   the in-flight requests, so a stale answer never moves the map.
 * - `viewsKey` is the renderer's primitive combo / dv key: the re-run trigger when a view settles.
 *   `zoomTo` is held in a ref so a new callback identity never re-runs the decision.
 */
import { useEffect, useRef } from "react";
import type { LonLatBounds } from "@kinetica-bi/shared";
import { layerExtent, type DashboardLayerDto } from "../api/client";
import { useFilterStore } from "../store/filterStore";
import { useSpatialFilterStore } from "../store/spatialFilterStore";
import {
  classifyFilterChange,
  classifyShapeChange,
  decideAutoZoom,
  filterSignature,
  layerViewState,
  type AutoZoomCause,
  type LayerViewState,
  type ShapeRef,
} from "../lib/autoZoom";
import { buildLayerExtentRequest, unionBounds } from "../lib/zoomToLayer";

function currentFilterSignature(): Record<string, string> {
  const s = useFilterStore.getState() as {
    filters?: Record<number, unknown[]>;
    dvFilters?: Record<number, unknown[]>;
  };
  return filterSignature(s.filters ?? {}, s.dvFilters ?? {});
}

function currentShapeRefs(): ShapeRef[] {
  return useSpatialFilterStore
    .getState()
    .shapes.map((sh) => ({ id: sh.id, drawnOnWidgetId: sh.drawnOnWidgetId }));
}

export function useAutoZoomOnFilterChange(a: {
  enabled: boolean;
  widgetId: number;
  layers: DashboardLayerDto[];
  viewsKey: string;
  zoomTo: (b: LonLatBounds) => void;
}): void {
  const { enabled, widgetId, layers, viewsKey } = a;

  // PITFALL S-02: primitive selectors only.
  const filterVersion = useFilterStore((s) => s.filterVersion);
  const shapesKey = useSpatialFilterStore((s) =>
    s.shapes.map((sh) => `${sh.id}@${sh.drawnOnWidgetId ?? ""}`).join("|"),
  );

  const zoomToRef = useRef(a.zoomTo);
  zoomToRef.current = a.zoomTo;

  const baselineRef = useRef<Record<number, string | null> | null>(null);
  const causeRef = useRef<AutoZoomCause | null>(null);
  const prevFilterSigRef = useRef<Record<string, string> | null>(null);
  const prevShapesRef = useRef<ShapeRef[] | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  // Filter cause. The first run only records the signature (mount is not a change).
  useEffect(() => {
    const next = currentFilterSignature();
    const prev = prevFilterSigRef.current;
    prevFilterSigRef.current = next;
    if (prev === null) return;
    const kind = classifyFilterChange(prev, next);
    if (kind) causeRef.current = { kind, at: Date.now() };
  }, [filterVersion]);

  // Shape cause. The first run only records the shape refs.
  useEffect(() => {
    const next = currentShapeRefs();
    const prev = prevShapesRef.current;
    prevShapesRef.current = next;
    if (prev === null) return;
    const kind = classifyShapeChange(prev, next, widgetId);
    if (kind) causeRef.current = { kind, at: Date.now() };
  }, [shapesKey, widgetId]);

  // Decision: runs after the cause effects of the same commit.
  useEffect(() => {
    if (!enabled) {
      baselineRef.current = null;
      causeRef.current = null;
      abortRef.current?.abort();
      abortRef.current = null;
      return;
    }
    const current: Record<number, LayerViewState> = {};
    for (const l of layers) current[l.id] = layerViewState(l);
    const d = decideAutoZoom({
      baseline: baselineRef.current,
      current,
      cause: causeRef.current,
      now: Date.now(),
    });
    baselineRef.current = d.nextBaseline;
    if (d.consumeCause) causeRef.current = null;
    if (d.zoomLayerIds.length === 0) return;

    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    const byId = new Map(layers.map((l) => [l.id, l]));
    void Promise.allSettled(
      d.zoomLayerIds.map((id) => {
        const layer = byId.get(id);
        const req = layer ? buildLayerExtentRequest(layer) : null;
        return req ? layerExtent(req, ac.signal) : Promise.resolve(null);
      }),
    ).then((results) => {
      if (ac.signal.aborted) return;
      if (abortRef.current === ac) abortRef.current = null;
      const u = unionBounds(results.map((r) => (r.status === "fulfilled" ? r.value?.bounds : null)));
      if (u) zoomToRef.current(u);
    });
  }, [enabled, viewsKey, filterVersion, shapesKey, layers]);

  // Unmount: abort the in-flight extent requests.
  useEffect(
    () => () => {
      abortRef.current?.abort();
      abortRef.current = null;
    },
    [],
  );
}
