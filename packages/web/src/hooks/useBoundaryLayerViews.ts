/**
 * Phase 167 (boundaries layer): keep each boundaries layer on one map backed by a server-built boundary view.
 *
 * For every table-bound boundaries layer the hook resolves
 *   polygons = the layer's own registered table (server resolves it from tableId),
 *   points   = (optional) the points table's filter view for THIS layer — the orchestrator binds it under
 *              vizKey `bp:<layerId>` (dashboard filters for that table, layer filter scope, minus the
 *              layer's own polygon picks); no binding → the base points table,
 * and calls POST /api/boundary/materialize whenever that request key changes (debounced). The previous view
 * stays on screen until the new one is ready; built views are cached by key for the session and rebuilt
 * shortly before their TTL ends while the map is open. Same lifecycle as useH3LayerViews (Phase 166).
 */
import { useEffect, useRef, useState } from "react";
import { materializeBoundary, type BoundaryMaterializeRequest, type DashboardLayerDto } from "../api/client";
import { boundaryHasPoints, boundaryPointsVizKey, boundaryRequestKey, isBoundaryLayer } from "../lib/boundaryLayer";
import type { MapWidgetConfig } from "../lib/wmsUrlBuilder";
import { NOFILTER_SENTINEL } from "../lib/stableComboHash";
import { isViewExpired } from "../lib/viewExpiry";
import { useFilterCombinationStore } from "../store/filterCombinationStore";
import { boundarySlot, useBoundaryLayerStore } from "../store/boundaryLayerStore";

const DEBOUNCE_MS = 250;
/** Rebuild a view this long before its TTL ends (server TTL is whole minutes, >= 1). */
const REFRESH_MARGIN_MS = 30_000;

/** A table-bound, configured boundaries layer (dynamic-view-backed boundaries are out of scope). */
export function isBoundaryTableLayer(layer: DashboardLayerDto): boolean {
  const cfg = layer.config as Partial<MapWidgetConfig>;
  return isBoundaryLayer(cfg) && layer.dynamic_view_id == null && !!cfg.wktColumn && !!cfg.boundary?.keyColumn;
}

export type BoundaryPointsSource =
  | { kind: "wait" }
  | { kind: "view"; viewName: string | undefined; materializeVersion: number | undefined };

/**
 * The points source of a boundaries layer: its `bp:<id>` combination view when one is bound (wait while
 * that view has no name yet), else the base points table (viewName undefined).
 */
export function resolveBoundaryPointsSource(layerId: number): BoundaryPointsSource {
  const state = useFilterCombinationStore.getState();
  const hash = state.vizToHash[boundaryPointsVizKey(layerId)];
  if (!hash || hash.endsWith(`:${NOFILTER_SENTINEL}`)) return { kind: "view", viewName: undefined, materializeVersion: undefined };
  const entry = state.registry[hash];
  if (entry && entry.viewName && !isViewExpired(entry)) {
    return { kind: "view", viewName: entry.viewName, materializeVersion: entry.materializeVersion };
  }
  return { kind: "wait" };
}

type Desired = { slot: string; key: string; req: BoundaryMaterializeRequest };

function desiredRequests(widgetId: number, layers: DashboardLayerDto[]): Desired[] {
  const out: Desired[] = [];
  for (const layer of layers) {
    if (!isBoundaryTableLayer(layer)) continue;
    const cfg = layer.config as Partial<MapWidgetConfig>;
    const b = cfg.boundary!;
    const labelColumn = b.labelColumn || undefined;
    let req: BoundaryMaterializeRequest = {
      tableId: layer.table_id,
      wktColumn: cfg.wktColumn!,
      keyColumn: b.keyColumn,
      ...(labelColumn ? { labelColumn } : {}),
    };
    let sourceViewName: string | undefined;
    let sourceVersion: number | undefined;
    const points = boundaryHasPoints(b) ? b.points! : undefined;
    if (points) {
      const src = resolveBoundaryPointsSource(layer.id);
      if (src.kind === "wait") continue;
      sourceViewName = src.viewName;
      sourceVersion = src.materializeVersion;
      req = {
        ...req,
        points: {
          tableId: points.tableId,
          lonColumn: points.lonColumn,
          latColumn: points.latColumn,
          agg: points.agg,
          ...(points.agg !== "count" && points.valueColumn ? { valueColumn: points.valueColumn } : {}),
          ...(sourceViewName ? { sourceViewName } : {}),
        },
      };
    }
    const key = boundaryRequestKey({
      tableId: layer.table_id,
      wktColumn: cfg.wktColumn!,
      keyColumn: b.keyColumn,
      labelColumn,
      points,
      sourceViewName,
      sourceVersion,
    });
    out.push({ slot: boundarySlot(widgetId, layer.id), key, req });
  }
  return out;
}

/**
 * `layers` = this map's included layers. `sourceKey` = a dep key over the layers' `bp:<id>` combination
 * entries; it forces a re-evaluation when a points source view changes.
 */
export function useBoundaryLayerViews(widgetId: number, layers: DashboardLayerDto[], sourceKey: string): void {
  const [refreshNonce, setRefreshNonce] = useState(0);

  const desired = desiredRequests(widgetId, layers);
  const desiredKey = desired.map((d) => `${d.slot}=${d.key}`).join("|");
  const desiredRef = useRef<Desired[]>(desired);
  desiredRef.current = desired;

  const inflightRef = useRef(new Map<string, { key: string; ac: AbortController }>());
  const refreshTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    const inflight = inflightRef.current;
    const timers = refreshTimersRef.current;
    return () => {
      mountedRef.current = false;
      for (const { ac } of inflight.values()) ac.abort();
      inflight.clear();
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
      useBoundaryLayerStore.getState().clearWidget(widgetId);
    };
  }, [widgetId]);

  useEffect(() => {
    if (desiredKey === "") return;
    const timer = setTimeout(() => {
      if (!mountedRef.current) return;
      const scheduleRefresh = (slot: string, expiresAt: number) => {
        const prev = refreshTimersRef.current.get(slot);
        if (prev) clearTimeout(prev);
        refreshTimersRef.current.set(
          slot,
          setTimeout(() => {
            refreshTimersRef.current.delete(slot);
            if (mountedRef.current) setRefreshNonce((n) => n + 1);
          }, Math.max(1_000, expiresAt - REFRESH_MARGIN_MS - Date.now())),
        );
      };

      for (const d of desiredRef.current) {
        const store = useBoundaryLayerStore.getState();
        const slot = store.slots[d.slot];
        const cached = store.cache[d.key];
        const fresh = cached !== undefined && cached.expiresAt - REFRESH_MARGIN_MS > Date.now();
        if (fresh) {
          if (slot?.key !== d.key || slot.status !== "ready" || slot.viewName !== cached.viewName) {
            inflightRef.current.get(d.slot)?.ac.abort();
            inflightRef.current.delete(d.slot);
            store.markPending(d.slot, d.key);
            store.setReady(d.slot, d.key, cached);
            scheduleRefresh(d.slot, cached.expiresAt);
          } else if (!refreshTimersRef.current.has(d.slot)) {
            scheduleRefresh(d.slot, cached.expiresAt);
          }
          continue;
        }
        const running = inflightRef.current.get(d.slot);
        if (running && running.key === d.key) continue;
        running?.ac.abort();
        const ac = new AbortController();
        inflightRef.current.set(d.slot, { key: d.key, ac });
        store.markPending(d.slot, d.key);
        materializeBoundary(d.req, ac.signal)
          .then((resp) => {
            if (!mountedRef.current || ac.signal.aborted) return;
            useBoundaryLayerStore.getState().setReady(d.slot, d.key, resp);
            scheduleRefresh(d.slot, resp.expiresAt);
          })
          .catch((err: unknown) => {
            if (!mountedRef.current || ac.signal.aborted) return;
            useBoundaryLayerStore.getState().setError(d.slot, d.key, (err as Error)?.message ?? "Failed to build boundaries");
          })
          .finally(() => {
            if (inflightRef.current.get(d.slot)?.ac === ac) inflightRef.current.delete(d.slot);
          });
      }
    }, DEBOUNCE_MS);
    return () => clearTimeout(timer);
    // sourceKey: a points-source change re-runs this even when desiredKey's string is unchanged.
  }, [desiredKey, refreshNonce, sourceKey]);
}
