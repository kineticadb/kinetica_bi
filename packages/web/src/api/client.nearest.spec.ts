// Phase 172 (NEAR-V26-02): POST /api/map/nearest client.
import { describe, it, expect, vi, afterEach } from "vitest";
import { mapNearest, type MapNearestRequest } from "./client";

afterEach(() => vi.restoreAllMocks());

const req: MapNearestRequest = {
  layerId: 3,
  tableId: 10,
  viewName: "_kbi_filt_u1_d1_t10_s1",
  spatialMode: "latlon",
  spatialColumns: { lonCol: "lon", latCol: "lat" },
  lon: -73.9855,
  lat: 40.758,
  limit: 10,
};

describe("mapNearest (172)", () => {
  it("NN-CLIENT-1: POSTs the request as JSON with the abort signal and returns { rows, columns }", async () => {
    const answer = { rows: [{ distanceM: 2, lon: -73.98, lat: 40.75, fields: { id: 1 } }], columns: ["id"] };
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify(answer), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    const ac = new AbortController();
    expect(await mapNearest(req, ac.signal)).toEqual(answer);
    const [url, init] = spy.mock.calls[0] as [string, RequestInit];
    expect(String(url)).toMatch(/\/api\/map\/nearest$/);
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual(req);
    expect(init.signal).toBe(ac.signal);
  });

  it("NN-CLIENT-2: a non-OK answer throws with the server's error text", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "The nearest query took too long." }), { status: 504, headers: { "Content-Type": "application/json" } }),
    );
    await expect(mapNearest(req)).rejects.toThrow("The nearest query took too long.");
  });
});
