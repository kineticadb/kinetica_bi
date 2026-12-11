/**
 * Phase 166: runtime per-(map widget, layer) H3 view state. Keeps the previous view on screen while
 * a new one builds, ignores stale answers, and caches every built view by request key for the session.
 */
import { describe, it, expect } from "vitest";
import { useH3LayerStore, h3Slot } from "./h3LayerStore";

const resp = (viewName: string, extra: Partial<{ resolution: number; breaks: number[] }> = {}) => ({
  viewName,
  resolution: extra.resolution ?? 7,
  cellCount: 10,
  min: 1,
  max: 100,
  breaks: extra.breaks ?? [5, 20],
  expiresAt: Date.now() + 300_000,
});

describe("H3ST: h3LayerStore", () => {
  it("H3ST-1: slot id is widget:layer", () => {
    expect(h3Slot(10, 3)).toBe("10:3");
  });

  it("H3ST-2: pending → ready publishes the view, bumps the version and caches by key", () => {
    const s = useH3LayerStore.getState();
    s.markPending("10:3", "k1");
    expect(useH3LayerStore.getState().slots["10:3"]).toMatchObject({ key: "k1", status: "pending", viewName: "" });
    s.setReady("10:3", "k1", resp("v1"));
    const e = useH3LayerStore.getState().slots["10:3"];
    expect(e).toMatchObject({ key: "k1", status: "ready", viewName: "v1", resolution: 7, breaks: [5, 20], version: 1 });
    expect(useH3LayerStore.getState().cache.k1.viewName).toBe("v1");
  });

  it("H3ST-3: a new request keeps the previous view on screen until it is ready", () => {
    const s = useH3LayerStore.getState();
    s.markPending("10:3", "k1");
    s.setReady("10:3", "k1", resp("v1"));
    s.markPending("10:3", "k2");
    expect(useH3LayerStore.getState().slots["10:3"]).toMatchObject({ key: "k2", status: "pending", viewName: "v1", version: 1 });
    s.setError("10:3", "k2", "boom");
    expect(useH3LayerStore.getState().slots["10:3"]).toMatchObject({ status: "error", viewName: "v1", error: "boom" });
  });

  it("H3ST-4: a stale answer (key no longer current) only fills the cache", () => {
    const s = useH3LayerStore.getState();
    s.markPending("10:3", "k1");
    s.markPending("10:3", "k2");
    s.setReady("10:3", "k1", resp("v-old"));
    expect(useH3LayerStore.getState().slots["10:3"]).toMatchObject({ key: "k2", status: "pending", viewName: "" });
    expect(useH3LayerStore.getState().cache.k1.viewName).toBe("v-old");
  });

  it("H3ST-5: clearWidget drops only that map's slots", () => {
    const s = useH3LayerStore.getState();
    s.markPending("10:3", "k1");
    s.markPending("11:3", "k1");
    s.clearWidget(10);
    expect(Object.keys(useH3LayerStore.getState().slots)).toEqual(["11:3"]);
  });
});
