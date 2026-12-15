/**
 * Phase 27 (STORE-V15-01..03): Spatial filter store.
 *
 * Session-only Zustand slice holding committed drawn shapes (bbox / lasso / circle) for v1.5
 * spatial filtering. Ships dormant in Phase 27 — Phase 29 (MapDrawToolbar / VectorLayer) and
 * Phase 30 (FilterBar chips + AggregatedWidgetRenderer materialize trigger) are the first
 * consumers.
 *
 * `spatialFilterVersion` mirrors the `filterVersion` pattern from filterStore.ts — it is the
 * dep-array signal that AggregatedWidgetRenderer (Phase 30) will read alongside `filterVersion`
 * to trigger materialize. Increments on every successful mutation; no-op rules below.
 *
 * `shapeCounter` is an internal monotonic counter for label N — kept in state (NOT derived
 * from shapes.length) so post-remove sequences honor the no-recycling rule. Resets to 0 on
 * clearAll() and reset(); NEVER touched by removeShape.
 *
 * Label format (locked): `{TypeCapitalized} {N}` — "Bbox 1", "Circle 2", "Lasso 3" — session-wide
 * single counter (NOT per-type). Capitalization: bbox→Bbox, lasso→Lasso, circle→Circle.
 * Phase 158: radius shapes carry their own label ("Within 500 m of 40.7128, -74.0060"), passed to
 * addShape; the counter still increments for them so later shapes keep the shared numbering.
 *
 * spatialFilterVersion semantics (locked by Phase 27 context):
 *   - addShape: +1
 *   - removeShape(existing id): +1
 *   - removeShape(non-existent id): NO-OP (state reference preserved)
 *   - clearAll() with shapes.length > 0: +1, shapes=[], shapeCounter=0
 *   - clearAll() with shapes.length === 0: NO-OP
 *   - updateShape(existing id, changed fields): +1 (Phase 161)
 *   - updateShape(non-existent id, or every given field equal to the current value): NO-OP
 *   - reset(): hard-set to 0 (NOT an increment — lifecycle wipe, not a mutation signal)
 *
 * Phase 161 (EDIT-V24-02..07): edits are IN PLACE. updateShape only takes wkt / measurement /
 * label / circle (/ corridor, Phase 171) and spreads them over the existing shape, so id, type, addedAt, the label
 * numbering, the shape's position and any future field (Phase 160's drawnOnWidgetId) survive.
 * Never implement an edit as remove + add.
 *
 * LIFECYCLE — 5-store reset block extended by Plan 27-02 (STORE-V15-04):
 *   Order: filterViewStore → filterStore → infoSelectionStore → lastInfoClickContextStore →
 *   spatialFilterStore (5th). Wired in App.tsx UNAUTHORIZED + DashboardsPage.tsx DashboardOpen
 *   cleanup. Session-only — NO server-side DROP loop (mirrors lastInfoClickContextStore).
 *
 * Test infra: Zustand reset shim at __mocks__/zustand.ts auto-applies via
 * vi.mock("zustand") in src/test/setup.ts. File must live under src/store/ for shim coverage.
 */

import { create } from "zustand";
import type { CorridorLine, RadiusCircle } from "@kinetica-bi/shared";
import { randomId } from "../lib/randomId";

export type Shape = {
  /** UUID v4 from randomId(), generated inside addShape. */
  id: string;
  /** Shape geometry kind. Drives label capitalization (bbox→Bbox, lasso→Lasso, circle→Circle). */
  type: "bbox" | "lasso" | "circle" | "radius" | "h3" | "boundary" | "corridor";
  /** WKT polygon in EPSG:4326 geographic coordinates. Phase 29 produces via ol/format/WKT
   *  with { dataProjection: 'EPSG:4326', featureProjection: 'EPSG:3857' } after geom.clone(). */
  wkt: string;
  /** Auto-generated `{TypeCapitalized} {N}` — e.g. "Bbox 1". N is session-wide monotonic. */
  label: string;
  /** Human-readable measurement — "5km × 3km", "2.5 km", "12.4 km²". Caller supplies (Phase 29
   *  computes via ol/sphere.getDistance / getArea — never raw EPSG:3857 — V15-P-04). */
  measurement: string;
  /** Date.now() at addShape time. */
  addedAt: number;
  /** Phase 158: radius shapes only. The server filters exactly on this (ST_DWITHIN); `wkt` stays
   *  the 64-gon display polygon used by the map, chips, hash and every older path. */
  circle?: RadiusCircle;
  /** Phase 171: corridor shapes only — the drawn line ([lon, lat]) and the width on each side. The
   *  server filters exactly on this (ST_DWITHIN to the LINESTRING); `wkt` is the buffer polygon used
   *  by the map, chips, hash and every older path. */
  corridor?: CorridorLine;
  /** Phase 160 (ZOOM-V24-04): the map widget this shape was drawn on. Used only to stop auto-zoom
   *  on the drawing map. Never sent to the server (`toSpatialFilter` projects explicitly) and not
   *  part of the combination hash (wkt only). Shape edits (Phase 161) must preserve it. */
  drawnOnWidgetId?: number;
  /** Phase 166: an H3 hexagon picked on an h3 map layer. `wkt` is the cell boundary (the server filters on
   *  it like any polygon); this tag lets that layer keep drawing every hexagon and lets a second click on
   *  the same cell remove it. Never sent to the server and not part of the combination hash (wkt only). */
  h3?: { layerId: number; cell: string };
  /** Phase 167: a polygon picked on a boundaries layer. `wkt` is its outline (drawn on the map only);
   *  the server filters BY REFERENCE to the polygon row (`toSpatialFilter` sends this ref and an empty
   *  wkt) and the combination hash uses the ref, not the wkt. */
  boundary?: BoundaryShapeRef;
  /** Phase 167: the boundaries layer the polygon was picked on — that layer ignores its own picks. */
  boundaryLayerId?: number;
};

/** Phase 167: by-reference polygon filter (server SpatialFilter.boundary). */
export type BoundaryShapeRef = { tableId: number; wktColumn: string; keyColumn: string; key: string };

/** Fields an edit may change. Everything else on the Shape is kept as is. */
export type ShapePatch = Partial<Pick<Shape, "wkt" | "measurement" | "label" | "circle" | "corridor">>;

const PATCH_KEYS = ["wkt", "measurement", "label", "circle", "corridor"] as const;

function sameCircle(a: RadiusCircle | undefined, b: RadiusCircle | undefined): boolean {
  if (!a || !b) return a === b;
  return a.lon === b.lon && a.lat === b.lat && a.radiusM === b.radiusM;
}

function sameCorridor(a: CorridorLine | undefined, b: CorridorLine | undefined): boolean {
  if (!a || !b) return a === b;
  if (a.widthM !== b.widthM || a.coords.length !== b.coords.length) return false;
  return a.coords.every((p, i) => p[0] === b.coords[i][0] && p[1] === b.coords[i][1]);
}

type State = {
  shapes: Shape[];
  spatialFilterVersion: number;
  /** Internal monotonic counter for label N. NOT exposed via a separate getter — Phase 29/30
   *  consumers read shapes[] and spatialFilterVersion only. Kept in state so the Zustand reset
   *  shim covers it for free. */
  shapeCounter: number;
  /** `label` is optional: radius shapes pass their own; others get `{Type} {N}`. */
  addShape: (shape: Omit<Shape, "id" | "label" | "addedAt"> & { label?: string }) => void;
  removeShape: (id: string) => void;
  /** Phase 161: in-place edit; one version bump per call that changes something. */
  updateShape: (id: string, patch: ShapePatch) => void;
  clearAll: () => void;
  reset: () => void;
};

const CAPITALIZE: Record<Shape["type"], string> = {
  bbox: "Bbox",
  lasso: "Lasso",
  circle: "Circle",
  radius: "Radius",
  h3: "Hexagon",
  boundary: "Boundary",
  corridor: "Corridor",
};

export const useSpatialFilterStore = create<State>((set) => ({
  shapes: [],
  spatialFilterVersion: 0,
  shapeCounter: 0,

  addShape: ({ type, wkt, measurement, label, circle, corridor, drawnOnWidgetId, h3, boundary, boundaryLayerId }) =>
    set((s) => {
      const nextCounter = s.shapeCounter + 1;
      const shape: Shape = {
        id: randomId(),
        type,
        wkt,
        measurement,
        label: label ?? `${CAPITALIZE[type]} ${nextCounter}`,
        addedAt: Date.now(),
        // Only radius shapes get the key, so other shapes keep the exact pre-158 key set.
        ...(circle ? { circle } : {}),
        // Phase 171: only corridor shapes get the key (a copy, so later edits never alias the caller's line).
        ...(corridor ? { corridor: { coords: corridor.coords.map((p) => [p[0], p[1]] as [number, number]), widthM: corridor.widthM } } : {}),
        // Phase 160: only shapes drawn on a map get the key, so the rest keep the pre-160 key set.
        ...(drawnOnWidgetId !== undefined ? { drawnOnWidgetId } : {}),
        // Phase 166: only hexagon picks get the key.
        ...(h3 ? { h3: { layerId: h3.layerId, cell: h3.cell } } : {}),
        // Phase 167: only boundary picks get these keys.
        ...(boundary
          ? {
              boundary: {
                tableId: boundary.tableId,
                wktColumn: boundary.wktColumn,
                keyColumn: boundary.keyColumn,
                key: boundary.key,
              },
            }
          : {}),
        ...(boundaryLayerId !== undefined ? { boundaryLayerId } : {}),
      };
      return {
        shapes: [...s.shapes, shape],
        spatialFilterVersion: s.spatialFilterVersion + 1,
        shapeCounter: nextCounter,
      };
    }),

  removeShape: (id) =>
    set((s) => {
      const next = s.shapes.filter((sh) => sh.id !== id);
      // Non-existent id — strict no-op. Mirrors filterStore.ts:removeFilter pattern.
      // PITFALL S-02 + Phase 29 reference stability: shapes[] reference preserved when unchanged.
      if (next.length === s.shapes.length) return s;
      return {
        shapes: next,
        spatialFilterVersion: s.spatialFilterVersion + 1,
        // shapeCounter intentionally NOT touched — monotonic no-recycle rule (Phase 27 context).
      };
    }),

  updateShape: (id, patch) =>
    set((s) => {
      const current = s.shapes.find((sh) => sh.id === id);
      if (!current) return s; // unknown id — strict no-op
      // Only the editable keys are read (identity fields in a stray patch are ignored).
      const picked: ShapePatch = {};
      for (const k of PATCH_KEYS) {
        if (k in patch && patch[k] !== undefined) (picked as Record<string, unknown>)[k] = patch[k];
      }
      const changed = PATCH_KEYS.some((k) => {
        if (!(k in picked)) return false;
        if (k === "circle") return !sameCircle(picked.circle, current.circle);
        if (k === "corridor") return !sameCorridor(picked.corridor, current.corridor);
        return picked[k] !== current[k];
      });
      if (!changed) return s; // nothing new — no phantom re-materialize
      return {
        shapes: s.shapes.map((sh) => (sh.id === id ? { ...sh, ...picked } : sh)),
        spatialFilterVersion: s.spatialFilterVersion + 1,
      };
    }),

  clearAll: () =>
    set((s) => {
      // Empty shapes — strict no-op. Mirrors filterStore.ts:clearFilters pattern (lines 87-97).
      // Locked by success criterion 4: spurious version bumps cause phantom materializations
      // in Phase 30's AggregatedWidgetRenderer dep array.
      if (s.shapes.length === 0) return s;
      return {
        shapes: [],
        spatialFilterVersion: s.spatialFilterVersion + 1,
        shapeCounter: 0, // "start over" semantics — next addShape produces `{Type} 1`.
      };
    }),

  // Internal — called from App.tsx UNAUTHORIZED and DashboardsPage.tsx DashboardOpen cleanup
  // (Plan 27-02 wiring). Hard-set to initial state; NOT an increment-style mutation.
  reset: () =>
    set({ shapes: [], spatialFilterVersion: 0, shapeCounter: 0 }),
}));
