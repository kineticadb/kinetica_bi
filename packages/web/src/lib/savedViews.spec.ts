/** Phase 168 (SVIEW-V25-02/03): saved map views — pure list helpers. */
import { describe, it, expect } from "vitest";
import {
  getSavedViews,
  cleanViewName,
  nextViewName,
  addView,
  renameView,
  deleteView,
  MAX_SAVED_VIEWS,
  MAX_VIEW_NAME,
  type SavedView,
} from "./savedViews";

const v = (id: string, name: string): SavedView => ({ id, name, center: [1, 2], zoom: 10 });

describe("SVIEW-1: getSavedViews reads only well-formed entries", () => {
  it("absent / not an array -> []", () => {
    expect(getSavedViews({})).toEqual([]);
    expect(getSavedViews({ savedViews: "x" })).toEqual([]);
  });
  it("drops malformed rows, keeps good ones in order", () => {
    const good = v("a", "Manhattan");
    const rows = [
      good,
      { id: "b", name: "", center: [1, 2], zoom: 3 },
      { id: "c", name: "Bad centre", center: [1], zoom: 3 },
      { id: "d", name: "Bad zoom", center: [1, 2], zoom: Number.NaN },
      null,
      { id: "e", name: "JFK", center: [5, 6], zoom: 12.5 },
    ];
    expect(getSavedViews({ savedViews: rows })).toEqual([good, { id: "e", name: "JFK", center: [5, 6], zoom: 12.5 }]);
  });
});

describe("SVIEW-2: names", () => {
  it("cleanViewName trims, collapses spaces, refuses blank, caps length", () => {
    expect(cleanViewName("  Lower   Manhattan ")).toBe("Lower Manhattan");
    expect(cleanViewName("   ")).toBeNull();
    expect(cleanViewName("x".repeat(MAX_VIEW_NAME + 5))).toBe("x".repeat(MAX_VIEW_NAME));
  });
  it("nextViewName is 'View N' with the first free N after the count", () => {
    expect(nextViewName([])).toBe("View 1");
    expect(nextViewName([v("a", "A"), v("b", "B")])).toBe("View 3");
    expect(nextViewName([v("a", "View 2"), v("b", "View 3")])).toBe("View 4");
  });
});

describe("SVIEW-3: add / rename / delete", () => {
  it("addView appends with a rounded zoom; refuses a blank name and the 21st view", () => {
    const out = addView([v("a", "A")], { id: "n", name: " New ", center: [10, 20], zoom: 11.123456 });
    expect(out).toEqual([v("a", "A"), { id: "n", name: "New", center: [10, 20], zoom: 11.12 }]);
    expect(addView([], { id: "n", name: " ", center: [0, 0], zoom: 2 })).toBeNull();
    const full = Array.from({ length: MAX_SAVED_VIEWS }, (_, i) => v(String(i), `V${i}`));
    expect(addView(full, { id: "n", name: "One more", center: [0, 0], zoom: 2 })).toBeNull();
  });
  it("renameView changes only that row; blank refused", () => {
    const list = [v("a", "A"), v("b", "B")];
    expect(renameView(list, "b", " Bronx ")).toEqual([v("a", "A"), v("b", "Bronx")]);
    expect(renameView(list, "b", "")).toBeNull();
  });
  it("deleteView removes that row only", () => {
    expect(deleteView([v("a", "A"), v("b", "B")], "a")).toEqual([v("b", "B")]);
  });
});
