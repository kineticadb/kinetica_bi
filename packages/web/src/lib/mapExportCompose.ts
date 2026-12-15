/**
 * Phase 173 (MEXP-V26-02/05): draws the map export onto one 2D context: the theme background,
 * the title band, every map layer canvas (the OpenLayers "export map" pattern: each canvas
 * through its own CSS transform, with its container's opacity and CSS filter), the measurement
 * labels, the scale bar, the legend panel and the footer (attribution + export date).
 *
 * Everything is drawn in layout units (CSS px) under a scale(2) transform, except the layer
 * canvases, whose own matrices map canvas pixels to CSS px. Colours come from the theme tokens
 * the caller read at export time.
 */
import { EXPORT_METRICS, MAP_EXPORT_SCALE, type Box, type LegendExportEntry, type MapExportLayout } from "./mapExport";

export type Matrix = [number, number, number, number, number, number];

export type ExportTheme = {
  bg: string;
  panel: string;
  text: string;
  muted: string;
  border: string;
  /** The map's own background (seen where no layer draws). */
  mapBg: string;
  /** Font family list. */
  font: string;
};

export type LayerCanvasSnapshot = {
  canvas: CanvasImageSource;
  /** Canvas pixels -> map CSS pixels. */
  matrix: Matrix;
  opacity: number;
  /** CSS filter of the layer's container ("none" when unset), e.g. the dark basemap filter. */
  filter: string;
  /** The layer container's background colour, if any. */
  background: string | null;
};

/** A DOM overlay label (measurement pill), in map CSS px. */
export type PillSnapshot = {
  x: number;
  y: number;
  w: number;
  h: number;
  text: string;
  bg: string;
  fg: string;
  font: string;
  radius: number;
};

export type ComposeInput = {
  layout: MapExportLayout;
  layers: readonly LayerCanvasSnapshot[];
  pills: readonly PillSnapshot[];
  title: string;
  legend: readonly LegendExportEntry[] | null;
  scaleBar: { px: number; label: string } | null;
  attribution: string | null;
  dateText: string;
  theme: ExportTheme;
};

/** Canvas pixels -> CSS pixels for an OpenLayers layer canvas (its `matrix(...)` style, else its CSS size). */
export function canvasMatrix(
  transform: string,
  styleW: string,
  styleH: string,
  canvasW: number,
  canvasH: number,
  mapSize: readonly [number, number],
): Matrix {
  const m = /^matrix\(([^)]*)\)$/.exec(transform.trim());
  if (m) {
    const n = m[1].split(",").map((v) => Number(v.trim()));
    if (n.length === 6 && n.every(Number.isFinite)) return n as Matrix;
  }
  const w = parseFloat(styleW);
  const h = parseFloat(styleH);
  const cssW = Number.isFinite(w) && w > 0 ? w : mapSize[0];
  const cssH = Number.isFinite(h) && h > 0 ? h : mapSize[1];
  return [cssW / canvasW, 0, 0, cssH / canvasH, 0, 0];
}

const font = (theme: ExportTheme, px: number, weight = 400) => `${weight} ${px}px ${theme.font}`;

/** Text cut with an ellipsis to fit maxW (measured with the current font). */
function fitText(ctx: CanvasRenderingContext2D, text: string, maxW: number): string {
  if (maxW <= 0) return "";
  if (ctx.measureText(text).width <= maxW) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (ctx.measureText(text.slice(0, mid) + "…").width <= maxW) lo = mid;
    else hi = mid - 1;
  }
  return text.slice(0, lo).trimEnd() + "…";
}

function roundedRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  if (typeof ctx.roundRect === "function") ctx.roundRect(x, y, w, h, r);
  else ctx.rect(x, y, w, h);
}

function drawLayers(ctx: CanvasRenderingContext2D, input: ComposeInput, s: number) {
  const { map } = input.layout;
  ctx.save();
  ctx.setTransform(s, 0, 0, s, 0, 0);
  ctx.beginPath();
  ctx.rect(map.x, map.y, map.w, map.h);
  ctx.clip();
  ctx.fillStyle = input.theme.mapBg;
  ctx.fillRect(map.x, map.y, map.w, map.h);
  for (const l of input.layers) {
    const [a, b, c, d, e, f] = l.matrix;
    ctx.save();
    ctx.setTransform(s * a, s * b, s * c, s * d, s * (e + map.x), s * (f + map.y));
    ctx.globalAlpha = l.opacity;
    ctx.filter = l.filter || "none";
    const w = "width" in l.canvas ? Number((l.canvas as { width: number }).width) : 0;
    const h = "height" in l.canvas ? Number((l.canvas as { height: number }).height) : 0;
    if (l.background) {
      ctx.fillStyle = l.background;
      ctx.fillRect(0, 0, w, h);
    }
    ctx.drawImage(l.canvas, 0, 0);
    ctx.restore();
  }
  ctx.restore();
}

function drawPills(ctx: CanvasRenderingContext2D, input: ComposeInput, s: number) {
  const { map } = input.layout;
  ctx.save();
  ctx.setTransform(s, 0, 0, s, s * map.x, s * map.y);
  // A label hanging over the map's edge is cut there, as on screen.
  ctx.beginPath();
  ctx.rect(0, 0, map.w, map.h);
  ctx.clip();
  for (const p of input.pills) {
    ctx.fillStyle = p.bg;
    roundedRect(ctx, p.x, p.y, p.w, p.h, p.radius);
    ctx.fill();
    ctx.fillStyle = p.fg;
    ctx.font = p.font;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(p.text, p.x + p.w / 2, p.y + p.h / 2);
  }
  ctx.restore();
}

function drawScaleBar(ctx: CanvasRenderingContext2D, input: ComposeInput, bar: { px: number; label: string }) {
  const { map } = input.layout;
  const { theme } = input;
  const m = EXPORT_METRICS;
  ctx.font = font(theme, m.smallFont);
  const labelW = ctx.measureText(bar.label).width;
  const boxW = Math.max(bar.px, labelW) + 12;
  const boxH = 26;
  const x = map.x + m.pad;
  const y = map.y + map.h - m.pad - boxH;
  ctx.fillStyle = theme.panel;
  ctx.globalAlpha = 0.9;
  roundedRect(ctx, x, y, boxW, boxH, 4);
  ctx.fill();
  ctx.globalAlpha = 1;
  // The bar: a bracket like OpenLayers' ScaleLine (left, bottom, right edges).
  const bx = x + 6;
  const by = y + boxH - 6;
  ctx.strokeStyle = theme.text;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(bx, by - 6);
  ctx.lineTo(bx, by);
  ctx.lineTo(bx + bar.px, by);
  ctx.lineTo(bx + bar.px, by - 6);
  ctx.stroke();
  ctx.fillStyle = theme.text;
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
  ctx.fillText(bar.label, bx + 2, by - 5);
}

function drawLegend(ctx: CanvasRenderingContext2D, box: Box, entries: readonly LegendExportEntry[], theme: ExportTheme) {
  const m = EXPORT_METRICS;
  ctx.fillStyle = theme.panel;
  ctx.fillRect(box.x, box.y, box.w, box.h);
  ctx.strokeStyle = theme.border;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(box.x + 0.5, box.y);
  ctx.lineTo(box.x + 0.5, box.y + box.h);
  ctx.stroke();

  const left = box.x + m.pad;
  const maxW = box.w - 2 * m.pad;
  let y = box.y + m.pad;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillStyle = theme.muted;
  ctx.font = font(theme, m.smallFont, 600);
  ctx.fillText("LEGEND", left, y + m.legendHeaderH / 2);
  y += m.legendHeaderH;
  for (const e of entries) {
    ctx.fillStyle = theme.text;
    ctx.font = font(theme, m.textFont, 600);
    ctx.fillText(fitText(ctx, e.name, maxW), left, y + m.legendNameH / 2);
    y += m.legendNameH;
    ctx.font = font(theme, m.smallFont);
    if (e.chip) {
      ctx.fillStyle = theme.muted;
      ctx.fillText(fitText(ctx, e.chip, maxW), left, y + m.legendLineH / 2);
      y += m.legendLineH;
    }
    for (const r of e.rows) {
      const sw = 12;
      ctx.fillStyle = r.color;
      ctx.fillRect(left, y + (m.legendLineH - sw) / 2, sw, sw);
      ctx.strokeStyle = theme.border;
      ctx.strokeRect(left, y + (m.legendLineH - sw) / 2, sw, sw);
      ctx.fillStyle = theme.text;
      ctx.fillText(fitText(ctx, r.text, maxW - sw - 6), left + sw + 6, y + m.legendLineH / 2);
      y += m.legendLineH;
    }
    if (e.note) {
      ctx.fillStyle = theme.muted;
      ctx.fillText(fitText(ctx, e.note, maxW), left, y + m.legendLineH / 2);
      y += m.legendLineH;
    }
    y += m.legendGap;
  }
}

/** Draws the whole export. The caller sizes the canvas to layout.width/height x `scale`. */
export function composeMapExport(ctx: CanvasRenderingContext2D, input: ComposeInput, scale = MAP_EXPORT_SCALE): void {
  const { layout, theme } = input;
  const m = EXPORT_METRICS;
  const s = scale;

  ctx.setTransform(s, 0, 0, s, 0, 0);
  ctx.globalAlpha = 1;
  ctx.fillStyle = theme.bg;
  ctx.fillRect(0, 0, layout.width, layout.height);

  if (layout.title) {
    const t = layout.title;
    ctx.fillStyle = theme.panel;
    ctx.fillRect(t.x, t.y, t.w, t.h);
    ctx.fillStyle = theme.text;
    ctx.font = font(theme, m.titleFont, 700);
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(fitText(ctx, input.title.trim(), t.w - 2 * m.pad), t.x + m.pad, t.y + t.h / 2);
  }

  drawLayers(ctx, input, s);
  if (input.pills.length) drawPills(ctx, input, s);

  ctx.setTransform(s, 0, 0, s, 0, 0);
  if (input.scaleBar) drawScaleBar(ctx, input, input.scaleBar);
  if (layout.legend && input.legend && input.legend.length) drawLegend(ctx, layout.legend, input.legend, theme);

  // Footer: attribution on the left, the export date on the right.
  const f = layout.footer;
  ctx.fillStyle = theme.panel;
  ctx.fillRect(f.x, f.y, f.w, f.h);
  ctx.font = font(theme, m.smallFont);
  ctx.textBaseline = "middle";
  ctx.fillStyle = theme.muted;
  const date = `Exported ${input.dateText}`;
  ctx.textAlign = "right";
  ctx.fillText(date, f.x + f.w - m.pad, f.y + f.h / 2);
  if (input.attribution) {
    const room = f.w - 3 * m.pad - ctx.measureText(date).width;
    ctx.textAlign = "left";
    ctx.fillText(fitText(ctx, input.attribution, room), f.x + m.pad, f.y + f.h / 2);
  }
}
