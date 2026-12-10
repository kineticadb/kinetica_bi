/**
 * lib.geocodeRows.spec.ts — Phase 162 Plan 07 (operator review 162-9, ADDR-V24-02)
 *
 * Two-line result rows: each result carries `name` (line 1), and `type` + `shortAddress`
 * (line 2, "Type · short address"). `label` (the full text) is unchanged.
 * Fixtures are RECORDED responses (tests/fixtures/geocode):
 * - photon-times-sq.json / photon-empire-sta.json: local Photon 1.3.0, biased to Midtown
 *   (lat 40.758, lon -73.9855, zoom 14), limit 6, 2026-12-09.
 * - nominatim-times-square.json: public Nominatim, format jsonv2, addressdetails=1, 2026-12-09.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { mapPhoton } from "../src/lib/geocode/photon";
import { buildNominatimSearchUrl, mapNominatim } from "../src/lib/geocode/nominatimPublic";

const FX = path.join(__dirname, "fixtures/geocode");
const load = (f: string): unknown => JSON.parse(fs.readFileSync(path.join(FX, f), "utf8"));

const line2 = (r: { type?: string; shortAddress?: string }) => [r.type, r.shortAddress].filter(Boolean).join(" · ");

describe("geocode two-line rows", () => {
  it("GEOROW-1: Photon 'Times Sq' rows get a name, a human type and a short address; every line 2 differs", () => {
    const rs = mapPhoton(load("photon-times-sq.json"));
    expect(rs).toHaveLength(6);
    expect(rs.map((r) => r.name)).toEqual([
      "Times Square–42nd Street",
      "Times Square–42nd Street",
      "Times Square",
      "Times Square",
      "Times Square",
      "Times Square Red Steps",
    ]);
    expect(rs.map(line2)).toEqual([
      "Station · 7th Avenue, Times Square, 10018",
      "Station · 7th Avenue, Garment District, 10018",
      "Commercial area · Manhattan",
      "Square · Manhattan, 10036",
      "Pedestrian street · Manhattan, 10036",
      "Steps · Manhattan, 10036",
    ]);
    // Same name -> the line 2s tell them apart.
    const keys = rs.map((r) => `${r.name}|${line2(r)}`);
    expect(new Set(keys).size).toBe(rs.length);
    // The full label is kept (hover title and box text after picking).
    expect(rs[2].label).toBe("Times Square, Manhattan");
  });

  it("GEOROW-2: Photon 'Empire Sta' rows: shops, an office, a restaurant; no state or country in line 2", () => {
    const rs = mapPhoton(load("photon-empire-sta.json"));
    expect(rs.map((r) => r.name)).toEqual([
      "Empire State Gifts & Luggage",
      "Empire State Building",
      "Empire State Driving School",
      "Empire State of Wine",
      "EMPIRE",
      "Empire Steak House",
    ]);
    expect(rs.map(line2)).toEqual([
      "Shop · 22 West 34th Street, Manhattan, 10001",
      "Office · 350 5th Avenue, Manhattan, 10118",
      "Driving school · 226 West 61st Street, Manhattan, 10069",
      "Shop · 61 West 23rd Street, Manhattan, 10010",
      "Lincoln Tunnel, Manhattan, 10199",
      "Restaurant · 237 West 54th Street, Manhattan, 10019",
    ]);
    for (const r of rs) {
      expect(r.shortAddress).not.toMatch(/\bNY\b|New York|United States/);
    }
    expect(rs[1].label).toBe("Empire State Building, 350 5th Avenue, Manhattan, NY, 10118");
  });

  it("GEOROW-3: a Photon house with no name uses its street address as the name, not repeated in line 2", () => {
    const rs = mapPhoton({
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: {
            osm_key: "place", osm_value: "house", type: "house", housenumber: "350", street: "5th Avenue",
            district: "Manhattan", locality: "Koreatown", city: "New York", state: "NY", postcode: "10118",
          },
          geometry: { type: "Point", coordinates: [-73.98599, 40.74885] },
        },
      ],
    });
    expect(rs[0].name).toBe("350 5th Avenue");
    expect(rs[0].type).toBe("Address");
    expect(rs[0].shortAddress).toBe("Manhattan, 10118");
  });

  it("GEOROW-4: Nominatim 'Times Square' (addressdetails) drops Community Board, county, state and country; every line 2 differs", () => {
    const rs = mapNominatim(load("nominatim-times-square.json"));
    expect(rs).toHaveLength(4);
    expect(rs.map((r) => r.name)).toEqual(["Times Square", "Times Square", "Times Square", "Times Square"]);
    expect(rs.map(line2)).toEqual([
      "Pedestrian street · Manhattan, 10036",
      "Square · Manhattan, 10036",
      "Station · West 42nd Street, Manhattan, 10110",
      "Artwork · Manhattan, 10036",
    ]);
    expect(new Set(rs.map(line2)).size).toBe(4);
    for (const r of rs) {
      expect(line2(r)).not.toMatch(/Community Board|County|United States/);
      // label stays the full display_name
      expect(r.label).toMatch(/Manhattan Community Board 5/);
    }
  });

  it("GEOROW-5: Nominatim without addressdetails still gets a name from the label and no line 2 parts it can't know", () => {
    const rs = mapNominatim([
      {
        lat: "40.7484421", lon: "-73.9856589", category: "office", type: "yes", addresstype: "office",
        display_name: "Empire State Building, 350, 5th Avenue, Koreatown, Manhattan, New York, 10118, United States",
      },
    ]);
    expect(rs[0].name).toBe("Empire State Building");
    expect(rs[0].type).toBe("Office");
    expect(rs[0].shortAddress).toBeUndefined();
  });

  it("GEOROW-6: the public Nominatim URL asks for structured address parts (addressdetails=1)", () => {
    const u = buildNominatimSearchUrl("Times Square", null);
    expect(u.searchParams.get("addressdetails")).toBe("1");
  });
});
