// Phase 164 (CURSOR-01): the cursor coordinate readout text. Real ol/proj, no mocks.
import { describe, it, expect } from "vitest";
import { fromLonLat } from "ol/proj";
import { formatCursorCoords } from "./cursorCoords";

describe("formatCursorCoords (164)", () => {
  it("CC-1: latitude first, then longitude, 5 decimals, from the map's EPSG:3857 coordinate", () => {
    expect(formatCursorCoords(fromLonLat([-73.9855, 40.758]))).toBe("Lat 40.75800 · Lon -73.98550");
    expect(formatCursorCoords(fromLonLat([151.2093, -33.8688]))).toBe("Lat -33.86880 · Lon 151.20930");
  });

  it("CC-2: a coordinate on a wrapped world copy reads as the real longitude", () => {
    const [x, y] = fromLonLat([-73.9855, 40.758]);
    const worldWidth = 2 * 20037508.342789244;
    expect(formatCursorCoords([x + worldWidth, y])).toBe("Lat 40.75800 · Lon -73.98550");
    expect(formatCursorCoords([x - 2 * worldWidth, y])).toBe("Lat 40.75800 · Lon -73.98550");
  });

  it("CC-3: never shows a negative zero", () => {
    expect(formatCursorCoords(fromLonLat([0, 0]))).toBe("Lat 0.00000 · Lon 0.00000");
    expect(formatCursorCoords(fromLonLat([-0.000001, -0.000001]))).toBe("Lat 0.00000 · Lon 0.00000");
  });
});
