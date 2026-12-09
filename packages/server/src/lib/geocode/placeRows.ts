// v2.4 Phase 162-07 (operator review 162-9): two-line result rows for both providers.
// Line 1 = `name`; line 2 = "type · shortAddress". `label` (full text) is built by each adapter
// as before. The short address is at most street, locality and postcode: never county, state,
// country, or Nominatim's "Community Board" neighbourhoods.
import type { GeocodeResult } from "@kinetica-bi/shared";

/** OSM value -> words. Checked before the key defaults below. Unknown values get no type. */
const VALUE_WORDS: Record<string, string> = {
  // transport
  station: "Station",
  stop: "Station",
  halt: "Station",
  train_station: "Station",
  subway_entrance: "Subway entrance",
  tram_stop: "Tram stop",
  bus_stop: "Bus stop",
  bus_station: "Bus station",
  ferry_terminal: "Ferry terminal",
  aerodrome: "Airport",
  // streets and squares
  square: "Square",
  pedestrian: "Pedestrian street",
  steps: "Steps",
  footway: "Footpath",
  path: "Path",
  cycleway: "Cycle path",
  motorway: "Highway",
  trunk: "Street",
  primary: "Street",
  secondary: "Street",
  tertiary: "Street",
  residential: "Street",
  unclassified: "Street",
  living_street: "Street",
  service: "Street",
  // areas
  commercial: "Commercial area",
  retail: "Retail area",
  industrial: "Industrial area",
  park: "Park",
  garden: "Garden",
  playground: "Playground",
  stadium: "Stadium",
  // places
  city: "City",
  town: "Town",
  village: "Village",
  hamlet: "Hamlet",
  suburb: "Neighbourhood",
  neighbourhood: "Neighbourhood",
  quarter: "Neighbourhood",
  borough: "Borough",
  county: "County",
  state: "State",
  island: "Island",
  house: "Address",
  // amenities / tourism / misc
  cafe: "Cafe",
  restaurant: "Restaurant",
  fast_food: "Fast food",
  bar: "Bar",
  pub: "Pub",
  bank: "Bank",
  pharmacy: "Pharmacy",
  hospital: "Hospital",
  clinic: "Clinic",
  school: "School",
  university: "University",
  college: "College",
  library: "Library",
  parking: "Parking",
  fuel: "Fuel station",
  place_of_worship: "Place of worship",
  theatre: "Theatre",
  cinema: "Cinema",
  marketplace: "Market",
  driving_school: "Driving school",
  post_office: "Post office",
  police: "Police",
  fire_station: "Fire station",
  hotel: "Hotel",
  museum: "Museum",
  attraction: "Attraction",
  viewpoint: "Viewpoint",
  artwork: "Artwork",
  gallery: "Gallery",
  zoo: "Zoo",
  tower: "Tower",
  bridge: "Bridge",
};

/** Key defaults when the value is unknown or a bare "yes" (e.g. office=yes, building=yes). */
const KEY_WORDS: Record<string, string> = {
  shop: "Shop",
  building: "Building",
  office: "Office",
};

/** Human words for an OSM key/value pair, or undefined (no type is shown). */
export function placeType(key: unknown, value: unknown): string | undefined {
  const k = typeof key === "string" ? key : "";
  const v = typeof value === "string" ? value : "";
  // Shops: "Shop" whatever the value (gift, alcohol, ...).
  if (k === "shop") return KEY_WORDS.shop;
  // A landuse=residential is an area, not a street.
  if (k === "landuse" && v === "residential") return "Residential area";
  if (v && v !== "yes" && VALUE_WORDS[v]) return VALUE_WORDS[v];
  return KEY_WORDS[k];
}

/** Non-empty, trimmed string (numbers allowed, e.g. house numbers), else null. */
export const str = (v: unknown): string | null =>
  typeof v === "string" && v.trim() !== "" ? v.trim() : typeof v === "number" ? String(v) : null;

/** What an adapter knows before the rows are finished. */
export type RowDraft = {
  result: GeocodeResult;
  name: string;
  type?: string;
  street: string | null;
  /** Borough / suburb / city: the usual locality. */
  locality: string | null;
  /** Neighbourhood: used only to tell otherwise identical rows apart. */
  neighbourhood: string | null;
  postcode: string | null;
};

function shortAddressOf(d: RowDraft, locality: string | null): string | undefined {
  const parts = [d.street, locality, d.postcode]
    .filter((s): s is string => !!s && s !== d.name)
    .filter((s, i, a) => a.indexOf(s) === i);
  return parts.length ? parts.join(", ") : undefined;
}

const rowKey = (r: GeocodeResult) => `${r.name}|${r.type ?? ""}|${r.shortAddress ?? ""}`;

/**
 * Adds name/type/shortAddress to each result. Rows that would read the same (same name and
 * line 2) show their neighbourhood instead of the borough/city when it tells them apart.
 */
export function finishRows(drafts: RowDraft[]): GeocodeResult[] {
  const build = (d: RowDraft, locality: string | null): GeocodeResult => {
    const out: GeocodeResult = { ...d.result, name: d.name };
    if (d.type) out.type = d.type;
    const sa = shortAddressOf(d, locality);
    if (sa) out.shortAddress = sa;
    return out;
  };
  const first = drafts.map((d) => build(d, d.locality));
  const counts = new Map<string, number>();
  for (const r of first) counts.set(rowKey(r), (counts.get(rowKey(r)) ?? 0) + 1);
  return first.map((r, i) => {
    const d = drafts[i];
    if ((counts.get(rowKey(r)) ?? 0) < 2 || !d.neighbourhood || d.neighbourhood === d.name) return r;
    return build(d, d.neighbourhood);
  });
}
