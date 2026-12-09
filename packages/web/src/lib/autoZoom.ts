/**
 * Phase 160 (ZOOM-V24-04/05): "Zoom to the filtered data when filters change" — decision rules.
 *
 * Pure except `layerViewState`, which reads the stores via getState() exactly like
 * resolveLayerViewName (the same source of truth as the tiles).
 *
 * | Rule | Behaviour |
 * |---|---|
 * | Changed layer | A visible layer whose settled view key (`viewName#materializeVersion`, or null) differs from the last settled key |
 * | Settle | Nothing is decided while any visible layer is materializing (table / dv combo `materializing`, dv store `pending`) |
 * | First settle | Only records the baseline — mounting / opening a dashboard never zooms |
 * | Became unfiltered | Key -> null is never a candidate (removing the last filter widens to the whole table) |
 * | Cause | Set by a filter change ("change", or "clear" when every changed list is now empty) or a shape change ("own-shape" when every added/removed shape was drawn on this map, "clear" when no shapes remain, else "change"). Last cause wins |
 * | Consume | The first settled decision with changed layers consumes the cause; only "change" zooms |
 * | No cause | A view change with no cause (TTL refresh) never zooms |
 * | Expiry | A cause older than AUTO_ZOOM_CAUSE_TTL_MS is dropped |
 */
import type { DashboardLayerDto } from "../api/client";
import { useFilterCombinationStore } from "../store/filterCombinationStore";
import { useDynamicViewStore } from "../store/dynamicViewStore";
import { NOFILTER_SENTINEL } from "./stableComboHash";
import { resolveLayerViewName } from "./resolveLayerViewName";

export const AUTO_ZOOM_CAUSE_TTL_MS = 60_000;

export type AutoZoomCauseKind = "change" | "own-shape" | "clear";
export type AutoZoomCause = { kind: AutoZoomCauseKind; at: number };
export type LayerViewState = { pending: boolean; key: string | null };

function viewKey(viewName: string | undefined, materializeVersion: number | undefined): string | null {
  return viewName ? `${viewName}#${materializeVersion ?? 0}` : null;
}

export function layerViewState(layer: DashboardLayerDto): LayerViewState {
  const combo = useFilterCombinationStore.getState();
  const hash = combo.vizToHash[`l:${layer.id}`];
  const entry = hash && !hash.endsWith(`:${NOFILTER_SENTINEL}`) ? combo.registry[hash] : undefined;

  if (layer.dynamic_view_id != null) {
    if (entry?.materializing) return { pending: true, key: null };
    if (useDynamicViewStore.getState().views[layer.dynamic_view_id]?.status === "pending") {
      return { pending: true, key: null };
    }
    const r = resolveLayerViewName(layer);
    if (r.kind === "skip-dv-not-materialized") return { pending: false, key: null };
    return { pending: false, key: viewKey(r.viewName, r.materializeVersion) };
  }

  if (!entry) return { pending: false, key: null };
  if (entry.materializing) return { pending: true, key: null };
  const r = resolveLayerViewName(layer);
  if (r.kind === "skip-dv-not-materialized") return { pending: false, key: null };
  return { pending: false, key: viewKey(r.viewName, r.materializeVersion) };
}

/** "t:<tableId>" / "dv:<dvId>" -> JSON of the filter list ("" when empty). */
export function filterSignature(
  filters: Record<number, unknown[]>,
  dvFilters: Record<number, unknown[]>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [id, list] of Object.entries(filters ?? {})) {
    out[`t:${id}`] = list && list.length ? JSON.stringify(list) : "";
  }
  for (const [id, list] of Object.entries(dvFilters ?? {})) {
    out[`dv:${id}`] = list && list.length ? JSON.stringify(list) : "";
  }
  return out;
}

export function classifyFilterChange(
  prev: Record<string, string>,
  next: Record<string, string>,
): AutoZoomCauseKind | null {
  const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
  let differs = false;
  let allEmpty = true;
  for (const k of keys) {
    const a = prev[k] ?? "";
    const b = next[k] ?? "";
    if (a === b) continue;
    differs = true;
    if (b !== "") allEmpty = false;
  }
  if (!differs) return null;
  return allEmpty ? "clear" : "change";
}

export type ShapeRef = { id: string; drawnOnWidgetId?: number };

export function classifyShapeChange(
  prev: ShapeRef[],
  next: ShapeRef[],
  widgetId: number,
): AutoZoomCauseKind | null {
  const prevIds = new Set(prev.map((s) => s.id));
  const nextIds = new Set(next.map((s) => s.id));
  const added = next.filter((s) => !prevIds.has(s.id));
  const removed = prev.filter((s) => !nextIds.has(s.id));
  if (added.length === 0 && removed.length === 0) return null;
  if (next.length === 0) return "clear";
  return [...added, ...removed].every((s) => s.drawnOnWidgetId === widgetId) ? "own-shape" : "change";
}

export function decideAutoZoom(a: {
  baseline: Record<number, string | null> | null;
  current: Record<number, LayerViewState>;
  cause: AutoZoomCause | null;
  now: number;
}): {
  ready: boolean;
  nextBaseline: Record<number, string | null> | null;
  zoomLayerIds: number[];
  consumeCause: boolean;
} {
  const ids = Object.keys(a.current).map(Number);
  if (ids.some((id) => a.current[id].pending)) {
    return { ready: false, nextBaseline: a.baseline, zoomLayerIds: [], consumeCause: false };
  }
  const nextBaseline: Record<number, string | null> = {};
  for (const id of ids) nextBaseline[id] = a.current[id].key;

  if (a.baseline === null) {
    return { ready: true, nextBaseline, zoomLayerIds: [], consumeCause: false };
  }
  const baseline = a.baseline;
  const changed = ids.filter((id) => id in baseline && baseline[id] !== a.current[id].key);
  const candidates = changed.filter((id) => a.current[id].key !== null);

  if (a.cause === null) {
    return { ready: true, nextBaseline, zoomLayerIds: [], consumeCause: false };
  }
  if (a.now - a.cause.at > AUTO_ZOOM_CAUSE_TTL_MS) {
    return { ready: true, nextBaseline, zoomLayerIds: [], consumeCause: true };
  }
  if (changed.length === 0) {
    return { ready: true, nextBaseline, zoomLayerIds: [], consumeCause: false };
  }
  return {
    ready: true,
    nextBaseline,
    zoomLayerIds: a.cause.kind === "change" ? candidates : [],
    consumeCause: true,
  };
}
