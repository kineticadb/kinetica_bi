/**
 * lib.geocoderConfigDb.spec.ts — Phase 162 Plan 01 (ADDR-V24-05)
 *
 * The geocoder_config singleton (address search provider + URL) and its input parser.
 * No CHECK on provider in SQL: unknown provider strings read back as "off".
 */
import { describe, it, expect, afterAll } from "vitest";
import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDb } from "../src/db";
import {
  getGeocoderConfig,
  parseGeocoderSettingsInput,
  saveGeocoderConfig,
  GEOCODER_URL_MAX,
} from "../src/lib/geocoderConfigDb";

const tmpFiles: string[] = [];
const mkTempDbPath = (): string => {
  const p = path.join(os.tmpdir(), `kbi-geocfg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.db`);
  tmpFiles.push(p);
  return p;
};
afterAll(() => {
  for (const p of tmpFiles) {
    for (const f of [p, `${p}-wal`, `${p}-shm`]) {
      try {
        fs.unlinkSync(f);
      } catch {
        /* ignore */
      }
    }
  }
});

const errOf = (body: unknown): string | null => {
  const r = parseGeocoderSettingsInput(body);
  return r.ok ? null : r.error;
};

describe("geocoder_config storage", () => {
  it("GEOSET-1: a fresh DB has one off row; a second boot on the same file keeps one row and the saved value", () => {
    const mem = createDb(":memory:");
    const rows = mem.prepare("SELECT id, provider, url FROM geocoder_config").all();
    expect(rows).toEqual([{ id: 1, provider: "off", url: null }]);

    const p = mkTempDbPath();
    const first = createDb(p);
    saveGeocoderConfig({ provider: "photon", url: "http://localhost:2322" }, "alice", first);
    first.close();
    const second = createDb(p);
    const count = (second.prepare("SELECT COUNT(*) AS c FROM geocoder_config").get() as { c: number }).c;
    expect(count).toBe(1);
    const cfg = getGeocoderConfig(second);
    expect(cfg.provider).toBe("photon");
    expect(cfg.url).toBe("http://localhost:2322");
    second.close();
  });

  it("GEOSET-2: parseGeocoderSettingsInput trims, validates the URL rules and is strict", () => {
    const ok = parseGeocoderSettingsInput({ provider: "photon", url: " http://localhost:2322/ " });
    expect(ok).toEqual({ ok: true, value: { provider: "photon", url: "http://localhost:2322" } });

    expect(errOf({ provider: "photon" })).toBe("Enter the geocoder URL.");
    expect(errOf({ provider: "photon", url: "   " })).toBe("Enter the geocoder URL.");
    expect(errOf({ provider: "photon", url: "ftp://x" })).toBe("The URL must start with http:// or https://.");
    expect(errOf({ provider: "photon", url: "javascript:alert(1)" })).toBe(
      "The URL must start with http:// or https://."
    );
    expect(errOf({ provider: "photon", url: "http://u:p@h:2322" })).toBe(
      "The URL must not contain a user name or password."
    );
    expect(errOf({ provider: "photon", url: "http://h/?a=1" })).toBe("The URL must not contain a query or #fragment.");
    expect(errOf({ provider: "photon", url: "http://h/#x" })).toBe("The URL must not contain a query or #fragment.");
    const long = "http://h/" + "a".repeat(GEOCODER_URL_MAX + 1 - "http://h/".length);
    expect(long.length).toBe(501);
    expect(errOf({ provider: "photon", url: long })).toBe("The URL is too long (max 500 characters).");

    expect(errOf({ provider: "google" })).not.toBeNull();
    expect(parseGeocoderSettingsInput({ provider: "nominatim_public", url: "" })).toEqual({
      ok: true,
      value: { provider: "nominatim_public", url: null },
    });
    expect(parseGeocoderSettingsInput({ provider: "off" })).toEqual({ ok: true, value: { provider: "off", url: null } });
    expect(errOf({ provider: "off", extra: 1 })).not.toBeNull();
    expect(errOf(null)).not.toBeNull();
  });

  it("GEOSET-3: saveGeocoderConfig stores provider, url, updated_by, updated_at; off with url null keeps the url", () => {
    const x = createDb(":memory:");
    const saved = saveGeocoderConfig({ provider: "photon", url: "http://localhost:2322" }, "bob", x);
    expect(saved.provider).toBe("photon");
    expect(saved.url).toBe("http://localhost:2322");
    expect(saved.updatedBy).toBe("bob");
    expect(typeof saved.updatedAt).toBe("string");

    const off = saveGeocoderConfig({ provider: "off", url: null }, "carol", x);
    expect(off.provider).toBe("off");
    expect(off.url).toBe("http://localhost:2322");
    expect(off.updatedBy).toBe("carol");
    expect(getGeocoderConfig(x)).toEqual(off);
  });

  it("GEOSET-4: an unknown provider string in the row reads back as off", () => {
    const x = createDb(":memory:");
    x.prepare("UPDATE geocoder_config SET provider = 'mapbox_paid', url = 'http://x' WHERE id = 1").run();
    const cfg = getGeocoderConfig(x);
    expect(cfg.provider).toBe("off");
    expect(cfg.url).toBe("http://x");
  });
});

describe("suggestions while typing (162-07, operator review 162-3b)", () => {
  it("GEOSUG-1: a fresh DB has suggestions ON; an existing pre-162-07 row is migrated with suggestions ON", () => {
    const mem = createDb(":memory:");
    expect(getGeocoderConfig(mem).suggestions).toBe(true);

    // A DB created before 162-07: geocoder_config without the column, a saved photon row.
    const p = mkTempDbPath();
    const old = new Database(p);
    old.exec(`CREATE TABLE geocoder_config (
      id INTEGER PRIMARY KEY CHECK (id = 1), provider TEXT NOT NULL DEFAULT 'off', url TEXT, updated_at TEXT, updated_by TEXT
    )`);
    old.exec("INSERT INTO geocoder_config (id, provider, url, updated_by) VALUES (1, 'photon', 'http://localhost:2322', 'alice')");
    old.close();
    const migrated = createDb(p);
    const cols = (migrated.prepare("PRAGMA table_info(geocoder_config)").all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toContain("suggestions");
    const cfg = getGeocoderConfig(migrated);
    expect(cfg).toMatchObject({ provider: "photon", url: "http://localhost:2322", updatedBy: "alice", suggestions: true });
    migrated.close();
    // A second boot is a no-op.
    const again = createDb(p);
    expect(getGeocoderConfig(again).suggestions).toBe(true);
    again.close();
  });

  it("GEOSUG-2: the input takes a boolean only; save stores it; a save without it keeps the stored value", () => {
    expect(parseGeocoderSettingsInput({ provider: "photon", url: "http://h:2322", suggestions: false })).toEqual({
      ok: true,
      value: { provider: "photon", url: "http://h:2322", suggestions: false },
    });
    for (const bad of ["no", 0, 1, null, "false"]) {
      expect(errOf({ provider: "photon", url: "http://h:2322", suggestions: bad })).toBe(
        "Suggestions while typing must be on or off.",
      );
    }
    const x = createDb(":memory:");
    expect(saveGeocoderConfig({ provider: "photon", url: "http://h:2322", suggestions: false }, "bob", x).suggestions).toBe(false);
    expect(saveGeocoderConfig({ provider: "photon", url: null }, "bob", x).suggestions).toBe(false);
    expect(saveGeocoderConfig({ provider: "photon", url: null, suggestions: true }, "bob", x).suggestions).toBe(true);
  });
});
