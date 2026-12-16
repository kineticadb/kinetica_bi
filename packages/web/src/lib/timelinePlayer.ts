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
 *
 * TPLAY-V26-07 (zoom): a session-only visible range. Sliding, when the band covers the whole visible range
 * (e.g. right after Zoom to band), Play/Step use a 1-bucket window at the first visible bucket.
 */

import type { ActiveFilter } from "../store/filterStore";
import { isSafeTimeLiteral, type TimelineInterval, type TimelineIntervalKey } from "./timelineBin";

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

/**
 * The applied band drawn on the category bucket axis: recharts draws a ReferenceArea only when its ends are bucket
 * values, so snap inward to the visible buckets — first bucket ≥ start .. last bucket ≤ end. null when no bucket
 * falls inside the band (nothing to draw). Bucket labels are sortable date/time strings.
 */
export function snapBandToBuckets(
  buckets: readonly string[],
  band: readonly [string, string] | null,
): [string, string] | null {
  const r = bandToBucketRange(buckets, band);
  return r ? [buckets[r.start], buckets[r.end]] : null;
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

/**
 * The source widget id whose filters do not apply to this widget: a timeline with Player controls ON → its own id
 * (its band never narrows itself — see excludeOwnTimelineBand); anything else → undefined. Used by the scope badge
 * and the reverse filter map so they agree with what the orchestrator binds.
 */
export function ownBandExcludedSourceId(
  widget: { id: number; type: string; config: Record<string, unknown> | undefined | null },
): number | undefined {
  return widget.type === "timeline" && isPlayerControlsOn(widget.config) ? widget.id : undefined;
}

// ---------------------------------------------------------------------------
// TPLAY-V26-07: Zoom to band / Full range.
// ---------------------------------------------------------------------------

/**
 * The zoomed visible range: the band's two bucket labels, inclusive — exactly the BETWEEN the band commits as
 * its filter, so the zoomed timeline shows the same time the other widgets show (live UAT 2026-12-15).
 */
export type TimelineZoom = { start: string; end: string };

/** The zoom for a band at the current interval. null without a band / interval, or for any unsafe label. */
export function zoomFromBand(
  band: readonly [string, string] | null,
  interval: TimelineInterval | null | undefined,
): TimelineZoom | null {
  if (!band || !interval) return null;
  const [start, end] = band;
  if (!isSafeTimeLiteral(start) || !isSafeTimeLiteral(end) || end < start) return null;
  return { start, end };
}

/**
 * Does the band cover the whole visible range? Unzoomed: it spans the first to the last bucket. Zoomed: it also
 * counts when it spans the zoom's own band labels (the finer buckets need not land exactly on the
 * zoom's labels, so the index test alone could miss the band that was just zoomed to).
 */
export function bandCoversVisible(
  buckets: readonly string[],
  band: readonly [string, string] | null,
  zoom: TimelineZoom | null,
): boolean {
  if (!band || buckets.length < 2) return false;
  const r = bandToBucketRange(buckets, band);
  if (r && r.start === 0 && r.end === buckets.length - 1) return true;
  return !!zoom && band[0] <= zoom.start && band[1] >= zoom.end;
}

/**
 * The band the player starts / steps from. Sliding with a band covering the whole visible range → no band, so
 * Play/Step use a 1-bucket window starting at the first visible bucket. Otherwise (and in Cumulative) the plain
 * bucket range of the band.
 */
export function playerBand(
  buckets: readonly string[],
  band: readonly [string, string] | null,
  mode: PlayerMode,
  zoom: TimelineZoom | null,
): BucketRange | null {
  if (mode === "sliding" && bandCoversVisible(buckets, band, zoom)) return null;
  return bandToBucketRange(buckets, band);
}

/** Zoom to band: a band narrower than the visible range, a known interval and safe labels. */
export function canZoomToBand(
  buckets: readonly string[],
  band: readonly [string, string] | null,
  zoom: TimelineZoom | null,
  interval: TimelineInterval | null | undefined,
): boolean {
  if (!band || bandCoversVisible(buckets, band, zoom)) return false;
  return zoomFromBand(band, interval) !== null;
}

/** "2024-01-01 – 2024-03-01" (all-zero time parts and fractional seconds trimmed) for the zoom readout. */
export function zoomRangeLabel(zoom: TimelineZoom): string {
  const short = (s: string) => s.replace(/(:\d{2})\.\d+$/, "$1").replace(/ 00:00(:00)?$/, "").replace(/( \d{2}:\d{2}):00$/, "$1");
  return `${short(zoom.start)} – ${short(zoom.end)}`;
}

// ---------------------------------------------------------------------------
// Polish (live UAT 2026-12-15): dense buckets for the player.
// ---------------------------------------------------------------------------

/** Above this many buckets densifyBuckets leaves the data as it is. */
export const DENSIFY_MAX_BUCKETS = 5000;

const BUCKET_LABEL_RE = /^(\d{4})-(\d{2})-(\d{2})(?:([ T])(\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?)?$/;

type LabelShape = { sep: string | null; seconds: boolean; fracLen: number };

function parseBucketLabel(label: unknown): { ms: number; shape: LabelShape } | null {
  if (typeof label !== "string") return null;
  const m = BUCKET_LABEL_RE.exec(label);
  if (!m) return null;
  const frac = m[8] ?? "";
  const ms = Date.UTC(
    Number(m[1]), Number(m[2]) - 1, Number(m[3]),
    Number(m[5] ?? 0), Number(m[6] ?? 0), Number(m[7] ?? 0),
    frac ? Math.round(Number(`0${frac}`) * 1000) : 0,
  );
  return Number.isFinite(ms) ? { ms, shape: { sep: m[4] ?? null, seconds: m[7] !== undefined, fracLen: Math.max(frac.length - 1, 0) } } : null;
}

const pad2 = (n: number) => String(n).padStart(2, "0");

function formatBucketLabel(ms: number, shape: LabelShape): string {
  const d = new Date(ms);
  const date = `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
  if (shape.sep === null) return date;
  let time = `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
  if (shape.seconds) time += `:${pad2(d.getUTCSeconds())}`;
  if (shape.fracLen > 0) time += `.${String(d.getUTCMilliseconds()).padStart(3, "0").padEnd(shape.fracLen, "0").slice(0, shape.fracLen)}`;
  return `${date}${shape.sep}${time}`;
}

const CALENDAR_MONTHS: Partial<Record<TimelineIntervalKey, number>> = { year: 12, quarter: 3, month: 1 };
const FIXED_STEP_MS: Partial<Record<TimelineIntervalKey, number>> = {
  week: 604_800_000, day: 86_400_000, "12h": 43_200_000, "6h": 21_600_000, hour: 3_600_000,
  "30min": 1_800_000, "15min": 900_000, "5min": 300_000, minute: 60_000,
};

/** The k-th bucket after `first` (UTC). Calendar intervals step whole months, clamping the day to the month's end. */
function nthBucket(first: Date, key: TimelineIntervalKey, k: number): number {
  const months = CALENDAR_MONTHS[key];
  if (months === undefined) return first.getTime() + k * (FIXED_STEP_MS[key] ?? NaN);
  const y = first.getUTCFullYear();
  const m = first.getUTCMonth() + k * months;
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return Date.UTC(
    y, m, Math.min(first.getUTCDate(), lastDay),
    first.getUTCHours(), first.getUTCMinutes(), first.getUTCSeconds(), first.getUTCMilliseconds(),
  );
}

/**
 * Player ON: Kinetica's GROUP BY omits empty buckets, so on sparse data one bucket INDEX step can jump months.
 * Fill every missing bucket between the first and last one at the interval (UTC; months / quarters / years by
 * calendar) with a row whose value keys are null — the lines show a real gap (connectNulls is off).
 * Filler labels copy the data's label shape. Returns the input unchanged (same array) when nothing is missing,
 * with < 2 rows, an unparseable label, a row off the step grid, or more than DENSIFY_MAX_BUCKETS buckets.
 */
export function densifyBuckets<R extends Record<string, unknown>>(
  rows: R[],
  intervalKey: TimelineIntervalKey,
  valueKeys: readonly string[],
): R[] {
  if (rows.length < 2) return rows;
  const byMs = new Map<number, R>();
  let shape: LabelShape | null = null;
  let lo = Infinity;
  let hi = -Infinity;
  for (const r of rows) {
    const p = parseBucketLabel(r.bucket);
    if (!p || byMs.has(p.ms)) return rows;
    shape ??= p.shape;
    byMs.set(p.ms, r);
    lo = Math.min(lo, p.ms);
    hi = Math.max(hi, p.ms);
  }
  if (!shape) return rows;
  const first = new Date(lo);
  const out: R[] = [];
  for (let k = 0; ; k++) {
    const t = nthBucket(first, intervalKey, k);
    if (!Number.isFinite(t) || t > hi) break;
    if (out.length >= DENSIFY_MAX_BUCKETS) return rows;
    const existing = byMs.get(t);
    if (existing) {
      out.push(existing);
      byMs.delete(t);
    } else {
      const filler: Record<string, unknown> = { bucket: formatBucketLabel(t, shape) };
      for (const key of valueKeys) filler[key] = null;
      out.push(filler as R);
    }
  }
  // A row off the step grid (unexpected bucketing) → leave the data alone rather than drop it.
  if (byMs.size > 0 || out.length === rows.length) return rows;
  return out;
}

/**
 * Player ON (densified data): a bucket whose neighbours are both empty has no line segment to draw, so it would
 * be invisible. True when row `index` has a value for `key` and neither neighbour does — the renderer draws a dot.
 */
export function isLonePoint(rows: readonly Record<string, unknown>[], index: number, key: string): boolean {
  const has = (i: number) => {
    const v = rows[i]?.[key];
    return typeof v === "number" && Number.isFinite(v);
  };
  return has(index) && !has(index - 1) && !has(index + 1);
}
