/**
 * lib.geocodeService.spec.ts — Phase 162 Plan 02 (ADDR-V24-02, -04, -05, -07)
 *
 * createGeocodeService with an injected fetchImpl, clock and config. No network.
 */
import { describe, it, expect, vi } from "vitest";
import { GEOCODE_ATTRIBUTION, type GeocoderSettings, type GeocodeView } from "@kinetica-bi/shared";
import { createGeocodeService, GeocodeError } from "../src/lib/geocode/geocodeService";
import { getGeocoderConfig } from "../src/lib/geocoderConfigDb";

const PHOTON_FC = {
  type: "FeatureCollection",
  features: [
    {
      type: "Feature",
      properties: { name: "Times Square", district: "Manhattan", city: "New York", extent: [-73.9906088, 40.762204, -73.9819367, 40.7536202] },
      geometry: { type: "Point", coordinates: [-73.9862656, 40.756984] },
    },
  ],
};
const NOMINATIM_ROWS = [
  {
    lat: "40.7484421", lon: "-73.9856589", display_name: "Empire State Building, 350, 5th Avenue, Manhattan, New York, 10118, United States",
    boundingbox: ["40.7479255", "40.7489585", "-73.9865012", "-73.9848166"],
  },
];

const VIEW: GeocodeView = { lon: -73.9855, lat: 40.758, zoom: 14, bbox: [-74.05, 40.68, -73.9, 40.82] };

const cfg = (provider: GeocoderSettings["provider"], url: string | null = null, suggestions = true) => (): GeocoderSettings => ({
  provider, url, suggestions, updatedAt: null, updatedBy: null,
});

const okJson = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

function fakeClock() {
  const clock = { t: 5_000_000 };
  const slept: number[] = [];
  return {
    clock, slept,
    now: () => clock.t,
    sleep: async (ms: number) => { clock.t += ms; slept.push(ms); },
  };
}

const expectGeoError = async (p: Promise<unknown>, kind: string, status?: number) => {
  const err = await p.then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(GeocodeError);
  expect((err as GeocodeError).kind).toBe(kind);
  if (status !== undefined) expect((err as GeocodeError).status).toBe(status);
};

describe("geocode service", () => {
  it("GEOSVC-1: status() reports enabled/typeahead per provider, the attribution, and never the URL", () => {
    const st = (c: () => GeocoderSettings) => createGeocodeService({ getConfig: c, log: () => {} }).status();
    expect(st(cfg("off"))).toMatchObject({ enabled: false, typeahead: false, provider: "off" });
    expect(st(cfg("photon", "http://localhost:2322"))).toMatchObject({ enabled: true, typeahead: true, provider: "photon" });
    expect(st(cfg("photon", null))).toMatchObject({ enabled: false });
    expect(st(cfg("nominatim_public"))).toMatchObject({ enabled: true, typeahead: false, provider: "nominatim_public" });
    const s = st(cfg("photon", "http://localhost:2322"));
    expect(s.attribution).toBe(GEOCODE_ATTRIBUTION);
    expect(s).not.toHaveProperty("url");
    expect(JSON.stringify(s)).not.toContain("2322");
  });

  it("GEOSVC-2: photon search fetches the Photon URL with the generic User-Agent, no redirects and a timeout signal", async () => {
    const fetchImpl = vi.fn(async () => okJson(PHOTON_FC));
    const svc = createGeocodeService({ fetchImpl: fetchImpl as unknown as typeof fetch, getConfig: cfg("photon", "http://localhost:2322"), log: () => {} });
    const res = await svc.search({ q: "Times Sq", mode: "suggest", view: VIEW });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [URL, RequestInit];
    expect(String(url).startsWith("http://localhost:2322/api?")).toBe(true);
    expect(new URL(String(url)).searchParams.get("q")).toBe("Times Sq");
    expect((init.headers as Record<string, string>)["User-Agent"]).toBe("KineticaBI (address search)");
    expect(init.redirect).toBe("error");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(res.attribution).toBe(GEOCODE_ATTRIBUTION);
    expect(res.results).toEqual([
      {
        label: "Times Square, Manhattan", name: "Times Square", shortAddress: "Manhattan",
        lon: -73.9862656, lat: 40.756984, bbox: [-73.9906088, 40.7536202, -73.9819367, 40.762204],
      },
    ]);
  });

  it("GEOSVC-3: public Nominatim refuses suggest, caches identical searches (no gate slot) and spaces different ones >= 1100 ms", async () => {
    const c = fakeClock();
    const starts: number[] = [];
    const fetchImpl = vi.fn(async () => { starts.push(c.clock.t); return okJson(NOMINATIM_ROWS); });
    const svc = createGeocodeService({
      fetchImpl: fetchImpl as unknown as typeof fetch, now: c.now, sleep: c.sleep, getConfig: cfg("nominatim_public"), log: () => {},
    });
    await expectGeoError(svc.search({ q: "Times Square", mode: "suggest", view: VIEW }), "suggestNotAllowed");
    expect(fetchImpl).not.toHaveBeenCalled();

    const a = await svc.search({ q: "Empire State Building", mode: "search", view: VIEW });
    const b = await svc.search({
      q: "  empire   STATE building ", mode: "search",
      view: { ...VIEW, bbox: [-74.0501, 40.6799, -73.9004, 40.8203] },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(b).toEqual(a);
    expect(c.slept).toEqual([]);
    const url = String((fetchImpl.mock.calls[0] as unknown as [URL])[0]);
    expect(url.startsWith("https://nominatim.openstreetmap.org/search?")).toBe(true);
    expect(url).not.toContain("email");

    await svc.search({ q: "Times Square", mode: "search", view: VIEW });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(starts[1] - starts[0]).toBeGreaterThanOrEqual(1100);
  });

  it("GEOSVC-4: upstream failures become provider/timeout errors", async () => {
    const run = (impl: () => Promise<Response>) =>
      createGeocodeService({
        fetchImpl: vi.fn(impl) as unknown as typeof fetch, getConfig: cfg("photon", "http://localhost:2322"), log: () => {},
      }).search({ q: "Times Sq", mode: "suggest", view: VIEW });
    await expectGeoError(run(async () => new Response("oops", { status: 500 })), "provider", 500);
    await expectGeoError(run(async () => new Response("{not json", { status: 200 })), "provider");
    await expectGeoError(run(async () => new Response("x".repeat(1_000_001), { status: 200 })), "provider");
    await expectGeoError(run(async () => { throw new DOMException("The operation timed out.", "TimeoutError"); }), "timeout");
    await expectGeoError(run(async () => { throw new TypeError("fetch failed: redirect mode is set to error"); }), "provider");
  });

  it("GEOSVC-5: provider off refuses the search", async () => {
    const fetchImpl = vi.fn();
    const svc = createGeocodeService({ fetchImpl: fetchImpl as unknown as typeof fetch, getConfig: cfg("off"), log: () => {} });
    await expectGeoError(svc.search({ q: "Times Square", mode: "search", view: VIEW }), "off");
    await expectGeoError(
      createGeocodeService({ fetchImpl: fetchImpl as unknown as typeof fetch, getConfig: cfg("photon", null), log: () => {} })
        .search({ q: "Times Square", mode: "search", view: VIEW }),
      "off",
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("GEOSVC-6: test() checks unsaved values with clear messages and never writes the DB", async () => {
    const before = getGeocoderConfig();
    const svcWith = (impl: (u: URL) => Promise<Response>, extra: Record<string, unknown> = {}) =>
      createGeocodeService({ fetchImpl: vi.fn(impl) as unknown as typeof fetch, getConfig: cfg("off"), log: () => {}, ...extra });
    const photon = { provider: "photon" as const, url: "http://localhost:2322" };

    const okSvc = svcWith(async (u) =>
      String(u).endsWith("/status") ? okJson({ status: "Ok", import_date: "2026-12-08" }) : okJson(PHOTON_FC),
    );
    expect(await okSvc.test(photon)).toEqual({
      ok: true, message: "Connected. First result: Times Square, Manhattan", sample: "Times Square, Manhattan",
    });

    expect(await svcWith(async () => new Response("down", { status: 503 })).test(photon)).toEqual({
      ok: false, message: "Couldn't reach the geocoder (HTTP 503).",
    });
    expect(
      await svcWith(async () => { throw new DOMException("timed out", "TimeoutError"); }).test(photon),
    ).toEqual({ ok: false, message: "The geocoder didn't answer within 5 seconds." });
    expect(
      await svcWith(async (u) =>
        String(u).endsWith("/status") ? okJson({ status: "Ok" }) : okJson({ type: "FeatureCollection", features: [] }),
      ).test(photon),
    ).toEqual({ ok: false, message: "Connected, but the test search found nothing." });

    // Public Nominatim: one "New York" search through the same gate and cache as searches.
    const c = fakeClock();
    const urls: string[] = [];
    const starts: number[] = [];
    const nomSvc = svcWith(async (u) => { urls.push(String(u)); starts.push(c.clock.t); return okJson(NOMINATIM_ROWS); }, {
      now: c.now, sleep: c.sleep, getConfig: cfg("nominatim_public"),
    });
    const r1 = await nomSvc.test({ provider: "nominatim_public", url: null });
    expect(r1.ok).toBe(true);
    expect(r1.message.startsWith("Connected. First result: Empire State Building")).toBe(true);
    expect(urls).toHaveLength(1);
    expect(new URL(urls[0]).searchParams.get("q")).toBe("New York");
    expect(urls[0].startsWith("https://nominatim.openstreetmap.org/search?")).toBe(true);
    // A search right after the test waits for the gate slot.
    await nomSvc.search({ q: "Times Square", mode: "search", view: VIEW });
    expect(urls).toHaveLength(2);
    expect(starts[1] - starts[0]).toBeGreaterThanOrEqual(1100);
    // Testing again is a cache hit: no upstream call.
    expect((await nomSvc.test({ provider: "nominatim_public", url: null })).ok).toBe(true);
    expect(urls).toHaveLength(2);

    expect(getGeocoderConfig()).toEqual(before);
  });

  it("GEOSUG-4: Photon with suggestions off: status says no type-ahead; suggest is refused without an upstream call; Enter search works", async () => {
    const fetchImpl = vi.fn(async () => okJson(PHOTON_FC));
    const svc = createGeocodeService({
      fetchImpl: fetchImpl as unknown as typeof fetch, getConfig: cfg("photon", "http://localhost:2322", false), log: () => {},
    });
    const st = svc.status();
    expect(st).toMatchObject({ enabled: true, provider: "photon", typeahead: false, suggestions: false });
    expect(JSON.stringify(st)).not.toContain("2322");
    await expectGeoError(svc.search({ q: "Times Sq", mode: "suggest", view: VIEW }), "suggestNotAllowed");
    expect(fetchImpl).not.toHaveBeenCalled();
    const r = await svc.search({ q: "Times Sq", mode: "search", view: VIEW });
    expect(r.results).toHaveLength(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    // Suggestions on (the default) keeps type-ahead.
    const on = createGeocodeService({ getConfig: cfg("photon", "http://localhost:2322", true), log: () => {} }).status();
    expect(on).toMatchObject({ typeahead: true, suggestions: true });
  });
});
