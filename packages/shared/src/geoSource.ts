/**
 * Phase 165 — where a records table's GeoJSON geometry comes from.
 *
 * Pure. Used by the web (offer GeoJSON or not) and the server (what to write).
 * Returned column names are always keys of `columns` (the registered table's
 * schema), never a client string that is not in it.
 *
 * Order: (a) a target whose columns exist (wkt / latlon; wkb ignored);
 * (b) the first column whose type contains "wkt" or "geometry";
 * (c) the first lat/lon name pair with the same prefix (case-insensitive);
 * (d) null.
 */
export type GeoJsonSource = { kind: "wkt"; col: string } | { kind: "latlon"; lonCol: string; latCol: string };

export type GeoJsonSourceTarget = {
  spatialMode?: string;
  spatialCol?: string;
  lonCol?: string;
  latCol?: string;
} | null;

const LAT_SUFFIXES = ["latitude", "lat"];
const LON_SUFFIXES = ["longitude", "long", "lng", "lon"];

const prefixFor = (lower: string, suffixes: readonly string[]): string | null => {
  for (const s of suffixes) if (lower.endsWith(s)) return lower.slice(0, lower.length - s.length);
  return null;
};

export function geoJsonSource(columns: Record<string, string>, target?: GeoJsonSourceTarget): GeoJsonSource | null {
  const has = (c: unknown): c is string => typeof c === "string" && c !== "" && Object.prototype.hasOwnProperty.call(columns, c);
  if (target) {
    if (target.spatialMode === "wkt" && has(target.spatialCol)) return { kind: "wkt", col: target.spatialCol };
    if (target.spatialMode === "latlon" && has(target.lonCol) && has(target.latCol)) {
      return { kind: "latlon", lonCol: target.lonCol, latCol: target.latCol };
    }
  }
  const names = Object.keys(columns);
  for (const c of names) {
    const t = String(columns[c] ?? "").toLowerCase();
    if (t.includes("wkt") || t.includes("geometry")) return { kind: "wkt", col: c };
  }
  const lats: { name: string; prefix: string }[] = [];
  const lons: { name: string; prefix: string }[] = [];
  for (const c of names) {
    const lower = c.toLowerCase();
    const la = prefixFor(lower, LAT_SUFFIXES);
    if (la !== null) lats.push({ name: c, prefix: la });
    const lo = prefixFor(lower, LON_SUFFIXES);
    if (lo !== null) lons.push({ name: c, prefix: lo });
  }
  // First pair in schema order = the pair whose later member appears earliest.
  let best: { lonCol: string; latCol: string; at: number } | null = null;
  for (const la of lats) {
    for (const lo of lons) {
      if (lo.prefix !== la.prefix || lo.name === la.name) continue;
      const at = Math.max(names.indexOf(la.name), names.indexOf(lo.name));
      if (!best || at < best.at) best = { lonCol: lo.name, latCol: la.name, at };
    }
  }
  return best ? { kind: "latlon", lonCol: best.lonCol, latCol: best.latCol } : null;
}
