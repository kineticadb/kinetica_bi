// v2.4 Phase 162 (ADDR-V24-02/04): public Nominatim adapter (fixed URL, search on Enter only).
// Sends no contact address parameter (privacy). viewbox = map view with bounded=0 (bias, not a filter).
import { NOMINATIM_PUBLIC_URL, type GeocodeResult, type GeocodeView } from "@kinetica-bi/shared";

export const NOMINATIM_LIMIT = 5;

export function buildNominatimSearchUrl(q: string, view: GeocodeView | null, limit: number = NOMINATIM_LIMIT): URL {
  const u = new URL(NOMINATIM_PUBLIC_URL + "/search");
  u.searchParams.set("q", q);
  u.searchParams.set("format", "jsonv2");
  u.searchParams.set("limit", String(limit));
  if (view) {
    const [minLon, minLat, maxLon, maxLat] = view.bbox;
    u.searchParams.set("viewbox", `${minLon},${maxLat},${maxLon},${minLat}`);
    u.searchParams.set("bounded", "0");
  }
  return u;
}

export function mapNominatim(json: unknown): GeocodeResult[] {
  if (!Array.isArray(json)) return [];
  return json.flatMap((r: unknown): GeocodeResult[] => {
    if (!r || typeof r !== "object") return [];
    const row = r as Record<string, unknown>;
    const lon = Number(row.lon);
    const lat = Number(row.lat);
    if (row.lon == null || row.lat == null || !Number.isFinite(lon) || !Number.isFinite(lat)) return [];
    const label = typeof row.display_name === "string" ? row.display_name : "";
    const raw = Array.isArray(row.boundingbox) ? row.boundingbox : [];
    const b = raw.map(Number); // [minLat, maxLat, minLon, maxLon]
    const ok = b.length === 4 && b.every(Number.isFinite);
    return [ok ? { label, lon, lat, bbox: [b[2], b[0], b[3], b[1]] } : { label, lon, lat }];
  });
}

/** Drops exact duplicates only: same label AND both coordinates within 1e-4 degrees of a kept result. */
export function dedupeResults(rs: GeocodeResult[]): GeocodeResult[] {
  const kept: GeocodeResult[] = [];
  for (const r of rs) {
    const dup = kept.some((k) => k.label === r.label && Math.abs(k.lon - r.lon) < 1e-4 && Math.abs(k.lat - r.lat) < 1e-4);
    if (!dup) kept.push(r);
  }
  return kept;
}
