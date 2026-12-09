// v2.4 Phase 162 (ADDR-V24-02/04/05/07): address search through the app server.
// Never log the query, the upstream URL or the upstream body (ADDR-V24-07).
// The only log line is `[geocode] <provider> <status|kind> <ms>ms`, on upstream failure.
// Public Nominatim: suggest refused, one process-wide gate (>= 1.1 s between upstream starts),
// 500-entry / 24 h cache looked up BEFORE the gate. Photon: direct, no gate, no cache.
import {
  GEOCODE_ATTRIBUTION,
  type GeocodeResponse,
  type GeocodeResult,
  type GeocodeSearchRequest,
  type GeocodeStatus,
  type GeocoderProviderId,
  type GeocoderSettings,
  type GeocoderTestResult,
} from "@kinetica-bi/shared";
import { getGeocoderConfig } from "../geocoderConfigDb";
import { GeocodeError } from "./errors";
import { createRateGate } from "./rateGate";
import { createTtlLru } from "./ttlLru";
import { fetchJsonCapped } from "./upstream";
import { buildPhotonSearchUrl, buildPhotonStatusUrl, mapPhoton } from "./photon";
import { buildNominatimSearchUrl, dedupeResults, mapNominatim, NOMINATIM_LIMIT } from "./nominatimPublic";

export { GeocodeError } from "./errors";
export type { GeocodeErrorKind } from "./errors";

export type GeocodeServiceDeps = {
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  getConfig?: () => GeocoderSettings;
  log?: (line: string) => void;
};

const CACHE_MAX = 500;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const TEST_QUERY = "New York";

const TEST_MSG = {
  off: "Choose a provider to test.",
  noUrl: "Enter the geocoder URL.",
  nothing: "Connected, but the test search found nothing.",
  timeout: "The geocoder didn't answer within 5 seconds.",
  unreachable: "Couldn't reach the geocoder.",
  busy: "Search is busy, try again in a moment.",
} as const;

const normaliseQ = (q: string) => q.trim().toLowerCase().replace(/\s+/g, " ");

export function createGeocodeService(deps: GeocodeServiceDeps = {}) {
  const now = deps.now ?? Date.now;
  const getConfig = deps.getConfig ?? (() => getGeocoderConfig());
  // Read at call time so a stubbed global fetch applies to an already-built service.
  const fetchImpl: typeof fetch = (input, init) => (deps.fetchImpl ?? globalThis.fetch)(input, init);
  const log = deps.log ?? ((line: string) => console.warn(line));
  const gate = createRateGate({ minIntervalMs: 1100, maxWaitMs: 3000, now, sleep: deps.sleep });
  const cache = createTtlLru<GeocodeResult[]>({ max: CACHE_MAX, ttlMs: CACHE_TTL_MS, now });

  /** Runs one upstream step; on failure logs only provider + status/kind + duration, rethrows a GeocodeError. */
  async function upstream<T>(provider: GeocoderProviderId, fn: () => Promise<T>): Promise<T> {
    const t0 = now();
    try {
      return await fn();
    } catch (e) {
      const err = e instanceof GeocodeError ? e : new GeocodeError("provider");
      log(`[geocode] ${provider} ${err.status ?? err.kind} ${Math.max(0, Math.round(now() - t0))}ms`);
      throw err;
    }
  }

  async function nominatimSearch(q: string, mode: string, view: GeocodeSearchRequest["view"] | null): Promise<GeocodeResult[]> {
    const boxKey = view ? view.bbox.map((n) => n.toFixed(2)).join(",") : "none";
    const key = `${mode}|${normaliseQ(q)}|${boxKey}|${NOMINATIM_LIMIT}`;
    const hit = cache.get(key);
    if (hit) return hit;
    const json = await upstream("nominatim_public", () =>
      gate.run(() => fetchJsonCapped(buildNominatimSearchUrl(q.trim(), view), fetchImpl)),
    );
    const results = dedupeResults(mapNominatim(json));
    cache.set(key, results);
    return results;
  }

  async function photonSearch(base: string, q: string, view: GeocodeSearchRequest["view"] | null, limit?: number) {
    const json = await upstream("photon", () => fetchJsonCapped(buildPhotonSearchUrl(base, q.trim(), view, limit), fetchImpl));
    return dedupeResults(mapPhoton(json));
  }

  return {
    status(): GeocodeStatus {
      const c = getConfig();
      const enabled = c.provider === "nominatim_public" || (c.provider === "photon" && !!c.url);
      // 162-07: only Photon can suggest, and only while "Suggestions while typing" is on.
      const typeahead = c.provider === "photon" && c.suggestions !== false;
      return { enabled, provider: c.provider, typeahead, suggestions: c.suggestions !== false, attribution: GEOCODE_ATTRIBUTION };
    },

    async search(req: GeocodeSearchRequest): Promise<GeocodeResponse> {
      const c = getConfig();
      if (c.provider === "nominatim_public") {
        if (req.mode === "suggest") throw new GeocodeError("suggestNotAllowed");
        return { results: await nominatimSearch(req.q, req.mode, req.view), attribution: GEOCODE_ATTRIBUTION };
      }
      if (c.provider === "photon" && c.url) {
        // 162-07: with suggestions off, Photon is Enter-only like public Nominatim.
        if (req.mode === "suggest" && c.suggestions === false) throw new GeocodeError("suggestNotAllowed");
        return { results: await photonSearch(c.url, req.q, req.view), attribution: GEOCODE_ATTRIBUTION };
      }
      throw new GeocodeError("off");
    },

    /** Tests the given (unsaved) values. Never reads or writes the stored setting. */
    async test(input: { provider: GeocoderProviderId; url: string | null }): Promise<GeocoderTestResult> {
      try {
        let results: GeocodeResult[];
        if (input.provider === "photon") {
          if (!input.url) return { ok: false, message: TEST_MSG.noUrl };
          const base = input.url;
          await upstream("photon", () => fetchJsonCapped(buildPhotonStatusUrl(base), fetchImpl));
          results = await photonSearch(base, TEST_QUERY, null, 1);
        } else if (input.provider === "nominatim_public") {
          results = await nominatimSearch(TEST_QUERY, "search", null);
        } else {
          return { ok: false, message: TEST_MSG.off };
        }
        if (!results.length) return { ok: false, message: TEST_MSG.nothing };
        const sample = results[0].label;
        return { ok: true, message: `Connected. First result: ${sample}`, sample };
      } catch (e) {
        const err = e instanceof GeocodeError ? e : new GeocodeError("provider");
        if (err.kind === "timeout") return { ok: false, message: TEST_MSG.timeout };
        if (err.kind === "busy") return { ok: false, message: TEST_MSG.busy };
        if (err.status !== undefined) return { ok: false, message: `Couldn't reach the geocoder (HTTP ${err.status}).` };
        return { ok: false, message: TEST_MSG.unreachable };
      }
    },
  };
}

export type GeocodeService = ReturnType<typeof createGeocodeService>;

let singleton: GeocodeService | null = null;

/** One service (one gate + one cache) per process. */
export function getGeocodeService(): GeocodeService {
  if (!singleton) singleton = createGeocodeService();
  return singleton;
}

/** Replaces the singleton with a fresh one (fresh gate + cache). Tests only. */
export function resetGeocodeServiceForTests(deps?: GeocodeServiceDeps): void {
  singleton = createGeocodeService(deps);
}
