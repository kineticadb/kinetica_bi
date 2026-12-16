// Phase 174 (TPLAY-V26-04): dashboard-wide "a map is still drawing" registry.

import { describe, it, expect } from "vitest";
import { useMapRenderBusyStore, anyMapRenderBusy } from "./mapRenderBusyStore";

describe("mapRenderBusyStore", () => {
  it("MRB-1: starts idle", () => {
    expect(anyMapRenderBusy()).toBe(false);
  });

  it("MRB-2: busy while ANY registered map is loading; idle when all have finished", () => {
    const s = useMapRenderBusyStore.getState();
    s.setBusy(1, true);
    s.setBusy(2, true);
    expect(anyMapRenderBusy()).toBe(true);
    s.setBusy(1, false);
    expect(anyMapRenderBusy()).toBe(true);
    s.setBusy(2, false);
    expect(anyMapRenderBusy()).toBe(false);
  });

  it("MRB-3: clearing an unknown / already-idle map is a no-op (same state object)", () => {
    const before = useMapRenderBusyStore.getState().busy;
    useMapRenderBusyStore.getState().setBusy(9, false);
    expect(useMapRenderBusyStore.getState().busy).toBe(before);
  });

  it("MRB-4: reset clears every map", () => {
    useMapRenderBusyStore.getState().setBusy(3, true);
    useMapRenderBusyStore.getState().reset();
    expect(anyMapRenderBusy()).toBe(false);
  });
});
