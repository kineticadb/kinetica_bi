/**
 * Runtime legend classes for h3 (166) and boundaries (167) layers, shared by the in-map legend
 * (MapChartRenderer) and the standalone Legend widget (LegendRenderer).
 *
 * Their classes are computed by the server per (map widget, layer) and live in the h3 / boundary
 * stores, not in layer.cb_config. Without this the Legend widget never saw them and showed
 * "Building hexagons…" / "Building boundaries…" forever.
 */
import type { DashboardLayerDto } from "../api/client";
import type { ResolvedLegendLayer } from "../components/LayersLegendPanel";
import { h3CbConfig, h3ValueLabel } from "../lib/h3Layer";
import { boundaryCbConfig, boundaryValueLabel } from "../lib/boundaryLayer";
import type { MapWidgetConfig } from "../lib/wmsUrlBuilder";
import { useH3LayerStore, h3Slot } from "../store/h3LayerStore";
import { useBoundaryLayerStore, boundarySlot } from "../store/boundaryLayerStore";
import { isH3TableLayer } from "./useH3LayerViews";
import { isBoundaryTableLayer } from "./useBoundaryLayerViews";

/** The entry with its runtime classes (cb_config) + value label; other layers come back unchanged. */
export function withRuntimeLegend<E extends ResolvedLegendLayer>(entry: E, mapWidgetId: number): E {
  if (isH3TableLayer(entry.layer)) {
    const h3cfg = (entry.layer.config as Partial<MapWidgetConfig>).h3 ?? { agg: "count" as const, resolution: "auto" as const };
    const slot = useH3LayerStore.getState().slots[h3Slot(mapWidgetId, entry.layer.id)];
    const cb = slot && slot.viewName ? JSON.stringify(h3CbConfig(slot)) : null;
    return { ...entry, layer: { ...entry.layer, cb_config: cb }, h3Label: h3ValueLabel(h3cfg) };
  }
  // Outlines-only boundaries layers get an empty label (legend shows just the layer name).
  if (isBoundaryTableLayer(entry.layer)) {
    const bcfg = (entry.layer.config as Partial<MapWidgetConfig>).boundary;
    const slot = useBoundaryLayerStore.getState().slots[boundarySlot(mapWidgetId, entry.layer.id)];
    const cb =
      slot && slot.viewName && slot.hasValue
        ? JSON.stringify(boundaryCbConfig({ ...slot, integerValues: bcfg?.points?.agg === "count" }))
        : null;
    return { ...entry, layer: { ...entry.layer, cb_config: cb }, boundaryLabel: boundaryValueLabel(bcfg) };
  }
  return entry;
}

/** Primitive re-render key: changes when any runtime layer's view or classes change on that map. */
export function useRuntimeLegendKey(mapWidgetId: number | undefined, layers: readonly DashboardLayerDto[]): string {
  const h3 = useH3LayerStore((s) =>
    mapWidgetId === undefined
      ? ""
      : layers
          .filter(isH3TableLayer)
          .map((l) => {
            const e = s.slots[h3Slot(mapWidgetId, l.id)];
            return `${l.id}:${e?.viewName ?? ""}:${e?.version ?? 0}`;
          })
          .join("|"),
  );
  const bnd = useBoundaryLayerStore((s) =>
    mapWidgetId === undefined
      ? ""
      : layers
          .filter(isBoundaryTableLayer)
          .map((l) => {
            const e = s.slots[boundarySlot(mapWidgetId, l.id)];
            return `${l.id}:${e?.viewName ?? ""}:${e?.version ?? 0}`;
          })
          .join("|"),
  );
  return `${h3}#${bnd}`;
}
