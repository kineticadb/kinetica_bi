// 137: the ask runner. Owns the AbortController and every store transition of one AI answer.
// Asks start ONLY from user handlers (click/Enter), never from effects: StrictMode double-invokes
// effects and would POST twice (quota).
//
// Ops are applied only from a `result` event, atomically, through applyAiTurn. Error, cancel and a
// lost connection apply zero ops. A late result after reset() (Discard / dashboard switch) is
// dropped by the epoch check.
import { VIEWER_AI_OFF_CODE, VIEWER_AI_AF_REASON } from "@kinetica-bi/shared";
import type { AiClarification, AskRequest, AskResultEvent } from "@kinetica-bi/shared";
import { useViewerAiStore } from "../../store/viewerAiStore";
import { useAiSessionStore, hasPendingProposal } from "../../store/aiSessionStore";
import { useToastStore } from "../../store/toast";
import { streamAsk, AskHttpError, AI_CONNECTION_LOST } from "./askStream";
import { buildAskRequest } from "./buildAskRequest";
import { friendlyProgressLabel, AI_CHAT_COPY, INSIGHT_COPY } from "./chatText";
import { applyAiTurn } from "../aiOps/applyAiTurn";
import type { StarterTable } from "./starterQuestions";
import type { SessionBaseline, TurnChat } from "./types";

export type AskContext = {
  dashboardId: number;
  getBaseline(): SessionBaseline; // saved dashboard baseline (same as the dev harness)
  getSnapshot(): AskRequest["snapshot"]; // effective dashboard at the cursor (buildAskSnapshot)
  tables: readonly StarterTable[]; // for starters / fallback follow-ups
};
export type AskPick = { turnIndex: number; clarificationIndex: number; optionId: string; approveRemoval?: boolean };

const RETRYABLE_CODES = ["AI_PROVIDER_ERROR", "AI_INTERNAL", "AI_TIMEOUT", "AI_CONNECTION_LOST", "AI_BUSY"];

let controller: AbortController | null = null;
let cancelled = false;

/** The user-visible reply text for a clicked choice (D-11). */
export function choiceQuestion(c: AiClarification, optionId: string): string {
  const opt = c.options.find((o) => o.id === optionId);
  if (c.kind === "confirm_remove") return optionId === "yes" ? "Yes, remove it" : "No, keep it";
  if (c.kind === "choose_map") return `Use the map "${opt?.label ?? optionId}" (widget ${optionId})`;
  return opt?.label ?? optionId;
}

export function cancelAsk(): void {
  if (!controller) return;
  cancelled = true;
  controller.abort();
}

function applyResult(ctx: AskContext, question: string, r: AskResultEvent, filteredColumns: string[]): void {
  // 150: a proposal is NOT folded: no filters, no views, no highlight, no edit lock until Apply.
  if (r.proposed) {
    useAiSessionStore.getState().applyTurn(
      {
        prompt: question,
        answer: r.text,
        ops: [],
        chat: {
          status: "ok",
          answerId: r.answerId,
          followUps: r.followUps ?? [],
          clarifications: r.clarifications,
          skipped: r.skipped,
          applied: [],
          proposal: { ops: [...r.ops], ticked: r.ops.map((_, i) => i), status: "pending" },
          ...(r.queries && r.queries.length > 0 ? { queries: r.queries } : {}),
        },
      },
      ctx.getBaseline(),
    );
    return;
  }
  // 138: one apply path shared with the DEV harness (session turn + filters + deltas + outline + notes).
  applyAiTurn(
    {
      prompt: question,
      answer: r.text,
      ops: r.ops,
      chat: {
        status: "ok",
        answerId: r.answerId,
        followUps: r.followUps ?? [],
        clarifications: r.clarifications,
        skipped: r.skipped,
        applied: r.applied ?? [],
        ...(r.queries && r.queries.length > 0 ? { queries: r.queries } : {}),
        ...(r.findings !== undefined
          ? { mode: "insights" as const, insights: { findings: r.findings.map((f) => ({ ...f, status: "idle" as const })), filteredColumns } }
          : {}),
      },
    },
    ctx.getBaseline(),
  );
}

/** 152: the widget learns the mode on load and on a mode refusal (no polling). */
export function noteViewerAiReasons(dashboardId: number, reasons: readonly string[]): void {
  if (reasons.includes(VIEWER_AI_AF_REASON)) useViewerAiStore.getState().switchMode(dashboardId, "answers_filters");
}

function recordError(baseline: SessionBaseline, question: string, err: { code: string; message: string }, status?: number, mode?: "insights"): void {
  const store = useAiSessionStore.getState();
  const noAccess = err.code === "PERMISSION_DENIED" || status === 403;
  const message = noAccess ? AI_CHAT_COPY.noAccess : err.message;
  if (!noAccess) useToastStore.getState().showToast(message, "error"); // apiFetch already toasts a 403
  const retryable = status === 429 ? false : !noAccess && RETRYABLE_CODES.includes(err.code);
  const chat: TurnChat = { status: "error", errorCode: err.code, message, retryable, ...(mode ? { mode } : {}) };
  store.applyTurn({ prompt: question, ops: [], chat }, baseline);
}

export async function runAsk(ctx: AskContext, question: string, opts?: { pick?: AskPick; mode?: "insights" }): Promise<void> {
  const q = question.trim();
  const store = useAiSessionStore.getState();
  if (!q || store.run.status === "running" || hasPendingProposal()) return;
  if (opts?.pick) {
    if (opts.pick.approveRemoval) store.approveRemoval();
    store.markChoicePicked(opts.pick.turnIndex, {
      clarificationIndex: opts.pick.clarificationIndex,
      optionId: opts.pick.optionId,
    });
  }
  const epoch0 = store.epoch;
  store.startRun(q);
  store.setDraft("");
  const s = useAiSessionStore.getState();
  const body = buildAskRequest({
    dashboardId: ctx.dashboardId,
    question: q,
    snapshot: ctx.getSnapshot(),
    turns: s.turns,
    cursor: s.cursor,
    removalApproved: s.removalApproved,
    savedTurns: s.savedTurns,
    ...(opts?.mode ? { mode: opts.mode } : {}),
  });
  const filteredColumns = [...new Set(body.snapshot.filters.map((f) => f.column))].sort();
  const ctl = new AbortController();
  controller = ctl;
  cancelled = false;

  let result: AskResultEvent | null = null;
  let failure: { code: string; message: string; status?: number } | null = null;
  try {
    for await (const ev of streamAsk(body, ctl.signal)) {
      if (ev.event === "status" || ev.event === "step") {
        const cur = useAiSessionStore.getState().run.line;
        const insightChart = opts?.mode === "insights" && ev.event === "step" && (ev.data.tool === "add_widget" || ev.data.tool === "add_dynamic_view");
        useAiSessionStore.getState().updateRun(insightChart ? INSIGHT_COPY.preparingChart : (friendlyProgressLabel(ev) ?? cur), ev.event === "status" ? ev.data.seconds : undefined);
      } else if (ev.event === "result") result = ev.data;
      else if (ev.event === "error") failure = { code: ev.data.code, message: ev.data.message };
    }
    if (!result && !failure) failure = { ...AI_CONNECTION_LOST };
  } catch (e) {
    if (ctl.signal.aborted) {
      /* user cancel; handled below */
    } else if (e instanceof AskHttpError) {
      failure = { code: e.code, message: e.message, status: e.status };
    } else {
      failure = { ...AI_CONNECTION_LOST };
    }
  }

  const cur = useAiSessionStore.getState();
  if (cur.epoch !== epoch0) {
    if (controller === ctl) controller = null;
    return; // reset() already cleared the run; drop the late outcome
  }
  if (ctl.signal.aborted || cancelled) {
    cur.applyTurn({ prompt: q, ops: [], chat: { status: "cancelled" } }, ctx.getBaseline());
    useAiSessionStore.getState().setDraft(q);
  } else if (result) {
    applyResult(ctx, q, result, filteredColumns);
    noteViewerAiReasons(ctx.dashboardId, result.skipped.flatMap((s) => s.reasons));
  } else if (failure && failure.code === VIEWER_AI_OFF_CODE) {
    // 152: the ask never ran; no error turn, no toast - the tile switches to the Off line
    useViewerAiStore.getState().switchMode(ctx.dashboardId, "off");
  } else if (failure && failure.status !== 401) {
    recordError(ctx.getBaseline(), q, failure, failure.status, opts?.mode);
  }
  useAiSessionStore.getState().endRun();
  if (controller === ctl) controller = null;
  cancelled = false;
}
