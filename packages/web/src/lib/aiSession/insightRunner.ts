// 155 (INSIGHT-V22-02): Add chart for one finding. Sends only {index, snapshot}; the server re-checks the held chart and returns
// accepted ops, which are folded as a NEW appended turn (never replaceTurnId: research T1) so per-step undo works unchanged.
import { VIEWER_AI_OFF_CODE } from "@kinetica-bi/shared";
import { addAiInsight } from "../../api/client";
import { useAiSessionStore, hasPendingProposal } from "../../store/aiSessionStore";
import { useToastStore } from "../../store/toast";
import { useViewerAiStore } from "../../store/viewerAiStore";
import { applyAiTurn } from "../aiOps/applyAiTurn";
import { INSIGHT_COPY } from "./chatText";
import { noteViewerAiReasons, type AskContext } from "./askRunner";

const toast = (m: string) => useToastStore.getState().showToast(m, "error");
const AF_CODE = "AI_INSIGHT_VIEWER_AF";

export async function addFinding(ctx: AskContext, turnId: string, index: number): Promise<void> {
  const store = useAiSessionStore.getState();
  const ti = store.turns.findIndex((t) => t.id === turnId);
  const chat = store.turns[ti]?.chat;
  const f = chat?.insights?.findings[index];
  if (!f || !chat || typeof chat.answerId !== "number") return;
  if (!f.addable || f.status !== "idle") return;
  if (store.run.status === "running" || hasPendingProposal() || ti > store.cursor) return;
  const answerId = chat.answerId;
  const epoch0 = store.epoch;
  store.setFindingStatus(turnId, index, { status: "busy", reason: undefined });
  let r: Awaited<ReturnType<typeof addAiInsight>>;
  try {
    r = await addAiInsight(answerId, { index, snapshot: ctx.getSnapshot() });
  } catch {
    const cur = useAiSessionStore.getState();
    if (cur.epoch === epoch0) {
      cur.setFindingStatus(turnId, index, { status: "idle" });
      toast(INSIGHT_COPY.addFailed);
    }
    return;
  }
  const cur = useAiSessionStore.getState();
  if (cur.epoch !== epoch0) return; // reset() dropped the session; drop the late response
  if (!r.ok) {
    if (r.code === VIEWER_AI_OFF_CODE) {
      cur.setFindingStatus(turnId, index, { status: "expired" });
      useViewerAiStore.getState().switchMode(ctx.dashboardId, "off");
    } else if (r.code === AF_CODE) {
      cur.setFindingStatus(turnId, index, { status: "idle" });
      useViewerAiStore.getState().switchMode(ctx.dashboardId, "answers_filters");
    } else if (r.status === 410) {
      cur.setFindingStatus(turnId, index, { status: "expired" });
    } else if (r.status === 409) {
      cur.setFindingStatus(turnId, index, { status: "added" });
    } else {
      cur.setFindingStatus(turnId, index, { status: "idle" });
      toast(r.message ?? INSIGHT_COPY.addFailed);
    }
    return;
  }
  if (r.data.outcome === "none") {
    const reasons = r.data.failed.flatMap((x) => x.reasons);
    noteViewerAiReasons(ctx.dashboardId, reasons);
    cur.setFindingStatus(turnId, index, { status: "idle", reason: INSIGHT_COPY.notAdded(reasons.slice(0, 3)) });
    return;
  }
  applyAiTurn(
    {
      prompt: INSIGHT_COPY.addPrompt(f.headline),
      answer: INSIGHT_COPY.addAnswer(r.data.chart),
      ops: r.data.accepted,
      chat: { status: "ok", applied: r.data.applied, followUps: [], insightAdd: true },
    },
    ctx.getBaseline(),
  );
  useAiSessionStore.getState().setFindingStatus(turnId, index, { status: "added" });
}
