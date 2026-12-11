/**
 * Phase 167 (boundaries layer): runtime state of each boundaries layer ON EACH MAP (slot = "<widgetId>:<layerId>",
 * same shape as the H3 store — see h3LayerStore.ts).
 *
 * - markPending keeps the previous view + breaks on screen until the new one is ready (no flash).
 * - setReady ignores an answer whose key is no longer the slot's current key, but still caches it.
 * - `version` bumps on every ready view and rides the WMS `_mv` cache-buster.
 * - `hasValue` comes from the view name (`_v_` = has b_value, `_o_` = outlines only; server boundarySql).
 *
 * Session-only; nothing persisted. Kinetica drops the views by TTL.
 */
import { create } from "zustand";
import type { BoundaryMaterializeResponse } from "../api/client";

export type BoundarySlotEntry = {
  key: string;
  status: "pending" | "ready" | "error";
  /** Last READY view ("" until the first one). */
  viewName: string;
  hasValue: boolean;
  breaks: number[];
  min: number | null;
  max: number | null;
  featureCount: number;
  expiresAt: number;
  version: number;
  error?: string;
};

type State = {
  slots: Record<string, BoundarySlotEntry>;
  cache: Record<string, BoundaryMaterializeResponse>;
  markPending: (slot: string, key: string) => void;
  setReady: (slot: string, key: string, resp: BoundaryMaterializeResponse) => void;
  setError: (slot: string, key: string, message: string) => void;
  clearWidget: (widgetId: number) => void;
  reset: () => void;
};

export const boundarySlot = (widgetId: number, layerId: number): string => `${widgetId}:${layerId}`;

/** `_kbi_bnd_..._v_<hash8>` carries b_value; `_o_` is outlines only. */
export const boundaryViewHasValue = (viewName: string): boolean => /_v_[0-9a-f]{8}$/.test(viewName);

const EMPTY: Omit<BoundarySlotEntry, "key" | "status"> = {
  viewName: "",
  hasValue: false,
  breaks: [],
  min: null,
  max: null,
  featureCount: 0,
  expiresAt: 0,
  version: 0,
};

export const useBoundaryLayerStore = create<State>((set) => ({
  slots: {},
  cache: {},

  markPending: (slot, key) =>
    set((s) => {
      const prev = s.slots[slot];
      if (prev && prev.key === key && prev.status === "pending") return s;
      const next: BoundarySlotEntry = { ...EMPTY, ...prev, key, status: "pending" };
      delete next.error;
      return { slots: { ...s.slots, [slot]: next } };
    }),

  setReady: (slot, key, resp) =>
    set((s) => {
      const cache = { ...s.cache, [key]: resp };
      const prev = s.slots[slot];
      if (!prev || prev.key !== key) return { cache };
      const next: BoundarySlotEntry = {
        key,
        status: "ready",
        viewName: resp.viewName,
        hasValue: boundaryViewHasValue(resp.viewName),
        breaks: resp.breaks,
        min: resp.min,
        max: resp.max,
        featureCount: resp.featureCount,
        expiresAt: resp.expiresAt,
        version: prev.version + 1,
      };
      return { cache, slots: { ...s.slots, [slot]: next } };
    }),

  setError: (slot, key, message) =>
    set((s) => {
      const prev = s.slots[slot];
      if (!prev || prev.key !== key) return s;
      return { slots: { ...s.slots, [slot]: { ...prev, status: "error", error: message } } };
    }),

  clearWidget: (widgetId) =>
    set((s) => {
      const prefix = `${widgetId}:`;
      const keys = Object.keys(s.slots).filter((k) => k.startsWith(prefix));
      if (keys.length === 0) return s;
      const slots = { ...s.slots };
      for (const k of keys) delete slots[k];
      return { slots };
    }),

  reset: () => set({ slots: {}, cache: {} }),
}));
