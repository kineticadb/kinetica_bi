/**
 * Phase 164 (CURSOR-01): the cursor coordinate readout text.
 *
 * The map is EPSG:3857 with world copies (wrapX), so the x of a pointer on a copy is outside the
 * real world; the longitude is wrapped back to -180..180. Latitude first, then longitude (the
 * order people read and paste), 5 decimals (~1 m), never a negative zero.
 */
// Only `transform` from ol/proj, so the renderer spec's proj mock covers this module (as 162 does).
import { transform } from "ol/proj";

function fixed5(n: number): string {
  const s = n.toFixed(5);
  return s === "-0.00000" ? "0.00000" : s;
}

function wrapLon(lon: number): number {
  const w = ((((lon + 180) % 360) + 360) % 360) - 180;
  return w === -180 && lon > 0 ? 180 : w;
}

export function formatCursorCoords(coordinate: number[]): string {
  const [lon, lat] = transform(coordinate, "EPSG:3857", "EPSG:4326");
  return `Lat ${fixed5(lat)} · Lon ${fixed5(wrapLon(lon))}`;
}
