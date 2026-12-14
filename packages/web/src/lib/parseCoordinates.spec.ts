/** Phase 170 (GOTO-V25-02/04): reading typed coordinates. */
import { describe, it, expect } from "vitest";
import { parseCoordinates, formatCoordLabel } from "./parseCoordinates";

const ok = (text: string) => {
  const r = parseCoordinates(text);
  if (!r || !r.ok) throw new Error(`expected ok for ${JSON.stringify(text)}: ${JSON.stringify(r)}`);
  return [Number(r.lat.toFixed(6)), Number(r.lon.toFixed(6))];
};

describe("PC-1 decimal, latitude first", () => {
  it.each([
    ["40.7128, -74.0060"],
    ["40.7128 -74.0060"],
    ["40.7128,-74.0060"],
    ["  40.7128 ;  -74.0060 "],
    ["40.7128° -74.0060°"],
    ["+40.7128, -74.006"],
  ])("%s", (t) => {
    expect(ok(t)).toEqual([40.7128, -74.006]);
  });
});

describe("PC-2 hemisphere letters decide the axis and the sign", () => {
  it.each([
    ["40.7128 N 74.0060 W"],
    ["40.7128° N, 74.0060° W"],
    ["N40.7128 W74.0060"],
    ["74.0060W 40.7128N"],
    ["74.0060 w, 40.7128 n"],
  ])("%s", (t) => {
    expect(ok(t)).toEqual([40.7128, -74.006]);
  });
  it("south / east", () => {
    expect(ok("33.8688 S, 151.2093 E")).toEqual([-33.8688, 151.2093]);
  });
});

describe("PC-3 degrees, minutes, seconds", () => {
  it.each([
    [`40°42'46"N 74°0'22"W`],
    [`40°42′46″N, 74°0′22″W`],
    [`40° 42' 46" N 74° 0' 22" W`],
  ])("%s", (t) => {
    const [lat, lon] = ok(t);
    expect(lat).toBeCloseTo(40 + 42 / 60 + 46 / 3600, 6);
    expect(lon).toBeCloseTo(-(74 + 0 / 60 + 22 / 3600), 6);
  });
  it("degrees + decimal minutes", () => {
    const [lat, lon] = ok(`40°42.5'N 74°0.5'W`);
    expect(lat).toBeCloseTo(40 + 42.5 / 60, 6);
    expect(lon).toBeCloseTo(-(74 + 0.5 / 60), 6);
  });
});

describe("PC-4 the cursor readout pastes back", () => {
  it("Lat … · Lon …", () => {
    expect(ok("Lat 40.71280 · Lon -74.00600")).toEqual([40.7128, -74.006]);
  });
  it("labels in the other order are honoured", () => {
    expect(ok("lon -74.006, lat 40.7128")).toEqual([40.7128, -74.006]);
  });
});

describe("PC-5 errors and non-coordinates", () => {
  it("out of range -> a message naming the axis", () => {
    const r = parseCoordinates("-74.0060, 40.7128 ") as { ok: false; error: string };
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/Latitude must be between -90 and 90/);
    const r2 = parseCoordinates("40, 200") as { ok: false; error: string };
    expect(r2.error).toMatch(/Longitude must be between -180 and 180/);
  });
  it("one number, two latitudes, bad minutes -> a message", () => {
    expect(parseCoordinates("40.7")).toMatchObject({ ok: false });
    expect(parseCoordinates("40 N 41 S")).toMatchObject({ ok: false });
    expect(parseCoordinates(`40°75'N 74°W`)).toMatchObject({ ok: false });
  });
  it("addresses and place names are not coordinates (null)", () => {
    expect(parseCoordinates("")).toBeNull();
    expect(parseCoordinates("350 5th Ave")).toBeNull();
    expect(parseCoordinates("Empire State Building")).toBeNull();
    expect(parseCoordinates("10 Downing St, London")).toBeNull();
  });
});

describe("PC-6 label", () => {
  it("5 decimals, latitude first, no negative zero", () => {
    expect(formatCoordLabel(40.7128, -74.006)).toBe("40.71280, -74.00600");
    expect(formatCoordLabel(-0.000001, 0)).toBe("0.00000, 0.00000");
  });
});
