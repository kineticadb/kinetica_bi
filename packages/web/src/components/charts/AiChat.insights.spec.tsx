import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, act, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("../../lib/aiSession/askRunner", async () => {
  const actual = await vi.importActual<typeof import("../../lib/aiSession/askRunner")>("../../lib/aiSession/askRunner");
  return { ...actual, runAsk: vi.fn(async () => {}), cancelAsk: vi.fn() };
});
vi.mock("../../lib/aiSession/proposalRunner", () => ({
  toggleProposalTick: vi.fn(),
  applyPendingProposal: vi.fn(async () => {}),
  rejectPendingProposal: vi.fn(async () => {}),
}));
vi.mock("../../lib/aiSession/insightRunner", () => ({ addFinding: vi.fn(async () => {}) }));
const dataAccess: { value: "schema" | "query" | null } = { value: "query" };
vi.mock("../../lib/aiSession/aiAvailability", async () => {
  const actual = await vi.importActual<typeof import("../../lib/aiSession/aiAvailability")>("../../lib/aiSession/aiAvailability");
  return { ...actual, useAiDataAccess: () => dataAccess.value };
});
vi.mock("../../api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../api/client")>()),
  rateAiAnswer: vi.fn(async () => ({ rating: null })),
  getAiPrefs: vi.fn(async () => ({ showRatingButtons: true, approveFirst: false })),
  setAiPrefs: vi.fn(async (p: object) => ({ showRatingButtons: true, approveFirst: false, ...p })),
}));

import type { AskContext } from "../../lib/aiSession/askRunner";
import { runAsk } from "../../lib/aiSession/askRunner";
import { addFinding } from "../../lib/aiSession/insightRunner";
import { useViewerAiStore } from "../../store/viewerAiStore";
import type { TurnFinding } from "../../lib/aiSession/types";
import { AI_CHAT_COPY, INSIGHT_COPY } from "../../lib/aiSession/chatText";
import { useAiSessionStore } from "../../store/aiSessionStore";
import { __resetAiPrefsForTest } from "../../lib/aiSession/aiPrefs";
import { addWidgetOp } from "../../test/aiSessionHarness";
import { AiChat, AiAskBox } from "./AiChat";
import { AI_RATING_COPY } from "./AiRatingRow";

const baseline = { dashboardId: 1, widgets: [], layers: [], dynamicViewIds: [] };
const ctx: AskContext = {
  dashboardId: 1,
  getBaseline: () => baseline,
  getSnapshot: () => ({ widgets: [], layers: [], dynamicViews: [], filters: [] }),
  tables: [{ id: 5, schema: "s", name: "trips", columns: { vendor: "string" } }],
};
const st = () => useAiSessionStore.getState();

const F = (index: number, headline: string, chart: string | null, extra: Partial<TurnFinding> = {}): TurnFinding => ({
  index, headline, explanation: `Because ${headline}`, addable: chart !== null, chart: chart ?? "", status: "idle", ...extra,
} as TurnFinding);

function seedFindings(findings: TurnFinding[], opts: { filteredColumns?: string[]; answer?: string; answerId?: number; followUps?: string[] } = {}): string {
  return st().applyTurn(
    {
      prompt: "Find insights",
      answer: opts.answer ?? "Two things stand out.",
      ops: [],
      chat: {
        status: "ok", answerId: opts.answerId ?? 61, mode: "insights", followUps: opts.followUps ?? [],
        insights: { findings, filteredColumns: opts.filteredColumns ?? [] },
      },
    } as never,
    baseline,
  ).turnId;
}
const three = () => [F(0, "Tips rise at night", "Bar: tips by hour"), F(1, "CMT is biggest", "Bar: trips by vendor"), F(2, "Data starts in May", null)];

beforeEach(() => {
  vi.clearAllMocks();
  useViewerAiStore.getState().reset();
  st().reset();
  __resetAiPrefsForTest();
  dataAccess.value = "query";
});

describe("AiAskBox Find insights button", () => {
  it("INSUI-1: query mode shows an enabled ghost-sm button beside Send that runs an insights ask", async () => {
    render(<AiAskBox ctx={ctx} />);
    const btn = screen.getByRole("button", { name: "Find insights" }) as HTMLButtonElement;
    expect(btn.type).toBe("button");
    expect(btn.className).toBe("ghost-sm");
    expect(btn.disabled).toBe(false);
    expect(btn.title).toBe("");
    expect(btn.form).toBe((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).form);
    await userEvent.click(btn);
    expect(runAsk).toHaveBeenCalledWith(ctx, "Find insights", { mode: "insights" });
  });

  it("INSUI-2: the draft becomes the focus; Enter still sends a plain ask", async () => {
    render(<AiAskBox ctx={ctx} />);
    const ta = screen.getByLabelText("Ask the AI");
    await userEvent.type(ta, "tips");
    await userEvent.click(screen.getByRole("button", { name: "Find insights" }));
    expect(runAsk).toHaveBeenCalledWith(ctx, "Find insights about tips", { mode: "insights" });
    vi.mocked(runAsk).mockClear();
    await userEvent.type(ta, "{Enter}");
    expect(runAsk).toHaveBeenCalledWith(ctx, "tips");
  });

  it("INSUI-3: schema mode disables the button with the reason", () => {
    dataAccess.value = "schema";
    render(<AiChat ctx={ctx} variant="inline" />);
    const btn = screen.getByRole("button", { name: "Find insights" }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(btn.title).toBe(INSIGHT_COPY.needsQuery);
    expect(screen.getByText(INSIGHT_COPY.needsQuery)).toBeTruthy();
  });

  it("INSUI-3b: while the AI config loads the disabled button says it is checking (title only)", () => {
    dataAccess.value = null;
    render(<AiChat ctx={ctx} variant="inline" />);
    const btn = screen.getByRole("button", { name: "Find insights" }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(INSIGHT_COPY.loading).toBe("Checking whether the AI can read data...");
    expect(btn.title).toBe(INSIGHT_COPY.loading);
    expect(screen.queryByText(INSIGHT_COPY.loading)).toBeNull();
    expect(screen.queryByText(INSIGHT_COPY.needsQuery)).toBeNull();
  });

  it("INSUI-4: disabled while a run is going or a proposal is pending", () => {
    const { unmount } = render(<AiAskBox ctx={ctx} />);
    act(() => st().startRun("q"));
    expect((screen.getByRole("button", { name: "Find insights" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
    act(() => st().endRun());
    unmount();
    st().applyTurn(
      { prompt: "p", answer: "a", ops: [], chat: { status: "ok", answerId: 3, proposal: { ops: [addWidgetOp(-1)], ticked: [0], status: "pending" } } } as never,
      baseline,
    );
    render(<AiAskBox ctx={ctx} />);
    expect((screen.getByRole("button", { name: "Find insights" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("INSUI-5: insights={false} renders no Find insights button", () => {
    render(<AiAskBox ctx={ctx} insights={false} />);
    expect(screen.queryByRole("button", { name: "Find insights" })).toBeNull();
    expect(screen.getByRole("button", { name: "Send" })).toBeTruthy();
  });
});

describe("AiChat finding cards", () => {
  it("INSUI-6: headline, explanation, chart line and Add chart per addable finding", async () => {
    const id = seedFindings(three());
    render(<AiChat ctx={ctx} variant="inline" />);
    expect(screen.getByText("Two things stand out.")).toBeTruthy();
    expect(screen.getByText("Tips rise at night").tagName).toBe("STRONG");
    expect(screen.getByText("Because CMT is biggest")).toBeTruthy();
    expect(screen.getByText("Bar: trips by vendor").className).toContain("muted");
    expect(screen.getAllByRole("button", { name: INSIGHT_COPY.addChart })).toHaveLength(2);
    expect(screen.getAllByText(INSIGHT_COPY.noChart)).toHaveLength(1);
    await userEvent.click(screen.getAllByRole("button", { name: INSIGHT_COPY.addChart })[1]);
    expect(addFinding).toHaveBeenCalledWith(ctx, id, 1);
  });

  it("INSUI-7: statuses, reason and disabling", () => {
    const id = seedFindings([
      F(0, "Busy one", "Bar: a", { status: "busy" }),
      F(1, "Added one", "Bar: b", { status: "added" }),
      F(2, "Gone one", "Bar: c", { status: "expired" }),
      F(3, "Retry one", "Bar: d", { reason: "Couldn't add this chart: nope" }),
    ]);
    render(<AiChat ctx={ctx} variant="inline" />);
    expect((screen.getByRole("button", { name: INSIGHT_COPY.adding }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: INSIGHT_COPY.added }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(INSIGHT_COPY.expired)).toBeTruthy();
    expect(screen.getByText("Couldn't add this chart: nope")).toBeTruthy();
    expect((screen.getByRole("button", { name: INSIGHT_COPY.addChart }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getAllByRole("button", { name: INSIGHT_COPY.addChart })).toHaveLength(1);
    // running disables it
    act(() => st().startRun("q"));
    expect((screen.getByRole("button", { name: INSIGHT_COPY.addChart }) as HTMLButtonElement).disabled).toBe(true);
    act(() => st().endRun());
    // reverted before the findings turn
    act(() => {
      st().applyTurn({ prompt: "x", answer: "y", ops: [] }, baseline);
      st().setCursor(-1, baseline);
    });
    expect((screen.getByRole("button", { name: INSIGHT_COPY.addChart }) as HTMLButtonElement).disabled).toBe(true);
    expect(id).toBeTruthy();
  });

  it("INSUI-8: filtered columns note only when filters were active", () => {
    seedFindings(three(), { filteredColumns: ["fare", "zone"] });
    const { unmount } = render(<AiChat ctx={ctx} variant="inline" />);
    expect(screen.getByText("Findings cover all rows; your filters on fare, zone are not applied.")).toBeTruthy();
    unmount();
    st().reset();
    seedFindings(three(), { filteredColumns: [] });
    render(<AiChat ctx={ctx} variant="inline" />);
    expect(screen.queryByText(/Findings cover all rows/)).toBeNull();
  });

  it("INSUI-9: Answers and filters hides Add chart and chart lines and shows one note", () => {
    useViewerAiStore.getState().set({ dashboardId: 1, mode: "answers_filters", restricted: true });
    seedFindings(three());
    const { unmount } = render(<AiChat ctx={ctx} variant="inline" />);
    expect(screen.queryByRole("button", { name: INSIGHT_COPY.addChart })).toBeNull();
    expect(screen.queryByText("Bar: tips by hour")).toBeNull();
    expect(screen.getAllByText(INSIGHT_COPY.afNote)).toHaveLength(1);
    expect(screen.getByText("Tips rise at night")).toBeTruthy();
    unmount();
    useViewerAiStore.getState().set({ dashboardId: 1, mode: "session_only", restricted: true });
    render(<AiChat ctx={ctx} variant="inline" />);
    expect(screen.getAllByRole("button", { name: INSIGHT_COPY.addChart })).toHaveLength(2);
  });

  it("INSUI-10: no 'No changes' note and no template follow-ups on insights or Add chart turns", () => {
    seedFindings(three(), { answer: "I added nothing but found things." });
    st().applyTurn(
      { prompt: "Add chart: Tips rise at night", answer: "Added: Bar: tips by hour", ops: [addWidgetOp(-1, "records", "Tips by hour")], chat: { status: "ok", applied: ["Added records \"Tips by hour\""], followUps: [], insightAdd: true } } as never,
      baseline,
    );
    render(<AiChat ctx={ctx} variant="inline" />);
    expect(screen.queryByText(AI_CHAT_COPY.noChanges)).toBeNull();
    expect(screen.getByText("Because Tips rise at night")).toBeTruthy();
    expect(document.querySelector(".ai-chat-followups")).toBeNull();
  });

  it("INSUI-11: a kept findings turn renders cards without buttons", () => {
    seedFindings(three());
    act(() => st().completeKeep());
    expect(st().savedTurns.length).toBeGreaterThan(0);
    render(<AiChat ctx={ctx} variant="inline" />);
    expect(screen.getByText("CMT is biggest")).toBeTruthy();
    expect(screen.queryByRole("button", { name: INSIGHT_COPY.addChart })).toBeNull();
  });

  it("INSUI-12: Retry re-runs an insights error turn as insights; a plain one stays plain", async () => {
    st().applyTurn(
      { prompt: "Find insights", answer: "", ops: [], chat: { status: "error", message: "boom", retryable: true, mode: "insights" } } as never,
      baseline,
    );
    const { unmount } = render(<AiChat ctx={ctx} variant="inline" />);
    await userEvent.click(screen.getByRole("button", { name: AI_CHAT_COPY.retry }));
    expect(runAsk).toHaveBeenCalledWith(ctx, "Find insights", { mode: "insights" });
    unmount();
    st().reset();
    vi.mocked(runAsk).mockClear();
    st().applyTurn({ prompt: "plain q", answer: "", ops: [], chat: { status: "error", message: "boom", retryable: true } } as never, baseline);
    render(<AiChat ctx={ctx} variant="inline" />);
    await userEvent.click(screen.getByRole("button", { name: AI_CHAT_COPY.retry }));
    expect(vi.mocked(runAsk).mock.calls[0]).toEqual([ctx, "plain q"]);
  });

  it("INSUI-13: a findings turn with an answerId is rateable", () => {
    seedFindings(three());
    render(<AiChat ctx={ctx} variant="inline" />);
    const log = screen.getByRole("log");
    expect(within(log).getByRole("button", { name: AI_RATING_COPY.up })).toBeTruthy();
  });
});
