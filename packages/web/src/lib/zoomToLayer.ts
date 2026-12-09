/**
 * Phase 160 (ZOOM-V24-01/02/05): "Zoom to layer" helpers.
 *
 * - buildLayerExtentRequest: the POST /api/map/layer-extent body for a layer. It
 *   reads the SAME FROM view as the layer's tiles and info click
 *   (resolveLayerViewName) and the same spatial columns (buildSpatialColumns with
 *   the top-level track_config; track -> latlon), so the box is the box of what is
 *   on screen. null when there is nothing to measure (dv not materialized, or the
 *   layer's spatial columns are incomplete).
 * - fitViewToBounds: fits an OL view to a lon/lat box with pixel padding, a max
 *   zoom cap (a single point stops at street level) and a short animation. The box
 *   is projected with shared `lonLatToMercator`, which clamps latitudes beyond Web
 *   Mercator, so the extent matches the server's EPSG:4326 box exactly (no
 *   ol/proj extent transform). view.fit is an ordinary animated move: its moveend
 *   publishes to viewport sync like a user pan, and nothing here writes
 *   config.defaultView.
 * - unionBounds: min/max over several boxes (for a multi-layer fit).
 */
import { lonLatToMercator, MAP_VIEW_MAX_ZOOM, type LonLatBounds } from "@kinetica-bi/shared";
import type { DashboardLayerDto, InfoSpatialMode, LayerExtentRequest } from "../api/client";
import type { MapWidgetConfig } from "./wmsUrlBuilder";
import { buildSpatialColumns } from "./spatialColumns";
import { resolveLayerViewName } from "./resolveLayerViewName";

export const ZOOM_TO_LAYER_MAX_ZOOM = MAP_VIEW_MAX_ZOOM; // 16
export const ZOOM_TO_LAYER_DURATION_MS = 400;

const PADDING_FRACTION = 0.08;
const PADDING_MIN_PX = 16;
const PADDING_MAX_PX = 48;

/** Padding on every side: 8% of the map's smaller side, clamped to 16..48 px. */
export function zoomPaddingPx(size: [number, number]): number {
  const p = Math.round(PADDING_FRACTION * Math.min(size[0], size[1]));
  return Math.max(PADDING_MIN_PX, Math.min(PADDING_MAX_PX, p));
}

export function buildLayerExtentRequest(layer: DashboardLayerDto): LayerExtentRequest | null {
  const cfg = (layer.config ?? {}) as Partial<MapWidgetConfig>;
  const spatialColumns = buildSpatialColumns(cfg, layer.track_config);
  if (!spatialColumns) return null;
  const resolved = resolveLayerViewName(layer);
  if (resolved.kind === "skip-dv-not-materialized") return null;
  const spatialMode: InfoSpatialMode =
    cfg.spatialMode === "track" ? "latlon" : (cfg.spatialMode as InfoSpatialMode);
  const req: LayerExtentRequest = { tableId: layer.table_id, spatialMode, spatialColumns };
  if (resolved.viewName) req.viewName = resolved.viewName;
  return req;
}

export function unionBounds(list: Array<LonLatBounds | null | undefined>): LonLatBounds | null {
  let out: LonLatBounds | null = null;
  for (const b of list) {
    if (!b) continue;
    out = out
      ? {
          minLon: Math.min(out.minLon, b.minLon),
          maxLon: Math.max(out.maxLon, b.maxLon),
          minLat: Math.min(out.minLat, b.minLat),
          maxLat: Math.max(out.maxLat, b.maxLat),
        }
      : { ...b };
  }
  return out;
}

/** Returns false (and does not touch the view) when the size or the box is unusable. */
export function fitViewToBounds(
  view: { fit: (extent: number[], opts: object) => void },
  size: [number, number] | number[] | undefined,
  bounds: LonLatBounds,
  opts: { maxZoom?: number; duration?: number } = {},
): boolean {
  if (!size || size.length < 2) return false;
  const w = size[0];
  const h = size[1];
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return false;
  const { minLon, maxLon, minLat, maxLat } = bounds;
  if (![minLon, maxLon, minLat, maxLat].every((n) => typeof n === "number" && Number.isFinite(n))) {
    return false;
  }
  const p = zoomPaddingPx([w, h]);
  const extent = [...lonLatToMercator(minLon, minLat), ...lonLatToMercator(maxLon, maxLat)];
  view.fit(extent, {
    size: [w, h],
    padding: [p, p, p, p],
    maxZoom: opts.maxZoom ?? ZOOM_TO_LAYER_MAX_ZOOM,
    duration: opts.duration ?? ZOOM_TO_LAYER_DURATION_MS,
  });
  return true;
}
