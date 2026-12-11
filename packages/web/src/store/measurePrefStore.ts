/**
 * Phase 163 (MEASURE-04): the last Distance/Area and Metric/Imperial choice on each map widget.
 *
 * In-memory, session scope like the remembered radius (radiusPrefStore): lost on reload, kept
 * across dashboard switches. Covered by the Zustand reset shim (src/test/setup.ts).
 */
import { create } from "zustand";
import type { MeasureKind, MeasureUnits } from "../lib/measureTool";

export type MeasurePref = { kind: MeasureKind; units: MeasureUnits };
export const MEASURE_DEFAULT: MeasurePref = { kind: "distance", units: "metric" };

type State = {
  byWidget: Record<number, MeasurePref>;
  setPref: (widgetId: number, pref: MeasurePref) => void;
};

export const useMeasurePrefStore = create<State>((set) => ({
  byWidget: {},
  setPref: (widgetId, pref) =>
    set((s) => ({ byWidget: { ...s.byWidget, [widgetId]: { kind: pref.kind, units: pref.units } } })),
}));
