import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, act } from "@testing-library/react";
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
import { INSIGHT_COPY } from "../../lib/aiSession/chatText";
import { useAiSessionStore } from "../../store/aiSessionStore";
import { __resetAiPrefsForTest } from "../../lib/aiSession/aiPrefs";
import { addWidgetOp } from "../../test/aiSessionHarness";
import { AiChat, AiAskBox } from "./AiChat";

const baseline = { dashboardId: 1, widgets: [], layers: [], dynamicViewIds: [] };
const ctx: AskContext = {
  dashboardId: 1,
  getBaseline: () => baseline,
  getSnapshot: () => ({ widgets: [], layers: [], dynamicViews: [], filters: [] }),
  tables: [{ id: 5, schema: "s", name: "trips", columns: { vendor: "string" } }],
};
const st = () => useAiSessionStore.getState();

beforeEach(() => {
  vi.clearAllMocks();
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

  it("INSUI-3: schema mode disables the button with the reason; loading disables it silently", () => {
    dataAccess.value = "schema";
    const { unmount } = render(<AiChat ctx={ctx} variant="inline" />);
    const btn = screen.getByRole("button", { name: "Find insights" }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(btn.title).toBe(INSIGHT_COPY.needsQuery);
    expect(screen.getByText(INSIGHT_COPY.needsQuery)).toBeTruthy();
    unmount();
    dataAccess.value = null;
    render(<AiChat ctx={ctx} variant="inline" />);
    const b2 = screen.getByRole("button", { name: "Find insights" }) as HTMLButtonElement;
    expect(b2.disabled).toBe(true);
    expect(b2.title).toBe("");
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
