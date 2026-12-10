/**
 * Phase 162 (ADDR-V24-01): is address search set up? (GET /api/geocode/status)
 *
 * Concurrent load() calls (several maps mounting at once) share ONE in-flight request.
 * Once it settles the next load() fetches again: no long cache, so a provider change on the
 * Settings page shows on the next map mount. A failed fetch reads as "off".
 */
import { create } from "zustand";
import type { GeocodeStatus } from "@kinetica-bi/shared";
import { fetchGeocodeStatus } from "../api/client";

const OFF_STATUS: GeocodeStatus = { enabled: false, provider: "off", typeahead: false, suggestions: false, attribution: "" };

type GeocodeStatusState = {
  status: GeocodeStatus | null;
  load: () => Promise<void>;
};

let inFlight: Promise<void> | null = null;

export const useGeocodeStatusStore = create<GeocodeStatusState>((set) => ({
  status: null,
  load: () => {
    if (inFlight) return inFlight;
    inFlight = (async () => {
      try {
        const status = await fetchGeocodeStatus();
        set({ status });
      } catch {
        set({ status: OFF_STATUS });
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  },
}));
