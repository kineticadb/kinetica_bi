/**
 * lib.geocodeProviders.spec.ts — Phase 162 Plan 02 (ADDR-V24-02, ADDR-V24-04)
 *
 * Photon + public Nominatim adapters: response mappers (recorded fixtures from 162-RESEARCH
 * "API Shapes"), URL builders (view bias), exact-duplicate removal. No network.
 */
import { describe, it, expect } from "vitest";
import {
  buildPhotonSearchUrl,
  buildPhotonStatusUrl,
  mapPhoton,
  PHOTON_LIMIT,
} from "../src/lib/geocode/photon";
import {
  buildNominatimSearchUrl,
  dedupeResults,
  mapNominatim,
  NOMINATIM_LIMIT,
} from "../src/lib/geocode/nominatimPublic";

// Recorded local Photon response (/api?q=Times+Square&limit=1&lat=40.758&lon=-73.9855&zoom=14).
const PHOTON_TIMES_SQUARE = {
  type: "FeatureCollection",
  features: [
    {
      type: "Feature",
      properties: {
        osm_type: "W", osm_id: 657134182, osm_key: "landuse", osm_value: "commercial", type: "locality",
        name: "Times Square", district: "Manhattan", city: "New York", country: "United States", countrycode: "US",
        extent: [-73.9906088, 40.762204, -73.9819367, 40.7536202],
      },
      geometry: { type: "Point", coordinates: [-73.9862656, 40.756984] },
    },
  ],
};

const photonFeature = (properties: Record<string, unknown>, coordinates: unknown[]) => ({
  type: "Feature",
  properties,
  geometry: { type: "Point", coordinates },
});

// Recorded public Nominatim response (2026-12-08, "350 5th Ave, New York").
const NOMINATIM_EMPIRE = [
  {
    place_id: 360449892,
    licence: "Data © OpenStreetMap contributors, ODbL 1.0. http://osm.org/copyright",
    osm_type: "way", osm_id: 34633854, lat: "40.7484421", lon: "-73.9856589",
    category: "office", type: "yes", place_rank: 30, importance: 0.58, addresstype: "office",
    name: "Empire State Building",
    display_name:
      "Empire State Building, 350, 5th Avenue, Koreatown, Manhattan Community Board 5, Manhattan, New York County, New York, 10118, United States",
    boundingbox: ["40.7479255", "40.7489585", "-73.9865012", "-73.9848166"],
  },
];

const VIEW = { lon: -73.98551, lat: 40.758, zoom: 14.6, bbox: [-74.05, 40.68, -73.9, 40.82] as [number, number, number, number] };

describe("geocode provider adapters", () => {
  it("GEOPROV-1: mapPhoton maps the Times Square feature (no state) and converts extent to [minLon,minLat,maxLon,maxLat]", () => {
    const rs = mapPhoton(PHOTON_TIMES_SQUARE);
    expect(rs).toEqual([
      {
        label: "Times Square, Manhattan", name: "Times Square", type: "Commercial area", shortAddress: "Manhattan",
        lon: -73.9862656, lat: 40.756984, bbox: [-73.9906088, 40.7536202, -73.9819367, 40.762204],
      },
    ]);
    const b = rs[0].bbox!;
    expect(b[1]).toBeLessThan(b[3]);
    expect(b[0]).toBeLessThan(b[2]);
  });

  it("GEOPROV-2: mapPhoton builds the full label, omits bbox for points, does not repeat a name equal to the street, drops non-numeric coordinates", () => {
    const rs = mapPhoton({
      type: "FeatureCollection",
      features: [
        photonFeature(
          { name: "Empire State Building", housenumber: "350", street: "5th Avenue", district: "Manhattan", state: "New York", postcode: "10118" },
          [-73.9856589, 40.7484421],
        ),
        photonFeature({ name: "5th Avenue", street: "5th Avenue", district: "Manhattan", state: "New York" }, [-73.98, 40.75]),
        photonFeature({ name: "Bad point", district: "Manhattan" }, ["x", "y"]),
      ],
    });
    expect(rs).toHaveLength(2);
    expect(rs[0].label).toBe("Empire State Building, 350 5th Avenue, Manhattan, New York, 10118");
    expect(rs[0]).not.toHaveProperty("bbox");
    expect(rs[1].label).toBe("5th Avenue, Manhattan, New York");
    expect(rs.some((r) => r.label.startsWith("Bad point"))).toBe(false);
  });

  it("GEOPROV-3: mapNominatim parses string lat/lon/boundingbox, drops bad rows, tolerates non-array input", () => {
    const rs = mapNominatim([...NOMINATIM_EMPIRE, { lat: "abc", lon: "-73.9", display_name: "Broken" }]);
    expect(rs).toEqual([
      {
        label: NOMINATIM_EMPIRE[0].display_name,
        name: "Empire State Building",
        type: "Office",
        lon: -73.9856589,
        lat: 40.7484421,
        bbox: [-73.9865012, 40.7479255, -73.9848166, 40.7489585],
      },
    ]);
    expect(typeof rs[0].lon).toBe("number");
    expect(mapNominatim({ error: "nope" })).toEqual([]);
    expect(mapNominatim(null)).toEqual([]);
  });

  it("GEOPROV-4: dedupeResults drops exact duplicates only (same label within 1e-4 degrees)", () => {
    const a = { label: "WBLS-FM, 350 5th Avenue", lon: -73.9857, lat: 40.74843 };
    const out = dedupeResults([
      a,
      { label: a.label, lon: a.lon + 0.00005, lat: a.lat - 0.00005 }, // duplicate
      { label: a.label, lon: a.lon + 0.01, lat: a.lat }, // same label, elsewhere
      { label: "WHTZ-FM, 350 5th Avenue", lon: a.lon, lat: a.lat }, // other label, same point
    ]);
    expect(out).toHaveLength(3);
    expect(out[0]).toBe(a);
    expect(out[1].lon).toBeCloseTo(a.lon + 0.01, 6);
    expect(out[2].label).toBe("WHTZ-FM, 350 5th Avenue");
  });

  it("GEOPROV-5: buildPhotonSearchUrl sends q, limit 6, lang en and the view bias (zoom rounded, clamped), never bbox", () => {
    const u = buildPhotonSearchUrl("http://localhost:2322/", "350 5th", VIEW);
    expect(u.origin + u.pathname).toBe("http://localhost:2322/api");
    expect(PHOTON_LIMIT).toBe(6);
    const p = u.searchParams;
    expect(p.get("q")).toBe("350 5th");
    expect(p.get("limit")).toBe("6");
    expect(p.get("lang")).toBe("en");
    expect(p.get("lat")).toBe("40.75800");
    expect(p.get("lon")).toBe("-73.98551");
    expect(p.get("zoom")).toBe("15");
    expect(p.has("bbox")).toBe(false);
    expect(buildPhotonSearchUrl("http://localhost:2322", "x", { ...VIEW, zoom: 25 }).searchParams.get("zoom")).toBe("18");
    expect(buildPhotonSearchUrl("http://localhost:2322", "x", { ...VIEW, zoom: -3 }).searchParams.get("zoom")).toBe("0");
    expect(buildPhotonStatusUrl("http://localhost:2322/").toString()).toBe("http://localhost:2322/status");
  });

  it("GEOPROV-6: buildNominatimSearchUrl uses the fixed public URL, jsonv2, limit 5, viewbox minLon,maxLat,maxLon,minLat, bounded 0, no email", () => {
    const u = buildNominatimSearchUrl("Times Square", VIEW);
    expect(u.origin + u.pathname).toBe("https://nominatim.openstreetmap.org/search");
    expect(NOMINATIM_LIMIT).toBe(5);
    const p = u.searchParams;
    expect(p.get("q")).toBe("Times Square");
    expect(p.get("format")).toBe("jsonv2");
    expect(p.get("limit")).toBe("5");
    expect(p.get("viewbox")).toBe("-74.05,40.82,-73.9,40.68");
    expect(p.get("bounded")).toBe("0");
    expect(p.has("email")).toBe(false);
  });
});
