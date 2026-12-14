/** Phase 169 (SWIPE-V25-02/03/04): swipe helpers — layer options, left/right pick, divider, clip box. */
import { describe, it, expect, vi } from "vitest";
import {
  swipeLayerOptions,
  defaultSwipePick,
  reconcileSwipePick,
  setSwipeSide,
  clampSwipeFrac,
  swipeKeyFrac,
  swipeClipBox,
  clipCanvasToBox,
} from "./mapSwipe";
import type { DashboardLayerDto, TableDto } from "../api/client";

const L = (id: number, position: number, config: Record<string, unknown> = {}, table_id: number | null = 1) =>
  ({ id, position, table_id, dynamic_view_id: null, config: { renderMode: "raster", ...config } }) as unknown as DashboardLayerDto;
const tables = [{ id: 1, name: "nyctaxi", schema: "demo" }] as TableDto[];

describe("SWP-1: layer options", () => {
  it("top-most first (lowest position); name = config.name, else 'schema.table — mode'", () => {
    const opts = swipeLayerOptions([L(5, 2, { renderMode: "heatmap" }), L(7, 0, { name: "Pickups" }), L(9, 1, { name: "  " }, 3)], tables);
    expect(opts).toEqual([
      { id: 7, name: "Pickups" },
      { id: 9, name: "Layer 9 — raster" },
      { id: 5, name: "demo.nyctaxi — heatmap" },
    ]);
  });
});

describe("SWP-2: left / right pick", () => {
  const opts = [{ id: 7, name: "A" }, { id: 9, name: "B" }];
  it("default: left = top-most, right = none; nothing when there are no layers", () => {
    expect(defaultSwipePick(opts)).toEqual({ left: 7, right: null });
    expect(defaultSwipePick([])).toEqual({ left: null, right: null });
  });
  it("picking the other side's layer moves it (never both sides)", () => {
    expect(setSwipeSide({ left: 7, right: null }, "right", 9)).toEqual({ left: 7, right: 9 });
    expect(setSwipeSide({ left: 7, right: 9 }, "right", 7)).toEqual({ left: null, right: 7 });
    expect(setSwipeSide({ left: 7, right: 9 }, "left", null)).toEqual({ left: null, right: 9 });
  });
  it("a picked layer that is no longer visible drops to none", () => {
    expect(reconcileSwipePick({ left: 7, right: 9 }, [{ id: 9, name: "B" }])).toEqual({ left: null, right: 9 });
  });
});

describe("SWP-3: divider position", () => {
  it("clamped inside the map", () => {
    expect(clampSwipeFrac(-1)).toBe(0);
    expect(clampSwipeFrac(0.4)).toBe(0.4);
    expect(clampSwipeFrac(3)).toBe(1);
  });
  it("arrow keys step 2% (Shift 10%); other keys -> null", () => {
    expect(swipeKeyFrac(0.5, "ArrowLeft", false)).toBeCloseTo(0.48);
    expect(swipeKeyFrac(0.5, "ArrowRight", true)).toBeCloseTo(0.6);
    expect(swipeKeyFrac(0.99, "ArrowRight", false)).toBe(1);
    expect(swipeKeyFrac(0.5, "Home", false)).toBe(0);
    expect(swipeKeyFrac(0.5, "End", false)).toBe(1);
    expect(swipeKeyFrac(0.5, "a", false)).toBeNull();
  });
});

describe("SWP-4: clipping", () => {
  it("left keeps [0, x], right keeps [x, width]", () => {
    expect(swipeClipBox("left", 0.25, [800, 400])).toEqual([0, 0, 200, 400]);
    expect(swipeClipBox("right", 0.25, [800, 400])).toEqual([200, 0, 800, 400]);
  });
  it("clipCanvasToBox saves, traces the 4 corners in render pixels and clips", () => {
    const calls: string[] = [];
    const ctx = {
      save: vi.fn(() => calls.push("save")),
      beginPath: vi.fn(() => calls.push("begin")),
      moveTo: vi.fn((x: number, y: number) => calls.push(`M${x},${y}`)),
      lineTo: vi.fn((x: number, y: number) => calls.push(`L${x},${y}`)),
      closePath: vi.fn(() => calls.push("close")),
      clip: vi.fn(() => calls.push("clip")),
    } as unknown as CanvasRenderingContext2D;
    const toPixel = (p: number[]) => [p[0] * 2, p[1] * 2]; // devicePixelRatio 2
    clipCanvasToBox(ctx, [10, 0, 20, 5], toPixel);
    expect(calls).toEqual(["save", "begin", "M20,0", "L40,0", "L40,10", "L20,10", "close", "clip"]);
  });
});
