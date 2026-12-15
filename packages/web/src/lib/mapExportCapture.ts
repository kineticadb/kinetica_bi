/**
 * Phase 173 (MEXP-V26-02/03/04): capturing the live OpenLayers map for export.
 *
 * 1. Ask for a render and wait for `rendercomplete` (every tile / WMS image loaded and drawn),
 *    up to RENDER_WAIT_MS; past that the export goes ahead with what is drawn and says so.
 * 2. Snapshot every layer canvas under the viewport's `.ol-layers` (basemap, WMS images, shapes,
 *    pins, measure lines), in paint order. Swipe needs nothing here: its clip runs inside each
 *    layer's own prerender/postrender, so the canvases already hold the clipped pixels.
 * 3. A canvas the page may not read (a cross-origin basemap served without CORS taints its
 *    canvas) is left out and reported (the basemap by name). Never silent.
 * 4. Read the measurement labels (DOM overlays), the attribution text, the scale and the theme
 *    tokens, then draw everything (lib/mapExportCompose) and encode PNG, or JPEG in a PDF.
 */
import type OlMap from "ol/Map";
import { getPointResolution } from "ol/proj";
import { BASEMAP_LAYER_CLASS } from "./basemaps";
import {
  composeMapExport,
  canvasMatrix,
  type ExportTheme,
  type LayerCanvasSnapshot,
  type PillSnapshot,
} from "./mapExportCompose";
import {
  MAP_EXPORT_SCALE,
  exportDateText,
  mapExportFileName,
  mapExportLayout,
  niceScaleBar,
  type LegendExportEntry,
  type MapExportOptions,
} from "./mapExport";
import { buildImagePdf, dataUrlToBytes } from "./pdfWriter";

export const RENDER_WAIT_MS = 10_000;
export const BASEMAP_OMITTED_NOTE =
  "The browser would not let the page read the basemap tiles, so the basemap was left out of the export.";
export const LAYER_OMITTED_NOTE = "The browser would not let the page read a map layer, so it was left out of the export.";
export const renderTimeoutNote = (ms: number) =>
  `The map was still loading after ${Math.round(ms / 1000)} s, so the export shows what had been drawn by then.`;

/** JPEG quality inside the PDF. */
const PDF_JPEG_QUALITY = 0.92;
/** Longest scale bar, CSS px (also at most 30% of the map width). */
const SCALE_BAR_MAX_PX = 150;

/** Asks for a render; true on `rendercomplete`, false when the time limit passes first. */
export function waitForRenderComplete(map: OlMap, timeoutMs = RENDER_WAIT_MS): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const onComplete = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      map.un("rendercomplete" as never, onComplete as never);
      resolve(false);
    }, timeoutMs);
    map.once("rendercomplete" as never, onComplete as never);
    map.render();
  });
}

/** True when the page may read the canvas's pixels (it is not tainted by a cross-origin image). */
export function isCanvasReadable(canvas: HTMLCanvasElement): boolean {
  try {
    // A fresh 1x1 scratch every time: once tainted, a canvas stays tainted.
    const probe = document.createElement("canvas");
    probe.width = 1;
    probe.height = 1;
    const ctx = probe.getContext("2d");
    if (!ctx) return false;
    ctx.drawImage(canvas, 0, 0, 1, 1);
    ctx.getImageData(0, 0, 1, 1);
    return true;
  } catch {
    return false;
  }
}

const styleOf = (el: Element) => (typeof getComputedStyle === "function" ? getComputedStyle(el) : null);

/** The container's opacity (computed, else inline) times the canvas's own. */
function opacityOf(container: HTMLElement | null, canvas: HTMLCanvasElement): number {
  const read = (el: HTMLElement | null) => {
    if (!el) return 1;
    const v = parseFloat(styleOf(el)?.opacity || el.style.opacity || "");
    return Number.isFinite(v) ? v : 1;
  };
  return read(container) * read(canvas);
}

function filterOf(container: HTMLElement | null): string {
  if (!container) return "none";
  const v = (styleOf(container)?.filter || container.style.filter || "").trim();
  return v === "" ? "none" : v;
}

export type LayerSnapshotResult = {
  layers: LayerCanvasSnapshot[];
  /** The basemap canvas could not be read and was left out. */
  basemapOmitted: boolean;
  /** Other canvases left out for the same reason. */
  layersOmitted: number;
};

/** Every non-empty layer canvas in paint (DOM) order, minus the unreadable ones. */
export function snapshotLayerCanvases(
  viewport: HTMLElement,
  mapSize: readonly [number, number],
  readable: (c: HTMLCanvasElement) => boolean = isCanvasReadable,
): LayerSnapshotResult {
  const out: LayerSnapshotResult = { layers: [], basemapOmitted: false, layersOmitted: 0 };
  const canvases = viewport.querySelectorAll<HTMLCanvasElement>(".ol-layers canvas");
  canvases.forEach((canvas) => {
    if (!(canvas.width > 0 && canvas.height > 0)) return;
    const container = canvas.parentElement;
    const isBasemap = !!container?.classList.contains(BASEMAP_LAYER_CLASS);
    if (!readable(canvas)) {
      if (isBasemap) out.basemapOmitted = true;
      else out.layersOmitted += 1;
      return;
    }
    const bg = container?.style.backgroundColor || "";
    out.layers.push({
      canvas,
      matrix: canvasMatrix(canvas.style.transform || "", canvas.style.width, canvas.style.height, canvas.width, canvas.height, mapSize),
      opacity: opacityOf(container, canvas),
      filter: filterOf(container),
      background: bg ? bg : null,
    });
  });
  return out;
}

/** The measurement labels (OL overlays holding `.shape-measurement-pill`), in map CSS px. */
export function snapshotPills(viewport: HTMLElement): PillSnapshot[] {
  const origin = viewport.getBoundingClientRect();
  const out: PillSnapshot[] = [];
  viewport.querySelectorAll<HTMLElement>(".shape-measurement-pill").forEach((el) => {
    const text = (el.textContent ?? "").trim();
    const r = el.getBoundingClientRect();
    if (!text || !(r.width > 0 && r.height > 0)) return;
    const cs = styleOf(el);
    out.push({
      x: r.left - origin.left,
      y: r.top - origin.top,
      w: r.width,
      h: r.height,
      text,
      bg: cs?.backgroundColor || "rgba(0, 0, 0, 0.8)",
      fg: cs?.color || "white",
      font: cs ? `${cs.fontWeight || 600} ${cs.fontSize || "13px"} ${cs.fontFamily || "sans-serif"}` : "600 13px sans-serif",
      radius: parseFloat(cs?.borderTopLeftRadius || "") || 6,
    });
  });
  return out;
}

/** The OpenLayers attribution control's text (rendered even while collapsed), de-duplicated. */
export function attributionText(viewport: HTMLElement): string {
  const seen: string[] = [];
  viewport.querySelectorAll(".ol-attribution li").forEach((li) => {
    const t = (li.textContent ?? "").replace(/\s+/g, " ").trim();
    if (t && !seen.includes(t)) seen.push(t);
  });
  return seen.join(" · ");
}

/** A theme token resolved to a colour the canvas understands (var() chains and color-mix included). */
function resolveColor(token: string, fallback: string): string {
  try {
    const probe = document.createElement("span");
    probe.style.color = `var(${token}, ${fallback})`;
    probe.style.display = "none";
    document.body.appendChild(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    return c && !c.includes("var(") ? c : fallback;
  } catch {
    return fallback;
  }
}

/** The CURRENT theme's colours and font, read from the CSS tokens at export time. */
export function readExportTheme(mapTarget: HTMLElement | null): ExportTheme {
  const root = document.documentElement;
  const fontFamily = getComputedStyle(root).getPropertyValue("--font-body").trim();
  const mapBg = mapTarget ? getComputedStyle(mapTarget).backgroundColor : "";
  const panel = resolveColor("--panel-solid", "white");
  return {
    bg: resolveColor("--bg", "white"),
    panel,
    text: resolveColor("--text", "black"),
    muted: resolveColor("--muted", "gray"),
    border: resolveColor("--border", "silver"),
    mapBg: mapBg && mapBg !== "rgba(0, 0, 0, 0)" && mapBg !== "transparent" ? mapBg : panel,
    font: fontFamily || "sans-serif",
  };
}

export type MapExportDeps = {
  legendEntries: readonly LegendExportEntry[];
  theme: ExportTheme;
  now: Date;
  createCanvas?: () => HTMLCanvasElement;
  canvasReadable?: (c: HTMLCanvasElement) => boolean;
  waitMs?: number;
};

export type MapExportResult = { blob: Blob; filename: string; notes: string[] };

function canvasToBlob(canvas: HTMLCanvasElement, type: string): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("The browser could not encode the image."))), type);
  });
}

/** Captures the map as shown and returns the file to download plus anything the user must be told. */
export async function runMapExport(map: OlMap, opts: MapExportOptions, deps: MapExportDeps): Promise<MapExportResult> {
  const size = map.getSize();
  if (!size || !(size[0] > 0 && size[1] > 0)) throw new Error("The map is not visible, so it can't be exported.");
  const mapSize: [number, number] = [size[0], size[1]];
  const waitMs = deps.waitMs ?? RENDER_WAIT_MS;
  const notes: string[] = [];

  const complete = await waitForRenderComplete(map, waitMs);
  if (!complete) notes.push(renderTimeoutNote(waitMs));

  const viewport = map.getViewport();
  const snap = snapshotLayerCanvases(viewport, mapSize, deps.canvasReadable ?? isCanvasReadable);
  if (snap.basemapOmitted) notes.push(BASEMAP_OMITTED_NOTE);
  if (snap.layersOmitted > 0) notes.push(LAYER_OMITTED_NOTE);

  let scaleBar: { px: number; label: string } | null = null;
  if (opts.scaleBar) {
    const view = map.getView();
    const res = view.getResolution();
    const center = view.getCenter();
    if (res !== undefined && center) {
      const mpp = getPointResolution(view.getProjection(), res, center, "m");
      scaleBar = niceScaleBar(mpp, Math.min(SCALE_BAR_MAX_PX, mapSize[0] * 0.3));
    }
  }

  const legend = opts.legend && deps.legendEntries.length ? deps.legendEntries : null;
  const layout = mapExportLayout({ mapW: mapSize[0], mapH: mapSize[1], title: opts.title, legend });
  const canvas = (deps.createCanvas ?? (() => document.createElement("canvas")))();
  canvas.width = Math.round(layout.width * MAP_EXPORT_SCALE);
  canvas.height = Math.round(layout.height * MAP_EXPORT_SCALE);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("The browser could not create a drawing surface for the export.");

  composeMapExport(ctx, {
    layout,
    layers: snap.layers,
    pills: snapshotPills(viewport),
    title: opts.title,
    legend,
    scaleBar,
    attribution: opts.attribution ? attributionText(viewport) || null : null,
    dateText: exportDateText(deps.now),
    theme: deps.theme,
  });

  const filename = mapExportFileName(opts.title, opts.format, deps.now);
  if (opts.format === "png") {
    return { blob: await canvasToBlob(canvas, "image/png"), filename, notes };
  }
  const jpeg = dataUrlToBytes(canvas.toDataURL("image/jpeg", PDF_JPEG_QUALITY));
  const pdf = buildImagePdf(jpeg, canvas.width, canvas.height, opts.page);
  return { blob: new Blob([pdf], { type: "application/pdf" }), filename, notes };
}

/** Saves a blob through a temporary link. */
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Revoke after the click has been handled (some browsers read the URL asynchronously).
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
