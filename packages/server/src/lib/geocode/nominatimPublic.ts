// v2.4 Phase 162 (ADDR-V24-02/04): public Nominatim adapter (fixed URL, search on Enter only).
// Sends no contact address parameter (privacy). viewbox = map view with bounded=0 (bias, not a filter).
import { NOMINATIM_PUBLIC_URL, type GeocodeResult, type GeocodeView } from "@kinetica-bi/shared";
import { finishRows, placeType, str, type RowDraft } from "./placeRows";

export const NOMINATIM_LIMIT = 5;

export function buildNominatimSearchUrl(q: string, view: GeocodeView | null, limit: number = NOMINATIM_LIMIT): URL {
  const u = new URL(NOMINATIM_PUBLIC_URL + "/search");
  u.searchParams.set("q", q);
  u.searchParams.set("format", "jsonv2");
  u.searchParams.set("limit", String(limit));
  // 162-07: structured address parts for the two-line rows (name / type · short address).
  u.searchParams.set("addressdetails", "1");
  if (view) {
    const [minLon, minLat, maxLon, maxLat] = view.bbox;
    u.searchParams.set("viewbox", `${minLon},${maxLat},${maxLon},${minLat}`);
    u.searchParams.set("bounded", "0");
  }
  return u;
}

const COMMUNITY_BOARD = /community board/i;

export function mapNominatim(json: unknown): GeocodeResult[] {
  if (!Array.isArray(json)) return [];
  const drafts = json.flatMap((r: unknown): RowDraft[] => {
    if (!r || typeof r !== "object") return [];
    const row = r as Record<string, unknown>;
    const lon = Number(row.lon);
    const lat = Number(row.lat);
    if (row.lon == null || row.lat == null || !Number.isFinite(lon) || !Number.isFinite(lat)) return [];
    const label = typeof row.display_name === "string" ? row.display_name : "";
    const raw = Array.isArray(row.boundingbox) ? row.boundingbox : [];
    const b = raw.map(Number); // [minLat, maxLat, minLon, maxLon]
    const ok = b.length === 4 && b.every(Number.isFinite);
    const result: GeocodeResult = ok ? { label, lon, lat, bbox: [b[2], b[0], b[3], b[1]] } : { label, lon, lat };
    // addressdetails=1 parts. NYC: neighbourhood is "Manhattan Community Board 5", suburb "Manhattan".
    const a = (row.address && typeof row.address === "object" ? row.address : {}) as Record<string, unknown>;
    const notBoard = (v: unknown) => {
      const s = str(v);
      return s && !COMMUNITY_BOARD.test(s) ? s : null;
    };
    const streetLine = [str(a.house_number), str(a.road)].filter(Boolean).join(" ");
    const locality =
      str(a.borough) ?? str(a.suburb) ?? notBoard(a.city_district) ?? str(a.city) ?? str(a.town) ?? str(a.village) ?? str(a.hamlet);
    const firstPart = label.split(",")[0]?.trim() || null;
    return [{
      result,
      name: str(row.name) ?? (streetLine || firstPart || label),
      type: placeType(row.category, row.type) ?? placeType(row.category, row.addresstype),
      street: streetLine || null,
      locality,
      neighbourhood: notBoard(a.neighbourhood) ?? notBoard(a.quarter),
      postcode: str(a.postcode),
    }];
  });
  return finishRows(drafts);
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
