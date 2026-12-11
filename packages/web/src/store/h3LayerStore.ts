/**
 * Phase 166 (H3 hexagon layer): runtime state of each h3 layer ON EACH MAP (slot = "<widgetId>:<layerId>" —
 * the same layer can sit on two maps at different zooms, hence different resolutions).
 *
 * - markPending keeps the previous view + breaks on screen until the new one is ready (no flash).
 * - setReady ignores an answer whose key is no longer the slot's current key (a newer request won),
 *   but still caches it: every built view is reusable for the session by request key.
 * - `version` bumps on every ready view and rides the WMS `_mv` cache-buster.
 *
 * Session-only; nothing persisted. Kinetica drops the views by TTL.
 */
import { create } from "zustand";
import type { H3MaterializeResponse } from "../api/client";

export type H3SlotEntry = {
  /** The request key this slot currently wants. */
  key: string;
  status: "pending" | "ready" | "error";
  /** Last READY view ("" until the first one). */
  viewName: string;
  resolution: number | null;
  breaks: number[];
  min: number | null;
  max: number | null;
  cellCount: number;
  expiresAt: number;
  version: number;
  error?: string;
};

type State = {
  slots: Record<string, H3SlotEntry>;
  cache: Record<string, H3MaterializeResponse>;
  markPending: (slot: string, key: string) => void;
  setReady: (slot: string, key: string, resp: H3MaterializeResponse) => void;
  setError: (slot: string, key: string, message: string) => void;
  clearWidget: (widgetId: number) => void;
  reset: () => void;
};

export const h3Slot = (widgetId: number, layerId: number): string => `${widgetId}:${layerId}`;

const EMPTY: Omit<H3SlotEntry, "key" | "status"> = {
  viewName: "",
  resolution: null,
  breaks: [],
  min: null,
  max: null,
  cellCount: 0,
  expiresAt: 0,
  version: 0,
};

export const useH3LayerStore = create<State>((set) => ({
  slots: {},
  cache: {},

  markPending: (slot, key) =>
    set((s) => {
      const prev = s.slots[slot];
      if (prev && prev.key === key && prev.status === "pending") return s;
      const next: H3SlotEntry = { ...EMPTY, ...prev, key, status: "pending" };
      delete next.error;
      return { slots: { ...s.slots, [slot]: next } };
    }),

  setReady: (slot, key, resp) =>
    set((s) => {
      const cache = { ...s.cache, [key]: resp };
      const prev = s.slots[slot];
      if (!prev || prev.key !== key) return { cache };
      const next: H3SlotEntry = {
        key,
        status: "ready",
        viewName: resp.viewName,
        resolution: resp.resolution,
        breaks: resp.breaks,
        min: resp.min,
        max: resp.max,
        cellCount: resp.cellCount,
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
