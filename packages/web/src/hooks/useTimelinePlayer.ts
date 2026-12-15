/**
 * Phase 174 (TPLAY-V26-01..05): timeline player playback loop.
 *
 * Each frame commits through the renderer's own `commit` (the drag gesture's commitFilter:
 * setBulkFilters BETWEEN bucket labels + markMaterializing) — this hook never touches the filter stores'
 * write path itself. Pacing per frame: wait until the dashboard has settled (orchestrator ran, no combination
 * view materializing, no map drawing — 10 s cap), then hold for the chosen speed.
 *
 * Stops: last bucket reached; Pause; stop() (the renderer calls it on a user drag); the applied band no longer
 * matching the player's frame (chip cleared / replaced); a config change (`configKey`); unmount (leaving the
 * dashboard). Mode + speed are session-only React state (never written to the widget config).
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { useFilterStore } from "../store/filterStore";
import {
  bandToBucketRange,
  frameLabels,
  isLastFrame,
  nextFrame,
  startFrame,
  stepFrame,
  DEFAULT_PLAYER_MODE,
  DEFAULT_PLAYER_SPEED_S,
  type BucketRange,
  type PlayerMode,
} from "../lib/timelinePlayer";
import { isDashboardFrameSettled, sleepFor, waitUntilSettled } from "../lib/timelinePlayerPacing";

export type TimelinePlayerArgs = {
  buckets: readonly string[];
  appliedBand: readonly [string, string] | null;
  commit: (from: string, to: string) => void;
  dashboardId: number;
  /** Any change (e.g. JSON of the widget config) stops playback. */
  configKey: string;
};

export type TimelinePlayer = {
  playing: boolean;
  mode: PlayerMode;
  setMode: (m: PlayerMode) => void;
  speedS: number;
  setSpeedS: (s: number) => void;
  play: () => void;
  pause: () => void;
  stop: () => void;
  stepBack: () => void;
  stepForward: () => void;
  canPlay: boolean;
  canStepBack: boolean;
  canStepForward: boolean;
};

const sameBand = (a: readonly [string, string] | null, b: readonly [string, string] | null) =>
  a === b || (!!a && !!b && a[0] === b[0] && a[1] === b[1]);

export function useTimelinePlayer({ buckets, appliedBand, commit, dashboardId, configKey }: TimelinePlayerArgs): TimelinePlayer {
  const [playing, setPlaying] = useState(false);
  const [mode, setMode] = useState<PlayerMode>(DEFAULT_PLAYER_MODE);
  const [speedS, setSpeedS] = useState<number>(DEFAULT_PLAYER_SPEED_S);

  // Latest values for the async loop (read at each step, never captured stale).
  const live = useRef({ buckets, appliedBand, commit, dashboardId, mode, speedS });
  live.current = { buckets, appliedBand, commit, dashboardId, mode, speedS };

  const runRef = useRef<AbortController | null>(null);
  // The band the player last put on (or adopted); anything else showing up means someone else changed it.
  const ownBandRef = useRef<readonly [string, string] | null>(null);

  const stop = useCallback(() => {
    runRef.current?.abort();
    runRef.current = null;
    ownBandRef.current = null;
    setPlaying(false);
  }, []);

  const applyFrame = useCallback((frame: BucketRange): number | null => {
    const { buckets: bs, appliedBand: band, commit: doCommit } = live.current;
    const labels = frameLabels(bs, frame);
    ownBandRef.current = labels;
    if (sameBand(labels, band)) return null; // already showing — nothing to commit
    doCommit(labels[0], labels[1]);
    return useFilterStore.getState().filterVersion;
  }, []);

  const play = useCallback(() => {
    runRef.current?.abort();
    const ctrl = new AbortController();
    runRef.current = ctrl;
    const { signal } = ctrl;
    setPlaying(true);

    void (async () => {
      const first = live.current;
      let frameBuckets = first.buckets;
      let frame = startFrame(frameBuckets.length, bandToBucketRange(frameBuckets, first.appliedBand), first.mode);
      while (frame && !signal.aborted) {
        const committedVersion = applyFrame(frame);
        const r = await waitUntilSettled(
          () => isDashboardFrameSettled(live.current.dashboardId, committedVersion),
          { signal },
        );
        if (r === "aborted" || signal.aborted) return;
        const n = live.current.buckets.length;
        if (isLastFrame(n, frame)) break;
        if (!(await sleepFor(live.current.speedS * 1000, signal))) return;
        // Re-derive from the frame's labels against the (possibly re-fetched) buckets, in the current mode.
        const nowBuckets = live.current.buckets;
        const cur = bandToBucketRange(nowBuckets, frameLabels(frameBuckets, frame)) ?? frame;
        frameBuckets = nowBuckets;
        frame = nextFrame(nowBuckets.length, cur, live.current.mode);
      }
      if (!signal.aborted && runRef.current === ctrl) {
        runRef.current = null;
        setPlaying(false); // stopped at the last bucket — band + filter stay on the last frame
      }
    })();
  }, [applyFrame]);

  const step = useCallback((dir: 1 | -1) => {
    stop();
    const { buckets: bs, appliedBand: band, mode: m } = live.current;
    const f = stepFrame(bs.length, bandToBucketRange(bs, band), m, dir);
    if (f) applyFrame(f);
    ownBandRef.current = null;
  }, [stop, applyFrame]);

  // Chip cleared / band replaced by someone else → stop.
  const bandLo = appliedBand?.[0];
  const bandHi = appliedBand?.[1];
  useEffect(() => {
    if (!runRef.current || !ownBandRef.current) return;
    if (!sameBand(ownBandRef.current, appliedBand)) stop();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bandLo, bandHi, stop]);

  // Config change → stop (skip the first run).
  const firstConfigKey = useRef(configKey);
  useEffect(() => {
    if (firstConfigKey.current === configKey) return;
    firstConfigKey.current = configKey;
    stop();
  }, [configKey, stop]);

  // Leaving the dashboard (unmount) → stop.
  useEffect(() => () => {
    runRef.current?.abort();
    runRef.current = null;
  }, []);

  const n = buckets.length;
  const bandRange = bandToBucketRange(buckets, appliedBand);
  return {
    playing,
    mode,
    setMode,
    speedS,
    setSpeedS,
    play,
    pause: stop,
    stop,
    stepBack: () => step(-1),
    stepForward: () => step(1),
    canPlay: n >= 2,
    canStepBack: stepFrame(n, bandRange, mode, -1) !== null,
    canStepForward: stepFrame(n, bandRange, mode, 1) !== null,
  };
}
