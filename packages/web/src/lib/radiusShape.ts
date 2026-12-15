/**
 * Phase 158 (RADIUS-V23-02/05/08/10): pure helpers for the "Radius from point" tool.
 *
 * A radius shape is stored like any other drawn shape (a 64-gon `wkt` in EPSG:4326, used by the
 * map, chips, combination hash and every pre-158 path) plus an optional `circle` the server turns
 * into an exact ST_DWITHIN predicate (158-01). Values and wording come from the 158-01 "Defaults
 * taken" table: 500 m default, 1 m .. 1000 km, decimals allowed, labels at 4 decimals (lat, lon).
 *
 * The only OL call is `circular` (geodesic polygon on the sphere, vertices on the circle).
 */
import { colord } from "colord";
import { circular } from "ol/geom/Polygon";
import WKT from "ol/format/WKT";
import { RADIUS_MAX_M, RADIUS_MIN_M, type RadiusCircle } from "@kinetica-bi/shared";
import { AI_ACCENT_FALLBACK_ARGB } from "./aiLayerBuild";
import type { Shape } from "../store/spatialFilterStore";

export type RadiusUnit = "m" | "km";

/** Pre-fill when nothing is remembered for a map (RADIUS-V23-03). */
export const RADIUS_DEFAULT: { value: number; unit: RadiusUnit } = { value: 500, unit: "m" };

/** Sides of the display polygon (same count as the drag circle). */
export const RADIUS_POLYGON_SIDES = 64;

export type RadiusParseResult =
  | { ok: true; radiusM: number; value: number }
  | { ok: false; reason: string };

const NEGATIVE_NUMBER = /^-\d*\.?\d+$/;
const PLAIN_NUMBER = /^\d*\.?\d+$/;

/**
 * Validate the typed radius. Only plain decimals pass (no comma, exponent, sign or unit text).
 * Phase 171: `noun` words the reasons for other distances ("width" for the corridor tool).
 */
export function parseRadiusInput(text: string, unit: RadiusUnit, noun = "radius"): RadiusParseResult {
  const t = text.trim();
  if (t === "") return { ok: false, reason: `Enter a ${noun}.` };
  if (NEGATIVE_NUMBER.test(t)) return { ok: false, reason: `The ${noun} must be more than 0.` };
  if (!PLAIN_NUMBER.test(t)) return { ok: false, reason: "Enter a number, e.g. 500." };
  const value = Number(t);
  if (value === 0) return { ok: false, reason: `The ${noun} must be more than 0.` };
  const radiusM = unit === "km" ? value * 1000 : value;
  if (radiusM < RADIUS_MIN_M) return { ok: false, reason: `The ${noun} must be at least 1 m.` };
  if (radiusM > RADIUS_MAX_M) return { ok: false, reason: `The ${noun} can be at most 1000 km.` };
  return { ok: true, radiusM, value };
}

/** "500 m" / "12.5 m" (1 dp) or "2.5 km" / "1.235 km" (up to 3 dp); trailing zeros dropped. */
export function formatRadiusValue(radiusM: number, unit: RadiusUnit): string {
  if (unit === "km") return `${Number((radiusM / 1000).toFixed(3))} km`;
  return `${Number(radiusM.toFixed(1))} m`;
}

/** RADIUS-V23-08: "Within 500 m of 40.7128, -74.0060" (lat first, 4 decimals). */
export function formatRadiusLabel(c: RadiusCircle, unit: RadiusUnit): string {
  return `Within ${formatRadiusValue(c.radiusM, unit)} of ${c.lat.toFixed(4)}, ${c.lon.toFixed(4)}`;
}

/** Wrap a longitude into [-180, 180] (wrapped-world clicks); in-range values are untouched. */
export function normalizeLon(lon: number): number {
  if (lon >= -180 && lon <= 180) return lon;
  return ((((lon + 180) % 360) + 360) % 360) - 180;
}

/** Build the addShape payload for a radius circle centred on (lon, lat). */
export function buildRadiusShape(args: { lon: number; lat: number; radiusM: number; unit: RadiusUnit }): {
  type: "radius";
  wkt: string;
  measurement: string;
  label: string;
  circle: RadiusCircle;
} {
  const circle: RadiusCircle = { lon: normalizeLon(args.lon), lat: args.lat, radiusM: args.radiusM };
  const poly = circular([circle.lon, circle.lat], circle.radiusM, RADIUS_POLYGON_SIDES);
  const wkt = new WKT().writeGeometry(poly);
  return {
    type: "radius" as const,
    wkt,
    measurement: formatRadiusValue(circle.radiusM, args.unit),
    label: formatRadiusLabel(circle, args.unit),
    circle,
  };
}

/**
 * Chip text: a radius shape's label already holds its size; other shapes add "(measurement)",
 * unless the measurement just repeats the label (outline-only boundary: both are the polygon's name).
 */
export function shapeChipText(shape: Pick<Shape, "label" | "measurement"> & { circle?: unknown }): string {
  if (shape.circle || shape.measurement === shape.label) return shape.label;
  return `${shape.label} (${shape.measurement})`;
}

export type ShapeColors = {
  /** Outline colour (--accent-2). */
  stroke: string;
  /** Unselected fill: the stroke colour at 10%. */
  fill: string;
  /** Selected fill: the stroke colour at 25%. */
  fillSelected: string;
  /** Contrasting edge drawn under the outline (--bg: dark edge in dark theme, light in light). */
  edge: string;
};

/** A token value: inline first (applyBrandTokens sets brand tokens inline; jsdom shadowing), then computed. */
function readToken(el: HTMLElement, name: string): string {
  return (el.style.getPropertyValue(name) || getComputedStyle(el).getPropertyValue(name)).trim();
}

function parseColor(raw: string) {
  if (!raw) return null;
  const c = colord(raw);
  return c.isValid() ? c : null;
}

/**
 * 158-06 (RADIUS-V23-10, operator review): ONE palette for every drawn shape (bbox, lasso, circle,
 * radius). Stroke is the brand secondary `--accent-2` (fallback `--accent`, then the AI accent);
 * the edge underneath comes from `--bg` so the outline reads on any basemap in both themes.
 * Read per style call, so a theme or brand change only needs a layer re-render.
 */
export function readShapeColors(root?: HTMLElement): ShapeColors {
  const el = root ?? document.documentElement;
  const c =
    parseColor(readToken(el, "--accent-2")) ??
    parseColor(readToken(el, "--accent")) ??
    colord(`#${AI_ACCENT_FALLBACK_ARGB.slice(2)}`);
  // No --bg (bare element / tests): a neutral dark edge, half-transparent so it never dominates.
  const edge = parseColor(readToken(el, "--bg")) ?? colord({ r: 0, g: 0, b: 0, a: 0.5 });
  return {
    stroke: c.toRgbString(),
    fill: c.alpha(0.1).toRgbString(),
    fillSelected: c.alpha(0.25).toRgbString(),
    edge: edge.toRgbString(),
  };
}
