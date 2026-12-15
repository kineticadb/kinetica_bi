// Phase 174 (TPLAY-V26-01/03): pure frame + window maths for the timeline player.
//
// A frame is an index range {start, end} into the timeline's bucket labels. The committed BETWEEN is
// [buckets[start], buckets[end]] — exactly the drag gesture's shape (bucket labels), so a window that is
// "w buckets wide" spans end - start = w label steps. "1 bucket" = two adjacent labels.

import { describe, it, expect } from "vitest";
import {
  bandToBucketRange,
  startFrame,
  nextFrame,
  prevFrame,
  stepFrame,
  isLastFrame,
  frameLabels,
  excludeOwnTimelineBand,
  isPlayerControlsOn,
  PLAYER_SPEEDS_S,
  DEFAULT_PLAYER_MODE,
  DEFAULT_PLAYER_SPEED_S,
} from "./timelinePlayer";
import type { ActiveFilter } from "../store/filterStore";

const B = ["2024-01-01", "2024-01-02", "2024-01-03", "2024-01-04", "2024-01-05", "2024-01-06"];
const N = B.length; // 6 → last index 5

describe("timelinePlayer defaults (TPLAY-V26-01)", () => {
  it("TP-D1: speeds are 0.5 / 1 / 2 / 4 s; session defaults are Sliding / 1 s", () => {
    expect([...PLAYER_SPEEDS_S]).toEqual([0.5, 1, 2, 4]);
    expect(DEFAULT_PLAYER_MODE).toBe("sliding");
    expect(DEFAULT_PLAYER_SPEED_S).toBe(1);
  });

  it("TP-D2: Player controls is OFF unless the config explicitly says true", () => {
    expect(isPlayerControlsOn(undefined)).toBe(false);
    expect(isPlayerControlsOn({})).toBe(false);
    expect(isPlayerControlsOn({ playerControls: false })).toBe(false);
    expect(isPlayerControlsOn({ playerControls: "true" })).toBe(false);
    expect(isPlayerControlsOn({ playerControls: true })).toBe(true);
  });
});

describe("bandToBucketRange", () => {
  it("TP-B1: no band → null", () => {
    expect(bandToBucketRange(B, null)).toBeNull();
  });

  it("TP-B2: band on exact bucket labels → their indices", () => {
    expect(bandToBucketRange(B, ["2024-01-02", "2024-01-04"])).toEqual({ start: 1, end: 3 });
  });

  it("TP-B3: band between labels snaps inward (first label ≥ lo, last label ≤ hi)", () => {
    expect(bandToBucketRange(B, ["2024-01-01 12:00", "2024-01-04 06:00"])).toEqual({ start: 1, end: 3 });
  });

  it("TP-B4: band outside the buckets → null", () => {
    expect(bandToBucketRange(B, ["2023-01-01", "2023-02-01"])).toBeNull();
    expect(bandToBucketRange(B, ["2025-01-01", "2025-02-01"])).toBeNull();
  });

  it("TP-B5: empty bucket list → null", () => {
    expect(bandToBucketRange([], ["2024-01-01", "2024-01-02"])).toBeNull();
  });
});

describe("startFrame (TPLAY-V26-03)", () => {
  it("TP-S1: fewer than 2 buckets → nothing to play", () => {
    expect(startFrame(0, null, "sliding")).toBeNull();
    expect(startFrame(1, null, "cumulative")).toBeNull();
  });

  it("TP-S2: Sliding, no band → a 1-bucket window at the first bucket", () => {
    expect(startFrame(N, null, "sliding")).toEqual({ start: 0, end: 1 });
  });

  it("TP-S3: Sliding, with a band → the band's own position and width", () => {
    expect(startFrame(N, { start: 1, end: 3 }, "sliding")).toEqual({ start: 1, end: 3 });
  });

  it("TP-S4: Sliding, band at the end → restart at the first bucket, keeping the band's width", () => {
    expect(startFrame(N, { start: 3, end: 5 }, "sliding")).toEqual({ start: 0, end: 2 });
  });

  it("TP-S5: Sliding, a single-label band counts as 1 bucket wide", () => {
    expect(startFrame(N, { start: 2, end: 2 }, "sliding")).toEqual({ start: 2, end: 3 });
  });

  it("TP-S6: Cumulative, no band → start fixed at the first bucket, 1 bucket wide", () => {
    expect(startFrame(N, null, "cumulative")).toEqual({ start: 0, end: 1 });
  });

  it("TP-S7: Cumulative, with a band → first bucket to the band's end", () => {
    expect(startFrame(N, { start: 2, end: 3 }, "cumulative")).toEqual({ start: 0, end: 3 });
  });

  it("TP-S8: Cumulative, band ending at the last bucket → restart from the first bucket", () => {
    expect(startFrame(N, { start: 0, end: 5 }, "cumulative")).toEqual({ start: 0, end: 1 });
  });
});

describe("nextFrame / isLastFrame (TPLAY-V26-03/05)", () => {
  it("TP-N1: Sliding moves the whole window 1 bucket and keeps its width", () => {
    expect(nextFrame(N, { start: 1, end: 3 }, "sliding")).toEqual({ start: 2, end: 4 });
  });

  it("TP-N2: Cumulative keeps the start at the first bucket and grows the end by 1", () => {
    expect(nextFrame(N, { start: 0, end: 3 }, "cumulative")).toEqual({ start: 0, end: 4 });
  });

  it("TP-N3: at the last bucket there is no next frame (playback stops)", () => {
    expect(isLastFrame(N, { start: 3, end: 5 })).toBe(true);
    expect(nextFrame(N, { start: 3, end: 5 }, "sliding")).toBeNull();
    expect(nextFrame(N, { start: 0, end: 5 }, "cumulative")).toBeNull();
    expect(isLastFrame(N, { start: 2, end: 4 })).toBe(false);
  });

  it("TP-N4: a full Sliding run from no band visits every 1-bucket window and ends on the last bucket", () => {
    const seen: string[] = [];
    let f = startFrame(N, null, "sliding");
    while (f) {
      seen.push(frameLabels(B, f).join(".."));
      f = nextFrame(N, f, "sliding");
    }
    expect(seen).toEqual([
      "2024-01-01..2024-01-02",
      "2024-01-02..2024-01-03",
      "2024-01-03..2024-01-04",
      "2024-01-04..2024-01-05",
      "2024-01-05..2024-01-06",
    ]);
  });

  it("TP-N5: a full Cumulative run from a band grows to the last bucket", () => {
    const ends: number[] = [];
    let f = startFrame(N, { start: 1, end: 2 }, "cumulative");
    while (f) {
      expect(f.start).toBe(0);
      ends.push(f.end);
      f = nextFrame(N, f, "cumulative");
    }
    expect(ends).toEqual([2, 3, 4, 5]);
  });

  it("TP-N6: switching mode mid-run: Sliding next from a cumulative window keeps its width", () => {
    expect(nextFrame(N, { start: 0, end: 2 }, "sliding")).toEqual({ start: 1, end: 3 });
    // and Cumulative next from a sliding window anchors back to the first bucket
    expect(nextFrame(N, { start: 2, end: 3 }, "cumulative")).toEqual({ start: 0, end: 4 });
  });
});

describe("prevFrame / stepFrame (step buttons)", () => {
  it("TP-P1: Sliding back moves the window 1 bucket earlier; none before the first bucket", () => {
    expect(prevFrame(N, { start: 2, end: 4 }, "sliding")).toEqual({ start: 1, end: 3 });
    expect(prevFrame(N, { start: 0, end: 2 }, "sliding")).toBeNull();
  });

  it("TP-P2: Cumulative back shrinks the end by 1; never below 1 bucket", () => {
    expect(prevFrame(N, { start: 0, end: 3 }, "cumulative")).toEqual({ start: 0, end: 2 });
    expect(prevFrame(N, { start: 0, end: 1 }, "cumulative")).toBeNull();
  });

  it("TP-P3: step forward with no band → the start frame; step back with no band → nothing", () => {
    expect(stepFrame(N, null, "sliding", 1)).toEqual({ start: 0, end: 1 });
    expect(stepFrame(N, null, "cumulative", 1)).toEqual({ start: 0, end: 1 });
    expect(stepFrame(N, null, "sliding", -1)).toBeNull();
  });

  it("TP-P4: step from a band in each direction", () => {
    expect(stepFrame(N, { start: 1, end: 3 }, "sliding", 1)).toEqual({ start: 2, end: 4 });
    expect(stepFrame(N, { start: 1, end: 3 }, "sliding", -1)).toEqual({ start: 0, end: 2 });
    expect(stepFrame(N, { start: 3, end: 5 }, "sliding", 1)).toBeNull();
    expect(stepFrame(N, { start: 1, end: 3 }, "cumulative", 1)).toEqual({ start: 0, end: 4 });
  });

  it("TP-P5: fewer than 2 buckets → no steps at all", () => {
    expect(stepFrame(1, null, "sliding", 1)).toBeNull();
    expect(stepFrame(0, { start: 0, end: 0 }, "sliding", -1)).toBeNull();
  });
});

describe("frameLabels (TPLAY-V26-02)", () => {
  it("TP-L1: a frame commits the bucket labels at its two ends", () => {
    expect(frameLabels(B, { start: 2, end: 4 })).toEqual(["2024-01-03", "2024-01-05"]);
  });
});

describe("excludeOwnTimelineBand", () => {
  const own: ActiveFilter = { column: "t", value: ["a", "b"], dataType: "datetime", operator: "between", sourceWidgetId: 7, addedAt: 1 };
  const other: ActiveFilter = { column: "c", value: "x", dataType: "string", sourceWidgetId: 8, addedAt: 2 };

  it("TP-X1: a timeline with Player controls ON is not narrowed by its own band", () => {
    const w = { id: 7, type: "timeline", config: { playerControls: true } };
    expect(excludeOwnTimelineBand(w, [own, other])).toEqual([other]);
  });

  it("TP-X2: Player controls OFF (default) → filters unchanged (existing self-narrowing kept)", () => {
    const filters = [own, other];
    expect(excludeOwnTimelineBand({ id: 7, type: "timeline", config: {} }, filters)).toBe(filters);
    expect(excludeOwnTimelineBand({ id: 7, type: "timeline", config: { playerControls: false } }, filters)).toBe(filters);
  });

  it("TP-X3: other widget types are never affected", () => {
    const filters = [own, other];
    expect(excludeOwnTimelineBand({ id: 7, type: "bar", config: { playerControls: true } }, filters)).toBe(filters);
  });
});

// ---------------------------------------------------------------------------
// TPLAY-V26-07: Zoom to band / Full range — the zoom range + the Sliding full-cover rule.
// ---------------------------------------------------------------------------
import {
  zoomFromBand,
  bandCoversVisible,
  playerBand,
  canZoomToBand,
  zoomRangeLabel,
  type TimelineZoom,
} from "./timelinePlayer";
import { INTERVAL_LADDER, type TimelineInterval } from "./timelineBin";

const IV = (key: string) => INTERVAL_LADDER.find((i) => i.key === key)! as TimelineInterval;

describe("zoomFromBand (TPLAY-V26-07)", () => {
  it("TZ1: month band → start = band start, end = band end label, endExclusive = end + one month", () => {
    expect(zoomFromBand(["2024-01-01 00:00:00", "2024-03-01 00:00:00"], IV("month"))).toEqual({
      start: "2024-01-01 00:00:00",
      end: "2024-03-01 00:00:00",
      endExclusive: "2024-04-01 00:00:00",
    });
  });

  it("TZ2: calendar-exact for year / quarter / week / day / hour / minute (month lengths, leap years)", () => {
    expect(zoomFromBand(["2020-01-01 00:00:00", "2023-01-01 00:00:00"], IV("year"))?.endExclusive).toBe("2024-01-01 00:00:00");
    expect(zoomFromBand(["2024-01-01 00:00:00", "2024-10-01 00:00:00"], IV("quarter"))?.endExclusive).toBe("2025-01-01 00:00:00");
    expect(zoomFromBand(["2023-11-01 00:00:00", "2024-01-01 00:00:00"], IV("month"))?.endExclusive).toBe("2024-02-01 00:00:00");
    expect(zoomFromBand(["2024-02-05 00:00:00", "2024-02-26 00:00:00"], IV("week"))?.endExclusive).toBe("2024-03-04 00:00:00");
    expect(zoomFromBand(["2024-02-01 00:00:00", "2024-02-28 00:00:00"], IV("day"))?.endExclusive).toBe("2024-02-29 00:00:00");
    expect(zoomFromBand(["2024-12-31 00:00:00", "2024-12-31 23:00:00"], IV("hour"))?.endExclusive).toBe("2025-01-01 00:00:00");
    expect(zoomFromBand(["2024-01-01 10:00:00", "2024-01-01 10:59:00"], IV("minute"))?.endExclusive).toBe("2024-01-01 11:00:00");
  });

  it("TZ3: keeps the label's shape (date-only stays date-only; fractional seconds kept)", () => {
    expect(zoomFromBand(["2024-01-01", "2024-01-05"], IV("day"))?.endExclusive).toBe("2024-01-06");
    expect(zoomFromBand(["2024-01-01 00:00:00.000", "2024-01-05 00:00:00.000"], IV("day"))?.endExclusive).toBe("2024-01-06 00:00:00.000");
  });

  it("TZ4: refuses anything that is not a strict date/time literal (no SQL can ride in on a label)", () => {
    expect(zoomFromBand(["2024-01-01' OR '1'='1", "2024-02-01 00:00:00"], IV("day"))).toBeNull();
    expect(zoomFromBand(["2024-01-01 00:00:00", "2024-02-01 00:00:00; DROP TABLE x"], IV("day"))).toBeNull();
    expect(zoomFromBand(["1704067200000", "1706745600000"], IV("day"))).toBeNull();
    expect(zoomFromBand(["2024-01-01T00:00:00", "2024-02-01 00:00:00"], IV("day"))).toBeNull();
    expect(zoomFromBand(null, IV("day"))).toBeNull();
    expect(zoomFromBand(["2024-01-01 00:00:00", "2024-02-01 00:00:00"], null)).toBeNull();
  });
});

describe("bandCoversVisible / playerBand — Sliding full-cover rule (TPLAY-V26-07)", () => {
  const ZOOM: TimelineZoom = { start: "2024-01-01", end: "2024-01-03", endExclusive: "2024-01-04" };

  it("TZ5: not zoomed — a band from the first to the last bucket covers the visible range; a narrower one does not", () => {
    expect(bandCoversVisible(B, [B[0], B[5]], null)).toBe(true);
    expect(bandCoversVisible(B, [B[0], B[4]], null)).toBe(false);
    expect(bandCoversVisible(B, null, null)).toBe(false);
  });

  it("TZ6: zoomed — the band that was zoomed to covers the visible range even though finer buckets run past its end label", () => {
    const fine = ["2024-01-01", "2024-01-02", "2024-01-03", "2024-01-03 12:00:00"];
    expect(bandCoversVisible(fine, ["2024-01-01", "2024-01-03"], ZOOM)).toBe(true);
    expect(bandCoversVisible(fine, ["2024-01-02", "2024-01-03"], ZOOM)).toBe(false);
  });

  it("TZ7: Sliding + full cover → Play starts a 1-bucket window at the first visible bucket", () => {
    const band = playerBand(B, [B[0], B[5]], "sliding", null);
    expect(startFrame(N, band, "sliding")).toEqual({ start: 0, end: 1 });
  });

  it("TZ8: Sliding + full cover → Step forward is the first 1-bucket window, Step back is nothing", () => {
    const band = playerBand(B, [B[0], B[5]], "sliding", null);
    expect(stepFrame(N, band, "sliding", 1)).toEqual({ start: 0, end: 1 });
    expect(stepFrame(N, band, "sliding", -1)).toBeNull();
  });

  it("TZ9: Sliding + full cover while zoomed (right after Zoom to band) → 1-bucket window at the first visible bucket", () => {
    const fine = ["2024-01-01", "2024-01-02", "2024-01-03", "2024-01-03 12:00:00"];
    const band = playerBand(fine, ["2024-01-01", "2024-01-03"], "sliding", ZOOM);
    expect(startFrame(fine.length, band, "sliding")).toEqual({ start: 0, end: 1 });
  });

  it("TZ10: a narrower band and Cumulative mode are unchanged (plain bandToBucketRange)", () => {
    expect(playerBand(B, [B[1], B[3]], "sliding", null)).toEqual({ start: 1, end: 3 });
    expect(playerBand(B, [B[0], B[5]], "cumulative", null)).toEqual({ start: 0, end: 5 });
  });
});

describe("canZoomToBand / zoomRangeLabel (TPLAY-V26-07)", () => {
  it("TZ11: only with a band narrower than the visible range, a known interval and safe labels", () => {
    expect(canZoomToBand(B, [B[1], B[3]], null, IV("day"))).toBe(true);
    expect(canZoomToBand(B, null, null, IV("day"))).toBe(false);
    expect(canZoomToBand(B, [B[0], B[5]], null, IV("day"))).toBe(false); // covers everything
    expect(canZoomToBand(B, [B[1], B[3]], null, null)).toBe(false); // no interval yet
    expect(canZoomToBand(B, ["x' OR 1=1", B[3]], null, IV("day"))).toBe(false);
  });

  it("TZ12: the zoom readout trims all-zero time parts", () => {
    expect(zoomRangeLabel({ start: "2024-01-01 00:00:00", end: "2024-03-01 00:00:00", endExclusive: "2024-04-01 00:00:00" }))
      .toBe("2024-01-01 – 2024-03-01");
    expect(zoomRangeLabel({ start: "2024-01-01 10:00:00.000", end: "2024-01-01 12:00:00.000", endExclusive: "2024-01-01 13:00:00.000" }))
      .toBe("2024-01-01 10:00 – 2024-01-01 12:00");
  });
});
