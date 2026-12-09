// Phase 162-07 (operator review 162-4): the address result pin is a map-pin (teardrop) marker,
// ~24 px tall, --accent-2 fill, --bg edge, its tip exactly on the result point. Drawn at runtime
// on a canvas (no external asset). A fake 2D context records what is drawn (jsdom has no canvas).
import { describe, it, expect } from "vitest";
import { buildPinStyle, drawPin, pinGeometry, PIN_HEIGHT_PX, PIN_WIDTH_PX } from "./addressPin";

type Call = [string, ...unknown[]];

function fakeCtx() {
  const calls: Call[] = [];
  const state = { fillStyle: "", strokeStyle: "", lineWidth: 0, lineJoin: "" };
  const fills: Array<{ fillStyle: string }> = [];
  const strokes: Array<{ strokeStyle: string; lineWidth: number }> = [];
  const ctx = {
    ...state,
    beginPath: () => calls.push(["beginPath"]),
    arc: (...a: unknown[]) => calls.push(["arc", ...a]),
    lineTo: (...a: unknown[]) => calls.push(["lineTo", ...a]),
    moveTo: (...a: unknown[]) => calls.push(["moveTo", ...a]),
    closePath: () => calls.push(["closePath"]),
    scale: (...a: unknown[]) => calls.push(["scale", ...a]),
    clearRect: () => calls.push(["clearRect"]),
    fill() {
      fills.push({ fillStyle: this.fillStyle });
      calls.push(["fill"]);
    },
    stroke() {
      strokes.push({ strokeStyle: this.strokeStyle, lineWidth: this.lineWidth });
      calls.push(["stroke"]);
    },
  };
  return { ctx, calls, fills, strokes };
}

const COLORS = { stroke: "rgb(10, 120, 200)", fill: "x", fillSelected: "y", edge: "rgb(250, 250, 250)" };

describe("address pin marker (162-07)", () => {
  it("PINMARK-1: ~24 px tall; the tip is the bottom centre of the image and the anchor is [0.5, 1]", () => {
    const g = pinGeometry();
    expect(PIN_HEIGHT_PX).toBe(24);
    expect(g.height).toBe(PIN_HEIGHT_PX);
    expect(g.width).toBe(PIN_WIDTH_PX);
    expect(g.tip).toEqual([g.width / 2, g.height]);
    expect(g.anchor).toEqual([g.tip[0] / g.width, g.tip[1] / g.height]);
    expect(g.anchor).toEqual([0.5, 1]);
    // The head is a circle above the tip, inside the image with room for the edge.
    expect(g.head.cx).toBe(g.width / 2);
    expect(g.head.cy - g.head.r - g.edgeWidth / 2).toBeGreaterThanOrEqual(0);
    expect(g.head.cx - g.head.r - g.edgeWidth / 2).toBeGreaterThanOrEqual(0);
    expect(g.head.cy).toBeLessThan(g.tip[1]);
  });

  it("PINMARK-2: drawPin fills the teardrop with --accent-2, edges it with --bg, and ends the outline at the tip", () => {
    const { ctx, calls, fills, strokes } = fakeCtx();
    drawPin(ctx as unknown as CanvasRenderingContext2D, COLORS, 2);
    expect(calls[0]).toEqual(["scale", 2, 2]);
    expect(fills[0].fillStyle).toBe(COLORS.stroke);
    expect(strokes[0].strokeStyle).toBe(COLORS.edge);
    expect(strokes[0].lineWidth).toBe(pinGeometry().edgeWidth);
    const g = pinGeometry();
    expect(calls).toContainEqual(["lineTo", g.tip[0], g.tip[1]]);
    // the inner dot uses the edge colour so the pin reads on any basemap
    expect(fills[fills.length - 1].fillStyle).toBe(COLORS.edge);
  });

  it("PINMARK-3: buildPinStyle makes an Icon from a runtime canvas, sized 24 px tall and anchored at the tip", () => {
    const made: Array<{ width: number; height: number }> = [];
    const style = buildPinStyle(COLORS, {
      pixelRatio: 2,
      makeCanvas: (w, h) => {
        const c = document.createElement("canvas");
        c.width = w;
        c.height = h;
        // jsdom has no 2D context: hand it the recording fake.
        Object.defineProperty(c, "getContext", { value: () => fakeCtx().ctx });
        made.push({ width: c.width, height: c.height });
        return c;
      },
    });
    expect(made).toEqual([expect.objectContaining({ width: PIN_WIDTH_PX * 2, height: PIN_HEIGHT_PX * 2 })]);
    const img = style.getImage() as unknown as {
      getAnchor(): number[];
      getHeight?(): number;
      getSize(): number[];
      getScale(): number | number[];
    };
    // Real OL Icon: the anchor in image pixels is the bottom centre of the 2x canvas.
    expect(img.getAnchor()).toEqual([PIN_WIDTH_PX, PIN_HEIGHT_PX * 2]);
    const scale = img.getScale();
    expect(Array.isArray(scale) ? scale[1] : scale).toBeCloseTo(0.5, 6);
  });
});
