/**
 * Phase 162 (ADDR-V24-02): client helpers for the map address search box.
 *
 * Type-ahead (Photon) asks for suggestions after GEOCODE_DEBOUNCE_MS once the trimmed text has
 * GEOCODE_MIN_CHARS characters. Enter-only providers (public Nominatim) never get a request while
 * typing. Every new request aborts the previous one AND bumps a sequence number, because an
 * abort alone does not stop a response that has already arrived (research Pitfall 5).
 */
import { GeocodeRequestError } from "../api/client";

export const GEOCODE_MIN_CHARS = 3;
export const GEOCODE_DEBOUNCE_MS = 250;
/** Maps narrower than this show only a magnifier button (162-05 measures the map). */
export const NARROW_MAP_PX = 420;
export const NO_RESULTS_MESSAGE = "No places found.";

const BUSY_MESSAGE = "Search is busy, try again in a moment.";
const OFF_MESSAGE = "Address search is not set up.";
const UNAVAILABLE_MESSAGE = "Address search is unavailable right now.";

/** Trim and collapse internal whitespace. */
export function normalizeQuery(q: string): string {
  return q.trim().replace(/\s+/g, " ");
}

/** True when a type-ahead provider should be asked for suggestions for this text. */
export function shouldSuggest(q: string, typeahead: boolean): boolean {
  return typeahead && normalizeQuery(q).length >= GEOCODE_MIN_CHARS;
}

/** Latest-only request guard: next() aborts the previous request and returns a new seq + signal. */
export function createLatestOnly(): {
  next(): { seq: number; signal: AbortSignal };
  isLatest(seq: number): boolean;
  abort(): void;
} {
  let seq = 0;
  let controller: AbortController | null = null;
  return {
    next() {
      controller?.abort();
      controller = new AbortController();
      seq += 1;
      return { seq, signal: controller.signal };
    },
    isLatest(s: number) {
      return s === seq;
    },
    abort() {
      controller?.abort();
      controller = null;
      seq += 1;
    },
  };
}

function isAbortError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { name?: unknown }).name === "AbortError"
  );
}

/** User-facing message for a failed search; null means "ignore" (an aborted request). */
export function geocodeErrorMessage(err: unknown): string | null {
  if (isAbortError(err)) return null;
  if (err instanceof GeocodeRequestError) {
    if (err.code === "GEOCODE_BUSY") return BUSY_MESSAGE;
    if (err.code === "GEOCODE_OFF") return OFF_MESSAGE;
  }
  return UNAVAILABLE_MESSAGE;
}
