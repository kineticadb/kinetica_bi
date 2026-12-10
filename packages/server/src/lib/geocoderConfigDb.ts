// v2.4 Phase 162 (ADDR-V24-05): the geocoder_config singleton (address search provider + URL).
// The provider is validated here, not in SQL, so a later provider is a code change only.
import type Database from "better-sqlite3";
import { z } from "zod/v4";
import { GEOCODER_PROVIDERS, type GeocoderProviderId, type GeocoderSettings } from "@kinetica-bi/shared";
import { db as appDb } from "../db";

export const GEOCODER_URL_MAX = 500;

export type GeocoderConfigRow = {
  provider: GeocoderProviderId;
  url: string | null;
  updated_at: string | null;
  updated_by: string | null;
  suggestions: number;
};

/** A parsed PUT/Test body. `suggestions` absent = keep the stored value. */
export type GeocoderInput = { provider: GeocoderProviderId; url: string | null; suggestions?: boolean };

const isProvider = (p: unknown): p is GeocoderProviderId =>
  typeof p === "string" && (GEOCODER_PROVIDERS as readonly string[]).includes(p);

export function getGeocoderConfig(db: Database.Database = appDb): GeocoderSettings {
  const row = db
    .prepare("SELECT provider, url, suggestions, updated_at, updated_by FROM geocoder_config WHERE id = 1")
    .get() as
    | { provider: string; url: string | null; suggestions: number | null; updated_at: string | null; updated_by: string | null }
    | undefined;
  if (!row) return { provider: "off", url: null, suggestions: true, updatedAt: null, updatedBy: null };
  return {
    provider: isProvider(row.provider) ? row.provider : "off",
    url: row.url ?? null,
    suggestions: row.suggestions !== 0,
    updatedAt: row.updated_at ?? null,
    updatedBy: row.updated_by ?? null,
  };
}

const InputSchema = z
  .object({
    provider: z.enum(GEOCODER_PROVIDERS),
    url: z.string().nullable().optional(),
    suggestions: z.boolean().optional(),
  })
  .strict();

const MSG = {
  required: "Enter the geocoder URL.",
  scheme: "The URL must start with http:// or https://.",
  credentials: "The URL must not contain a user name or password.",
  query: "The URL must not contain a query or #fragment.",
  tooLong: `The URL is too long (max ${GEOCODER_URL_MAX} characters).`,
  suggestions: "Suggestions while typing must be on or off.",
} as const;

/** Validates a non-empty, trimmed URL; returns the normalised URL (trailing slashes removed) or an error message. */
function checkUrl(trimmed: string): { ok: true; url: string } | { ok: false; error: string } {
  if (trimmed.length > GEOCODER_URL_MAX) return { ok: false, error: MSG.tooLong };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: MSG.scheme };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return { ok: false, error: MSG.scheme };
  if (parsed.username || parsed.password) return { ok: false, error: MSG.credentials };
  // `new URL` drops an empty "?" / "#"; check the raw text too.
  if (parsed.search || parsed.hash || /[?#]/.test(trimmed)) return { ok: false, error: MSG.query };
  return { ok: true, url: trimmed.replace(/\/+$/, "") };
}

export function parseGeocoderSettingsInput(
  body: unknown,
): { ok: true; value: GeocoderInput } | { ok: false; error: string } {
  const p = InputSchema.safeParse(body);
  if (!p.success) {
    const onSuggestions = p.error.issues.some((i) => i.path[0] === "suggestions");
    return { ok: false, error: onSuggestions ? MSG.suggestions : "Choose a valid address search provider." };
  }
  const { provider, suggestions } = p.data;
  // `suggestions` is only carried when sent (a save without it keeps the stored value).
  const withSug = (v: { provider: GeocoderProviderId; url: string | null }): GeocoderInput =>
    suggestions === undefined ? v : { ...v, suggestions };
  const trimmed = (p.data.url ?? "").trim();
  if (trimmed === "") {
    if (provider === "photon") return { ok: false, error: MSG.required };
    return { ok: true, value: withSug({ provider, url: null }) };
  }
  const checked = checkUrl(trimmed);
  if (!checked.ok) return checked;
  return { ok: true, value: withSug({ provider, url: checked.url }) };
}

/**
 * Saves the setting. A null url keeps the stored one (COALESCE), so switching to "off" or
 * public Nominatim and back to Photon keeps the self-hosted URL. An absent `suggestions` keeps
 * the stored one too.
 */
export function saveGeocoderConfig(
  input: GeocoderInput,
  username: string,
  db: Database.Database = appDb,
): GeocoderSettings {
  const sug = input.suggestions === undefined ? null : input.suggestions ? 1 : 0;
  db.prepare(
    "UPDATE geocoder_config SET provider = ?, url = COALESCE(?, url), suggestions = COALESCE(?, suggestions), updated_at = datetime('now'), updated_by = ? WHERE id = 1",
  ).run(input.provider, input.url, sug, username);
  return getGeocoderConfig(db);
}
