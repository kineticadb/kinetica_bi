/**
 * Phase 171 (CORR-V26-02): the last corridor width + unit used on each map widget.
 *
 * Same contract as radiusPrefStore: in-memory, session scope (lost on reload, like drawn shapes),
 * keyed by map widget id, stored as value + unit so "2.5 km" pre-fills as 2.5 / km, and NOT part
 * of the dashboard-open / UNAUTHORIZED reset block. Kept separate from the radius pref so a
 * remembered radius never pre-fills a corridor width (and vice versa).
 *
 * Covered by the Zustand reset shim (src/test/setup.ts) because it lives under src/store/.
 */
import { create } from "zustand";
import { CORRIDOR_DEFAULT } from "../lib/corridorShape";
import type { RadiusUnit } from "../lib/radiusShape";

export type CorridorPref = { value: number; unit: RadiusUnit };

type State = {
  byWidget: Record<number, CorridorPref>;
  /** The remembered width for this map, or CORRIDOR_DEFAULT (500 m). */
  getPref: (widgetId: number) => CorridorPref;
  setPref: (widgetId: number, pref: CorridorPref) => void;
};

export const useCorridorPrefStore = create<State>((set, get) => ({
  byWidget: {},
  getPref: (widgetId) => get().byWidget[widgetId] ?? CORRIDOR_DEFAULT,
  setPref: (widgetId, pref) =>
    set((s) => ({ byWidget: { ...s.byWidget, [widgetId]: { value: pref.value, unit: pref.unit } } })),
}));
