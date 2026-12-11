/**
 * Phase 167 (boundaries layer): pure SQL builders + parsers for the /api/boundary routes and for
 * boundary shapes in spatial filters.
 *
 * SQL shapes are the ones proven on the cluster spike (2026-12-10, ki_home.us_states x demo.nyctaxi, 0.5 s):
 *   SELECT p.<key>, p.<label>, p.<wkt> AS b_wkt, a.b_value FROM <polygons> p
 *   LEFT JOIN (SELECT s.<key> AS k, <AGG> AS b_value FROM <polygons> s JOIN <points> t
 *              ON STXY_INTERSECTS(t.<lon>, t.<lat>, s.<wkt>) = 1 GROUP BY s.<key>) a ON a.k = p.<key>
 *   filter by reference: STXY_INTERSECTS(<lon>, <lat>, (SELECT <wkt> FROM <polygons> WHERE <key> = '<v>')) = 1
 *
 * Polygon WKT never travels inside a filter request (Alaska alone is 57 KB): a boundary shape is a
 * reference {tableId, wktColumn, keyColumn, key}; the polygon table is resolved here from the
 * server's registered table, its columns checked against the registered snapshot, the key escaped.
 *
 * Pure module — no express / db / kinetica imports (callers pass getTable).
 */
import { assertIdentifier, SQL_IDENT_RE } from "./columnGuard";
import { NUMERIC_TYPES, normalizeType } from "./columnTypeClass";
import { hashKey8, sanitizeForViewName } from "./viewNaming";
import { escapeKineticaStringLiteral } from "./whereClause";
import { H3_MAX_CLASSES, isH3Agg, logH3Breaks, normalizeH3Breaks, type H3Agg } from "./h3Sql";
import type { SpatialTarget } from "./spatialWhereClause";

export type BoundaryAgg = H3Agg;
export const isBoundaryAgg = isH3Agg;

/** Values fetched to compute class breaks (states / counties are far below this). */
export const BOUNDARY_VALUES_LIMIT = 100_000;
/** Longest key value accepted in a boundary reference. */
export const BOUNDARY_MAX_KEY_LENGTH = 1024;

export class BoundaryInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BoundaryInputError";
  }
}

const STRING_TYPES = new Set(["string", "varchar", "text", "char", "character", "nchar", "nvarchar", "wkt"]);
const GEOMETRY_TYPES = new Set(["geometry", "geography", "wkb"]);

/** A column that can hold a polygon: a geometry type or WKT text (char32, varchar(256), …). */
export function isWktHostingType(type: string): boolean {
  const t = normalizeType(String(type));
  if (STRING_TYPES.has(t) || GEOMETRY_TYPES.has(t)) return true;
  return /^(char|varchar|nchar|nvarchar)\d+$/.test(t);
}

function assertSourceRef(source: string, field: string): void {
  const parts = typeof source === "string" ? source.split(".") : [];
  if (parts.length < 1 || parts.length > 2 || !parts.every((p) => SQL_IDENT_RE.test(p))) {
    throw new BoundaryInputError(`${field} must be a plain identifier or schema.table.`);
  }
}

export type BoundaryPointsArgs = { source: string; lonCol: string; latCol: string; agg: BoundaryAgg; valueCol?: string };
export type BoundarySelectArgs = {
  polygons: string;
  wktCol: string;
  keyCol: string;
  labelCol?: string;
  points?: BoundaryPointsArgs;
};

function aggExpr(agg: BoundaryAgg, valueCol: string | undefined): string {
  if (!isBoundaryAgg(agg)) throw new BoundaryInputError("agg must be one of count, sum, avg, min, max.");
  if (agg === "count") return "COUNT(*)";
  if (typeof valueCol !== "string" || valueCol === "") {
    throw new BoundaryInputError(`valueColumn is required for agg "${agg}".`);
  }
  assertIdentifier(valueCol, "valueColumn");
  return `${agg.toUpperCase()}(t.${valueCol})`;
}

/** The SELECT body of the boundary materialized view (no outer parens — createOrReplaceMaterialized wraps it). */
export function buildBoundaryViewSelect(a: BoundarySelectArgs): string {
  assertSourceRef(a.polygons, "polygons");
  assertIdentifier(a.wktCol, "wktColumn");
  assertIdentifier(a.keyCol, "keyColumn");
  const label = a.labelCol === undefined || a.labelCol === "" ? a.keyCol : a.labelCol;
  assertIdentifier(label, "labelColumn");
  const head = `SELECT p.${a.keyCol} AS b_key, p.${label} AS b_label, p.${a.wktCol} AS b_wkt`;
  if (!a.points) return `${head} FROM ${a.polygons} p`;

  const pt = a.points;
  assertSourceRef(pt.source, "points source");
  assertIdentifier(pt.lonCol, "lonColumn");
  assertIdentifier(pt.latCol, "latColumn");
  const agg = aggExpr(pt.agg, pt.valueCol);
  // Count: a polygon with no points is a real 0. Other aggregates: no points = no data (NULL, unfilled).
  const value = pt.agg === "count" ? "COALESCE(a.b_value, 0)" : "a.b_value";
  return (
    `${head}, ${value} AS b_value FROM ${a.polygons} p LEFT JOIN (` +
    `SELECT s.${a.keyCol} AS k, ${agg} AS b_value FROM ${a.polygons} s JOIN ${pt.source} t ` +
    `ON STXY_INTERSECTS(t.${pt.lonCol}, t.${pt.latCol}, s.${a.wktCol}) = 1 GROUP BY s.${a.keyCol}) a ` +
    `ON a.k = p.${a.keyCol}`
  );
}

export function buildBoundaryCountSql(view: string): string {
  assertIdentifier(view, "viewName");
  return `SELECT COUNT(*) FROM ${view}`;
}

export function buildBoundaryValuesSql(view: string): string {
  assertIdentifier(view, "viewName");
  return `SELECT b_value FROM ${view} WHERE b_value IS NOT NULL LIMIT ${BOUNDARY_VALUES_LIMIT}`;
}

function num(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return null;
}

function colOf(encoded: unknown, col: string): unknown[] {
  if (!encoded || typeof encoded !== "object") return [];
  const arr = (encoded as Record<string, unknown>)[col];
  return Array.isArray(arr) ? arr : [];
}

export function parseBoundaryValues(encoded: unknown): number[] {
  const out: number[] = [];
  for (const v of colOf(encoded, "column_1")) {
    const n = num(v);
    if (n !== null) out.push(n);
  }
  return out;
}

/** Quantile breaks of sorted values into `classes` classes: the value at each i/classes position. */
function quantileBreaks(sorted: readonly number[], classes: number): number[] {
  const raw: number[] = [];
  for (let i = 1; i < classes; i++) raw.push(sorted[Math.floor((i * sorted.length) / classes)]);
  return raw;
}

/**
 * Class breaks (inclusive lower bounds, like the H3 layer) for the polygon values, at most
 * H3_MAX_CLASSES classes: log-scale when the values span >= 100x (the 166-04 rule), else quantiles.
 * Values <= 0 next to positive ones (a count with empty polygons) get a class of their own
 * [min, first positive); the positive values share the remaining classes.
 */
export function boundaryBreaks(values: readonly number[]): { min: number | null; max: number | null; breaks: number[] } {
  const sorted = values.filter((v) => Number.isFinite(v)).slice().sort((x, y) => x - y);
  if (sorted.length === 0) return { min: null, max: null, breaks: [] };
  const min = sorted[0];
  const max = sorted[sorted.length - 1];
  if (min === max) return { min, max, breaks: [] };
  const positive = sorted.filter((v) => v > 0);
  if (min <= 0 && positive.length > 0) {
    const posMin = positive[0];
    const posMax = positive[positive.length - 1];
    let inner: number[] = [];
    if (posMin < posMax) {
      const log = logH3Breaks(posMin, posMax);
      const raw = log ?? quantileBreaks(positive, H3_MAX_CLASSES - 1);
      inner = normalizeH3Breaks(raw, posMin, posMax);
      if (inner.length > H3_MAX_CLASSES - 2) {
        // keep an evenly spaced subset of H3_MAX_CLASSES - 2 (first + last preserved)
        const n = H3_MAX_CLASSES - 2;
        inner = Array.from(new Set(Array.from({ length: n }, (_, i) => inner[Math.round((i * (inner.length - 1)) / (n - 1))])));
      }
    }
    return { min, max, breaks: [posMin, ...inner] };
  }
  return { min, max, breaks: normalizeH3Breaks(logH3Breaks(min, max) ?? quantileBreaks(sorted, H3_MAX_CLASSES), min, max) };
}

export type BoundaryLookupArgs = { view: string; lon: number; lat: number; hasValue: boolean };

export function buildBoundaryLookupSql(a: BoundaryLookupArgs): string {
  assertIdentifier(a.view, "viewName");
  if (typeof a.lon !== "number" || !Number.isFinite(a.lon) || a.lon < -180 || a.lon > 180) {
    throw new BoundaryInputError("lon must be a finite number in [-180, 180].");
  }
  if (typeof a.lat !== "number" || !Number.isFinite(a.lat) || a.lat < -90 || a.lat > 90) {
    throw new BoundaryInputError("lat must be a finite number in [-90, 90].");
  }
  const cols = a.hasValue ? "b_key, b_label, b_wkt, b_value" : "b_key, b_label, b_wkt";
  return `SELECT ${cols} FROM ${a.view} WHERE STXY_INTERSECTS(${String(a.lon)}, ${String(a.lat)}, b_wkt) = 1 LIMIT 1`;
}

export type BoundaryFeatureHit = { key: string; label: string; wkt: string; value: number | null };

export function parseBoundaryLookup(encoded: unknown, hasValue: boolean): BoundaryFeatureHit | null {
  const key = colOf(encoded, "column_1")[0];
  const label = colOf(encoded, "column_2")[0];
  const wkt = colOf(encoded, "column_3")[0];
  if (key === undefined || key === null || typeof wkt !== "string" || wkt === "") return null;
  return {
    key: String(key),
    label: label === undefined || label === null || label === "" ? String(key) : String(label),
    wkt,
    value: hasValue ? num(colOf(encoded, "column_4")[0]) : null,
  };
}

export type BoundaryViewNameArgs = {
  username: string;
  sid: string;
  /** The polygon table. */
  tableId: number;
  /** Everything else the view depends on (polygon cols, points source / cols / agg). */
  signature: string;
  /** True when the view carries b_value (a points table is configured). */
  hasValue: boolean;
};

/** `_kbi_bnd_u<user>_t<tableId>_s<sid8>_<v|o>_<hash8>` — `v` = has b_value, `o` = outlines only. */
export function buildBoundaryViewName(a: BoundaryViewNameArgs): string {
  const u = sanitizeForViewName(a.username);
  const s = a.sid.slice(0, 8);
  return `_kbi_bnd_u${u}_t${a.tableId}_s${s}_${a.hasValue ? "v" : "o"}_${hashKey8(a.signature)}`;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The caller's own boundary view name → whether it has a value column; anything else → null. */
export function parseOwnBoundaryViewName(
  name: unknown,
  who: { username: string; sid: string },
): { hasValue: boolean } | null {
  if (typeof name !== "string") return null;
  const u = escapeRe(sanitizeForViewName(who.username));
  const s = escapeRe(who.sid.slice(0, 8));
  const m = new RegExp(`^_kbi_bnd_u${u}_t\\d+_s${s}_([vo])_[0-9a-f]{8}$`).exec(name);
  return m ? { hasValue: m[1] === "v" } : null;
}

/** Client-sent boundary reference carried by a SpatialFilter. */
export type BoundaryRef = { tableId: number; wktColumn: string; keyColumn: string; key: string };

/** Server-resolved boundary reference: the polygon table comes from the registered table row. */
export type ResolvedBoundaryRef = {
  polygonTable: string;
  wktColumn: string;
  keyColumn: string;
  key: string;
  keyIsNumeric: boolean;
};

type TableLookup = (id: number) => { name: string; schema?: string | null; columns: Record<string, string> } | undefined;

const has = (cols: Record<string, string>, c: string) => Object.prototype.hasOwnProperty.call(cols, c);

/** Validate a client boundary ref against the registered polygon table. Throws BoundaryInputError. */
export function resolveBoundaryRef(raw: unknown, getTable: TableLookup): ResolvedBoundaryRef {
  if (!raw || typeof raw !== "object") throw new BoundaryInputError("boundary must be an object.");
  const b = raw as Record<string, unknown>;
  if (typeof b.tableId !== "number" || !Number.isInteger(b.tableId)) {
    throw new BoundaryInputError("boundary.tableId must be an integer.");
  }
  const table = getTable(b.tableId);
  if (!table) throw new BoundaryInputError("boundary.tableId is not a registered table.");
  const { wktColumn, keyColumn } = b;
  if (typeof wktColumn !== "string" || !SQL_IDENT_RE.test(wktColumn) || !has(table.columns, wktColumn)) {
    throw new BoundaryInputError("boundary.wktColumn is not a column of the polygon table.");
  }
  if (!isWktHostingType(table.columns[wktColumn])) {
    throw new BoundaryInputError(`boundary.wktColumn "${wktColumn}" does not hold polygons.`);
  }
  if (typeof keyColumn !== "string" || !SQL_IDENT_RE.test(keyColumn) || !has(table.columns, keyColumn)) {
    throw new BoundaryInputError("boundary.keyColumn is not a column of the polygon table.");
  }
  const key = typeof b.key === "number" && Number.isFinite(b.key) ? String(b.key) : b.key;
  if (typeof key !== "string" || key.length > BOUNDARY_MAX_KEY_LENGTH) {
    throw new BoundaryInputError("boundary.key must be a string.");
  }
  const keyIsNumeric = NUMERIC_TYPES.has(normalizeType(String(table.columns[keyColumn])));
  if (keyIsNumeric && !/^-?\d+(\.\d+)?$/.test(key)) {
    throw new BoundaryInputError("boundary.key must be a number for a numeric key column.");
  }
  const polygonTable = table.schema ? `${table.schema}.${table.name}` : table.name;
  assertSourceRef(polygonTable, "polygon table");
  return { polygonTable, wktColumn, keyColumn, key, keyIsNumeric };
}

/** The by-reference spatial predicate for one boundary shape against a filter target. */
export function buildBoundaryRefPredicate(ref: ResolvedBoundaryRef, target: SpatialTarget): string {
  assertSourceRef(ref.polygonTable, "polygon table");
  assertIdentifier(ref.wktColumn, "wktColumn");
  assertIdentifier(ref.keyColumn, "keyColumn");
  let literal: string;
  if (ref.keyIsNumeric) {
    if (!/^-?\d+(\.\d+)?$/.test(ref.key)) throw new BoundaryInputError("boundary.key must be a number.");
    literal = ref.key;
  } else {
    literal = `'${escapeKineticaStringLiteral(ref.key)}'`;
  }
  const polygon = `(SELECT ${ref.wktColumn} FROM ${ref.polygonTable} WHERE ${ref.keyColumn} = ${literal})`;
  if (target.spatialMode === "latlon") {
    assertIdentifier(target.lonCol, "lonCol");
    assertIdentifier(target.latCol, "latCol");
    return `STXY_INTERSECTS(${target.lonCol}, ${target.latCol}, ${polygon}) = 1`;
  }
  if (target.spatialMode === "wkt") {
    assertIdentifier(target.spatialCol, "spatialCol");
    return `ST_INTERSECTS(${target.spatialCol}, ${polygon}) = 1`;
  }
  throw new BoundaryInputError("Boundary filters need a lat/lon or WKT target.");
}
