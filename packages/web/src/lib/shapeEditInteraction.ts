/**
 * Phase 161 (EDIT-V24-02..07): the pointer interaction that edits the SELECTED drawn shape.
 *
 * One custom ol/interaction/Pointer for every shape type (bbox, lasso, drag circle, radius
 * circle). Not OL Modify: it moves single vertices, so it would bend one vertex of a 64-gon
 * circle and cannot keep a rectangle a rectangle (see lib/shapeEdit.ts header).
 *
 * The interaction only holds drag state. Every geometry rule (hit test, drag, validation, store
 * patch) comes from the pure maths in lib/shapeEdit.ts. While the pointer moves, only the OL
 * feature's geometry changes (live preview); at pointer-up there is exactly ONE onCommit (one
 * store updateShape, so one re-filter), or a refusal that restores the original geometry, or
 * nothing when the shape did not change.
 *
 * handleDownEvent returns false when the press is not on the selected shape, so the event falls
 * through to DragPan and the map pans.
 *
 * Phase 171: a corridor drag also keeps the live line on the feature (`feature.set("corridor", …)`)
 * so the renderer's style draws the centre line and vertex handles where the pointer is; a revert
 * clears it (the store's corridor is then used again).
 */
import PointerInteraction from "ol/interaction/Pointer";
import type MapBrowserEvent from "ol/MapBrowserEvent";
import type Feature from "ol/Feature";
import type Polygon from "ol/geom/Polygon";
import type { CorridorLine, RadiusCircle } from "@kinetica-bi/shared";
import type { Shape, ShapePatch } from "../store/spatialFilterStore";
import {
  EDIT_HIT_TOLERANCE_PX,
  applyEditDrag,
  buildEditPatch,
  cursorForHandle,
  dragRadiusUnit,
  hitTestEdit,
  removeLassoVertex,
  unitFromLabel,
  validateEdit,
  type EditHandle,
  type XY,
} from "./shapeEdit";
import { LIVE_CORRIDOR_PROP } from "./corridorShape";

export type EditTarget = { shape: Shape; feature: Feature<Polygon> };

export type ShapeEditOptions = {
  /** The currently selected shape and its OL feature, or null. Read on every pointer event (never cached:
   *  the renderer rebuilds features after each store change). */
  getTarget: () => EditTarget | null;
  onCommit: (id: string, patch: ShapePatch) => void;
  onReject: (message: string) => void;
  /** Live geometry while dragging (renderer moves the measurement pill). Optional. */
  onPreview?: (id: string, geom: Polygon) => void;
  /** After every handled down/up sequence, whatever its outcome (renderer stamps its click-suppression time). */
  onGestureEnd?: () => void;
  tolerancePx?: number; // default EDIT_HIT_TOLERANCE_PX (8)
};

type DragState = {
  id: string;
  shape: Shape;
  feature: Feature<Polygon>;
  handle: EditHandle;
  start: XY;
  startCoords: number[][][];
  lastCoords: number[][][] | null;
  lastCircle?: RadiusCircle;
  lastCorridor?: CorridorLine;
  resolution: number;
};


const copyCoords = (coords: number[][][]): number[][][] => coords.map((ring) => ring.map((c) => [...c]));

function sameCoords(a: number[][][], b: number[][][]): boolean {
  if (a.length !== b.length) return false;
  for (let r = 0; r < a.length; r++) {
    if (a[r].length !== b[r].length) return false;
    for (let i = 0; i < a[r].length; i++) {
      if (a[r][i][0] !== b[r][i][0] || a[r][i][1] !== b[r][i][1]) return false;
    }
  }
  return true;
}

function resolutionOf(evt: MapBrowserEvent): number {
  return evt.map.getView().getResolution() ?? 1;
}

export class ShapeEditInteraction extends PointerInteraction {
  private readonly opts: ShapeEditOptions;
  private drag: DragState | null = null;
  /** An Alt-click removal already committed/refused at pointer-down; the matching up only ends the gesture. */
  private consumed = false;

  constructor(opts: ShapeEditOptions) {
    super();
    this.opts = opts;
  }

  private hit(evt: MapBrowserEvent): { t: EditTarget; coords: number[][][]; handle: EditHandle | null } | null {
    const t = this.opts.getTarget();
    if (!t) return null;
    const geom = t.feature.getGeometry();
    if (!geom) return null;
    const coords = geom.getCoordinates();
    const tol = (this.opts.tolerancePx ?? EDIT_HIT_TOLERANCE_PX) * resolutionOf(evt);
    const p = evt.coordinate as XY;
    return { t, coords, handle: hitTestEdit({ shape: t.shape, coords, p: [p[0], p[1]], tol }) };
  }

  protected override handleDownEvent(evt: MapBrowserEvent): boolean {
    const h = this.hit(evt);
    if (!h || !h.handle) return false;
    const { t, coords, handle } = h;
    const alt = !!(evt.originalEvent as PointerEvent | undefined)?.altKey;

    if (alt && t.shape.type === "lasso" && handle.kind === "vertex") {
      const r = removeLassoVertex(coords, handle.index);
      if ("refused" in r) {
        this.opts.onReject(r.refused);
      } else {
        t.feature.getGeometry()!.setCoordinates(r.coords);
        this.opts.onCommit(t.shape.id, buildEditPatch({ shape: t.shape, coords: r.coords }));
      }
      this.consumed = true;
      return true;
    }

    const p = evt.coordinate;
    this.drag = {
      id: t.shape.id,
      shape: t.shape,
      feature: t.feature,
      handle,
      start: [p[0], p[1]],
      startCoords: copyCoords(coords),
      lastCoords: null,
      resolution: resolutionOf(evt),
    };
    return true;
  }

  protected override handleDragEvent(evt: MapBrowserEvent): void {
    const d = this.drag;
    if (!d) return;
    const p = evt.coordinate;
    const r = applyEditDrag({
      shape: d.shape,
      startCoords: d.startCoords,
      handle: d.handle,
      start: d.start,
      p: [p[0], p[1]],
    });
    const geom = d.feature.getGeometry()!;
    geom.setCoordinates(r.coords);
    d.lastCoords = r.coords;
    d.lastCircle = r.circle;
    d.lastCorridor = r.corridor;
    if (r.corridor) d.feature.set(LIVE_CORRIDOR_PROP, r.corridor);
    this.opts.onPreview?.(d.id, geom);
  }

  protected override handleUpEvent(_evt: MapBrowserEvent): boolean {
    if (this.consumed) {
      this.consumed = false;
      this.opts.onGestureEnd?.();
      return false;
    }
    const d = this.drag;
    if (!d) return false; // aborted mid-drag: abort() already ended the gesture
    this.drag = null;

    if (!d.lastCoords || sameCoords(d.lastCoords, d.startCoords)) {
      this.opts.onGestureEnd?.();
      return false;
    }

    const v = validateEdit({
      shape: d.shape,
      handle: d.handle,
      before: d.startCoords,
      after: d.lastCoords,
      circle: d.lastCircle,
      corridor: d.lastCorridor,
      resolution: d.resolution,
    });
    if (!v.ok) {
      d.feature.getGeometry()!.setCoordinates(d.startCoords);
      d.feature.unset(LIVE_CORRIDOR_PROP);
      this.opts.onReject(v.message);
    } else {
      const unit =
        d.shape.type === "radius" && d.lastCircle
          ? d.handle.kind === "resize"
            ? dragRadiusUnit(d.lastCircle.radiusM)
            : unitFromLabel(d.shape.label)
          : undefined;
      this.opts.onCommit(
        d.id,
        buildEditPatch({ shape: d.shape, coords: d.lastCoords, circle: d.lastCircle, corridor: d.lastCorridor, unit }),
      );
    }
    this.opts.onGestureEnd?.();
    return false;
  }

  protected override handleMoveEvent(evt: MapBrowserEvent): void {
    const h = this.hit(evt);
    if (!h) return; // nothing selected: leave the cursor to the renderer
    evt.map.getViewport().style.cursor = cursorForHandle(h.handle);
  }

  /** Revert an in-progress drag (no commit); safe when idle. */
  abort(): void {
    const d = this.drag;
    if (!d) return;
    d.feature.getGeometry()?.setCoordinates(d.startCoords);
    d.feature.unset(LIVE_CORRIDOR_PROP);
    this.drag = null;
    this.opts.onGestureEnd?.();
  }
}
