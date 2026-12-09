// v2.4 Phase 162 (ADDR-V24-05): address search (geocoder) settings shared by server and web.
// 162-02 appends the search result types here.

export const GEOCODER_PROVIDERS = ["off", "photon", "nominatim_public"] as const;
export type GeocoderProviderId = (typeof GEOCODER_PROVIDERS)[number];

/** GET/PUT /api/settings/geocoder response (settings:manage only). */
export type GeocoderSettings = {
  provider: GeocoderProviderId;
  url: string | null;
  updatedAt: string | null;
  updatedBy: string | null;
};

/** PUT body and POST /api/settings/geocoder/test body. */
export type GeocoderSettingsInput = { provider: GeocoderProviderId; url?: string | null };

/** Public Nominatim is fixed server-side; a sent url is never used for it. */
export const NOMINATIM_PUBLIC_URL = "https://nominatim.openstreetmap.org";

// --- 162-02: search (ADDR-V24-02/04/07) ---

/** Map view in EPSG:4326; bbox is [minLon, minLat, maxLon, maxLat]. */
export type GeocodeView = { lon: number; lat: number; zoom: number; bbox: [number, number, number, number] };
export type GeocodeMode = "suggest" | "search";
/** POST /api/geocode/search body (the search text travels in the body, never the URL). */
export type GeocodeSearchRequest = { q: string; mode: GeocodeMode; view: GeocodeView };
export type GeocodeResult = { label: string; lon: number; lat: number; bbox?: [number, number, number, number] };
export type GeocodeResponse = { results: GeocodeResult[]; attribution: string };
/** GET /api/geocode/status (any signed-in user); never carries the URL. */
export type GeocodeStatus = { enabled: boolean; provider: GeocoderProviderId; typeahead: boolean; attribution: string };
/** POST /api/settings/geocoder/test response. */
export type GeocoderTestResult = { ok: boolean; message: string; sample?: string };

export const GEOCODE_ATTRIBUTION = "Search data © OpenStreetMap contributors";
export const GEOCODE_ERROR_CODES = {
  off: "GEOCODE_OFF",
  suggestNotAllowed: "GEOCODE_SUGGEST_NOT_ALLOWED",
  busy: "GEOCODE_BUSY",
  provider: "GEOCODE_PROVIDER_ERROR",
  timeout: "GEOCODE_TIMEOUT",
  invalid: "GEOCODE_INVALID",
} as const;
