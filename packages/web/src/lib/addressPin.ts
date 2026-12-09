/**
 * Phase 162-07 (operator review 162-4): the address result pin, a map-pin (teardrop) marker.
 *
 * ~24 px tall, --accent-2 fill, --bg edge and inner dot (colours from readShapeColors, like the
 * drawn shapes). Drawn at runtime on a canvas, so there is no external asset and no SVG string.
 * The tip is the bottom centre of the image and the Icon anchor is [0.5, 1], so the tip sits
 * exactly on the result point.
 */
import { Style, Icon } from "ol/style";
import type { ShapeColors } from "./radiusShape";

export const PIN_WIDTH_PX = 18;
export const PIN_HEIGHT_PX = 24;
const EDGE_WIDTH_PX = 2;
const HEAD_R_PX = 8;
const DOT_R_PX = 3;

export type PinGeometry = {
  width: number;
  height: number;
  edgeWidth: number;
  head: { cx: number; cy: number; r: number };
  dotR: number;
  tip: [number, number];
  anchor: [number, number];
};

/** Layout in CSS px: a round head on top, two tangent sides meeting at the tip (bottom centre). */
export function pinGeometry(): PinGeometry {
  const cx = PIN_WIDTH_PX / 2;
  const cy = HEAD_R_PX + EDGE_WIDTH_PX / 2;
  const tip: [number, number] = [cx, PIN_HEIGHT_PX];
  return {
    width: PIN_WIDTH_PX,
    height: PIN_HEIGHT_PX,
    edgeWidth: EDGE_WIDTH_PX,
    head: { cx, cy, r: HEAD_R_PX },
    dotR: DOT_R_PX,
    tip,
    anchor: [tip[0] / PIN_WIDTH_PX, tip[1] / PIN_HEIGHT_PX],
  };
}

/** Draws the pin into a context whose canvas is PIN_WIDTH_PX x PIN_HEIGHT_PX times `scale`. */
export function drawPin(ctx: CanvasRenderingContext2D, colors: ShapeColors, scale: number): void {
  const g = pinGeometry();
  const { cx, cy, r } = g.head;
  ctx.scale(scale, scale);
  // The sides are tangent to the head and meet at the tip.
  const d = g.tip[1] - cy;
  const phi = Math.acos(r / d);
  const down = Math.PI / 2; // canvas y grows downwards
  ctx.beginPath();
  ctx.arc(cx, cy, r, down + phi, down - phi + 2 * Math.PI);
  ctx.lineTo(g.tip[0], g.tip[1]);
  ctx.closePath();
  ctx.fillStyle = colors.stroke;
  ctx.fill();
  ctx.lineWidth = g.edgeWidth;
  ctx.lineJoin = "round";
  ctx.strokeStyle = colors.edge;
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(cx, cy, g.dotR, 0, 2 * Math.PI);
  ctx.fillStyle = colors.edge;
  ctx.fill();
}

export type PinStyleOptions = {
  pixelRatio?: number;
  makeCanvas?: (width: number, height: number) => HTMLCanvasElement;
};

const defaultCanvas = (width: number, height: number): HTMLCanvasElement => {
  const c = document.createElement("canvas");
  c.width = width;
  c.height = height;
  return c;
};

/** One OL style for the pin in these colours (drawn sharp for the screen's pixel ratio). */
export function buildPinStyle(colors: ShapeColors, opts: PinStyleOptions = {}): Style {
  const ratio = Math.max(1, Math.ceil(opts.pixelRatio ?? (typeof window !== "undefined" ? window.devicePixelRatio : 1) ?? 1));
  const canvas = (opts.makeCanvas ?? defaultCanvas)(PIN_WIDTH_PX * ratio, PIN_HEIGHT_PX * ratio);
  const ctx = canvas.getContext("2d");
  if (ctx) drawPin(ctx, colors, ratio);
  const g = pinGeometry();
  return new Style({
    image: new Icon({
      img: canvas,
      anchor: g.anchor,
      anchorXUnits: "fraction",
      anchorYUnits: "fraction",
      scale: 1 / ratio,
    }),
  });
}

/** Re-uses the last style while the colours are unchanged; a theme/brand change makes a new one. */
export function createPinStyleCache(build: (c: ShapeColors) => Style = (c) => buildPinStyle(c)) {
  let key = "";
  let style: Style | null = null;
  return (colors: ShapeColors): Style => {
    const k = `${colors.stroke}|${colors.edge}`;
    if (!style || k !== key) {
      key = k;
      style = build(colors);
    }
    return style;
  };
}
