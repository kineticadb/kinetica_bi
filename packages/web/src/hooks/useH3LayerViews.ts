/**
 * Phase 166 (H3 hexagon layer): keep each h3 layer on one map backed by a server-built H3 view.
 *
 * For every table-bound h3 layer the hook resolves
 *   source     = the filter view the layer reads today (resolveLayerViewName — the SAME view its
 *                WMS read-path would use; absent → the base table),
 *   resolution = the layer's fixed size, else auto from this map's published zoom + latitude,
 * and calls POST /api/h3/materialize whenever that request key changes (debounced; the map only
 * publishes its view on moveend, so this already waits for the zoom to settle). The previous view
 * stays on screen until the new one is ready (h3LayerStore.markPending keeps it). Every built view
 * is cached by key for the session and rebuilt shortly before its TTL runs out while the map is open.
 */
import { useEffect, useRef, useState } from "react";
import { transform } from "ol/proj";
import { materializeH3, type DashboardLayerDto, type H3MaterializeRequest } from "../api/client";
import { resolveLayerViewName } from "../lib/resolveLayerViewName";
import { h3RequestKey, isH3Layer, resolveH3Resolution } from "../lib/h3Layer";
import type { H3LayerConfig, MapWidgetConfig } from "../lib/wmsUrlBuilder";
import { useMapCurrentViewStore } from "../store/mapCurrentViewStore";
import { h3Slot, useH3LayerStore } from "../store/h3LayerStore";

const DEBOUNCE_MS = 250;
/** Rebuild a view this long before its TTL ends (server TTL is whole minutes, >= 1). */
const REFRESH_MARGIN_MS = 30_000;

/** A table-bound h3 layer (h3 on a dynamic view is out of scope — the form disables it). */
export function isH3TableLayer(layer: DashboardLayerDto): boolean {
  return isH3Layer(layer.config as Partial<MapWidgetConfig>) && layer.dynamic_view_id == null;
}

type Desired = { slot: string; key: string; req: H3MaterializeRequest };

function desiredRequests(
  widgetId: number,
  layers: DashboardLayerDto[],
  zoom: number | undefined,
  lat: number,
): Desired[] {
  const out: Desired[] = [];
  for (const layer of layers) {
    if (!isH3TableLayer(layer)) continue;
    const cfg = layer.config as Partial<MapWidgetConfig>;
    if (!cfg.lonColumn || !cfg.latColumn) continue;
    const h3: H3LayerConfig = cfg.h3 ?? { agg: "count", resolution: "auto" };
    if (h3.agg !== "count" && !h3.valueColumn) continue;
    // Auto size needs the map's zoom; wait for its first publish.
    if (zoom === undefined && typeof h3.resolution !== "number") continue;
    const src = resolveLayerViewName(layer);
    if (src.kind !== "view") continue;
    const resolution = resolveH3Resolution(h3, zoom ?? 0, lat);
    const req: H3MaterializeRequest = {
      tableId: layer.table_id,
      lonColumn: cfg.lonColumn,
      latColumn: cfg.latColumn,
      resolution,
      agg: h3.agg,
      ...(src.viewName ? { sourceViewName: src.viewName } : {}),
      ...(h3.agg !== "count" && h3.valueColumn ? { valueColumn: h3.valueColumn } : {}),
    };
    const key = h3RequestKey({
      tableId: layer.table_id,
      sourceViewName: src.viewName,
      sourceVersion: src.materializeVersion,
      resolution,
      agg: h3.agg,
      valueColumn: h3.valueColumn,
    });
    out.push({ slot: h3Slot(widgetId, layer.id), key, req });
  }
  return out;
}

/**
 * `layers` = this map's included layers. `sourceKey` = the map's combination-view dep key; it only
 * forces a re-evaluation when a layer's filter view changes.
 */
export function useH3LayerViews(widgetId: number, layers: DashboardLayerDto[], sourceKey: string): void {
  const view = useMapCurrentViewStore((s) => s.views[widgetId]);
  const zoom = view?.zoom;
  let lat = 0;
  if (view?.center) {
    try {
      lat = (transform(view.center, "EPSG:3857", "EPSG:4326") as number[])[1] ?? 0;
    } catch {
      lat = 0;
    }
  }
  const [refreshNonce, setRefreshNonce] = useState(0);

  const desired = desiredRequests(widgetId, layers, zoom, lat);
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
      useH3LayerStore.getState().clearWidget(widgetId);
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
        const store = useH3LayerStore.getState();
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
        materializeH3(d.req, ac.signal)
          .then((resp) => {
            if (!mountedRef.current || ac.signal.aborted) return;
            useH3LayerStore.getState().setReady(d.slot, d.key, resp);
            scheduleRefresh(d.slot, resp.expiresAt);
          })
          .catch((err: unknown) => {
            if (!mountedRef.current || ac.signal.aborted) return;
            useH3LayerStore.getState().setError(d.slot, d.key, (err as Error)?.message ?? "Failed to build hexagons");
          })
          .finally(() => {
            if (inflightRef.current.get(d.slot)?.ac === ac) inflightRef.current.delete(d.slot);
          });
      }
    }, DEBOUNCE_MS);
    return () => clearTimeout(timer);
    // sourceKey: a filter-view change re-runs this even when desiredKey's string is unchanged
    // (resolveLayerViewName is read imperatively above).
  }, [desiredKey, refreshNonce, sourceKey]);
}
