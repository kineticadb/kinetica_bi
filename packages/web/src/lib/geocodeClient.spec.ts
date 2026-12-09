/**
 * Phase 162 (ADDR-V24-02): client helpers for the map address search box.
 */
import { describe, it, expect } from "vitest";
import {
  GEOCODE_MIN_CHARS,
  GEOCODE_DEBOUNCE_MS,
  NARROW_MAP_PX,
  NO_RESULTS_MESSAGE,
  normalizeQuery,
  shouldSuggest,
  createLatestOnly,
  geocodeErrorMessage,
} from "./geocodeClient";
import { GeocodeRequestError } from "../api/client";

describe("geocodeClient (ADDR-V24-02)", () => {
  it("GEOCLI-1: normalizeQuery trims and collapses spaces; shouldSuggest needs type-ahead and 3+ chars", () => {
    expect(GEOCODE_MIN_CHARS).toBe(3);
    expect(GEOCODE_DEBOUNCE_MS).toBe(250);
    expect(NARROW_MAP_PX).toBe(420);
    expect(NO_RESULTS_MESSAGE).toBe("No places found.");
    expect(normalizeQuery("  350   5th ")).toBe("350 5th");
    expect(shouldSuggest("Ti", true)).toBe(false);
    expect(shouldSuggest(" Ti  ", true)).toBe(false);
    expect(shouldSuggest("Tim", true)).toBe(true);
    expect(shouldSuggest("Times", false)).toBe(false);
  });

  it("GEOCLI-2: createLatestOnly aborts the older request and only the newest seq is latest", () => {
    const latest = createLatestOnly();
    const first = latest.next();
    expect(first.signal.aborted).toBe(false);
    expect(latest.isLatest(first.seq)).toBe(true);
    const second = latest.next();
    expect(first.signal.aborted).toBe(true);
    expect(second.signal.aborted).toBe(false);
    expect(latest.isLatest(first.seq)).toBe(false);
    expect(latest.isLatest(second.seq)).toBe(true);
    latest.abort();
    expect(second.signal.aborted).toBe(true);
  });

  it("GEOCLI-3: geocodeErrorMessage maps abort/busy/off/other", () => {
    expect(geocodeErrorMessage(new DOMException("aborted", "AbortError"))).toBeNull();
    expect(geocodeErrorMessage(new GeocodeRequestError("busy", 429, "GEOCODE_BUSY"))).toBe(
      "Search is busy, try again in a moment.",
    );
    expect(geocodeErrorMessage(new GeocodeRequestError("off", 409, "GEOCODE_OFF"))).toBe(
      "Address search is not set up.",
    );
    expect(geocodeErrorMessage(new GeocodeRequestError("x", 502, "GEOCODE_PROVIDER_ERROR"))).toBe(
      "Address search is unavailable right now.",
    );
    expect(geocodeErrorMessage(new Error("boom"))).toBe("Address search is unavailable right now.");
  });
});
