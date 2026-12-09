/**
 * Phase 162 (ADDR-V24-01): geocode status store — one in-flight fetch shared, refetch after settle.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const fetchGeocodeStatus = vi.fn();
vi.mock("../api/client", () => ({
  fetchGeocodeStatus: (...a: unknown[]) => fetchGeocodeStatus(...a),
}));

import { useGeocodeStatusStore } from "./geocodeStatusStore";

const PHOTON = { enabled: true, provider: "photon", typeahead: true, attribution: "Search data © OpenStreetMap contributors" };

describe("useGeocodeStatusStore (ADDR-V24-01)", () => {
  beforeEach(() => {
    fetchGeocodeStatus.mockReset();
    useGeocodeStatusStore.setState({ status: null });
  });

  it("GEOCLI-4: concurrent loads share one fetch; a later load fetches again; failure -> disabled", async () => {
    let resolve!: (v: unknown) => void;
    fetchGeocodeStatus.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
    const a = useGeocodeStatusStore.getState().load();
    const b = useGeocodeStatusStore.getState().load();
    expect(fetchGeocodeStatus).toHaveBeenCalledTimes(1);
    resolve(PHOTON);
    await Promise.all([a, b]);
    expect(useGeocodeStatusStore.getState().status).toEqual(PHOTON);

    fetchGeocodeStatus.mockResolvedValueOnce({ ...PHOTON, provider: "nominatim_public", typeahead: false });
    await useGeocodeStatusStore.getState().load();
    expect(fetchGeocodeStatus).toHaveBeenCalledTimes(2);
    expect(useGeocodeStatusStore.getState().status?.provider).toBe("nominatim_public");

    fetchGeocodeStatus.mockRejectedValueOnce(new Error("network"));
    await useGeocodeStatusStore.getState().load();
    expect(fetchGeocodeStatus).toHaveBeenCalledTimes(3);
    expect(useGeocodeStatusStore.getState().status).toEqual({
      enabled: false, provider: "off", typeahead: false, suggestions: false, attribution: "",
    });
  });
});
