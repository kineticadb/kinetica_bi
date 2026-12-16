/**
 * Legend text helpers shared by the in-map legend (LayersLegendPanel) and the map export
 * (Phase 173, lib/mapExport), so the exported legend reads exactly like the one on screen.
 */
import type { DashboardLayerDto } from "../api/client";
import type { CbBreak } from "./cbConfig";
import { normalizeAARRGGBB } from "./colorHex";

/**
 * Convert 8-char AARRGGBB to CSS rgba() string for swatch background.
 * Uses normalizeAARRGGBB to handle legacy 6-char values + case normalization.
 */
export function aarrggbbToCssColor(aarrggbb: string): string {
  const norm = normalizeAARRGGBB(aarrggbb, "FF000000");
  const a = parseInt(norm.slice(0, 2), 16) / 255;
  const r = parseInt(norm.slice(2, 4), 16);
  const g = parseInt(norm.slice(4, 6), 16);
  const b = parseInt(norm.slice(6, 8), 16);
  return `rgba(${r},${g},${b},${a.toFixed(2)})`;
}

/**
 * Determine display text for a classbreak row.
 *
 * Precedence:
 *   1. brk.label — explicit operator-set legend label (always wins when non-empty).
 *   1b. <other> sink bucket — render the keyword verbatim regardless of valsType
 *       (numeric <other> carries min/max = 0, which would otherwise read as "0 – 0").
 *   2. Numeric breaks — render the bucket boundaries. Kinetica CB_VALS semantics are
 *      `lo:hi` (lo INCLUSIVE, hi EXCLUSIVE) per cbConfig.ts:27-33. The form allows
 *      either bound to be empty (open-ended bucket — typical for the first/last row):
 *        - both defined  → "min – max"   (en-dash range)
 *        - only min      → "≥ min"       (open-upper — min is inclusive)
 *        - only max      → "< max"       (open-lower — max is exclusive)
 *      The `value` field is unused for numeric breaks (defaults to 0); rendering
 *      String(value) for open-ended buckets was the pre-fix bug that produced
 *      "0" rows for the first and last break.
 *   3. Categorical break — render brk.value verbatim, preserving "<other>" sink
 *      keyword without titlecasing.
 */
export function breakDisplayText(brk: CbBreak): string {
  if (brk.label && brk.label.length > 0) return brk.label;
  // <other> sink bucket — render the keyword verbatim regardless of valsType.
  // Numeric <other> rows carry min/max = 0 (createDefaultBreak default), which would
  // otherwise fall through to the "0 – 0" range branch below (v1.14 Phase 70 follow-up).
  if (brk.value === "<other>") return "<other>";
  const hasMin = typeof brk.min === "number";
  const hasMax = typeof brk.max === "number";
  if (hasMin && hasMax) {
    return `${formatRangeBound(brk.min as number)} – ${formatRangeBound(brk.max as number)}`;
  }
  if (hasMin) {
    return `≥ ${formatRangeBound(brk.min as number)}`;
  }
  if (hasMax) {
    return `< ${formatRangeBound(brk.max as number)}`;
  }
  // Categorical break (or malformed numeric with neither bound): render value verbatim.
  return String(brk.value);
}

/**
 * Format a single numeric range bound for the legend. Integers stay integer-formatted;
 * floats trim to at most 3 decimals (strips trailing zeros). Keeps legend readable
 * when auto-suggest produces high-precision boundaries like 1108667.34375.
 */
function formatRangeBound(n: number): string {
  if (Number.isInteger(n)) return String(n);
  // Round to 3 decimals, then trim trailing zeros (e.g. 1.20000 → "1.2")
  return n.toFixed(3).replace(/\.?0+$/, "");
}

/**
 * Defensive name resolution: DashboardLayerDto has no top-level name field;
 * fall through to config.name (some integrations store it there) then to Layer ID.
 */
export function legendLayerName(layer: DashboardLayerDto): string {
  return (
    (layer as unknown as { name?: string }).name ??
    (layer.config as { name?: string })?.name ??
    `Layer ${layer.id}`
  );
}
