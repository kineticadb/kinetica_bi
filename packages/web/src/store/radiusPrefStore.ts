/**
 * Phase 158 (RADIUS-V23-03): the last radius + unit used on each map widget.
 *
 * In-memory, session scope: lost on page reload, like drawn shapes. Keyed by map widget id and
 * stored as value + unit so "2.5 km" pre-fills as 2.5 / km. Deliberately NOT part of the
 * dashboard-open / UNAUTHORIZED reset block: a remembered radius survives switching dashboards.
 *
 * Covered by the Zustand reset shim (src/test/setup.ts) because it lives under src/store/.
 */
import { create } from "zustand";
import { RADIUS_DEFAULT, type RadiusUnit } from "../lib/radiusShape";

export type RadiusPref = { value: number; unit: RadiusUnit };

type State = {
  byWidget: Record<number, RadiusPref>;
  /** The remembered pref for this map, or RADIUS_DEFAULT (500 m). */
  getPref: (widgetId: number) => RadiusPref;
  setPref: (widgetId: number, pref: RadiusPref) => void;
};

export const useRadiusPrefStore = create<State>((set, get) => ({
  byWidget: {},
  getPref: (widgetId) => get().byWidget[widgetId] ?? RADIUS_DEFAULT,
  setPref: (widgetId, pref) =>
    set((s) => ({ byWidget: { ...s.byWidget, [widgetId]: { value: pref.value, unit: pref.unit } } })),
}));
