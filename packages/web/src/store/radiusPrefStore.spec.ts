// Phase 158 (RADIUS-V23-03): last radius + unit remembered per map widget (session scope).
import { describe, it, expect } from "vitest";
import { useRadiusPrefStore } from "./radiusPrefStore";

// Zustand reset shim (src/test/setup.ts) resets the store between tests.

describe("useRadiusPrefStore — Phase 158", () => {
  it("RAD-STORE-1: a widget with nothing remembered gets 500 m", () => {
    expect(useRadiusPrefStore.getState().getPref(42)).toEqual({ value: 500, unit: "m" });
  });

  it("RAD-STORE-2: setPref is remembered for that widget only", () => {
    useRadiusPrefStore.getState().setPref(42, { value: 2.5, unit: "km" });
    expect(useRadiusPrefStore.getState().getPref(42)).toEqual({ value: 2.5, unit: "km" });
    expect(useRadiusPrefStore.getState().getPref(43)).toEqual({ value: 500, unit: "m" });
  });

  it("RAD-STORE-3: a second setPref overwrites (and the shim reset the previous test)", () => {
    expect(useRadiusPrefStore.getState().getPref(42)).toEqual({ value: 500, unit: "m" });
    useRadiusPrefStore.getState().setPref(42, { value: 2.5, unit: "km" });
    useRadiusPrefStore.getState().setPref(42, { value: 750, unit: "m" });
    expect(useRadiusPrefStore.getState().getPref(42)).toEqual({ value: 750, unit: "m" });
  });
});
