/**
 * Phase 159 (DARKMAP-V23-03): blank-render guard for the OL map.
 *
 * The guard is silent unless armed by a filter or theme change. Armed, it checks the next
 * rendercomplete (or a 10 s deadline), and when a map with visible layers draws blank it
 * warns once with a diagnostic payload and re-renders once. It must never fire on a drawn
 * map, on a map with nothing visible, or when a canvas cannot be read.
 *
 * jsdom has no 2D canvas, so the pixel read is injected as `probe`.
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest";
import {
  createMapBlankGuard,
  assessMapRender,
  BLANK_GUARD_DEADLINE_MS,
  BLANK_GUARD_LOG_PREFIX,
} from "./mapBlankGuard";

type ProbeResult = { lost: boolean; alphas: (number | null)[] };

type FakeLayerOpts = {
  visible?: boolean;
  opacity?: number;
  minZoom?: number;
  maxZoom?: number;
  className?: string;
};

function fakeLayer(opts: FakeLayerOpts = {}) {
  return {
    getVisible: () => opts.visible ?? true,
    getOpacity: () => opts.opacity ?? 1,
    getMinZoom: () => opts.minZoom ?? -Infinity,
    getMaxZoom: () => opts.maxZoom ?? Infinity,
    getZIndex: () => 0,
    getClassName: () => opts.className ?? "ol-layer",
    getSource: () => ({ getState: () => "ready", getParams: () => ({ LAYERS: "demo.nyctaxi" }) }),
  };
}

function stubRect(el: Element, w: number, h: number) {
  (el as HTMLElement).getBoundingClientRect = () =>
    ({ x: 0, y: 0, left: 0, top: 0, right: w, bottom: h, width: w, height: h, toJSON: () => ({}) }) as DOMRect;
}

type FakeMapOpts = {
  canvases?: number;
  layers?: ReturnType<typeof fakeLayer>[];
  size?: [number, number];
  targetW?: number;
  targetH?: number;
  zoom?: number;
};

function makeFakeMap(opts: FakeMapOpts = {}) {
  let handler: ((e?: unknown) => void) | null = null;
  const target = document.createElement("div");
  stubRect(target, opts.targetW ?? 800, opts.targetH ?? 600);
  document.body.appendChild(target);
  const viewport = document.createElement("div");
  const olLayers = document.createElement("div");
  olLayers.className = "ol-unselectable ol-layers";
  viewport.appendChild(olLayers);
  const n = opts.canvases ?? 2;
  for (let i = 0; i < n; i++) {
    const c = document.createElement("canvas");
    c.width = 800;
    c.height = 600;
    stubRect(c, 800, 600);
    olLayers.appendChild(c);
  }
  target.appendChild(viewport);
  const layers = opts.layers ?? [fakeLayer({ className: "map-basemap-layer" }), fakeLayer()];
  const size = { value: opts.size ?? ([800, 600] as [number, number]) };
  const map = {
    on: vi.fn((type: string, fn: (e?: unknown) => void) => {
      if (type === "rendercomplete") handler = fn;
      return { type, listener: fn, target: map };
    }),
    un: vi.fn((type: string, fn: (e?: unknown) => void) => {
      if (type === "rendercomplete" && handler === fn) handler = null;
    }),
    getSize: vi.fn(() => size.value),
    getView: () => ({ isDef: () => true, getZoom: () => opts.zoom ?? 10, getCenter: () => [0, 0] }),
    getTargetElement: () => target,
    getViewport: () => viewport,
    getLayers: () => ({ getArray: () => layers }),
    updateSize: vi.fn(),
    render: vi.fn(),
  };
  const fire = () => {
    if (handler) handler({ type: "rendercomplete" });
  };
  const hasHandler = () => handler !== null;
  return { map, target, viewport, olLayers, layers, size, fire, hasHandler };
}

const ctx = () => ({ theme: "dark", basemap: "carto-dark", filterVersion: 3, lastAiFilterTurnId: "t-1" });

const allAlpha = (a: number | null): ProbeResult => ({ lost: false, alphas: [a, a, a, a, a] });

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const asMap = (m: unknown) => m as any;

describe("Phase 159 mapBlankGuard", () => {
  type LogFn = (msg: string, payload: unknown) => void;
  let warn: Mock<LogFn>;
  let info: Mock<LogFn>;

  beforeEach(() => {
    vi.useFakeTimers();
    warn = vi.fn<LogFn>();
    info = vi.fn<LogFn>();
    localStorage.removeItem("kbi-map-blank-guard");
  });

  afterEach(() => {
    vi.useRealTimers();
    localStorage.removeItem("kbi-map-blank-guard");
    document.body.innerHTML = "";
  });

  it("MBG-1: fires once with a full payload on a blank render with visible layers, and re-renders once", () => {
    const f = makeFakeMap({ canvases: 2 });
    const probe = vi.fn((): ProbeResult => allAlpha(0));
    const g = createMapBlankGuard({ map: asMap(f.map), widgetId: 42, getContext: ctx, probe, warn, info });
    g.arm("filter");
    f.fire();
    expect(warn).toHaveBeenCalledTimes(1);
    const [msg, payload] = warn.mock.calls[0] as [string, Record<string, unknown>];
    expect(msg.startsWith(BLANK_GUARD_LOG_PREFIX)).toBe(true);
    expect(msg.startsWith("[kbi-map-blank]")).toBe(true);
    expect(payload.trigger).toBe("filter");
    expect(payload.reason).toBe("empty-pixels");
    expect(payload.attempt).toBe(1);
    expect(payload.cause).toBe("rendercomplete");
    expect(payload.widgetId).toBe(42);
    expect(payload.theme).toBe("dark");
    expect(payload.lastAiFilterTurnId).toBe("t-1");
    expect((payload.canvases as unknown[]).length).toBe(2);
    expect((payload.layers as unknown[]).length).toBe(2);
    expect(f.map.render).toHaveBeenCalledTimes(1);
    expect(f.map.updateSize).toHaveBeenCalledTimes(1);
    expect(info).not.toHaveBeenCalled();
    g.dispose();
  });

  it("MBG-2: never fires on a drawn map, and does not sample again unless re-armed", () => {
    const f = makeFakeMap();
    const probe = vi.fn((): ProbeResult => ({ lost: false, alphas: [255, 0, 0, 0, 0] }));
    const g = createMapBlankGuard({ map: asMap(f.map), widgetId: 1, getContext: ctx, probe, warn, info });
    g.arm("filter");
    f.fire();
    expect(warn).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
    expect(f.map.render).not.toHaveBeenCalled();
    const callsAfterFirst = probe.mock.calls.length;
    probe.mockImplementation(() => allAlpha(0));
    f.fire();
    vi.advanceTimersByTime(60_000);
    expect(probe.mock.calls.length).toBe(callsAfterFirst);
    expect(warn).not.toHaveBeenCalled();
    g.dispose();
  });

  it("MBG-3: retries once only: still blank after the retry gives a second warn and nothing more", () => {
    const f = makeFakeMap();
    const probe = vi.fn((): ProbeResult => allAlpha(0));
    const g = createMapBlankGuard({ map: asMap(f.map), widgetId: 1, getContext: ctx, probe, warn, info });
    g.arm("theme");
    f.fire();
    f.fire();
    expect(warn).toHaveBeenCalledTimes(2);
    expect((warn.mock.calls[1][0] as string).startsWith("[kbi-map-blank] still blank")).toBe(true);
    expect((warn.mock.calls[1][1] as Record<string, unknown>).attempt).toBe(2);
    expect(f.map.render).toHaveBeenCalledTimes(1);
    f.fire();
    vi.advanceTimersByTime(60_000);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(f.map.render).toHaveBeenCalledTimes(1);
    g.dispose();
  });

  it("MBG-4: recovered: blank then drawn logs one warn and one info", () => {
    const f = makeFakeMap();
    const probe = vi.fn((): ProbeResult => allAlpha(0));
    const g = createMapBlankGuard({ map: asMap(f.map), widgetId: 1, getContext: ctx, probe, warn, info });
    g.arm("filter");
    f.fire();
    probe.mockImplementation(() => allAlpha(255));
    f.fire();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledTimes(1);
    expect((info.mock.calls[0][0] as string).startsWith("[kbi-map-blank] recovered")).toBe(true);
    expect(f.map.render).toHaveBeenCalledTimes(1);
    g.dispose();
  });

  it("MBG-5: a map with no visible layers never fires (hidden, out of zoom range, or only the ignored shapes layer)", () => {
    const probe = vi.fn((): ProbeResult => allAlpha(0));
    const shapes = fakeLayer({ className: "shapes" });
    const cases = [
      [fakeLayer({ visible: false }), fakeLayer({ visible: false })],
      [fakeLayer({ minZoom: 12, maxZoom: 20 }), fakeLayer({ minZoom: 12, maxZoom: 20 })],
      [fakeLayer({ opacity: 0 })],
      [shapes],
    ];
    for (const layers of cases) {
      const f = makeFakeMap({ layers, zoom: 10 });
      const g = createMapBlankGuard({
        map: asMap(f.map),
        widgetId: 1,
        getContext: ctx,
        probe,
        warn,
        info,
        ignoreLayer: (l) => (l as unknown) === shapes,
      });
      g.arm("filter");
      f.fire();
      vi.advanceTimersByTime(BLANK_GUARD_DEADLINE_MS);
      g.dispose();
    }
    expect(warn).not.toHaveBeenCalled();
  });

  it("MBG-6: not armed: a blank rendercomplete is never sampled", () => {
    const f = makeFakeMap();
    const probe = vi.fn((): ProbeResult => allAlpha(0));
    const g = createMapBlankGuard({ map: asMap(f.map), widgetId: 1, getContext: ctx, probe, warn, info });
    f.fire();
    vi.advanceTimersByTime(60_000);
    expect(probe).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    g.dispose();
  });

  it("MBG-7: no-frame: zero map size with a sized target is caught at the deadline", () => {
    const f = makeFakeMap();
    f.size.value = [0, 0];
    const probe = vi.fn((): ProbeResult => allAlpha(255));
    const g = createMapBlankGuard({ map: asMap(f.map), widgetId: 1, getContext: ctx, probe, warn, info });
    g.arm("filter");
    vi.advanceTimersByTime(BLANK_GUARD_DEADLINE_MS - 1);
    expect(warn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(BLANK_GUARD_DEADLINE_MS).toBe(10_000);
    expect(warn).toHaveBeenCalledTimes(1);
    const payload = warn.mock.calls[0][1] as Record<string, unknown>;
    expect(payload.reason).toBe("no-frame");
    expect(payload.cause).toBe("deadline");
    g.dispose();
  });

  it("MBG-7b: no-frame: a hidden .ol-layers element is blank even with stale drawn pixels", () => {
    const f = makeFakeMap();
    f.olLayers.style.display = "none";
    const probe = vi.fn((): ProbeResult => allAlpha(255));
    const g = createMapBlankGuard({ map: asMap(f.map), widgetId: 1, getContext: ctx, probe, warn, info });
    g.arm("theme");
    vi.advanceTimersByTime(BLANK_GUARD_DEADLINE_MS);
    expect(warn).toHaveBeenCalledTimes(1);
    const payload = warn.mock.calls[0][1] as Record<string, unknown>;
    expect(payload.reason).toBe("no-frame");
    expect(payload.cause).toBe("deadline");
    g.dispose();
  });

  it("MBG-8: uncertain is not blank: an unreadable canvas, or a zero-size target", () => {
    const f = makeFakeMap({ canvases: 2 });
    let i = 0;
    const probe = vi.fn((): ProbeResult => (i++ % 2 === 0 ? allAlpha(null) : allAlpha(0)));
    const g = createMapBlankGuard({ map: asMap(f.map), widgetId: 1, getContext: ctx, probe, warn, info });
    g.arm("filter");
    f.fire();
    expect(probe).toHaveBeenCalled();
    g.dispose();

    const hidden = makeFakeMap({ targetW: 0, targetH: 0, size: [0, 0] });
    const g2 = createMapBlankGuard({
      map: asMap(hidden.map),
      widgetId: 2,
      getContext: ctx,
      probe: () => allAlpha(0),
      warn,
      info,
    });
    g2.arm("filter");
    hidden.fire();
    vi.advanceTimersByTime(BLANK_GUARD_DEADLINE_MS);
    g2.dispose();
    expect(warn).not.toHaveBeenCalled();
    expect(f.map.render).not.toHaveBeenCalled();
    expect(hidden.map.render).not.toHaveBeenCalled();
  });

  it("MBG-9: log-only keeps the diagnostic but skips the re-render", () => {
    localStorage.setItem("kbi-map-blank-guard", "log-only");
    const f = makeFakeMap();
    const probe = vi.fn((): ProbeResult => allAlpha(0));
    const g = createMapBlankGuard({ map: asMap(f.map), widgetId: 1, getContext: ctx, probe, warn, info });
    g.arm("filter");
    f.fire();
    expect(warn).toHaveBeenCalledTimes(1);
    expect((warn.mock.calls[0][0] as string).startsWith("[kbi-map-blank] blank render detected (log-only")).toBe(true);
    expect(f.map.render).not.toHaveBeenCalled();
    expect(f.map.updateSize).not.toHaveBeenCalled();
    f.fire();
    vi.advanceTimersByTime(60_000);
    expect(warn).toHaveBeenCalledTimes(1);
    g.dispose();
  });

  it("MBG-10: a lost 2D context is blank (reason context-lost) even with drawn alphas", () => {
    const f = makeFakeMap({ canvases: 2 });
    let i = 0;
    const probe = vi.fn((): ProbeResult => (i++ === 0 ? { lost: true, alphas: [255, 255, 255, 255, 255] } : allAlpha(255)));
    const g = createMapBlankGuard({ map: asMap(f.map), widgetId: 1, getContext: ctx, probe, warn, info });
    g.arm("filter");
    f.fire();
    expect(warn).toHaveBeenCalledTimes(1);
    expect((warn.mock.calls[0][1] as Record<string, unknown>).reason).toBe("context-lost");
    g.dispose();
  });

  it("MBG-11: dispose removes the listener, cancels the deadline, and makes arm a no-op", () => {
    const f = makeFakeMap();
    f.size.value = [0, 0];
    const probe = vi.fn((): ProbeResult => allAlpha(0));
    const g = createMapBlankGuard({ map: asMap(f.map), widgetId: 1, getContext: ctx, probe, warn, info });
    g.arm("filter");
    expect(f.hasHandler()).toBe(true);
    g.dispose();
    expect(f.hasHandler()).toBe(false);
    vi.advanceTimersByTime(60_000);
    expect(warn).not.toHaveBeenCalled();
    g.arm("theme");
    expect(f.hasHandler()).toBe(false);
    f.fire();
    vi.advanceTimersByTime(60_000);
    expect(warn).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
  });

  it("MBG-12: never throws, and assessMapRender reports drawn vs no-canvas", () => {
    const f = makeFakeMap();
    const broken = {
      ...f.map,
      getViewport: () => {
        throw new Error("boom");
      },
    };
    const g = createMapBlankGuard({
      map: asMap(broken),
      widgetId: 1,
      getContext: ctx,
      probe: () => allAlpha(0),
      warn,
      info,
    });
    expect(() => {
      g.arm("filter");
      f.fire();
      vi.advanceTimersByTime(BLANK_GUARD_DEADLINE_MS);
    }).not.toThrow();
    expect(warn).not.toHaveBeenCalled();
    g.dispose();

    const drawn = makeFakeMap();
    expect(assessMapRender(asMap(drawn.map), { probe: () => allAlpha(255) })).toMatchObject({ blank: false });
    const bare = makeFakeMap({ canvases: 0 });
    expect(assessMapRender(asMap(bare.map), { probe: () => allAlpha(255) })).toMatchObject({
      blank: true,
      reason: "no-canvas",
    });
  });
});
