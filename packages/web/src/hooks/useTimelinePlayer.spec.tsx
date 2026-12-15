// Phase 174 (TPLAY-V26-01..05): timeline player playback loop.
//
// Real filterStore / filterCombinationStore / mapRenderBusyStore; the commit is a spy that behaves like
// the renderer's commitFilter (bumps filterVersion, the band follows the committed filter). Timing is
// driven with fake timers; the global afterEach in test/setup.ts plus the local one restore real timers.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useCallback, useState } from "react";
import { useTimelinePlayer } from "./useTimelinePlayer";
import { useFilterStore } from "../store/filterStore";
import { useFilterCombinationStore } from "../store/filterCombinationStore";
import { useMapRenderBusyStore } from "../store/mapRenderBusyStore";

const DASH = 42;
const B6 = ["b0", "b1", "b2", "b3", "b4", "b5"];

type Band = [string, string] | null;

function setup(opts: { buckets?: string[]; band?: Band; instantMaterialize?: boolean } = {}) {
  const buckets = opts.buckets ?? B6;
  const instant = opts.instantMaterialize ?? true;
  const commits: [string, string][] = [];
  const ext: { setBand: (b: Band) => void } = { setBand: () => {} };
  const hook = renderHook(
    (props: { configKey: string }) => {
      const [band, setBand] = useState<Band>(opts.band ?? null);
      ext.setBand = setBand;
      const commit = useCallback((from: string, to: string) => {
        commits.push([from, to]);
        useFilterStore.setState((s) => ({ filterVersion: s.filterVersion + 1 }));
        if (instant) useFilterCombinationStore.getState().markOrchestrated(useFilterStore.getState().filterVersion);
        setBand([from, to]);
      }, []);
      const player = useTimelinePlayer({ buckets, appliedBand: band, commit, dashboardId: DASH, configKey: props.configKey });
      return { player, band };
    },
    { initialProps: { configKey: "cfg-1" } },
  );
  return { ...hook, commits, ext };
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  useFilterStore.setState({ filters: {}, dvFilters: {}, filterVersion: 0 });
  useFilterCombinationStore.getState().reset();
  useMapRenderBusyStore.getState().reset();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("useTimelinePlayer — session state (TPLAY-V26-01)", () => {
  it("H1: starts paused, Sliding, 1 s hold", () => {
    const { result } = setup();
    expect(result.current.player.playing).toBe(false);
    expect(result.current.player.mode).toBe("sliding");
    expect(result.current.player.speedS).toBe(1);
    expect(result.current.player.canPlay).toBe(true);
  });

  it("H16: fewer than 2 buckets → cannot play or step", () => {
    const { result } = setup({ buckets: ["only"] });
    expect(result.current.player.canPlay).toBe(false);
    expect(result.current.player.canStepForward).toBe(false);
    expect(result.current.player.canStepBack).toBe(false);
  });
});

describe("useTimelinePlayer — playback + pacing (TPLAY-V26-03/04)", () => {
  it("H2: Play with no band commits a 1-bucket window at the first bucket, then the next only after settle + hold", async () => {
    const { result, commits } = setup();
    act(() => result.current.player.play());
    await advance(0);
    expect(result.current.player.playing).toBe(true);
    expect(commits).toEqual([["b0", "b1"]]);
    await advance(1_200); // quiet window (300 ms) + 1 s hold not yet over
    expect(commits).toHaveLength(1);
    await advance(300);
    expect(commits).toEqual([["b0", "b1"], ["b1", "b2"]]);
  });

  it("H3: the next frame waits for the filter view to materialize", async () => {
    const { result, commits } = setup({ instantMaterialize: false });
    act(() => result.current.player.play());
    await advance(0);
    useFilterCombinationStore.getState().markOrchestrated(useFilterStore.getState().filterVersion);
    useFilterCombinationStore.getState().markMaterializing("h1", DASH, "table", 1);
    await advance(8_000);
    expect(commits).toHaveLength(1);
    act(() => {
      useFilterCombinationStore.getState().setEntry("h1", {
        viewName: "_v", expiresAt: 0, materializing: false, materializeVersion: 1, refCount: 1,
        dashboardId: DASH, sourceType: "table", sourceId: 1,
      });
    });
    await advance(1_500);
    expect(commits).toEqual([["b0", "b1"], ["b1", "b2"]]);
  });

  it("H4: a frame that never settles moves on at the 10 s cap (then the hold)", async () => {
    const { result, commits } = setup({ instantMaterialize: false });
    act(() => result.current.player.play());
    await advance(0);
    await advance(10_500); // cap reached at 10 s, hold still running
    expect(commits).toHaveLength(1);
    await advance(800);
    expect(commits).toHaveLength(2);
  });

  it("H5: a map still drawing holds the next frame until it finishes", async () => {
    const { result, commits } = setup();
    act(() => result.current.player.play());
    await advance(0);
    act(() => useMapRenderBusyStore.getState().setBusy(900, true));
    await advance(6_000);
    expect(commits).toHaveLength(1);
    act(() => useMapRenderBusyStore.getState().setBusy(900, false));
    await advance(1_500);
    expect(commits).toHaveLength(2);
  });

  it("H10: Cumulative keeps the first bucket and grows the end", async () => {
    const { result, commits } = setup();
    act(() => result.current.player.setMode("cumulative"));
    act(() => result.current.player.play());
    await advance(0);
    await advance(1_500);
    await advance(1_500);
    expect(commits.slice(0, 3)).toEqual([["b0", "b1"], ["b0", "b2"], ["b0", "b3"]]);
  });

  it("H9: Sliding from an existing band starts there (no re-commit) and keeps its width", async () => {
    const { result, commits } = setup({ band: ["b1", "b3"] });
    act(() => result.current.player.play());
    await advance(0);
    expect(commits).toEqual([]);
    await advance(1_500);
    expect(commits).toEqual([["b2", "b4"]]);
  });

  it("H11: the hold follows the Speed choice (4 s)", async () => {
    const { result, commits } = setup();
    act(() => result.current.player.setSpeedS(4));
    act(() => result.current.player.play());
    await advance(0);
    await advance(4_000);
    expect(commits).toHaveLength(1);
    await advance(600);
    expect(commits).toHaveLength(2);
  });
});

describe("useTimelinePlayer — stopping (TPLAY-V26-05)", () => {
  it("H6: stops at the last bucket with the band left on the last frame", async () => {
    const { result, commits } = setup({ buckets: ["b0", "b1", "b2", "b3"] });
    act(() => result.current.player.play());
    await advance(0);
    await advance(1_500);
    await advance(1_500);
    expect(commits).toEqual([["b0", "b1"], ["b1", "b2"], ["b2", "b3"]]);
    await advance(1_000);
    expect(result.current.player.playing).toBe(false);
    await advance(20_000);
    expect(commits).toHaveLength(3);
    expect(result.current.band).toEqual(["b2", "b3"]);
  });

  it("H7: pressing Play again after the end restarts from the beginning", async () => {
    const { result, commits } = setup({ buckets: ["b0", "b1", "b2"] });
    act(() => result.current.player.play());
    await advance(0);
    await advance(1_500);
    await advance(1_000);
    expect(result.current.player.playing).toBe(false);
    act(() => result.current.player.play());
    await advance(0);
    expect(commits.at(-1)).toEqual(["b0", "b1"]);
  });

  it("H8: Pause keeps the current frame and commits nothing more", async () => {
    const { result, commits } = setup();
    act(() => result.current.player.play());
    await advance(0);
    act(() => result.current.player.pause());
    expect(result.current.player.playing).toBe(false);
    await advance(15_000);
    expect(commits).toEqual([["b0", "b1"]]);
    expect(result.current.band).toEqual(["b0", "b1"]);
  });

  it("H12: the chip being cleared (band gone) stops playback", async () => {
    const { result, commits, ext } = setup();
    act(() => result.current.player.play());
    await advance(0);
    act(() => ext.setBand(null));
    expect(result.current.player.playing).toBe(false);
    await advance(15_000);
    expect(commits).toHaveLength(1);
  });

  it("H12b: another filter replacing the band (e.g. a user drag) stops playback", async () => {
    const { result, commits, ext } = setup();
    act(() => result.current.player.play());
    await advance(0);
    act(() => ext.setBand(["b3", "b5"]));
    expect(result.current.player.playing).toBe(false);
    await advance(15_000);
    expect(commits).toHaveLength(1);
  });

  it("H13: a config change stops playback", async () => {
    const { result, commits, rerender } = setup();
    act(() => result.current.player.play());
    await advance(0);
    rerender({ configKey: "cfg-2" });
    expect(result.current.player.playing).toBe(false);
    await advance(15_000);
    expect(commits).toHaveLength(1);
  });

  it("H14: unmounting (leaving the dashboard) stops playback", async () => {
    const { result, commits, unmount } = setup();
    act(() => result.current.player.play());
    await advance(0);
    unmount();
    await advance(15_000);
    expect(commits).toHaveLength(1);
  });

  it("H14b: an explicit stop() (the drag path) ends playback", async () => {
    const { result, commits } = setup();
    act(() => result.current.player.play());
    await advance(0);
    act(() => result.current.player.stop());
    expect(result.current.player.playing).toBe(false);
    await advance(15_000);
    expect(commits).toHaveLength(1);
  });
});

describe("useTimelinePlayer — steps", () => {
  it("H15: step forward from no band → first 1-bucket window; step back from a band moves it 1 earlier", async () => {
    const a = setup();
    act(() => a.result.current.player.stepForward());
    expect(a.commits).toEqual([["b0", "b1"]]);

    const b = setup({ band: ["b2", "b4"] });
    expect(b.result.current.player.canStepBack).toBe(true);
    act(() => b.result.current.player.stepBack());
    expect(b.commits).toEqual([["b1", "b3"]]);
  });

  it("H15b: stepping while playing pauses first", async () => {
    const { result, commits } = setup();
    act(() => result.current.player.play());
    await advance(0);
    act(() => result.current.player.stepForward());
    expect(result.current.player.playing).toBe(false);
    expect(commits).toEqual([["b0", "b1"], ["b1", "b2"]]);
    await advance(15_000);
    expect(commits).toHaveLength(2);
  });

  it("H15c: no step forward at the last bucket, no step back at the first", () => {
    const end = setup({ band: ["b4", "b5"] });
    expect(end.result.current.player.canStepForward).toBe(false);
    const start = setup({ band: ["b0", "b1"] });
    expect(start.result.current.player.canStepBack).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// TPLAY-V26-07: Zoom to band / Full range — session-only view range held by the hook.
// ---------------------------------------------------------------------------
import { INTERVAL_LADDER, type TimelineInterval } from "../lib/timelineBin";

const MONTH = INTERVAL_LADDER.find((i) => i.key === "month")! as TimelineInterval;
const DAY = INTERVAL_LADDER.find((i) => i.key === "day")! as TimelineInterval;
const MONTHS = ["2024-01-01 00:00:00", "2024-02-01 00:00:00", "2024-03-01 00:00:00", "2024-04-01 00:00:00", "2024-05-01 00:00:00", "2024-06-01 00:00:00"];
const DAYS = ["2024-02-01 00:00:00", "2024-02-02 00:00:00", "2024-02-03 00:00:00", "2024-03-01 00:00:00", "2024-03-15 00:00:00"];

function setupZoom(band: Band) {
  const commits: [string, string][] = [];
  const ext: { setBand: (b: Band) => void } = { setBand: () => {} };
  const hook = renderHook(
    (props: { configKey: string; buckets: string[]; interval: TimelineInterval }) => {
      const [b, setBand] = useState<Band>(band);
      ext.setBand = setBand;
      const commit = useCallback((from: string, to: string) => {
        commits.push([from, to]);
        useFilterStore.setState((s) => ({ filterVersion: s.filterVersion + 1 }));
        useFilterCombinationStore.getState().markOrchestrated(useFilterStore.getState().filterVersion);
        setBand([from, to]);
      }, []);
      const player = useTimelinePlayer({
        buckets: props.buckets, appliedBand: b, commit, dashboardId: DASH, configKey: props.configKey, interval: props.interval,
      });
      return { player, band: b };
    },
    { initialProps: { configKey: "cfg-1", buckets: MONTHS, interval: MONTH } },
  );
  return { ...hook, commits, ext };
}

describe("useTimelinePlayer — zoom to band (TPLAY-V26-07)", () => {
  it("TZ-H1: starts unzoomed; Zoom to band enabled for a narrower band, Full range disabled", () => {
    const { result } = setupZoom([MONTHS[1], MONTHS[2]]);
    expect(result.current.player.zoom).toBeNull();
    expect(result.current.player.canZoomToBand).toBe(true);
    expect(result.current.player.canFullRange).toBe(false);
  });

  it("TZ-H2: Zoom to band sets the visible range (end + one old interval) and commits no filter (band unchanged)", () => {
    const { result, commits } = setupZoom([MONTHS[1], MONTHS[2]]);
    act(() => result.current.player.zoomToBand());
    expect(result.current.player.zoom).toEqual({
      start: "2024-02-01 00:00:00", end: "2024-03-01 00:00:00", endExclusive: "2024-04-01 00:00:00",
    });
    expect(result.current.player.canFullRange).toBe(true);
    expect(commits).toEqual([]);
    expect(result.current.band).toEqual([MONTHS[1], MONTHS[2]]);
  });

  it("TZ-H3: no band, or a band covering everything → Zoom to band disabled and a no-op", () => {
    const none = setupZoom(null);
    expect(none.result.current.player.canZoomToBand).toBe(false);
    act(() => none.result.current.player.zoomToBand());
    expect(none.result.current.player.zoom).toBeNull();
    const all = setupZoom([MONTHS[0], MONTHS[5]]);
    expect(all.result.current.player.canZoomToBand).toBe(false);
  });

  it("TZ-H4: Zoom to band and Full range both stop playback", async () => {
    const { result } = setupZoom(null);
    act(() => result.current.player.play());
    await advance(0);
    expect(result.current.player.playing).toBe(true);
    act(() => result.current.player.zoomToBand());
    expect(result.current.player.playing).toBe(false);
    expect(result.current.player.zoom).not.toBeNull();
    act(() => result.current.player.play());
    await advance(0);
    act(() => result.current.player.fullRange());
    expect(result.current.player.playing).toBe(false);
    expect(result.current.player.zoom).toBeNull();
  });

  it("TZ-H5: nested zoom replaces the range; Full range clears it", () => {
    const { result, rerender, ext } = setupZoom([MONTHS[1], MONTHS[2]]);
    act(() => result.current.player.zoomToBand());
    rerender({ configKey: "cfg-1", buckets: DAYS, interval: DAY });
    act(() => ext.setBand([DAYS[1], DAYS[2]]));
    expect(result.current.player.canZoomToBand).toBe(true);
    act(() => result.current.player.zoomToBand());
    expect(result.current.player.zoom).toEqual({
      start: "2024-02-02 00:00:00", end: "2024-02-03 00:00:00", endExclusive: "2024-02-04 00:00:00",
    });
    act(() => result.current.player.fullRange());
    expect(result.current.player.zoom).toBeNull();
    expect(result.current.player.canFullRange).toBe(false);
  });

  it("TZ-H6: a config change resets the zoom; clearing the chip keeps it", () => {
    const { result, rerender, ext } = setupZoom([MONTHS[1], MONTHS[2]]);
    act(() => result.current.player.zoomToBand());
    act(() => ext.setBand(null));
    expect(result.current.player.zoom).not.toBeNull();
    rerender({ configKey: "cfg-2", buckets: MONTHS, interval: MONTH });
    expect(result.current.player.zoom).toBeNull();
  });

  it("TZ-H7: right after zooming, Sliding Play starts a 1-bucket window at the first visible bucket", async () => {
    const { result, rerender, commits } = setupZoom([MONTHS[1], MONTHS[2]]);
    act(() => result.current.player.zoomToBand());
    expect(result.current.player.canZoomToBand).toBe(false); // the band now covers the visible range
    rerender({ configKey: "cfg-1", buckets: DAYS, interval: DAY });
    expect(result.current.player.canStepForward).toBe(true);
    expect(result.current.player.canStepBack).toBe(false);
    act(() => result.current.player.play());
    await advance(0);
    expect(commits[0]).toEqual([DAYS[0], DAYS[1]]);
  });
});
