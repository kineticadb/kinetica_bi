import { describe, it, expect } from "vitest";
import {
  aiCbNumericRanges, aiCbCategories, aiCbTooFewReason, aiCbMethodProblem, aiCbIsIntegerType,
  AI_CB_UNAVAILABLE_REASON, AI_CB_NO_PORT_REASON, AI_CB_NEEDS_TABLE_REASON,
} from "./aiClassBreaks";

describe("aiClassBreaks", () => {
  it("CBK-1: quantile parity with the designer", () => {
    const base = { method: "quantile" as const, count: 5, stats: { min: 0, max: 100, mean: 50, stddev: 20 }, quantileBoundaries: [20, 40, 60, 80] };
    expect(aiCbNumericRanges({ ...base, integer: true })).toEqual([
      { min: 0, max: 20 }, { min: 20, max: 40 }, { min: 40, max: 60 }, { min: 60, max: 80 }, { min: 80, max: 101 }]);
    expect(aiCbNumericRanges({ ...base, integer: false }).slice(-1)[0]).toEqual({ min: 80, max: 100.01 });
  });
  it("CBK-2: equal interval", () => {
    expect(aiCbNumericRanges({ method: "equal", count: 5, stats: { min: 0, max: 10, mean: 5, stddev: 3 }, integer: false })).toEqual([
      { min: 0, max: 2 }, { min: 2, max: 4 }, { min: 4, max: 6 }, { min: 6, max: 8 }, { min: 8, max: 10.01 }]);
  });
  it("CBK-3: stddev", () => {
    expect(aiCbNumericRanges({ method: "stddev", count: 4, stats: { min: 0, max: 100, mean: 50, stddev: 10 }, integer: true })).toEqual([
      { min: 0, max: 40 }, { min: 40, max: 50 }, { min: 50, max: 60 }, { min: 60, max: 101 }]);
  });
  it("CBK-4: sanitises skewed boundaries", () => {
    expect(aiCbNumericRanges({ method: "quantile", count: 5, stats: { min: 0, max: 5, mean: 1, stddev: 2 }, quantileBoundaries: [0, 0, 0, 5], integer: true }))
      .toEqual([{ min: 0, max: 5 }, { min: 5, max: 6 }]);
    expect(aiCbNumericRanges({ method: "stddev", count: 5, stats: { min: 0, max: 100, mean: 50, stddev: 1e6 }, integer: true })).toHaveLength(1);
  });
  it("CBK-5: degenerate input", () => {
    const r = aiCbNumericRanges({ method: "equal", count: 5, stats: { min: 7, max: 7, mean: 7, stddev: 0 }, integer: true });
    expect(r.length).toBeLessThanOrEqual(1);
    const big = aiCbNumericRanges({ method: "equal", count: 4, stats: { min: 0, max: 1e12, mean: 5e11, stddev: 1 }, integer: false });
    for (const x of [...r, ...big]) {
      expect(x.min).toBeLessThan(x.max);
      expect(String(x.min)).not.toContain("e");
      expect(String(x.max)).not.toContain("e");
    }
    expect(aiCbNumericRanges({ method: "equal", count: 4, stats: { min: NaN, max: 1, mean: 0, stddev: 0 }, integer: true })).toEqual([]);
  });
  it("CBK-6: categories", () => {
    expect(aiCbCategories(["Cash", "Credit", "", "Cash", "a,b", "<other>", null, 3], 5)).toEqual(["Cash", "Credit", "3"]);
    expect(aiCbCategories(Array.from({ length: 12 }, (_, i) => `v${i}`), 5)).toHaveLength(5);
  });
  it("CBK-7: fixed texts", () => {
    expect(aiCbTooFewReason("fare_amount")).toBe("column fare_amount has too few distinct values for classes; use another column or a point layer");
    expect(aiCbMethodProblem("payment_type", "quantile", "char16")).toBe("Column 'payment_type' is text; quantile needs a numeric column. Use method top_values.");
    expect(aiCbMethodProblem("fare_amount", "quantile", "double")).toBeUndefined();
    expect(aiCbMethodProblem("payment_type", "top_values", "char16")).toBeUndefined();
    for (const s of [AI_CB_UNAVAILABLE_REASON, AI_CB_NO_PORT_REASON, AI_CB_NEEDS_TABLE_REASON]) expect(s).not.toMatch(/\d/);
  });
  it("CBK-8: integer types", () => {
    for (const t of ["bigint", "int16", undefined]) expect(aiCbIsIntegerType(t)).toBe(true);
    for (const t of ["double", "decimal(10,2)"]) expect(aiCbIsIntegerType(t)).toBe(false);
  });
});
