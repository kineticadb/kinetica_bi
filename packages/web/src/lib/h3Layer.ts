/**
 * Phase 166 (H3 hexagon layer): pure helpers for a latlon map layer rendered as H3 hexagons.
 *
 * The server builds a per-user view (h3_cell, h3_wkt, h3_value) of the layer's current source
 * (POST /api/h3/materialize) and returns quantile class breaks. This module turns that runtime
 * result into the WMS inputs (LAYERS = h3 view, cb_raster over h3_wkt), picks the resolution
 * from the zoom, and decides what a click on a hexagon does to the spatial filter.
 *
 * Pure — no React / Zustand / network.
 */
import type { CbBreak, CbConfig } from "./cbConfig";
import { getCbColorTheme, themeColorsFor } from "./cbColorThemes";
import type { H3Agg, H3LayerConfig, MapWidgetConfig } from "./wmsUrlBuilder";
import type { Shape } from "../store/spatialFilterStore";

/** Average hexagon edge length (km) per resolution 0..15 — H3 docs table. */
export const H3_EDGE_KM: readonly number[] = [
  1107.712591, 418.6760055, 158.2446558, 59.81085794, 22.6063794, 8.544408276, 3.229482772, 1.220629759,
  0.461354684, 0.174375668, 0.065907807, 0.024910561, 0.009415526, 0.003559893, 0.001348575, 0.000509713,
];

/** Target on-screen hexagon edge, in CSS px. */
export const H3_TARGET_EDGE_PX = 28;
export const H3_AUTO_MIN_RES = 3;
export const H3_AUTO_MAX_RES = 10;
/** Fixed sizes offered in the layer form. */
export const H3_FIXED_RESOLUTIONS: readonly number[] = [3, 4, 5, 6, 7, 8, 9, 10];
/** Sequential ColorBrewer ramp for the hexagon classes. */
export const H3_THEME_ID = "YlOrRd";
/** Column + attr names of the server-built view (packages/server/src/lib/h3Sql.ts). */
export const H3_VALUE_ATTR = "h3_value";

const FILL_ALPHA = "8C"; // ~0.55
const LINE_ALPHA = "4D"; // ~0.3 — 166-04 UAT: stronger edges overpowered the basemap

/** Web-Mercator ground resolution (m/px) at the equator, zoom 0. */
const MERCATOR_M_PER_PX_Z0 = 156543.03392;

/** Resolution whose average edge is closest (log scale) to ~28 px at this zoom, clamped to 3..10. */
export function h3ResolutionForZoom(zoom: number, latitudeDeg = 0): number {
  const lat = Math.max(-85, Math.min(85, Number.isFinite(latitudeDeg) ? latitudeDeg : 0));
  const mPerPx = (MERCATOR_M_PER_PX_Z0 * Math.cos((lat * Math.PI) / 180)) / 2 ** zoom;
  const targetKm = (H3_TARGET_EDGE_PX * mPerPx) / 1000;
  let best = 0;
  let bestDist = Number.POSITIVE_INFINITY;
  H3_EDGE_KM.forEach((edge, res) => {
    const d = Math.abs(Math.log(edge / targetKm));
    if (d < bestDist) {
      bestDist = d;
      best = res;
    }
  });
  return Math.max(H3_AUTO_MIN_RES, Math.min(H3_AUTO_MAX_RES, best));
}

/** A fixed resolution in the layer config wins; otherwise auto by zoom. */
export function resolveH3Resolution(h3: H3LayerConfig | undefined, zoom: number, latitudeDeg = 0): number {
  const r = h3?.resolution;
  if (typeof r === "number" && Number.isInteger(r) && r >= 0 && r <= 15) return r;
  return h3ResolutionForZoom(zoom, latitudeDeg);
}

const fmt = (n: number, maxFrac = 2): string => n.toLocaleString(undefined, { maximumFractionDigits: maxFrac });

function rampColors(n: number): string[] {
  const theme = getCbColorTheme(H3_THEME_ID);
  if (!theme) return Array.from({ length: n }, () => "FF808080");
  if (n >= 3) return themeColorsFor(theme, n);
  const three = themeColorsFor(theme, 3);
  return n === 1 ? [three[1]] : [three[0], three[2]];
}

export type H3BreaksInput = { breaks: readonly number[]; min: number | null; max: number | null };

/**
 * Runtime CbConfig for the h3 view. Each class is a [lo, hi) range (CB_VALS start inclusive, end exclusive):
 * [min, b1), [b1, b2), …, [bk, max + 1) — `max + 1` so the largest cell is inside the last class.
 */
export function h3CbConfig(input: H3BreaksInput): CbConfig {
  const { min, max } = input;
  if (min === null || max === null || !Number.isFinite(min) || !Number.isFinite(max)) {
    return { attr: H3_VALUE_ATTR, valsType: "numeric", breaks: [] };
  }
  const inner = input.breaks.filter((b) => Number.isFinite(b) && b > min && b <= max);
  const edges = [min, ...inner];
  const colors = rampColors(edges.length);
  const breaks: CbBreak[] = edges.map((lo, i) => {
    const last = i === edges.length - 1;
    const hi = last ? max + 1 : edges[i + 1];
    const label = last ? (lo === max ? fmt(lo) : `${fmt(lo)} – ${fmt(max)}`) : `${fmt(lo)} – ${fmt(hi)}`;
    const rgb = colors[i].slice(2);
    return {
      value: lo,
      min: lo,
      max: hi,
      color: `FF${rgb}`,
      shapeFillColor: `${FILL_ALPHA}${rgb}`,
      shapeLineColor: `${LINE_ALPHA}${rgb}`,
      label,
    };
  });
  return { attr: H3_VALUE_ATTR, valsType: "numeric", breaks };
}

/** "~1.2 km" / "~174 m" — the approximate hexagon edge for the size picker. */
export function h3EdgeLabel(res: number): string {
  const km = H3_EDGE_KM[res];
  if (km === undefined) return "";
  if (km < 1) return `~${Math.round(km * 1000)} m`;
  if (km < 10) return `~${km.toFixed(1)} km`;
  return `~${Math.round(km)} km`;
}

export const H3_AGG_LABEL: Record<H3Agg, string> = {
  count: "Count",
  sum: "Sum",
  avg: "Average",
  min: "Min",
  max: "Max",
};

/** Legend title suffix: "Count" or "Sum of fare". */
export function h3ValueLabel(h3: H3LayerConfig): string {
  const a = H3_AGG_LABEL[h3.agg] ?? "Count";
  return h3.agg === "count" || !h3.valueColumn ? a : `${a} of ${h3.valueColumn}`;
}

/** Chip / pill text for a picked hexagon. */
export function h3ShapeMeasurement(h3: H3LayerConfig, value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "Hexagon";
  if (h3.agg === "count") return `${fmt(value, 0)} ${value === 1 ? "row" : "rows"}`;
  return `${H3_AGG_LABEL[h3.agg]} ${fmt(value)}`;
}

/** An h3 layer: latlon source rendered as hexagons. */
export function isH3Layer(cfg: Partial<MapWidgetConfig> | undefined | null): boolean {
  return !!cfg && cfg.renderMode === "h3" && cfg.spatialMode === "latlon";
}

export type H3ViewInput = H3BreaksInput & { viewName: string };

/**
 * WMS build inputs for an h3 layer: LAYERS = the h3 view, runtime cb_config, no tracks.
 * No ready view → null: the layer renders nothing (never the raw points).
 */
export function h3WmsInput(
  cfg: MapWidgetConfig,
  view: H3ViewInput | undefined,
): { config: MapWidgetConfig; layerJsonFields: { cb_config: string | null; track_config: string | null } } | null {
  if (!view || !view.viewName) return null;
  return {
    config: { ...cfg, renderMode: "h3", tableRef: view.viewName },
    layerJsonFields: { cb_config: JSON.stringify(h3CbConfig(view)), track_config: null },
  };
}

/** The h3 layer keeps drawing every hexagon: its own picks never filter it. Same array when nothing to drop. */
export function excludeOwnH3Shapes<T extends Pick<Shape, "h3">>(shapes: T[], layerId: number): T[] {
  if (!shapes.some((s) => s.h3?.layerId === layerId)) return shapes;
  return shapes.filter((s) => s.h3?.layerId !== layerId);
}

export type H3ClickAction = { kind: "remove"; id: string } | { kind: "add" };

/** Second click on an already-picked cell of the same layer removes it; anything else adds. */
export function h3ClickAction(shapes: readonly Shape[], layerId: number, cell: string): H3ClickAction {
  const hit = shapes.find((s) => s.h3?.layerId === layerId && s.h3.cell === cell);
  return hit ? { kind: "remove", id: hit.id } : { kind: "add" };
}

export type H3RequestKeyArgs = {
  tableId: number;
  sourceViewName: string | undefined;
  sourceVersion: number | undefined;
  resolution: number;
  agg: H3Agg;
  valueColumn?: string;
};

/** Cache / change key for one materialize request. */
export function h3RequestKey(a: H3RequestKeyArgs): string {
  return JSON.stringify([
    a.tableId,
    a.sourceViewName ?? "",
    a.sourceVersion ?? null,
    a.resolution,
    a.agg,
    a.agg === "count" ? "" : (a.valueColumn ?? ""),
  ]);
}

/** OL reports world-copy longitudes outside [-180, 180]; fold them back. */
export function wrapLon(lon: number): number {
  return ((((lon + 180) % 360) + 360) % 360) - 180;
}
