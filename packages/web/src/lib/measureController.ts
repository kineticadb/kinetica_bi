/**
 * Phase 163 (MEASURE-01..05): the map measure tool's OL side.
 *
 * Owns its own vector layer, Draw interaction and label overlays, so a measurement can never
 * reach the spatial filter store (it filters nothing and is not saved). One controller per map,
 * created lazily the first time Measure is armed; finished measurements stay on the map across
 * mode changes until Clear (or the map unmounts).
 *
 * Labels: a total pill (`shape-measurement-pill`, the shape pill look) at the cursor while drawing
 * and per-segment pills (`measure-segment-pill`) at each segment's midpoint.
 */
import type OlMap from "ol/Map";
import Draw, { type DrawEvent } from "ol/interaction/Draw";
import VectorLayer from "ol/layer/Vector";
import VectorSource from "ol/source/Vector";
import Overlay from "ol/Overlay";
import type Feature from "ol/Feature";
import type LineString from "ol/geom/LineString";
import type Polygon from "ol/geom/Polygon";
import type { FeatureLike } from "ol/Feature";
import { Style, Stroke, Fill, Circle as CircleStyle } from "ol/style";
import type { EventsKey } from "ol/events";
import { unByKey } from "ol/Observable";
import { colord } from "colord";
import { measureSketch, type MeasureKind, type MeasureUnits } from "./measureTool";

/** Above the address-search pin (10001) and the drawn shapes (10000). */
export const MEASURE_Z_INDEX = 10002;

const TOTAL_CLASS = "shape-measurement-pill";
const SEGMENT_CLASS = "shape-measurement-pill measure-segment-pill";

type Entry = {
  feature: Feature;
  kind: MeasureKind;
  total: Overlay;
  segs: Overlay[];
  geomKey: EventsKey | null;
};

export type MeasureControllerOptions = {
  /** Called with the number of finished measurements whenever it changes. */
  onChange?: (count: number) => void;
  /** 163-03: the card's total — the sketch's while drawing, else the last finished one ("" for none). */
  onReadout?: (total: string) => void;
};

// ── Colours: the theme's text colour on a background-coloured halo (not the filter-shape accent,
// so a measurement never reads as a filter). Re-read when the app theme attribute changes.
let styleCache: { key: string; styles: Record<string, Style[]> } | null = null;

function readToken(name: string): string {
  try {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  } catch {
    return "";
  }
}

function buildStyles(): Record<string, Style[]> {
  const lineC = colord(readToken("--text") || "rgb(15, 23, 42)");
  const haloC = colord(readToken("--bg") || "rgb(255, 255, 255)");
  const line = (lineC.isValid() ? lineC : colord("rgb(15, 23, 42)")).toRgbString();
  const halo = (haloC.isValid() ? haloC : colord("rgb(255, 255, 255)")).alpha(0.85).toRgbString();
  const fill = (lineC.isValid() ? lineC : colord("rgb(15, 23, 42)")).alpha(0.08).toRgbString();
  const stroke = [
    new Style({ stroke: new Stroke({ color: halo, width: 5 }) }),
    new Style({ stroke: new Stroke({ color: line, width: 2, lineDash: [8, 6] }), fill: new Fill({ color: fill }) }),
  ];
  const point = [
    new Style({
      image: new CircleStyle({ radius: 4, fill: new Fill({ color: line }), stroke: new Stroke({ color: halo, width: 2 }) }),
    }),
  ];
  return { stroke, point };
}

function measureStyle(feature: FeatureLike): Style[] {
  const key = document.documentElement.getAttribute("data-theme") ?? "";
  if (!styleCache || styleCache.key !== key) styleCache = { key, styles: buildStyles() };
  const t = feature.getGeometry()?.getType();
  return t === "Point" ? styleCache.styles.point : styleCache.styles.stroke;
}

function pill(className: string): Overlay {
  const el = document.createElement("div");
  el.className = className;
  el.setAttribute("aria-hidden", "true");
  return new Overlay({ element: el, positioning: "center-center", stopEvent: false });
}

export class MeasureController {
  readonly layer: VectorLayer<VectorSource>;
  private readonly source: VectorSource;
  private readonly map: OlMap;
  private readonly onChange?: (count: number) => void;
  private readonly onReadout?: (total: string) => void;
  private lastReadout: string | null = null;
  private _draw: Draw | null = null;
  private kind: MeasureKind = "distance";
  private units: MeasureUnits = "metric";
  private finished: Entry[] = [];
  private sketch: Entry | null = null;

  constructor(map: OlMap, opts: MeasureControllerOptions = {}) {
    this.map = map;
    this.onChange = opts.onChange;
    this.onReadout = opts.onReadout;
    this.source = new VectorSource();
    this.layer = new VectorLayer({ source: this.source, zIndex: MEASURE_Z_INDEX, style: measureStyle });
    map.addLayer(this.layer);
  }

  get draw(): Draw | null {
    return this._draw;
  }

  /** The armed Draw's geometry type (null when not armed). */
  get drawType(): "LineString" | "Polygon" | null {
    if (!this._draw) return null;
    return this.kind === "distance" ? "LineString" : "Polygon";
  }

  /** Arm (or re-arm) drawing of `kind`. Any sketch in progress is dropped. */
  start(kind: MeasureKind, units: MeasureUnits): void {
    this.stop();
    this.kind = kind;
    this.setUnits(units);
    const draw = new Draw({ type: kind === "distance" ? "LineString" : "Polygon", style: measureStyle });
    draw.on("drawstart", (e: DrawEvent) => this.beginSketch(e.feature));
    draw.on("drawend", (e: DrawEvent) => this.endSketch(e.feature));
    draw.on("drawabort", () => this.dropSketch());
    this._draw = draw;
    this.map.addInteraction(draw);
  }

  /** Disarm: removes the Draw and any sketch; finished measurements stay. */
  stop(): void {
    if (!this._draw) return;
    this.cancel();
    try { this.map.removeInteraction(this._draw); } catch { /* already gone */ }
    this._draw = null;
  }

  isSketching(): boolean {
    return this.sketch !== null;
  }

  /** Esc: abort a sketch in progress. False when there was none. */
  cancel(): boolean {
    if (!this.sketch) return false;
    try { this._draw?.abortDrawing(); } catch { /* ignore */ }
    this.dropSketch();
    return true;
  }

  /** Enter: finish the sketch in progress (OL drops the cursor point). */
  finish(): void {
    if (!this.sketch || !this._draw) return;
    this._draw.finishDrawing();
  }

  setUnits(units: MeasureUnits): void {
    this.units = units;
    for (const e of this.finished) this.relabel(e, true);
    if (this.sketch) this.relabel(this.sketch, false);
    this.emitReadout();
  }

  count(): number {
    return this.finished.length;
  }

  /** Remove every measurement (and a sketch in progress). */
  clear(): void {
    this.cancel();
    for (const e of this.finished) this.removeOverlays(e);
    this.finished = [];
    this.source.clear();
    this.onChange?.(0);
    this.emitReadout();
  }

  dispose(): void {
    this.stop();
    for (const e of this.finished) this.removeOverlays(e);
    this.finished = [];
    this.source.clear();
    try { this.map.removeLayer(this.layer); } catch { /* ignore */ }
  }

  // ── internals ────────────────────────────────────────────────────────────

  private beginSketch(feature: Feature): void {
    this.dropSketch();
    const total = pill(TOTAL_CLASS);
    this.map.addOverlay(total);
    const entry: Entry = { feature, kind: this.kind, total, segs: [], geomKey: null };
    const geom = feature.getGeometry();
    if (geom) {
      entry.geomKey = geom.on("change", () => {
        this.relabel(entry, false);
        this.emitReadout();
      }) as EventsKey;
    }
    this.sketch = entry;
    this.relabel(entry, false);
    this.emitReadout();
  }

  private endSketch(feature: Feature): void {
    const entry = this.sketch && this.sketch.feature === feature ? this.sketch : null;
    this.sketch = null;
    if (!entry) return;
    if (entry.geomKey) unByKey(entry.geomKey);
    entry.geomKey = null;
    const labels = this.relabel(entry, true);
    // A distance needs a segment; an area needs 3 distinct points.
    if (!labels || labels.segments.length === 0 || labels.total === "") {
      this.removeOverlays(entry);
      return;
    }
    this.source.addFeature(feature);
    this.finished.push(entry);
    this.onChange?.(this.finished.length);
    this.emitReadout();
  }

  private dropSketch(): void {
    const s = this.sketch;
    if (!s) return;
    this.sketch = null;
    if (s.geomKey) unByKey(s.geomKey);
    this.removeOverlays(s);
    this.emitReadout();
  }

  private emitReadout(): void {
    if (!this.onReadout) return;
    const text = (e: Entry | undefined) => (e ? (e.total.getElement() as HTMLElement).textContent ?? "" : "");
    const sketchText = text(this.sketch ?? undefined);
    const next = sketchText || text(this.finished[this.finished.length - 1]);
    if (next === this.lastReadout) return;
    this.lastReadout = next;
    this.onReadout(next);
  }

  private removeOverlays(e: Entry): void {
    for (const o of [e.total, ...e.segs]) {
      try { this.map.removeOverlay(o); } catch { /* ignore */ }
    }
    e.segs = [];
  }

  private relabel(e: Entry, finished: boolean) {
    const geom = e.feature.getGeometry() as LineString | Polygon | undefined;
    if (!geom) return null;
    let labels;
    try {
      labels = measureSketch(e.kind, geom, this.units, finished);
    } catch {
      return null; // a transient mid-draw geometry
    }
    const totalEl = e.total.getElement() as HTMLElement;
    totalEl.textContent = labels.total;
    totalEl.style.display = labels.total ? "" : "none";
    // While drawing the total sits just off the cursor; a finished area centres it inside.
    const centred = finished && e.kind === "area";
    e.total.setPositioning(centred ? "center-center" : "bottom-left");
    e.total.setOffset(centred ? [0, 0] : [12, -8]);
    e.total.setPosition(labels.totalAt);

    while (e.segs.length < labels.segments.length) {
      const o = pill(SEGMENT_CLASS);
      this.map.addOverlay(o);
      e.segs.push(o);
    }
    while (e.segs.length > labels.segments.length) {
      const o = e.segs.pop()!;
      try { this.map.removeOverlay(o); } catch { /* ignore */ }
    }
    labels.segments.forEach((s, i) => {
      (e.segs[i].getElement() as HTMLElement).textContent = s.text;
      e.segs[i].setPosition(s.at);
    });
    return labels;
  }
}
