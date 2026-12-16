/**
 * Phase 174 (TPLAY-V26-04): dashboard-wide "a map is still drawing" registry.
 *
 * MapChartRenderer publishes its existing aggregate `isMapLoading` (any ImageWMS source mid-load) here,
 * keyed by widget id, and clears its entry on unmount. The timeline player waits until no map is busy
 * before starting the next frame's hold. Session-only; never persisted.
 */

import { create } from "zustand";

export type MapRenderBusyState = {
  /** widgetId → true while that map is loading. Absent = idle. */
  busy: Record<number, true>;
  setBusy: (widgetId: number, busy: boolean) => void;
  reset: () => void;
};

export const useMapRenderBusyStore = create<MapRenderBusyState>((set) => ({
  busy: {},
  setBusy: (widgetId, busy) =>
    set((s) => {
      if (busy) return s.busy[widgetId] ? s : { busy: { ...s.busy, [widgetId]: true } };
      if (!s.busy[widgetId]) return s;
      const next = { ...s.busy };
      delete next[widgetId];
      return { busy: next };
    }),
  reset: () => set({ busy: {} }),
}));

export function anyMapRenderBusy(): boolean {
  return Object.keys(useMapRenderBusyStore.getState().busy).length > 0;
}
