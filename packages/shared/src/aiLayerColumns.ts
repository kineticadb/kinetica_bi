// 153: layer column roles and the ONE refusal formatter (AILAYER-V22-04). Names only, never values.
import { isAiNumericColumnType, isAiTemporalColumnType } from "./aiCatalog";

export const AI_LAYER_COLUMN_ROLES = ["lat", "lon", "wkt", "wkb", "trackX", "trackY", "trackId", "trackOrder", "cbAttr", "weight"] as const;
export type AiLayerColumnRole = (typeof AI_LAYER_COLUMN_ROLES)[number];

export const AI_LAYER_ROLE_NEED: Record<AiLayerColumnRole, string> = {
  lat: "a numeric latitude column", lon: "a numeric longitude column",
  wkt: "a text (WKT) or geometry column", wkb: "a geometry (WKB) column",
  trackX: "a numeric x (longitude) column", trackY: "a numeric y (latitude) column",
  trackId: "a track id column (text or number)", trackOrder: "a date/time or numeric ordering column",
  cbAttr: "a numeric or text column", weight: "a numeric weight column",
};

const STRING_TYPES = ["string", "varchar", "text", "char", "character", "nchar", "nvarchar"];
const GEOMETRY_TYPES = ["geometry", "geography", "wkb", "point"];

function baseType(t: string): string {
  return t.toLowerCase().replace(/\(.*\)\s*$/, "").trim();
}

export function isAiTextColumnType(t: string | undefined): boolean | undefined {
  if (t === undefined) return undefined;
  const b = baseType(t);
  if (b === "") return undefined;
  return STRING_TYPES.includes(b) || /^char\d+$/.test(b);
}

export function isAiGeometryColumnType(t: string | undefined): boolean | undefined {
  if (t === undefined) return undefined;
  const b = baseType(t);
  if (b === "") return undefined;
  return GEOMETRY_TYPES.includes(b);
}

export function aiColumnFitsRole(role: AiLayerColumnRole, type: string | undefined): boolean | undefined {
  if (type === undefined || baseType(type) === "") return undefined;
  const b = baseType(type);
  const num = isAiNumericColumnType(type) === true;
  const text = isAiTextColumnType(type) === true;
  const geo = isAiGeometryColumnType(type) === true;
  switch (role) {
    case "lat": case "lon": case "trackX": case "trackY": case "weight": return num;
    case "wkt": return text || b === "wkt" || geo;
    case "wkb": return geo;
    case "trackId": return !geo && b !== "bytes" && b !== "blob";
    case "trackOrder": return isAiTemporalColumnType(type) === true || num;
    case "cbAttr": return num || text;
  }
}

const ROLE_HINTS: Record<AiLayerColumnRole, RegExp | null> = {
  lat: /lat/i, lon: /lon|lng/i, trackX: /^x$|lon|lng/i, trackY: /^y$|lat/i,
  trackId: /track|id$/i, trackOrder: /time|date|^ts$|order|seq/i,
  wkt: /wkt|geom|shape/i, wkb: /wkb|geom|shape/i, cbAttr: null, weight: null,
};

export function aiLayerColumnCandidates(
  role: AiLayerColumnRole, columns: readonly { name: string; type?: string }[], wanted?: string,
): string[] {
  let fit = columns.filter((c) => c.name !== wanted && aiColumnFitsRole(role, c.type) === true);
  if (fit.length === 0) fit = columns.filter((c) => c.name !== wanted && aiColumnFitsRole(role, c.type) === undefined);
  const w = wanted?.toLowerCase();
  const hint = ROLE_HINTS[role];
  const tier = (name: string): number => {
    const n = name.toLowerCase();
    if (w !== undefined && n === w) return 1;
    if (w !== undefined && w.length >= 3 && n.length >= 3 && (n.includes(w) || w.includes(n))) return 2;
    if (hint && hint.test(name)) return 3;
    return 0;
  };
  const temporalFirst = (a: { type?: string }, b: { type?: string }): number =>
    role === "trackOrder"
      ? Number(isAiTemporalColumnType(b.type) === true) - Number(isAiTemporalColumnType(a.type) === true)
      : 0;
  const matches = fit
    .map((c, i) => ({ c, i, t: tier(c.name) }))
    .filter((x) => x.t > 0)
    .sort((a, b) => a.t - b.t || temporalFirst(a.c, b.c) || a.i - b.i);
  if (matches.length > 0) return matches.slice(0, 5).map((x) => x.c.name);
  return [...fit].sort(temporalFirst).slice(0, 5).map((c) => c.name);
}

export function aiColumnTypeWord(type: string | undefined): string {
  if (isAiNumericColumnType(type) === true) return "numeric";
  if (isAiTextColumnType(type) === true) return "text";
  if (isAiTemporalColumnType(type) === true) return "a date/time column";
  if (isAiGeometryColumnType(type) === true) return "a geometry column";
  return `of type ${type}`;
}

export const AI_TRACK_STANDARD_COLUMNS = { trackX: "x", trackY: "y", trackId: "TRACKID", trackOrder: "TIMESTAMP" } as const;
export const AI_TRACK_ROLE_LABEL = { trackX: "x column", trackY: "y column", trackId: "track id column", trackOrder: "order column" } as const;

export function aiTrackDefaults(columns: readonly { name: string }[]): { xColumn?: string; yColumn?: string; idColumn?: string; orderColumn?: string } {
  const find = (std: string) => columns.find((c) => c.name.toLowerCase() === std.toLowerCase())?.name;
  const out: { xColumn?: string; yColumn?: string; idColumn?: string; orderColumn?: string } = {};
  const x = find(AI_TRACK_STANDARD_COLUMNS.trackX); if (x) out.xColumn = x;
  const y = find(AI_TRACK_STANDARD_COLUMNS.trackY); if (y) out.yColumn = y;
  const id = find(AI_TRACK_STANDARD_COLUMNS.trackId); if (id) out.idColumn = id;
  const o = find(AI_TRACK_STANDARD_COLUMNS.trackOrder); if (o) out.orderColumn = o;
  return out;
}

export function aiLayerColumnProblem(p: {
  role: AiLayerColumnRole; name?: string; found: boolean; actualType?: string; candidates: readonly string[];
}): string {
  const need = AI_LAYER_ROLE_NEED[p.role];
  let s: string;
  if (p.name === undefined) {
    const r = p.role as keyof typeof AI_TRACK_ROLE_LABEL;
    s = `No ${AI_TRACK_ROLE_LABEL[r]} given and the table has no '${AI_TRACK_STANDARD_COLUMNS[r]}' column; needs ${need}.`;
  } else if (!p.found) {
    s = `Column '${p.name}' not found; needs ${need}.`;
  } else {
    s = `Column '${p.name}' is ${aiColumnTypeWord(p.actualType)}; needs ${need}.`;
  }
  if (p.candidates.length > 0) s += ` Candidates: ${p.candidates.slice(0, 5).join(", ")}`;
  return s;
}
