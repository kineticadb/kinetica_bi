/**
 * Phase 162 (ADDR-V24-02/03): pure helpers between the map view and the address search.
 *
 * The OL view is EPSG:3857 (PITFALL M-03); the geocoder speaks EPSG:4326 degrees, so every
 * value crossing over is transformed here. Only `transform` / `transformExtent` from ol/proj
 * are used so the renderer spec's proj mock covers this module too.
 */
import { transform, transformExtent } from "ol/proj";
import type { GeocodeResult, GeocodeView } from "@kinetica-bi/shared";
import { buildRadiusShape, formatRadiusValue, parseRadiusInput, type RadiusUnit } from "./radiusShape";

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
