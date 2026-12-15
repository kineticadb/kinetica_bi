/**
 * Phase 169 (SWIPE-V25-02/03/04): swipe — compare map layers with a draggable vertical divider.
 *
 * The Left layer is drawn only left of the divider and the Right layer only right of it; every
 * other visible layer is drawn on both sides. `frac` is the divider's position as a fraction of the
 * map width (0 = left edge, 1 = right edge).
 */
import type { DashboardLayerDto, TableDto } from "../api/client";

export type SwipeSide = "left" | "right";
export type SwipePick = { left: number | null; right: number | null };
export type SwipeOption = { id: number; name: string };

export const SWIPE_KEY_STEP = 0.02;
export const SWIPE_KEY_STEP_BIG = 0.1;

/** Visible layers, top-most first (lowest position), named like the Layers list. */
export function swipeLayerOptions(layers: readonly DashboardLayerDto[], tables: readonly TableDto[]): SwipeOption[] {
  return [...layers]
    .sort((a, b) => a.position - b.position)
    .map((l) => {
      const cfg = (l.config ?? {}) as { name?: unknown; renderMode?: unknown };
      const custom = typeof cfg.name === "string" ? cfg.name.trim() : "";
      if (custom) return { id: l.id, name: custom };
      const t = tables.find((x) => x.id === l.table_id);
      const source = t ? (t.schema ? `${t.schema}.${t.name}` : t.name) : `Layer ${l.id}`;
      const mode = typeof cfg.renderMode === "string" ? cfg.renderMode : "raster";
      return { id: l.id, name: `${source} — ${mode}` };
    });
}

/** Left = the top-most layer, Right = none ("one layer vs the rest"). */
export function defaultSwipePick(options: readonly SwipeOption[]): SwipePick {
  return { left: options[0]?.id ?? null, right: null };
}

/** A picked layer that is no longer visible drops to none. Same object when nothing changes. */
export function reconcileSwipePick(pick: SwipePick, options: readonly SwipeOption[]): SwipePick {
  const has = (id: number | null) => id === null || options.some((o) => o.id === id);
  if (has(pick.left) && has(pick.right)) return pick;
  return { left: has(pick.left) ? pick.left : null, right: has(pick.right) ? pick.right : null };
}

/** Sets one side; a layer is never on both sides (picking the other side's layer moves it). */
export function setSwipeSide(pick: SwipePick, side: SwipeSide, id: number | null): SwipePick {
  const other: SwipeSide = side === "left" ? "right" : "left";
  const next = { ...pick, [side]: id } as SwipePick;
  if (id !== null && next[other] === id) next[other] = null;
  return next;
}

export function clampSwipeFrac(f: number): number {
  if (!Number.isFinite(f)) return 0.5;
  return Math.min(1, Math.max(0, f));
}

/** New position for a key on the divider handle, or null for other keys. */
export function swipeKeyFrac(frac: number, key: string, shift: boolean): number | null {
  const step = shift ? SWIPE_KEY_STEP_BIG : SWIPE_KEY_STEP;
  if (key === "ArrowLeft" || key === "ArrowDown") return clampSwipeFrac(frac - step);
  if (key === "ArrowRight" || key === "ArrowUp") return clampSwipeFrac(frac + step);
  if (key === "Home") return 0;
  if (key === "End") return 1;
  return null;
}

/** The part of the map (CSS pixels, [x0, y0, x1, y1]) a side's layer keeps. */
export function swipeClipBox(side: SwipeSide, frac: number, size: readonly [number, number]): [number, number, number, number] {
  const [w, h] = size;
  const x = w * clampSwipeFrac(frac);
  return side === "left" ? [0, 0, x, h] : [x, 0, w, h];
}

/**
 * Clips the layer's canvas to a box (call from the layer's `prerender`; `ctx.restore()` in
 * `postrender`). `toPixel` maps a CSS map pixel to the canvas pixel (OpenLayers getRenderPixel),
 * which accounts for the device pixel ratio and any canvas rotation.
 */
export function clipCanvasToBox(
  ctx: CanvasRenderingContext2D,
  box: readonly [number, number, number, number],
  toPixel: (p: number[]) => number[],
): void {
  const [x0, y0, x1, y1] = box;
  const tl = toPixel([x0, y0]);
  const tr = toPixel([x1, y0]);
  const br = toPixel([x1, y1]);
  const bl = toPixel([x0, y1]);
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(tl[0], tl[1]);
  ctx.lineTo(tr[0], tr[1]);
  ctx.lineTo(br[0], br[1]);
  ctx.lineTo(bl[0], bl[1]);
  ctx.closePath();
  ctx.clip();
}
