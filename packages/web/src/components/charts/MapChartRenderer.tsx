/**
 * Phase 12: MapChartRenderer — N-layer ImageWMS stack, per-layer filter subscription,
 * old-config reconfigure overlay, empty-state overlay, basemap swap.
 *
 * PITFALL M-01 lock: `map.setTarget(undefined); map.dispose()` in cleanup; mapRef guard
 *   prevents React 18 StrictMode's double-invoke from constructing two Map instances.
 * PITFALL M-02 lock: filter changes call `source.updateParams()` per layer — NEVER rebuild the Map.
 *   `_v=filterVersion` is always included as a cache-buster (per layer).
 * PITFALL M-03 lock: OL View is locked to `EPSG:3857`; ImageWMS request includes `SRS=EPSG:3857`.
 * PITFALL S-02 lock: `filterVersion` (primitive) is the useEffect dep — NEVER the array reference.
 *   eslint-disable comment for table filter deps is intentional: filterVersion always advances on mutation.
 * PITFALL C-02 lock: per-layer filter subscription reads `filters[layer.table_id]` — NEVER `s.filters` whole.
 * AP-3 lock (carry-forward, type-enforced via Phase 16 wmsUrlBuilder signature change):
 *   server-side WHERE only. The buildWmsParams arg list NO LONGER accepts whereClause.
 *   Phase 16 (MAP-V13-01..06) replaces the LAYERS param wholesale with the LAYERS-swap:
 *   LAYERS=<viewName> when filtered, LAYERS=<schema.table> otherwise. _v cache-buster
 *   renamed to _mv (materialize version) and made conditional on viewName presence.
 * AP-1 lock: filter state lives ONLY in useFilterStore — no useState shadow copies.
 * Phase 11-10: switched from TileWMS + TileLayer to ImageWMS + ImageLayer for single-image rendering.
 *   Kinetica WMS renders better as a single image (no tile-seam artifacts).
 * Phase 12-02: bboxHelper import removed; auto-fit-on-mount (Effect 5) + zoom-to-data button removed.
 * Phase 12-05: HARD CUTOVER — N-layer stack driven by useDashboardLayersStore + widget.config.includedLayerIds.
 *   Old-config Phase 11 widgets (spatialMode set, includedLayerIds absent) render the reconfigure overlay.
 *   Per-layer filter subscription key MUST use top-level `layer.table_id` (DashboardLayerDto column),
 *   Per-layer filter subscription key MUST use top-level `layer.table_id` — the DashboardLayerDto field
 *   (a SQLite column on dashboard_layers). The config field for tableId is always undefined in Phase 12.
 */

import { useRef, useEffect, useState, useCallback, useMemo } from "react";
import type { CSSProperties } from "react";
import OlMap from "ol/Map";
import OlView from "ol/View";
import TileLayer from "ol/layer/Tile";
import ImageLayer from "ol/layer/Image";
import OSM from "ol/source/OSM";
import XYZ from "ol/source/XYZ";
import ImageWMS from "ol/source/ImageWMS";
import { defaults as defaultControls } from "ol/control";
import Attribution from "ol/control/Attribution";
import ScaleLine from "ol/control/ScaleLine";
import FullScreen from "ol/control/FullScreen";
import type Control from "ol/control/Control";
import Overlay from "ol/Overlay";
import VectorLayer from "ol/layer/Vector";
import VectorSource from "ol/source/Vector";
import { Style, Fill, Stroke, Circle as CircleStyle } from "ol/style";
import Feature from "ol/Feature";
import Point from "ol/geom/Point";
import WKT from "ol/format/WKT";
import type Polygon from "ol/geom/Polygon";
import MultiPoint from "ol/geom/MultiPoint";
import Draw from "ol/interaction/Draw";
import { unByKey } from "ol/Observable";
import type { EventsKey } from "ol/events";
import type LineString from "ol/geom/LineString";
import { getDistance } from "ol/sphere";
import { transform, transformExtent } from "ol/proj";
import "ol/ol.css";

import type { WidgetDto, TableDto } from "../../api/client";
import { UNAUTHORIZED_EVENT, API_BASE } from "../../api/client";
import { infoQuery, type InfoSpatialMode } from "../../api/client";
import { layerExtent } from "../../api/client";
import { lookupH3Cell } from "../../api/client";
import { h3WmsInput, isH3Layer, h3ClickAction, h3ShapeMeasurement, excludeOwnH3Shapes } from "../../lib/h3Layer";
import { useH3LayerStore, h3Slot } from "../../store/h3LayerStore";
import { useH3LayerViews, isH3TableLayer } from "../../hooks/useH3LayerViews";
import { lookupBoundaryFeature } from "../../api/client";
import {
  boundaryWmsInput,
  boundaryClickAction,
  boundaryShapeMeasurement,
  boundaryPointsVizKey,
  excludeOwnBoundaryShapes,
} from "../../lib/boundaryLayer";
import { useBoundaryLayerStore, boundarySlot } from "../../store/boundaryLayerStore";
import { useBoundaryLayerViews, isBoundaryTableLayer } from "../../hooks/useBoundaryLayerViews";
import { wrapLongitude } from "../../lib/geoWrap";
import {
  basemapDefFor,
  basemapTileUrl,
  resolveBasemapCss,
  basemapCssVars,
  cartoApiKey,
  cartoApiKeyParam,
  BASEMAP_LAYER_CLASS,
  DEFAULT_BASEMAP_LIGHT,
  DEFAULT_BASEMAP_DARK,
} from "../../lib/basemaps";
import { useFilterStore } from "../../store/filterStore";
import { useFilterCombinationStore } from "../../store/filterCombinationStore";
import { NOFILTER_SENTINEL } from "../../lib/stableComboHash";
import { useDashboardContextOptional } from "../DashboardContext";
import { useDynamicViewStore } from "../../store/dynamicViewStore";
import { isViewExpired } from "../../lib/viewExpiry";
import { resolveLayerViewName } from "../../lib/resolveLayerViewName";
import { toOlZoomBounds, isLayerActiveAtZoom, type ZoomRangeConfig } from "../../lib/zoomRangeBounds";
import { buildLayerExtentRequest, fitViewToBounds, zoomPaddingPx, ZOOM_TO_LAYER_MAX_ZOOM } from "../../lib/zoomToLayer";
import { useAutoZoomOnFilterChange } from "../../hooks/useAutoZoomOnFilterChange";
import { useToastStore } from "../../store/toast";
import { buildWmsParams, type MapWidgetConfig, coalesceTrackConfig } from "../../lib/wmsUrlBuilder";
import { isLayerEffectivelyVisible } from "../../lib/layerVisibility";
import { getSpatialTargets, isSpatialTargetEligible } from "../../lib/spatialTargets";
import { resolveInitialView } from "../../lib/mapInitialView";
import { createMapBlankGuard, type MapBlankGuard } from "../../lib/mapBlankGuard";
import { useMapRenderBusyStore } from "../../store/mapRenderBusyStore";
import { useAiSessionStore } from "../../store/aiSessionStore";
import { buildSpatialColumns } from "../../lib/spatialColumns";
import { useEffectiveLayers } from "../../hooks/useEffectiveLayers";
import { useThemeStore } from "../../store/theme";
import type { DashboardLayerDto } from "../../api/client";
import { useInfoSelectionStore } from "../../store/infoSelectionStore";
import { useLastInfoClickContextStore } from "../../store/lastInfoClickContextStore";
import {
  getInfoEnabled,
  getInfoRadiusPx,
  getInfoPopupWidthPx,
  getInfoPopupHeightPx,
  getShowShapeMeasurements,
  getShowScaleBar,
  getShowFullscreenButton,
  getShowLoadingIndicator,
  getShowCursorCoordinates,
  getSyncViewportEnabled,
  getShowAddressSearch,
  getAutoZoomToFilteredData,
} from "../../lib/mapInfoConfig";
import { useMapViewportSyncStore } from "../../store/mapViewportSyncStore";
import { useMapCurrentViewStore } from "../../store/mapCurrentViewStore";
import InfoPopup from "./InfoPopup";
import {
  buildDrawInteraction,
  buildCorridorDraw,
  computeMeasurement,
  isDegenerateExtent,
  formatDistance,
  type DrawMode,
} from "../../lib/shapeDraw";
import { useSpatialFilterStore } from "../../store/spatialFilterStore";
import { ShapeEditInteraction } from "../../lib/shapeEditInteraction";
import { editHandles, resizeCorridorShape, resizeRadiusShape, unitFromLabel } from "../../lib/shapeEdit";
import {
  buildCorridorShape,
  corridorBufferRing,
  corridorLengthM,
  corridorLineXY,
  corridorRingXY,
  corridorUnitFromLabel,
  corridorWidthValue,
  dedupeCoords,
  LIVE_CORRIDOR_PROP,
  type LonLat,
} from "../../lib/corridorShape";
import { useCorridorPrefStore } from "../../store/corridorPrefStore";
import type { CorridorLine } from "@kinetica-bi/shared";
import OlPolygon from "ol/geom/Polygon";
import OlLineString from "ol/geom/LineString";
import MapDrawToolbar from "./MapDrawToolbar";
import RadiusPrompt, { type RadiusChoice } from "./RadiusPrompt";
import RadiusInlineField from "./RadiusInlineField";
import { buildRadiusShape, readShapeColors, RADIUS_DEFAULT } from "../../lib/radiusShape";
import { useRadiusPrefStore } from "../../store/radiusPrefStore";
import AddressSearchBox from "./AddressSearchBox";
import { formatCursorCoords } from "../../lib/cursorCoords";
import MapMeasurePanel from "./MapMeasurePanel";
import MapGotoStrip, { type GotoTarget } from "./MapGotoStrip";
import MapSavedViewsPanel from "./MapSavedViewsPanel";
import MapNearestPanel, { type NearestFilterState, type NearestPanelRow } from "./MapNearestPanel";
import { mapNearest, type MapNearestRow } from "../../api/client";
import {
  NEAREST_DEFAULT_LIMIT,
  NEAREST_Z_INDEX,
  nearestLayerOptions,
  buildNearestRequest,
  formatNearestDistance,
  nearestFilterRadiusM,
  nearestRadiusShape,
  nearestRowFields,
  createNearestStyle,
  nearestPanelInsetPx,
  centerBesideInset,
  nearestFitPadding,
  nearestCircleExtent,
  type NearestPoint,
} from "../../lib/nearest";
import { useColumnDisplayConfigStore, resolveLabel, resolveFormatter } from "../../store/columnDisplayConfigStore";
import { getSavedViews, addView, renameView, deleteView, newViewId, type SavedView } from "../../lib/savedViews";
import MapSwipe from "./MapSwipe";
import MapExportDialog from "./MapExportDialog";
import { legendExportEntries, type MapExportOptions } from "../../lib/mapExport";
import { runMapExport, readExportTheme, downloadBlob } from "../../lib/mapExportCapture";
import { getRenderPixel } from "ol/render";
import {
  swipeLayerOptions,
  defaultSwipePick,
  reconcileSwipePick,
  setSwipeSide,
  swipeClipBox,
  clipCanvasToBox,
  type SwipePick,
  type SwipeSide,
} from "../../lib/mapSwipe";
import { MeasureController } from "../../lib/measureController";
import { useMeasurePrefStore, MEASURE_DEFAULT } from "../../store/measurePrefStore";
import { useGeocodeStatusStore } from "../../store/geocodeStatusStore";
import {
  geocodeViewFrom,
  planPickView,
  radiusShapeForPick,
  radiusActionLabel,
  PIN_Z_INDEX,
  PICK_FIT,
  PICK_POINT_MIN_ZOOM,
  PICK_ANIMATE_MS,
  suggestionRowsFor,
  searchBoxLayout,
  circleFitExtent,
  radiusLabelPlacement,
  RADIUS_FIT_MS,
} from "../../lib/addressSearchView";
import { createPinStyleCache } from "../../lib/addressPin";
import { buildDrawTooltip } from "../../lib/drawTooltip";
import type { GeocodeResult } from "@kinetica-bi/shared";
import MapZoomToolbar from "./MapZoomToolbar";
import { LayersLegendPanel } from "../LayersLegendPanel";
import { withRuntimeLegend } from "../../hooks/useRuntimeLegend";
import { shapeLabelAnchor } from "../../lib/shapeLabelAnchor";
import type { ResolvedLegendLayer, DvLayerStatus } from "../LayersLegendPanel";
import { resolveLegendLayers } from "../../lib/resolveLegendLayers";
import { computeFilterScopeSummary } from "../../lib/useFilterScopeSummary";
import { useAuthStore } from "../../store/auth";
import { applyLayerOverrides } from "../../lib/applyLayerOverrides";
import { useLayerVisibilityToggle } from "../../hooks/useLayerVisibilityToggle";
import { useWidgetActionStore } from "../../store/widgetActionStore";
import { getLegendPanelEnabled, getLegendPanelCorner } from "../../lib/legendPanelConfig";

/* ------------------------------------------------------------------ */
/*  Types                                                               */
/* ------------------------------------------------------------------ */

type Props = {
  widget: WidgetDto;
  // Phase 12: each layer carries its own table binding via top-level DashboardLayerDto.table_id.
  // `tables` is the dashboard's associated tables, used to resolve table_id → schema.name for the
  // WMS LAYERS param (buildWmsParams reads `tableRef`). Optional for tests; defaults to [].
  tables?: TableDto[];
};

type TileErrorState = { count: number; lastAt: number } | null;

/* ------------------------------------------------------------------ */
/*  Module-level helpers                                                */
/* ------------------------------------------------------------------ */

/**
 * Base zIndex offset for WMS image layers. Must stay above the basemap TileLayer
 * (which is opaque and defaults to zIndex 0) for any realistic layer count.
 * Image layer zIndex = LAYER_Z_BASE - position, so position 0 paints on top.
 */
const LAYER_Z_BASE = 1000;

/**
 * Determine if a layer config has enough spatial information to build an ImageWMS source.
 * Returns false when spatialMode is missing or required column(s) are not set.
 */
export function isConfigComplete(config: Partial<MapWidgetConfig>): boolean {
  if (!config.spatialMode) return false;
  if (config.spatialMode === "latlon") {
    return !!config.latColumn && !!config.lonColumn;
  }
  if (config.spatialMode === "wkt") {
    return !!config.wktColumn;
  }
  if (config.spatialMode === "wkb") {
    return !!config.wkbColumn;
  }
  // Phase 52: track mode requires all four track fields to be set (xCol, yCol, trackIdAttr, trackOrderAttr).
  // Configuration is complete only when the operator has seeded all four column assignments.
  if (config.spatialMode === "track") {
    const tc = coalesceTrackConfig((config as { track_config?: string | null }).track_config ?? null);
    return !!tc.xCol && !!tc.yCol && !!tc.trackIdAttr && !!tc.trackOrderAttr;
  }
  return false;
}

/**
 * Apply an inclusive [minZoom, maxZoom] range to an OL ImageLayer.
 *
 * The inclusive-wire-to-OL-bounds translation rules now live in the
 * extracted zoom-range helper (lib) — see that module's doc comment for the
 * full semantics.
 *
 * Idempotent: skips setMinZoom / setMaxZoom when the current OL value
 * already matches the target (avoids unnecessary OL renderFrame triggers
 * during config edits).
 */
export function applyZoomRangeToLayer(
  imageLayer: import("ol/layer/Image").default<any>,
  config: { minZoom?: number; maxZoom?: number },
): void {
  // Phase 118 (ZLGND-V123-05): the inclusive→OL translation now lives in the
  // extracted zoom-range helper module (imported above) so the legend panel
  // and the info-click gate derive the SAME answer. Do not re-inline the
  // `- 1` here.
  const { minZoom: nextMinZoom, maxZoom: nextMaxZoom } = toOlZoomBounds(config);
  if (imageLayer.getMinZoom() !== nextMinZoom) {
    imageLayer.setMinZoom(nextMinZoom);
  }
  if (imageLayer.getMaxZoom() !== nextMaxZoom) {
    imageLayer.setMaxZoom(nextMaxZoom);
  }
}

/**
 * Phase 12 hard cutover: detect Phase 11 widgets that have a single-WMS config shape
 * (spatialMode + render params on the widget itself) but no `includedLayerIds`.
 * These widgets render the reconfigure overlay until the user re-creates layers.
 */
export function isOldPhase11Config(config: Record<string, unknown>): boolean {
  return config.spatialMode !== undefined && config.includedLayerIds === undefined;
}

/**
 * Create an OL tile source for the given basemap id, per the lib/basemaps
 * registry. All entries use EPSG:3857 (Web Mercator).
 *
 * OSM needs no key — its look is a per-theme CSS concern (see
 * basemapDefaultCssFor). CARTO entries get VITE_CARTO_API_KEY appended when it is
 * configured; without it CARTO serves an "API KEY REQUIRED" watermark, which is
 * why the per-theme defaults are OSM.
 */
export function basemapSourceFor(basemap: string | undefined): OSM | XYZ {
  const def = basemapDefFor(basemap);
  // Phase 173 (MEXP-V26-04): crossOrigin "anonymous" so the page may read the basemap canvas for
  // the map export (both tile CDNs send CORS headers). Without it the canvas is tainted. (OSM
  // already defaults to it; stated explicitly so the two stay alike.) Basemap tiles carry no
  // cookies, unlike the WMS images, which must NOT get crossOrigin (see imageLoadFunctionFor).
  if (def.provider === "osm") {
    // OL owns the OSM tile URL + attribution.
    return new OSM({ crossOrigin: "anonymous" });
  }
  return new XYZ({
    url: basemapTileUrl(def, cartoApiKey(), cartoApiKeyParam()),
    attributions: def.attributions,
    crossOrigin: "anonymous",
  });
}

/* ------------------------------------------------------------------ */
/*  Helpers                                                             */
/* ------------------------------------------------------------------ */

/**
 * Convert an ArrayBuffer to a base64-encoded string.
 * Matches the pattern used in mapComponents/KWmsOlLayer.js (base64ArrayBuffer).
 * Using Uint8Array + String.fromCharCode in chunks avoids call-stack overflow
 * for large PNG responses.
 */
function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const CHUNK = 8192;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

/**
 * Edge-aware popup anchor picker.
 *
 * Given the click pixel coords (within the map element), the map size, and the
 * popup width/height, returns the OL Overlay `positioning` + `offset` that keeps
 * the popup inside the map's visible area.
 *
 * Preference order (post-VERIFY operator request — prefer BELOW the cursor
 * when space allows; above is the fallback):
 *   1. bottom-right of cursor (anchor "top-left",     offset [0,  gap])  ← default
 *   2. bottom-left of cursor  (anchor "top-right",    offset [0,  gap])
 *   3. top-right of cursor    (anchor "bottom-left",  offset [0, -gap])
 *   4. top-left of cursor     (anchor "bottom-right", offset [0, -gap])
 *   5. fallback: bottom-right (matches the new default behavior)
 *
 * Pure function — no DOM access, no React. Easy to unit-test.
 */
type PopupAnchor = {
  positioning: "bottom-left" | "bottom-right" | "top-left" | "top-right";
  offset: [number, number];
};
const POPUP_ANCHOR_GAP_PX = 8;
export function pickPopupAnchor(
  clickPx: [number, number],
  mapSize: [number, number],
  popupW: number,
  popupH: number,
): PopupAnchor {
  const [cx, cy] = clickPx;
  const [mapW, mapH] = mapSize;
  const gap = POPUP_ANCHOR_GAP_PX;
  const fitsAbove = cy - popupH - gap >= 0;
  const fitsBelow = cy + popupH + gap <= mapH;
  const fitsRight = cx + popupW <= mapW;
  const fitsLeft = cx - popupW >= 0;
  // Prefer below-cursor — the popup reveals records associated with the
  // clicked point and the operator's eye is already there; opening downward
  // (the natural reading direction) keeps the click anchor in view.
  if (fitsBelow && fitsRight) return { positioning: "top-left", offset: [0, gap] };
  if (fitsBelow && fitsLeft) return { positioning: "top-right", offset: [0, gap] };
  if (fitsAbove && fitsRight) return { positioning: "bottom-left", offset: [0, -gap] };
  if (fitsAbove && fitsLeft) return { positioning: "bottom-right", offset: [0, -gap] };
  // No corner fits cleanly — fall back to bottom-right (matches the new default).
  return { positioning: "top-left", offset: [0, gap] };
}

// GAP-24-01-A ROOT CAUSE (Phase 24-04 Task 1, 2026-05-11):
//   Symptom: toggling a layer's visibility OFF in LayersModal blanks the entire app
//            (dark-blue background, no dashboard, no widgets, no topbar). Page refresh
//            required to recover.
//   Captured stack: Live capture not possible from this execution environment (no dev
//            browser). Static-code root-cause via the four-hypothesis grid in
//            the Phase 24-04 plan. Live re-walk
//            after the fix is the verification gate (Task 3 vitest + STEP 24-01 re-walk).
//   Failing file:line: src/components/charts/MapChartRenderer.tsx:468-469
//            (source.on("imageloaderror", handleTileError) / source.on("imageloadend",
//             handleTileLoadEnd) — listeners attached but never unsubscribed before
//             map.removeLayer fires in Effect 2's REMOVE loop at lines 408-416).
//   Root cause: **stale OL source-listener race** (hypothesis category: stale-listener
//            race). When the eye-toggle flips a layer's config.visible to false, Effect 2
//            calls map.removeLayer(imageLayer); existing.delete(id); imageSourcesRef.delete(id).
//            However, the ImageWMS source's `imageloaderror` and `imageloadend` listeners
//            (attached at lines 468-469) are NEVER unsubscribed. The source object — and
//            its in-flight XHR image-load (started by setImageLoadFunction's XHR loader)
//            — outlives the removeLayer call. When the in-flight image-load completes
//            after removal, the listener's handleTileError invokes setTileLoadError + the
//            debounced toast useToastStore.getState().showToast(...); handleTileLoadEnd
//            invokes setTileLoadError(null) + setErrorOverlayDismissed(true). These
//            setState calls land in a component whose owning React tree may already be
//            mid-reconciliation of the visibility-toggle render, OR the OL internal dispose
//            in map.removeLayer synchronously fires an imageloaderror that re-enters the
//            React render path before Effect 2 finishes. The re-entry on a half-updated
//            ref state (existing.delete already ran but image-source listener fires
//            synchronously) produces an uncaught exception that no ErrorBoundary catches
//            (grep -rn "ErrorBoundary" returns 0 matches), so React's default behavior
//            unmounts the root tree → blank dark-blue screen.
//   Why this hypothesis over the alternatives:
//     - DashboardsPage.handleLayerPatch (DashboardsPage.tsx:557-566) is pure: optimistic
//       store updateLayer + debounced server PATCH. dashboardLayersStore.updateLayer
//       (store/dashboardLayersStore.ts:36-46) is a pure object spread; cannot throw on a
//       {config: {...}} patch. Rules out FIX SHAPE C (onPatch null-deref).
//     - InfoPopup/InfoSelectionView ALREADY handles the toggled-off-active-layer case
//       gracefully (InfoSelectionView.tsx:104-108 useEffect calls onActiveLayerIneligible
//       when activeLayerId leaves eligibleLayers; the early return on line 297 prevents
//       null-deref). Rules out FIX SHAPE B (popup null-deref) as the primary culprit.
//     - The empty-state and visible:false-at-mount test (MapChartRenderer.spec.tsx Test E)
//       PASS, proving the render path itself handles the [] includedLayers case. The
//       failure must therefore be in the TRANSITION from visible→invisible at runtime,
//       which is exactly when in-flight image-loads can complete-after-remove.
//     - GAP-24-02-A (dashboard-switch crash at MapChartRenderer.tsx:483) has the same
//       async-after-detach shape; Phase 24-06 will fix it with a mountedRef cleanup-gate.
//       This GAP-24-01-A fix (per-listener unsubscribe in Effect 2's REMOVE loop) is the
//       orthogonal half of the same root cause family. Both must land for the OL-async vs
//       React-state lifecycle to be safe.
//   Fix shape (Task 2): FIX SHAPE A — store per-layer listener cleanup functions in a
//   sourceListenerCleanupRef Map. Attach listeners in the ADD branch and register the
//   `source.un(type, handler)` unsubscriber. Call the unsubscriber FIRST in the REMOVE
//   loop, BEFORE map.removeLayer(imageLayer). Also clear the ref Map in Effect 1's
//   cleanup alongside imageLayersRef.current.clear().

// GAP-24-02-A ROOT CAUSE (Phase 24-06 Task 1, 2026-05-11):
//   Symptom: switching from Dashboard A (with a map widget) to Dashboard B (also with
//            a map widget) throws `Error: Image load error` at the `map.addLayer(imageLayer)`
//            call site in Effect 2's ADD branch (currently MapChartRenderer.tsx:583)
//            followed by `Uncaught NotFoundError: Failed to execute 'insertBefore' on 'Node':
//            The node before which the new node is to be inserted is not a child of this
//            node.` Dashboard B does NOT render — operator sees the dark-blue
//            dashboard-switch-crash background.
//   Captured stack: `NotFoundError` originates in OpenLayers' internal `ImageWMS#renderFrame`
//            path which calls `insertBefore` on the OL canvas-container parent node. That
//            parent was already detached from the DOM at the React-unmount step
//            (`map.setTarget(undefined)` in Effect 1's cleanup).
//   Failing file:line: src/components/charts/MapChartRenderer.tsx:583
//            (`map.addLayer(imageLayer)`) — this is Dashboard B's NEW map's addLayer call;
//            the exception actually fires from Dashboard A's leftover in-flight XHR
//            resolving and triggering OL's `image.getImage().src = "data:image/png;base64,..."`
//            on an orphan source (lines ~393 of imageLoadFunctionFor). The OL frame
//            scheduler then bubbles the resulting DOM-insert failure up the call stack —
//            React surfaces it at the most-recent addLayer call site, hence line 583.
//   Root cause: **async OL image-load completing AFTER React unmount**. The crash
//            timeline (from Phase 24-06 plan <interfaces>):
//              t0  Dashboard A mounted; Effect 2 attached an ImageWMS source with
//                  `setImageLoadFunction(imageLoadFunctionFor())` (XHR-based loader).
//              t1  Dashboard A's WMS request fires; XHR is in flight.
//              t2  Operator clicks 'switch to Dashboard B'. React unmounts Dashboard A.
//                  Effect 1's cleanup runs: `map.setTarget(undefined)` detaches the OL
//                  container from the React DOM tree. GAP-24-01-A's per-layer
//                  `sourceListenerCleanupRef` ALSO detaches `imageloaderror` +
//                  `imageloadend` listeners — but does NOT abort the in-flight XHR
//                  (`xhr.onreadystatechange` is not held by any ref).
//              t3  Dashboard B begins mounting. New MapChartRenderer instance; new OL Map.
//                  Effect 2 fires: `new ImageWMS` → `map.addLayer(imageLayer)` (line 583).
//              t4  Dashboard A's leftover XHR resolves. `xhr.onreadystatechange` fires
//                  with `readyState === 4` (line 381-394); it sets
//                  `image.getImage().src = "data:image/png;base64,..."`. OL's image
//                  element is still bound to Dashboard A's (now-orphan) ImageWMS source,
//                  which is still tied to Dashboard A's (now-detached) container. OL's
//                  next renderFrame tries `insertBefore` on the detached container →
//                  the browser throws `NotFoundError`.
//              t5  React surfaces the exception. With no `ErrorBoundary` in `src/`
//                  (grep confirms 0 matches), React's default behavior unmounts the entire
//                  root tree → blank dark-blue screen replaces Dashboard B.
//   Why GAP-24-01-A's per-layer listener cleanup is INSUFFICIENT on its own:
//     GAP-24-01-A's sourceListenerCleanupRef unsubscribes `imageloaderror` and
//     `imageloadend` listeners — but the OL DOM-insert that throws happens INSIDE OL's
//     internal renderFrame, NOT inside the React-bound listeners. The XHR resolves and
//     mutates `image.getImage().src`; OL's frame scheduler does the DOM-insert
//     independent of listeners. Detaching the listeners stops setTileLoadError from
//     firing on an unmounted component (which is its own bug shape, captured in
//     GAP-24-01-A), but does NOT stop the orphan XHR → OL renderFrame → insertBefore
//     chain. The fix below stops the chain at the XHR onreadystatechange site.
//   Fix shape (Task 2): mountedRef cleanup-gate. Mirrors v1.3 Phase 15's
//   materializeAbortRef threading pattern (the project state notes Phase 15 LIFE-V13-04 decision).
//     1. `const mountedRef = useRef<boolean>(true);` at component top (alongside other refs).
//     2. Effect 1's cleanup return sets `mountedRef.current = false;` as the FIRST line
//        (BEFORE map.setTarget(undefined) + map.dispose() — so any callback firing during
//        teardown is also blocked).
//     3. imageLoadFunctionFor's `xhr.onreadystatechange`: guard with
//        `if (!mountedRef.current) return;` as the FIRST line of the `readyState === 4`
//        branch. Without this guard, `image.getImage().src = ...` triggers OL's DOM-insert
//        on the detached container.
//     4. handleTileError + handleTileLoadEnd: each guards with `if (!mountedRef.current) return;`
//        BEFORE any setState call. Defense in depth — GAP-24-01-A's listener cleanup
//        already handles the in-tree listener-detach case, but if a stale handler ref
//        survives (e.g., a future regression), this guard prevents setState-on-unmounted.
//     5. Effect 6 (singleclick handler) post-await sites: guard `if (!mountedRef.current) return;`
//        immediately after each `await infoQuery(...)` (the controller.signal.aborted check
//        does not cover post-unmount cases where the React tree is gone). Also at handler-top
//        and inside the catch block.
//   Paths to guard (Task 2):
//     1. imageLoadFunctionFor xhr.onreadystatechange (~line 381) — XHR loader.
//     2. handleTileError (~line 541) — OL `imageloaderror` listener.
//     3. handleTileLoadEnd (~line 553) — OL `imageloadend` listener.
//     4. Effect 6 singleclick handler — top of handler, post-await sites, catch block (~line 706-825).

/* ------------------------------------------------------------------ */
/*  Component                                                           */
/* ------------------------------------------------------------------ */

/** Phase 161: the selected circle's radius in its label unit (same rounding as formatRadiusValue). */
function selectedRadiusValue(radiusM: number, unit: "m" | "km"): number {
  return unit === "km" ? Number((radiusM / 1000).toFixed(3)) : Number(radiusM.toFixed(1));
}

export default function MapChartRenderer({ widget, tables = [] }: Props) {
  const widgetConfig = (widget.config ?? {}) as Record<string, unknown>;

  // quick-260608-j5k: opt-in map-control flags (default false for legacy widgets). Derived at
  // component scope so the live control-sync effect can depend on the resolved booleans.
  const showScaleBarFlag = getShowScaleBar({
    showScaleBar: (widgetConfig as Partial<MapWidgetConfig>).showScaleBar,
  });
  const showFullscreenFlag = getShowFullscreenButton({
    showFullscreenButton: (widgetConfig as Partial<MapWidgetConfig>).showFullscreenButton,
  });

  // Phase 104 (MAPSYNC-V119-01/02/03/06): viewport sync opt-in flag.
  // syncEnabled is false by default (opt-in); legacy maps are byte-identical to today (MAPSYNC-V119-06).
  const syncEnabled = getSyncViewportEnabled(widgetConfig as Partial<MapWidgetConfig>);
  // Phase 160 (ZOOM-V24-04): opt-in "Zoom to the filtered data when filters change" (default off).
  const autoZoomEnabled = getAutoZoomToFilteredData(widgetConfig as Partial<MapWidgetConfig>);

  // Phase 112 (MAPVIEW-V121-02/-03): the view this map OPENS at — the designer's saved
  // config.defaultView when it is present and usable, else the world view [0,0]/zoom 2
  // (byte-identical to the pre-Phase-112 hardcoded values, MAPVIEW-V121-03).
  //
  // Resolved HERE, at RENDER time, deliberately — strictly before Effect 1 below
  // constructs the OL View — so the saved view is a CONSTRUCTOR ARGUMENT and the first
  // painted frame is already the saved view. Do NOT move this into an effect and do NOT
  // apply it via any imperative view mutation (center/zoom setters, animate, fit): any
  // post-construction correction paints the world view first, which IS the "visible world-view flash"
  // MAPVIEW-V121-02's success criterion forbids (an animation is just a slower flash).
  // Constructing rather than mutating also means NO moveend fires at mount, so Effect 9a
  // cannot broadcast this map's default into the dashboard-wide viewport-sync store.
  //
  // Effect 1 has [] deps (M-01: the map is built exactly once) and therefore closes over
  // the FIRST render's value. A later config edit recomputes this const but does NOT move
  // the live map — correct: this is a default applied ON LOAD. Do NOT add an effect to
  // "keep the map in step" (it would resurrect the flash, yank the designer's framing
  // mid-configuration, and violate M-01/M-02). A cleared default takes effect next load.
  const initialView = resolveInitialView(widgetConfig as Partial<MapWidgetConfig>);

  // Theme-aware basemap: pick the basemap configured for the active app theme so the
  // base layer suits light/dark, and swap it live when the theme toggles. Legacy widgets
  // only have `basemap` — fall back to it (preserving their original look).
  const appTheme = useThemeStore((s) => s.theme);
  const effectiveBasemap =
    appTheme === "light"
      ? ((widgetConfig.basemapLight as string | undefined) ??
         (widgetConfig.basemap as string | undefined) ??
         DEFAULT_BASEMAP_LIGHT)
      : ((widgetConfig.basemapDark as string | undefined) ??
         (widgetConfig.basemap as string | undefined) ??
         DEFAULT_BASEMAP_DARK);

  // Basemap CSS for the ACTIVE theme: the operator's per-theme override when it
  // has content, else the selected basemap's default (lib/basemaps `defaultCss`).
  // Applied as custom properties on the canvas wrapper below, which global.css
  // reads on the isolated basemap container — so it styles the basemap ONLY.
  const basemapCssOverride =
    appTheme === "light"
      ? (widgetConfig.basemapCssLight as string | undefined)
      : (widgetConfig.basemapCssDark as string | undefined);
  const basemapCssVarStyle = useMemo(
    () =>
      basemapCssVars(
        resolveBasemapCss(effectiveBasemap, appTheme, basemapCssOverride),
      ) as CSSProperties,
    [effectiveBasemap, appTheme, basemapCssOverride],
  );

  // ── Dashboard layers store subscription ─────────────────────────────────
  // PITFALL S-01 lock: layers come from the saved store merged with the Phase 134 session layer via useEffectiveLayers - still no local copy.
  const allLayers = useEffectiveLayers();

  // Phase 58 Plan 02 / Phase 58.1 Plan 01 (ENGINE-V111-03 map-layer render path):
  // Subscribe to the session overlay store for layer config overlays.
  // Merge overlays into allLayers AFTER reading from the layers store so that
  // the render pipeline (includedLayers / WMS / legend) sees the overlay-merged
  // values — including TOP-LEVEL track_config/cb_config fields and NESTED
  // config fields (renderMode/visible/opacity).
  //
  // Phase 58.1 deep-merge: applyWidgetAction stores DTO-shaped overlays:
  //   { config?: { renderMode?, visible?, opacity? }, track_config?, cb_config? }
  // We split the overlay into config patch vs top-level and deep-merge config
  // so config.renderMode (and other nested fields) actually change.
  // Null-safe: no override → return `l` unchanged (referentially stable).
  //
  // The [[track-config-toplevel-field]] invariant is preserved:
  //   track_config/cb_config are TOP-LEVEL and land directly on the merged object.
  //   renderMode/visible/opacity are NESTED and land inside the merged config blob.
  //
  // The CONFIG-TIME path (dashboardLayersStore.updateLayer) is untouched — this
  // is a RENDER-TIME overlay only; the store retains the saved config as baseline.
  const layerOverrides = useWidgetActionStore((s) => s.layerOverrides);
  // v1.14: merge via the shared applyLayerOverrides helper so the STANDALONE
  // LegendRenderer reads byte-identical overlay-merged layers (GAP-61-01 parity —
  // the standalone legend previously read the raw store and drifted from the map).
  const effectiveLayers = useMemo(
    () => applyLayerOverrides(allLayers, layerOverrides),
    [allLayers, layerOverrides]
  );

  // PITFALL S-02 lock: primitive filterVersion dep only — never the array reference.
  const filterVersion = useFilterStore((s) => s.filterVersion);

  // Post-VERIFY (Phase 35 follow-up): dashboard's dynamic-view list — feeds the
  // effective-visibility check below so layers whose dv binding is orphaned (dv
  // deleted upstream) or whose dv has no name auto-hide from the WMS stack.
  // Sourced from DashboardContext (populated by useDynamicViewMaterializeChain
  // mount-fetch + dynamicViewVersion-watch).
  //
  // Lenient variant — falls back to null when no provider is mounted. Legacy
  // MapChartRenderer.spec fixtures render the component without wrapping in a
  // provider, so we gate the dv-orphan check on `applyDvOrphanCheck`: only
  // enforce the dv-existence requirement when we have a list to check against.
  // Production always has the provider (DashboardOpen mounts it), so the
  // orphan check always runs there. In tests without a provider, dv-bound
  // layers fall through to the existing buildWmsParams gating (which still
  // returns null for pending/over_threshold/error status → layer skip).
  const dashboardCtx = useDashboardContextOptional();
  const dashboardDynamicViews = dashboardCtx?.dynamicViews ?? [];
  const applyDvOrphanCheck = dashboardCtx !== null;
  // Phase 104 (MAPSYNC-V119-05): keying by dashboardId isolates viewports per dashboard.
  // May be undefined in test fixtures without a DashboardContext provider (Pitfall 4).
  const dashboardId = dashboardCtx?.dashboardId;

  // Resolve the set of layers to render based on includedLayerIds and effective
  // visibility (operator preference AND source validity).
  // Phase 12 lazy/inclusive default: empty or undefined includedLayerIds = all layers ON.
  // Post-VERIFY: effective-visibility check via `isLayerEffectivelyVisible` —
  // auto-hides layers when their table or dynamic-view source is missing / null /
  // empty string. Prevents broken WMS requests + visible-but-unrenderable layer
  // rows. The operator's `config.visible` preference is preserved (not flipped);
  // the layer simply doesn't render until the source is rebound.
  const includedLayers = useMemo<DashboardLayerDto[]>(() => {
    const ids = widgetConfig.includedLayerIds as number[] | undefined;
    // Phase 58 Plan 02: use effectiveLayers (overlay-merged) instead of allLayers
    // so the WMS/legend pipeline reads the overlay-merged config (incl. top-level
    // track_config/cb_config/render_mode/visible/opacity).
    const filtered =
      ids === undefined || ids.length === 0
        ? effectiveLayers
        : effectiveLayers.filter((l) => ids.includes(l.id));
    const visible = filtered.filter((l) => {
      const userVisible =
        (l.config as { visible?: boolean }).visible !== false;
      if (!userVisible) return false;
      // Apply the dv-orphan check only when we have a context-provided
      // dynamic-view list to validate against. See `applyDvOrphanCheck` above.
      if (applyDvOrphanCheck) {
        return isLayerEffectivelyVisible(l, tables, dashboardDynamicViews);
      }
      return true;
    });
    // Sort by position ascending (render-order lock).
    return visible.slice().sort((a, b) => a.position - b.position);
  }, [
    effectiveLayers,
    widgetConfig.includedLayerIds,
    tables,
    dashboardDynamicViews,
    applyDvOrphanCheck,
  ]);

  // Phase 92 (READ-V118-02): per-layer combination view dep-key. Replaces viewsKey.
  // Scoped to THIS map's includedLayers (Pitfall 3 — NOT the whole registry), table-bound only,
  // per-layer (two layers on the same table can have distinct future filterScopes). Primitive
  // joined string (S-02 — Pitfall 2) so Effects 2+3 re-fire only when a bound combo view changes.
  const comboViewsKey = useFilterCombinationStore((s) =>
    includedLayers
      .filter((l) => l.dynamic_view_id === null || l.dynamic_view_id === undefined)
      .map((l) => {
        const hash = s.vizToHash[`l:${l.id}`];
        const entry = hash && !hash.endsWith(`:${NOFILTER_SENTINEL}`) ? s.registry[hash] : undefined;
        return `${l.id}:${entry?.viewName ?? ""}:${entry?.materializeVersion ?? 0}:${entry?.materializing ? "1" : "0"}`;
      })
      .join("|"),
  );

  // Phase 35 (DV-V16-13) — Pitfall 7 lock (Phase 35 research §"Pitfall 7" verbatim):
  // dynamic-view-bound layers need their own primitive key so Effects 2 + 3 re-fire when
  // a dv re-materializes. The filter-view path's viewsKey doesn't move when only the dv
  // store changes (dv viewName/status are tracked in useDynamicViewStore.views, NOT in
  // the combination registry), so without this selector a pending→materialized transition would
  // leave dv-bound layers stuck without their LAYERS-swap.
  //
  // Sorted ascending by dv id for stability across drag-reorder of includedLayers.
  // Includes both viewName + status so the key moves on EITHER a viewName population
  // (markPending → store-write) OR a status flip (pending → materialized / over_threshold / error).
  // Filtered to layers with dynamic_view_id !== null — no segment for plain table-bound layers.
  const dynamicViewsKey = useDynamicViewStore((s) =>
    includedLayers
      .filter((l) => l.dynamic_view_id !== null && l.dynamic_view_id !== undefined)
      .map((l) => l.dynamic_view_id!)
      .sort((a, b) => a - b)
      .map((id) =>
        `${id}:${s.views[id]?.viewName ?? ''}:${s.views[id]?.status ?? ''}`
      )
      .join('|')
  );

  // Phase 94 (FSCOPE-V118-03): dv-COMBO re-render subscription. Replaces Phase 63.1 dvFilterViewsKey
  // (which read filterViewStore.dvViews). MapChartRenderer dv-layer read-path is now
  // filterCombinationStore.vizToHash["l:<id>"] → registry[hash], matching the table path.
  // Primitive joined string (S-02) — Effects 2+3 re-fire only when a dv-layer combo entry changes.
  // Filtered to dv-bound layers only (dynamic_view_id !== null), keyed by layer id (l:<id>).
  const dvComboViewsKey = useFilterCombinationStore((s) =>
    includedLayers
      .filter((l) => l.dynamic_view_id !== null && l.dynamic_view_id !== undefined)
      .map((l) => {
        const hash = s.vizToHash[`l:${l.id}`];
        const entry = hash && !hash.endsWith(`:${NOFILTER_SENTINEL}`) ? s.registry[hash] : undefined;
        return `${l.id}:${entry?.viewName ?? ""}:${entry?.materializeVersion ?? 0}:${entry?.materializing ? "1" : "0"}`;
      })
      .join("|"),
  );

  // Phase 166 (H3 hexagon layer): build/refresh each h3 layer's server view for THIS map, and a
  // primitive dep key so BOTH WMS build sites (Effects 2 + 3) and the legend re-run when an h3
  // view or its breaks change (map WMS is its own read-path — memory: map-wms-is-separate-read-path).
  useH3LayerViews(widget.id, includedLayers, comboViewsKey);
  const h3ViewsKey = useH3LayerStore((s) =>
    includedLayers
      .filter(isH3TableLayer)
      .map((l) => {
        const e = s.slots[h3Slot(widget.id, l.id)];
        return `${l.id}:${e?.viewName ?? ""}:${e?.version ?? 0}:${e?.status ?? ""}`;
      })
      .join("|"),
  );

  // Phase 167 (boundaries layer): same pattern — each boundaries layer's view for THIS map, rebuilt when its
  // points source (the orchestrator's bp:<layerId> combination view) changes, plus a dep key for both WMS
  // build sites and the legend.
  const boundarySourceKey = useFilterCombinationStore((s) =>
    includedLayers
      .filter(isBoundaryTableLayer)
      .map((l) => {
        const hash = s.vizToHash[boundaryPointsVizKey(l.id)];
        const entry = hash && !hash.endsWith(`:${NOFILTER_SENTINEL}`) ? s.registry[hash] : undefined;
        return `${l.id}:${hash ?? ""}:${entry?.viewName ?? ""}:${entry?.materializeVersion ?? 0}`;
      })
      .join("|"),
  );
  useBoundaryLayerViews(widget.id, includedLayers, boundarySourceKey);
  const boundaryViewsKey = useBoundaryLayerStore((s) =>
    includedLayers
      .filter(isBoundaryTableLayer)
      .map((l) => {
        const e = s.slots[boundarySlot(widget.id, l.id)];
        return `${l.id}:${e?.viewName ?? ""}:${e?.version ?? 0}:${e?.status ?? ""}`;
      })
      .join("|"),
  );

  // PITFALL S-02 lock: primitive shapesKey selector (joined ids) — Effect 7's dep array key.
  // Reads as string — never the array reference, never the whole store state.
  const shapesKey = useSpatialFilterStore((s) => s.shapes.map((sh) => sh.id).join("|"));
  // Phase 161 (EDIT-V24-06): an in-place edit keeps every id, so shapesKey does not change.
  // Effect 7 also keys on the store version so the map and pills re-sync after an edit.
  const shapesVersion = useSpatialFilterStore((s) => s.spatialFilterVersion);
  // Primitive shapes-count for MapDrawToolbar prop (trash visibility gate).
  const shapesCount = useSpatialFilterStore((s) => s.shapes.length);

  // v1.7 Phase 41 (PANEL-V17-02): legendKey primitive selector mirrors viewsKey/dynamicViewsKey/shapesKey.
  // Joined per-layer string changes when ANY layer's id/renderMode/cb_config changes; primitive string
  // short-circuits React re-renders on irrelevant store mutations.
  // Visibility is appended so toggling config.visible from the legend's eye button
  // recomputes resolvedLegendLayers (and flips the eye icon). Without it the key is
  // stable across a visibility change and the memo never re-runs.
  // v1.11 Phase 61 (GAP-61-01 fix): derive the legend key from effectiveLayers
  // (overlay-merged) rather than the raw persisted store. A radio-group runtime
  // overlay patches renderMode/cb_config via widgetActionStore; effectiveLayers
  // reflects that, so the key now moves on an overlay change and re-runs
  // resolvedLegendLayers below. Previously this read s.layers directly, so the
  // in-map legend stayed frozen on the SAVED config while the WMS tiles switched
  // live — a visible inconsistency on every radio switch.
  const legendKey = useMemo(
    () =>
      effectiveLayers
        .map(
          (l) =>
            `${l.id}:${(l.config as { renderMode?: string })?.renderMode ?? "raster"}:${l.cb_config ?? "null"}:${(l.config as { visible?: boolean })?.visible !== false}`,
        )
        .join("|"),
    [effectiveLayers],
  );

  // v1.7 Phase 41 (PANEL-V17-03 + Phase 12 includedLayerIds semantic):
  // Build the filtered legend-layer list. Empty includedLayerIds === all layers visible.
  // widgetConfig is Record<string,unknown>; includedLayerIds is NOT a MapWidgetConfig field —
  // it's a top-level widget config field read from the raw blob.
  const includedLayerIdsForLegend = widgetConfig.includedLayerIds as number[] | undefined;
  // Phase 118 (ZLGND-V123-04): the in-map legend's live zoom. This widget already PUBLISHES
  // its view into mapCurrentViewStore on mount + every moveend (Effect 9c, ~line 2300); this
  // reads it back so the legend can mark which layers OL is actually drawing.
  // A primitive `number | undefined` selector, matching the MapConfigPanel.tsx:160 precedent and
  // this file's convention of primitive useMemo deps (legendKey / filterVersion / shapesKey).
  // Cheap: the store only changes on moveend, never continuously during a drag.
  // NEVER replace this with mapRef.current.getView().getZoom() — a ref read is not reactive and
  // would freeze the legend at whatever zoom happened to be current on some arbitrary render.
  const currentZoomForLegend = useMapCurrentViewStore(
    (s) => s.views[widget.id]?.zoom,
  );
  const resolvedLegendLayers = useMemo<ResolvedLegendLayer[]>(() => {
    // GAP-61-01 fix: resolve from effectiveLayers (overlay-merged) so the legend's
    // renderMode/cb_config reflect the active radio-group overlay, matching the WMS
    // tiles. legendKey (now effectiveLayers-derived) is the re-run trigger.
    const base = resolveLegendLayers(
      effectiveLayers,
      includedLayerIdsForLegend,
      currentZoomForLegend,
    );
    // Phase 44 follow-up: enrich each entry with dv-materialization status so the
    // legend panel can show inline "Over threshold" / "Materializing…" / "Error"
    // badges for layers that aren't currently rendering on the map. Pure read from
    // the dv store (state-time, not subscribed here) — dynamicViewsKey above is the
    // re-render trigger and is already in this useMemo's deps via the outer effect chain.
    const dvViews = useDynamicViewStore.getState().views;

    // COMM-V118-02 (GAP 6) + GAP 3 legend portion: compute per-layer filterSummary.
    // Imperative getState() reads (state-time) — filterVersion + shapesKey are the
    // re-render triggers already in this useMemo's dep array. dvFilterScopeDisabled
    // is read from auth store (same state-time pattern).
    const filterState = useFilterStore.getState();
    const spatialState = useSpatialFilterStore.getState();
    const dvFilterScopeDisabled = useAuthStore.getState().dvFilterScopeDisabled;

    return base.map((entry) => {
      const dvId = entry.layer.dynamic_view_id;
      const isDv = dvId !== null && dvId !== undefined;

      // dvStatus enrichment (Phase 44 follow-up)
      let dvStatus: DvLayerStatus | undefined;
      let dvReason: ResolvedLegendLayer["dvReason"];
      if (isDv) {
        const dvEntry = dvViews[dvId!];
        dvStatus = dvEntry ? dvEntry.status : "absent";
        dvReason = dvEntry?.reason;
      }

      // COMM-V118-02: per-layer filter-scope indicator.
      // - dv-bound: use dvFilters[dvId], spatialCapable=false (dv+spatial deferred).
      // - table-bound: use filters[tableId], spatialCapable = layer has an eligible SpatialTarget.
      // - GAP 3: when dvFilterScopeDisabled + isDv → cfg=undefined (accept-all → no indicator).
      // layer.filter_scope is a TOP-LEVEL field (track_config-toplevel-field pattern).
      const rawCfg = isDv && dvFilterScopeDisabled
        ? undefined
        : (entry.layer.filter_scope ?? undefined);

      let activeFilters;
      let activeShapes: ReturnType<typeof spatialState.shapes.slice>;
      let spatialCapable: boolean;

      if (isDv) {
        activeFilters = (filterState.dvFilters ?? {})[dvId!] ?? [];
        activeShapes = [];
        spatialCapable = false;
      } else {
        activeFilters = filterState.filters[entry.layer.table_id] ?? [];
        // spatialCapable: this map widget's spatialTargets must include this layer's table.
        // Reuse the existing getSpatialTargets + isSpatialTargetEligible pattern
        // (same as eligibleTargetTableNames ~lines 686-694 above). Single widget, NOT array.
        spatialCapable = getSpatialTargets({
          config: widget.config as Pick<MapWidgetConfig, "spatialTargets">,
        })
          .filter(isSpatialTargetEligible)
          .some((t) => t.tableId === entry.layer.table_id);
        // Phase 166: an h3 layer is never filtered by its own picked hexagons.
        // Phase 167: same for a boundaries layer and its own picked polygons.
        activeShapes = spatialCapable
          ? isH3TableLayer(entry.layer)
            ? excludeOwnH3Shapes(spatialState.shapes, entry.layer.id)
            : isBoundaryTableLayer(entry.layer)
              ? excludeOwnBoundaryShapes(spatialState.shapes, entry.layer.id)
              : spatialState.shapes
          : [];
      }

      const summary = computeFilterScopeSummary({
        cfg: rawCfg,
        activeFilters,
        activeShapes,
        spatialCapable,
      });

      const filterSummary = {
        appliedCount: summary.appliedCount,
        totalCount: summary.totalCount,
      };

      // Phase 166/167: h3 + boundaries classes are runtime (server breaks over their view on THIS map).
      return withRuntimeLegend({ ...entry, dvStatus, dvReason, filterSummary }, widget.id);
    });
    // legendKey is the read-trigger; includedLayerIdsForLegend is the filter trigger;
    // dynamicViewsKey is the dv-state re-render trigger.
    // filterVersion drives re-computation when filters change (already subscribed above).
    // shapesKey drives re-computation when spatial shapes change (already subscribed above).
    // Phase 118: the live zoom is now a recomputation trigger, so zoom-activity updates live.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [legendKey, includedLayerIdsForLegend, dynamicViewsKey, filterVersion, shapesKey, currentZoomForLegend, h3ViewsKey, boundaryViewsKey]);

  // v1.7 Phase 41 (PANEL-V17-06): session-only collapse state. NOT persisted to MapWidgetConfig.
  const [legendCollapsed, setLegendCollapsed] = useState<boolean>(false);

  // Eye-toggle handler for the in-map legend overlay — flips config.visible
  // (optimistic store update + debounce-free PATCH). The store change re-runs the
  // includedLayers memo + Effect 2, which adds/removes the OL layer from the map.
  const toggleLayerVisible = useLayerVisibilityToggle();

  // eligibleLayers — only excludes layers whose per-layer "info popup" toggle is off
  // (info_enabled === 0). All three spatial modes are supported by /api/info/query
  // (latlon → GEODIST; wkt/wkb → STXY_DISTANCE on the geometry column). Sort order
  // = ascending position (inherited from includedLayers).
  const eligibleLayers = useMemo<DashboardLayerDto[]>(() => {
    return includedLayers.filter((layer) => layer.info_enabled !== 0);
  }, [includedLayers]);

  // Names of tables for which this map widget has an eligible spatial-filter target
  // (Phase 30 hover-tooltip on draw buttons). Empty array signals "no targets configured"
  // → drawing produces no chip and no materialize (the phase context orphan-shape behavior).
  // WKB / incomplete targets are filtered out by isSpatialTargetEligible.
  const eligibleTargetTableNames = useMemo<string[]>(() => {
    const targets = getSpatialTargets({
      config: widget.config as Pick<MapWidgetConfig, "spatialTargets">,
    }).filter(isSpatialTargetEligible);
    return targets.map((t) => {
      const tbl = tables.find((x) => x.id === t.tableId);
      return tbl ? `${tbl.schema}.${tbl.name}` : `table ${t.tableId}`;
    });
  }, [widget.config, tables]);

  // Display-name resolver for InfoPopup dropdown. Matches the Map Layers panel / legend
  // naming: an operator-set config.name wins; otherwise fall back to `{schema.name} — {renderMode}`.
  const layerNameFor = useCallback((layer: DashboardLayerDto): string => {
    const custom = (layer.config as { name?: string }).name;
    if (typeof custom === "string" && custom.trim().length > 0) return custom.trim();
    const t = tables.find((tbl) => tbl.id === layer.table_id);
    const tableName = t ? `${t.schema}.${t.name}` : "(unset table)";
    const renderMode = (layer.config as { renderMode?: string }).renderMode ?? "raster";
    return `${tableName} — ${renderMode}`;
  }, [tables]);

  // ── Refs ─────────────────────────────────────────────────────────────────
  const containerRef = useRef<HTMLDivElement>(null);
  // PITFALL M-01 lock: mapRef guard prevents StrictMode double-construction.
  const mapRef = useRef<OlMap | null>(null);

  // Phase 160 (ZOOM-V24-04/05): auto-zoom to the filtered data. An ordinary fit (moveend publishes
  // to viewport sync like a user pan; config.defaultView untouched) and never at mount: the hook's
  // first settle is only a baseline. Re-runs when a visible layer's combo / dv view moves.
  useAutoZoomOnFilterChange({
    enabled: autoZoomEnabled,
    widgetId: widget.id,
    layers: includedLayers,
    viewsKey: `${comboViewsKey}||${dvComboViewsKey}||${dynamicViewsKey}`,
    zoomTo: (b) => {
      const map = mapRef.current;
      if (!map) return;
      fitViewToBounds(map.getView(), map.getSize(), b);
    },
  });

  const basemapLayerRef = useRef<TileLayer<OSM | XYZ> | null>(null);

  // Phase 12: keyed by DashboardLayer.id; preserves layer instances across re-renders
  // so we can imperatively add/remove via map.addLayer / map.removeLayer (M-01 lock).
  // PITFALL Pitfall 1: NEVER tear down all layers on list change — only add/remove delta.
  const imageLayersRef = useRef<Map<number, ImageLayer<ImageWMS>>>(new Map());
  const imageSourcesRef = useRef<Map<number, ImageWMS>>(new Map());
  // Phase 17-03 (follow-up): per-layer fingerprint of last-emitted WMS params.
  // OL's source.updateParams triggers an image reload unconditionally — even when params are
  // semantically unchanged. When filterVersion ticks for a filter on table A, Effect 3 iterates
  // ALL layers (including layers on table B with no filter activity). Without this guard the
  // table-B layer would re-issue a redundant WMS GetMap. The fingerprint compare skips the call
  // when nothing changed for that layer.
  const lastEmittedParamsRef = useRef<Map<number, string>>(new Map());
  // Phase 166: this map's h3 layers (render order) + the in-flight hexagon lookup.
  const h3LayersRef = useRef<DashboardLayerDto[]>([]);
  const h3ClickAbortRef = useRef<AbortController | null>(null);
  /** Top-most h3 layer drawn at `zoom` with a view on screen, or null. Reads stores imperatively. */
  const h3PickTarget = (
    zoom: number | undefined,
  ): { layer: DashboardLayerDto; viewName: string; resolution: number } | null => {
    for (const layer of h3LayersRef.current) {
      if (zoom !== undefined && !isLayerActiveAtZoom(layer.config as Partial<MapWidgetConfig>, zoom)) continue;
      const e = useH3LayerStore.getState().slots[h3Slot(widget.id, layer.id)];
      if (e && e.viewName && e.resolution !== null) return { layer, viewName: e.viewName, resolution: e.resolution };
    }
    return null;
  };
  // Phase 167: this map's boundaries layers (render order) + the in-flight polygon lookup.
  const boundaryLayersRef = useRef<DashboardLayerDto[]>([]);
  /** Top-most boundaries layer drawn at `zoom` with a view on screen, or null. Reads stores imperatively. */
  const boundaryPickTarget = (zoom: number | undefined): { layer: DashboardLayerDto; viewName: string } | null => {
    for (const layer of boundaryLayersRef.current) {
      if (zoom !== undefined && !isLayerActiveAtZoom(layer.config as Partial<MapWidgetConfig>, zoom)) continue;
      const e = useBoundaryLayerStore.getState().slots[boundarySlot(widget.id, layer.id)];
      if (e && e.viewName) return { layer, viewName: e.viewName };
    }
    return null;
  };
  // Phase 166: per-layer kind of the OL source currently on the map: "h3" | "std", and (Phase 167)
  // "bnd-v" (choropleth) / "bnd-o" (outlines) / "bnd-none" (no view yet) for boundaries layers.
  const layerKindRef = useRef<Map<number, string>>(new Map());
  /** Phase 167: the OL-source kind a layer needs right now (see layerKindRef). */
  const layerKindFor = (layer: DashboardLayerDto, cfg: Partial<MapWidgetConfig>): string => {
    if (isH3Layer(cfg)) return "h3";
    if (isBoundaryTableLayer(layer)) {
      const e = useBoundaryLayerStore.getState().slots[boundarySlot(widget.id, layer.id)];
      return e && e.viewName ? (e.hasValue ? "bnd-v" : "bnd-o") : "bnd-none";
    }
    return "std";
  };

  // GAP-24-01-A fix (Phase 24-04): per-layer ImageWMS source-listener unsubscriber map.
  // Keyed by DashboardLayer.id; value is a closure that calls source.un("imageloaderror", h)
  // + source.un("imageloadend", h) with the EXACT handler references captured at attach
  // time. Effect 2's REMOVE loop invokes the unsubscriber BEFORE map.removeLayer so a
  // delayed image-load callback cannot fire setTileLoadError on an orphan source after
  // the layer is gone from the React tree (root cause documented at the top of this
  // file). Effect 1's cleanup also clears this Map alongside imageLayersRef on unmount.
  const sourceListenerCleanupRef = useRef<Map<number, () => void>>(new Map());

  // quick-260608-rbq: per-layer boolean loading tracker. Keyed by DashboardLayer.id;
  // true = source is currently loading tiles. Aggregated into isMapLoading state via
  // recomputeLoading() called inside microtask-deferred handlers (same defer discipline
  // as handleTileError/handleTileLoadEnd — OL fires imageloadstart synchronously during
  // the render commit; synchronous setState corrupts the OL/React DOM tree → app blanks).
  // Cleared on unmount (Effect 1 cleanup) and per-layer on remove (cleanup closure).
  const loadingByLayerRef = useRef<Map<number, boolean>>(new Map());

  // GAP-24-02-A fix (Phase 24-06): mountedRef cleanup-gate. Set to true on mount;
  // Effect 1's cleanup flips it to false BEFORE map.setTarget(undefined) + map.dispose().
  // ALL async OL callbacks that could fire post-unmount guard with
  // `if (!mountedRef.current) return;` BEFORE any setState or OL DOM-touching call:
  //   1. imageLoadFunctionFor's xhr.onreadystatechange (XHR-based loader; OL renderFrame
  //      would otherwise call insertBefore on a detached container after src= mutation)
  //   2. handleTileError (defense-in-depth alongside GAP-24-01-A's listener cleanup)
  //   3. handleTileLoadEnd (same)
  //   4. Effect 6 singleclick post-await sites (info-query controller.signal.aborted
  //      check alone does not cover post-unmount where the React tree is gone)
  // Mirrors v1.3 Phase 15's materializeAbortRef threading pattern (LIFE-V13-04 lock).
  const mountedRef = useRef<boolean>(true);

  // Phase 104 (MAPSYNC-V119-04): true WHILE applying a sync-driven programmatic move, so the
  // resulting moveend does NOT re-publish (echo-loop guard). Ref, not state — must be readable
  // synchronously inside the moveend callback.
  const isSyncDrivenRef = useRef<boolean>(false);

  // ── Phase 29 (DRAW-V15-02 + V15-P-01 mode-guard FIRST-CODE-CHANGE) ────────
  // Component-local mode state. NOT in useSpatialFilterStore (out-of-Phase-27 scope per Phase 29 context).
  // The ref mirror (drawModeRef) is what Effect 6's singleclick handler reads imperatively — so
  // we do NOT have to widen Effect 6's deps array (which would tear down/recreate the listener
  // on every mode change). See Phase 29 research Pattern 6 + Pitfall 2 for the stale-closure trap.
  const [drawMode, setDrawMode] = useState<DrawMode>("info");
  const drawModeRef = useRef<DrawMode>("info");
  // previousModeRef tracks the last non-draw mode so drawend / ESC can auto-restore (DRAW-V15-02).
  // Updated ONLY when drawMode transitions to a non-draw value (pan / info); draw modes leave it alone.
  const previousModeRef = useRef<DrawMode>("info");
  // Phase 163: the measure tool (own layer + Draw; never a filter). Created the first time
  // Measure is armed; disposed with the map.
  const measureRef = useRef<MeasureController | null>(null);
  const [measureCount, setMeasureCount] = useState(0);
  const measurePref = useMeasurePrefStore((st) => st.byWidget[widget.id]) ?? MEASURE_DEFAULT;
  const measureUnitsRef = useRef(measurePref.units);
  measureUnitsRef.current = measurePref.units;

  // ── Phase 158 (RADIUS-V23-02..05): radius-from-point arming ──────────────
  // The toolbar's Radius button opens RadiusPrompt instead of switching mode; OK arms radius
  // mode with the confirmed radius. armedRadiusRef is what the placement listener reads
  // (no listener re-registration on every inline edit); armedRadius state drives the inline
  // field. radiusArmCount keys the inline field so every arming starts from fresh text.
  // The remembered radius lives only in the per-widget pref store (never a global store).
  const [radiusPromptOpen, setRadiusPromptOpen] = useState(false);
  const [armedRadius, setArmedRadius] = useState<RadiusChoice | null>(null);
  const armedRadiusRef = useRef<RadiusChoice | null>(null);
  const [radiusArmCount, setRadiusArmCount] = useState(0);
  const radiusPref = useRadiusPrefStore((st) => st.byWidget[widget.id]) ?? RADIUS_DEFAULT;

  // ── Phase 171 (CORR-V26-01/02): corridor line + width ───────────────────
  // corridor mode sketches a line (buildCorridorDraw); the finished line becomes pendingCorridor
  // (lon/lat) and the Width strip appears beside Draw corridor. corridorWidth is the width being
  // typed (previewed live on corridorPreview*); Apply adds ONE shape, Cancel / Esc discards it.
  // The width remembered per map lives only in useCorridorPrefStore.
  const [pendingCorridor, setPendingCorridor] = useState<LonLat[] | null>(null);
  const pendingCorridorRef = useRef<LonLat[] | null>(null);
  pendingCorridorRef.current = pendingCorridor;
  const [corridorWidth, setCorridorWidth] = useState<RadiusChoice | null>(null);
  const [corridorCount, setCorridorCount] = useState(0);
  const corridorPreviewLayerRef = useRef<VectorLayer<VectorSource> | null>(null);
  const corridorPreviewSourceRef = useRef<VectorSource | null>(null);

  // ── Phase 162 (ADDR-V24-01/03): address search ──────────────────────────
  // Shown only when this map's "Show address search" setting is on AND the server says a
  // provider is set up (status loaded only for maps with the setting on). mapWidth comes from
  // Effect 1's ResizeObserver (0 = not measured yet = not narrow). The pin lives on its own
  // vector layer, created lazily on the first pick, above the drawn shapes.
  const showAddressSearchSetting = getShowAddressSearch(widget.config as MapWidgetConfig);
  const geocodeStatus = useGeocodeStatusStore((st) => st.status);
  const searchShown = showAddressSearchSetting && !!geocodeStatus?.enabled;
  const [mapWidth, setMapWidth] = useState(0);
  // 162-09: beside a top-corner Layers panel the box fills the gap (or shows the magnifier).
  const searchLayout = searchBoxLayout(
    mapWidth,
    getLegendPanelEnabled(widget.config as MapWidgetConfig)
      ? getLegendPanelCorner(widget.config as MapWidgetConfig)
      : null,
  );
  const narrow = searchLayout.narrow;
  const searchPlacement =
    searchLayout.left !== undefined ? { left: searchLayout.left, width: searchLayout.width } : undefined;
  // 162-07: the suggestion list shows only the rows that fit in about half the map height.
  const [mapHeight, setMapHeight] = useState(0);
  const suggestionRows = suggestionRowsFor(mapHeight);
  const pinLayerRef = useRef<VectorLayer<VectorSource> | null>(null);
  const pinSourceRef = useRef<VectorSource | null>(null);
  // Phase 172: the Nearest tool's own layer (picked-point pin + selected-record ring).
  const nearestLayerRef = useRef<VectorLayer<VectorSource> | null>(null);
  const nearestSourceRef = useRef<VectorSource | null>(null);
  const [pinned, setPinned] = useState<GeocodeResult | null>(null);
  // 162-08: set once 'Radius filter here' placed its circle; the action hides until the next pick or clear.
  const [radiusPlacedFor, setRadiusPlacedFor] = useState<GeocodeResult | null>(null);
  // 162-07: Effect 7 (shape sync) reads the pin through a ref and re-runs on this primitive key.
  const pinnedRef = useRef<GeocodeResult | null>(null);
  pinnedRef.current = pinned;
  const pinKey = pinned ? `${pinned.lon},${pinned.lat}` : "";

  // ── Phase 29 (SHAPE-V15-01..03): Vector overlay refs ─────────────────────
  // vectorLayerRef + vectorSourceRef are set in Effect 1 and disposed in Effect 1's cleanup.
  // shapeOverlaysRef tracks per-shape persistent measurement-pill Overlays (one per committed
  // shape). Cleared atomically in Effect 7 on shape removal AND in Effect 1's cleanup.
  const vectorLayerRef = useRef<VectorLayer<VectorSource> | null>(null);
  const vectorSourceRef = useRef<VectorSource | null>(null);
  const shapeOverlaysRef = useRef<Map<string, Overlay>>(new Map());
  // quick-260608-j5k: live handles for the opt-in ScaleLine + FullScreen controls so a
  // config toggle can add/remove them without remounting the map (see the sync effect below).
  const scaleLineRef = useRef<ScaleLine | null>(null);
  const fullScreenRef = useRef<FullScreen | null>(null);

  // ── Phase 29 (DRAW-V15-04): Active Draw interaction ref ──────────────────
  // Set by Effect 8 on mode change to a draw mode; null otherwise. Used by the ESC
  // keydown handler to call abortDrawing() without going through state.
  const drawRef = useRef<Draw | null>(null);

  // Timestamp of the most recent OL Draw `drawend` event. Effect 6 (info-popup
  // singleclick) checks this and suppresses any click within ~350ms — that window
  // covers OL's 250ms singleclick debounce, so the click that COMPLETED a draw
  // (and synchronously restored drawMode to "info" / "pan") does not pop the info
  // popup. Without this guard the V15-P-01 mode-guard misses the case: by the
  // time the singleclick handler reads drawModeRef, mode has already been restored.
  const lastDrawEndAtRef = useRef<number>(0);
  // Phase 161 (EDIT-V24-01): time the last handled edit gesture ended (drag, Alt-click). The
  // selection listener ignores the trailing singleclick of that same gesture (350 ms window).
  const lastEditGestureAtRef = useRef<number>(0);
  // Phase 161: the mounted ShapeEditInteraction while the Edit shapes mode is on; null otherwise.
  const editRef = useRef<ShapeEditInteraction | null>(null);

  // ── Phase 29 (SHAPE-V15-04): Selection state ──────────────────────────────
  // Component-local — NOT in useSpatialFilterStore (Plan 27 store stays unmodified).
  // The ref mirror lets the VectorLayer style function read the current selection
  // without re-running the entire Effect 1 setup on every selection change.
  const [selectedShapeId, setSelectedShapeId] = useState<string | null>(null);
  const selectedShapeIdRef = useRef<string | null>(null);
  // Phase 161 (EDIT-V24-05): the selected shape itself (re-renders when it is edited).
  const selectedShape = useSpatialFilterStore((s) =>
    selectedShapeId ? s.shapes.find((sh) => sh.id === selectedShapeId) : undefined,
  );

  // ── Phase 21 Info Popup refs ─────────────────────────────────────────────
  // popupContainerRef: rendered in JSX so it exists in DOM before map.addOverlay() (Pitfall 1).
  // infoQueryAbortRef: per-click AbortController (mirrors materializeAbortRef V13-P-10 lock).
  const popupContainerRef = useRef<HTMLDivElement>(null);
  const overlayRef = useRef<Overlay | null>(null);
  const infoQueryAbortRef = useRef<AbortController | null>(null);
  // Phase 160 (ZOOM-V24-01): one in-flight "Zoom to layer" extent request per map; a newer
  // click aborts the older one so a stale box never fits over a newer one.
  const zoomAbortRef = useRef<AbortController | null>(null);

  // Debounce timestamp for tile-error toast (2s burst window).
  const lastToastAtRef = useRef<number>(0);

  // Phase 159 (DARKMAP-V23-03): blank-render guard + latest-value mirrors its getContext reads.
  const blankGuardRef = useRef<MapBlankGuard | null>(null);
  const appThemeRef = useRef<string>(appTheme);
  appThemeRef.current = appTheme;
  const effectiveBasemapRef = useRef<string | undefined>(effectiveBasemap);
  effectiveBasemapRef.current = effectiveBasemap;
  // Previous arm-trigger values: a mount is not a change (StrictMode's re-run compares equal).
  const prevFilterArmKeyRef = useRef<string | null>(null);
  const prevThemeArmRef = useRef<string | null>(null);

  // ── Local state ──────────────────────────────────────────────────────────
  const [tileLoadError, setTileLoadError] = useState<TileErrorState>(null);
  const [errorOverlayDismissed, setErrorOverlayDismissed] = useState(false);
  // Phase 35 (DV-V16-13/14): "Some layers over threshold" overlay state. Set by Effect 2's
  // post-loop reconciliation after counting layers whose dv-bound + non-materialized status
  // caused buildWmsParams to return null. The overlay surfaces silently — no toast fires
  // per the locked status-aware-rendering taxonomy (Phase 35 context §"Status → render mapping").
  const [hasOverThresholdLayers, setHasOverThresholdLayers] = useState<boolean>(false);
  // quick-260608-rbq: aggregate loading state. True when ANY configured layer's ImageWMS
  // source is mid-load. Drives the top-center "Loading…" badge render (badge shows iff
  // isMapLoading && getShowLoadingIndicator(widgetConfig)). Recomputed inside microtask-
  // deferred handlers via recomputeLoading() — same OL-fires-synchronously-during-commit
  // discipline as handleTileError/handleTileLoadEnd.
  const [isMapLoading, setIsMapLoading] = useState<boolean>(false);
  // Phase 174 (TPLAY-V26-04): publish the aggregate loading state dashboard-wide so the timeline player can
  // wait for this map to finish drawing a frame; cleared on unmount.
  useEffect(() => {
    useMapRenderBusyStore.getState().setBusy(widget.id, isMapLoading);
  }, [widget.id, isMapLoading]);
  useEffect(() => () => useMapRenderBusyStore.getState().setBusy(widget.id, false), [widget.id]);

  // ── Transparent placeholder (Fix C — loop prevention) ────────────────────
  const TRANSPARENT_PLACEHOLDER =
    "data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=";

  // ── XHR imageLoadFunction factory ────────────────────────────────────────
  // Fix E (11-10 deviation): XHR + arraybuffer + base64 instead of fetch+blob.
  // withCredentials=true sends session cookie for same-origin /api/wms proxy.
  // DO NOT set crossOrigin on ImageWMS — that strips cookies.
  const imageLoadFunctionFor = useCallback(
    () =>
      (image: any, src: string) => {
        const xhr = new XMLHttpRequest();
        xhr.open("GET", src, true);
        xhr.withCredentials = true;
        xhr.responseType = "arraybuffer";
        xhr.onreadystatechange = () => {
          if (xhr.readyState !== 4) return;
          // GAP-24-02-A fix (Phase 24-06): bail out if the component has unmounted.
          // Setting image.getImage().src below triggers OL's internal renderFrame, which
          // calls insertBefore on the parent container. If Effect 1's cleanup already ran
          // (map.setTarget(undefined) detached the container), insertBefore throws
          // NotFoundError. The guard prevents the chain.
          if (!mountedRef.current) return;
          // Post-VERIFY fix (live UAT, dv-binding follow-up): also guard against the
          // case where the component is STILL mounted but the OL container is detached
          // from the DOM (observed when react-grid-layout reflows widgets as a new map
          // is added — the existing widget's container is briefly orphaned during the
          // reconciliation tick). image.getImage().src in that window triggers OL's
          // renderFrame → insertBefore on a node whose tracked sibling has been moved,
          // which crashes the entire React tree (NotFoundError bubbles past the
          // WidgetErrorBoundary's recovery render). Node.isConnected returns false for
          // detached nodes; defer + re-check on next microtask gives react-grid-layout
          // a chance to re-attach.
          if (!containerRef.current || !containerRef.current.isConnected) {
            // Drop this tile silently — the next render cycle will trigger a fresh load
            // once the container is re-attached. Avoids src assignment on an orphan OL.
            return;
          }
          if (xhr.status === 401) {
            window.dispatchEvent(new CustomEvent(UNAUTHORIZED_EVENT));
            queueMicrotask(() => {
              if (!mountedRef.current) return;
              if (!containerRef.current?.isConnected) return;
              image.getImage().src = TRANSPARENT_PLACEHOLDER;
            });
            return;
          }
          if (xhr.status < 200 || xhr.status >= 300) {
            queueMicrotask(() => {
              if (!mountedRef.current) return;
              if (!containerRef.current?.isConnected) return;
              image.getImage().src = TRANSPARENT_PLACEHOLDER;
            });
            return;
          }
          const b64 = arrayBufferToBase64(xhr.response as ArrayBuffer);
          // Microtask defer (same rationale as the error paths above): if the XHR
          // resolves while React + react-grid-layout are mid-reconciliation (e.g. the
          // operator just added a second map widget), assigning src synchronously can
          // crash OL's renderFrame at insertBefore. Defer until the current commit
          // settles, then re-check mount + container attachment.
          queueMicrotask(() => {
            if (!mountedRef.current) return;
            if (!containerRef.current?.isConnected) return;
            image.getImage().src = "data:image/png;base64," + b64;
          });
        };
        xhr.send();
      },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  // ── Effect 1: Mount / unmount the OL Map exactly once (M-01 lock) ────────
  useEffect(() => {
    // GAP-24-06-A fix: re-arm mountedRef on every Effect 1 run. The cleanup return
    // below flips mountedRef.current = false (GAP-24-02-A protection). React 18
    // StrictMode in dev runs mount → cleanup → mount on the SAME hook state, and
    // useRef preserves `.current` across that cycle — so without this re-arm the
    // SECOND mount inherits a stale `false`, every XHR/imageload callback short-
    // circuits, and WMS image bytes arrive but never get applied to the OL layer
    // (request succeeds, map paints blank). The initial useRef(true) only runs on
    // the FIRST mount; this line covers all subsequent ones.
    mountedRef.current = true;
    // PITFALL M-01 lock: StrictMode guard — second invocation is a no-op.
    if (mapRef.current) return;
    if (!containerRef.current) return;

    const basemapSource = basemapSourceFor(effectiveBasemap);
    // className isolates the basemap in its OWN OL canvas container so a CSS
    // filter on the wrapper hits the basemap alone, not the WMS layers above it.
    // Fixed for the layer's lifetime (OL has no setter, and reuse compares
    // container.className === layer.getClassName()) — the per-basemap variant
    // class lives on our .widget-map-canvas wrapper instead.
    const basemapLayer = new TileLayer({ source: basemapSource, className: BASEMAP_LAYER_CLASS });
    basemapLayerRef.current = basemapLayer as TileLayer<OSM | XYZ>;

    // quick-260608-j5k: the opt-in ScaleLine + FullScreen controls are NOT constructed here.
    // The map is built once (M-01 invariant, empty deps), so wiring them at mount would mean a
    // config toggle only took effect on the next remount. Instead a dedicated sync effect below
    // adds/removes them live via map.addControl/removeControl keyed on the config flags.
    const extraControls: Control[] = [new Attribution({ collapsible: true, collapsed: true })];

    const map = new OlMap({
      target: containerRef.current,
      layers: [basemapLayer],
      // Disable the default OL Zoom control — replaced by the custom MapZoomToolbar
      // React overlay (visual parity with MapDrawToolbar). attribution stays disabled
      // here and is added explicitly via Attribution() below so its collapsed state
      // is configurable.
      controls: defaultControls({ attribution: false, zoom: false }).extend(extraControls),
      view: new OlView({
        // PITFALL M-03 lock: EPSG:3857 locked for all OL views.
        projection: "EPSG:3857",
        // Phase 112 (MAPVIEW-V121-02/-03): saved default, else world view. Applied at
        // CONSTRUCTION — see the initialView derivation at component scope above.
        center: initialView.center,
        zoom: initialView.zoom,
      }),
    });

    mapRef.current = map;

    // ── Phase 29 (SHAPE-V15-01): VectorLayer + VectorSource for committed shapes ─
    // Pitfall 6 lock: zIndex 10000 puts shapes above all WMS image layers (max ~1000).
    // The style function uses one token palette for every shape type (158-06) and reads
    // selectedShapeIdRef for the selected widths.
    const vectorSource = new VectorSource();
    vectorSourceRef.current = vectorSource;
    const vectorLayer = new VectorLayer({
      source: vectorSource,
      zIndex: 10000,
      style: (feature) => {
        // 158-06 (operator review): every shape type shares one palette from the theme tokens
        // (--accent-2 outline over a --bg edge). Read per call so theme/brand changes apply on
        // the next render (see the token observer effect below).
        const colors = readShapeColors();
        const isSelected = feature.getId() === selectedShapeIdRef.current;
        // OL paints Style[] in order: the wider edge (with the fill) first, the outline on top.
        const edgeStyle = new Style({
          fill: new Fill({ color: isSelected ? colors.fillSelected : colors.fill }),
          stroke: new Stroke({ color: colors.edge, width: isSelected ? 5 : 4 }),
        });
        const outlineStyle = new Style({
          stroke: new Stroke({ color: colors.stroke, width: isSelected ? 3 : 2 }),
        });
        const styles = [edgeStyle, outlineStyle];
        // Phase 171: a corridor also shows its centre line (dashed, same palette). During an edit
        // drag the live line sits on the feature (LIVE_CORRIDOR_PROP); otherwise it is the store's.
        let corridor: CorridorLine | undefined;
        if (feature.get("shapeType") === "corridor") {
          const id = feature.getId();
          corridor =
            (feature.get(LIVE_CORRIDOR_PROP) as CorridorLine | undefined) ??
            useSpatialFilterStore.getState().shapes.find((sh) => sh.id === id)?.corridor;
          if (corridor) {
            styles.push(
              new Style({
                geometry: new OlLineString(corridorLineXY(corridor)),
                stroke: new Stroke({ color: colors.stroke, width: isSelected ? 2 : 1.5, lineDash: [6, 4] }),
              }),
            );
          }
        }
        // Phase 161 (EDIT-V24-08): edit handles, only for the selected shape in edit mode. Same
        // palette as the shape: --accent-2 handles with the --bg edge; lasso "add point"
        // handles (edge midpoints) in the inverse so they read as a different kind of handle.
        if (isSelected && drawModeRef.current === "edit") {
          const id = feature.getId();
          const shape = useSpatialFilterStore.getState().shapes.find((sh) => sh.id === id);
          const geom = feature.getGeometry() as Polygon | undefined;
          // 167-04: hexagon / boundary picks are never reshaped, so they get no handles (a boundary
          // can be a MultiPolygon, whose coordinates editHandles does not expect).
          if (shape && geom && typeof geom.getCoordinates === "function" && shape.type !== "h3" && shape.type !== "boundary") {
            const { points, midpoints } = editHandles({
              shape: corridor ? { ...shape, corridor } : shape,
              coords: geom.getCoordinates(),
            });
            styles.push(
              new Style({
                geometry: new MultiPoint(points),
                image: new CircleStyle({
                  radius: 5,
                  fill: new Fill({ color: colors.stroke }),
                  stroke: new Stroke({ color: colors.edge, width: 2 }),
                }),
              }),
            );
            if (midpoints.length > 0) {
              styles.push(
                new Style({
                  geometry: new MultiPoint(midpoints),
                  image: new CircleStyle({
                    radius: 4,
                    fill: new Fill({ color: colors.edge }),
                    stroke: new Stroke({ color: colors.stroke, width: 2 }),
                  }),
                }),
              );
            }
          }
        }
        return styles;
      },
    });
    vectorLayerRef.current = vectorLayer;
    map.addLayer(vectorLayer);

    // Fix D: ResizeObserver handles zero-size container on mount (see Phase 11 Fix D notes).
    const ro = new ResizeObserver(() => {
      map.updateSize();
      // 162: same observer feeds the search box's narrow mode; a second observer would break
      // the Fix D spec mock (it keeps only the last instance). 162-07: height feeds the list rows.
      if (mountedRef.current) {
        setMapWidth(containerRef.current?.clientWidth ?? 0);
        setMapHeight(containerRef.current?.clientHeight ?? 0);
      }
    });
    ro.observe(containerRef.current);

    const rafHandle = requestAnimationFrame(() => {
      map.updateSize();
    });

    // Cleanup: PITFALL M-01 lock.
    return () => {
      // GAP-24-02-A fix (Phase 24-06): flip mountedRef FIRST so any in-flight async
      // callback (XHR onreadystatechange, OL imageloaderror/imageloadend, Effect 6
      // post-await sites) sees mountedRef.current === false BEFORE we touch the OL
      // map or detach the container. Without this, an XHR resolving mid-teardown
      // would still mutate image.getImage().src → OL renderFrame → insertBefore on
      // an orphan parent → NotFoundError → unboundary'd React tree blanks the app.
      mountedRef.current = false;
      cancelAnimationFrame(rafHandle);
      ro.disconnect();
      // GAP-24-01-A fix (Phase 24-04): unsubscribe ALL ImageWMS source listeners BEFORE
      // disposing the map. Mirrors the per-layer cleanup in Effect 2's REMOVE loop, but
      // covers the unmount path too — without this, any in-flight image-load completing
      // after map.dispose() could still fire setState on the unmounting component.
      // Pair this with the imageLayersRef + imageSourcesRef + sourceListenerCleanupRef
      // clears below so the next mount starts with empty bookkeeping.
      for (const cleanup of sourceListenerCleanupRef.current.values()) {
        try { cleanup(); } catch { /* listener already detached; ignore */ }
      }
      // Phase 29 (Pitfall 3 ghost-overlay): remove every per-shape persistent overlay BEFORE
      // map disposal. Without this, leftover Overlay elements survive map.dispose() and any
      // future re-mount inherits stale DOM nodes (and the map.removeOverlay calls in Effect 7
      // never fire for the previous instance's overlays).
      for (const overlay of shapeOverlaysRef.current.values()) {
        try { map.removeOverlay(overlay); } catch { /* already detached; ignore */ }
      }
      shapeOverlaysRef.current.clear();
      // Phase 163: the measure layer, Draw and labels belong to this map.
      measureRef.current?.dispose();
      measureRef.current = null;
      // quick-260608-j5k: drop the opt-in control handles — map.dispose() tears the controls
      // down with the map, so the next mount must start from null and re-add via the sync effect.
      scaleLineRef.current = null;
      fullScreenRef.current = null;
      map.setTarget(undefined);
      map.dispose();
      mapRef.current = null;
      basemapLayerRef.current = null;
      vectorLayerRef.current = null;
      vectorSourceRef.current = null;
      // 162: the pin layer belonged to the disposed map; the next pick creates a fresh one.
      pinLayerRef.current = null;
      pinSourceRef.current = null;
      nearestLayerRef.current = null;
      nearestSourceRef.current = null;
      // Phase 171: same for the pending-corridor preview layer.
      corridorPreviewLayerRef.current = null;
      corridorPreviewSourceRef.current = null;
      // Clear per-layer refs on map disposal.
      imageLayersRef.current.clear();
      imageSourcesRef.current.clear();
      sourceListenerCleanupRef.current.clear();
      lastEmittedParamsRef.current.clear();
      // quick-260608-rbq: clear the per-layer loading tracker on unmount.
      loadingByLayerRef.current.clear();
      // Phase 21: abort any in-flight info request; clear ref.
      infoQueryAbortRef.current?.abort();
      infoQueryAbortRef.current = null;
      // Phase 160: abort any in-flight zoom-to-layer extent request.
      zoomAbortRef.current?.abort();
      zoomAbortRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── Phase 159 (DARKMAP-V23-03): blank-render guard ────────────────────────
  // Declared right after Effect 1 so mapRef is set. The guard is silent unless armed (the
  // filter/theme arm effects after Effect 4): armed, it checks the next rendercomplete (or a
  // 10 s deadline) and, when a map with visible layers draws blank, console.warns a
  // "[kbi-map-blank]" diagnostic and re-renders once. StrictMode's mount -> cleanup -> mount
  // disposes the first guard with the first map and creates a new one for the new map.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const guard = createMapBlankGuard({
      map,
      widgetId: widget.id,
      ignoreLayer: (l) => l === vectorLayerRef.current,
      getContext: () => {
        const turns = useAiSessionStore.getState().turns ?? [];
        let lastAiFilterTurnId: string | null = null;
        for (let i = turns.length - 1; i >= 0; i--) {
          if (turns[i].entries.some((e) => (e.filterDeltas?.length ?? 0) > 0)) {
            lastAiFilterTurnId = turns[i].id;
            break;
          }
        }
        return {
          theme: appThemeRef.current,
          basemap: effectiveBasemapRef.current,
          filterVersion: useFilterStore.getState().filterVersion,
          lastAiFilterTurnId,
        };
      },
    });
    blankGuardRef.current = guard;
    return () => {
      guard.dispose();
      blankGuardRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── quick-260608-j5k: opt-in map controls (ScaleLine + FullScreen) live sync ──
  // Runs on mount AND whenever either config toggle flips. Adds/removes the controls
  // on the live map via addControl/removeControl, so enabling the checkbox in the config
  // panel shows the control immediately — no widget remount required. (M-01 governs the
  // OL map instance lifecycle; these controls are detachable and managed independently.)
  // Each control is created at most once (ref guard) and removed when its flag goes false.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    if (showScaleBarFlag && !scaleLineRef.current) {
      const ctrl = new ScaleLine();
      scaleLineRef.current = ctrl;
      map.addControl(ctrl);
    } else if (!showScaleBarFlag && scaleLineRef.current) {
      map.removeControl(scaleLineRef.current);
      scaleLineRef.current = null;
    }

    if (showFullscreenFlag && !fullScreenRef.current && containerRef.current) {
      // FullScreen targets the widget's map container (NOT document.body) so fullscreen fills
      // the dashboard grid cell and exiting restores the OL layout.
      const ctrl = new FullScreen({ source: containerRef.current });
      fullScreenRef.current = ctrl;
      map.addControl(ctrl);
    } else if (!showFullscreenFlag && fullScreenRef.current) {
      map.removeControl(fullScreenRef.current);
      fullScreenRef.current = null;
    }
  }, [showScaleBarFlag, showFullscreenFlag]);

  // ── Phase 29: drawModeRef mirror sync ────────────────────────────────────
  // Effect runs on every drawMode change; updates the ref so Effect 6's singleclick
  // handler can read the current mode without being in Effect 6's deps array.
  useEffect(() => {
    drawModeRef.current = drawMode;
  }, [drawMode]);

  // ── Phase 29 (SHAPE-V15-04): selectedShapeIdRef mirror + style re-render ─
  // Updates the ref so the VectorLayer style function reads current selection imperatively.
  // Calls vectorLayer.changed() to force a style re-evaluation across all features
  // (the style function is invoked on every layer.changed()).
  // Phase 161: also on drawMode, so edit handles appear / disappear with the Edit shapes mode.
  // Cursor owner in edit mode is the ShapeEditInteraction (hover cursors over handles). It
  // leaves the cursor alone when nothing is selected, so a selection change in edit mode resets
  // a stale hover cursor here. The cursor effect below only sets "" on entering edit mode.
  useEffect(() => {
    selectedShapeIdRef.current = selectedShapeId;
    vectorLayerRef.current?.changed();
    if (drawMode === "edit") {
      const viewport = mapRef.current?.getViewport();
      if (viewport) viewport.style.cursor = "";
    }
  }, [selectedShapeId, drawMode]);

  // ── 158-06: re-style drawn shapes when the theme or brand tokens change ──
  // The style function reads --accent-2 / --bg per call; the theme toggle flips data-theme and
  // applyBrandTokens rewrites inline tokens on <html>, so watch both and force a re-render.
  useEffect(() => {
    if (typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(() => {
      vectorLayerRef.current?.changed();
      pinLayerRef.current?.changed();
      corridorPreviewLayerRef.current?.changed();
      nearestLayerRef.current?.changed();
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "style"] });
    return () => observer.disconnect();
  }, []);

  // ── Phase 29: test seam — setdrawmode custom event ─────────────────────
  // Allows vitest specs to drive drawMode without a real toolbar (Plan 02 adds that).
  // Only active when containerRef is mounted; harmless in production (no emitter outside tests).
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const handleTestMode = (e: Event) => {
      const mode = (e as CustomEvent<DrawMode>).detail;
      if (mode) setDrawMode(mode);
    };
    container.addEventListener("setdrawmode", handleTestMode);
    return () => {
      container.removeEventListener("setdrawmode", handleTestMode);
    };
  }, []);

  // ── Phase 29: previousModeRef tracker ────────────────────────────────────
  // Captures the last non-draw mode (Pan / Info) so drawend (Plan 04) and ESC (Plan 04)
  // can auto-restore via setDrawMode(previousModeRef.current).
  useEffect(() => {
    if (
      drawMode === "bbox" ||
      drawMode === "lasso" ||
      drawMode === "circle" ||
      drawMode === "radius" ||
      drawMode === "corridor" ||
      drawMode === "edit" ||
      drawMode === "measure" ||
      drawMode === "nearest"
    ) return;
    previousModeRef.current = drawMode;
  }, [drawMode]);

  // ── Phase 29 (V15-P-02): cursor management ──────────────────────────────
  // Single useEffect dep on drawMode. Cleanup return covers mode-change AND unmount paths.
  useEffect(() => {
    const viewport = mapRef.current?.getViewport();
    if (!viewport) return;
    const cursor =
      drawMode === "pan" ? "grab" :
      drawMode === "bbox" || drawMode === "lasso" || drawMode === "circle" || drawMode === "radius" ||
      drawMode === "corridor" || drawMode === "measure" || drawMode === "nearest" ? "crosshair" :
      // Edit (Phase 161) and info: "". In edit mode the ShapeEditInteraction sets hover cursors.
      "";
    viewport.style.cursor = cursor;
    return () => {
      viewport.style.cursor = "";
    };
  }, [drawMode]);

  // ── Effect 2: Layer-stack reconciliation — add / remove / update opacity ───
  // PITFALL Pitfall 1: NEVER dispose the map. Use map.addLayer / map.removeLayer imperatively.
  // CRITICAL FIX: reads layer.table_id (top-level DashboardLayerDto field).
  // Phase 12 stores tableId as a SQLite column on dashboard_layers, NOT inside the JSON config blob.
  // The config field for tableId is always undefined in Phase 12 — use the top-level DTO field.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    // Old-config Phase 11 widgets are handled by the reconfigure overlay.
    if (isOldPhase11Config(widgetConfig)) return;

    const desired = new Set(includedLayers.map((l) => l.id));
    const existing = imageLayersRef.current;
    // Phase 35 (DV-V16-13/14): count layers omitted from the visible stack because
    // their dv binding is non-materialized (pending/over_threshold/error). Surface
    // via "Some layers over threshold" overlay at end of effect.
    let overThresholdCount = 0;

    // Detach one OL layer + its source listeners (same steps as the REMOVE loop below).
    const removeOlLayer = (id: number) => {
      const stale = existing.get(id);
      if (!stale) return;
      const cleanup = sourceListenerCleanupRef.current.get(id);
      if (cleanup) {
        try { cleanup(); } catch { /* listener already detached; ignore */ }
        sourceListenerCleanupRef.current.delete(id);
      }
      lastEmittedParamsRef.current.delete(id);
      map.removeLayer(stale);
      existing.delete(id);
      imageSourcesRef.current.delete(id);
    };

    // 1. REMOVE layers no longer included or no longer visible.
    for (const [id, imageLayer] of existing) {
      if (!desired.has(id)) {
        // GAP-24-01-A fix (Phase 24-04): unsubscribe the ImageWMS source's
        // "imageloaderror" + "imageloadend" listeners BEFORE map.removeLayer fires.
        // Without this, an in-flight image-load completing after removal would invoke
        // handleTileError / handleTileLoadEnd against the still-mounted component on
        // a half-detached source object, throwing an uncaught exception that React
        // (with no ErrorBoundary in this app) handles by unmounting the entire root
        // tree → blank dark-blue screen. The cleanup closure was captured at attach
        // time in the ADD branch below and holds the exact handler references OL
        // needs to identify-and-detach each listener.
        const cleanup = sourceListenerCleanupRef.current.get(id);
        if (cleanup) {
          try { cleanup(); } catch { /* listener already detached; ignore */ }
          sourceListenerCleanupRef.current.delete(id);
        }
        // Phase 17-03 follow-up: drop fingerprint so a future re-add doesn't see stale params.
        lastEmittedParamsRef.current.delete(id);
        map.removeLayer(imageLayer);
        existing.delete(id);
        imageSourcesRef.current.delete(id);
      }
    }

    // 2. ADD newly-included layers (PITFALL Pitfall 1: addLayer, not dispose+rebuild).
    for (const layer of includedLayers) {
      // Phase 35 (DV-V16-13): even already-added layers must be re-checked when their dv
      // status changes — Effect 2 fires when dynamicViewsKey moves. A previously-materialized
      // dv layer that flips to non-materialized must be REMOVED from the visible stack.
      const cfg = layer.config as Record<string, unknown>;
      // GAP-54-01 (TRACKFIX-V19-01): track_config is a TOP-LEVEL DashboardLayerDto column,
      // not a key inside layer.config. isConfigComplete's track branch reads config.track_config,
      // so merge the top-level field in before the gate — mirrors LayersModal:557-561 (form
      // edit merge) and the buildWmsParams call at ~1079 (already reads layer.track_config).
      const cfgForGate = { ...cfg, track_config: layer.track_config };
      if (!isConfigComplete(cfgForGate as Partial<MapWidgetConfig>)) continue;

      // CRITICAL FIX: use top-level `layer.table_id` (DashboardLayerDto column, Phase 12+).
      // The config-embedded tableId is always undefined in Phase 12.
      const tableId = layer.table_id;

      // Skip until `tables` has loaded; PT16-C: viewName resolution AFTER tableMeta guard.
      const tableMeta = tables.find((t) => t.id === tableId);
      if (!tableMeta) continue;
      const rawTableRef = `${tableMeta.schema}.${tableMeta.name}`;

      // Phase 35 (DV-V16-13) — per-layer dv lookup BEFORE buildWmsParams call.
      // Imperative .getState() snapshot at effect-fire time (PITFALL C-02 pattern: same as
      // resolveLayerViewName below). dynamicViewsKey selector at top of component
      // is the dep-array trigger; the imperative read here gets the same-tick snapshot.
      const dvEntry =
        layer.dynamic_view_id !== null && layer.dynamic_view_id !== undefined
          ? useDynamicViewStore.getState().views[layer.dynamic_view_id]
          : undefined;
      const dvVersion =
        layer.dynamic_view_id !== null && layer.dynamic_view_id !== undefined
          ? useDynamicViewStore.getState().dynamicViewVersion
          : undefined;

      // Phase 94 (FSCOPE-V118-03): dv-combo → raw-dv precedence. Replaces Phase 63.1 filterViewStore.dvViews read.
      // When this layer's dv has an active combo entry (materializing===false + non-empty viewName) in
      // filterCombinationStore.vizToHash["l:<id>"] → registry[hash], FROM-swap to the combo view with
      // the combo entry's materializeVersion as _mv. Else fall through to raw-dv dvEntry/dvVersion.
      let resolvedDvEntry = dvEntry !== undefined ? { status: dvEntry.status, viewName: dvEntry.viewName } : undefined;
      let resolvedDvVersion = dvVersion;
      if (layer.dynamic_view_id !== null && layer.dynamic_view_id !== undefined) {
        const dvLayerVizKey = `l:${layer.id}`;
        const dvComboHash = useFilterCombinationStore.getState().vizToHash[dvLayerVizKey];
        const dvComboEntry =
          dvComboHash && !dvComboHash.endsWith(`:${NOFILTER_SENTINEL}`)
            ? useFilterCombinationStore.getState().registry[dvComboHash]
            : undefined;
        if (dvComboEntry && !dvComboEntry.materializing && dvComboEntry.viewName) {
          resolvedDvEntry = { status: "materialized", viewName: dvComboEntry.viewName };
          resolvedDvVersion = dvComboEntry.materializeVersion;
        }
      }

      // Phase 92 (READ-V118-02): per-layer combination view snapshot (replaces filterViewStore.views[tableId]).
      // Filters NEVER travel in the WMS request — only the view NAME changes. undefined/NOFILTER → base table.
      const layerVizKey = `l:${layer.id}`;
      const comboHash = useFilterCombinationStore.getState().vizToHash[layerVizKey];
      const comboEntry =
        comboHash && !comboHash.endsWith(`:${NOFILTER_SENTINEL}`)
          ? useFilterCombinationStore.getState().registry[comboHash]
          : undefined;
      const expired = comboEntry ? isViewExpired(comboEntry) : false;
      const viewName = comboEntry && !expired ? comboEntry.viewName : undefined;
      const materializeVersion = comboEntry && !expired ? comboEntry.materializeVersion : undefined;

      // Phase 17-03: `||` not `??` — empty-string falls through to rawTableRef.
      const wmsConfigInput = { ...cfg, tableId, tableRef: viewName || rawTableRef } as MapWidgetConfig;

      // Phase 166: an OL source built for an h3 layer must not be reused for a point layer (or back):
      // OL updateParams MERGES keys, so GEO_ATTR / CB_* would leak. Rebuild it when the kind flips.
      const isH3 = isH3Layer(cfg as Partial<MapWidgetConfig>);
      // A saved "h3" render mode on a non-latlon layer (form coerces it away) must never reach the WMS.
      if (!isH3 && wmsConfigInput.renderMode === "h3") wmsConfigInput.renderMode = "raster";
      // Phase 167: same for a saved "boundary" mode on a non-wkt / unconfigured layer.
      const isBnd = isBoundaryTableLayer(layer);
      if (!isBnd && wmsConfigInput.renderMode === "boundary") wmsConfigInput.renderMode = "raster";
      const kind = layerKindFor(layer, cfg as Partial<MapWidgetConfig>);
      if (existing.has(layer.id) && layerKindRef.current.get(layer.id) !== kind) removeOlLayer(layer.id);
      layerKindRef.current.set(layer.id, kind);

      // Phase 166: an h3 layer draws its server-built hexagon view (LAYERS swap + runtime class breaks).
      // No view yet → draw nothing (never the raw points); a view already on screen stays until the next.
      // Phase 166: an h3 layer fingerprints its RUNTIME class breaks (not the saved cb_config).
      let h3CbConfigJson: string | null = null;
      let wmsParams: Record<string, string> | null;
      if (isH3) {
        const h3Entry = useH3LayerStore.getState().slots[h3Slot(widget.id, layer.id)];
        const h3In =
          layer.dynamic_view_id == null && h3Entry && h3Entry.viewName
            ? h3WmsInput(wmsConfigInput, h3Entry)
            : null;
        if (!h3In) continue;
        h3CbConfigJson = h3In.layerJsonFields.cb_config;
        wmsParams = buildWmsParams(h3In.config, h3Entry!.version, undefined, undefined, h3In.layerJsonFields);
      } else if (isBnd) {
        // Phase 167: a boundaries layer draws its server-built boundary view — choropleth (cb_raster on
        // b_value) or outlines (raster polygons). No view yet → nothing (never the raw polygon table).
        const bEntry = useBoundaryLayerStore.getState().slots[boundarySlot(widget.id, layer.id)];
        const bIn = bEntry && bEntry.viewName ? boundaryWmsInput(wmsConfigInput, bEntry) : null;
        if (!bIn) continue;
        h3CbConfigJson = bIn.layerJsonFields.cb_config ?? "";
        wmsParams = buildWmsParams(bIn.config, bEntry!.version, undefined, undefined, bIn.layerJsonFields);
      } else {
        // Phase 35 (DV-V16-13): 4-arg call form — buildWmsParams returns null when dv-bound
        // + non-materialized so this layer must be skipped from the visible stack.
        // v1.7 Phase 38 (SCHEMA-V17-03/04): 5th arg passes raw cb_config + track_config JSON
        // so the cb_raster + Track branches can read them via coalesceCbConfig / coalesceTrackConfig.
        // Both null for legacy/pre-v1.7 layers → no CB_* / Track emit (backward-compat preserved).
        wmsParams = buildWmsParams(
          wmsConfigInput,
          materializeVersion,
          resolvedDvEntry,
          resolvedDvVersion,
          { cb_config: layer.cb_config, track_config: layer.track_config },
        );
      }

      // Phase 35 (DV-V16-13): null → dv-bound + non-materialized (pending/over_threshold/error).
      // Omit the layer from the visible stack. If we already have a previously-materialized OL
      // layer for this id, remove it now (status flipped mid-session). Count it for the overlay.
      if (wmsParams === null) {
        overThresholdCount += 1;
        removeOlLayer(layer.id);
        continue;
      }

      // Skip if the layer is already added (normal table-bound path or already-materialized dv).
      if (existing.has(layer.id)) continue;

      const source = new ImageWMS({
        url: `${API_BASE}/api/wms`,
        params: wmsParams,
        ratio: 1,
      });
      source.setImageLoadFunction(imageLoadFunctionFor());

      // Image error listener — drives error overlay + debounced toast.
      //
      // Post-VERIFY: defer setState calls to a microtask via queueMicrotask. OpenLayers
      // fires `imageloaderror` synchronously during the WMS image element's onerror
      // callback, which can occur DURING a React render commit (Effect 2's
      // map.addLayer → source.setImageLoadFunction → Kinetica returns error tile →
      // imageloaderror inline). Calling setState during the same render commit causes
      // React to schedule a re-render while OL is still mutating the layer DOM tree —
      // the next render's reconciler then fails on insertBefore because OL has moved
      // sibling nodes. Microtask defer guarantees setState runs AFTER the current
      // render commit completes, so the re-render reconciles against a stable DOM.
      //
      // quick-260608-rbq: recomputeLoading is called INSIDE the microtask block (after
      // re-checking mountedRef) by all three event handlers. The microtask defer is
      // MANDATORY — OL fires imageloadstart synchronously during the render commit just
      // like imageloaderror; synchronous setState here would corrupt the OL/React DOM
      // tree and blank the app (same pitfall documented in the comment above).
      const recomputeLoading = () => {
        const next = Array.from(loadingByLayerRef.current.values()).some(Boolean);
        setIsMapLoading(next);
      };
      const handleTileLoadStart = () => {
        // GAP-24-02-A: bail out if unmounted before the microtask fires.
        if (!mountedRef.current) return;
        loadingByLayerRef.current.set(layer.id, true);
        queueMicrotask(() => {
          if (!mountedRef.current) return; // re-check after task boundary
          recomputeLoading();
        });
      };
      const handleTileError = () => {
        // GAP-24-02-A fix (Phase 24-06): do not run setState / showToast on unmounted
        // component. Defense in depth alongside GAP-24-01-A's per-layer listener cleanup.
        if (!mountedRef.current) return;
        queueMicrotask(() => {
          if (!mountedRef.current) return; // re-check after task boundary
          // quick-260608-rbq: a failed load is no longer "loading".
          loadingByLayerRef.current.set(layer.id, false);
          recomputeLoading();
          setTileLoadError((prev) => ({
            count: (prev?.count ?? 0) + 1,
            lastAt: Date.now(),
          }));
          setErrorOverlayDismissed(false);
          const now = Date.now();
          if (now - lastToastAtRef.current > 2000) {
            lastToastAtRef.current = now;
            useToastStore.getState().showToast("Map tiles failed to load.", "error");
          }
        });
      };
      const handleTileLoadEnd = () => {
        // GAP-24-02-A fix (Phase 24-06): same guard as handleTileError above.
        // Post-VERIFY: also deferred to microtask for symmetry with handleTileError —
        // same OL-mid-render-commit risk.
        if (!mountedRef.current) return;
        queueMicrotask(() => {
          if (!mountedRef.current) return;
          // quick-260608-rbq: load finished — clear this layer's loading bit.
          loadingByLayerRef.current.set(layer.id, false);
          recomputeLoading();
          setTileLoadError(null);
          setErrorOverlayDismissed(true);
        });
      };
      source.on("imageloadstart", handleTileLoadStart);
      source.on("imageloaderror", handleTileError);
      source.on("imageloadend", handleTileLoadEnd);
      // GAP-24-01-A fix (Phase 24-04): register the per-layer cleanup closure NOW so
      // Effect 2's REMOVE loop (and Effect 1's unmount cleanup) can detach these exact
      // handler references later. OL's source.un requires the original handler reference
      // — passing `undefined` would NOT detach. Holding the closures by layer.id keeps
      // re-add paths clean (the prior unsubscribe + delete fires before re-attach).
      sourceListenerCleanupRef.current.set(layer.id, () => {
        // `as never` casts mirror the existing OL typing pattern in this file; OL's
        // type signature for source.un is structurally identical to source.on.
        source.un("imageloadstart" as never, handleTileLoadStart as never);
        source.un("imageloaderror" as never, handleTileError as never);
        source.un("imageloadend" as never, handleTileLoadEnd as never);
        // quick-260608-rbq: clear this layer's loading bit on remove so the indicator
        // can hide immediately (covers Effect 2 REMOVE loop, over-threshold removal,
        // and unmount path via Effect 1's for-loop over cleanup closures).
        loadingByLayerRef.current.delete(layer.id);
        // Guard setState: on the unmount path mountedRef is already false.
        if (mountedRef.current) recomputeLoading();
      });

      // PITFALL Pitfall 3: opacity has a single source of truth in layer.config (not CSS, not WMS param).
      const opacity = ((cfg.POINTOPACITY as number | undefined) ?? 100) / 100;
      const imageLayer = new ImageLayer({
        source,
        opacity,
        // Top of LayersModal rail (lowest `position`) renders on top of the map stack:
        // higher zIndex paints last. The basemap TileLayer's zIndex is undefined (treated as 0),
        // and the basemap is opaque — so image layers MUST stay above 0 or the opaque basemap
        // hides them. Use LAYER_Z_BASE - position so position 0 → highest zIndex above basemap,
        // and position N → lower zIndex (still above basemap for any realistic N).
        zIndex: LAYER_Z_BASE - layer.position,
      });
      // Post-VERIFY (operator request): per-layer zoom-range visibility.
      // Apply inclusive [minZoom, maxZoom] from layer.config — translates to
      // OL's exclusive-min/inclusive-max convention. Undefined values → no
      // constraint (renders at all zooms). See `applyZoomRangeToLayer` JSDoc.
      applyZoomRangeToLayer(imageLayer, {
        minZoom: cfg.minZoom as number | undefined,
        maxZoom: cfg.maxZoom as number | undefined,
      });
      map.addLayer(imageLayer);
      existing.set(layer.id, imageLayer);
      imageSourcesRef.current.set(layer.id, source);
      // Phase 17-03 follow-up: seed fingerprint with construction-time params so Effect 3's
      // first run after add doesn't immediately re-emit identical params (which OL would
      // treat as a change and re-fetch the image).
      // v1.7 Phase 38: extend fingerprint with raw cb_config + track_config strings so
      // PATCH-coalesced style edits (Phase 39 + 40 form auto-save) trigger updateParams
      // even when the resulting wmsParams object happens to byte-match (e.g. operator
      // changes a label that doesn't surface in the URL — fingerprint catches it).
      const fingerprint =
        h3CbConfigJson !== null
          ? JSON.stringify({ p: wmsParams, c: h3CbConfigJson, t: null })
          : JSON.stringify({ p: wmsParams, c: layer.cb_config, t: layer.track_config });
      lastEmittedParamsRef.current.set(layer.id, fingerprint);
    }

    // 3. UPDATE opacity AND zIndex AND zoom-range for ALL existing layers
    // (config / position may have changed without add/remove — e.g. drag-reorder
    // in LayersModal, opacity slider tweak, zoom-range slider tweak).
    // PITFALL Pitfall 3: always push from config — single source of truth.
    for (const layer of includedLayers) {
      const imageLayer = existing.get(layer.id);
      if (!imageLayer) continue;
      const cfg = layer.config as Record<string, unknown>;
      const opacity = ((cfg.POINTOPACITY as number | undefined) ?? 100) / 100;
      if (imageLayer.getOpacity() !== opacity) {
        imageLayer.setOpacity(opacity);
      }
      const zIndex = LAYER_Z_BASE - layer.position;
      if (imageLayer.getZIndex() !== zIndex) {
        imageLayer.setZIndex(zIndex);
      }
      // Post-VERIFY zoom-range update: idempotent — helper skips setMinZoom /
      // setMaxZoom when the current OL value already matches the target.
      applyZoomRangeToLayer(imageLayer, {
        minZoom: cfg.minZoom as number | undefined,
        maxZoom: cfg.maxZoom as number | undefined,
      });
    }

    // Phase 35 (DV-V16-13/14): reconcile the over-threshold overlay state ONCE per Effect 2 fire.
    // Functional setState — only triggers a render when the boolean flips.
    const nextHas = overThresholdCount > 0;
    setHasOverThresholdLayers((prev) => (prev === nextHas ? prev : nextHas));
    // PITFALL S-02 + Pitfall 7 (Phase 35 research): dynamicViewsKey added so Effect 2 re-fires
    // when any bound dv's viewName or status changes (e.g. pending → materialized after
    // orchestrator cascade completes).
    // Phase 92 (READ-V118-02): comboViewsKey (per-layer combo dep-key) replaces viewsKey.
    // Phase 94 (FSCOPE-V118-03): dvComboViewsKey replaces dvFilterViewsKey — dv-layer read-path
    // now reads filterCombinationStore.vizToHash["l:<id>"] (not filterViewStore.dvViews).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [includedLayers, widgetConfig, imageLoadFunctionFor, tables, comboViewsKey, dynamicViewsKey, dvComboViewsKey, h3ViewsKey, boundaryViewsKey]);

  // ── Effect 3: Per-layer filter subscription (M-02 lock; fires on filterVersion + viewsKey) ──
  // PT16-E: filterVersion stays in dep array (300ms debounce window before view-store writes).
  // Phase 35 (DV-V16-13): dynamicViewsKey added so updateParams re-fires when a bound dv's
  // viewName or status changes (orchestrator cascade pending → materialized hand-off).
  useEffect(() => {
    if (isOldPhase11Config(widgetConfig)) return;
    for (const layer of includedLayers) {
      const source = imageSourcesRef.current.get(layer.id);
      if (!source) continue;
      const cfg = layer.config as Record<string, unknown>;
      const tableId = layer.table_id; // CRITICAL: top-level DashboardLayerDto column (Phase 12+)
      const tableMeta = tables.find((t) => t.id === tableId);
      if (!tableMeta) continue;
      const rawTableRef = `${tableMeta.schema}.${tableMeta.name}`;

      // Phase 35 (DV-V16-13) — per-layer dv lookup BEFORE buildWmsParams call. Same imperative
      // .getState() snapshot pattern as the filter-view lookup below (PITFALL C-02 / Pitfall 7).
      const dvEntry =
        layer.dynamic_view_id !== null && layer.dynamic_view_id !== undefined
          ? useDynamicViewStore.getState().views[layer.dynamic_view_id]
          : undefined;
      const dvVersion =
        layer.dynamic_view_id !== null && layer.dynamic_view_id !== undefined
          ? useDynamicViewStore.getState().dynamicViewVersion
          : undefined;

      // Phase 94 (FSCOPE-V118-03): dv-combo → raw-dv precedence (Effect 3). Same logic as Effect 2's
      // dv-combo resolution block. Replaces Phase 63.1 filterViewStore.dvViews read.
      let resolvedDvEntry = dvEntry !== undefined ? { status: dvEntry.status, viewName: dvEntry.viewName } : undefined;
      let resolvedDvVersion = dvVersion;
      if (layer.dynamic_view_id !== null && layer.dynamic_view_id !== undefined) {
        const dvLayerVizKey = `l:${layer.id}`;
        const dvComboHash = useFilterCombinationStore.getState().vizToHash[dvLayerVizKey];
        const dvComboEntry =
          dvComboHash && !dvComboHash.endsWith(`:${NOFILTER_SENTINEL}`)
            ? useFilterCombinationStore.getState().registry[dvComboHash]
            : undefined;
        if (dvComboEntry && !dvComboEntry.materializing && dvComboEntry.viewName) {
          resolvedDvEntry = { status: "materialized", viewName: dvComboEntry.viewName };
          resolvedDvVersion = dvComboEntry.materializeVersion;
        }
      }

      // Phase 92 (READ-V118-02): per-layer combination view snapshot + suspend gate.
      const layerVizKey = `l:${layer.id}`;
      const comboHash = useFilterCombinationStore.getState().vizToHash[layerVizKey];
      const comboEntry =
        comboHash && !comboHash.endsWith(`:${NOFILTER_SENTINEL}`)
          ? useFilterCombinationStore.getState().registry[comboHash]
          : undefined;
      // Phase 17-02 suspend gate: skip updateParams while this layer's combo view materializes.
      if (comboEntry?.materializing) continue;
      const expired = comboEntry ? isViewExpired(comboEntry) : false;
      const viewName = comboEntry && !expired ? comboEntry.viewName : undefined;
      const materializeVersion = comboEntry && !expired ? comboEntry.materializeVersion : undefined;

      // Phase 17-03: `||` not `??` — empty-string falls through to rawTableRef (M-02 lock).
      const wmsConfigInput = { ...cfg, tableId, tableRef: viewName || rawTableRef } as MapWidgetConfig;
      // Phase 166: same h3 swap as Effect 2 (both WMS build sites must agree). No view → leave as is.
      // Phase 166: an h3 layer fingerprints its RUNTIME class breaks (not the saved cb_config).
      let h3CbConfigJson: string | null = null;
      let wmsParams: Record<string, string> | null;
      const isH3 = isH3Layer(cfg as Partial<MapWidgetConfig>);
      if (!isH3 && wmsConfigInput.renderMode === "h3") wmsConfigInput.renderMode = "raster";
      const isBnd = isBoundaryTableLayer(layer);
      if (!isBnd && wmsConfigInput.renderMode === "boundary") wmsConfigInput.renderMode = "raster";
      // Phase 167: a source of another kind is rebuilt by Effect 2 (OL updateParams MERGES keys).
      if (layerKindRef.current.get(layer.id) !== layerKindFor(layer, cfg as Partial<MapWidgetConfig>)) continue;
      if (isH3) {
        const h3Entry = useH3LayerStore.getState().slots[h3Slot(widget.id, layer.id)];
        const h3In =
          layer.dynamic_view_id == null && h3Entry && h3Entry.viewName
            ? h3WmsInput(wmsConfigInput, h3Entry)
            : null;
        if (!h3In) continue;
        h3CbConfigJson = h3In.layerJsonFields.cb_config;
        wmsParams = buildWmsParams(h3In.config, h3Entry!.version, undefined, undefined, h3In.layerJsonFields);
      } else if (isBnd) {
        // Phase 167: a boundaries layer draws its server-built boundary view — choropleth (cb_raster on
        // b_value) or outlines (raster polygons). No view yet → nothing (never the raw polygon table).
        const bEntry = useBoundaryLayerStore.getState().slots[boundarySlot(widget.id, layer.id)];
        const bIn = bEntry && bEntry.viewName ? boundaryWmsInput(wmsConfigInput, bEntry) : null;
        if (!bIn) continue;
        h3CbConfigJson = bIn.layerJsonFields.cb_config ?? "";
        wmsParams = buildWmsParams(bIn.config, bEntry!.version, undefined, undefined, bIn.layerJsonFields);
      } else {
        // Phase 35 (DV-V16-13): 4-arg form — null = dv-bound + non-materialized; skip updateParams
        // (Effect 2 handles the layer-omission/removal side).
        // v1.7 Phase 38 (SCHEMA-V17-03/04): 5th arg passes raw cb_config + track_config JSON
        // so the cb_raster + Track branches read them. Both null for legacy layers (no CB_*/Track emit).
        wmsParams = buildWmsParams(
          wmsConfigInput,
          materializeVersion,
          resolvedDvEntry,
          resolvedDvVersion,
          { cb_config: layer.cb_config, track_config: layer.track_config },
        );
      }
      if (wmsParams === null) continue;
      // Phase 17-03: skip updateParams when params fingerprint unchanged (OL fires reload unconditionally).
      // v1.7 Phase 38: extended fingerprint includes cb_config + track_config JSON so PATCH-coalesced
      // style edits (Phase 39 + 40 form auto-save) trigger updateParams re-fire even when wmsParams
      // byte-matches (prevents silent cache-bust misses for CB color/shape + Track config changes).
      const fingerprint =
        h3CbConfigJson !== null
          ? JSON.stringify({ p: wmsParams, c: h3CbConfigJson, t: null })
          : JSON.stringify({ p: wmsParams, c: layer.cb_config, t: layer.track_config });
      if (lastEmittedParamsRef.current.get(layer.id) === fingerprint) continue;
      lastEmittedParamsRef.current.set(layer.id, fingerprint);
      source.updateParams(wmsParams);
    }
    // PITFALL S-02 + PT16-E + Pitfall 7: filterVersion (chip-state) + comboViewsKey (post-materialize)
    // + dynamicViewsKey (dv re-materialize / status flip).
    // Phase 92 (READ-V118-02): comboViewsKey (per-layer combo dep-key) replaces viewsKey.
    // Phase 94 (FSCOPE-V118-03): dvComboViewsKey replaces dvFilterViewsKey — dv-layer read-path
    // now reads filterCombinationStore.vizToHash["l:<id>"] (not filterViewStore.dvViews).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filterVersion, comboViewsKey, dynamicViewsKey, dvComboViewsKey, includedLayers, tables, h3ViewsKey, boundaryViewsKey]);

  // ── Effect 4: Basemap swap — swap source, NOT Map rebuild ─────────────────
  // Fires on a basemap config change OR an app-theme toggle (both move
  // effectiveBasemap). PITFALL M-02 lock: swaps the layer's SOURCE only.
  useEffect(() => {
    if (!basemapLayerRef.current) return;
    basemapLayerRef.current.setSource(basemapSourceFor(effectiveBasemap));
  }, [effectiveBasemap]);

  // ── Phase 159 (DARKMAP-V23-03): arm the blank-render guard ────────────────
  // Declared AFTER Effects 3 + 4 so, in the same commit, the arm follows updateParams /
  // setSource. Each skips its first run (a mount is not a change) by comparing against the
  // previous value; a repeat arm restarts the window so the check follows the LAST swap.
  useEffect(() => {
    const key = `${filterVersion}|${comboViewsKey}|${dvComboViewsKey}`;
    const prev = prevFilterArmKeyRef.current;
    prevFilterArmKeyRef.current = key;
    if (prev === null || prev === key) return;
    blankGuardRef.current?.arm("filter");
  }, [filterVersion, comboViewsKey, dvComboViewsKey]);

  useEffect(() => {
    const prev = prevThemeArmRef.current;
    prevThemeArmRef.current = appTheme;
    if (prev === null || prev === appTheme) return;
    blankGuardRef.current?.arm("theme");
  }, [appTheme]);

  // ── Retry tile load ───────────────────────────────────────────────────────
  const onRetryTiles = useCallback(() => {
    imageSourcesRef.current.forEach((source) => source.refresh());
  }, []);

  // ── Phase 160 (ZOOM-V24-01/02/03/05): "Zoom to layer" from the in-map Layers panel ──
  // Asks the server for the exact extent of the rows the layer currently shows (same FROM
  // view + spatial columns as its tiles) and fits the view to it. This is an ordinary
  // user-initiated move: Effect 9a publishes its moveend to viewport sync (isSyncDrivenRef is
  // deliberately NOT set), Effect 9c updates the current-view readout, and config.defaultView
  // is never written. It only runs on a click, never at mount (H3 / Test G).
  const handleZoomToLayer = useCallback(async (layerId: number) => {
    const layer = effectiveLayers.find((l) => l.id === layerId);
    if (!layer) return;
    const showToast = useToastStore.getState().showToast;
    const req = buildLayerExtentRequest(layer);
    if (!req) {
      showToast("Couldn't zoom to this layer.", "error");
      return;
    }
    zoomAbortRef.current?.abort();
    const ac = new AbortController();
    zoomAbortRef.current = ac;
    let res;
    try {
      res = await layerExtent(req, ac.signal);
    } catch (err) {
      if (ac.signal.aborted || (err as { name?: string })?.name === "AbortError") return;
      if (!mountedRef.current) return;
      showToast("Couldn't zoom to this layer.", "error");
      return;
    } finally {
      if (zoomAbortRef.current === ac) zoomAbortRef.current = null;
    }
    if (!mountedRef.current || ac.signal.aborted) return;
    if (!res.bounds) {
      showToast("No data to zoom to", "info");
      return;
    }
    const map = mapRef.current;
    if (!map) return;
    // Cap at street level, and at the layer's own max zoom so the fit never hides the layer.
    const cfgMax = toOlZoomBounds((layer.config ?? {}) as ZoomRangeConfig).maxZoom;
    fitViewToBounds(map.getView(), map.getSize(), res.bounds, {
      maxZoom: Math.min(ZOOM_TO_LAYER_MAX_ZOOM, cfgMax),
    });
  }, [effectiveLayers]);

  // ── Phase 21 (POPUP-V14-05): dismiss handler — close X, ESC, click-outside, new-click ──
  // Plan 23-03 Task 1: dropdown-switch + Load-more fetch handlers moved INTO <InfoSelectionView />.
  // The view owns its own AbortController for those fetches; both surfaces (popup wrapper +
  // Info Card) replay coords from useLastInfoClickContextStore.
  // MapChartRenderer keeps ONLY the click-fan-out path (Effect 6 below) + this dismiss.
  const handleDismiss = useCallback(() => {
    infoQueryAbortRef.current?.abort();
    infoQueryAbortRef.current = null;
    useInfoSelectionStore.getState().reset();  // Phase 20 lock: reset() — setActiveLayer() signature is (layerId: number), null is forbidden
    overlayRef.current?.setPosition(undefined);
  }, []);

  // Plan 23-03 Task 1: resolveTable helper for InfoSelectionView's on-demand fetch payload.
  // Pure derivation from `tables` prop — no store access; same shape passed by InfoCardRenderer.
  const resolveTable = useCallback(
    (tableId: number): { schema: string; name: string } | null => {
      const t = tables.find((tbl) => tbl.id === tableId);
      return t ? { schema: t.schema, name: t.name } : null;
    },
    [tables],
  );

  // ── Effect 5 (Phase 21 POPUP-V14-01): ol/Overlay mount/unmount ────────────
  // Pitfall 1: popupContainerRef rendered in JSX BEFORE addOverlay(). Empty deps —
  // overlay lifetime matches component. PITFALL M-01: mapRef guard for StrictMode.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !popupContainerRef.current) return;
    const overlay = new Overlay({
      element: popupContainerRef.current,
      autoPan: false,            // manual edge-clamping (deferred polish; v1.4 ships without)
      positioning: "bottom-left",
      offset: [0, -8],
      stopEvent: true,           // prevent map drag/click while interacting with popup body
    });
    map.addOverlay(overlay);
    overlayRef.current = overlay;
    return () => {
      map.removeOverlay(overlay);
      overlayRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── Phase 166: H3 click-to-filter (Pan mode) ─────────────────────────────
  // A Pan-mode singleclick on a map with a drawn h3 layer picks the hexagon under the pointer from the
  // top-most such layer (position order) and toggles it as a spatial filter shape: same cell again →
  // removed. A miss does nothing. Info mode keeps its popup (Effect 6 steps aside only in Pan mode,
  // only while an h3 layer can take the click). Registered BEFORE Effect 6 so Effect 6 stays the
  // last-registered singleclick listener.
  // Phase 167: same handler for boundaries layers — when no hexagon is hit (or there is no h3 layer),
  // the top-most boundaries layer with a view looks up the polygon under the click and toggles it as a
  // boundary shape (same key again → removed).
  h3LayersRef.current = includedLayers.filter(isH3TableLayer);
  boundaryLayersRef.current = includedLayers.filter(isBoundaryTableLayer);
  const hasH3Layer = h3LayersRef.current.length > 0;
  const hasBoundaryLayer = boundaryLayersRef.current.length > 0;
  useEffect(() => {
    const map = mapRef.current;
    if (!map || (!hasH3Layer && !hasBoundaryLayer)) return;
    const handler = async (event: { coordinate: [number, number] }) => {
      if (drawModeRef.current !== "pan") return;
      if (Date.now() - lastDrawEndAtRef.current < 350) return;
      if (!mountedRef.current) return;
      const zoom = map.getView().getZoom();
      const target = h3PickTarget(zoom);
      const bTarget = boundaryPickTarget(zoom);
      if (!target && !bTarget) return;
      const [rawLon, lat] = transform(event.coordinate, "EPSG:3857", "EPSG:4326") as [number, number];
      const lon = wrapLongitude(rawLon);
      h3ClickAbortRef.current?.abort();
      const ac = new AbortController();
      h3ClickAbortRef.current = ac;
      if (target) {
        try {
          const hit = await lookupH3Cell(
            { viewName: target.viewName, lon, lat, resolution: target.resolution },
            ac.signal,
          );
          if (!mountedRef.current || ac.signal.aborted) return;
          if (hit.cell !== null) {
            const store = useSpatialFilterStore.getState();
            const action = h3ClickAction(store.shapes, target.layer.id, hit.cell);
            if (action.kind === "remove") {
              store.removeShape(action.id);
              return;
            }
            const h3cfg = (target.layer.config as Partial<MapWidgetConfig>).h3 ?? { agg: "count" as const, resolution: "auto" as const };
            store.addShape({
              type: "h3",
              wkt: hit.wkt,
              measurement: h3ShapeMeasurement(h3cfg, hit.value),
              h3: { layerId: target.layer.id, cell: hit.cell },
              drawnOnWidgetId: widget.id,
            });
            return;
          }
        } catch {
          if (!mountedRef.current || ac.signal.aborted) return;
          useToastStore.getState().showToast("Couldn't pick that hexagon.", "error");
          return;
        }
      }
      if (!bTarget) return;
      try {
        const hit = await lookupBoundaryFeature({ viewName: bTarget.viewName, lon, lat }, ac.signal);
        if (!mountedRef.current || ac.signal.aborted || hit.key === null) return;
        const store = useSpatialFilterStore.getState();
        const action = boundaryClickAction(store.shapes, bTarget.layer.id, hit.key);
        if (action.kind === "remove") {
          store.removeShape(action.id);
          return;
        }
        const bcfg = bTarget.layer.config as Partial<MapWidgetConfig>;
        store.addShape({
          type: "boundary",
          wkt: hit.wkt,
          label: hit.label,
          measurement: boundaryShapeMeasurement(bcfg.boundary, hit.value, hit.label),
          boundary: {
            tableId: bTarget.layer.table_id,
            wktColumn: bcfg.wktColumn as string,
            keyColumn: bcfg.boundary!.keyColumn,
            key: hit.key,
          },
          boundaryLayerId: bTarget.layer.id,
          drawnOnWidgetId: widget.id,
        });
      } catch {
        if (!mountedRef.current || ac.signal.aborted) return;
        useToastStore.getState().showToast("Couldn't pick that boundary.", "error");
      }
    };
    map.on("singleclick", handler as never);
    return () => {
      map.un("singleclick", handler as never);
      h3ClickAbortRef.current?.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [widget.id, hasH3Layer, hasBoundaryLayer]);

  // ── Effect 6 (Phase 21 POPUP-V14-01 / V14-06): singleclick handler ────────
  // Kill switch (POPUP-V14-06): getInfoEnabled gates listener registration.
  // Sequential fan-out: z-order layers; first hit opens popup; errors treated as empty.
  // PITFALL M-01: mapRef guard. PITFALL M-03: EPSG:3857→4326 transform.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (!getInfoEnabled(widgetConfig as MapWidgetConfig)) return;  // POPUP-V14-06 kill switch

    const handler = async (event: { coordinate: [number, number] }) => {
      // PHASE 29 V15-P-01 MODE-GUARD — FIRST LINE (locked by the project state notes as the FIRST code change
      // of Phase 29). Reads drawModeRef imperatively to avoid stale closure WITHOUT widening
      // Effect 6's deps array (which would tear down/recreate the singleclick listener on every
      // mode change, racing the cleanup gate). See Phase 29 research Pattern 6 + Pitfall 2.
      const mode = drawModeRef.current;
      if (mode !== "pan" && mode !== "info") return;

      // Suppress the singleclick that fires from the SAME gesture that completed a Draw
      // (drawend restored drawMode to "info"/"pan" before this handler ran, so the
      // mode-guard above passes). OL's singleclick has a ~250ms debounce; 350ms covers
      // it plus slack. Without this, finishing a bbox/lasso/circle draw pops the info
      // popup immediately.
      if (Date.now() - lastDrawEndAtRef.current < 350) return;

      // Phase 166: in Pan mode a drawn h3 layer takes the click (hexagon pick), not the info popup.
      // Phase 167: likewise a boundaries layer with a view (polygon pick).
      if (mode === "pan" && (h3PickTarget(map.getView().getZoom()) !== null || boundaryPickTarget(map.getView().getZoom()) !== null)) return;

      if (eligibleLayers.length === 0) return;
      // GAP-24-02-A fix (Phase 24-06): defensive top-of-handler guard. The OL singleclick
      // event is dispatched synchronously by OL but the handler is async — if a click
      // event is queued before unmount and the microtask runs after Effect 1's cleanup
      // begins, mountedRef will already be false.
      if (!mountedRef.current) return;

      infoQueryAbortRef.current?.abort(); // abort prior fan-out on re-click
      useInfoSelectionStore.getState().reset();
      overlayRef.current?.setPosition(undefined);
      const controller = new AbortController();
      infoQueryAbortRef.current = controller;

      const view = map.getView();
      const size = map.getSize();
      if (!size) return;
      const [rawLon, clickLat] = transform(
        event.coordinate,
        "EPSG:3857",
        "EPSG:4326"
      ) as [number, number];
      // OL multi-world wrapping: a click in a repeated world copy (panned across
      // the date line) yields a longitude beyond ±180. Normalize so the spatial
      // query matches the table's [-180,180) data (otherwise info-click finds
      // nothing near the antimeridian).
      const clickLon = wrapLongitude(rawLon);
      // BUG FIX: server-side radiusConversion expects bbox in EPSG:4326 (degrees);
      // view.calculateExtent returns the view's projection (EPSG:3857 / meters).
      // Without this transform the server computed radii millions-of-meters too large.
      const mapBbox = transformExtent(
        view.calculateExtent(size),
        "EPSG:3857",
        "EPSG:4326"
      ) as [number, number, number, number];
      const radiusPx = getInfoRadiusPx(widgetConfig as MapWidgetConfig);

      // Plan 23-02 (CARD-V14-02): capture the click context for cross-component replay.
      // Card's <InfoSelectionView /> dropdown-switch + Load-more (Plan 23-03) read from this slice
      // because the card has no mapRef. setContext fires UNCONDITIONALLY on every info-enabled click,
      // BEFORE the fan-out loop — even if all layers fail/abort, the click happened and the coords
      // are valid context. Pitfall 2 lock: when this is null, dropdown-switch in the view short-circuits.
      useLastInfoClickContextStore.getState().setContext({
        clickLon,
        clickLat,
        mapBbox,
        mapWidthPx: size[0],
        mapHeightPx: size[1],
        radiusPx,
        sourceWidgetId: widget.id,
      });

      let errorCount = 0;
      let firstHit = false;

      // Post-VERIFY zoom-range gate for info-click fan-out: a layer that is
      // visually hidden because the current map zoom is outside its configured
      // [minZoom, maxZoom] range should NOT participate in the info-query
      // fan-out — otherwise the operator clicks "empty map space" (no visible
      // tile rendered for that layer) but still receives records from a layer
      // they can't see. Skipping is silent (NOT errorCount++) because the
      // layer's absence at this zoom is operator-configured, not an error
      // condition. The single source of truth for this translation is the
      // extracted zoom-range helper module (imported above).
      const currentZoom = view.getZoom();
      const isLayerVisibleAtCurrentZoom = (
        layer: DashboardLayerDto,
      ): boolean => {
        if (currentZoom === undefined) return false; // defensive — no info-query when zoom is unknown
        // Phase 118 (ZLGND-V123-05, operator-approved behaviour change): this gate used to
        // re-implement the range check with RAW inclusive bounds (`currentZoom >= min`),
        // which disagreed with applyZoomRangeToLayer at fractional zoom — with minZoom 3, OL
        // DREW the layer at zoom 2.9 while this gate suppressed info-clicks on it. It now
        // derives from the same shared predicate, so "visible" here means exactly "OL is
        // drawing it". Regression coverage: P5z4 / P5z5 in MapChartRenderer.spec.tsx.
        return isLayerActiveAtZoom(
          layer.config as Partial<MapWidgetConfig>,
          currentZoom,
        );
      };

      for (const layer of eligibleLayers) {
        if (controller.signal.aborted) return;

        // Zoom-range gate (post-VERIFY): silently skip layers the operator can't
        // see at the current zoom. Empty `errorCount`-style ledger NOT bumped —
        // out-of-range is intentional, not failure.
        if (!isLayerVisibleAtCurrentZoom(layer)) continue;

        const tableMeta = tables.find((t) => t.id === layer.table_id);
        if (!tableMeta) { errorCount++; continue; }
        const cfg = layer.config as Partial<MapWidgetConfig>;
        // TRACKFIX-V19-07 (GAP-54-08): thread layer.track_config as the 2nd arg so
        // buildSpatialColumns can resolve xCol/yCol for track-mode layers. track_config
        // is a top-level DashboardLayerDto column — it is NOT inside layer.config.
        const spatialColumns = buildSpatialColumns(cfg, layer.track_config);
        if (!spatialColumns) { errorCount++; continue; }

        // Pick the FROM target for the info-query SQL. The server's info-query
        // endpoint uses `viewName` (when set) verbatim as the FROM clause, so it
        // MUST resolve to the same view the WMS tile layer rendered — otherwise
        // the operator clicks a filtered tile and gets a different row set.
        // resolveLayerViewName owns that precedence (dv-combination → raw dv →
        // table combination → source table) and is shared with
        // InfoSelectionView's dropdown-switch + Load-more fetches.
        //
        // This site previously read the pre-v1.18 filterViewStore, which Phase 91
        // stopped populating — so every table-bound info click fell through to
        // FROM <schema>.<table> (the BASE TABLE) while the tiles showed filtered
        // rows. See lib/resolveLayerViewName.
        const resolvedLayerView = resolveLayerViewName(layer);
        if (resolvedLayerView.kind === "skip-dv-not-materialized") {
          // DV-bound but nothing materialized (pending / over_threshold / error).
          // The WMS tile fan-out gate above (zoom check) + earlier in this loop
          // already returned `continue` for those layers — defense-in-depth.
          continue;
        }
        const queryViewName: string | undefined = resolvedLayerView.viewName;

        useInfoSelectionStore.getState().setLoading(layer.id, true);
        try {
          // Phase 52: translate track→latlon at the wire boundary. The wire (InfoSpatialMode)
          // is a 3-mode union that never includes "track". buildSpatialColumns already
          // returns latlon-shaped {lonCol,latCol} for track layers, so the wire gets latlon.
          const infoMode: InfoSpatialMode =
            cfg.spatialMode === "track" ? "latlon" : (cfg.spatialMode as InfoSpatialMode);
          const res = await infoQuery({
            layerId: layer.id,
            tableId: layer.table_id,
            schema: tableMeta.schema,
            table: tableMeta.name,
            viewName: queryViewName,
            spatialMode: infoMode,
            spatialColumns,
            clickLon,
            clickLat,
            radiusPx,
            mapBbox,
            mapWidthPx: size[0],
            mapHeightPx: size[1],
            page: 0,
          }, controller.signal);
          // GAP-24-02-A fix (Phase 24-06): post-await mountedRef guard. The
          // controller.signal.aborted check does NOT cover the post-unmount case (Effect
          // 1's cleanup aborts the controller via infoQueryAbortRef.current?.abort(), but
          // a click queued just before unmount may race the cleanup such that the await
          // resolves on a different microtask boundary).
          if (!mountedRef.current) return;
          if (controller.signal.aborted) return;
          useInfoSelectionStore.getState().setLoading(layer.id, false);

          if (res.rows.length > 0) {
            const s = useInfoSelectionStore.getState();
            s.setSelection(layer.id, res);
            s.setActiveLayer(layer.id, widget.id);  // scope popup ownership to THIS map
            // Edge-aware positioning: prefer top-right of cursor; flip to whichever
            // corner has enough room for the popup. Fallback = original top-right.
            const popupW = getInfoPopupWidthPx(widgetConfig as MapWidgetConfig);
            const popupH = getInfoPopupHeightPx(widgetConfig as MapWidgetConfig);
            const pixel = map.getPixelFromCoordinate(event.coordinate) as [number, number] | null;
            if (overlayRef.current && pixel) {
              const { positioning, offset } = pickPopupAnchor(
                pixel,
                [size[0], size[1]],
                popupW,
                popupH,
              );
              overlayRef.current.setPositioning(positioning);
              overlayRef.current.setOffset(offset);
            }
            overlayRef.current?.setPosition(event.coordinate);
            firstHit = true;
            break; // stop fan-out on first hit
          }
        } catch (err: unknown) {
          // GAP-24-02-A fix (Phase 24-06): catch-block guard mirrors the success-branch.
          if (!mountedRef.current) return;
          if (controller.signal.aborted) return;
          const e = err as { name?: string };
          if (e?.name === "AbortError") return;
          errorCount++;
          useInfoSelectionStore.getState().setLoading(layer.id, false);
        }
      }

      if (!firstHit) {
        if (errorCount === eligibleLayers.length && errorCount > 0) {
          useToastStore.getState().showToast(
            `Failed to fetch info for ${errorCount} layer(s)`,
            "error"
          );
        } else {
          useToastStore.getState().showToast("No records within click radius", "info");
        }
      }
    };

    map.on("singleclick", handler as never);
    return () => {
      map.un("singleclick", handler as never);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [getInfoEnabled(widgetConfig as MapWidgetConfig), eligibleLayers, tables, widgetConfig]);

  // ── Effect 7 (Phase 29 SHAPE-V15-02 / V15-03): shape sync — store → OL features + overlays ─
  // Subscribed to shapesKey primitive (PITFALL S-02). Atomic clear+re-add (Pitfall 1: avoid
  // duplicate features with Plan 04's drawend). Per-shape persistent measurement-pill Overlay
  // anchored to polygon interior point (Pitfall 3: clean up overlays on removal).
  //
  // showShapeMeasurements toggle (Phase 29 follow-up): when false the on-map pill is hidden
  // and existing overlays are removed. The FilterBar chip's measurement text is unaffected —
  // it lives in DashboardsPage, not on the map.
  const showShapeMeasurements = getShowShapeMeasurements(widgetConfig as MapWidgetConfig);
  useEffect(() => {
    const map = mapRef.current;
    const source = vectorSourceRef.current;
    if (!map || !source) return;
    if (!mountedRef.current) return;

    const shapes = useSpatialFilterStore.getState().shapes;
    const currentIds = new Set(shapes.map((sh) => sh.id));

    // Tear down stale per-shape overlays first. When the on-map pill toggle is off,
    // tear down ALL existing overlays — currentIds is treated as empty for overlay-keep.
    for (const [id, overlay] of shapeOverlaysRef.current) {
      if (!showShapeMeasurements || !currentIds.has(id)) {
        try { map.removeOverlay(overlay); } catch { /* already detached; ignore */ }
        shapeOverlaysRef.current.delete(id);
      }
    }

    // Atomic clear + re-add (avoids feature-id collision; mirrors Phase 16 patterns).
    source.clear(true);

    const wktFormat = new WKT();
    for (const shape of shapes) {
      let geom: Polygon;
      try {
        geom = wktFormat.readGeometry(shape.wkt, {
          dataProjection: "EPSG:4326",
          featureProjection: "EPSG:3857",
        }) as Polygon;
      } catch {
        // Defensive: corrupt WKT in the store would otherwise crash the sync. Skip it.
        continue;
      }

      const feature = new Feature({ geometry: geom });
      feature.setId(shape.id);
      feature.set("shapeType", shape.type);
      source.addFeature(feature);

      // Persistent measurement label (SHAPE-V15-03). Skip entirely when the toggle is off —
      // shapes still render on the VectorLayer; only the measurement pill is hidden.
      if (!showShapeMeasurements) continue;

      let overlay = shapeOverlaysRef.current.get(shape.id);
      if (!overlay) {
        const el = document.createElement("div");
        el.className = "shape-measurement-pill";
        el.textContent = shape.measurement;
        el.setAttribute("aria-hidden", "true");
        overlay = new Overlay({
          element: el,
          positioning: "center-center",
          stopEvent: false,
        });
        map.addOverlay(overlay);
        shapeOverlaysRef.current.set(shape.id, overlay);
      } else {
        // Same id, same measurement — defensive sync of text content.
        const el = overlay.getElement() as HTMLElement | null;
        if (el) el.textContent = shape.measurement;
      }
      // 162-07: while a search pin stands on this circle's centre, hang the label below the
      // centre so the pin stays visible; otherwise centre it on the shape.
      const pin = pinnedRef.current;
      const place = radiusLabelPlacement(shape, pin);
      overlay.setPositioning(place.positioning);
      overlay.setOffset(place.offset);
      if (place.atPin && pin) {
        overlay.setPosition(transform([pin.lon, pin.lat], "EPSG:4326", "EPSG:3857"));
      } else {
        // Position overlay at polygon interior point (works for non-convex lassos); 167-04: largest
        // part of a multipolygon boundary pick.
        overlay.setPosition(shapeLabelAnchor(geom));
      }
    }
    // No explicit cleanup beyond Effect 1's overlay-clear — overlay set/delete is managed in-effect.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    // Phase 161: shapesVersion re-runs this after an in-place edit (same ids, new geometry).
  }, [shapesKey, shapesVersion, showShapeMeasurements, pinKey]);

  // ── Effect 8 (Phase 29 DRAW-V15-04..06): OL Draw interaction lifecycle ───
  // Mounts a new Draw interaction per draw mode; drawstart adds a live measurement tooltip
  // overlay; drawend validates → simplifies (lasso only) → measures → WKT-serializes →
  // commits to useSpatialFilterStore → removes the sketch feature (Pitfall 1) → auto-restores
  // previousMode. ESC keydown aborts the current draw and restores previousMode.
  //
  // mountedRef gate + window-level keydown listener cleanup (Pitfall 8) prevent leaks.
  useEffect(() => {
    const map = mapRef.current;
    const source = vectorSourceRef.current;
    if (!map || !source) return;
    if (drawMode === "pan" || drawMode === "info") return;

    const draw = buildDrawInteraction(drawMode, source);
    if (!draw) return;
    drawRef.current = draw;

    // ── Live tooltip lifecycle (Pattern 9) ──────────────────────────────────
    let tipOverlay: Overlay | null = null;
    let geomChangeKey: EventsKey | null = null;

    const cleanupLiveTooltip = () => {
      if (geomChangeKey) { unByKey(geomChangeKey); geomChangeKey = null; }
      if (tipOverlay) { map.removeOverlay(tipOverlay); tipOverlay = null; }
    };

    draw.on("drawstart", (event: any) => {
      if (!mountedRef.current) return;
      const sketchGeom = event.feature.getGeometry();
      if (!sketchGeom) return;

      const el = document.createElement("div");
      el.className = "shape-measurement-pill";
      el.setAttribute("aria-hidden", "true");
      tipOverlay = new Overlay({
        element: el,
        positioning: "bottom-left",
        offset: [12, -8],
        stopEvent: false,
      });
      map.addOverlay(tipOverlay);

      geomChangeKey = sketchGeom.on("change", () => {
        if (!mountedRef.current || !tipOverlay) return;
        const geomType = sketchGeom.getType();
        let text = "";
        let tipCoord: [number, number] | null = null;
        if (geomType === "Polygon") {
          // bbox / circle / lasso post-close — compute the mode's measurement
          try {
            text = computeMeasurement(drawMode as "bbox" | "lasso" | "circle", sketchGeom as Polygon);
            const interior = (sketchGeom as Polygon).getInteriorPoint().getCoordinates();
            tipCoord = [interior[0], interior[1]];
          } catch { /* defensive — Pitfall 5: mid-draw geometry may be transient */ }
        } else if (geomType === "LineString") {
          // Pitfall 5: lasso freehand mid-draw is a LineString. Show running length.
          try {
            const line = sketchGeom as LineString;
            const lastCoord = line.getLastCoordinate() as [number, number];
            const firstCoord = ((line as any).getCoordinates()[0] ?? lastCoord) as [number, number];
            const a = transform(firstCoord, "EPSG:3857", "EPSG:4326") as [number, number];
            const b = transform(lastCoord, "EPSG:3857", "EPSG:4326") as [number, number];
            const distMeters = getDistance(a, b);
            text = formatDistance(distMeters);
            tipCoord = lastCoord;
          } catch { /* defensive */ }
        }
        if (tipOverlay) {
          (tipOverlay.getElement() as HTMLElement).textContent = text;
          if (tipCoord) tipOverlay.setPosition(tipCoord);
        }
      }) as EventsKey;
    });

    // ── drawend pipeline (Pattern 3) ────────────────────────────────────────
    draw.on("drawend", (event: any) => {
      cleanupLiveTooltip();
      if (!mountedRef.current) return;

      const feature = event.feature;
      const geom = feature.getGeometry() as Polygon;
      const view = map.getView();
      const resolution = view.getResolution() ?? 1;

      // (1) Reject degenerate (V15-P-13 + DRAW-V15-06).
      if (isDegenerateExtent(geom.getExtent(), resolution)) {
        try { source.removeFeature(feature); } catch { /* ignore */ }
        useToastStore.getState().showToast("Shape too small — try again", "info");
        // Suppress the trailing singleclick from this same gesture — see lastDrawEndAtRef.
        lastDrawEndAtRef.current = Date.now();
        setDrawMode(previousModeRef.current);
        return;
      }

      // (2) Lasso simplification (V15-P-03). simplify() returns a NEW Polygon.
      let finalGeom: Polygon = geom;
      if (drawMode === "lasso") {
        finalGeom = geom.simplify(resolution * 2) as Polygon;
      }

      // (3) Compute measurement (DRAW-V15-05) — ol/sphere only (V15-P-04 lock).
      const measurement = computeMeasurement(drawMode as "bbox" | "lasso" | "circle", finalGeom);

      // (4) WKT serialize in EPSG:4326. WKT writer handles the transform internally
      //     when both dataProjection + featureProjection are provided.
      const wkt = new WKT().writeGeometry(finalGeom, {
        dataProjection: "EPSG:4326",
        featureProjection: "EPSG:3857",
      });

      // (5) Remove the sketch feature so Effect 7's reconcile is the sole writer
      //     of VectorSource state (Pitfall 1 duplicate-feature guard).
      try { source.removeFeature(feature); } catch { /* may already be removed */ }

      // (6) Commit to store. addShape synthesizes id/label/addedAt internally (Phase 27 contract).
      useSpatialFilterStore.getState().addShape({
        type: drawMode as "bbox" | "lasso" | "circle",
        wkt,
        measurement,
        // Phase 160 (ZOOM-V24-04): who drew it — auto-zoom never moves the drawing map.
        drawnOnWidgetId: widget.id,
      });

      // (7) Auto-restore previous mode (DRAW-V15-02).
      // Stamp lastDrawEndAtRef BEFORE setDrawMode so Effect 6's singleclick suppression
      // window starts the moment the draw completed — covers the OL 250ms debounce.
      lastDrawEndAtRef.current = Date.now();
      setDrawMode(previousModeRef.current);
    });

    map.addInteraction(draw);

    // ── ESC keydown abort (Pitfall 8: window-level, cleaned up on mode change) ────
    const escHandler = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (!drawRef.current) return;
      try { drawRef.current.abortDrawing(); } catch { /* ignore */ }
      cleanupLiveTooltip();
      setDrawMode(previousModeRef.current);
    };
    window.addEventListener("keydown", escHandler);

    // Cleanup on mode change AND unmount.
    return () => {
      window.removeEventListener("keydown", escHandler);
      cleanupLiveTooltip();
      try { map.removeInteraction(draw); } catch { /* ignore */ }
      drawRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drawMode]);

  // ── Effect 8b (Phase 158 RADIUS-V23-04): armed radius placement ──────────
  // Unlike Effect 8 (OL Draw, one-shot: drawend restores previousMode), radius mode stays
  // armed: every map click adds one circle centred on the click with the armed radius, until
  // Esc or another mode. No selection hit-test runs here (the selection listener and Delete key
  // stay gated to bbox/lasso/circle): in radius mode a click on an existing shape places a
  // new circle. Effect 6 (info popup) already short-circuits for any mode but pan/info.
  // The EPSG:4326 conversion goes through ol/proj `transform`, the same call as Effect 6.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (drawMode !== "radius") return;

    const handler = (event: { coordinate: number[] }) => {
      if (!mountedRef.current) return;
      const armed = armedRadiusRef.current;
      if (!armed) return;
      const [lon, lat] = transform(event.coordinate, "EPSG:3857", "EPSG:4326") as [number, number];
      useSpatialFilterStore
        .getState()
        .addShape({
          ...buildRadiusShape({ lon, lat, radiusM: armed.radiusM, unit: armed.unit }),
          // Phase 160 (ZOOM-V24-04): who drew it — auto-zoom never moves the drawing map.
          drawnOnWidgetId: widget.id,
        });
    };
    const escHandler = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setDrawMode(previousModeRef.current);
    };
    map.on("singleclick", handler as never);
    window.addEventListener("keydown", escHandler);
    return () => {
      map.un("singleclick", handler as never);
      window.removeEventListener("keydown", escHandler);
    };
  }, [drawMode]);

  // ── Effect 8d (Phase 171 CORR-V26-01): corridor line sketch ──────────────
  // An OL Draw of type LineString (no source: the finished line is never a feature). Click adds a
  // point, clicking the last point again (double-click) or Enter finishes, Backspace removes the
  // last point, Esc aborts and leaves the mode. A finished line with ≥ 2 distinct points becomes
  // pendingCorridor (the Draw pauses while the Width strip is up); Esc then discards it.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (drawMode !== "corridor") return;

    const draw = buildCorridorDraw();
    drawRef.current = draw;

    let tipOverlay: Overlay | null = null;
    let geomChangeKey: EventsKey | null = null;
    const cleanupLiveTooltip = () => {
      if (geomChangeKey) { unByKey(geomChangeKey); geomChangeKey = null; }
      if (tipOverlay) { map.removeOverlay(tipOverlay); tipOverlay = null; }
    };

    draw.on("drawstart", (event: any) => {
      if (!mountedRef.current) return;
      const sketchGeom = event.feature?.getGeometry?.();
      if (!sketchGeom) return;
      const el = document.createElement("div");
      el.className = "shape-measurement-pill";
      el.setAttribute("aria-hidden", "true");
      tipOverlay = new Overlay({ element: el, positioning: "bottom-left", offset: [12, -8], stopEvent: false });
      map.addOverlay(tipOverlay);
      geomChangeKey = sketchGeom.on("change", () => {
        if (!mountedRef.current || !tipOverlay) return;
        try {
          const pts = (sketchGeom as LineString).getCoordinates();
          const ll = pts.map((c) => transform(c, "EPSG:3857", "EPSG:4326") as LonLat);
          (tipOverlay.getElement() as HTMLElement).textContent = formatDistance(corridorLengthM(ll));
          tipOverlay.setPosition(pts[pts.length - 1]);
        } catch { /* transient sketch geometry */ }
      }) as EventsKey;
    });

    draw.on("drawend", (event: any) => {
      cleanupLiveTooltip();
      if (!mountedRef.current) return;
      lastDrawEndAtRef.current = Date.now();
      const geom = event.feature?.getGeometry?.() as LineString | undefined;
      const pts = geom ? geom.getCoordinates() : [];
      // Raw lon/lat (a wrapped-world line previews where it was drawn); buildCorridorShape
      // normalises the longitudes when the shape is applied.
      const coords = dedupeCoords(pts.map((c) => transform(c, "EPSG:3857", "EPSG:4326") as LonLat));
      if (coords.length < 2) {
        useToastStore.getState().showToast("A corridor needs at least 2 points", "info");
        return;
      }
      const pref = useCorridorPrefStore.getState().getPref(widget.id);
      setCorridorWidth({ radiusM: pref.unit === "km" ? pref.value * 1000 : pref.value, value: pref.value, unit: pref.unit });
      setCorridorCount((n) => n + 1);
      setPendingCorridor(coords);
      // OL finishes the line on the second click's pointerup and dispatches the dblclick right
      // after, in the same call. An inactive Draw lets that dblclick through to DoubleClickZoom,
      // so pause the Draw on the next tick, after it has swallowed the dblclick.
      setTimeout(() => draw.setActive(false), 0);
    });

    map.addInteraction(draw);

    const keyHandler = (e: KeyboardEvent) => {
      const t = e.target;
      if (
        t instanceof HTMLInputElement ||
        t instanceof HTMLSelectElement ||
        t instanceof HTMLTextAreaElement ||
        (t instanceof HTMLElement && t.isContentEditable)
      ) return;
      if (e.key === "Escape") {
        try { draw.abortDrawing(); } catch { /* ignore */ }
        cleanupLiveTooltip();
        setPendingCorridor(null);
        setDrawMode(previousModeRef.current);
        return;
      }
      if (pendingCorridorRef.current) return; // the Width strip owns Enter
      if (e.key === "Enter") {
        try { draw.finishDrawing(); } catch { /* fewer than 2 points: OL ignores it */ }
      } else if (e.key === "Backspace") {
        e.preventDefault();
        try { draw.removeLastPoint(); } catch { /* nothing to remove */ }
      }
    };
    window.addEventListener("keydown", keyHandler);

    return () => {
      window.removeEventListener("keydown", keyHandler);
      cleanupLiveTooltip();
      try { map.removeInteraction(draw); } catch { /* ignore */ }
      if (drawRef.current === draw) drawRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drawMode]);

  // Leaving corridor mode by any route (toolbar, Esc, unmount) drops an unapplied line.
  useEffect(() => {
    if (drawMode !== "corridor") setPendingCorridor(null);
  }, [drawMode]);

  // Phase 171 (CORR-V26-02): live preview of the pending corridor — buffer + dashed centre line on
  // its own layer (created on first use, above the drawn shapes), same token palette as shapes.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const coords = pendingCorridor;
    const widthM = corridorWidth?.radiusM;
    if (!coords || !widthM) {
      corridorPreviewSourceRef.current?.clear();
      return;
    }
    let source = corridorPreviewSourceRef.current;
    if (!source || !corridorPreviewLayerRef.current) {
      source = new VectorSource();
      const layer = new VectorLayer({
        source,
        zIndex: 10001,
        style: (feature) => {
          const colors = readShapeColors();
          if (feature.get("kind") === "line") {
            return [new Style({ stroke: new Stroke({ color: colors.stroke, width: 2, lineDash: [6, 4] }) })];
          }
          return [
            new Style({
              fill: new Fill({ color: colors.fillSelected }),
              stroke: new Stroke({ color: colors.edge, width: 5 }),
            }),
            new Style({ stroke: new Stroke({ color: colors.stroke, width: 3 }) }),
          ];
        },
      });
      map.addLayer(layer);
      corridorPreviewLayerRef.current = layer;
      corridorPreviewSourceRef.current = source;
    }
    source.clear();
    if (corridorBufferRing(coords, widthM).length === 0) return;
    const buffer = new Feature({ geometry: new OlPolygon(corridorRingXY(coords, widthM)) });
    buffer.set("kind", "buffer");
    const line = new Feature({ geometry: new OlLineString(corridorLineXY({ coords })) });
    line.set("kind", "line");
    source.addFeature(buffer);
    source.addFeature(line);
  }, [pendingCorridor, corridorWidth]);

  // ── Effect 8c (Phase 161 EDIT-V24-01..07): Edit shapes mode ──────────────
  // One ShapeEditInteraction while the mode is on. It edits the SELECTED shape only: the live
  // geometry stays on the OL feature during a drag and there is one updateShape at drag end
  // (one re-filter). It is added after the default interactions, so OL offers it each pointer
  // event before DragPan; a press on a handle returns false from handleEvent and the map does
  // not pan. Esc aborts any drag and returns to the previous Pan/Info mode.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (drawMode !== "edit") return;

    // 161-05 (D1): a refused or aborted edit puts the feature's geometry back, but the store does
    // not change, so Effect 7 never re-syncs the pill. Put the selected shape's pill back here:
    // text from the store, position from the restored geometry.
    const resyncEditPill = () => {
      const id = selectedShapeIdRef.current;
      if (!id) return;
      const overlay = shapeOverlaysRef.current.get(id);
      const shape = useSpatialFilterStore.getState().shapes.find((s) => s.id === id);
      const geom = vectorSourceRef.current?.getFeatures().find((f) => f.getId() === id)?.getGeometry() as
        | Polygon
        | undefined;
      if (!overlay || !shape || !geom) return;
      const el = overlay.getElement() as HTMLElement | null;
      if (el) el.textContent = shape.measurement;
      try {
        overlay.setPosition(shapeLabelAnchor(geom));
      } catch { /* keep the current position */ }
    };

    const edit = new ShapeEditInteraction({
      getTarget: () => {
        const id = selectedShapeIdRef.current;
        if (!id) return null;
        const shape = useSpatialFilterStore.getState().shapes.find((s) => s.id === id);
        const feature = vectorSourceRef.current?.getFeatures().find((f) => f.getId() === id);
        // Phase 166: hexagon picks are H3 cells — selectable (Delete removes them) but never reshaped.
        // Phase 167: same for boundary picks (polygon rows of a table).
        return shape && feature && shape.type !== "h3" && shape.type !== "boundary"
          ? { shape, feature: feature as Feature<Polygon> }
          : null;
      },
      onCommit: (id, patch) => {
        if (!mountedRef.current) return;
        useSpatialFilterStore.getState().updateShape(id, patch);
      },
      onReject: (message) => {
        useToastStore.getState().showToast(message, "info");
        resyncEditPill();
      },
      onPreview: (id, geom) => {
        // Live pill: follow the shape and re-measure bbox/lasso/circle. A radius circle keeps
        // its label text until the commit (its exact radius comes from the circle metadata).
        const overlay = shapeOverlaysRef.current.get(id);
        if (!overlay) return;
        try {
          const interior = geom.getInteriorPoint().getCoordinates();
          overlay.setPosition([interior[0], interior[1]]);
        } catch { /* transient geometry; the commit re-syncs the pill */ }
        const shape = useSpatialFilterStore.getState().shapes.find((s) => s.id === id);
        // Phase 171: a corridor's pill is its line length; it updates on commit (like radius).
        if (!shape || shape.type === "radius" || shape.type === "corridor" || shape.type === "h3" || shape.type === "boundary") return;
        try {
          const el = overlay.getElement() as HTMLElement | null;
          if (el) el.textContent = computeMeasurement(shape.type, geom);
        } catch { /* keep the previous text */ }
      },
      onGestureEnd: () => {
        lastEditGestureAtRef.current = Date.now();
      },
    });
    editRef.current = edit;
    map.addInteraction(edit);

    const escHandler = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      edit.abort();
      resyncEditPill();
      setDrawMode(previousModeRef.current);
    };
    window.addEventListener("keydown", escHandler);

    return () => {
      window.removeEventListener("keydown", escHandler);
      edit.abort();
      resyncEditPill();
      try { map.removeInteraction(edit); } catch { /* ignore */ }
      editRef.current = null;
    };
  }, [drawMode]);

  // ── Phase 158 (RADIUS-V23-02/03): toolbar mode change + popup handlers ───
  // ── Phase 164 (CURSOR-01): cursor coordinates readout ───────────────────
  // Written straight to the element on every pointermove — no React state, so moving the mouse
  // never re-renders this component. Hidden until the first move and when the cursor leaves.
  const showCursorCoords = getShowCursorCoordinates(widgetConfig as MapWidgetConfig);
  const cursorCoordsRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const map = mapRef.current;
    const el = cursorCoordsRef.current;
    if (!map || !el || !showCursorCoords) return;
    const onMove = (e: { coordinate: number[] }) => {
      el.textContent = formatCursorCoords(e.coordinate);
      el.hidden = false;
    };
    const onLeave = () => {
      el.hidden = true;
    };
    const viewport = map.getViewport();
    map.on("pointermove", onMove as never);
    viewport.addEventListener("mouseleave", onLeave);
    return () => {
      map.un("pointermove", onMove as never);
      viewport.removeEventListener("mouseleave", onLeave);
    };
  }, [showCursorCoords]);

  // ── Phase 163 (MEASURE-01..05): measure tool ────────────────────────────
  // Armed with the remembered kind; re-armed when the kind changes. Leaving Measure only
  // disarms: finished measurements stay on the map until Clear.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (drawMode !== "measure") {
      measureRef.current?.stop();
      return;
    }
    if (!measureRef.current) {
      measureRef.current = new MeasureController(map, {
        onChange: (n) => {
          if (mountedRef.current) setMeasureCount(n);
        },
      });
    }
    measureRef.current.start(measurePref.kind, measureUnitsRef.current);
  }, [drawMode, measurePref.kind]);

  useEffect(() => {
    measureRef.current?.setUnits(measurePref.units);
  }, [measurePref.units]);

  // Enter finishes the sketch; Esc cancels it, or leaves Measure when nothing is being drawn.
  useEffect(() => {
    if (drawMode !== "measure") return;
    const handler = (e: KeyboardEvent) => {
      const t = e.target;
      if (
        t instanceof HTMLInputElement ||
        t instanceof HTMLSelectElement ||
        t instanceof HTMLTextAreaElement ||
        (t instanceof HTMLElement && t.isContentEditable)
      ) return;
      if (e.key === "Enter") measureRef.current?.finish();
      else if (e.key === "Escape" && !measureRef.current?.cancel()) setDrawMode(previousModeRef.current);
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [drawMode]);

  const setMeasurePref = useCallback(
    (next: Partial<{ kind: "distance" | "area"; units: "metric" | "imperial" }>) => {
      const st = useMeasurePrefStore.getState();
      st.setPref(widget.id, { ...(st.byWidget[widget.id] ?? MEASURE_DEFAULT), ...next });
    },
    [widget.id],
  );

  const handleModeChange = useCallback((mode: DrawMode) => {
    if (mode === "radius") {
      setRadiusPromptOpen(true);
      return;
    }
    // Phase 172: the Nearest button again closes its column (back to Pan / Info).
    if (mode === "nearest" && drawModeRef.current === "nearest") {
      setDrawMode(previousModeRef.current);
      return;
    }
    setDrawMode(mode);
  }, []);

  // ── Phase 168 (SVIEW-V25-01..04): saved views ─────────────────────────────
  // A column toggle, not a draw mode: Pan / Info stay usable while it is open. It never shows together
  // with the filter or Measure columns (opening it leaves those tools; arming them closes it).
  const savedViews = useMemo(() => getSavedViews(widgetConfig), [widgetConfig.savedViews]);
  const saveWidgetConfig = dashboardCtx?.saveWidgetConfig;
  const canEditViews = !!dashboardCtx?.canConfigure && !!saveWidgetConfig && widget.id > 0;
  const viewsAvailable = canEditViews || savedViews.length > 0;
  const [viewsOpen, setViewsOpen] = useState(false);
  const columnMode = ["bbox", "lasso", "circle", "radius", "corridor", "edit", "measure", "nearest"].includes(drawMode);
  useEffect(() => {
    if (columnMode) setViewsOpen(false);
  }, [columnMode]);
  useEffect(() => {
    if (!viewsAvailable) setViewsOpen(false);
  }, [viewsAvailable]);
  // Esc closes the column wherever focus is (after "Keep" the focused button is gone). An Esc inside
  // a row's name input is stopped there and only cancels that edit.
  useEffect(() => {
    if (!viewsOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setViewsOpen(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [viewsOpen]);
  const toggleViews = useCallback(() => {
    setViewsOpen((open) => {
      if (!open && columnMode) setDrawMode(previousModeRef.current);
      if (!open) setGotoOpen(false);
      return !open;
    });
  }, [columnMode]);
  // Toolbar rows (0-based): Pan, Info, Nearest (172), Spatial filter, Measure, [Saved views], Go to coordinates, Swipe,
  // Export map (173, last: nothing below it moves).
  const gotoRow = 5 + (viewsAvailable ? 1 : 0);
  const persistViews = useCallback(
    (next: SavedView[] | null) => {
      if (!next || !saveWidgetConfig) return;
      saveWidgetConfig(widget.id, { savedViews: next }).catch(() => {});
    },
    [saveWidgetConfig, widget.id],
  );
  const goToView = useCallback((v: SavedView) => {
    mapRef.current?.getView().animate({ center: v.center, zoom: v.zoom, duration: 400 });
  }, []);
  const saveCurrentView = useCallback(
    (name: string) => {
      const view = mapRef.current?.getView();
      const center = view?.getCenter();
      const zoom = view?.getZoom();
      if (!center || zoom === undefined) return;
      persistViews(addView(savedViews, { id: newViewId(), name, center: [center[0], center[1]], zoom }));
    },
    [persistViews, savedViews],
  );

  // ── Phase 169 (SWIPE-V25-01..05): swipe ───────────────────────────────────
  // A toggle (not a draw mode). Left layer drawn only left of the divider, Right layer only right of
  // it, every other layer on both sides. Session only. The clip runs on each OpenLayers layer's own
  // prerender/postrender, so it is exact on every frame (pan, zoom, resize, new images).
  const swipeOptions = useMemo(() => swipeLayerOptions(includedLayers, tables ?? []), [includedLayers, tables]);
  const [swipeOn, setSwipeOn] = useState(false);
  const [swipePick, setSwipePick] = useState<SwipePick>({ left: null, right: null });
  const [swipeFrac, setSwipeFrac] = useState(0.5);
  const swipeFracRef = useRef(0.5);
  swipeFracRef.current = swipeFrac;
  const swipeAvailable = swipeOptions.length > 0;
  useEffect(() => {
    if (!swipeAvailable) setSwipeOn(false);
  }, [swipeAvailable]);
  useEffect(() => {
    setSwipePick((p) => reconcileSwipePick(p, swipeOptions));
  }, [swipeOptions]);
  const toggleSwipe = useCallback(() => {
    setSwipeOn((on) => {
      if (!on) setSwipePick(defaultSwipePick(swipeOptions));
      return !on;
    });
    setSwipeFrac(0.5);
  }, [swipeOptions]);
  // Attach the clip to the picked layers. Re-runs when the layer objects are rebuilt (includedLayers).
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !swipeOn) return;
    const offs: Array<() => void> = [];
    (["left", "right"] as SwipeSide[]).forEach((side) => {
      const id = swipePick[side];
      const layer = id === null ? undefined : imageLayersRef.current.get(id);
      if (!layer) return;
      const pre = (e: unknown) => {
        const ev = e as { context?: CanvasRenderingContext2D };
        const size = map.getSize();
        if (!ev.context || !size) return;
        clipCanvasToBox(ev.context, swipeClipBox(side, swipeFracRef.current, [size[0], size[1]]), (p) =>
          getRenderPixel(e as never, p),
        );
      };
      const post = (e: unknown) => {
        (e as { context?: CanvasRenderingContext2D }).context?.restore();
      };
      layer.on("prerender" as never, pre as never);
      layer.on("postrender" as never, post as never);
      offs.push(() => {
        layer.un("prerender" as never, pre as never);
        layer.un("postrender" as never, post as never);
      });
    });
    map.render();
    return () => {
      offs.forEach((off) => off());
      map.render();
    };
  }, [swipeOn, swipePick, includedLayers]);
  // Moving the divider only needs a redraw (the clip reads swipeFracRef).
  useEffect(() => {
    if (swipeOn) mapRef.current?.render();
  }, [swipeFrac, swipeOn]);

  // ── Phase 173 (MEXP-V26-01..05): map export ───────────────────────────────
  // Everyone who can see the map may export it. The capture reads the live map (lib/mapExportCapture);
  // the legend is the in-map legend's entries for the layers being drawn; colours are the theme tokens
  // read at export time, so the file matches the current theme.
  const [exportOpen, setExportOpen] = useState(false);
  const legendLayersRef = useRef(resolvedLegendLayers);
  legendLayersRef.current = resolvedLegendLayers;
  const openExport = useCallback(() => setExportOpen(true), []);
  const closeExport = useCallback(() => setExportOpen(false), []);
  const handleExport = useCallback(async (opts: MapExportOptions) => {
    const map = mapRef.current;
    if (!map) throw new Error("The map is not ready yet.");
    const res = await runMapExport(map, opts, {
      legendEntries: legendExportEntries(legendLayersRef.current),
      theme: readExportTheme(containerRef.current),
      now: new Date(),
    });
    downloadBlob(res.blob, res.filename);
    return { filename: res.filename, notes: res.notes };
  }, []);

  const handleRadiusConfirm = useCallback(
    (r: RadiusChoice) => {
      useRadiusPrefStore.getState().setPref(widget.id, { value: r.value, unit: r.unit });
      armedRadiusRef.current = r;
      setArmedRadius(r);
      setRadiusArmCount((n) => n + 1);
      setRadiusPromptOpen(false);
      setDrawMode("radius");
    },
    [widget.id],
  );

  // Cancel: close only; the previous mode stays active (RADIUS-V23-02).
  const handleRadiusCancel = useCallback(() => setRadiusPromptOpen(false), []);

  // Inline field edit: radius for the NEXT clicks only; placed circles are never touched.
  const handleRadiusInlineChange = useCallback(
    (r: RadiusChoice) => {
      armedRadiusRef.current = r;
      setArmedRadius(r);
      useRadiusPrefStore.getState().setPref(widget.id, { value: r.value, unit: r.unit });
    },
    [widget.id],
  );

  // Esc inside the inline field (its keydown never reaches the window listener in Effect 8b).
  const handleRadiusInlineEscape = useCallback(() => setDrawMode(previousModeRef.current), []);

  // ── Phase 171 (CORR-V26-02/03): corridor width strip ────────────────────
  // A valid edit previews the new width and is remembered for this map's next corridor.
  const handleCorridorWidthChange = useCallback(
    (r: RadiusChoice) => {
      setCorridorWidth(r);
      useCorridorPrefStore.getState().setPref(widget.id, { value: r.value, unit: r.unit });
    },
    [widget.id],
  );

  // Apply: ONE addShape (one materialize), then back to the previous Pan / Info mode.
  const handleCorridorApply = useCallback(() => {
    const coords = pendingCorridorRef.current;
    if (!coords || !corridorWidth) return;
    const shape = buildCorridorShape({ coords, widthM: corridorWidth.radiusM, unit: corridorWidth.unit });
    if (!shape) return;
    useCorridorPrefStore.getState().setPref(widget.id, { value: corridorWidth.value, unit: corridorWidth.unit });
    useSpatialFilterStore.getState().addShape({
      ...shape,
      // Phase 160 (ZOOM-V24-04): who drew it — auto-zoom never moves the drawing map.
      drawnOnWidgetId: widget.id,
    });
    setPendingCorridor(null);
    setDrawMode(previousModeRef.current);
  }, [corridorWidth, widget.id]);

  // Cancel / Esc in the strip: discard the line, leave the mode.
  const handleCorridorCancel = useCallback(() => {
    setPendingCorridor(null);
    setDrawMode(previousModeRef.current);
  }, []);

  // ── Phase 162 (ADDR-V24-01/03): address search handlers ─────────────────
  useEffect(() => {
    if (showAddressSearchSetting) void useGeocodeStatusStore.getState().load();
  }, [showAddressSearchSetting]);

  const getGeocodeView = useCallback(() => {
    const m = mapRef.current;
    return m ? geocodeViewFrom(m.getView(), m.getSize()) : null;
  }, []);

  const handleAddressPick = useCallback((r: GeocodeResult) => {
    const map = mapRef.current;
    if (!map) return;
    const view = map.getView();
    const plan = planPickView(r);
    if (plan.kind === "fit") {
      view.fit(plan.extent, { ...PICK_FIT, padding: [...PICK_FIT.padding] });
    } else {
      view.animate({
        center: plan.center,
        zoom: Math.max(view.getZoom() ?? 0, PICK_POINT_MIN_ZOOM),
        duration: PICK_ANIMATE_MS,
      });
    }
    let source = pinSourceRef.current;
    if (!source || !pinLayerRef.current) {
      source = new VectorSource();
      // 162-07: a map-pin marker (lib/addressPin), tip on the point. Colours read the same tokens
      // as drawn shapes (--accent-2 fill, --bg edge) per call; the style is rebuilt only when
      // they change (theme/brand: the token observer calls layer.changed()).
      const pinStyleFor = createPinStyleCache();
      const layer = new VectorLayer({
        source,
        zIndex: PIN_Z_INDEX,
        style: () => pinStyleFor(readShapeColors()),
      });
      map.addLayer(layer);
      pinLayerRef.current = layer;
      pinSourceRef.current = source;
    }
    source.clear();
    source.addFeature(new Feature({ geometry: new Point(transform([r.lon, r.lat], "EPSG:4326", "EPSG:3857")) }));
    setPinned(r);
    setRadiusPlacedFor(null);
  }, []);

  const handleAddressClear = useCallback(() => {
    pinSourceRef.current?.clear();
    setPinned(null);
    setRadiusPlacedFor(null);
  }, []);

  // ── Phase 170 (GOTO-V25-01..03): go to coordinates ────────────────────────
  // A strip toggle (not a draw mode), never open together with the filter / Measure columns. Going
  // there is exactly an address-search pick of a point: same zoom rule, same pin, same
  // "Radius filter here" action; × clears it like the search box's ×.
  const [gotoOpen, setGotoOpen] = useState(false);
  const gotoColumnMode = ["bbox", "lasso", "circle", "radius", "corridor", "edit", "measure", "nearest"].includes(drawMode);
  useEffect(() => {
    if (gotoColumnMode) setGotoOpen(false);
  }, [gotoColumnMode]);
  const toggleGoto = useCallback(() => {
    setGotoOpen((open) => {
      if (!open && gotoColumnMode) setDrawMode(previousModeRef.current);
      // Stack: the saved views column would cover the strip; only one of them is open.
      if (!open) setViewsOpen(false);
      return !open;
    });
  }, [gotoColumnMode]);
  const handleGoto = useCallback(
    (t: GotoTarget) => handleAddressPick({ label: t.label, lon: t.lon, lat: t.lat }),
    [handleAddressPick],
  );

  // Turning the setting off (or the provider going away) removes the pin.
  useEffect(() => {
    if (!searchShown) handleAddressClear();
  }, [searchShown, handleAddressClear]);

  const addressRadiusAction = useMemo(
    () => ({
      label: radiusActionLabel(radiusPref),
      disabled: eligibleTargetTableNames.length === 0,
      title: buildDrawTooltip("Radius", eligibleTargetTableNames),
      onClick: () => {
        if (!pinned) return;
        // Same per-map remembered radius the Radius tool pre-fills and the inline field updates.
        const shape = radiusShapeForPick(pinned, useRadiusPrefStore.getState().getPref(widget.id));
        if (!shape) return;
        useSpatialFilterStore.getState().addShape(shape);
        setRadiusPlacedFor(pinned);
        // 162-07: show the whole circle.
        const map = mapRef.current;
        if (map) {
          // One padding rule for every fit (160's Zoom to layer).
          const pad = zoomPaddingPx((map.getSize() ?? [0, 0]) as [number, number]);
          map.getView().fit(circleFitExtent(shape.circle), { padding: [pad, pad, pad, pad], duration: RADIUS_FIT_MS });
        }
      },
    }),
    [radiusPref, eligibleTargetTableNames, pinned, widget.id],
  );

  // ── Phase 172 (NEAR-V26-01..05): nearest N ──────────────────────────────
  // A mode with a side column. While armed, a map click picks a point (pinned) and the column lists
  // the N nearest records of the chosen layer's table (same FROM view as its tiles / Info). Changing
  // the layer or N, or a new point, re-runs (the previous request is aborted). Leaving the mode (Esc,
  // the button again, another tool, Saved views / Go to coordinates) clears the point, pin and ring.
  const nearestOptions = useMemo(() => nearestLayerOptions(includedLayers), [includedLayers]);
  const [nearestLayerPick, setNearestLayerPick] = useState<number | null>(null);
  const nearestLayer =
    nearestOptions.find((l) => l.id === nearestLayerPick) ?? nearestOptions[0] ?? null;
  const [nearestLimit, setNearestLimit] = useState(NEAREST_DEFAULT_LIMIT);
  const [nearestPoint, setNearestPoint] = useState<NearestPoint | null>(null);
  const [nearestResult, setNearestResult] = useState<
    | { status: "idle" | "loading" | "error"; rows: MapNearestRow[]; columns: string[] }
    | { status: "ok"; rows: MapNearestRow[]; columns: string[] }
  >({ status: "idle", rows: [], columns: [] });
  const [nearestActive, setNearestActive] = useState<number | null>(null);
  const [nearestApplied, setNearestApplied] = useState(false);
  const nearestAbortRef = useRef<AbortController | null>(null);
  const nearestOn = drawMode === "nearest";

  // Leaving the mode drops everything it showed.
  useEffect(() => {
    if (nearestOn) return;
    nearestAbortRef.current?.abort();
    nearestAbortRef.current = null;
    setNearestPoint(null);
    setNearestResult({ status: "idle", rows: [], columns: [] });
    setNearestActive(null);
    setNearestApplied(false);
  }, [nearestOn]);

  // A click on the map picks the point (Effect 6's info popup steps aside in this mode).
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !nearestOn) return;
    const handler = (event: { coordinate: number[] }) => {
      if (!mountedRef.current) return;
      const [rawLon, lat] = transform(event.coordinate, "EPSG:3857", "EPSG:4326") as [number, number];
      setNearestPoint({ lon: wrapLongitude(rawLon), lat });
    };
    map.on("singleclick", handler as never);
    return () => {
      map.un("singleclick", handler as never);
    };
  }, [nearestOn]);

  // Esc leaves the mode (fields in the column stop their own keys and call onEscape).
  useEffect(() => {
    if (!nearestOn) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const t = e.target;
      if (
        t instanceof HTMLInputElement ||
        t instanceof HTMLSelectElement ||
        t instanceof HTMLTextAreaElement ||
        (t instanceof HTMLElement && t.isContentEditable)
      ) return;
      setDrawMode(previousModeRef.current);
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [nearestOn]);

  // Run the query: point + layer + N. Re-reads the layer's current FROM view each time.
  const nearestLayerKey = nearestLayer?.id ?? null;
  useEffect(() => {
    if (!nearestOn || !nearestPoint || !nearestLayer) return;
    nearestAbortRef.current?.abort();
    setNearestActive(null);
    setNearestApplied(false);
    const req = buildNearestRequest(nearestLayer, nearestPoint, nearestLimit);
    if (!req) {
      nearestAbortRef.current = null;
      setNearestResult({ status: "error", rows: [], columns: [] });
      return;
    }
    const ac = new AbortController();
    nearestAbortRef.current = ac;
    setNearestResult({ status: "loading", rows: [], columns: [] });
    mapNearest(req, ac.signal)
      .then((res) => {
        if (ac.signal.aborted || !mountedRef.current) return;
        setNearestResult({ status: "ok", rows: res.rows ?? [], columns: res.columns ?? [] });
      })
      .catch((err) => {
        if (ac.signal.aborted || (err as { name?: string })?.name === "AbortError" || !mountedRef.current) return;
        setNearestResult({ status: "error", rows: [], columns: [] });
      });
    // nearestLayer is read through its id (the object is rebuilt on unrelated layer edits).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nearestOn, nearestPoint, nearestLayerKey, nearestLimit]);

  useEffect(() => () => nearestAbortRef.current?.abort(), []);

  // Column labels / formats of the layer's table (same cache as the info popup).
  const nearestTableId = nearestLayer?.table_id;
  useEffect(() => {
    if (nearestOn && nearestTableId !== undefined && nearestTableId !== null) {
      void useColumnDisplayConfigStore.getState().loadConfig(nearestTableId);
    }
  }, [nearestOn, nearestTableId]);
  const columnConfigVersion = useColumnDisplayConfigStore((st) => st.configVersion);

  // Pin at the picked point, ring on the selected record.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    let source = nearestSourceRef.current;
    if (!nearestPoint) {
      source?.clear();
      return;
    }
    if (!source || !nearestLayerRef.current) {
      source = new VectorSource();
      const layer = new VectorLayer({
        source,
        zIndex: NEAREST_Z_INDEX,
        style: createNearestStyle(() => readShapeColors()) as never,
      });
      map.addLayer(layer);
      nearestLayerRef.current = layer;
      nearestSourceRef.current = source;
    }
    source.clear();
    const pin = new Feature({ geometry: new Point(transform([nearestPoint.lon, nearestPoint.lat], "EPSG:4326", "EPSG:3857")) });
    pin.set("kind", "pin");
    source.addFeature(pin);
    const row = nearestActive !== null ? nearestResult.rows[nearestActive] : undefined;
    if (row && row.lon !== null && row.lat !== null) {
      const ring = new Feature({ geometry: new Point(transform([row.lon, row.lat], "EPSG:4326", "EPSG:3857")) });
      ring.set("kind", "ring");
      source.addFeature(ring);
    }
  }, [nearestPoint, nearestActive, nearestResult]);

  // Pixels of the map the open Nearest column covers on the left.
  const nearestInsetPx = useCallback(
    () =>
      nearestPanelInsetPx(
        containerRef.current?.parentElement?.querySelector(".map-nearest-panel") as HTMLElement | null,
        mapRef.current?.getViewport() as HTMLElement | undefined,
      ),
    [],
  );

  const goToNearestRow = useCallback(
    (i: number) => {
      const row = nearestResult.rows[i];
      const map = mapRef.current;
      if (!row || row.lon === null || row.lat === null || !map) return;
      const view = map.getView();
      // Same move as an address / coordinates pick: street level, never zooming out; centred in
      // the part of the map beside the column, not under it.
      const zoom = Math.max(view.getZoom() ?? 0, PICK_POINT_MIN_ZOOM);
      const res = (view.getResolution() ?? 0) * Math.pow(2, (view.getZoom() ?? zoom) - zoom);
      const coord = transform([row.lon, row.lat], "EPSG:4326", "EPSG:3857") as [number, number];
      view.animate({
        center: centerBesideInset(coord, res, nearestInsetPx()),
        zoom,
        duration: PICK_ANIMATE_MS,
      });
      setNearestActive(i);
    },
    [nearestResult, nearestInsetPx],
  );

  const eligibleTargetTableIds = useMemo(
    () =>
      new Set(
        getSpatialTargets({ config: widget.config as Pick<MapWidgetConfig, "spatialTargets"> })
          .filter(isSpatialTargetEligible)
          .map((t) => t.tableId),
      ),
    [widget.config],
  );

  const nearestFilter: NearestFilterState = (() => {
    if (nearestApplied) return { kind: "applied" };
    if (!nearestLayer || !eligibleTargetTableIds.has(nearestLayer.table_id)) {
      return { kind: "unavailable", reason: "This layer's table is not a spatial filter target of this map, so these records can't be filtered." };
    }
    if (nearestFilterRadiusM(nearestResult.rows) === null) {
      return { kind: "unavailable", reason: "These records are too far apart for a radius filter (over 1000 km)." };
    }
    return {
      kind: "ready",
      onClick: () => {
        if (!nearestPoint) return;
        const shape = nearestRadiusShape(nearestPoint, nearestResult.rows);
        if (!shape) return;
        // A normal radius filter; drawn here, so auto-zoom leaves this map where it is.
        useSpatialFilterStore.getState().addShape({ ...shape, drawnOnWidgetId: widget.id });
        setNearestApplied(true);
        // Show the whole circle beside the column (auto-zoom skips the map it was drawn on).
        mapRef.current?.getView().fit(nearestCircleExtent(shape.circle), {
          padding: nearestFitPadding(nearestInsetPx()),
          duration: PICK_ANIMATE_MS,
        });
      },
    };
  })();

  const nearestRows: NearestPanelRow[] = useMemo(() => {
    void columnConfigVersion;
    if (nearestResult.status !== "ok" || !nearestLayer) return [];
    const tableId = nearestLayer.table_id;
    return nearestResult.rows.map((r, i) => ({
      key: String(i),
      rank: i + 1,
      distance: formatNearestDistance(r.distanceM),
      fields: nearestRowFields(nearestLayer, nearestResult.columns, r.fields, {
        label: (c) => resolveLabel(tableId, c),
        format: (c, v) => {
          const out = resolveFormatter(tableId, c)(v);
          if (out === null || out === undefined) return "";
          return typeof out === "object" ? JSON.stringify(out) : String(out);
        },
      }),
      canGo: r.lon !== null && r.lat !== null,
    }));
  }, [nearestResult, nearestLayer, columnConfigVersion]);

  // "Nearest here" on the address / coordinates pin: Nearest at that point.
  const nearestAction = useMemo(
    () => ({
      label: "Nearest here",
      disabled: nearestOptions.length === 0,
      title:
        nearestOptions.length === 0
          ? "Nearest: no point or WKT layers on this map"
          : "List the records nearest to this point",
      onClick: () => {
        if (!pinned) return;
        setDrawMode("nearest");
        setNearestPoint({ lon: wrapLongitude(pinned.lon), lat: pinned.lat });
      },
    }),
    [nearestOptions.length, pinned],
  );

  // ── Phase 161 (EDIT-V24-05): typed radius for the selected radius circle ──
  // One updateShape per commit (Enter / focus leaving the field): same id and centre, new
  // metres, wkt + circle + label + measurement rebuilt, so one re-filter. The radius remembered
  // for NEW circles (useRadiusPrefStore) is deliberately not touched here.
  const handleEditRadius = useCallback((r: RadiusChoice) => {
    const id = selectedShapeIdRef.current;
    const shape = id ? useSpatialFilterStore.getState().shapes.find((s) => s.id === id) : undefined;
    if (!shape || shape.type !== "radius" || !shape.circle) return;
    useSpatialFilterStore
      .getState()
      .updateShape(shape.id, resizeRadiusShape({ ...shape, circle: shape.circle }, r.radiusM, r.unit));
  }, []);

  // Phase 171 (CORR-V26-04): typed width for the selected corridor — same line and id, new width,
  // wkt + corridor + label rebuilt in ONE updateShape (one re-filter). The width remembered for NEW
  // corridors is deliberately not touched here (same rule as the radius edit field).
  const handleEditCorridorWidth = useCallback((r: RadiusChoice) => {
    const id = selectedShapeIdRef.current;
    const shape = id ? useSpatialFilterStore.getState().shapes.find((s) => s.id === id) : undefined;
    if (!shape || shape.type !== "corridor" || !shape.corridor) return;
    useSpatialFilterStore
      .getState()
      .updateShape(shape.id, resizeCorridorShape({ ...shape, corridor: shape.corridor }, r.radiusM, r.unit));
  }, []);

  // Esc inside the edit radius field: same as Esc in edit mode (its keydown never reaches window).
  const handleEditRadiusEscape = useCallback(() => {
    editRef.current?.abort();
    setDrawMode(previousModeRef.current);
  }, []);

  // ── Phase 29 (SHAPE-V15-04): selection-click listener ────────────────────
  // Mode-gated to bbox/lasso/circle (NOT info — would conflict with v1.4 popup;
  // NOT pan — Pan has no shape-interaction surface).
  // This is a SECOND singleclick listener on the map. Both this and Effect 6's
  // info listener fire on every click. The mode-guards keep them orthogonal:
  // - Info mode: Effect 6 fan-out fires; this listener short-circuits via deps gate.
  // - Bbox/Lasso/Circle: Effect 6 short-circuits via V15-P-01 mode-guard (Plan 01);
  //   this listener handles selection.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    // Phase 161: also in edit mode, where every shape type (incl. radius) is selectable.
    if (drawMode !== "bbox" && drawMode !== "lasso" && drawMode !== "circle" && drawMode !== "edit") return;

    const handler = (event: { pixel: [number, number] }) => {
      if (!mountedRef.current) return;
      // Phase 161: the singleclick that ends a handled edit gesture (Alt-click removal, a press
      // on a handle) must not re-select or deselect.
      if (drawModeRef.current === "edit" && Date.now() - lastEditGestureAtRef.current < 350) return;
      let hitId: string | null = null;
      map.forEachFeatureAtPixel(
        event.pixel,
        (feature) => {
          const id = feature.getId();
          if (typeof id === "string") { hitId = id; return true; }
          return false;
        },
        { layerFilter: (l) => l === vectorLayerRef.current },
      );
      setSelectedShapeId(hitId); // null clears (empty area click)
    };
    map.on("singleclick", handler as never);
    return () => {
      map.un("singleclick", handler as never);
    };
  }, [drawMode]);

  // ── Phase 29 (SHAPE-V15-04): Delete keydown — removes selected shape ────
  // Mode-gated to draw modes (NOT info — would interfere with form inputs that
  // bind Backspace; NOT pan). Silent no-op when no selection.
  useEffect(() => {
    if (drawMode !== "bbox" && drawMode !== "lasso" && drawMode !== "circle" && drawMode !== "edit") return;
    const handler = (e: KeyboardEvent) => {
      if (e.key !== "Delete" && e.key !== "Backspace") return;
      // Phase 161: typing in a field (e.g. the typed-radius field, 161-04) never deletes a shape.
      const t = e.target;
      if (
        t instanceof HTMLInputElement ||
        t instanceof HTMLSelectElement ||
        t instanceof HTMLTextAreaElement ||
        (t instanceof HTMLElement && t.isContentEditable)
      ) return;
      const id = selectedShapeIdRef.current;
      if (!id) return; // silent no-op (Phase 29 context lock)
      useSpatialFilterStore.getState().removeShape(id);
      setSelectedShapeId(null);
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [drawMode]);

  // ── Phase 29 (SHAPE-V15-04): clear selection when switching to non-draw mode ──
  // Phase 29 context: "Selection cleared automatically when switching to Info/Pan mode."
  // Switching between draw modes (bbox↔lasso↔circle) PRESERVES selection.
  useEffect(() => {
    if (drawMode === "pan" || drawMode === "info") {
      setSelectedShapeId(null);
    }
  }, [drawMode]);

  // ── Phase 29 (SHAPE-V15-04): clear dangling selection ────────────────────
  // If the selected shape is removed by ANY path (Delete, clearAll, future chip×
  // from Phase 30), selectedShapeId would otherwise hold a stale id. Reconcile
  // to null on every shapes-list change.
  useEffect(() => {
    const id = selectedShapeIdRef.current;
    if (id === null) return;
    const shapes = useSpatialFilterStore.getState().shapes;
    if (!shapes.some((s) => s.id === id)) {
      setSelectedShapeId(null);
    }
    // Reads via ref to avoid making selectedShapeId itself a dep (would loop).
    // Dep on shapesKey ensures the check runs on every shape mutation.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shapesKey]);

  // ── Phase 104 (MAPSYNC-V119-02..04): Viewport sync publish + subscribe ────
  // S-02 lock: selector scoped to THIS dashboard's slot only — never subscribe to
  // the whole viewports object (would re-render on any dashboard's updates).
  const incomingViewport = useMapViewportSyncStore((s) =>
    dashboardId === undefined ? undefined : s.viewports[dashboardId]
  );

  // Effect 9a (PUBLISH): attach a moveend listener to publish center+zoom to the sync
  // store. Gate on syncEnabled + defined dashboardId — with either false/undefined,
  // NO listener is attached and publish is never called (MAPSYNC-V119-06 byte-identical).
  // Echo-guard: isSyncDrivenRef.current is checked first; if set, we suppress the
  // publish AND reset the flag INSIDE the moveend handler (Pitfall 3 — safest site;
  // avoids animate-callback / moveend ordering uncertainty per Q2 in the phase research).
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (!syncEnabled || dashboardId === undefined) return;
    const key: EventsKey = map.on("moveend", () => {
      if (isSyncDrivenRef.current) {
        isSyncDrivenRef.current = false; // clear the echo we just suppressed
        return;
      }
      const view = map.getView();
      const center = view.getCenter();
      const zoom = view.getZoom();
      if (!center || zoom === undefined) return; // Pitfall 5 & 8
      useMapViewportSyncStore.getState().publish(dashboardId, {
        center: center as [number, number],
        zoom,
        originWidgetId: widget.id,
        bump: Date.now(),
      });
    });
    return () => { unByKey(key); };
  }, [syncEnabled, dashboardId, widget.id]);

  // Effect 9b (SUBSCRIBE): apply an incoming viewport from another sync-enabled map.
  // Skips own publishes via originWidgetId check (Q6 in the phase research).
  // Sets isSyncDrivenRef BEFORE animate so the resulting moveend sees the guard (Q2).
  // duration:0 = immediate/atomic — still fires moveend (Pattern 3; Q2 default).
  useEffect(() => {
    if (!syncEnabled || dashboardId === undefined) return;
    if (!incomingViewport) return;
    if (incomingViewport.originWidgetId === widget.id) return; // skip own publishes
    const map = mapRef.current;
    if (!map) return;
    isSyncDrivenRef.current = true; // set BEFORE animate; cleared by resulting moveend
    map.getView().animate({
      center: incomingViewport.center,
      zoom: incomingViewport.zoom,
      duration: 0, // immediate/atomic (RESEARCH Q2 default)
    });
  }, [incomingViewport, syncEnabled, dashboardId, widget.id]);

  // Effect 9c (Phase 111 MAPVIEW-V121-01): ALWAYS-ON publish of THIS widget's live view
  // into the widgetId-keyed mapCurrentViewStore, so MapConfigPanel can show a live readout
  // of the view it would capture as the widget's default. The config modal's opaque
  // .modal-overlay hides the map, so a blind save was explicitly rejected (Phase 111 context).
  //
  // DELIBERATELY UNGATED — the ONLY guard is `if (!map) return;`. Do NOT copy Effect 9a's
  // `if (!syncEnabled || dashboardId === undefined) return;` gate: syncViewport defaults to
  // FALSE, so gating here would leave the store empty for most maps — the exact bug this
  // feature exists to avoid (RESEARCH Pitfall 2). This store is not dashboard-scoped at all.
  //
  // Do NOT reference isSyncDrivenRef here (RESEARCH Pitfall 5): that echo-guard exists only
  // to stop sync-driven animate() from re-publishing into the SYNC store. This publish is
  // strictly one-directional (map -> store -> readout); nothing ever animates a map from it,
  // and a sync-driven pan's resulting view SHOULD still be reflected in the config readout.
  //
  // The initial publish is REQUIRED (RESEARCH Pitfall 1): without it, a map that has not
  // been panned since the dashboard loaded would have no store entry the first time its
  // config panel opens, and the readout would be empty.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const publishCurrent = () => {
      const view = map.getView();
      const center = view.getCenter();
      const zoom = view.getZoom();
      if (!center || zoom === undefined) return; // same guard as Effect 9a
      useMapCurrentViewStore.getState().publish(widget.id, {
        center: center as [number, number],
        zoom, // EXACT fractional zoom — never rounded here (Phase 111 context lock)
      });
    };
    publishCurrent(); // initial value, before any moveend fires
    const key: EventsKey = map.on("moveend", publishCurrent);
    return () => {
      unByKey(key);
      // Per-widget cleanup (M-01 discipline): drop this widget's slot on unmount so entries
      // do not accumulate for widgets deleted mid-session, ahead of the next reset().
      useMapCurrentViewStore.getState().clear(widget.id);
    };
  }, [widget.id]);

  // ── JSX ───────────────────────────────────────────────────────────────────
  // containerRef div MUST always render (Effect 1 fires once on mount; M-01 lock).
  const showReconfigureOverlay = isOldPhase11Config(widgetConfig);
  const showEmptyOverlay = !showReconfigureOverlay && includedLayers.length === 0;

  return (
    <div className="widget-map">
      {/* Phase 35 post-VERIFY CRITICAL: popup container MUST be the FIRST child of
          widget-map (NOT the last). OL's `map.addOverlay(overlay)` physically MOVES
          popupContainerRef.current into the OL viewport (child of widget-map-canvas)
          via appendChild — so this <div>'s React-tracked position no longer matches
          its DOM position after the OL Overlay effect runs.

          When popup was at position 9 (last), React's getHostSibling for a conditional
          mid-tree insertion (e.g. {hasOverThresholdLayers && <div>} flipping true)
          could walk forward and find the popup fiber as the next host sibling. React
          would then call parent.insertBefore(newDiv, popupDOM) — and crash with
          "The node before which the new node is to be inserted is not a child of
          this node" because OL had moved popupDOM out of widget-map's children.

          Placing the popup at position 0 means no later-sibling insertion ever
          references it via getHostSibling (the walk goes forward only). The OL move
          still happens, but never causes a reconciliation crash.

          See: live UAT after adding a dv-bound layer to a new map widget — the
          over-threshold overlay (Plan 35-06) flipped true and triggered the crash.
          The bug was latent before Phase 35 because no conditional sibling between
          the canvas and the popup ever flipped while the popup was at position 9. */}
      <div
        ref={popupContainerRef}
        className="info-popup-overlay-element"
        style={{ width: `${getInfoPopupWidthPx(widgetConfig as MapWidgetConfig)}px` }}
      >
        <InfoPopup
          eligibleLayers={eligibleLayers}
          layerNameFor={layerNameFor}
          resolveTable={resolveTable}
          onClose={handleDismiss}
          widthPx={getInfoPopupWidthPx(widgetConfig as MapWidgetConfig)}
          heightPx={getInfoPopupHeightPx(widgetConfig as MapWidgetConfig)}
          widgetId={widget.id}
        />
      </div>

      {/* Phase 29 test seam: data-draw-mode attribute for spec assertions; aria-hidden so screen readers skip it */}
      <span
        data-testid="draw-mode-debug"
        data-draw-mode={drawMode}
        aria-hidden="true"
        style={{ display: "none" }}
      />
      {/* Phase 29 (SHAPE-V15-04) test seam: exposes selectedShapeId for spec assertions */}
      <span
        data-testid="selected-shape-id"
        data-selected-shape-id={selectedShapeId ?? ""}
        aria-hidden="true"
        style={{ display: "none" }}
      />
      {/* OL renders into this div — PITFALL M-01 lock: ref points here */}
      <div ref={containerRef} className="widget-map-canvas" style={basemapCssVarStyle} />

      {/* quick-260608-rbq: top-center "Loading…" badge. React overlay (V15-P-17 lock —
          NOT an ol/control). Shown iff isMapLoading AND showLoadingIndicator is enabled
          (default true — legacy widgets without the field get the indicator ON). Uses
          the existing .widget-filtering-spinner for the spinner. pointer-events:none so
          the badge never blocks map interaction. */}
      {isMapLoading && getShowLoadingIndicator(widgetConfig as MapWidgetConfig) && (
        <div
          className={`widget-map-loading-badge${searchShown ? " widget-map-loading-badge--below-search" : ""}`}
          role="status"
          aria-live="polite"
        >
          <span className="widget-filtering-spinner" aria-hidden="true" />
          <span>Loading…</span>
        </div>
      )}

      {/* Phase 164 (CURSOR-01): bottom-centre lat/lon readout; filled by the pointermove effect. */}
      {showCursorCoords && (
        <div ref={cursorCoordsRef} className="map-cursor-coords" data-testid="cursor-coords" aria-hidden="true" hidden />
      )}

      {/* Phase 162 (ADDR-V24-01..03): top-centre address search. */}
      {searchShown && geocodeStatus && (
        <AddressSearchBox
          typeahead={geocodeStatus.typeahead}
          attribution={geocodeStatus.attribution}
          narrow={narrow}
          placement={searchPlacement}
          getView={getGeocodeView}
          onPick={handleAddressPick}
          onClear={handleAddressClear}
          pinned={!!pinned}
          radiusAction={radiusPlacedFor ? undefined : addressRadiusAction}
          nearestAction={nearestAction}
          maxRows={suggestionRows}
        />
      )}

      {/* Custom zoom toolbar (visual parity with MapDrawToolbar). Sibling to OL canvas
          per V15-P-17 lock. Animates the view by ±1 zoom level over 200ms — matches
          the default OL Zoom control's duration. View constraints (min/max zoom)
          clamp automatically inside ol/View.animate. */}
      <MapZoomToolbar
        onZoomIn={() => {
          const view = mapRef.current?.getView();
          if (!view) return;
          const z = view.getZoom();
          if (z === undefined) return;
          view.animate({ zoom: z + 1, duration: 200 });
        }}
        onZoomOut={() => {
          const view = mapRef.current?.getView();
          if (!view) return;
          const z = view.getZoom();
          if (z === undefined) return;
          view.animate({ zoom: z - 1, duration: 200 });
        }}
      />

      {/* Phase 29 (DRAW-V15-01): drawing toolbar overlay. Sibling to the OL canvas
          (NOT a child) per V15-P-17 lock — React component, NOT ol/control/Control. */}
      <MapDrawToolbar
        drawMode={drawMode}
        onModeChange={handleModeChange}
        shapesCount={shapesCount}
        onClearAll={() => useSpatialFilterStore.getState().clearAll()}
        eligibleTargetTableNames={eligibleTargetTableNames}
        viewsAvailable={viewsAvailable}
        viewsOpen={viewsOpen}
        onToggleViews={toggleViews}
        gotoOpen={gotoOpen}
        onToggleGoto={toggleGoto}
        swipeAvailable={swipeAvailable}
        swipeOn={swipeOn}
        onToggleSwipe={toggleSwipe}
        nearestLayerCount={nearestOptions.length}
        onExportMap={openExport}
      />

      {/* Phase 173: Export map dialog (portals itself to document.body). */}
      {exportOpen && (
        <MapExportDialog defaultTitle={widget.title ?? ""} onExport={handleExport} onClose={closeExport} />
      )}

      {/* Phase 172: the Nearest column beside the Nearest button (toolbar row 2). */}
      {nearestOn && (
        <MapNearestPanel
          layers={nearestOptions.map((l) => ({ id: l.id, name: layerNameFor(l) }))}
          layerId={nearestLayer?.id ?? null}
          onLayer={setNearestLayerPick}
          limit={nearestLimit}
          onLimit={setNearestLimit}
          hasPoint={nearestPoint !== null}
          status={nearestResult.status}
          error={nearestResult.status === "error" ? "Couldn't load the nearest records." : undefined}
          rows={nearestRows}
          activeIndex={nearestActive}
          onRow={goToNearestRow}
          filter={nearestFilter}
          onEscape={() => setDrawMode(previousModeRef.current)}
        />
      )}

      {/* Phase 168: the saved views column beside the Saved views button. */}
      {viewsOpen && (
        <MapSavedViewsPanel
          views={savedViews}
          canEdit={canEditViews}
          onGo={goToView}
          onSave={saveCurrentView}
          onRename={(id, name) => persistViews(renameView(savedViews, id, name))}
          onDelete={(id) => persistViews(deleteView(savedViews, id))}
          onEscape={() => setViewsOpen(false)}
        />
      )}

      {/* Phase 170: the Go to coordinates strip, attached to its button (toolbar row 5). */}
      {gotoOpen && (
        <MapGotoStrip
          top={`calc(72px + ${gotoRow} * 28px)`}
          pinned={!!pinned}
          onGo={handleGoto}
          onClear={handleAddressClear}
          onEscape={() => setGotoOpen(false)}
          radiusAction={radiusPlacedFor ? undefined : addressRadiusAction}
          nearestAction={nearestAction}
        />
      )}

      {/* Phase 169: swipe divider + Left / Right picker, attached to the Swipe button (the row after Saved
          views when that button shows). The picker hides while the saved views column (which would cover
          it) is open; the divider keeps working. */}
      {swipeOn && (
        <MapSwipe
          frac={swipeFrac}
          onFrac={setSwipeFrac}
          options={swipeOptions}
          pick={swipePick}
          onPick={(side, id) => setSwipePick((p) => setSwipeSide(p, side, id))}
          pickerTop={`calc(72px + ${gotoRow + 1} * 28px)`}
          showPicker={!viewsOpen && !gotoOpen && !nearestOn}
        />
      )}

      {/* Phase 163: Distance | Area, units and Clear, beside the Measure button. */}
      {drawMode === "measure" && (
        <MapMeasurePanel
          kind={measurePref.kind}
          units={measurePref.units}
          count={measureCount}
          onKind={(kind) => setMeasurePref({ kind })}
          onUnits={(units) => setMeasurePref({ units })}
          onClear={() => measureRef.current?.clear()}
          onEscape={() => {
            if (!measureRef.current?.cancel()) setDrawMode(previousModeRef.current);
          }}
        />
      )}

      {/* Phase 158 (RADIUS-V23-05): radius for the next clicks, shown only while armed. Same
          positioned parent as the draw toolbar (its CSS offsets assume that). */}
      {drawMode === "radius" && armedRadius && (
        <RadiusInlineField
          key={radiusArmCount}
          value={armedRadius.value}
          unit={armedRadius.unit}
          onChange={handleRadiusInlineChange}
          onEscape={handleRadiusInlineEscape}
        />
      )}

      {/* Phase 171 (CORR-V26-02): width of the line just drawn, beside Draw corridor. Typing
          previews the buffer; Enter / Apply adds the shape; Esc / × discards the line. */}
      {drawMode === "corridor" && pendingCorridor && corridorWidth && (
        <RadiusInlineField
          key={corridorCount}
          label="Width"
          autoFocus
          className="map-radius-inline-corridor"
          groupLabel="Corridor width"
          hint="Distance on each side of the line. Press Enter or Apply to filter."
          value={corridorWidth.value}
          unit={corridorWidth.unit}
          onChange={handleCorridorWidthChange}
          onSubmit={handleCorridorApply}
          onCancel={handleCorridorCancel}
          onEscape={handleCorridorCancel}
        />
      )}

      {/* Phase 171 (CORR-V26-04): typed width of the selected corridor, beside Edit shapes.
          Applies on Enter / blur only (one updateShape, one re-filter). */}
      {drawMode === "edit" && selectedShape?.type === "corridor" && selectedShape.corridor && (
        <RadiusInlineField
          key={selectedShape.id}
          commitOnEnter
          label="Width"
          className="map-radius-inline-edit"
          groupLabel="Width of the selected corridor"
          hint="Distance on each side of the corridor's line. Press Enter to apply."
          value={corridorWidthValue(selectedShape.corridor.widthM, corridorUnitFromLabel(selectedShape.label))}
          unit={corridorUnitFromLabel(selectedShape.label)}
          onChange={handleEditCorridorWidth}
          onEscape={handleEditRadiusEscape}
        />
      )}

      {/* Phase 161 (EDIT-V24-05): typed radius of the selected radius circle, beside the Edit
          shapes button. Applies on Enter / blur only (one updateShape, one re-filter). */}
      {drawMode === "edit" && selectedShape?.type === "radius" && selectedShape.circle && (
        <RadiusInlineField
          key={selectedShape.id}
          commitOnEnter
          className="map-radius-inline-edit"
          groupLabel="Radius of the selected circle"
          hint="Radius of the selected circle. Press Enter to apply."
          value={selectedRadiusValue(selectedShape.circle.radiusM, unitFromLabel(selectedShape.label))}
          unit={unitFromLabel(selectedShape.label)}
          onChange={handleEditRadius}
          onEscape={handleEditRadiusEscape}
        />
      )}

      {/* Phase 158 (RADIUS-V23-02/03): arming popup, seeded from this map's last radius.
          Portals itself to document.body (grid transforms trap position:fixed). */}
      <RadiusPrompt
        open={radiusPromptOpen}
        initialValue={radiusPref.value}
        initialUnit={radiusPref.unit}
        onConfirm={handleRadiusConfirm}
        onCancel={handleRadiusCancel}
      />

      {/* v1.7 Phase 41 (PANEL-V17-03/05): in-map legend overlay.
          React tree only — NOT OL addOverlay (Phase 35 popup-DOM-tracking lesson).
          z=1000 sits below toolbars (z=1001 per V15-P-17 lock). */}
      {getLegendPanelEnabled(widgetConfig as MapWidgetConfig) && (
        <LayersLegendPanel
          layers={resolvedLegendLayers}
          corner={getLegendPanelCorner(widgetConfig as MapWidgetConfig)}
          collapsed={legendCollapsed}
          onToggleCollapse={() => setLegendCollapsed((c) => !c)}
          onToggleVisible={toggleLayerVisible}
          onZoomToLayer={handleZoomToLayer}
        />
      )}

      {showReconfigureOverlay && (
        <div className="widget-map-reconfigure" role="status">
          <div className="widget-map-reconfigure-badge">
            This map needs to be reconfigured. Open the Layers panel to create layers, then select them in this widget&apos;s config.
          </div>
        </div>
      )}

      {showEmptyOverlay && (
        <div className="widget-map-empty" role="status">
          No layers — open the Layers panel to add some
        </div>
      )}

      {/* Phase 35 (DV-V16-14): "Some layers over threshold" overlay surfaces when at least
          one dv-bound layer is non-materialized (pending / over_threshold / error / absent
          entry). buildWmsParams returns null for those layers and Effect 2 omits them from
          the visible stack; this overlay tells the operator a layer is intentionally hidden.
          Silent / inline visual — no toast fires (per locked status-aware-rendering taxonomy).

          Layout collision avoidance: when the in-map Layers panel is anchored
          top-right, the warning would sit underneath it. Detect that case and
          flip the warning to bottom-left via a modifier class. */}
      {hasOverThresholdLayers && (() => {
        const legendEnabled = getLegendPanelEnabled(widgetConfig as MapWidgetConfig);
        const legendCorner = getLegendPanelCorner(widgetConfig as MapWidgetConfig);
        const flipToBottomLeft = legendEnabled && legendCorner === "top-right";
        return (
          <div
            className={`map-over-threshold-overlay${flipToBottomLeft ? " map-over-threshold-overlay--bottom-left" : ""}`}
            role="status"
            aria-live="polite"
          >
            Some layers over threshold
          </div>
        );
      })()}

      {/* Tile-error overlay — UI-SPEC.md Copywriting Contract: exact copy strings */}
      {tileLoadError && !errorOverlayDismissed && (
        <div className="widget-map-error">
          <div className="widget-map-error-title">Failed to load map tiles</div>
          <div className="widget-map-error-body">
            Tiles could not be fetched from Kinetica. Check your filter or retry.
          </div>
          <button
            className="widget-map-error-retry ghost-sm"
            aria-label="Retry loading map tiles"
            onClick={onRetryTiles}
          >
            Retry
          </button>
        </div>
      )}

      {/* Phase 21 POPUP-V14-01 (Phase 35 post-VERIFY relocation): popup container
          MOVED to the TOP of widget-map (first child) to prevent React reconciler
          crashes when OL's addOverlay relocates popupContainerRef.current out of
          widget-map's child list. See the comment block at the top of this return
          statement for the full rationale. */}
    </div>
  );
}
