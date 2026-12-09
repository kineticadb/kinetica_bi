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
