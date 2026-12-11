/**
 * Phase 167: runtime per-(map widget, layer) boundary view state. Keeps the previous view on screen while
 * a new one builds, ignores stale answers, caches every built view by request key for the session.
 */
import { describe, it, expect } from "vitest";
import { useBoundaryLayerStore, boundarySlot } from "./boundaryLayerStore";

const resp = (viewName: string, breaks: number[] = [5, 20]) => ({
  viewName,
  featureCount: 52,
  min: 0,
  max: 100,
  breaks,
  expiresAt: Date.now() + 300_000,
});

describe("BNDST: boundaryLayerStore", () => {
  it("BNDST-1: slot id is widget:layer", () => {
    expect(boundarySlot(10, 3)).toBe("10:3");
  });

  it("BNDST-2: pending → ready publishes the view (value flag from the name), bumps the version, caches", () => {
    const s = useBoundaryLayerStore.getState();
    s.markPending("10:3", "k1");
    expect(useBoundaryLayerStore.getState().slots["10:3"]).toMatchObject({ key: "k1", status: "pending", viewName: "" });
    s.setReady("10:3", "k1", resp("_kbi_bnd_ua_t9_s01234567_v_0badf00d"));
    expect(useBoundaryLayerStore.getState().slots["10:3"]).toMatchObject({
      status: "ready",
      viewName: "_kbi_bnd_ua_t9_s01234567_v_0badf00d",
      hasValue: true,
      breaks: [5, 20],
      featureCount: 52,
      version: 1,
    });
    s.setReady("10:3", "k1", resp("_kbi_bnd_ua_t9_s01234567_o_0badf00d", []));
    expect(useBoundaryLayerStore.getState().slots["10:3"]).toMatchObject({ hasValue: false, version: 2 });
    expect(useBoundaryLayerStore.getState().cache.k1.viewName).toBe("_kbi_bnd_ua_t9_s01234567_o_0badf00d");
  });

  it("BNDST-3: a new request keeps the previous view until ready; errors keep it too", () => {
    const s = useBoundaryLayerStore.getState();
    s.markPending("10:3", "k1");
    s.setReady("10:3", "k1", resp("_kbi_bnd_ua_t9_s01234567_v_00000001"));
    s.markPending("10:3", "k2");
    expect(useBoundaryLayerStore.getState().slots["10:3"]).toMatchObject({ key: "k2", status: "pending", viewName: "_kbi_bnd_ua_t9_s01234567_v_00000001" });
    s.setError("10:3", "k2", "boom");
    expect(useBoundaryLayerStore.getState().slots["10:3"]).toMatchObject({ status: "error", error: "boom", viewName: "_kbi_bnd_ua_t9_s01234567_v_00000001" });
  });

  it("BNDST-4: a stale answer only fills the cache; clearWidget drops that map's slots", () => {
    const s = useBoundaryLayerStore.getState();
    s.markPending("10:3", "k1");
    s.markPending("10:3", "k2");
    s.setReady("10:3", "k1", resp("_kbi_bnd_ua_t9_s01234567_v_00000001"));
    expect(useBoundaryLayerStore.getState().slots["10:3"]).toMatchObject({ key: "k2", status: "pending", viewName: "" });
    expect(useBoundaryLayerStore.getState().cache.k1).toBeDefined();
    s.markPending("11:3", "k3");
    s.clearWidget(10);
    expect(useBoundaryLayerStore.getState().slots["10:3"]).toBeUndefined();
    expect(useBoundaryLayerStore.getState().slots["11:3"]).toBeDefined();
  });
});
