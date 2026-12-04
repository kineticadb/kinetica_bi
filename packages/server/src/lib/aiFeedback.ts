// Phase 149 (FEEDBACK-V22-01): answer ratings on ai_audit and per-user AI preferences. The note is user text: never log it, never send it to a provider.
import type Database from "better-sqlite3";
import { db } from "../db";

export const AI_RATING_REASONS = ["wrong_data", "wrong_chart", "not_what_asked", "other"] as const;
export type AiRatingReason = (typeof AI_RATING_REASONS)[number];
export type AiRating = "up" | "down";
export const AI_RATING_NOTE_MAX = 500;
/** 150: outcomes of a finished, rateable answer; a not_decided proposal is not one yet. Constants only, safe to inline in SQL. */
export const RATEABLE_OUTCOMES = ["ok", "applied", "partly_applied", "rejected"] as const;
export const RATEABLE_OUTCOME_SQL = `(${RATEABLE_OUTCOMES.map((o) => `'${o}'`).join(",")})`;
export type RateResult = "ok" | "not_found" | "not_rateable";

export function rateAiAnswer(
  input: { auditId: number; username: string; rating: AiRating | null; reasons?: readonly AiRatingReason[]; note?: string; now: number },
  conn: Database.Database = db,
): RateResult {
  const down = input.rating === "down";
  const picked = down ? AI_RATING_REASONS.filter((c) => input.reasons?.includes(c)) : [];
  const note = down ? (input.note ?? "").trim() : "";
  const info = conn
    .prepare(
      `UPDATE ai_audit SET rating=@rating, rating_reasons=@reasons, rating_note=@note, rated_ts_ms=@now
       WHERE id=@id AND lower(username)=lower(@user) AND status='final' AND outcome IN ${RATEABLE_OUTCOME_SQL}
         AND COALESCE(kind,'ask') IN ('ask','generate','insights')
         AND (request_id IS NULL OR (request_id NOT LIKE 'keep-%' AND request_id NOT LIKE 'mcp-%'))`,
    )
    .run({
      rating: input.rating,
      reasons: picked.length ? JSON.stringify(picked) : null,
      note: note || null,
      now: input.now,
      id: input.auditId,
      user: input.username,
    });
  if (info.changes > 0) return "ok";
  const own = conn.prepare("SELECT 1 FROM ai_audit WHERE id=? AND lower(username)=lower(?)").get(input.auditId, input.username);
  return own ? "not_rateable" : "not_found";
}

export type AiPrefs = { showRatingButtons: boolean; approveFirst: boolean };
export const AI_PREFS_DEFAULTS: AiPrefs = { showRatingButtons: true, approveFirst: false };

export function getAiPrefs(username: string, conn: Database.Database = db): AiPrefs {
  const row = conn.prepare("SELECT show_rating_buttons, approve_first FROM ai_user_prefs WHERE username = lower(?)").get(username) as
    | { show_rating_buttons: number; approve_first: number }
    | undefined;
  return {
    showRatingButtons: row ? row.show_rating_buttons === 1 : AI_PREFS_DEFAULTS.showRatingButtons,
    approveFirst: row ? row.approve_first === 1 : AI_PREFS_DEFAULTS.approveFirst,
  };
}

export function setAiPrefs(username: string, patch: Partial<AiPrefs>, now: number, conn: Database.Database = db): AiPrefs {
  const merged: AiPrefs = { ...getAiPrefs(username, conn), ...patch };
  conn
    .prepare(
      `INSERT INTO ai_user_prefs (username, show_rating_buttons, approve_first, updated_ms) VALUES (lower(@u), @s, @a, @now)
       ON CONFLICT(username) DO UPDATE SET show_rating_buttons = excluded.show_rating_buttons, approve_first = excluded.approve_first, updated_ms = excluded.updated_ms`,
    )
    .run({ u: username, s: merged.showRatingButtons ? 1 : 0, a: merged.approveFirst ? 1 : 0, now });
  return merged;
}
