/**
 * v1.7 Phase 42 Plan 02 (WIDGET-V17-01..05): Standalone Legend widget renderer.
 *
 * Mirrors the chosen map widget's <LayersLegendPanel> content as a dashboard tile.
 * Reads bound map widget via DashboardContext (LegendRenderer is INSIDE the
 * DashboardContextProvider, unlike LegendConfigPanel which is in WidgetConfigModal).
 *
 * Subscription discipline:
 *   - legendKey primitive selector (PITFALL S-02) — mirrors MapChartRenderer:533-540 verbatim
 *   - useDashboardLayersStore.getState().layers read IMPERATIVELY inside useMemo body
 *   - eslint-disable-next-line react-hooks/exhaustive-deps because legendKey is the reactive trigger
 *
 * Orphan state (single UI for all three triggers):
 *   1. widget.config.sourceMapWidgetId === undefined
 *   2. widgets.find(w => w.id === sourceMapWidgetId) === undefined (bound widget deleted)
 *   3. found widget but type !== "map" (defensive — picker filters but operator overrides possible)
 *
 * Live updates: store.updateLayer mutation → legendKey changes → useMemo recomputes
 * → <LayersLegendPanel> receives new layers prop → re-renders with updated CB swatches.
 */

import { useMemo } from "react";
import { LayersLegendPanel } from "../LayersLegendPanel";
import type { DvLayerStatus, ResolvedLegendLayer } from "../LayersLegendPanel";
import { resolveLegendLayers } from "../../lib/resolveLegendLayers";
import { applyLayerOverrides } from "../../lib/applyLayerOverrides";
import { useEffectiveLayers } from "../../hooks/useEffectiveLayers";
import { useWidgetActionStore } from "../../store/widgetActionStore";
import { useDynamicViewStore } from "../../store/dynamicViewStore";
import { useMapCurrentViewStore } from "../../store/mapCurrentViewStore";
import { useDashboardContext } from "../DashboardContext";
import { useLayerVisibilityToggle } from "../../hooks/useLayerVisibilityToggle";
import { useRuntimeLegendKey, withRuntimeLegend } from "../../hooks/useRuntimeLegend";
import type { WidgetDto } from "../../api/client";

type Props = {
  widget: WidgetDto;
  onConfigureWidget?: (widget: WidgetDto) => void;
};

export default function LegendRenderer({
  widget,
  onConfigureWidget,
}: Props): JSX.Element {
  const { widgets } = useDashboardContext();
  const sourceMapWidgetId = widget.config.sourceMapWidgetId as
    | number
    | undefined;

  // Phase 118 (ZLGND-V123-06): the BOUND map's live zoom, read from the store the map publishes
  // into (keyed by widget.id). Primitive `number | undefined` selector per this file's documented
  // subscription discipline — never a whole-object selector, which would re-render this tile on
  // unrelated store writes.
  //
  // `undefined` here is the FOURTH state and it needs no UI of its own: the binding is valid
  // (isOrphan stays false) but that map is not currently mounted. This store (imported above)
  // has no code path that leaves a stale entry — clear() deletes on unmount, reset() wipes on
  // dashboard-switch and logout — so undefined always means "genuinely unknown", never
  // "possibly outdated".
  // Passing it straight through to resolveLegendLayers makes this degrade through the SAME path as
  // "no range configured": zoomActive stays undefined and the panel renders exactly as it does
  // today. Do NOT add a "zoom unavailable" banner or fold this into the orphan UI — the locked
  // decision is explicitly to show nothing new.
  const currentZoom = useMapCurrentViewStore((s) =>
    sourceMapWidgetId === undefined ? undefined : s.views[sourceMapWidgetId]?.zoom,
  );

  // v1.14 fix: read OVERLAY-MERGED layers, exactly like MapChartRenderer.effectiveLayers.
  // Previously this read the raw store via a primitive legendKey and IGNORED the v1.11
  // action-engine layerOverrides — so a control/radio overlay that set a layer's
  // renderMode/cb_config rendered on the map + in-map legend but showed "No breaks
  // configured" here (legend out of sync with the map). Both paths now merge via the
  // shared applyLayerOverrides helper so they can't drift.
  const allLayers = useEffectiveLayers();
  const layerOverrides = useWidgetActionStore((s) => s.layerOverrides);
  const effectiveLayers = useMemo(
    () => applyLayerOverrides(allLayers, layerOverrides),
    [allLayers, layerOverrides],
  );

  // Eye-toggle handler — flips config.visible (optimistic store update + PATCH).
  // The store change bumps legendKey above, recomputing resolvedLegendLayers.
  const toggleLayerVisible = useLayerVisibilityToggle();

  // Resolve bound map widget (single lookup; reused for orphan detection AND happy-path config read)
  const boundWidget =
    sourceMapWidgetId !== undefined
      ? widgets.find((w) => w.id === sourceMapWidgetId)
      : undefined;
  const isMapWidget = boundWidget?.type === "map";

  // Orphan state: ANY of the three triggers
  const isOrphan =
    sourceMapWidgetId === undefined || boundWidget === undefined || !isMapWidget;

  // Compute resolvedLegendLayers ONLY when not orphaned. Note: useMemo MUST be called
  // unconditionally (React hooks rule), so we compute it before the orphan branch.
  const includedLayerIds =
    isMapWidget && boundWidget
      ? (boundWidget.config.includedLayerIds as number[] | undefined)
      : undefined;

  // Phase 44 follow-up: dv-status re-render trigger. Mirrors MapChartRenderer's
  // enrichment so the standalone Legend widget shows the same inline status
  // badges ("Over threshold" / "Materializing…" / "Error" / "Not materialized")
  // as the in-map panel for dv-bound layers that aren't currently rendering.
  // dynamicViewVersion ticks on every dv-store mutation — cheap & exhaustive.
  const dynamicViewVersion = useDynamicViewStore((s) => s.dynamicViewVersion);
  // h3 / boundaries layers: their classes are the BOUND map's runtime views (re-render trigger).
  const runtimeLegendKey = useRuntimeLegendKey(isMapWidget ? sourceMapWidgetId : undefined, effectiveLayers);

  const resolvedLegendLayers = useMemo<ResolvedLegendLayer[]>(() => {
    if (isOrphan) return [];
    const base = resolveLegendLayers(effectiveLayers, includedLayerIds, currentZoom);
    // Enrich each entry with dv-materialization status (read imperatively from the store).
    // dynamicViewVersion above is the reactive trigger that fires this useMemo.
    const dvViews = useDynamicViewStore.getState().views;
    return base.map((entry) => {
      const dvId = entry.layer.dynamic_view_id;
      if (dvId === null || dvId === undefined) return withRuntimeLegend(entry, sourceMapWidgetId!); // base-table layer — no status
      const dvEntry = dvViews[dvId];
      const dvStatus: DvLayerStatus = dvEntry ? dvEntry.status : "absent";
      return { ...entry, dvStatus, dvReason: dvEntry?.reason };
    });
    // effectiveLayers is the (overlay-merged) read-trigger; includedLayerIds is the filter
    // trigger; dynamicViewVersion is the dv-state re-render trigger; isOrphan gates render.
    // Phase 118: the live zoom is now a recomputation trigger, so zoom-activity updates live.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveLayers, includedLayerIds, isOrphan, dynamicViewVersion, currentZoom, runtimeLegendKey]);

  if (isOrphan) {
    return (
      <div className="legend-widget-orphan" role="status">
        <div className="legend-widget-orphan-message">
          Source map widget not found. Reconfigure the legend.
        </div>
        {onConfigureWidget && (
          <button
            type="button"
            className="legend-widget-orphan-reconfigure"
            onClick={() => onConfigureWidget(widget)}
          >
            Reconfigure
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="legend-widget-body">
      <LayersLegendPanel
        layers={resolvedLegendLayers}
        corner="top-right"
        collapsed={false}
        onToggleCollapse={() => {}}
        showChevron={false}
        onToggleVisible={toggleLayerVisible}
      />
    </div>
  );
}
