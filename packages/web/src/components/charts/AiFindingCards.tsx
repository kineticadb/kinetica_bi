// 155: Find insights cards. Plain text only (no HTML). Reuses ai-chat-* classes, btn-primary btn-sm and muted; no new CSS.
import { useAiSessionStore, selectPendingProposal } from "../../store/aiSessionStore";
import { useViewerAiStore, selectEffectiveViewerAi } from "../../store/viewerAiStore";
import { INSIGHT_COPY } from "../../lib/aiSession/chatText";
import { addFinding } from "../../lib/aiSession/insightRunner";
import type { AskContext } from "../../lib/aiSession/askRunner";
import type { TurnInsights } from "../../lib/aiSession/types";

export function AiFindingCards({ ctx, turnId, turnIndex, insights, readOnly }: { ctx: AskContext; turnId: string; turnIndex: number; insights: TurnInsights; readOnly: boolean }) {
  const running = useAiSessionStore((s) => s.run.status === "running");
  const pending = useAiSessionStore((s) => selectPendingProposal(s) !== null);
  const cursor = useAiSessionStore((s) => s.cursor);
  const af = useViewerAiStore(selectEffectiveViewerAi) === "answers_filters";
  return (
    <>
      {insights.filteredColumns.length > 0 && <div className="ai-chat-note muted">{INSIGHT_COPY.filtersNotApplied(insights.filteredColumns)}</div>}
      {insights.findings.map((f) => (
        <div key={f.index} className="ai-chat-turn">
          <div className="ai-chat-bubble ai-chat-bubble--ai">
            <strong>{f.headline}</strong>
            <div>{f.explanation}</div>
            {!af && <div className="muted">{f.addable ? f.chart : INSIGHT_COPY.noChart}</div>}
          </div>
          {!readOnly && !af && f.addable &&
            (f.status === "expired" ? (
              <div className="ai-chat-note muted">{INSIGHT_COPY.expired}</div>
            ) : (
              <>
                <div className="ai-chat-turn-actions">
                  <button
                    type="button"
                    className="btn-primary btn-sm"
                    disabled={f.status !== "idle" || running || pending || turnIndex > cursor}
                    onClick={() => void addFinding(ctx, turnId, f.index)}
                  >
                    {f.status === "busy" ? INSIGHT_COPY.adding : f.status === "added" ? INSIGHT_COPY.added : INSIGHT_COPY.addChart}
                  </button>
                </div>
                {f.reason && <div className="ai-chat-note muted">{f.reason}</div>}
              </>
            ))}
        </div>
      ))}
      {af && insights.findings.length > 0 && <div className="ai-chat-note muted">{INSIGHT_COPY.afNote}</div>}
    </>
  );
}
