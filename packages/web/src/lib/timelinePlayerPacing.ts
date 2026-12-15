/**
 * Phase 174 (TPLAY-V26-04): timeline player frame pacing.
 *
 * After a frame is committed the next one starts only once
 *   1. the combination orchestrator has processed the committed filterVersion (it is debounced 300 ms,
 *      so "nothing materializing" is meaningless until it has run),
 *   2. no combination view on this dashboard is still materializing (nor a dynamic view rebuilding on
 *      top of one — dv-bound maps draw only after it), and
 *   3. no map is still drawing (mapRenderBusyStore),
 * and that has held for a short quiet window (a map's WMS reload starts a frame or two AFTER its view
 * lands, so an instant "idle" read would race it). Capped at 10 s per frame. Then the hold time passes.
 * A dashboard with no maps is gated by materialize alone (the busy registry is simply empty).
 */

import { useFilterCombinationStore } from "../store/filterCombinationStore";
import { anyMapRenderBusy } from "../store/mapRenderBusyStore";
import { useDynamicViewStore } from "../store/dynamicViewStore";

export const FRAME_SETTLE_CAP_MS = 10_000;
export const FRAME_QUIET_MS = 300;
export const FRAME_POLL_MS = 50;

export type SettleResult = "settled" | "timeout" | "aborted";

export function isDashboardFrameSettled(dashboardId: number, committedFilterVersion: number | null): boolean {
  const combo = useFilterCombinationStore.getState();
  if (committedFilterVersion !== null && (combo.orchestratedFilterVersion ?? 0) < committedFilterVersion) return false;
  for (const entry of Object.values(combo.registry ?? {})) {
    if (entry.materializing && entry.dashboardId === dashboardId) return false;
  }
  for (const dv of Object.values(useDynamicViewStore.getState().views ?? {})) {
    if (dv.status === "pending") return false;
  }
  return !anyMapRenderBusy();
}

/** Poll until `isSettled` has held for `quietMs`, the cap elapses, or the signal aborts. */
export function waitUntilSettled(
  isSettled: () => boolean,
  opts: { signal: AbortSignal; capMs?: number; quietMs?: number; pollMs?: number },
): Promise<SettleResult> {
  const capMs = opts.capMs ?? FRAME_SETTLE_CAP_MS;
  const quietMs = opts.quietMs ?? FRAME_QUIET_MS;
  const pollMs = opts.pollMs ?? FRAME_POLL_MS;
  const { signal } = opts;
  return new Promise((resolve) => {
    if (signal.aborted) { resolve("aborted"); return; }
    const t0 = Date.now();
    let readySince: number | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (r: SettleResult) => {
      if (timer !== undefined) clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve(r);
    };
    const onAbort = () => finish("aborted");
    signal.addEventListener("abort", onAbort, { once: true });
    const check = () => {
      const now = Date.now() - t0;
      if (isSettled()) {
        if (readySince === null) readySince = now;
        if (now - readySince >= quietMs) { finish("settled"); return; }
      } else {
        readySince = null;
      }
      if (now >= capMs) { finish("timeout"); return; }
      timer = setTimeout(check, pollMs);
    };
    check();
  });
}

/** Wait `ms`; resolves true when the time passed, false when aborted first. */
export function sleepFor(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) { resolve(false); return; }
    const onAbort = () => { clearTimeout(timer); resolve(false); };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
