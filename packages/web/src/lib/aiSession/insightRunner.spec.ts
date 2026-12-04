import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../api/client", async (orig) => ({
  ...(await orig<object>()),
  addAiInsight: vi.fn(),
}));

import { addAiInsight } from "../../api/client";
import { addFinding } from "./insightRunner";
import { INSIGHT_COPY } from "./chatText";
import { planUndo } from "./undoPlan";
import { undoAiOps } from "../aiOps/undoAiOp";
import type { AskContext } from "./askRunner";
import { useAiSessionStore } from "../../store/aiSessionStore";
import { useToastStore } from "../../store/toast";
import { useViewerAiStore, selectEffectiveViewerAi } from "../../store/viewerAiStore";
import { baselineFixture, addWidgetOp } from "../../test/aiSessionHarness";

const st = () => useAiSessionStore.getState();
const baseline = baselineFixture();
const snap = { widgets: [], layers: [], dynamicViews: [], filters: [] };
const ctx: AskContext = { dashboardId: 1, getBaseline: () => baseline, getSnapshot: () => snap, tables: [] };
const toasts = () => useToastStore.getState().toasts.map((t) => t.message);

const finding = (index: number, headline: string, chart: string | null) => ({
  index,
  headline,
  explanation: `why ${headline}`,
  addable: chart !== null,
  chart: chart ?? "",
});

function seed(answerId: number | null = 42): string {
  const { turnId } = st().applyTurn(
    {
      prompt: "Find insights",
      answer: "Here are some findings.",
      ops: [],
      chat: {
        status: "ok",
        ...(answerId === null ? {} : { answerId }),
        mode: "insights",
        insights: {
          findings: [
            { ...finding(0, "A", "Bar: a"), status: "idle" },
            { ...finding(1, "B", "Bar: b"), status: "idle" },
            { ...finding(2, "C", null), status: "idle" },
          ],
          filteredColumns: [],
        },
      },
    } as never,
    baseline,
  );
  return turnId;
}
const added = (title = "Avg fare", headline = "A", chart = "Bar: a") => ({
  outcome: "added" as const,
  accepted: [addWidgetOp(-1, "records", title)],
  applied: [`Added records "${title}" below existing content`],
  headline,
  chart,
});
const status = (i: number) => st().turns[0].chat!.insights!.findings[i];

beforeEach(() => {
  st().reset();
  useViewerAiStore.getState().set({ dashboardId: 1, mode: "session_only", restricted: true });
  vi.clearAllMocks();
  useToastStore.setState({ toasts: [], _lastShown: new Map() });
});

describe("insightRunner addFinding", () => {
  it("INSRUN-1: added appends its own turn and marks the finding added", async () => {
    const id = seed();
    vi.mocked(addAiInsight).mockResolvedValueOnce({ ok: true, data: added() });
    await addFinding(ctx, id, 0);
    expect(addAiInsight).toHaveBeenCalledWith(42, { index: 0, snapshot: snap });
    expect(st().turns).toHaveLength(2);
    const t = st().turns[1];
    expect(t.prompt).toBe("Add chart: A");
    expect(t.answer).toBe("Added: Bar: a");
    expect(t.chat?.applied).toHaveLength(1);
    expect(t.chat?.insightAdd).toBe(true);
    expect(t.chat?.answerId).toBeUndefined();
    expect(st().cursor).toBe(1);
    expect(st().turns[0].id).toBe(id);
    expect(status(0).status).toBe("added");
    expect(status(1).status).toBe("idle");
    expect(st().derived.addedWidgets).toHaveLength(1);
  });

  it("INSRUN-2: per-step undo removes only the added chart; the next finding appends another turn", async () => {
    const id = seed();
    vi.mocked(addAiInsight).mockResolvedValueOnce({ ok: true, data: added() });
    await addFinding(ctx, id, 0);
    const plan = planUndo(baseline, st(), { turnId: st().turns[1].id, entryIndex: 0 });
    expect(plan).not.toBeNull();
    undoAiOps(plan!.refs, baseline);
    expect(st().derived.addedWidgets).toHaveLength(0);
    expect(st().turns).toHaveLength(2);
    expect(status(1).status).toBe("idle");
    vi.mocked(addAiInsight).mockResolvedValueOnce({ ok: true, data: added("Other", "B", "Bar: b") });
    await addFinding(ctx, id, 1);
    expect(st().turns).toHaveLength(3);
    expect(st().turns[2].prompt).toBe("Add chart: B");
  });

  it("INSRUN-3: server refusals map to finding states", async () => {
    const id = seed();
    vi.mocked(addAiInsight).mockResolvedValueOnce({ ok: false, status: 410 });
    await addFinding(ctx, id, 0);
    expect(status(0).status).toBe("expired");

    vi.mocked(addAiInsight).mockResolvedValueOnce({ ok: false, status: 423, code: "AI_VIEWER_OFF" });
    await addFinding(ctx, id, 1);
    expect(status(1).status).toBe("expired");
    expect(selectEffectiveViewerAi(useViewerAiStore.getState())).toBe("off");

    useViewerAiStore.getState().switchMode(1, "session_only");
    st().setFindingStatus(id, 1, { status: "idle" });
    vi.mocked(addAiInsight).mockResolvedValueOnce({ ok: false, status: 403, code: "AI_INSIGHT_VIEWER_AF" });
    await addFinding(ctx, id, 1);
    expect(status(1).status).toBe("idle");
    expect(selectEffectiveViewerAi(useViewerAiStore.getState())).toBe("answers_filters");

    vi.mocked(addAiInsight).mockResolvedValueOnce({ ok: false, status: 409 });
    await addFinding(ctx, id, 1);
    expect(status(1).status).toBe("added");

    vi.mocked(addAiInsight).mockResolvedValueOnce({ ok: false, status: 500, message: "boom" });
    st().setFindingStatus(id, 0, { status: "idle" });
    await addFinding(ctx, id, 0);
    expect(status(0).status).toBe("idle");
    expect(toasts()).toContain("boom");
    expect(st().turns).toHaveLength(1);

    vi.mocked(addAiInsight).mockResolvedValueOnce({ ok: false, status: 500 });
    await addFinding(ctx, id, 0);
    expect(toasts()).toContain(INSIGHT_COPY.addFailed);
  });

  it("INSRUN-4: outcome none keeps the finding addable with the reason", async () => {
    const id = seed();
    vi.mocked(addAiInsight).mockResolvedValueOnce({
      ok: true,
      data: { outcome: "none", failed: [{ label: "bar", stage: "live_schema", reasons: ["column fare not found"] }] },
    });
    await addFinding(ctx, id, 0);
    expect(status(0).status).toBe("idle");
    expect(status(0).reason).toBe(INSIGHT_COPY.notAdded(["column fare not found"]));
    expect(st().turns).toHaveLength(1);
  });

  it("INSRUN-5: network failure toasts; a reset mid-flight drops the late response", async () => {
    const id = seed();
    vi.mocked(addAiInsight).mockRejectedValueOnce(new Error("net"));
    await addFinding(ctx, id, 0);
    expect(status(0).status).toBe("idle");
    expect(toasts()).toContain(INSIGHT_COPY.addFailed);

    let resolve!: (v: Awaited<ReturnType<typeof addAiInsight>>) => void;
    vi.mocked(addAiInsight).mockReturnValueOnce(new Promise((r) => (resolve = r)));
    const p = addFinding(ctx, id, 1);
    st().reset();
    resolve({ ok: true, data: added("X", "B", "Bar: b") });
    await p;
    expect(st().turns).toHaveLength(0);
  });

  it("INSRUN-6: guards make no call", async () => {
    const id = seed();
    await addFinding(ctx, id, 2); // not addable
    st().setFindingStatus(id, 0, { status: "added" });
    await addFinding(ctx, id, 0); // not idle
    st().startRun("q");
    await addFinding(ctx, id, 1); // running
    st().endRun();
    expect(addAiInsight).not.toHaveBeenCalled();

    st().reset();
    const id2 = seed(null); // no answerId
    await addFinding(ctx, id2, 0);
    expect(addAiInsight).not.toHaveBeenCalled();

    st().reset();
    const id3 = seed();
    st().applyTurn({ prompt: "x", answer: "y", ops: [] }, baseline);
    st().setCursor(-1, baseline); // reverted before the findings turn
    await addFinding(ctx, id3, 0);
    expect(addAiInsight).not.toHaveBeenCalled();

    st().reset();
    const id4 = st().applyTurn(
      { prompt: "p", answer: "a", ops: [], chat: { status: "ok", answerId: 9, mode: "insights", insights: { findings: [{ ...finding(0, "A", "Bar: a"), status: "idle" }], filteredColumns: [] }, proposal: { ops: [addWidgetOp(-1)], ticked: [0], status: "pending" } } } as never,
      baseline,
    ).turnId;
    await addFinding(ctx, id4, 0); // proposal pending
    expect(addAiInsight).not.toHaveBeenCalled();
  });

  it("INSRUN-7: the finding is busy while the request is in flight", async () => {
    const id = seed();
    let resolve!: (v: Awaited<ReturnType<typeof addAiInsight>>) => void;
    vi.mocked(addAiInsight).mockReturnValueOnce(new Promise((r) => (resolve = r)));
    const p = addFinding(ctx, id, 0);
    expect(status(0).status).toBe("busy");
    resolve({ ok: true, data: added() });
    await p;
    expect(status(0).status).toBe("added");
  });
});
