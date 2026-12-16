// Phase 174 (TPLAY-V26-04): frame pacing — wait for the filter view to materialize and every busy map
// to finish drawing (10 s cap per frame), then hold.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  waitUntilSettled,
  sleepFor,
  isDashboardFrameSettled,
  FRAME_SETTLE_CAP_MS,
  FRAME_QUIET_MS,
} from "./timelinePlayerPacing";
import { useFilterCombinationStore } from "../store/filterCombinationStore";
import { useMapRenderBusyStore } from "../store/mapRenderBusyStore";
import { useDynamicViewStore } from "../store/dynamicViewStore";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("waitUntilSettled", () => {
  it("TPP-1: the cap is 10 s per frame", () => {
    expect(FRAME_SETTLE_CAP_MS).toBe(10_000);
  });

  it("TPP-2: resolves 'settled' once the condition has held for the quiet window", async () => {
    const ctrl = new AbortController();
    let done: string | null = null;
    void waitUntilSettled(() => true, { signal: ctrl.signal }).then((r) => { done = r; });
    await vi.advanceTimersByTimeAsync(FRAME_QUIET_MS - 60);
    expect(done).toBeNull();
    await vi.advanceTimersByTimeAsync(120);
    expect(done).toBe("settled");
  });

  it("TPP-3: a busy blip inside the quiet window restarts it (late-starting map loads are caught)", async () => {
    const ctrl = new AbortController();
    let ready = true;
    let done: string | null = null;
    void waitUntilSettled(() => ready, { signal: ctrl.signal }).then((r) => { done = r; });
    await vi.advanceTimersByTimeAsync(150);
    ready = false; // a map started loading
    await vi.advanceTimersByTimeAsync(2_000);
    expect(done).toBeNull();
    ready = true;
    await vi.advanceTimersByTimeAsync(FRAME_QUIET_MS - 60);
    expect(done).toBeNull();
    await vi.advanceTimersByTimeAsync(120);
    expect(done).toBe("settled");
  });

  it("TPP-4: never settling → 'timeout' at the 10 s cap, not before", async () => {
    const ctrl = new AbortController();
    let done: string | null = null;
    void waitUntilSettled(() => false, { signal: ctrl.signal }).then((r) => { done = r; });
    await vi.advanceTimersByTimeAsync(FRAME_SETTLE_CAP_MS - 200);
    expect(done).toBeNull();
    await vi.advanceTimersByTimeAsync(400);
    expect(done).toBe("timeout");
  });

  it("TPP-5: abort resolves 'aborted' immediately", async () => {
    const ctrl = new AbortController();
    let done: string | null = null;
    void waitUntilSettled(() => false, { signal: ctrl.signal }).then((r) => { done = r; });
    await vi.advanceTimersByTimeAsync(100);
    ctrl.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe("aborted");
  });
});

describe("sleepFor", () => {
  it("TPP-6: resolves true after the hold, false when aborted first", async () => {
    const a = new AbortController();
    let r1: boolean | null = null;
    void sleepFor(1_000, a.signal).then((v) => { r1 = v; });
    await vi.advanceTimersByTimeAsync(999);
    expect(r1).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(r1).toBe(true);

    const b = new AbortController();
    let r2: boolean | null = null;
    void sleepFor(1_000, b.signal).then((v) => { r2 = v; });
    b.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(r2).toBe(false);
  });
});

describe("isDashboardFrameSettled", () => {
  const DASH = 42;

  it("TPP-7: not settled until the orchestrator has processed the committed filterVersion", () => {
    useFilterCombinationStore.getState().markOrchestrated(4);
    expect(isDashboardFrameSettled(DASH, 5)).toBe(false);
    useFilterCombinationStore.getState().markOrchestrated(5);
    expect(isDashboardFrameSettled(DASH, 5)).toBe(true);
    // no commit this frame → no orchestrator requirement
    expect(isDashboardFrameSettled(DASH, null)).toBe(true);
  });

  it("TPP-8: a materializing combination on THIS dashboard blocks; another dashboard's does not", () => {
    useFilterCombinationStore.getState().markOrchestrated(1);
    useFilterCombinationStore.getState().markMaterializing("h-other", 99, "table", 1);
    expect(isDashboardFrameSettled(DASH, 1)).toBe(true);
    useFilterCombinationStore.getState().markMaterializing("h-mine", DASH, "table", 1);
    expect(isDashboardFrameSettled(DASH, 1)).toBe(false);
    useFilterCombinationStore.getState().setEntry("h-mine", {
      viewName: "_v", expiresAt: 0, materializing: false, materializeVersion: 1, refCount: 1,
      dashboardId: DASH, sourceType: "table", sourceId: 1,
    });
    expect(isDashboardFrameSettled(DASH, 1)).toBe(true);
  });

  it("TPP-9: a map still drawing blocks until it reports idle", () => {
    useFilterCombinationStore.getState().markOrchestrated(1);
    useMapRenderBusyStore.getState().setBusy(500, true);
    expect(isDashboardFrameSettled(DASH, 1)).toBe(false);
    useMapRenderBusyStore.getState().setBusy(500, false);
    expect(isDashboardFrameSettled(DASH, 1)).toBe(true);
  });

  it("TPP-10: a dynamic view still rebuilding (pending) blocks — dv-bound maps draw only after it", () => {
    useFilterCombinationStore.getState().markOrchestrated(1);
    useDynamicViewStore.getState().markPending(5, "_kbi_dv_5");
    expect(isDashboardFrameSettled(DASH, 1)).toBe(false);
    useDynamicViewStore.getState().setView(5, { viewName: "_kbi_dv_5", status: "materialized" });
    expect(isDashboardFrameSettled(DASH, 1)).toBe(true);
  });
});
