import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, fireEvent, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { AiAuditRowDto, AiAuditDetailDto } from "../api/client";

vi.mock("../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/client")>();
  return {
    ...actual,
    listAiAudit: vi.fn(),
    getAiAuditEntry: vi.fn(),
    listAiAuditDashboards: vi.fn(),
  };
});

import { listAiAudit, getAiAuditEntry, listAiAuditDashboards } from "../api/client";
import { AiActivityPage } from "./AiActivityPage";

const row = (o: Partial<AiAuditRowDto>): AiAuditRowDto => ({
  id: 1, ts: 1_700_000_000_000, username: "alice", dashboardId: 5, dashboardName: "Sales",
  dashboardState: "live", kind: "ask", question: "How many trips?", summary: null,
  outcome: "ok", outcomeDetail: null, steps: 4, durationMs: 1200, rating: null, ...o,
});
const list = (rows: AiAuditRowDto[], total = rows.length, page = 1) => ({ rows, total, page, pageSize: 50 as const });
const detail = (o: Partial<AiAuditDetailDto> = {}): AiAuditDetailDto => ({
  ...row({}), answerText: "There were 42 trips.", provider: "gemini", model: "gemini-3-flash-preview",
  dataAccess: "user-scoped", allowListVersion: "v7", inputTokens: 1200, outputTokens: 300,
  tools: [{ name: "describe_table", result: "ok" }], changes: null,
  queries: [{ sql: "SELECT COUNT(*) FROM trips", rowCount: 200, durationMs: 35, outcome: "ok" }],
  outcomeDetail: "all good", ratingReasons: null, ratingNote: null, ...o,
});
const lastCall = () => vi.mocked(listAiAudit).mock.calls.at(-1)![0];

beforeEach(() => {
  vi.mocked(listAiAudit).mockReset().mockResolvedValue(list([row({})]));
  vi.mocked(getAiAuditEntry).mockReset().mockResolvedValue(detail());
  vi.mocked(listAiAuditDashboards).mockReset().mockResolvedValue({
    dashboards: [{ id: 5, name: "Sales", state: "live" }, { id: 12, name: null, state: "deleted" }],
  });
});

describe("AiActivityPage", () => {
  it("AUDPAGE-1: layout", async () => {
    render(<AiActivityPage />);
    expect(await screen.findByRole("heading", { name: "AI activity" })).toBeTruthy();
    expect(screen.getByText("Query results are never logged.")).toBeTruthy();
    for (const h of ["Time", "User", "Dashboard", "Kind", "Question", "Outcome", "Steps", "Duration"]) {
      expect(screen.getByRole("columnheader", { name: h })).toBeTruthy();
    }
  });

  it("AUDPAGE-R1: Rating column shows thumbs or a dash", async () => {
    vi.mocked(listAiAudit).mockResolvedValue(list([
      row({ id: 1, rating: "up" }), row({ id: 2, rating: "down" }), row({ id: 3, rating: null }),
    ]));
    render(<AiActivityPage />);
    expect(await screen.findByRole("columnheader", { name: "Rating" })).toBeTruthy();
    expect(screen.getByRole("img", { name: "Rated up" })).toBeTruthy();
    expect(screen.getByRole("img", { name: "Rated down" })).toBeTruthy();
    const idx = screen.getAllByRole("columnheader").findIndex((h) => h.textContent === "Rating");
    const rows = screen.getAllByRole("row").slice(1);
    expect(within(rows[2]).getAllByRole("cell")[idx].textContent).toBe("—");
  });

  it("AUDPAGE-R2: Rating filter narrows the list", async () => {
    render(<AiActivityPage />);
    await screen.findByText("How many trips?");
    const sel = screen.getByLabelText("Rating") as HTMLSelectElement;
    expect(sel.id).toBe("ai-activity-rating");
    expect(Array.from(sel.options).map((o) => o.text)).toEqual(["All ratings", "Up", "Down", "Not rated"]);
    fireEvent.change(sel, { target: { value: "down" } });
    await waitFor(() => expect(lastCall()).toMatchObject({ rating: "down", page: 1 }));
    fireEvent.change(sel, { target: { value: "none" } });
    await waitFor(() => expect(lastCall()).toMatchObject({ rating: "none" }));
    fireEvent.change(sel, { target: { value: "" } });
    await waitFor(() => expect(lastCall().rating).toBeUndefined());
  });

  it("AUDPAGE-R3: detail shows rating, reasons and the note as text", async () => {
    vi.mocked(getAiAuditEntry).mockResolvedValue(detail({
      rating: "down", ratingReasons: ["wrong_data", "not_what_asked"], ratingNote: "<img src=x onerror=alert(1)>",
    }));
    const { container } = render(<AiActivityPage />);
    fireEvent.click(await screen.findByText("How many trips?"));
    const panel = await screen.findByLabelText("AI activity detail");
    expect(within(panel).getByText("Thumbs down")).toBeTruthy();
    expect(within(panel).getByText("Wrong data")).toBeTruthy();
    expect(within(panel).getByText("Didn't do what I asked")).toBeTruthy();
    expect(within(panel).getByText("<img src=x onerror=alert(1)>")).toBeTruthy();
    expect(container.querySelector("img[src='x']")).toBeNull();
  });

  it("AUDPAGE-R4: unrated detail has no rating group", async () => {
    render(<AiActivityPage />);
    fireEvent.click(await screen.findByText("How many trips?"));
    const panel = await screen.findByLabelText("AI activity detail");
    expect(within(panel).queryByText("Thumbs up")).toBeNull();
    expect(within(panel).queryByText("Thumbs down")).toBeNull();
    expect(within(panel).queryByText("Rating")).toBeNull();
  });

  it("AUDPAGE-2: default range is last 7 days, no other params", async () => {
    render(<AiActivityPage />);
    await waitFor(() => expect(listAiAudit).toHaveBeenCalled());
    const q = vi.mocked(listAiAudit).mock.calls[0][0];
    expect(Math.abs(q.to! - Date.now())).toBeLessThan(5000);
    const day = 86_400_000;
    expect(Math.abs(q.to! - q.from! - 7 * day)).toBeLessThanOrEqual(day);
    expect(q.outcomes).toBeUndefined();
    expect(q.dashboardId).toBeUndefined();
  });

  it("AUDPAGE-3: rows", async () => {
    vi.mocked(listAiAudit).mockResolvedValue(list([
      row({ id: 1 }),
      row({ id: 2, kind: "generate", question: "Gen q", durationMs: 850 }),
      row({ id: 3, kind: "keep", question: "", summary: "Kept 3 added, 1 edited, 0 removed", outcome: "kept", durationMs: null }),
    ]));
    render(<AiActivityPage />);
    expect(await screen.findByText("How many trips?")).toBeTruthy();
    expect(screen.getAllByText("Ask").length).toBeGreaterThan(0);
    expect(within(screen.getByRole("table")).getAllByText("Answered").length).toBe(2);
    expect(screen.getAllByText("4").length).toBeGreaterThan(0);
    expect(screen.getByText("1.2 s")).toBeTruthy();
    expect(screen.getByText("850 ms")).toBeTruthy();
    const table = screen.getByRole("table");
    expect(within(table).getByText("Generate")).toBeTruthy();
    expect(within(table).getByText("Keep")).toBeTruthy();
    expect(within(table).getByText("Kept 3 added, 1 edited, 0 removed")).toBeTruthy();
  });

  it("AUDPAGE-MCP: a Claude Desktop build has its own kind and shows its question", async () => {
    vi.mocked(listAiAudit).mockResolvedValue(list([row({ id: 9, kind: "mcp", question: 'Built "NYC" in Claude Desktop' })]));
    render(<AiActivityPage />);
    const table = await screen.findByRole("table");
    expect(await within(table).findByText("Claude Desktop")).toBeTruthy();
    expect(within(table).getByText('Built "NYC" in Claude Desktop')).toBeTruthy();
  });

  it("AUDPAGE-UNF: an unfinished Claude Desktop build reads Unfinished and is a filter option", async () => {
    vi.mocked(listAiAudit).mockResolvedValue(list([row({ id: 9, kind: "mcp", question: 'Started "NYC" in Claude Desktop (not finished)', outcome: "unfinished" })]));
    render(<AiActivityPage />);
    const table = await screen.findByRole("table");
    expect(await within(table).findByText("Unfinished")).toBeTruthy();
    expect(within(table).queryByText("unfinished")).toBeNull();
    expect(screen.getByRole("option", { name: "Unfinished" })).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Outcome"), { target: { value: "unfinished" } });
    await waitFor(() => expect(lastCall().outcomes).toEqual(["unfinished"]));
  });

  it("AUDPAGE-4: dashboard states", async () => {
    vi.mocked(listAiAudit).mockResolvedValue(list([
      row({ id: 1, dashboardName: "Live one" }),
      row({ id: 2, dashboardId: 12, dashboardName: null, dashboardState: "deleted" }),
      row({ id: 3, dashboardId: 13, dashboardName: null, dashboardState: "pending" }),
      row({ id: 4, dashboardId: null, dashboardName: null, dashboardState: "none" }),
    ]));
    render(<AiActivityPage />);
    expect(await screen.findByText("Live one")).toBeTruthy();
    const tbl = within(screen.getByRole("table"));
    const del = tbl.getByText("Deleted dashboard #12");
    expect(del.className).toContain("muted");
    expect(del.closest("a,button")).toBeNull();
    expect(tbl.getByText("Dashboard #13 (not kept yet)").className).toContain("muted");
    const rows = screen.getAllByRole("row");
    // the unrated Rating cell also renders a dash, so assert on the Dashboard cell itself
    expect(within(rows[4]).getAllByRole("cell")[2].textContent).toBe("—");
  });

  it("AUDPAGE-5: filters refetch; no user filter", async () => {
    render(<AiActivityPage />);
    await screen.findByText("How many trips?");
    expect(screen.queryByLabelText("User")).toBeNull();

    fireEvent.change(screen.getByLabelText("Outcome"), { target: { value: "keep_conflict" } });
    await waitFor(() => expect(lastCall().outcomes).toEqual(["keep_conflict"]));
    expect(lastCall().page).toBe(1);

    await waitFor(() => expect(screen.getByRole("option", { name: "Sales" })).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Dashboard"), { target: { value: "5" } });
    await waitFor(() => expect(lastCall().dashboardId).toBe(5));

    fireEvent.change(screen.getByLabelText("From"), { target: { value: "2026-01-02" } });
    await waitFor(() => expect(lastCall().from).toBe(new Date(2026, 0, 2, 0, 0, 0, 0).getTime()));
    fireEvent.change(screen.getByLabelText("To"), { target: { value: "2026-01-09" } });
    await waitFor(() => expect(lastCall().to).toBe(new Date(2026, 0, 9, 23, 59, 59, 999).getTime()));
  });

  it("AUDPAGE-6: paging", async () => {
    vi.mocked(listAiAudit).mockImplementation(async (q) => list([row({})], 120, q.page ?? 1));
    render(<AiActivityPage />);
    expect(await screen.findByText("Page 1 of 3 · 120 entries")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Previous" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    await waitFor(() => expect(lastCall().page).toBe(2));
    fireEvent.click(await screen.findByRole("button", { name: "Next" }));
    await screen.findByText("Page 3 of 3 · 120 entries");
    expect((screen.getByRole("button", { name: "Next" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("AUDPAGE-7: detail panel", async () => {
    render(<AiActivityPage />);
    fireEvent.click(await screen.findByText("How many trips?"));
    await waitFor(() => expect(getAiAuditEntry).toHaveBeenCalledWith(1, expect.anything()));
    const panel = await screen.findByLabelText("AI activity detail");
    expect(within(panel).getByText("There were 42 trips.")).toBeTruthy();
    expect(within(panel).getByText("describe_table (ok)")).toBeTruthy();
    expect(within(panel).getByText("SELECT COUNT(*) FROM trips")).toBeTruthy();
    expect(within(panel).getByText(/200 rows/)).toBeTruthy();
    expect(within(panel).getByText(/35 ms/)).toBeTruthy();
    expect(within(panel).getByText(/gemini-3-flash-preview/)).toBeTruthy();
    expect(within(panel).getByText("1,200 in / 300 out")).toBeTruthy();
    expect(within(panel).getByText("user-scoped")).toBeTruthy();
    expect(within(panel).getByText("v7")).toBeTruthy();
    expect(within(panel).getByText("all good")).toBeTruthy();
    fireEvent.click(within(panel).getByRole("button", { name: "Close" }));
    expect(screen.queryByLabelText("AI activity detail")).toBeNull();
  });

  const openDetail = async (o: Partial<AiAuditDetailDto>) => {
    vi.mocked(getAiAuditEntry).mockResolvedValue(detail(o));
    render(<AiActivityPage />);
    fireEvent.click(await screen.findByText("How many trips?"));
    return screen.findByLabelText("AI activity detail");
  };

  it("AUDPAGE-OD1: a Viewer AI Off refusal reads in words, not the raw code", async () => {
    const panel = await openDetail({ outcome: "viewer_ai_off", outcomeDetail: "viewer_ai_off" });
    expect(within(panel).getByText("Viewer AI is off for this dashboard")).toBeTruthy();
    expect(within(panel).queryByText("viewer_ai_off")).toBeNull();
  });

  it("AUDPAGE-OD2: unknown detail codes stay raw; an empty detail is a dash", async () => {
    const panel = await openDetail({ outcomeDetail: "server_restart" });
    expect(within(panel).getByText("server_restart")).toBeTruthy();
  });

  it("AUDPAGE-OD2b: a null detail shows a dash", async () => {
    const panel = await openDetail({ outcomeDetail: null });
    const dt = within(panel).getByText("Outcome detail");
    expect(dt.nextElementSibling?.textContent).toBe("—");
  });

  it("AUDPAGE-7d: a one-row query reads \"1 row\"; answer text keeps its line breaks", async () => {
    vi.mocked(getAiAuditEntry).mockResolvedValue(detail({
      answerText: "Averages:\n- Cash: 1.55\n- Credit: 1.03",
      queries: [{ sql: "SELECT 1", rowCount: 1, durationMs: 9, outcome: "ok" }],
    }));
    render(<AiActivityPage />);
    fireEvent.click(await screen.findByText("How many trips?"));
    const panel = await screen.findByLabelText("AI activity detail");
    expect(within(panel).getByText("1 row · 9 ms · ok")).toBeTruthy();
    // jsdom has no layout: the structural precondition is the wrapping class on the answer, and that class pre-wraps.
    const answer = within(panel).getByText((_, el) => el?.textContent === "Averages:\n- Cash: 1.55\n- Credit: 1.03" && el.tagName === "DIV");
    expect(answer.className).toBe("ai-activity-text");
    const css = readFileSync(resolve(__dirname, "AiActivityPage.css"), "utf-8");
    expect(css).toMatch(/\.ai-activity-text\s*\{[^}]*white-space:\s*pre-wrap/);
  });

  it("AUDPAGE-7c: rejected actions show their reasons; counts are grouped", async () => {
    vi.mocked(getAiAuditEntry).mockResolvedValue(detail({
      inputTokens: 68905, outputTokens: 840,
      changes: { applied: ["Added bar \"Tips\""], rejected: [
        { label: "add_widget", stage: "allow_list", reasons: ["missing required field aggregation", "missing required field metric"] },
        { label: "set_layout", stage: "reference", reasons: [] },
        "junk" as never, // a malformed stored row is skipped
      ] },
    }));
    render(<AiActivityPage />);
    fireEvent.click(await screen.findByText("How many trips?"));
    const panel = await screen.findByLabelText("AI activity detail");
    expect(within(panel).getByText("3 rejected")).toBeTruthy();
    expect(within(panel).getByText("add_widget: missing required field aggregation; missing required field metric")).toBeTruthy();
    expect(within(panel).getByText("set_layout")).toBeTruthy();
    expect(within(panel).getByText("68,905 in / 840 out")).toBeTruthy();
  });

  it("AUDPAGE-7b: Enter opens detail", async () => {
    render(<AiActivityPage />);
    const cell = await screen.findByText("How many trips?");
    fireEvent.keyDown(cell.closest("tr")!, { key: "Enter" });
    await waitFor(() => expect(getAiAuditEntry).toHaveBeenCalled());
  });

  it("AUDPAGE-8: defensive detail", async () => {
    vi.mocked(getAiAuditEntry).mockResolvedValue(detail({
      tools: [], queries: null, changes: null, answerText: null, provider: null, model: null,
      dataAccess: null, allowListVersion: null, inputTokens: null, outputTokens: null, outcomeDetail: "timeout",
    }));
    render(<AiActivityPage />);
    fireEvent.click(await screen.findByText("How many trips?"));
    const panel = await screen.findByLabelText("AI activity detail");
    expect(within(panel).getByText("No tools recorded.")).toBeTruthy();
    expect(within(panel).queryByText("Queries")).toBeNull();
    expect(within(panel).getByText("The tools list can be incomplete for answers that timed out.")).toBeTruthy();
    expect(within(panel).getAllByText("—").length).toBeGreaterThan(0);
  });

  it("AUDPAGE-9: plain text", async () => {
    vi.mocked(getAiAuditEntry).mockResolvedValue(detail({ answerText: "<img src=x onerror=alert(1)>" }));
    const { container } = render(<AiActivityPage />);
    fireEvent.click(await screen.findByText("How many trips?"));
    await screen.findByText("<img src=x onerror=alert(1)>");
    expect(container.querySelector("img")).toBeNull();
  });

  it("AUDPAGE-10: empty and error", async () => {
    vi.mocked(listAiAudit).mockResolvedValue(list([]));
    const { unmount } = render(<AiActivityPage />);
    expect(await screen.findByText("No AI activity in this period.")).toBeTruthy();
    unmount();
    vi.mocked(listAiAudit).mockRejectedValue(new Error("Failed to load AI activity (500)"));
    const r = render(<AiActivityPage />);
    const err = await screen.findByText("Failed to load AI activity (500)");
    expect(err.className).toContain("error");
    r.unmount();
  });
  it("AUDPAGE-A1: the four proposal outcomes are labelled and filterable", async () => {
    vi.mocked(listAiAudit).mockResolvedValue(list([
      row({ id: 1, question: "qa", outcome: "applied" }), row({ id: 2, question: "qb", outcome: "partly_applied" }),
      row({ id: 3, question: "qc", outcome: "rejected" }), row({ id: 4, question: "qd", outcome: "not_decided" }),
    ]));
    render(<AiActivityPage />);
    await screen.findByText("qa");
    const rows = screen.getAllByRole("row").slice(1);
    expect(rows.map((r) => within(r).getAllByRole("cell").some((c) => ["Applied", "Partly applied", "Rejected", "Not decided"].includes(c.textContent ?? "")))).toEqual([true, true, true, true]);
    const sel = screen.getByLabelText("Outcome") as HTMLSelectElement;
    for (const [v, t] of [["applied", "Applied"], ["partly_applied", "Partly applied"], ["rejected", "Rejected"], ["not_decided", "Not decided"]]) {
      const o = Array.from(sel.options).find((x) => x.value === v);
      expect(o?.text).toBe(t);
    }
  });

  it("AUDPAGE-A2: detail lists left-unticked changes and re-check failures", async () => {
    vi.mocked(getAiAuditEntry).mockResolvedValue(detail({
      outcome: "partly_applied",
      changes: { applied: ["Add bar"], rejected: [{ label: "Add pie", stage: "recheck", reasons: ["column gone"] }], unticked: ["Filter on vendor"], proposed: ["Add bar", "Add pie", "Filter on vendor"] },
    }));
    render(<AiActivityPage />);
    fireEvent.click(await screen.findByText("How many trips?"));
    const panel = await screen.findByLabelText("AI activity detail");
    const group = within(panel).getByText("Left unticked").closest(".config-group") as HTMLElement;
    expect(within(group).getByText("Filter on vendor")).toBeTruthy();
    expect(within(panel).getByText("Add pie: column gone")).toBeTruthy();
    expect(within(panel).queryByText("Proposed changes")).toBeNull();
  });

  it("AUDPAGE-A3: a not decided row shows the proposed changes", async () => {
    vi.mocked(getAiAuditEntry).mockResolvedValue(detail({
      outcome: "not_decided",
      changes: { applied: [], rejected: [], proposed: ["Add bar", "Filter on vendor"] },
    }));
    render(<AiActivityPage />);
    fireEvent.click(await screen.findByText("How many trips?"));
    const panel = await screen.findByLabelText("AI activity detail");
    const group = within(panel).getByText("Proposed changes").closest(".config-group") as HTMLElement;
    expect(within(group).getByText("Add bar")).toBeTruthy();
    expect(within(group).getByText("Filter on vendor")).toBeTruthy();
  });
});

describe("AiActivityPage Viewer AI", () => {
  it("VAIACT-1: the Viewer AI off outcome is a filter option and a row label", async () => {
    vi.mocked(listAiAudit).mockResolvedValue(list([row({ id: 3, outcome: "viewer_ai_off" })]));
    render(<AiActivityPage />);
    const table = await screen.findByRole("table");
    expect(await within(table).findByText("Viewer AI off")).toBeTruthy();
    const opt = screen.getByRole("option", { name: "Viewer AI off" }) as HTMLOptionElement;
    expect(opt.value).toBe("viewer_ai_off");
  });

  it.each([
    ["answers_filters", "Answers and filters"],
    ["session_only", "Session only"],
    ["off", "Off"],
  ] as const)("VAIACT-2: detail with viewerAi %s shows %s", async (mode, label) => {
    vi.mocked(getAiAuditEntry).mockResolvedValue(detail({ viewerAi: mode }));
    render(<AiActivityPage />);
    fireEvent.click(await screen.findByText("How many trips?"));
    const panel = await screen.findByLabelText("AI activity detail");
    const dt = await within(panel).findByText("Viewer AI");
    expect(dt.tagName).toBe("DT");
    expect(dt.nextElementSibling?.tagName).toBe("DD");
    expect(dt.nextElementSibling?.textContent).toBe(label);
  });

  it("VAIACT-3: a detail without viewerAi has no Viewer AI row", async () => {
    vi.mocked(getAiAuditEntry).mockResolvedValue(detail({ viewerAi: null }));
    render(<AiActivityPage />);
    fireEvent.click(await screen.findByText("How many trips?"));
    const panel = await screen.findByLabelText("AI activity detail");
    expect(within(panel).queryByText("Viewer AI")).toBeNull();
  });
});

describe("AiActivityPage insights (155)", () => {
  const INS_CHANGES = {
    applied: ['Added bar "Tips"'], rejected: [],
    findings: [{ headline: "Card trips tip 3x more", chart: "Bar: avg tip" }, { headline: "Night trips are longer", chart: "Line: distance by hour" }],
    added: ["Card trips tip 3x more"],
  } as unknown as AiAuditDetailDto["changes"];

  it("ACTINS-1: an insights row shows the Insights kind and its focus text", async () => {
    vi.mocked(listAiAudit).mockResolvedValue(list([row({ kind: "insights", question: "Find insights about tips" })]));
    render(<AiActivityPage />);
    expect(await screen.findByText("Find insights about tips")).toBeTruthy();
    expect(screen.getAllByText("Insights").length).toBeGreaterThan(0);
  });

  it("ACTINS-2: the Kind select filters by kind", async () => {
    render(<AiActivityPage />);
    await screen.findByText("How many trips?");
    const sel = screen.getByLabelText("Kind") as HTMLSelectElement;
    expect(sel.id).toBe("ai-activity-kind");
    expect(Array.from(sel.options).map((o) => o.text)).toEqual(["All kinds", "Ask", "Generate", "Insights", "Keep", "Claude Desktop"]);
    fireEvent.change(sel, { target: { value: "insights" } });
    await waitFor(() => expect(lastCall()).toMatchObject({ kind: "insights", page: 1 }));
    fireEvent.change(sel, { target: { value: "" } });
    await waitFor(() => expect(lastCall().kind).toBeUndefined());
  });

  it("ACTINS-3: the detail lists Findings and Added; absent without them", async () => {
    vi.mocked(listAiAudit).mockResolvedValue(list([row({ kind: "insights", question: "Find insights" })]));
    vi.mocked(getAiAuditEntry).mockResolvedValue(detail({ kind: "insights", question: "Find insights", changes: INS_CHANGES }));
    const { unmount } = render(<AiActivityPage />);
    fireEvent.click(await screen.findByText("Find insights"));
    const panel = await screen.findByLabelText("AI activity detail");
    expect(within(panel).getByText("Findings")).toBeTruthy();
    expect(within(panel).getByText("Night trips are longer")).toBeTruthy();
    expect(within(panel).getByText("Added")).toBeTruthy();
    expect(within(panel).getAllByText("Card trips tip 3x more").length).toBe(2);
    unmount();
    vi.mocked(getAiAuditEntry).mockResolvedValue(detail({ kind: "insights", question: "Find insights", changes: null }));
    render(<AiActivityPage />);
    fireEvent.click(await screen.findByText("Find insights"));
    const p2 = await screen.findByLabelText("AI activity detail");
    expect(within(p2).queryByText("Findings")).toBeNull();
    expect(within(p2).queryByText("Added")).toBeNull();
  });
});

