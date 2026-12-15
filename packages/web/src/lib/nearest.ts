/**
 * Phase 172 (NEAR-V26-01..04): pure helpers for the Nearest tool.
 *
 * - nearestLayerOptions: the map's visible lat/lon, track and WKT layers that have a table and
 *   complete spatial columns, top-most first (the column's default is the first).
 * - buildNearestRequest: the POST /api/map/nearest body for a layer. Same FROM view
 *   (resolveLayerViewName) and spatial columns (buildSpatialColumns with the top-level
 *   track_config; track -> latlon) as the layer's tiles, info click and Zoom to layer, so the
 *   result respects the filters applied to that layer. null when there is nothing to query.
 * - formatNearestDistance: "120 m" under 1 km, "1.24 km" above.
 * - nearestFilterRadiusM / nearestRadiusShape: "Filter to these" = a normal radius filter centred
 *   on the picked point whose radius is the Nth distance rounded UP to the next metre (so records
 *   tied with the Nth are inside too), at least RADIUS_MIN_M; null beyond the radius tool's max.
 * - nearestRowFields: up to two of the layer's info-popup fields (the popup's own column choice:
 *   info_columns when set, else every column alphabetically, minus the layer's spatial columns).
 * - createNearestStyle: the picked-point pin (the address pin) and the selected-record ring, in
 *   the drawn-shape token colours.
 */
import { Style, Circle as CircleStyle, Stroke } from "ol/style";
import type { FeatureLike } from "ol/Feature";
import { RADIUS_MAX_M, RADIUS_MIN_M } from "@kinetica-bi/shared";
import type { DashboardLayerDto, InfoSpatialMode, MapNearestRequest } from "../api/client";
import type { MapWidgetConfig } from "./wmsUrlBuilder";
import { buildSpatialColumns } from "./spatialColumns";
import { resolveLayerViewName } from "./resolveLayerViewName";
import { renderInfoTemplate } from "./renderInfoTemplate";
import { buildRadiusShape, type ShapeColors } from "./radiusShape";
import { createPinStyleCache } from "./addressPin";
import { circular } from "ol/geom/Polygon";
import { transformExtent } from "ol/proj";
import type { Extent } from "ol/extent";

export const NEAREST_LIMITS = [5, 10, 25, 50, 100] as const;
export const NEAREST_DEFAULT_LIMIT = 10;
/** Above the address pin (10001) and the measure layer (10002). */
export const NEAREST_Z_INDEX = 10003;
/** Fields shown per row. */
export const NEAREST_FIELDS_PER_ROW = 2;

export type NearestPoint = { lon: number; lat: number };

const SEARCHABLE_MODES = new Set(["latlon", "track", "wkt"]);

/** Layers Nearest can search, top-most (highest position) first. Input: the map's visible layers. */
export function nearestLayerOptions(layers: DashboardLayerDto[]): DashboardLayerDto[] {
  return layers
    .filter((l) => {
      if (l.table_id === null || l.table_id === undefined) return false;
      const cfg = (l.config ?? {}) as Partial<MapWidgetConfig>;
      if (!SEARCHABLE_MODES.has(String(cfg.spatialMode))) return false;
      return buildSpatialColumns(cfg, l.track_config) !== null;
    })
    .slice()
    .sort((a, b) => b.position - a.position);
}

export function buildNearestRequest(layer: DashboardLayerDto, point: NearestPoint, limit: number): MapNearestRequest | null {
  const cfg = (layer.config ?? {}) as Partial<MapWidgetConfig>;
  if (!SEARCHABLE_MODES.has(String(cfg.spatialMode))) return null;
  const spatialColumns = buildSpatialColumns(cfg, layer.track_config);
  if (!spatialColumns) return null;
  const resolved = resolveLayerViewName(layer);
  if (resolved.kind === "skip-dv-not-materialized") return null;
  const spatialMode: InfoSpatialMode = cfg.spatialMode === "track" ? "latlon" : (cfg.spatialMode as InfoSpatialMode);
  const req: MapNearestRequest = {
    layerId: layer.id,
    tableId: layer.table_id,
    spatialMode,
    spatialColumns,
    lon: point.lon,
    lat: point.lat,
    limit,
  };
  if (resolved.viewName) req.viewName = resolved.viewName;
  return req;
}

/** "120 m" (whole metres) under 1 km; "1.24 km" (2 decimals) from there. */
export function formatNearestDistance(meters: number): string {
  const m = Math.round(meters);
  if (m < 1000) return `${m} m`;
  return `${(meters / 1000).toFixed(2)} km`;
}

/** The Nth (last) distance rounded up to the next metre, at least RADIUS_MIN_M; null if none / too far. */
export function nearestFilterRadiusM(rows: ReadonlyArray<{ distanceM: number }>): number | null {
  if (rows.length === 0) return null;
  const last = rows[rows.length - 1].distanceM;
  if (!Number.isFinite(last)) return null;
  const r = Math.max(RADIUS_MIN_M, Math.ceil(last));
  return r > RADIUS_MAX_M ? null : r;
}

/** The radius filter for "Filter to these" (the Radius tool's own builder), or null. */
export function nearestRadiusShape(
  point: NearestPoint,
  rows: ReadonlyArray<{ distanceM: number }>,
): ReturnType<typeof buildRadiusShape> | null {
  const radiusM = nearestFilterRadiusM(rows);
  if (radiusM === null) return null;
  return buildRadiusShape({ lon: point.lon, lat: point.lat, radiusM, unit: radiusM >= 1000 ? "km" : "m" });
}

/** The layer's spatial column names (hidden from the fallback field list). */
function spatialColumnNames(layer: DashboardLayerDto): Set<string> {
  const sc = buildSpatialColumns((layer.config ?? {}) as Partial<MapWidgetConfig>, layer.track_config);
  return new Set(Object.values(sc ?? {}).filter((v): v is string => typeof v === "string"));
}

export type NearestField = { label: string; value: string };

/** Up to two labelled, formatted fields of one record, chosen like the info popup's columns. */
export function nearestRowFields(
  layer: DashboardLayerDto,
  columns: string[],
  fields: Record<string, unknown>,
  fmt: { label: (col: string) => string; format: (col: string, v: unknown) => string },
): NearestField[] {
  const hasInfoColumns = (() => {
    if (!layer.info_columns) return false;
    try {
      const p = JSON.parse(layer.info_columns) as unknown;
      return Array.isArray(p) && p.length > 0 && p.every((c) => typeof c === "string");
    } catch {
      return false;
    }
  })();
  const spatial = spatialColumnNames(layer);
  // Same order as the popup's kv mode (columns sorted alphabetically before renderInfoTemplate).
  const sorted = [...columns].sort((a, b) => a.localeCompare(b));
  const candidates = hasInfoColumns ? sorted : sorted.filter((c) => !spatial.has(c));
  const result = renderInfoTemplate({ template: null, columns: candidates, row: fields, infoColumns: layer.info_columns });
  if (result.mode !== "kv") return [];
  return result.pairs.slice(0, NEAREST_FIELDS_PER_ROW).map(({ col, value }) => ({ label: fmt.label(col), value: fmt.format(col, value) }));
}

const RING_RADIUS_PX = 11;

/** Ring around the selected record: a --bg edge under a --accent-2 stroke (readable on any basemap). */
export function buildRingStyle(colors: ShapeColors): Style[] {
  return [
    new Style({ image: new CircleStyle({ radius: RING_RADIUS_PX, stroke: new Stroke({ color: colors.edge, width: 6 }) }) }),
    new Style({ image: new CircleStyle({ radius: RING_RADIUS_PX, stroke: new Stroke({ color: colors.stroke, width: 3 }) }) }),
  ];
}

/** Style function for the Nearest layer: features carry kind "pin" (picked point) or "ring". */
export function createNearestStyle(readColors: () => ShapeColors) {
  const pinFor = createPinStyleCache();
  let ringKey = "";
  let ring: Style[] = [];
  return (feature: FeatureLike): Style | Style[] => {
    const colors = readColors();
    if (feature.get("kind") === "ring") {
      const k = `${colors.stroke}|${colors.edge}`;
      if (k !== ringKey) {
        ringKey = k;
        ring = buildRingStyle(colors);
      }
      return ring;
    }
    return pinFor(colors);
  };
}

// UAT 2026-12-15: the column covers a big share of a normal-size map, so the view is placed in the
// part of the map beside it (the record a row click goes to; the "Filter to these" circle).

type HasRect = { getBoundingClientRect?: () => { left: number; right: number; width: number } } | null | undefined;

/** Pixels of the map's left side the column covers (its right edge from the map's left); 0 when unknown or over 2/3 of the map. */
export function nearestPanelInsetPx(panel: HasRect, viewport: HasRect): number {
  if (typeof panel?.getBoundingClientRect !== "function" || typeof viewport?.getBoundingClientRect !== "function") return 0;
  const p = panel.getBoundingClientRect();
  const v = viewport.getBoundingClientRect();
  const inset = p.right - v.left;
  if (!(inset > 0) || !(v.width > 0) || inset > (v.width * 2) / 3) return 0;
  return inset;
}

/** The view centre that puts `coord` half-way across the part of the map right of `insetPx`. */
export function centerBesideInset(coord: [number, number], resolution: number, insetPx: number): [number, number] {
  return [coord[0] - (insetPx / 2) * resolution, coord[1]];
}

export const NEAREST_FIT_PAD_PX = 24;

/** view.fit padding [top, right, bottom, left]: a margin all round, plus the column on the left. */
export function nearestFitPadding(insetPx: number): [number, number, number, number] {
  const p = NEAREST_FIT_PAD_PX;
  return [p, p, p, insetPx + p];
}

/** The radius circle's bounds in the map's projection (EPSG:3857). */
export function nearestCircleExtent(circle: { lon: number; lat: number; radiusM: number }): Extent {
  const poly = circular([circle.lon, circle.lat], circle.radiusM, 64);
  return transformExtent(poly.getExtent(), "EPSG:4326", "EPSG:3857");
}
