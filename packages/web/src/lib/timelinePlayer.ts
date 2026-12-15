/**
 * Phase 174 (TPLAY-V26-01/03): timeline player — pure frame + window maths. No React, no stores.
 *
 * A frame is an index range {start, end} into the timeline's ordered bucket labels. Each frame commits
 * BETWEEN [buckets[start], buckets[end]] — exactly the drag gesture's shape (bucket labels). So a window
 * "w buckets wide" spans end - start = w label steps, and "1 bucket" is two adjacent labels.
 *
 * Sliding:    width = the current band's width in buckets (or 1 with no band); moves 1 bucket per step;
 *             starts at the band's position, or the first bucket if there is no band or it is at the end.
 * Cumulative: start fixed at the first bucket; the end grows 1 bucket per step, starting from the band's
 *             end (or 1 bucket in); a band already ending on the last bucket restarts from the beginning.
 * Playback ends on the frame whose end is the last bucket.
 */

import type { ActiveFilter } from "../store/filterStore";

export type PlayerMode = "sliding" | "cumulative";
export type BucketRange = { start: number; end: number };

export const PLAYER_MODES: readonly { value: PlayerMode; label: string }[] = [
  { value: "sliding", label: "Sliding" },
  { value: "cumulative", label: "Cumulative" },
];
/** Hold time per frame, seconds. */
export const PLAYER_SPEEDS_S = [0.5, 1, 2, 4] as const;
export const DEFAULT_PLAYER_MODE: PlayerMode = "sliding";
export const DEFAULT_PLAYER_SPEED_S = 1;

/** The saved "Player controls" option: OFF unless explicitly true (operator 2026-12-15). */
export function isPlayerControlsOn(config: Record<string, unknown> | undefined | null): boolean {
  return config?.playerControls === true;
}

/** Map an applied BETWEEN band onto bucket indices: first label ≥ lo .. last label ≤ hi. */
export function bandToBucketRange(
  buckets: readonly string[],
  band: readonly [string, string] | null,
): BucketRange | null {
  if (!band || buckets.length === 0) return null;
  const [lo, hi] = band;
  const start = buckets.findIndex((b) => b >= lo);
  let end = -1;
  for (let i = buckets.length - 1; i >= 0; i--) {
    if (buckets[i] <= hi) { end = i; break; }
  }
  if (start === -1 || end === -1 || end < start) return null;
  return { start, end };
}

/** Coerce any range to a valid window for the mode (width ≥ 1, inside the buckets). */
function normalize(n: number, r: BucketRange, mode: PlayerMode): BucketRange {
  const last = n - 1;
  if (mode === "cumulative") {
    return { start: 0, end: Math.min(Math.max(r.end, 1), last) };
  }
  const width = Math.min(Math.max(r.end - r.start, 1), last);
  const start = Math.max(0, Math.min(r.start, last - width));
  return { start, end: start + width };
}

export function isLastFrame(bucketCount: number, frame: BucketRange): boolean {
  return frame.end >= bucketCount - 1;
}

/** The first frame Play commits. null when there is nothing to play (< 2 buckets). */
export function startFrame(bucketCount: number, band: BucketRange | null, mode: PlayerMode): BucketRange | null {
  if (bucketCount < 2) return null;
  if (!band) return { start: 0, end: 1 };
  const f = normalize(bucketCount, band, mode);
  if (!isLastFrame(bucketCount, f)) return f;
  // At the end → restart from the beginning (Sliding keeps the band's width).
  return mode === "cumulative" ? { start: 0, end: 1 } : { start: 0, end: f.end - f.start };
}

export function nextFrame(bucketCount: number, frame: BucketRange, mode: PlayerMode): BucketRange | null {
  if (bucketCount < 2) return null;
  const f = normalize(bucketCount, frame, mode);
  if (isLastFrame(bucketCount, f)) return null;
  return mode === "cumulative" ? { start: 0, end: f.end + 1 } : { start: f.start + 1, end: f.end + 1 };
}

export function prevFrame(bucketCount: number, frame: BucketRange, mode: PlayerMode): BucketRange | null {
  if (bucketCount < 2) return null;
  const f = normalize(bucketCount, frame, mode);
  if (mode === "cumulative") return f.end <= 1 ? null : { start: 0, end: f.end - 1 };
  return f.start <= 0 ? null : { start: f.start - 1, end: f.end - 1 };
}

/** Step buttons: from the current band (or none) one frame forward / back. */
export function stepFrame(
  bucketCount: number,
  band: BucketRange | null,
  mode: PlayerMode,
  dir: 1 | -1,
): BucketRange | null {
  if (bucketCount < 2) return null;
  if (!band) return dir === 1 ? startFrame(bucketCount, null, mode) : null;
  return dir === 1 ? nextFrame(bucketCount, band, mode) : prevFrame(bucketCount, band, mode);
}

export function frameLabels(buckets: readonly string[], frame: BucketRange): [string, string] {
  return [buckets[frame.start], buckets[frame.end]];
}

/**
 * A timeline with Player controls ON keeps its full range: its own band does not narrow its own data
 * (the band must slide across the whole timeline). Every other widget / layer still follows the band.
 * Player controls OFF returns the input unchanged (existing self-narrowing "zoom-in" kept).
 */
export function excludeOwnTimelineBand(
  widget: { id: number; type: string; config: Record<string, unknown> },
  filters: ActiveFilter[],
): ActiveFilter[] {
  if (widget.type !== "timeline" || !isPlayerControlsOn(widget.config)) return filters;
  if (!filters.some((f) => f.sourceWidgetId === widget.id)) return filters;
  return filters.filter((f) => f.sourceWidgetId !== widget.id);
}
