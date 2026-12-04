import { describe, it, expect, vi, afterEach } from "vitest";
import { getAiConfig, addAiInsight, API_BASE } from "./client";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
let fetchMock: ReturnType<typeof vi.fn>;
const stub = (impl: () => Promise<unknown>) => {
  fetchMock = vi.fn(impl);
  vi.stubGlobal("fetch", fetchMock);
};

describe("AI insight client (155)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("CLIINS-1: getAiConfig carries dataAccess only when valid", async () => {
    stub(async () => json({ enabled: true, dataAccess: "query", provider: "x" }));
    expect(await getAiConfig()).toEqual({ enabled: true, dataAccess: "query" });
    stub(async () => json({ enabled: true, dataAccess: "schema" }));
    expect(await getAiConfig()).toEqual({ enabled: true, dataAccess: "schema" });
    stub(async () => json({ enabled: true, dataAccess: "rows" }));
    expect(await getAiConfig()).toEqual({ enabled: true });
    stub(async () => json({ enabled: true }));
    expect(await getAiConfig()).toEqual({ enabled: true });
    stub(async () => json({ enabled: false, dataAccess: "query" }));
    expect(await getAiConfig()).toEqual({ enabled: false });
    stub(async () => json({}, 500));
    expect(await getAiConfig()).toEqual({ enabled: false });
  });

  it("CLIINS-2: addAiInsight posts index+snapshot and maps results", async () => {
    const snapshot = { filters: [] } as never;
    const data = { outcome: "added", accepted: [], applied: [], headline: "h", chart: "c" };
    stub(async () => json(data));
    const ok = await addAiInsight(42, { index: 1, snapshot });
    expect(ok).toEqual({ ok: true, data });
    expect(fetchMock.mock.calls[0][0]).toBe(`${API_BASE}/api/ai/insights/42/add`);
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({ index: 1, snapshot });

    stub(async () => json({ error: "These findings expired. Run Find insights again.", code: "AI_INSIGHT_GONE" }, 410));
    expect(await addAiInsight(42, { index: 1, snapshot })).toEqual({
      ok: false,
      status: 410,
      code: "AI_INSIGHT_GONE",
      message: "These findings expired. Run Find insights again.",
    });
  });
});
