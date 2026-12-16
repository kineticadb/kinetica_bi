/**
 * Phase 159 (DARKMAP-V23-03): blank-render guard for an OpenLayers map.
 *
 * Silent unless ARMED by a filter or theme change. Armed, it checks the next `rendercomplete`
 * (all tiles/images loaded and drawn, so a still-loading map is never judged), or a 10 s
 * deadline when none arrives: OL fires NO rendercomplete while its frameState is null (zero
 * size or undefined view, ol/Map renderFrame_), and the Composite renderer then hides
 * `.ol-layers` with display:none, which is itself one blank shape. Ordinary pans/zooms are
 * never sampled.
 *
 * Blankness is structural first (no frame, detached target, no canvas, lost 2D context), then
 * pixels: 5 alpha samples per canvas (centre + the 25%/75% points), copied into one small
 * willReadFrequently scratch canvas and read back once (never getImageData on a map canvas),
 * blank only when every readable alpha is 0. Uncertain is NOT blank: a zero-area target (hidden widget/tab),
 * no visible layers, any unreadable canvas (basemap tiles load with crossOrigin "anonymous" since
 * Phase 173, but a tile server that sends no CORS headers would still taint that canvas, and then
 * getImageData throws), or any exception. Cost: the pixel check cannot see a blank tainted
 * basemap canvas; the structural checks still apply.
 *
 * Blank -> one console.warn ("[kbi-map-blank] ...") with a diagnostic payload and ONE
 * re-render (updateSize + render) per arm; the re-check then logs "still blank" or
 * "recovered". localStorage "kbi-map-blank-guard" = "log-only" keeps the diagnostics but
 * skips the re-render (read at each evaluation).
 */
import type OlMap from "ol/Map";
import type BaseLayer from "ol/layer/Base";

export const BLANK_GUARD_DEADLINE_MS = 10_000;
export const BLANK_GUARD_LOG_PREFIX = "[kbi-map-blank]";
export const BLANK_GUARD_STORAGE_KEY = "kbi-map-blank-guard"; // value "log-only"

export type BlankGuardTrigger = "filter" | "theme";
export type BlankReason = "no-frame" | "detached" | "no-canvas" | "context-lost" | "empty-pixels";
export type CanvasProbe = (canvas: HTMLCanvasElement) => { lost: boolean; alphas: (number | null)[] };
export type BlankAssessment = {
  blank: boolean;
  reason: BlankReason | null;
  visibleLayers: number;
  details: Record<string, unknown>;
};
export type GuardContext = {
  theme: string;
  basemap: string | undefined;
  filterVersion: number;
  lastAiFilterTurnId: string | null;
};
export type MapBlankGuardDeps = {
  map: OlMap;
  widgetId: number;
  /** The drawn-shapes VectorLayer: never counts as a visible layer. */
  ignoreLayer?: (layer: BaseLayer) => boolean;
  /** Read at evaluation time. */
  getContext: () => GuardContext;
  probe?: CanvasProbe;
  warn?: (msg: string, payload: unknown) => void;
  info?: (msg: string, payload: unknown) => void;
  deadlineMs?: number;
};
export type MapBlankGuard = { arm(trigger: BlankGuardTrigger): void; dispose(): void };

type CanvasCtx = CanvasRenderingContext2D & { isContextLost?: () => boolean };

const SAMPLE_POINTS = 5;

/**
 * Builds a probe that reads the alpha of 5 points of a canvas WITHOUT reading back from that
 * canvas: the points are copied (drawImage, 1x1 each) into one small reused scratch canvas
 * created with `willReadFrequently: true`, which is read back once per probed canvas.
 * Repeated getImageData on the map's own accelerated canvases makes Chrome warn and may move
 * them to software rendering; the scratch canvas absorbs that instead.
 * null = unreadable: no 2D context, or a tainted (cross-origin) source, which taints the
 * scratch copy so its readback throws. A tainted scratch stays tainted, so it is replaced.
 */
export function createCanvasProbe(
  createScratch: () => HTMLCanvasElement = () => document.createElement("canvas"),
): CanvasProbe {
  let scratch: { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } | null = null;

  function getScratch() {
    if (scratch) return scratch;
    const canvas = createScratch();
    canvas.width = SAMPLE_POINTS;
    canvas.height = 1;
    const ctx = canvas.getContext("2d", { willReadFrequently: true }) as CanvasRenderingContext2D | null;
    if (!ctx) return null;
    scratch = { canvas, ctx };
    return scratch;
  }

  return (canvas: HTMLCanvasElement) => {
    let ctx: CanvasCtx | null = null;
    try {
      ctx = canvas.getContext("2d") as CanvasCtx | null;
    } catch {
      ctx = null;
    }
    if (!ctx) return { lost: false, alphas: [null] };
    const lost = typeof ctx.isContextLost === "function" && ctx.isContextLost();
    const w = canvas.width;
    const h = canvas.height;
    if (!w || !h) return { lost, alphas: [] };
    const points: [number, number][] = [
      [w / 2, h / 2],
      [w / 4, h / 4],
      [(3 * w) / 4, h / 4],
      [w / 4, (3 * h) / 4],
      [(3 * w) / 4, (3 * h) / 4],
    ];
    const unreadable = points.map(() => null);
    let s: ReturnType<typeof getScratch> = null;
    try {
      s = getScratch();
    } catch {
      s = null;
    }
    if (!s) return { lost, alphas: unreadable };
    try {
      s.ctx.clearRect(0, 0, SAMPLE_POINTS, 1);
      points.forEach(([x, y], i) => {
        s!.ctx.drawImage(canvas, Math.floor(x), Math.floor(y), 1, 1, i, 0, 1, 1);
      });
      const data = s.ctx.getImageData(0, 0, SAMPLE_POINTS, 1).data;
      return { lost, alphas: points.map((_, i) => data[i * 4 + 3]) };
    } catch {
      scratch = null; // tainted (cross-origin source): the copy stays tainted, start fresh next time
      return { lost, alphas: unreadable };
    }
  };
}

/** The guard's default probe (one lazily created scratch canvas per page). */
export const defaultCanvasProbe: CanvasProbe = createCanvasProbe();

type LayerLike = BaseLayer & {
  getSource?: () => { getState?: () => string; getParams?: () => Record<string, unknown> } | null;
};

function layerInfo(layer: LayerLike, zoom: number | undefined, ignored: boolean) {
  const visible = layer.getVisible();
  const opacity = layer.getOpacity();
  const minZoom = layer.getMinZoom();
  const maxZoom = layer.getMaxZoom();
  // OL inView: exclusive min, inclusive max.
  const inZoom = zoom === undefined ? true : zoom > minZoom && zoom <= maxZoom;
  let sourceState: string | null = null;
  let wmsLayers: unknown = null;
  try {
    const source = typeof layer.getSource === "function" ? layer.getSource() : null;
    sourceState = source && typeof source.getState === "function" ? source.getState() : null;
    wmsLayers = source && typeof source.getParams === "function" ? (source.getParams()?.LAYERS ?? null) : null;
  } catch {
    /* diagnostics only */
  }
  return {
    counts: !ignored && visible && opacity > 0 && inZoom,
    info: {
      className: layer.getClassName(),
      zIndex: layer.getZIndex(),
      visible,
      opacity,
      minZoom,
      maxZoom,
      sourceState,
      wmsLayers,
      ignored,
    },
  };
}

function describeEl(el: Element | null): string | null {
  if (!el) return null;
  const cls = typeof el.className === "string" ? el.className.trim().split(/\s+/).join(".") : "";
  return cls ? `${el.tagName.toLowerCase()}.${cls}` : el.tagName.toLowerCase();
}

/** Pure assessment of the map's current render. Never throws; uncertain -> not blank. */
export function assessMapRender(
  map: OlMap,
  opts: { probe: CanvasProbe; ignoreLayer?: (layer: BaseLayer) => boolean },
): BlankAssessment {
  const details: Record<string, unknown> = {};
  const result = (blank: boolean, reason: BlankReason | null, visibleLayers: number): BlankAssessment => ({
    blank,
    reason,
    visibleLayers,
    details,
  });
  try {
    const view = map.getView();
    const viewDefined = view.isDef();
    const zoom = view.getZoom();
    details.viewDefined = viewDefined;
    details.zoom = zoom ?? null;
    details.center = view.getCenter() ?? null;
    const size = map.getSize();
    details.size = size ?? null;

    const layers = map.getLayers().getArray() as LayerLike[];
    const infos = layers.map((l) => layerInfo(l, zoom, opts.ignoreLayer ? opts.ignoreLayer(l) : false));
    details.layers = infos.map((i) => i.info);
    const visibleLayers = infos.filter((i) => i.counts).length;

    const target = map.getTargetElement();
    const rect = target ? target.getBoundingClientRect() : null;
    details.target = {
      connected: !!target?.isConnected,
      w: rect?.width ?? 0,
      h: rect?.height ?? 0,
    };
    if (rect && rect.width > 0 && rect.height > 0) {
      try {
        details.topAtCentre = describeEl(
          document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2),
        );
      } catch {
        details.topAtCentre = null;
      }
    } else {
      details.topAtCentre = null;
    }

    const viewport = map.getViewport();
    const olLayers = viewport.querySelector(".ol-layers") as HTMLElement | null;
    const layersHidden = !!olLayers && olLayers.style.display === "none";
    details.layersHidden = layersHidden;
    const canvases = Array.from(viewport.querySelectorAll("canvas"));
    const probes = canvases.map((c) => {
      const p = opts.probe(c);
      const r = c.getBoundingClientRect();
      return { w: c.width, h: c.height, cssW: r.width, cssH: r.height, lost: p.lost, alphas: p.alphas };
    });
    details.canvases = probes;

    if (visibleLayers === 0) return result(false, null, 0);
    if (!target || !target.isConnected) return result(true, "detached", visibleLayers);
    if (!rect || rect.width === 0 || rect.height === 0) return result(false, null, visibleLayers); // hidden widget
    const sizeHasArea = !!size && size[0] > 0 && size[1] > 0;
    if (!sizeHasArea || !viewDefined || layersHidden) return result(true, "no-frame", visibleLayers);
    if (canvases.length === 0) return result(true, "no-canvas", visibleLayers);
    if (probes.some((p) => p.lost)) return result(true, "context-lost", visibleLayers);
    const all = probes.flatMap((p) => p.alphas);
    if (all.some((a) => a === null)) return result(false, null, visibleLayers); // unreadable -> uncertain
    if (all.length > 0 && all.every((a) => a === 0)) return result(true, "empty-pixels", visibleLayers);
    return result(false, null, visibleLayers);
  } catch {
    return result(false, null, 0);
  }
}

function isLogOnly(): boolean {
  try {
    return globalThis.localStorage?.getItem(BLANK_GUARD_STORAGE_KEY) === "log-only";
  } catch {
    return false;
  }
}

/**
 * Creation only stores deps: every OL call happens inside arm/evaluate under try/catch.
 */
export function createMapBlankGuard(deps: MapBlankGuardDeps): MapBlankGuard {
  const { map, widgetId, ignoreLayer, getContext } = deps;
  const probe = deps.probe ?? defaultCanvasProbe;
  const warn = deps.warn ?? ((msg: string, payload: unknown) => console.warn(msg, payload));
  const info = deps.info ?? ((msg: string, payload: unknown) => console.info(msg, payload));
  const deadlineMs = deps.deadlineMs ?? BLANK_GUARD_DEADLINE_MS;

  let armed = false;
  let disposed = false;
  let trigger: BlankGuardTrigger = "filter";
  let armedAt = 0;
  let retried = false;
  let listening = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const onRenderComplete = () => evaluate("rendercomplete");

  function clearTimer() {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function startTimer() {
    clearTimer();
    timer = setTimeout(() => {
      timer = null;
      evaluate("deadline");
    }, deadlineMs);
  }

  function disarm() {
    armed = false;
    clearTimer();
    if (listening) {
      listening = false;
      try {
        map.un("rendercomplete", onRenderComplete);
      } catch {
        /* map already disposed */
      }
    }
  }

  function evaluate(cause: "rendercomplete" | "deadline") {
    try {
      if (!armed || disposed) return;
      const a = assessMapRender(map, { probe, ignoreLayer });
      let ctx: GuardContext | Record<string, never> = {};
      try {
        ctx = getContext();
      } catch {
        ctx = {};
      }
      const payload = {
        widgetId,
        trigger,
        cause,
        reason: a.reason,
        attempt: retried ? 2 : 1,
        msSinceArm: Date.now() - armedAt,
        visibleLayers: a.visibleLayers,
        ...ctx,
        ...a.details,
      };
      if (!a.blank) {
        if (retried) info(`${BLANK_GUARD_LOG_PREFIX} recovered after re-render`, payload);
        disarm();
        return;
      }
      if (retried) {
        warn(`${BLANK_GUARD_LOG_PREFIX} still blank after one re-render`, payload);
        disarm();
        return;
      }
      if (isLogOnly()) {
        warn(`${BLANK_GUARD_LOG_PREFIX} blank render detected (log-only, no re-render)`, payload);
        disarm();
        return;
      }
      warn(`${BLANK_GUARD_LOG_PREFIX} blank render detected; re-rendering once`, payload);
      retried = true;
      startTimer();
      map.updateSize();
      map.render();
    } catch {
      try {
        disarm();
      } catch {
        /* never throw */
      }
    }
  }

  return {
    arm(t: BlankGuardTrigger) {
      try {
        if (disposed) return;
        trigger = t;
        armedAt = Date.now();
        retried = false;
        armed = true;
        if (!listening) {
          map.on("rendercomplete", onRenderComplete);
          listening = true;
        }
        startTimer();
      } catch {
        /* never throw */
      }
    },
    dispose() {
      try {
        disarm();
      } catch {
        /* never throw */
      }
      disposed = true;
    },
  };
}
