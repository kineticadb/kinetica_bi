/**
 * routes.geocode.spec.ts — Phase 162 Plan 02 (ADDR-V24-02, -04, -05, -07)
 *
 * GET /api/geocode/status, POST /api/geocode/search, POST /api/settings/geocoder/test.
 * fetch is stubbed globally (no network); the service singleton gets a fake clock.
 * GEOLOG-1 spies on console.* and proves the search text never reaches a log line.
 * Do NOT assert a fixed total server pass-count (SET-BASED TD-V16-TEST-ISOLATION gate).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { buildTestApp } from "./helpers/app";
import { createAdminSession } from "./helpers/db";
import { sessionFor } from "./helpers/aiRouteKit";
import { db } from "../src/db";
import { saveGeocoderConfig } from "../src/lib/geocoderConfigDb";
import { resetGeocodeServiceForTests } from "../src/lib/geocode/geocodeService";

const PHOTON_FC = {
  type: "FeatureCollection",
  features: [
    {
      type: "Feature",
      properties: { name: "Empire State Building", housenumber: "350", street: "5th Avenue", district: "Manhattan", state: "New York", postcode: "10118" },
      geometry: { type: "Point", coordinates: [-73.9856589, 40.7484421] },
    },
  ],
};
const NOMINATIM_ROWS = [
  { lat: "40.7484421", lon: "-73.9856589", display_name: "Empire State Building, 350, 5th Avenue, Manhattan, New York, 10118, United States" },
];
const VIEW = { lon: -73.9855, lat: 40.758, zoom: 14, bbox: [-74.05, 40.68, -73.9, 40.82] };
const MARKER = "QZX-privacy-marker 350 5th";

const okJson = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

/** Default upstream: Photon /status + /api, public Nominatim /search. */
const defaultUpstream = async (input: unknown): Promise<Response> => {
  const u = String(input);
  if (u.endsWith("/status")) return okJson({ status: "Ok", import_date: "2026-12-08" });
  if (u.startsWith("https://nominatim.openstreetmap.org/search")) return okJson(NOMINATIM_ROWS);
  return okJson(PHOTON_FC);
};

const fakeFetch = vi.fn(defaultUpstream);
const clock = { t: 9_000_000 };

const readRow = () =>
  db.prepare("SELECT provider, url, updated_at, updated_by FROM geocoder_config WHERE id = 1").get();
const setConfig = (provider: "off" | "photon" | "nominatim_public", url: string | null = null) => {
  db.exec("UPDATE geocoder_config SET provider='off', url=NULL, updated_at=NULL, updated_by=NULL, suggestions=1 WHERE id=1");
  saveGeocoderConfig({ provider, url }, "spec");
};

beforeEach(() => {
  vi.stubEnv("AUTH_MODE", "password");
  db.exec("DELETE FROM sessions");
  db.exec("DELETE FROM user_roles");
  db.exec("UPDATE geocoder_config SET provider='off', url=NULL, updated_at=NULL, updated_by=NULL, suggestions=1 WHERE id=1");
  fakeFetch.mockReset();
  fakeFetch.mockImplementation(defaultUpstream);
  vi.stubGlobal("fetch", fakeFetch);
  clock.t = 9_000_000;
  // Fixed clock + instant sleep: gate waits never pass, so a 4th queued call is "busy".
  resetGeocodeServiceForTests({ now: () => clock.t, sleep: async () => {} });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetGeocodeServiceForTests();
});

const SEARCH = "/api/geocode/search";
const TEST = "/api/settings/geocoder/test";

describe("geocode routes", () => {
  it("GEOROUTE-1: status needs a session and never exposes the URL", async () => {
    const app = await buildTestApp();
    expect((await app.get("/api/geocode/status")).status).toBe(401);
    setConfig("photon", "http://localhost:2322");
    const { cookie } = sessionFor("geo_analyst");
    const res = await app.get("/api/geocode/status").set("Cookie", cookie);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      enabled: true, provider: "photon", typeahead: true, suggestions: true, attribution: "Search data © OpenStreetMap contributors",
    });
    expect(res.text).not.toContain("2322");
    expect(res.text).not.toContain("url");
  });

  it("GEOROUTE-2: an analyst searches through Photon; invalid bodies are 400 GEOCODE_INVALID", async () => {
    const app = await buildTestApp();
    setConfig("photon", "http://localhost:2322");
    const { cookie } = sessionFor("geo_analyst");
    const res = await app.post(SEARCH).set("Cookie", cookie).send({ q: "Empire Sta", mode: "suggest", view: VIEW });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      results: [{
        label: "Empire State Building, 350 5th Avenue, Manhattan, New York, 10118",
        name: "Empire State Building",
        shortAddress: "350 5th Avenue, Manhattan, 10118",
        lon: -73.9856589,
        lat: 40.7484421,
      }],
      attribution: "Search data © OpenStreetMap contributors",
    });
    expect(fakeFetch).toHaveBeenCalledTimes(1);

    const bad: unknown[] = [
      { q: "", mode: "search", view: VIEW },
      { q: "   ", mode: "search", view: VIEW },
      { q: "a".repeat(201), mode: "search", view: VIEW },
      { q: "x", mode: "x", view: VIEW },
      { q: "x", mode: "search", view: { ...VIEW, lat: 95 } },
      { q: "x", mode: "search" },
      { q: "x", mode: "search", view: VIEW, extra: 1 },
      { q: "x", mode: "search", view: { ...VIEW, bbox: [1, 2, 3] } },
    ];
    for (const body of bad) {
      const r = await app.post(SEARCH).set("Cookie", cookie).send(body as object);
      expect(r.status).toBe(400);
      expect(r.body).toEqual({ error: "Invalid search.", code: "GEOCODE_INVALID" });
    }
    expect(fakeFetch).toHaveBeenCalledTimes(1);
  });

  it("GEOROUTE-3: suggest refused for public Nominatim, off 409, busy 429 + Retry-After, upstream 500 -> 502, timeout -> 504", async () => {
    const app = await buildTestApp();
    const { cookie } = sessionFor("geo_analyst");
    const post = (body: object) => app.post(SEARCH).set("Cookie", cookie).send(body);

    const off = await post({ q: "Times Square", mode: "search", view: VIEW });
    expect(off.status).toBe(409);
    expect(off.body).toEqual({ error: "Address search is not set up.", code: "GEOCODE_OFF" });

    setConfig("nominatim_public");
    const sug = await post({ q: "Times Square", mode: "suggest", view: VIEW });
    expect(sug.status).toBe(400);
    expect(sug.body.code).toBe("GEOCODE_SUGGEST_NOT_ALLOWED");
    expect(fakeFetch).not.toHaveBeenCalled();

    const all = await Promise.all(["Times Square", "Grand Central", "Rockefeller Center", "Bryant Park"].map(
      (q) => post({ q, mode: "search", view: VIEW }).then((r) => r),
    ));
    const statuses = all.map((r) => r.status).sort();
    expect(statuses).toEqual([200, 200, 200, 429]);
    const busy = all.find((r) => r.status === 429)!;
    expect(busy.body).toEqual({ error: "Search is busy, try again in a moment.", code: "GEOCODE_BUSY" });
    expect(busy.headers["retry-after"]).toBe("2");
    expect(fakeFetch).toHaveBeenCalledTimes(3);

    setConfig("photon", "http://localhost:2322");
    fakeFetch.mockImplementation(async () => new Response("boom", { status: 500 }));
    const e502 = await post({ q: "Times Sq", mode: "suggest", view: VIEW });
    expect(e502.status).toBe(502);
    expect(e502.body).toEqual({ error: "Address search is unavailable right now.", code: "GEOCODE_PROVIDER_ERROR" });

    fakeFetch.mockImplementation(async () => { throw new DOMException("The operation timed out.", "TimeoutError"); });
    const e504 = await post({ q: "Times Sq", mode: "suggest", view: VIEW });
    expect(e504.status).toBe(504);
    expect(e504.body).toEqual({ error: "Address search is unavailable right now.", code: "GEOCODE_TIMEOUT" });
  });

  it("GEOROUTE-4: the settings Test endpoint needs settings:manage, tests unsaved values and saves nothing", async () => {
    const app = await buildTestApp();
    const analyst = sessionFor("geo_analyst").cookie;
    const denied = await app.post(TEST).set("Cookie", analyst).send({ provider: "photon", url: "http://localhost:2322" });
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({ code: "PERMISSION_DENIED", permission: "settings:manage" });

    const { cookie } = createAdminSession();
    const before = readRow();
    const ok = await app.post(TEST).set("Cookie", cookie).send({ provider: "photon", url: "http://localhost:2322/" });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({
      ok: true,
      message: "Connected. First result: Empire State Building, 350 5th Avenue, Manhattan, New York, 10118",
      sample: "Empire State Building, 350 5th Avenue, Manhattan, New York, 10118",
    });
    expect(fakeFetch.mock.calls.map((c) => String(c[0]).split("?")[0])).toEqual([
      "http://localhost:2322/status", "http://localhost:2322/api",
    ]);
    expect(readRow()).toEqual(before);

    const off = await app.post(TEST).set("Cookie", cookie).send({ provider: "off" });
    expect(off.status).toBe(200);
    expect(off.body).toEqual({ ok: false, message: "Choose a provider to test." });

    const invalid = await app.post(TEST).set("Cookie", cookie).send({ provider: "photon", url: "ftp://localhost:2322" });
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe("GEOCODER_SETTINGS_INVALID");
    expect(readRow()).toEqual(before);
  });

  it("GEOLOG-1: no console output contains the search text or the upstream URL on any path", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => {}),
    );
    const app = await buildTestApp();
    const { cookie } = sessionFor("geo_analyst");
    const post = (body: object) => app.post(SEARCH).set("Cookie", cookie).send(body);
    const body = { q: MARKER, mode: "search", view: VIEW };

    setConfig("photon", "http://localhost:2322");
    expect((await post(body)).status).toBe(200);
    fakeFetch.mockImplementation(async () => new Response(`upstream echoes ${MARKER}`, { status: 500 }));
    expect((await post(body)).status).toBe(502);
    fakeFetch.mockImplementation(async () => { throw new DOMException(`timed out q=${MARKER}`, "TimeoutError"); });
    expect((await post(body)).status).toBe(504);
    fakeFetch.mockImplementation(defaultUpstream);

    setConfig("nominatim_public");
    const busy = await Promise.all([1, 2, 3, 4].map((i) => post({ ...body, q: `${MARKER} ${i}` }).then((r) => r)));
    expect(busy.map((r) => r.status)).toContain(429);

    setConfig("off");
    expect((await post(body)).status).toBe(409);
    expect((await post({ ...body, mode: "x" })).status).toBe(400);

    const lines = spies.flatMap((s) => s.mock.calls).map((args) =>
      args.map((a) => {
        let j = "";
        try { j = JSON.stringify(a) ?? ""; } catch { j = ""; }
        return `${String(a)} ${j}`;
      }).join(" "),
    );
    for (const line of lines) {
      expect(line).not.toContain("QZX-privacy-marker");
      expect(line).not.toContain("q=");
    }
    expect(lines.some((l) => l.includes("[geocode]"))).toBe(true);
  });

  it("GEOSUG-5: with suggestions off the status route says so and a suggest request is refused; Enter search still answers", async () => {
    const app = await buildTestApp();
    setConfig("photon", "http://localhost:2322");
    db.exec("UPDATE geocoder_config SET suggestions=0 WHERE id=1");
    const { cookie } = sessionFor("geo_analyst");
    const st = await app.get("/api/geocode/status").set("Cookie", cookie);
    expect(st.body).toMatchObject({ enabled: true, provider: "photon", typeahead: false, suggestions: false });
    expect(st.text).not.toContain("2322");
    const sug = await app.post(SEARCH).set("Cookie", cookie).send({ q: "Empire Sta", mode: "suggest", view: VIEW });
    expect(sug.status).toBe(400);
    expect(sug.body.code).toBe("GEOCODE_SUGGEST_NOT_ALLOWED");
    expect(fakeFetch).not.toHaveBeenCalled();
    const s = await app.post(SEARCH).set("Cookie", cookie).send({ q: "Empire Sta", mode: "search", view: VIEW });
    expect(s.status).toBe(200);
    expect(fakeFetch).toHaveBeenCalledTimes(1);
  });
});
