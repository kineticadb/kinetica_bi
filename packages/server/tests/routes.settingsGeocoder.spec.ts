/**
 * routes.settingsGeocoder.spec.ts — Phase 162 Plan 01 (ADDR-V24-05)
 *
 * GET/PUT /api/settings/geocoder, guarded by settings:manage.
 * Do NOT assert a fixed total server pass-count (SET-BASED TD-V16-TEST-ISOLATION gate).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { buildTestApp } from "./helpers/app";
import { createAdminSession } from "./helpers/db";
import { sessionFor, makeRole } from "./helpers/aiRouteKit";
import { db } from "../src/db";

const ADMIN_USERNAME = () => process.env.APP_ADMIN_USERNAME || "admin";
const URL_PATH = "/api/settings/geocoder";

const readRow = () =>
  db.prepare("SELECT provider, url, updated_at, updated_by FROM geocoder_config WHERE id = 1").get();

beforeEach(() => {
  vi.stubEnv("AUTH_MODE", "password");
  db.exec("DELETE FROM sessions");
  db.exec("DELETE FROM user_roles");
  db.exec("DELETE FROM role_permissions WHERE role_id IN (SELECT id FROM roles WHERE built_in = 0)");
  db.exec("DELETE FROM roles WHERE built_in = 0");
  db.exec("UPDATE geocoder_config SET provider='off', url=NULL, updated_at=NULL, updated_by=NULL, suggestions=1 WHERE id=1");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("settings geocoder routes", () => {
  it("GEOSET-5: GET without a session is 401", async () => {
    const app = await buildTestApp();
    const res = await app.get(URL_PATH);
    expect(res.status).toBe(401);
  });

  it("GEOSET-6: an analyst gets 403 PERMISSION_DENIED on GET and PUT", async () => {
    const app = await buildTestApp();
    const { cookie } = sessionFor("geo_analyst");
    const g = await app.get(URL_PATH).set("Cookie", cookie);
    expect(g.status).toBe(403);
    expect(g.body).toMatchObject({ code: "PERMISSION_DENIED", permission: "settings:manage" });
    const p = await app.put(URL_PATH).set("Cookie", cookie).send({ provider: "off" });
    expect(p.status).toBe(403);
    expect(p.body).toMatchObject({ code: "PERMISSION_DENIED", permission: "settings:manage" });
  });

  it("a custom role holding only settings:manage can GET (the permission opens it, not the admin role)", async () => {
    const app = await buildTestApp();
    const role = makeRole("geo_settings_only", ["settings:manage"]);
    const { cookie } = sessionFor("geo_settings_user", [role]);
    const res = await app.get(URL_PATH).set("Cookie", cookie);
    expect(res.status).toBe(200);
    expect(res.body.provider).toBe("off");
  });

  it("GEOSET-7: admin GET returns the default off settings", async () => {
    const app = await buildTestApp();
    const { cookie } = createAdminSession();
    const res = await app.get(URL_PATH).set("Cookie", cookie);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ provider: "off", url: null, suggestions: true, updatedAt: null, updatedBy: null });
  });

  it("GEOSET-8: admin PUT saves the normalised URL and a following GET returns it", async () => {
    const app = await buildTestApp();
    const { cookie } = createAdminSession();
    const put = await app.put(URL_PATH).set("Cookie", cookie).send({ provider: "photon", url: "http://localhost:2322/" });
    expect(put.status).toBe(200);
    expect(put.body.provider).toBe("photon");
    expect(put.body.url).toBe("http://localhost:2322");
    const get = await app.get(URL_PATH).set("Cookie", cookie);
    expect(get.status).toBe(200);
    expect(get.body.provider).toBe("photon");
    expect(get.body.url).toBe("http://localhost:2322");
    expect(get.body.updatedBy).toBe(ADMIN_USERNAME());
    expect(typeof get.body.updatedAt).toBe("string");
  });

  it("GEOSET-9: admin PUT with an invalid body is 400 GEOCODER_SETTINGS_INVALID and leaves the row unchanged", async () => {
    const app = await buildTestApp();
    const { cookie } = createAdminSession();
    const before = readRow();
    const cases: Array<[unknown, string | null]> = [
      [{ provider: "google" }, null],
      [{ provider: "photon" }, "Enter the geocoder URL."],
      [{ provider: "photon", url: "javascript:alert(1)" }, "The URL must start with http:// or https://."],
    ];
    for (const [body, msg] of cases) {
      const res = await app.put(URL_PATH).set("Cookie", cookie).send(body as object);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("GEOCODER_SETTINGS_INVALID");
      expect(typeof res.body.error).toBe("string");
      if (msg) expect(res.body.error).toBe(msg);
    }
    expect(readRow()).toEqual(before);
  });

  it("GEOSUG-3: admin PUT turns suggestions off and GET returns it; a non-boolean is 400", async () => {
    const app = await buildTestApp();
    const { cookie } = createAdminSession();
    const put = await app.put(URL_PATH).set("Cookie", cookie).send({ provider: "photon", url: "http://localhost:2322", suggestions: false });
    expect(put.status).toBe(200);
    expect(put.body.suggestions).toBe(false);
    const get = await app.get(URL_PATH).set("Cookie", cookie);
    expect(get.body.suggestions).toBe(false);
    const bad = await app.put(URL_PATH).set("Cookie", cookie).send({ provider: "photon", url: "http://localhost:2322", suggestions: "yes" });
    expect(bad.status).toBe(400);
    expect(bad.body).toEqual({ error: "Suggestions while typing must be on or off.", code: "GEOCODER_SETTINGS_INVALID" });
    expect((await app.get(URL_PATH).set("Cookie", cookie)).body.suggestions).toBe(false);
  });
});
