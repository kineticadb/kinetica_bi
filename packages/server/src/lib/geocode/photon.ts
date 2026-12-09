// v2.4 Phase 162 (ADDR-V24-02/04): self-hosted Photon adapter (GET {base}/api, GET {base}/status).
// Bias with lat/lon/zoom of the map view; never bbox (that is a hard filter, the requirement is "biased").
import type { GeocodeResult, GeocodeView } from "@kinetica-bi/shared";
import { finishRows, placeType, str, type RowDraft } from "./placeRows";

export const PHOTON_LIMIT = 6;

const baseOf = (base: string) => base.replace(/\/+$/, "");

/** Only the fixed paths /api and /status are ever appended to the admin-set base URL. */
export function buildPhotonSearchUrl(base: string, q: string, view: GeocodeView | null, limit: number = PHOTON_LIMIT): URL {
  const u = new URL(baseOf(base) + "/api");
  u.searchParams.set("q", q);
  u.searchParams.set("limit", String(limit));
  u.searchParams.set("lang", "en");
  if (view) {
    u.searchParams.set("lat", view.lat.toFixed(5));
    u.searchParams.set("lon", view.lon.toFixed(5));
    u.searchParams.set("zoom", String(Math.max(0, Math.min(18, Math.round(view.zoom)))));
  }
  return u;
}

export function buildPhotonStatusUrl(base: string): URL {
  return new URL(baseOf(base) + "/status");
}

export function mapPhoton(json: unknown): GeocodeResult[] {
  const features = (json as { features?: unknown } | null)?.features;
  if (!Array.isArray(features)) return [];
  const drafts: RowDraft[] = [];
  for (const f of features) {
    const coords = (f as { geometry?: { coordinates?: unknown } } | null)?.geometry?.coordinates;
    if (!Array.isArray(coords)) continue;
    const [lon, lat] = coords as unknown[];
    if (typeof lon !== "number" || typeof lat !== "number" || !Number.isFinite(lon) || !Number.isFinite(lat)) continue;
    const p = ((f as { properties?: unknown }).properties ?? {}) as Record<string, unknown>;
    const name = str(p.name);
    const street = str(p.street);
    const streetLine = [str(p.housenumber), street].filter(Boolean).join(" ");
    const parts = [
      name && name !== street ? name : null,
      streetLine || null,
      str(p.district) ?? str(p.city),
      str(p.state),
      str(p.postcode),
    ]
      .filter((s): s is string => !!s)
      .filter((s, i, a) => a.indexOf(s) === i);
    const label = parts.length ? parts.join(", ") : `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
    const e = p.extent; // [west, north, east, south]
    const bbox =
      Array.isArray(e) && e.length === 4 && e.every((n) => typeof n === "number" && Number.isFinite(n))
        ? ([e[0], e[3], e[2], e[1]] as [number, number, number, number])
        : null;
    const locality = str(p.district) ?? str(p.city);
    drafts.push({
      result: bbox ? { label, lon, lat, bbox } : { label, lon, lat },
      // 162-07 line 1: the place's name, else its street address, else the full label.
      name: name ?? (streetLine || locality || label),
      type: placeType(p.osm_key, p.osm_value) ?? (str(p.type) === "street" ? "Street" : undefined),
      street: streetLine || null,
      locality,
      // Photon's `locality` is the neighbourhood (e.g. "Garment District").
      neighbourhood: str(p.locality),
      postcode: str(p.postcode),
    });
  }
  return finishRows(drafts);
}
