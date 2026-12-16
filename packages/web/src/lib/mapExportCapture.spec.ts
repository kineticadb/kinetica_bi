/** Phase 173 (MEXP-V26-02/03/04): capturing the live map for export (DOM side, fakes for OL and canvas). */
import { describe, it, expect, vi, afterEach } from "vitest";
import { get as getProjection } from "ol/proj";
import {
  waitForRenderComplete,
  snapshotLayerCanvases,
  snapshotPills,
  attributionText,
  runMapExport,
  RENDER_WAIT_MS,
  BASEMAP_OMITTED_NOTE,
  LAYER_OMITTED_NOTE,
  renderTimeoutNote,
} from "./mapExportCapture";
import { BASEMAP_LAYER_CLASS } from "./basemaps";
import type { ExportTheme } from "./mapExportCompose";

afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
});

function fakeMap(opts: { fireRenderComplete?: boolean; size?: [number, number] | undefined } = {}) {
  const handlers: Record<string, Array<() => void>> = {};
  const viewport = document.createElement("div");
  const map = {
    viewport,
    getViewport: () => viewport,
    getTargetElement: () => viewport,
    getSize: () => ("size" in opts ? opts.size : [800, 600]),
    getView: () => ({
      getResolution: () => 10,
      getCenter: () => [0, 0],
      getProjection: () => getProjection("EPSG:3857"),
    }),
    once: vi.fn((type: string, fn: () => void) => {
      (handlers[type] ??= []).push(fn);
    }),
    un: vi.fn((type: string, fn: () => void) => {
      handlers[type] = (handlers[type] ?? []).filter((f) => f !== fn);
    }),
    render: vi.fn(() => {
      if (opts.fireRenderComplete !== false) queueMicrotask(() => (handlers.rendercomplete ?? []).splice(0).forEach((f) => f()));
    }),
    handlers,
  };
  return map;
}

function addLayerCanvas(viewport: HTMLElement, className: string, w = 1600, h = 1200) {
  let layers = viewport.querySelector<HTMLElement>(".ol-layers");
  if (!layers) {
    layers = document.createElement("div");
    layers.className = "ol-layers";
    viewport.appendChild(layers);
  }
  const container = document.createElement("div");
  container.className = className;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  canvas.style.transform = "matrix(0.5, 0, 0, 0.5, 0, 0)";
  container.appendChild(canvas);
  layers.appendChild(container);
  return { container, canvas };
}

describe("MEXP waitForRenderComplete", () => {
  it("MEXP-W1 resolves true on rendercomplete after asking for a render", async () => {
    const map = fakeMap();
    await expect(waitForRenderComplete(map as never, 1000)).resolves.toBe(true);
    expect(map.render).toHaveBeenCalled();
  });
  it("MEXP-W2 resolves false at the time limit and removes its listener", async () => {
    vi.useFakeTimers();
    const map = fakeMap({ fireRenderComplete: false });
    const p = waitForRenderComplete(map as never, RENDER_WAIT_MS);
    await vi.advanceTimersByTimeAsync(RENDER_WAIT_MS);
    await expect(p).resolves.toBe(false);
    expect(map.un).toHaveBeenCalledWith("rendercomplete", expect.any(Function));
  });
  it("MEXP-W3 the time limit is 10 s", () => {
    expect(RENDER_WAIT_MS).toBe(10_000);
  });
});

describe("MEXP snapshotLayerCanvases", () => {
  it("MEXP-K1 every layer canvas in DOM order with matrix, opacity and filter; empty canvases are skipped", () => {
    const vp = document.createElement("div");
    const base = addLayerCanvas(vp, BASEMAP_LAYER_CLASS);
    base.container.style.filter = "invert(1)";
    base.container.style.opacity = "0.5";
    const data = addLayerCanvas(vp, "ol-layer");
    addLayerCanvas(vp, "ol-layer", 0, 0);
    const out = snapshotLayerCanvases(vp, [800, 600], () => true);
    expect(out.layers.map((l) => l.canvas)).toEqual([base.canvas, data.canvas]);
    expect(out.layers[0].matrix).toEqual([0.5, 0, 0, 0.5, 0, 0]);
    expect(out.layers[0].filter).toBe("invert(1)");
    expect(out.layers[0].opacity).toBe(0.5);
    expect(out.layers[1].filter).toBe("none");
    expect(out.layers[1].opacity).toBe(1);
    expect(out.basemapOmitted).toBe(false);
    expect(out.layersOmitted).toBe(0);
  });
  it("MEXP-K2 an unreadable (tainted) basemap canvas is left out and reported; other unreadable canvases are counted", () => {
    const vp = document.createElement("div");
    const base = addLayerCanvas(vp, BASEMAP_LAYER_CLASS);
    const a = addLayerCanvas(vp, "ol-layer");
    const b = addLayerCanvas(vp, "ol-layer");
    const out = snapshotLayerCanvases(vp, [800, 600], (c) => c !== base.canvas && c !== b.canvas);
    expect(out.layers.map((l) => l.canvas)).toEqual([a.canvas]);
    expect(out.basemapOmitted).toBe(true);
    expect(out.layersOmitted).toBe(1);
  });
});

describe("MEXP pills + attribution", () => {
  it("MEXP-A1 measurement pills are read from the overlay DOM relative to the viewport; hidden ones are skipped", () => {
    const vp = document.createElement("div");
    const pill = document.createElement("div");
    pill.className = "shape-measurement-pill";
    pill.textContent = "1.2 km";
    const empty = document.createElement("div");
    empty.className = "shape-measurement-pill";
    vp.append(pill, empty);
    vi.spyOn(vp, "getBoundingClientRect").mockReturnValue({ left: 10, top: 20, width: 800, height: 600 } as DOMRect);
    vi.spyOn(pill, "getBoundingClientRect").mockReturnValue({ left: 110, top: 70, width: 60, height: 20 } as DOMRect);
    vi.spyOn(empty, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, width: 0, height: 0 } as DOMRect);
    const out = snapshotPills(vp);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ x: 100, y: 50, w: 60, h: 20, text: "1.2 km" });
  });
  it("MEXP-A2 attribution text comes from the OL attribution list (text only, de-duplicated)", () => {
    const vp = document.createElement("div");
    vp.innerHTML =
      "<div class='ol-attribution'><ul><li>© <a href='x'>OpenStreetMap</a> contributors.</li><li>© <a href='x'>OpenStreetMap</a> contributors.</li><li>Kinetica</li></ul></div>";
    expect(attributionText(vp)).toBe("© OpenStreetMap contributors. · Kinetica");
    expect(attributionText(document.createElement("div"))).toBe("");
  });
});

describe("MEXP runMapExport", () => {
  const THEME: ExportTheme = { bg: "b", panel: "p", text: "t", muted: "m", border: "o", mapBg: "g", font: "F" };

  function fakeCanvasFactory() {
    const made: Array<{ width: number; height: number; toDataURL: ReturnType<typeof vi.fn> }> = [];
    const create = () => {
      const ctx = new Proxy(
        { measureText: (t: string) => ({ width: t.length * 6 }) } as Record<string, unknown>,
        { get: (o, k) => (k in o ? o[k as string] : () => undefined), set: (o, k, v) => ((o[k as string] = v), true) },
      );
      const c = {
        width: 0,
        height: 0,
        getContext: () => ctx,
        toBlob: (cb: (b: Blob | null) => void, type: string) => cb(new Blob(["png"], { type })),
        toDataURL: vi.fn(() => "data:image/jpeg;base64,/9j/"),
      };
      made.push(c);
      return c as unknown as HTMLCanvasElement;
    };
    return { create, made };
  }

  const baseOpts = { title: "Taxi", format: "png" as const, page: "letter" as const, legend: true, scaleBar: true, attribution: true };

  it("MEXP-R1 PNG: 2x canvas sized from the layout, filename from the title and date, no notes when all is readable", async () => {
    const map = fakeMap();
    addLayerCanvas(map.viewport, BASEMAP_LAYER_CLASS);
    const { create, made } = fakeCanvasFactory();
    const res = await runMapExport(map as never, baseOpts, {
      legendEntries: [],
      theme: THEME,
      now: new Date(2026, 11, 5),
      createCanvas: create,
      canvasReadable: () => true,
    });
    expect(res.filename).toBe("Taxi-2026-12-05.png");
    expect(res.blob.type).toBe("image/png");
    expect(res.notes).toEqual([]);
    expect(made[0].width).toBe(1600);
    expect(made[0].height).toBe(2 * (44 + 600 + 28));
  });

  it("MEXP-R2 an unreadable basemap -> export goes ahead without it and says so", async () => {
    const map = fakeMap();
    addLayerCanvas(map.viewport, BASEMAP_LAYER_CLASS);
    addLayerCanvas(map.viewport, "ol-layer");
    const { create } = fakeCanvasFactory();
    const res = await runMapExport(map as never, baseOpts, {
      legendEntries: [],
      theme: THEME,
      now: new Date(2026, 11, 5),
      createCanvas: create,
      canvasReadable: (c) => !(c.parentElement?.className ?? "").includes(BASEMAP_LAYER_CLASS),
    });
    expect(res.notes).toEqual([BASEMAP_OMITTED_NOTE]);
    expect(res.blob.size).toBeGreaterThan(0);
  });

  it("MEXP-R3 another unreadable layer and a render timeout are both reported", async () => {
    vi.useFakeTimers();
    const map = fakeMap({ fireRenderComplete: false });
    addLayerCanvas(map.viewport, "ol-layer");
    const { create } = fakeCanvasFactory();
    const p = runMapExport(map as never, baseOpts, {
      legendEntries: [],
      theme: THEME,
      now: new Date(2026, 11, 5),
      createCanvas: create,
      canvasReadable: () => false,
    });
    await vi.advanceTimersByTimeAsync(RENDER_WAIT_MS);
    const res = await p;
    expect(res.notes).toEqual([renderTimeoutNote(RENDER_WAIT_MS), LAYER_OMITTED_NOTE]);
  });

  it("MEXP-R4 PDF: a JPEG of the canvas on one page, application/pdf, .pdf filename", async () => {
    const map = fakeMap();
    const { create, made } = fakeCanvasFactory();
    const res = await runMapExport(map as never, { ...baseOpts, format: "pdf", page: "a4", title: "" }, {
      legendEntries: [],
      theme: THEME,
      now: new Date(2026, 11, 5),
      createCanvas: create,
      canvasReadable: () => true,
    });
    expect(res.filename).toBe("map-2026-12-05.pdf");
    expect(res.blob.type).toBe("application/pdf");
    expect(made[0].toDataURL).toHaveBeenCalledWith("image/jpeg", expect.any(Number));
    const text = await res.blob.text();
    expect(text.startsWith("%PDF-1.4")).toBe(true);
    expect(text).toContain("/MediaBox [0 0 841.89 595.28]");
  });

  it("MEXP-R5 a map with no size fails loudly", async () => {
    const map = fakeMap({ size: undefined });
    const { create } = fakeCanvasFactory();
    await expect(
      runMapExport(map as never, baseOpts, { legendEntries: [], theme: THEME, now: new Date(), createCanvas: create, canvasReadable: () => true }),
    ).rejects.toThrow(/not visible/);
  });
});
