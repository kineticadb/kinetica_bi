/**
 * Phase 162 (ADDR-V24-02/03): pure helpers between the map view and the address search.
 *
 * The OL view is EPSG:3857 (PITFALL M-03); the geocoder speaks EPSG:4326 degrees, so every
 * value crossing over is transformed here. Only `transform` / `transformExtent` from ol/proj
 * are used so the renderer spec's proj mock covers this module too.
 */
import { transform, transformExtent } from "ol/proj";
import { circular } from "ol/geom/Polygon";
import type { GeocodeResult, GeocodeView } from "@kinetica-bi/shared";
import { buildRadiusShape, formatRadiusValue, parseRadiusInput, type RadiusUnit } from "./radiusShape";
import type { RadiusCircle } from "@kinetica-bi/shared";
import { NARROW_MAP_PX } from "./geocodeClient";

/** The pin sits above the drawn-shapes layer (zIndex 10000). */
export const PIN_Z_INDEX = 10001;
/** Fit options for a result with a real bounding box. */
export const PICK_FIT = { padding: [40, 40, 40, 40], maxZoom: 17, duration: 300 } as const;
/** A point result (or a tiny box) is centred at no less than this zoom. */
export const PICK_POINT_MIN_ZOOM = 16;
export const PICK_ANIMATE_MS = 300;
/** A box narrower than this (degrees, both sides) is treated as a point. */
const MIN_BBOX_DEG = 1e-4;

type ViewLike = {
  getCenter(): number[] | undefined;
  getZoom(): number | undefined;
  calculateExtent(size?: number[]): number[];
};

/** The view sent with a search: centre + rounded zoom + visible box, all in EPSG:4326. */
export function geocodeViewFrom(view: ViewLike, size: number[] | undefined): GeocodeView | null {
  const center = view.getCenter();
  const zoom = view.getZoom();
  if (!center || zoom === undefined || !Number.isFinite(zoom)) return null;
  const [lon, lat] = transform(center, "EPSG:3857", "EPSG:4326");
  const ext = transformExtent(view.calculateExtent(size), "EPSG:3857", "EPSG:4326");
  return { lon, lat, zoom: Math.round(zoom), bbox: [ext[0], ext[1], ext[2], ext[3]] };
}

/** Where to move after a pick: fit a real box, otherwise centre on the point (EPSG:3857). */
export function planPickView(
  r: GeocodeResult,
): { kind: "fit"; extent: number[] } | { kind: "center"; center: number[] } {
  const b = r.bbox;
  if (b && (b[2] - b[0] > MIN_BBOX_DEG || b[3] - b[1] > MIN_BBOX_DEG)) {
    return { kind: "fit", extent: transformExtent(b, "EPSG:4326", "EPSG:3857") };
  }
  return { kind: "center", center: transform([r.lon, r.lat], "EPSG:4326", "EPSG:3857") };
}

/** The radius shape for "Radius filter here": the same builder the Radius tool uses. */
export function radiusShapeForPick(
  r: GeocodeResult,
  pref: { value: number; unit: RadiusUnit },
): ReturnType<typeof buildRadiusShape> | null {
  const parsed = parseRadiusInput(String(pref.value), pref.unit);
  if (!parsed.ok) return null;
  return buildRadiusShape({ lon: r.lon, lat: r.lat, radiusM: parsed.radiusM, unit: pref.unit });
}

/** "Radius filter here (500 m)". */
export function radiusActionLabel(pref: { value: number; unit: RadiusUnit }): string {
  const m = pref.unit === "km" ? pref.value * 1000 : pref.value;
  return `Radius filter here (${formatRadiusValue(m, pref.unit)})`;
}

// ── 162-07 (operator review 162-3a / 162-8) ──────────────────────────────

export const SUGGESTION_MAX_ROWS = 6;
/** One two-line result row (name + "Type · short address"), px. Measured live: 36.3. */
export const SUGGESTION_ROW_PX = 36;
/**
 * Everything else between the map's top edge and the list's bottom, px. Measured live: 43 above
 * the list (top offset + field + gap + panel border) + 8 list padding + 24 footer = 75.
 */
export const SUGGESTION_CHROME_PX = 75;

/**
 * How many result rows fit in about half the map's height: max 6, min 1. 0 (not measured
 * yet) shows the max.
 */
export function suggestionRowsFor(mapHeightPx: number): number {
  if (!(mapHeightPx > 0)) return SUGGESTION_MAX_ROWS;
  const n = Math.floor((mapHeightPx / 2 - SUGGESTION_CHROME_PX) / SUGGESTION_ROW_PX);
  return Math.max(1, Math.min(SUGGESTION_MAX_ROWS, n));
}

/** "Radius filter here" fit animation, ms. */
export const RADIUS_FIT_MS = 350;

/** The drawn circle's extent in EPSG:3857 (same 64-gon the radius shape uses). */
export function circleFitExtent(circle: RadiusCircle): number[] {
  const ext = circular([circle.lon, circle.lat], circle.radiusM, 64).getExtent();
  return transformExtent(ext, "EPSG:4326", "EPSG:3857");
}

export type LabelPlacement = {
  positioning: "center-center" | "top-center";
  offset: [number, number];
  /** True: place the label at the pin (= the circle centre), not the polygon's interior point. */
  atPin: boolean;
};

/** Below-centre gap for the radius label while the pin stands on the centre, px. */
const LABEL_BELOW_PX = 6;
const SAME_POINT_DEG = 1e-9;

/**
 * The radius measurement label is centred on its shape, except while a search pin sits on
 * that circle's centre: then it hangs below the centre so the pin (drawn above the point)
 * stays visible.
 */
export function radiusLabelPlacement(
  shape: { type: string; circle?: { lon: number; lat: number } },
  pin: { lon: number; lat: number } | null,
): LabelPlacement {
  const c = shape.circle;
  if (
    shape.type === "radius" && c && pin &&
    Math.abs(c.lon - pin.lon) < SAME_POINT_DEG && Math.abs(c.lat - pin.lat) < SAME_POINT_DEG
  ) {
    return { positioning: "top-center", offset: [0, LABEL_BELOW_PX], atPin: true };
  }
  return { positioning: "center-center", offset: [0, 0], atPin: false };
}

// ── 162-09: keep the box clear of a top-corner Layers panel ─────────────────
// Geometry from global.css: the zoom buttons sit at left 8px (28px + border); the Layers panel
// is at most 280px wide, inset 8px (top-right) or 50px (top-left). The panel's real width
// varies with layer names, so the widest case is reserved.

/** Full-width box (the .address-search CSS cap). */
export const SEARCH_BOX_MAX_PX = 360;
/** Below this gap the box shows only the magnifier. */
export const SEARCH_BOX_MIN_PX = 200;
/** Clear of the top-left zoom buttons. */
export const SEARCH_BOX_LEFT_EDGE_PX = 48;
/** Top-right panel: 8px inset + 280px max width + 8px gap. */
export const LEGEND_PANEL_RESERVE_PX = 296;
const LEGEND_TOP_LEFT_END_PX = 50 + 280 + 8;
/** The lone magnifier button. */
const SEARCH_ICON_PX = 32;

export type SearchBoxLayout = { narrow: boolean; left?: number; width?: number };

/**
 * Where the search box goes on a map `mapWidth` px wide. `legendCorner` is the Layers panel's
 * corner when the panel is shown, else null. No left/width = the CSS default (top centre).
 */
export function searchBoxLayout(mapWidth: number, legendCorner: string | null): SearchBoxLayout {
  const narrow = mapWidth > 0 && mapWidth < NARROW_MAP_PX;
  if (mapWidth <= 0 || (legendCorner !== "top-right" && legendCorner !== "top-left")) return { narrow };
  const start = legendCorner === "top-left" ? LEGEND_TOP_LEFT_END_PX : SEARCH_BOX_LEFT_EDGE_PX;
  const end = legendCorner === "top-right" ? mapWidth - LEGEND_PANEL_RESERVE_PX : mapWidth - SEARCH_BOX_LEFT_EDGE_PX;
  const gap = end - start;
  if (narrow || gap < SEARCH_BOX_MIN_PX) {
    return gap >= SEARCH_ICON_PX
      ? { narrow: true, left: Math.round(start + (gap - SEARCH_ICON_PX) / 2) }
      : { narrow: true };
  }
  const width = Math.min(SEARCH_BOX_MAX_PX, gap);
  return { narrow: false, left: start + (gap - width) / 2, width };
}
