/**
 * Phase 173 (MEXP-V26-02/03): map export, the pure parts: the download filename, the scale bar
 * length, the legend entries and the image layout (title band, map, legend panel, footer).
 *
 * Layout units are CSS pixels of the map as shown; the image is drawn at MAP_EXPORT_SCALE (2x).
 */
import type { ResolvedLegendLayer } from "./resolveLegendLayers";
import { coalesceCbConfig, isCbConfigConfigured } from "./cbConfig";
import { aarrggbbToCssColor, breakDisplayText, legendLayerName } from "./legendText";

export type MapExportFormat = "png" | "pdf";
export type MapExportPage = "letter" | "a4";
export type MapExportOptions = {
  title: string;
  format: MapExportFormat;
  page: MapExportPage;
  legend: boolean;
  scaleBar: boolean;
  attribution: boolean;
};

/** Output pixels per on-screen CSS pixel. */
export const MAP_EXPORT_SCALE = 2;

const pad2 = (n: number) => String(n).padStart(2, "0");

/** Local date as YYYY-MM-DD. */
export function exportDateText(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

const MAX_NAME = 100;

/** `<title or "map">-YYYY-MM-DD.png|pdf`, the title cleaned of characters filenames cannot hold. */
export function mapExportFileName(title: string, format: MapExportFormat, d: Date): string {
  const cleaned = title
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, "")
    .slice(0, MAX_NAME)
    .trim();
  return `${cleaned || "map"}-${exportDateText(d)}.${format}`;
}

export type ScaleBarSpec = { meters: number; px: number; label: string };

/**
 * The longest 1, 2 or 5 x 10^n metre length that fits in `maxPx` at `metersPerPixel` (the map's
 * point resolution at the view centre, as OpenLayers' ScaleLine uses). Metric, like the ScaleLine.
 */
export function niceScaleBar(metersPerPixel: number, maxPx: number): ScaleBarSpec | null {
  if (!(metersPerPixel > 0) || !Number.isFinite(metersPerPixel) || !(maxPx > 0)) return null;
  const maxMeters = metersPerPixel * maxPx;
  const pow = 10 ** Math.floor(Math.log10(maxMeters));
  const step = [5, 2, 1].find((f) => f * pow <= maxMeters) ?? 1;
  // Rounded so 5 x 0.1 reads 0.5, not 0.5000000000000001.
  const meters = Number((step * pow).toPrecision(12));
  const label =
    meters >= 1000 ? `${meters / 1000} km` : meters >= 1 ? `${meters} m` : `${Number((meters * 100).toPrecision(12))} cm`;
  return { meters, px: meters / metersPerPixel, label };
}

export type LegendExportRow = { color: string; text: string };
export type LegendExportEntry = { name: string; chip?: string; rows: LegendExportRow[]; note?: string };

/**
 * The in-map legend's entries for the layers the map is drawing: eye on, the dynamic view
 * materialized, and inside the layer's zoom range. Same names, chips and break rows as
 * LayersLegendPanel.
 */
export function legendExportEntries(resolved: readonly ResolvedLegendLayer[]): LegendExportEntry[] {
  const out: LegendExportEntry[] = [];
  for (const { layer, visible, dvStatus, zoomActive, h3Label, boundaryLabel } of resolved) {
    if (!visible) continue;
    if (dvStatus !== undefined && dvStatus !== "materialized") continue;
    if (zoomActive === false) continue;
    const renderMode = (layer.config as { renderMode?: string })?.renderMode ?? "raster";
    const isH3 = renderMode === "h3";
    const isBnd = renderMode === "boundary" && !!boundaryLabel;
    const isCb = renderMode === "classbreak" || isH3 || isBnd;
    const cb = coalesceCbConfig(layer.cb_config);
    const configured = isCb && isCbConfigConfigured(cb);
    const entry: LegendExportEntry = { name: legendLayerName(layer), rows: [] };
    if (isH3) entry.chip = `Hexagons · ${h3Label ?? "Count"}`;
    if (isBnd) entry.chip = `Boundaries · ${boundaryLabel}`;
    if (configured) entry.rows = cb.breaks.map((b) => ({ color: aarrggbbToCssColor(b.color), text: breakDisplayText(b) }));
    if (isCb && !configured) entry.note = isH3 ? "Building hexagons…" : isBnd ? "Building boundaries…" : "No breaks configured";
    out.push(entry);
  }
  return out;
}

export type Box = { x: number; y: number; w: number; h: number };
export type MapExportLayout = {
  width: number;
  height: number;
  title: Box | null;
  map: Box;
  legend: Box | null;
  footer: Box;
};

/** Layout metrics (CSS px). Shared with the drawing code so text sits where the layout made room. */
export const EXPORT_METRICS = {
  pad: 12,
  titleH: 44,
  titleFont: 20,
  legendW: 220,
  legendHeaderH: 20,
  legendNameH: 18,
  legendLineH: 16,
  legendGap: 8,
  footerH: 28,
  smallFont: 11,
  textFont: 12,
} as const;

function legendHeight(entries: readonly LegendExportEntry[]): number {
  const m = EXPORT_METRICS;
  let h = m.pad + m.legendHeaderH;
  for (const e of entries) {
    h += m.legendNameH;
    if (e.chip) h += m.legendLineH;
    h += e.rows.length * m.legendLineH;
    if (e.note) h += m.legendLineH;
    h += m.legendGap;
  }
  return h + m.pad;
}

/** Title band on top (when the title is not blank), the map, the legend panel on its right, the footer. */
export function mapExportLayout(input: {
  mapW: number;
  mapH: number;
  title: string;
  legend: readonly LegendExportEntry[] | null;
}): MapExportLayout {
  const m = EXPORT_METRICS;
  const { mapW, mapH } = input;
  const titleH = input.title.trim() ? m.titleH : 0;
  const hasLegend = !!input.legend && input.legend.length > 0;
  const legendW = hasLegend ? m.legendW : 0;
  const bodyH = hasLegend ? Math.max(mapH, legendHeight(input.legend!)) : mapH;
  const width = mapW + legendW;
  return {
    width,
    height: titleH + bodyH + m.footerH,
    title: titleH ? { x: 0, y: 0, w: width, h: titleH } : null,
    map: { x: 0, y: titleH, w: mapW, h: mapH },
    legend: hasLegend ? { x: mapW, y: titleH, w: legendW, h: bodyH } : null,
    footer: { x: 0, y: titleH + bodyH, w: width, h: m.footerH },
  };
}
