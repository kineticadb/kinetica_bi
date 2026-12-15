/** Phase 173 (MEXP-V26-02/05): drawing the export onto one canvas (recorded with a fake 2D context). */
import { describe, it, expect } from "vitest";
import { composeMapExport, canvasMatrix, type ExportTheme, type LayerCanvasSnapshot } from "./mapExportCompose";
import { mapExportLayout, type LegendExportEntry } from "./mapExport";

type Call = { op: string; args: unknown[]; state: Record<string, unknown> };

/** Records every call with the drawing state at the time (transform, alpha, filter, styles). */
function recordingCtx() {
  const calls: Call[] = [];
  const state = {
    transform: [1, 0, 0, 1, 0, 0] as number[],
    globalAlpha: 1,
    filter: "none",
    fillStyle: "" as unknown,
    strokeStyle: "" as unknown,
    font: "",
    textAlign: "start",
    textBaseline: "alphabetic",
    lineWidth: 1,
  };
  const stack: (typeof state)[] = [];
  const snap = () => ({ ...state, transform: [...state.transform] });
  const rec = (op: string) => (...args: unknown[]) => {
    calls.push({ op, args, state: snap() });
  };
  const ctx = {
    get globalAlpha() { return state.globalAlpha; },
    set globalAlpha(v: number) { state.globalAlpha = v; },
    get filter() { return state.filter; },
    set filter(v: string) { state.filter = v; },
    get fillStyle() { return state.fillStyle; },
    set fillStyle(v: unknown) { state.fillStyle = v; },
    get strokeStyle() { return state.strokeStyle; },
    set strokeStyle(v: unknown) { state.strokeStyle = v; },
    get font() { return state.font; },
    set font(v: string) { state.font = v; },
    get textAlign() { return state.textAlign; },
    set textAlign(v: string) { state.textAlign = v; },
    get textBaseline() { return state.textBaseline; },
    set textBaseline(v: string) { state.textBaseline = v; },
    get lineWidth() { return state.lineWidth; },
    set lineWidth(v: number) { state.lineWidth = v; },
    save: () => { stack.push(snap()); },
    restore: () => { const s = stack.pop(); if (s) Object.assign(state, s); },
    setTransform: (...a: number[]) => { state.transform = a.slice(0, 6); },
    measureText: (t: string) => ({ width: t.length * 6 }),
    drawImage: rec("drawImage"),
    fillRect: rec("fillRect"),
    strokeRect: rec("strokeRect"),
    fillText: rec("fillText"),
    beginPath: rec("beginPath"),
    rect: rec("rect"),
    clip: rec("clip"),
    moveTo: rec("moveTo"),
    lineTo: rec("lineTo"),
    stroke: rec("stroke"),
    fill: rec("fill"),
    roundRect: rec("roundRect"),
    arcTo: rec("arcTo"),
    closePath: rec("closePath"),
  };
  return { ctx: ctx as unknown as CanvasRenderingContext2D, calls };
}

const THEME: ExportTheme = {
  bg: "rgb(1, 1, 1)",
  panel: "rgb(2, 2, 2)",
  text: "rgb(3, 3, 3)",
  muted: "rgb(4, 4, 4)",
  border: "rgb(5, 5, 5)",
  mapBg: "rgb(6, 6, 6)",
  font: "Test Sans",
};

const basemap = { tag: "basemap" } as unknown as CanvasImageSource;
const data = { tag: "data" } as unknown as CanvasImageSource;
const LAYERS: LayerCanvasSnapshot[] = [
  { canvas: basemap, matrix: [0.5, 0, 0, 0.5, 0, 0], opacity: 0.8, filter: "invert(1)", background: null },
  { canvas: data, matrix: [1, 0, 0, 1, 10, 20], opacity: 1, filter: "none", background: "rgb(9, 9, 9)" },
];
const LEGEND: LegendExportEntry[] = [
  { name: "Pickups", rows: [{ color: "rgba(255,0,0,1.00)", text: "0 – 10" }] },
  { name: "Hexes", chip: "Hexagons · Count", rows: [], note: "Building hexagons…" },
];

function run(over: Partial<Parameters<typeof composeMapExport>[1]> = {}) {
  const title = over.title ?? "Taxi pickups";
  const legend = over.legend === undefined ? LEGEND : over.legend;
  const layout = mapExportLayout({ mapW: 800, mapH: 600, title, legend });
  const { ctx, calls } = recordingCtx();
  composeMapExport(ctx, {
    layout,
    layers: LAYERS,
    pills: [{ x: 100, y: 50, w: 60, h: 20, text: "1.2 km", bg: "rgb(7, 7, 7)", fg: "rgb(8, 8, 8)", font: "600 13px Test Sans", radius: 6 }],
    title,
    legend,
    scaleBar: { px: 100, label: "1 km" },
    attribution: "© OpenStreetMap contributors.",
    dateText: "2026-12-05",
    theme: THEME,
    ...over,
  });
  return { calls, layout };
}

const texts = (calls: Call[]) => calls.filter((c) => c.op === "fillText").map((c) => c.args[0]);

describe("MEXP compose", () => {
  it("MEXP-C1 the background is filled first in the theme's --bg, over the whole image (at 2x)", () => {
    const { calls, layout } = run();
    const first = calls.find((c) => c.op === "fillRect")!;
    expect(first.state.fillStyle).toBe(THEME.bg);
    expect(first.state.transform).toEqual([2, 0, 0, 2, 0, 0]);
    expect(first.args).toEqual([0, 0, layout.width, layout.height]);
  });

  it("MEXP-C2 each layer canvas is drawn through its own matrix, offset to the map box and scaled 2x, with its opacity and CSS filter", () => {
    const { calls, layout } = run();
    const draws = calls.filter((c) => c.op === "drawImage");
    expect(draws.map((d) => d.args[0])).toEqual([basemap, data]);
    const y = layout.map.y; // 44 (title band)
    expect(draws[0].state.transform).toEqual([1, 0, 0, 1, 0, 2 * y]);
    expect(draws[0].state.globalAlpha).toBe(0.8);
    expect(draws[0].state.filter).toBe("invert(1)");
    expect(draws[1].state.transform).toEqual([2, 0, 0, 2, 20, 2 * (20 + y)]);
    expect(draws[1].state.globalAlpha).toBe(1);
    expect(draws[1].state.filter).toBe("none");
    // The map is clipped to its box; a layer background is painted under its canvas.
    expect(calls.some((c) => c.op === "clip")).toBe(true);
    const bgFill = calls.filter((c) => c.op === "fillRect" && c.state.fillStyle === "rgb(9, 9, 9)");
    expect(bgFill).toHaveLength(1);
  });

  it("MEXP-C3 title, legend (names, chip, rows, note), scale label, attribution and date are drawn as text", () => {
    const t = texts(run().calls);
    expect(t).toContain("Taxi pickups");
    expect(t).toContain("Pickups");
    expect(t).toContain("0 – 10");
    expect(t).toContain("Hexes");
    expect(t).toContain("Hexagons · Count");
    expect(t).toContain("Building hexagons…");
    expect(t).toContain("1 km");
    expect(t).toContain("© OpenStreetMap contributors.");
    expect(t).toContain("Exported 2026-12-05");
    expect(t).toContain("1.2 km"); // measurement label (a DOM overlay on screen)
  });

  it("MEXP-C4 a legend swatch is filled in the break colour", () => {
    const { calls } = run();
    expect(calls.some((c) => c.op === "fillRect" && c.state.fillStyle === "rgba(255,0,0,1.00)")).toBe(true);
  });

  it("MEXP-C5 Include toggles: no title band, no legend, no scale bar, no attribution (the date stays)", () => {
    const t = texts(run({ title: "", legend: null, scaleBar: null, attribution: null }).calls);
    expect(t).not.toContain("Taxi pickups");
    expect(t).not.toContain("Pickups");
    expect(t).not.toContain("1 km");
    expect(t).not.toContain("© OpenStreetMap contributors.");
    expect(t).toContain("Exported 2026-12-05");
  });

  it("MEXP-C6 theme colours: title and legend text use --text, the footer uses --muted, panels use --panel", () => {
    const { calls } = run();
    const byText = (s: string) => calls.find((c) => c.op === "fillText" && c.args[0] === s)!;
    expect(byText("Taxi pickups").state.fillStyle).toBe(THEME.text);
    expect(byText("Pickups").state.fillStyle).toBe(THEME.text);
    expect(byText("Exported 2026-12-05").state.fillStyle).toBe(THEME.muted);
    expect(byText("Taxi pickups").state.font).toContain("Test Sans");
    expect(calls.some((c) => c.op === "fillRect" && c.state.fillStyle === THEME.panel)).toBe(true);
  });

  it("MEXP-C7 long attribution is cut with an ellipsis to fit beside the date", () => {
    const long = "x".repeat(400);
    const t = texts(run({ attribution: long }).calls) as string[];
    const drawn = t.find((s) => s.startsWith("xxx"))!;
    expect(drawn.endsWith("…")).toBe(true);
    expect(drawn.length).toBeLessThan(400);
  });
});

describe("MEXP canvasMatrix", () => {
  it("MEXP-M1 parses a CSS matrix() transform", () => {
    expect(canvasMatrix("matrix(0.5, 0, 0, 0.5, 3, 4)", "", "", 1600, 1200, [800, 600])).toEqual([0.5, 0, 0, 0.5, 3, 4]);
  });
  it("MEXP-M2 no transform: canvas pixels map onto its CSS size, or the map size", () => {
    expect(canvasMatrix("", "800px", "600px", 1600, 1200, [800, 600])).toEqual([0.5, 0, 0, 0.5, 0, 0]);
    expect(canvasMatrix("none", "", "", 1600, 1200, [800, 600])).toEqual([0.5, 0, 0, 0.5, 0, 0]);
  });
});
