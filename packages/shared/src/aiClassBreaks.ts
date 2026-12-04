// 153: designer class-break maths (CbConfigForm.tsx runAutoSuggest) + AI-only sanitising (AILAYER-V22-02). Pure; values never leave the server/browser.
import { isAiNumericColumnType } from "./aiCatalog";
import { aiColumnTypeWord } from "./aiLayerColumns";

export type AiCbRange = { min: number; max: number };
export const aiCbRound2 = (x: number): number => Math.round(x * 100) / 100;

const INTEGER_TYPES = ["int", "integer", "int8", "int16", "int32", "int64", "long", "smallint", "bigint", "tinyint"];

/** Unknown/missing type -> integer nudge, as in the designer. */
export function aiCbIsIntegerType(t: string | undefined): boolean {
  if (t === undefined || t.trim() === "") return true;
  const base = t.toLowerCase().replace(/\(.*\)\s*$/, "").trim();
  if (INTEGER_TYPES.includes(base)) return true;
  return !(isAiNumericColumnType(t) === true);
}

export function aiCbNumericRanges(input: {
  method: "quantile" | "equal" | "stddev"; count: number;
  stats: { min: number; max: number; mean: number; stddev: number };
  quantileBoundaries?: readonly number[];
  integer: boolean;
}): AiCbRange[] {
  const { method, stats, integer } = input;
  const n = Math.floor(input.count);
  if (![stats.min, stats.max, stats.mean, stats.stddev].every(Number.isFinite) || !(n >= 1)) return [];
  const nudge = integer ? 1 : 0.01;
  const lo = aiCbRound2(stats.min);
  const hi = aiCbRound2(stats.max);
  const top = aiCbRound2(stats.max + nudge);
  let raw: number[] = [];
  if (method === "quantile") {
    raw = [...(input.quantileBoundaries ?? [])];
  } else if (method === "equal") {
    const w = (stats.max - stats.min) / n;
    for (let i = 1; i < n; i++) raw.push(stats.min + i * w);
  } else {
    for (let k = 1; k < n; k++) raw.push(stats.mean + (k - n / 2) * stats.stddev);
  }
  const cuts = [...new Set(raw.filter(Number.isFinite).map(aiCbRound2))]
    .filter((c) => c > lo && c <= hi)
    .sort((a, b) => a - b);
  const edges = [lo, ...cuts, top];
  const out: AiCbRange[] = [];
  for (let i = 0; i < edges.length - 1; i++) {
    const r = { min: edges[i], max: edges[i + 1] };
    if (Number.isFinite(r.min) && Number.isFinite(r.max) && r.min < r.max) out.push(r);
  }
  return out;
}

export function aiCbCategories(values: readonly unknown[], count: number): string[] {
  const out: string[] = [];
  for (const v of values) {
    if (typeof v !== "string" && typeof v !== "number") continue;
    const s = String(v).trim();
    if (s === "" || s.includes(",") || s === "<other>" || out.includes(s)) continue;
    out.push(s);
    if (out.length >= count) break;
  }
  return out;
}

export const AI_CB_UNAVAILABLE_REASON = "class breaks could not be computed right now; try again or use a point layer";
export const AI_CB_NO_PORT_REASON = "class breaks are not available here";
export const AI_CB_NEEDS_TABLE_REASON = "class breaks need a table; pass tableId instead of dynamicViewId";
export const aiCbTooFewReason = (column: string): string =>
  `column ${column} has too few distinct values for classes; use another column or a point layer`;

export function aiCbMethodProblem(column: string, method: string, type: string | undefined): string | undefined {
  if (!["quantile", "equal", "stddev"].includes(method)) return undefined;
  if (isAiNumericColumnType(type) !== false) return undefined;
  return `Column '${column}' is ${aiColumnTypeWord(type)}; ${method} needs a numeric column. Use method top_values.`;
}
