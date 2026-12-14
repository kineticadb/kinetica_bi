/**
 * Phase 170 (GOTO-V25-02/04): read typed coordinates.
 *
 * Accepts decimal degrees (`40.7128, -74.0060`, `40.7128 -74.0060`), hemisphere letters
 * (`40.7128 N 74.0060 W`, `N40.7128 W74.0060`), degrees-minutes(-seconds) (`40°42'46"N 74°0'22"W`,
 * `40°42.5'N`) and the map's cursor readout (`Lat 40.71280 · Lon -74.00600`).
 *
 * Axis: N/S letters mean latitude, E/W longitude; `lat` / `lon` labels are honoured; otherwise
 * LATITUDE FIRST (the order the cursor readout shows and people paste).
 *
 * Returns null when the text does not look like coordinates at all (an address or a place name),
 * so the address search box can send it to the geocoder instead.
 */
export type CoordParse = { ok: true; lat: number; lon: number } | { ok: false; error: string };

export const COORD_HINT = "Couldn't read that as coordinates. Try 40.7128, -74.0060";

type Axis = "lat" | "lon";
type Part = { value: number; axis: Axis | null };

const LABEL_RE = /\b(latitude|longitude|lat|lon|lng|long)\b\s*:?/gi;
// Only digits, signs, separators, degree/minute/second marks and hemisphere letters remain.
const ALLOWED_RE = /^[\s\d.,;:+\-−°º'"′″’”·/NSEWnsew]+$/;

function fixed5(n: number): string {
  const s = n.toFixed(5);
  return s === "-0.00000" ? "0.00000" : s;
}

/** "40.71280, -74.00600" — latitude first, 5 decimals (~1 m). */
export function formatCoordLabel(lat: number, lon: number): string {
  return `${fixed5(lat)}, ${fixed5(lon)}`;
}

/** One coordinate: optional sign, up to three numbers (deg, min, sec) and an optional hemisphere. */
function readPart(raw: string): Part | null {
  let s = raw.trim();
  if (!s) return null;
  let hemi: string | null = null;
  const lead = s.match(/^([NSEW])\s*/i);
  if (lead) {
    hemi = lead[1].toUpperCase();
    s = s.slice(lead[0].length);
  }
  const trail = s.match(/\s*([NSEW])$/i);
  if (trail) {
    if (hemi) return null;
    hemi = trail[1].toUpperCase();
    s = s.slice(0, s.length - trail[0].length);
  }
  if (/[NSEW]/i.test(s)) return null;
  const nums = s.match(/[+-]?\d+(?:\.\d+)?/g);
  if (!nums || nums.length > 3) return null;
  // Nothing but numbers, marks and spaces may be left.
  if (s.replace(/[+-]?\d+(?:\.\d+)?/g, "").replace(/[\s°º'"′″’”]/g, "") !== "") return null;
  const [d, m = "0", sec = "0"] = nums;
  const deg = Number(d);
  const min = Number(m);
  const secs = Number(sec);
  if (nums.length > 1 && (!Number.isInteger(Math.abs(deg)) || min >= 60 || min < 0)) return null;
  if (nums.length > 2 && (!Number.isInteger(min) || secs >= 60 || secs < 0)) return null;
  const negative = d.startsWith("-") || hemi === "S" || hemi === "W";
  if (d.startsWith("-") && (hemi === "S" || hemi === "W")) return null;
  const value = (Math.abs(deg) + min / 60 + secs / 3600) * (negative ? -1 : 1);
  const axis: Axis | null = hemi === null ? null : hemi === "N" || hemi === "S" ? "lat" : "lon";
  return { value, axis };
}

/** Split into exactly two coordinate strings, or null. */
function splitTwo(s: string): [string, string] | null {
  const bySep = s.split(/[,;·/]/).map((x) => x.trim()).filter(Boolean);
  if (bySep.length === 2) return [bySep[0], bySep[1]];
  if (bySep.length > 2) return null;
  // No separator: hemisphere letters mark the parts. A letter after digits ends part 1
  // ("40 42 46 N 74 0 22 W", "74.0060W 40.7128N"); otherwise letters lead each part ("N40 W74").
  const letters = [...s.matchAll(/[NSEW]/gi)].map((m) => m.index ?? 0);
  if (letters.length >= 1 && letters.length <= 2) {
    const i = letters[0];
    if (/\d/.test(s.slice(0, i))) {
      const rest = s.slice(i + 1);
      return /\d/.test(rest) ? [s.slice(0, i + 1), rest] : null;
    }
    if (letters.length === 2) return [s.slice(0, letters[1]), s.slice(letters[1])];
    // One leading letter: "N40.7 -74.0".
    const m = s.match(/^([NSEW]\s*[+-]?[\d.]+[°º]?)\s+(.+)$/i);
    return m ? [m[1], m[2]] : null;
  }
  if (letters.length > 2) return null;
  // Plain numbers: two tokens ("40.7128 -74.0060"), or two degree groups ("40°42'46\" -74°0'22\"").
  const tokens = s.split(/\s+/);
  if (tokens.length === 2) return [tokens[0], tokens[1]];
  const marked = s.match(/^(.*?["″”])\s+([+-]?\d.*)$/) ?? s.match(/^(.*?['′’])\s+([+-]?\d.*)$/);
  return marked ? [marked[1], marked[2]] : null;
}

export function parseCoordinates(text: string): CoordParse | null {
  const original = text.trim();
  if (!original) return null;
  // Labels: remember which came first, then drop them.
  const labels = [...original.matchAll(LABEL_RE)].map((m) => (m[1].toLowerCase().startsWith("lat") ? "lat" : "lon"));
  const s = original.replace(LABEL_RE, " ").replace(/−/g, "-").replace(/\s+/g, " ").trim();
  if (!ALLOWED_RE.test(s) || !/\d/.test(s)) return null;
  const pair = splitTwo(s);
  if (!pair) return { ok: false, error: COORD_HINT };
  const a = readPart(pair[0]);
  const b = readPart(pair[1]);
  if (!a || !b) return { ok: false, error: COORD_HINT };

  let lat: number;
  let lon: number;
  if (a.axis && b.axis) {
    if (a.axis === b.axis) return { ok: false, error: "Enter one latitude (N/S) and one longitude (E/W)" };
    [lat, lon] = a.axis === "lat" ? [a.value, b.value] : [b.value, a.value];
  } else if (a.axis || b.axis) {
    const known = a.axis ? a : b;
    const other = a.axis ? b : a;
    [lat, lon] = known.axis === "lat" ? [known.value, other.value] : [other.value, known.value];
  } else if (labels.length === 2 && labels[0] === "lon" && labels[1] === "lat") {
    [lat, lon] = [b.value, a.value];
  } else {
    [lat, lon] = [a.value, b.value];
  }
  if (!(lat >= -90 && lat <= 90)) return { ok: false, error: "Latitude must be between -90 and 90 (latitude goes first)" };
  if (!(lon >= -180 && lon <= 180)) return { ok: false, error: "Longitude must be between -180 and 180" };
  return { ok: true, lat, lon };
}
