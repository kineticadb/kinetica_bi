import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";

const getAiConfig = vi.fn();
vi.mock("../../api/client", () => ({ getAiConfig: (...a: unknown[]) => getAiConfig(...a) }));

import { useAiConfigured, useAiDataAccess, __resetAiConfigCacheForTest } from "./aiAvailability";

describe("aiAvailability (155)", () => {
  beforeEach(() => {
    getAiConfig.mockReset();
    __resetAiConfigCacheForTest();
  });

  it("AVAIL-1: both hooks share one config call", async () => {
    getAiConfig.mockResolvedValue({ enabled: true, dataAccess: "schema" });
    const a = renderHook(() => useAiConfigured());
    const b = renderHook(() => useAiDataAccess());
    expect(b.result.current).toBeNull();
    await waitFor(() => expect(b.result.current).toBe("schema"));
    await waitFor(() => expect(a.result.current).toBe(true));
    expect(getAiConfig).toHaveBeenCalledTimes(1);
  });

  it("AVAIL-2: disabled and rejected configs", async () => {
    getAiConfig.mockResolvedValue({ enabled: false });
    const a = renderHook(() => useAiDataAccess());
    await waitFor(() => expect(getAiConfig).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 10));
    expect(a.result.current).toBeNull();

    __resetAiConfigCacheForTest();
    getAiConfig.mockRejectedValue(new Error("boom"));
    const c = renderHook(() => useAiConfigured());
    const d = renderHook(() => useAiDataAccess());
    await waitFor(() => expect(c.result.current).toBe(false));
    expect(d.result.current).toBeNull();
  });
});
