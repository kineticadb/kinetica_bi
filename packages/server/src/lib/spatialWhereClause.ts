/**
 * Server-side spatial WHERE clause builder for the v1.5 materialize endpoint.
 *
 * Produces fully parenthesized OR chains of spatial predicates per drawn shape,
 * then composes them with the column AND-chain from the existing v1.3 filter
 * pipeline. Predicates locked by Phase 25 spike (Phase 25 spike notes §3.3):
 *
 *   LATLON:  STXY_WITHIN(<lon_col>, <lat_col>, ST_GEOMFROMTEXT('<wkt>')) = 1
 *   WKT:     ST_INTERSECTS(<geom_col>, ST_GEOMFROMTEXT('<wkt>')) = 1
 *   WKB:     throws SpatialFilterWkbDeferredError (TD-V14-WKB-SPIKE carry-forward)
 *
 * V15-P-07 paren invariant (MANDATORY):
 *   buildSpatialOrBlock ALWAYS wraps the entire OR chain in outer parentheses —
 *   even for a single shape. Without outer parens, a multi-shape spatial block
 *   concatenated with a column AND-chain produces silent AND-precedence breakage:
 *     wrong:  pred1 OR pred2 AND col = 'val'
 *             → pred1 OR (pred2 AND col = 'val')
 *     right:  (pred1 OR pred2) AND (col = 'val')
 *   Single-shape callers cannot detect this bug; multi-shape callers silently
 *   get wrong results. The unit test in lib.spatialWhereClause.spec.ts asserts
 *   the exact composed string for a 2-shape + 1-column-filter input to lock this
 *   out BEFORE any multi-shape UI exists (Phase 29).
 *
 * Trust boundary — identifier vs value escaping (mirrors whereClause.ts):
 *   Column-name fields (lonCol, latCol, spatialCol) are CLIENT-SUPPLIED and
 *   interpolated unquoted. Every route that passes them here MUST first call
 *   assertColumnsExist / assertIdentifier (lib/columnGuard.ts). Inventory:
 *   the Phase 133 column audit.
 *   Shape WKT literals ARE always escaped via
 *   escapeKineticaStringLiteral (single-quote doubling, SQL standard) — this is
 *   defense-in-depth even though OL writeGeometry output never contains quotes.
 *
 * SpatialMode is defined locally (not re-exported from spatialQuery.ts) to keep
 * this module free of cross-lib dependencies for a trivial type union. Both files
 * coexist independently; grep will find both definitions.
 *
 * Pure module — non-stdlib imports are ./whereClause (escapeKineticaStringLiteral,
 * buildServerWhereClause, the ActiveFilter type) and, since Phase 158, the
 * RadiusCircle contract + isValidRadiusCircle guard from @kinetica-bi/shared.
 * No Express, db, or kinetica.ts dependencies.
 */

import { isValidCorridor, isValidRadiusCircle, type CorridorLine, type RadiusCircle } from "@kinetica-bi/shared";
import { buildServerWhereClause, escapeKineticaStringLiteral, type ActiveFilter } from "./whereClause";
import { BoundaryInputError, buildBoundaryRefPredicate, type BoundaryRef, type ResolvedBoundaryRef } from "./boundarySql";

// ─── Types ────────────────────────────────────────────────────────────────────

/**
 * Spatial mode discriminant. Defined locally (not imported from spatialQuery.ts)
 * to keep this module cross-lib-import-free for a trivial union type.
 *
 * `wkb` stays in the union for type-level completeness; the builder throws
 * SpatialFilterWkbDeferredError for wkb mode regardless of shape count (the
 * route handler returns HTTP 501 BEFORE invoking the builder in production —
 * the throw is a static guarantee only).
 */
export type SpatialMode = "latlon" | "wkt" | "wkb";

/**
 * Minimal server-side shape slice. The client Shape type (Phase 27
 * useSpatialFilterStore) carries richer fields (type, label, measurement,
 * addedAt); the server needs only id + wkt. The Phase 30 materializeFilter
 * helper projects the client Shape down to this slice before sending the
 * request body — server module stays import-free of frontend types.
 */
export type SpatialFilter = {
  id: string;     // audit-log breadcrumb only; builder ignores
  wkt: string;    // EPSG:4326 WKT (Phase 29 OL writer output)
  /**
   * Phase 158 radius-from-point: exact great-circle filter. Validated with
   * isValidRadiusCircle before use; `wkt` stays the display polygon and is the
   * fallback predicate when the circle is absent or invalid.
   */
  circle?: RadiusCircle;
  /**
   * Phase 171 corridor: a polyline ([lon, lat] EPSG:4326) and the distance on each side in metres.
   * Validated with isValidCorridor before use; `wkt` stays the display buffer polygon and is the
   * fallback predicate when the corridor is absent or invalid.
   */
  corridor?: CorridorLine;
  /**
   * Phase 167 boundaries layer: a polygon picked on a boundaries layer, sent BY REFERENCE (the
   * polygon WKT can be tens of KB). When present it wins over `wkt` / `circle`; the route must pass
   * `resolveBoundary` (polygon table resolved from the registered table + columns checked) or the
   * builder throws BoundaryInputError — a boundary shape is never silently ignored.
   */
  boundary?: BoundaryRef;
};

/** Phase 167: route-supplied resolver for boundary shapes (see boundarySql.resolveBoundaryRef). */
export type SpatialBlockOptions = {
  resolveBoundary?: (raw: unknown) => ResolvedBoundaryRef;
};

/**
 * Describes which table column(s) to use for spatial predicate construction.
 * Exactly one mode-appropriate column variant must be set when shapes.length > 0:
 *   - spatialMode "latlon" → lonCol + latCol both required
 *   - spatialMode "wkt"    → spatialCol required
 *   - spatialMode "wkb"    → builder throws regardless (TD-V14-WKB-SPIKE)
 */
export type SpatialTarget = {
  tableId: number;
  spatialMode: SpatialMode;
  lonCol?: string;     // required for latlon
  latCol?: string;     // required for latlon
  spatialCol?: string; // required for wkt (and theoretically wkb — unreachable in production)
};

/**
 * Thrown by buildSpatialOrBlock when spatialMode === "wkb".
 *
 * Distinct from the WkbDeferredError in spatialQuery.ts — separate class for
 * grep-stability and module purity. Future TD-V14-WKB-SPIKE re-run agent finds
 * this stub with a targeted grep for "SpatialFilterWkbDeferredError".
 *
 * In production: the route handler returns HTTP 501 BEFORE invoking the builder
 * for wkb mode. This throw is a static guarantee that the WKB code path cannot
 * silently produce SQL — not a runtime error path.
 */
export class SpatialFilterWkbDeferredError extends Error {
  constructor() {
    super("WKB mode deferred — TD-V14-WKB-SPIKE");
    this.name = "SpatialFilterWkbDeferredError";
  }
}

// ─── Builder ──────────────────────────────────────────────────────────────────

/**
 * Build a fully parenthesized spatial OR-chain from an array of drawn shapes.
 *
 * SQL templates LOCKED by Phase 25 spike notes §3.3:
 *   Latlon:  STXY_WITHIN(<lon_col>, <lat_col>, ST_GEOMFROMTEXT('<wkt>')) = 1
 *            Argument order (lon, lat, shape) — 25-SPIKE-NOTES §3.1.
 *            STXY_CONTAINS rejected (identical counts but reversed arg order;
 *            STXY_WITHIN is canonical Kinetica reference).
 *   WKT:     ST_INTERSECTS(<geom_col>, ST_GEOMFROMTEXT('<wkt>')) = 1
 *            ST_WITHIN rejected (returned 0 rows for polygon features larger
 *            than the drawn shape — 25-SPIKE-NOTES §3.2; correct semantic,
 *            wrong intent). ST_INTERSECTS is the correct v1.5 semantic.
 *
 * V15-P-07 lock (25-SPIKE-NOTES §5):
 *   Outer parens are the builder's SOLE responsibility. composeWhereClause and
 *   the route handler NEVER re-wrap. Single-shape: "(pred)"; multi: "(p1 OR p2)".
 *
 * Phase 158 radius circles (158-SPIKE.md): a shape whose `circle` passes
 * isValidRadiusCircle becomes
 *   Latlon:  ST_DWITHIN(ST_MAKEPOINT(<lon_col>, <lat_col>), ST_MAKEPOINT(<lon>, <lat>), <radiusM>, 1) = 1
 *   WKT:     ST_DWITHIN(<geom_col>, ST_MAKEPOINT(<lon>, <lat>), <radiusM>, 1) = 1
 * Mode 1 = metres on Kinetica's sphere (R = 6,371,000 m per the spike), exact
 * against ST_DISTANCE(..., 1) <= r. A missing or invalid circle falls back to
 * the polygon predicate above. Only finite in-range numbers are interpolated,
 * formatted with toFixed (lon/lat 7 dp, radius 3 dp), never String(), so no
 * exponent form or client text can reach the SQL.
 *
 * Phase 171 corridors (171-SPIKE.md): a shape whose `corridor` passes
 * isValidCorridor (and that has no valid circle) becomes
 *   Latlon:  ST_DWITHIN(ST_MAKEPOINT(<lon_col>, <lat_col>), ST_GEOMFROMTEXT('LINESTRING(x y, ...)'), <widthM>, 1) = 1
 *   WKT:     ST_DWITHIN(<geom_col>, ST_GEOMFROMTEXT('LINESTRING(x y, ...)'), <widthM>, 1) = 1
 * exact against ST_DISTANCE(p, line, 1) <= w. Same toFixed-only interpolation
 * (vertices 7 dp, width 3 dp). Precedence: boundary, circle, corridor, polygon.
 *
 * @param shapes - Array of drawn shapes; empty array returns "".
 * @param target - Describes spatial mode + column names (admin-trusted).
 * @returns Fully parenthesized OR-chain string, or "" when shapes is empty.
 * @throws SpatialFilterWkbDeferredError when target.spatialMode === "wkb"
 * @throws Error (plain) when target is incoherent for its mode (route handler → 400)
 */
export function buildSpatialOrBlock(
  shapes: SpatialFilter[],
  target: SpatialTarget,
  opts: SpatialBlockOptions = {},
): string {
  // WKB mode is unreachable from production (route handler 501 early-returns
  // before calling), but throw as a static guarantee regardless of shape count.
  if (target.spatialMode === "wkb") {
    throw new SpatialFilterWkbDeferredError();
  }

  if (shapes.length === 0) return "";

  // Mode/column coherence — fail-loud (mirrors spatialQuery.ts posture);
  // route handler catches → 400 with detail.
  if (target.spatialMode === "latlon" && (!target.lonCol || !target.latCol)) {
    throw new Error(
      "buildSpatialOrBlock: latlon target requires lonCol and latCol"
    );
  }
  if (target.spatialMode === "wkt" && !target.spatialCol) {
    throw new Error(
      "buildSpatialOrBlock: wkt target requires spatialCol"
    );
  }

  const predicates = shapes.map((shape) => {
    // Phase 167: a boundary shape filters by reference to its polygon row (scalar subquery).
    if (shape.boundary !== undefined && shape.boundary !== null) {
      if (!opts.resolveBoundary) {
        throw new BoundaryInputError("Boundary filters are not supported on this request.");
      }
      return buildBoundaryRefPredicate(opts.resolveBoundary(shape.boundary), target);
    }
    if (isValidRadiusCircle(shape.circle)) {
      const { lon, lat, radiusM } = shape.circle;
      const centre = `ST_MAKEPOINT(${lon.toFixed(7)}, ${lat.toFixed(7)})`;
      const r = radiusM.toFixed(3);
      return target.spatialMode === "latlon"
        ? `ST_DWITHIN(ST_MAKEPOINT(${target.lonCol}, ${target.latCol}), ${centre}, ${r}, 1) = 1`
        : `ST_DWITHIN(${target.spatialCol}, ${centre}, ${r}, 1) = 1`;
    }
    if (isValidCorridor(shape.corridor)) {
      const { coords, widthM } = shape.corridor;
      const pts = coords.map(([lon, lat]) => `${lon.toFixed(7)} ${lat.toFixed(7)}`).join(", ");
      const line = `ST_GEOMFROMTEXT('LINESTRING(${pts})')`;
      const w = widthM.toFixed(3);
      return target.spatialMode === "latlon"
        ? `ST_DWITHIN(ST_MAKEPOINT(${target.lonCol}, ${target.latCol}), ${line}, ${w}, 1) = 1`
        : `ST_DWITHIN(${target.spatialCol}, ${line}, ${w}, 1) = 1`;
    }
    const wkt = escapeKineticaStringLiteral(shape.wkt);
    if (target.spatialMode === "latlon") {
      // Argument order LOCKED by 25-SPIKE-NOTES §3.1 + §5: (lon, lat, shape)
      return `STXY_WITHIN(${target.lonCol}, ${target.latCol}, ST_GEOMFROMTEXT('${wkt}')) = 1`;
    }
    // wkt mode — uses ST_INTERSECTS (NOT ST_WITHIN; spike 25-SPIKE-NOTES §3.2)
    return `ST_INTERSECTS(${target.spatialCol}, ST_GEOMFROMTEXT('${wkt}')) = 1`;
  });

  // V15-P-07 lock (25-SPIKE-NOTES §5): outer parens ALWAYS, even for single shape.
  // Single-shape: "(pred)"; multi-shape: "(pred1 OR pred2 OR ...)"
  return `(${predicates.join(" OR ")})`;
}

// ─── Composer ─────────────────────────────────────────────────────────────────

/**
 * Compose the final WHERE clause body from column filters + spatial shapes.
 *
 * Single entry point for the POST /api/filter/materialize route handler.
 * Internally delegates to buildServerWhereClause (column AND-chain) and
 * buildSpatialOrBlock (spatial OR-chain).
 *
 * Four cases (the milestone requirements WHERE-V15-02 literal):
 *   Both non-empty → "${spatialClause} AND (${colClause})"
 *                    Column side is wrapped in an extra pair of parens.
 *                    Spatial first, column second.
 *   Spatial only   → "${spatialClause}" (already outer-parenthesized by builder)
 *   Column only    → "${colClause}" (no extra parens — matches v1.3 behavior)
 *   Neither        → "1=1" (fallback — matches buildServerWhereClause empty-array)
 *
 * Load-bearing V15-P-07 example (2-shape + 1-column-filter):
 *   filters = [{ column: "zone", value: "East Village", dataType: "string", addedAt: 0 }]
 *   shapes  = [{ id: "s1", wkt: "w1" }, { id: "s2", wkt: "w2" }]
 *   target  = { tableId: 1, spatialMode: "latlon", lonCol: "lon", latCol: "lat" }
 *   → "(STXY_WITHIN(lon, lat, ST_GEOMFROMTEXT('w1')) = 1 OR STXY_WITHIN(lon, lat, ST_GEOMFROMTEXT('w2')) = 1) AND (zone = 'East Village')"
 *
 * @param filters - Column equality filters (existing v1.3 pipeline).
 * @param shapes  - Drawn spatial shapes; empty array skips spatial clause.
 * @param target  - Spatial column metadata; null skips spatial clause entirely.
 * @returns WHERE clause body string (no leading "WHERE" keyword).
 */
export function composeWhereClause(
  filters: ActiveFilter[],
  shapes: SpatialFilter[],
  target: SpatialTarget | null,
  opts: SpatialBlockOptions = {},
): string {
  const colClause = buildServerWhereClause(filters); // "1=1" when empty
  const spatialClause = target ? buildSpatialOrBlock(shapes, target, opts) : "";

  const hasSpatial = spatialClause.length > 0;
  const hasCol = colClause !== "1=1";

  // the milestone requirements WHERE-V15-02 literal: (spatial) AND (col)
  // Spatial first; column side wrapped in extra parens for AND-precedence safety.
  if (hasSpatial && hasCol) return `${spatialClause} AND (${colClause})`;
  if (hasSpatial) return spatialClause;       // already outer-parenthesized by builder
  if (hasCol) return colClause;               // no extra wrapping — matches v1.3 behavior
  return "1=1";                               // empty-empty fallback
}
