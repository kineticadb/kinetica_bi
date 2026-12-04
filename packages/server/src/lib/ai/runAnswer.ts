// Phase 135-10: one admitted ask -> streamed SSE events + the FinalizeInput for the audit row. Never throws.
// Events: status / step / result {answerId,text,ops,skipped,clarifications,followUps,applied} (ONLY on outcome ok, once) / error / done. Nothing from a non-ok answer is applied.
import { AI_QUERY_LIST_MAX, type AskRequest, type ViewerAiMode } from "@kinetica-bi/shared";
import { VIEWER_AI_AF_PART, isToolAllowedForViewerMode } from "../viewerAi";
import { getDashboardDynamicView, listDashboardDynamicViews, listDashboardTables, listTables } from "../../db";
import type { AiConfig } from "../aiConfig";
import type { AiQueryAuditEntry, FinalizeInput } from "../aiAudit";
import { listAiSessionViewsForSid } from "../aiSessionViews";
import { canViewDashboard } from "../dashboardAccessDb";
import { getEffectivePermissions } from "../rbacDb";
import { principalForSession, SessionEndedError } from "../exportRunner";
import { AI_USER_MESSAGES, runAgentLoop, type AgentLoopResult } from "./agentLoop";
import { buildGenerateRecipe, buildMultiTableRecipe, countDataWidgetAdds, applyGenerateBands, generateLimits, generateNudge, GEN_MIN_WIDGETS, GENERATE_ASK_JOIN_NUDGE, GENERATE_TOO_FEW_MESSAGE } from "./generateMode";
import { planJoins, joinFactsBody, type JoinPlanTable } from "./joinPlan";
import { markUntrusted } from "./untrusted";
import { buildConversationMessages, buildSystemParts, projectSnapshot } from "./context";
import { buildGatewayDeps } from "./gatewayDeps";
import { createLiveSchema } from "./liveSchema";
import { createClassBreakPort } from "./classBreakPort";
import { stampMapDefaultViews } from "./mapDefaultView";
import { buildQueryScope, type QueryScope } from "./queryScope";
import { createQueryPort, type QueryPort } from "./queryRunner";
import { part } from "./outbound";
import { PROPOSE_SYSTEM_PART, neutralProposalLabel, registerProposal } from "../aiProposals";
import { parseReplyTrailer, toChoiceClarification } from "./replyTrailer";
import { getAiProviderFactory } from "./providers";
import { defaultSleep } from "./retry";
import { createShadow } from "./shadow";
import type { createSseWriter } from "./sseWriter";
import { buildToolRegistry } from "./tools/registry";
import { QUERY_TOOLS } from "./tools/query";
import { INSIGHT_TOOLS } from "./tools/insight";
import { insightLimits, buildInsightRecipe, INSIGHT_NUDGE, INSIGHT_NOTHING_TEXT, resolveFindings } from "./insightMode";
import { registerInsight } from "../aiInsights";
import type { InsightReport, LiveTableInfo } from "./tools/types";

export type RunAnswerInput = {
  sid: string;
  username: string;
  auditId: number;
  requestId: string;
  body: AskRequest;
  dashboard: { id: number; title?: string };
  config: AiConfig;
  /** 142: server-derived generate mode (pending dashboard, empty of data widgets). Never client-supplied. */
  generate?: boolean;
  /** 155: client-chosen Find insights run (server-gated on query access in aiRoutes). Never applies ops. */
  insights?: boolean;
  /** 150: server-derived from the user's approveFirst pref; never client-supplied. Ignored in generate mode. */
  propose?: boolean;
  /** 152: server-derived; set only for users without edit rights. "answers_filters" narrows the offered tools and adds the system note. */
  viewerAi?: ViewerAiMode;
  signal: AbortSignal;
  sse: ReturnType<typeof createSseWriter>;
  now?: () => number;
  sleep?: (ms: number, s: AbortSignal) => Promise<void>;
  /** 140-09: set by runAnswer once the query port exists so the route's hard-deadline finalize can still record the queries attempted. */
  queryLog?: { current?: () => readonly AiQueryAuditEntry[] };
};

export type AiErrorCode = "AI_CAPPED" | "AI_RATE_LIMITED" | "AI_PROVIDER_ERROR" | "AI_CANCELLED" | "AI_SESSION_ENDED" | "AI_INTERNAL";

function errorCodeFor(r: Pick<AgentLoopResult, "outcome" | "detail">): AiErrorCode {
  switch (r.outcome) {
    case "capped": return "AI_CAPPED";
    case "rate_limited": return "AI_RATE_LIMITED";
    case "cancelled": return r.detail === "session_ended" ? "AI_SESSION_ENDED" : "AI_CANCELLED";
    case "provider_error": return r.detail === "internal" ? "AI_INTERNAL" : "AI_PROVIDER_ERROR";
    default: return "AI_INTERNAL";
  }
}

/** 142 UAT (Ollama): shown when the model ends with no text, no changes, no choices and nothing skipped. */
export const EMPTY_ANSWER_MESSAGE = "The AI returned an empty answer. Nothing was changed. Try again.";

const FALLBACK_MESSAGE: Record<AiErrorCode, string> = {
  AI_CAPPED: "This answer reached its limit; try a more specific question.",
  AI_RATE_LIMITED: AI_USER_MESSAGES.rateLimited,
  AI_PROVIDER_ERROR: AI_USER_MESSAGES.providerFailed,
  AI_CANCELLED: "The answer was cancelled.",
  AI_SESSION_ENDED: AI_USER_MESSAGES.sessionEnded,
  AI_INTERNAL: AI_USER_MESSAGES.internal,
};

export async function runAnswer(input: RunAnswerInput): Promise<FinalizeInput> {
  const now = input.now ?? Date.now;
  const started = now();
  const { sse, config, body, username, sid } = input;
  const durationMs = () => Math.max(0, now() - started);
  let finalize: FinalizeInput;
  let usage: { inputTokens?: number; outputTokens?: number } = {};
  let steps = 0;
  let queryPort: QueryPort | undefined;
  // 155: Find insights (client-chosen, server-gated). Never in generate mode.
  const insights = input.insights === true && !input.generate;
  let report: InsightReport | null = null;

  try {
    const principal = () => principalForSession(sid);
    const liveSchema = createLiveSchema({ username, principal, signal: input.signal, tag: input.requestId });

    const dashboardTables: LiveTableInfo[] = [];
    for (const t of listDashboardTables(input.dashboard.id)) {
      const d = await liveSchema.describe(t.id);
      if (d.ok) dashboardTables.push(d.table);
    }
    // 154: several tables -> storage facts (fail-open) + the planner; the model gets the facts, never row counts.
    const multiGenerate = input.generate === true && dashboardTables.length >= 2;
    let joinFactsPart: ReturnType<typeof part.schema> | null = null;
    let canAskJoin = false;
    if (multiGenerate) {
      const planTables: JoinPlanTable[] = [];
      for (const t of dashboardTables) {
        const storage = liveSchema.storage ? await liveSchema.storage(t.id) : null;
        planTables.push({ id: t.id, schema: t.schema, name: t.name, columns: t.columns, storage });
      }
      const plan = planJoins(planTables, { maxJoins: config.dvMaxJoins });
      canAskJoin = plan.joins.length > 0 && body.turns.length === 0;
      joinFactsPart = part.schema(JSON.stringify(markUntrusted({ joinFacts: joinFactsBody(plan, planTables) })));
    }
    const view = projectSnapshot(body, input.dashboard);
    const il = insights ? insightLimits(config) : null;
    let queryRules: { maxRows: number; maxPerAnswer: number; views: QueryScope["views"] } | undefined;
    if (config.dataAccess === "query") {
      const scope = buildQueryScope({
        username,
        dashboardId: input.dashboard.id,
        dashboardTables: listDashboardTables(input.dashboard.id).map((t) => ({ id: t.id, schema: t.schema, name: t.name })),
        savedViews: listDashboardDynamicViews(input.dashboard.id).map((v) => ({ id: v.id, name: v.name, columns: v.columns_json })),
        aiViews: listAiSessionViewsForSid(sid),
        aiViewNames: new Map(body.snapshot.dynamicViews.filter((d) => d.id < 0).map((d) => [d.id, d.name] as [number, string])),
      });
      queryPort = createQueryPort({
        requestId: input.requestId,
        principal,
        scope,
        liveSchema,
        limits: { maxRows: config.queryMaxRows, maxChars: config.queryMaxChars, timeoutMs: config.queryTimeoutMs, maxPerAnswer: il?.queryMaxPerAnswer ?? config.queryMaxPerAnswer },
        dashboardTableIds: () => listDashboardTables(input.dashboard.id).map((t) => t.id),
      });
      const port = queryPort;
      if (input.queryLog) input.queryLog.current = () => port.entries();
      queryRules = { maxRows: config.queryMaxRows, maxPerAnswer: il?.queryMaxPerAnswer ?? config.queryMaxPerAnswer, views: scope.views };
    }
    const propose = input.propose === true && !input.generate && !insights;
    const limits = input.generate ? generateLimits(config, { tables: dashboardTables.length }) : il ? { maxToolSteps: il.maxToolSteps, maxNewWidgets: il.maxNewWidgets } : { maxToolSteps: config.maxToolSteps, maxNewWidgets: config.maxNewWidgets };
    const af = input.viewerAi === "answers_filters";
    const system = [
      ...buildSystemParts({ view, dashboardTables, maxToolSteps: limits.maxToolSteps, dataAccess: config.dataAccess, ...(queryRules ? { query: queryRules } : {}) }),
      ...(input.generate
        ? multiGenerate
          ? [part.system(buildMultiTableRecipe(config.dataAccess, { maxJoins: config.dvMaxJoins, canAsk: canAskJoin })), joinFactsPart!]
          : [part.system(buildGenerateRecipe(config.dataAccess))]
        : []),
      ...(insights ? [part.system(buildInsightRecipe({ af }))] : []),
      ...(propose ? [part.system(PROPOSE_SYSTEM_PART)] : []),
      ...(af ? [part.system(VIEWER_AI_AF_PART)] : []),
    ];
    const messages = buildConversationMessages(body.turns, body.question, config.historyTurns);
    const registry = buildToolRegistry({ dataAccess: config.dataAccess, extraTools: [...QUERY_TOOLS, ...(insights ? INSIGHT_TOOLS : [])], ...(af ? { offered: (t) => isToolAllowedForViewerMode(t.name, "answers_filters") } : {}) });
    const shadow = createShadow(body.snapshot);
    const provider = getAiProviderFactory()(config);

    const loopResult = await runAgentLoop(
      {
        system,
        messages,
        registry,
        toolCtx: {
          username,
          dashboardId: input.dashboard.id,
          dataAccess: config.dataAccess,
          dashboardView: () => view,
          dashboardTableIds: () => listDashboardTables(input.dashboard.id).map((t) => t.id),
          registeredTables: () => listTables().map((t) => ({ id: t.id, schema: t.schema, name: t.name, ...(t.description ? { description: t.description } : {}) })),
          liveSchema,
          ...(queryPort ? { query: queryPort } : {}),
          ...(insights ? { findings: { set: (r: InsightReport) => { report = r; } } } : {}),
        },
        gateway: buildGatewayDeps({ username, dashboardId: input.dashboard.id, shadow, liveSchema, config, approvals: body.approvals,
          // 153: breaks computed in BOTH data-access modes; values never reach the provider (Option A).
          classBreaks: createClassBreakPort({ requestId: input.requestId, principal, liveSchema, signal: input.signal }) }),
        dataAccess: config.dataAccess,
        maxToolSteps: limits.maxToolSteps,
        timeoutMs: config.timeoutMs,
        maxNewWidgets: limits.maxNewWidgets,
        ...(input.generate
          ? {
              beforeFinish: ({ addedWidgets, text }: { addedWidgets: number; text: string }) => {
                // 154: the join question is the whole first answer: no widgets, but >= 2 choices.
                if (canAskJoin && addedWidgets === 0) return parseReplyTrailer(text).choices.length >= 2 ? null : GENERATE_ASK_JOIN_NUDGE;
                return addedWidgets < GEN_MIN_WIDGETS ? generateNudge(addedWidgets) : null;
              },
            }
          : insights
            ? { beforeFinish: () => (report === null ? INSIGHT_NUDGE : null) }
            : {}),
      },
      {
        provider,
        signal: input.signal,
        now,
        sleep: input.sleep ?? defaultSleep,
        checkSession: () => {
          principalForSession(sid);
        },
        emit: (ev) => {
          if (ev.type === "status") sse.send("status", { phase: ev.phase, label: ev.label, ...(ev.seconds !== undefined ? { seconds: ev.seconds } : {}) });
          else sse.send("step", { n: ev.n, tool: ev.tool, label: ev.label });
        },
      },
    );

    // 142 D-07/D-12: generate answers need >= 4 data widgets, and the server (not the model) owns the layout.
    let result = loopResult;
    let tooFew = false;
    // 154: a join question (no widgets, >= 2 choices) is a valid first answer, not "too few".
    const askedJoin = canAskJoin && result.outcome === "ok" && countDataWidgetAdds(result.ops) === 0 && parseReplyTrailer(result.text).choices.length >= 2;
    if (input.generate && result.outcome === "ok" && !askedJoin) {
      if (countDataWidgetAdds(result.ops) < GEN_MIN_WIDGETS) tooFew = true;
      else result = { ...result, ops: applyGenerateBands(result.ops) };
    }

    // 142 UAT: AI-added maps open on their data. After the provider is done; values never reach it or the audit.
    if (result.outcome === "ok" && !tooFew) {
      result = {
        ...result,
        ops: await stampMapDefaultViews(result.ops, {
          requestId: input.requestId,
          principal,
          liveSchema,
          dashboardTableIds: () => listDashboardTables(input.dashboard.id).map((t) => t.id),
          signal: input.signal,
        }),
      };
    }

    usage = result.usage;
    steps = result.steps;
    const trailer = result.outcome === "ok" ? parseReplyTrailer(result.text, result.clarifications.map((c) => c.question)) : null;
    // 142 UAT: an empty reply (follow-ups alone do not count) must not be recorded and shown as an answer.
    const resolved = insights && result.outcome === "ok" ? resolveFindings(report, result.ops, { af }) : null;
    const insightText = trailer ? (trailer.text.trim() || (report as InsightReport | null)?.reason?.trim() || (report ? INSIGHT_NOTHING_TEXT : "")) : "";
    const empty = insights
      ? trailer !== null && insightText === "" && report === null
      : !tooFew &&
        trailer !== null &&
        trailer.text.trim() === "" &&
        trailer.choices.length === 0 &&
        result.ops.length === 0 &&
        result.clarifications.length === 0 &&
        result.skipped.length === 0;
    let proposing = false;
    if (tooFew) {
      sse.send("error", { code: "AI_PROVIDER_ERROR", message: GENERATE_TOO_FEW_MESSAGE });
    } else if (empty) {
      sse.send("error", { code: "AI_PROVIDER_ERROR", message: EMPTY_ANSWER_MESSAGE });
    } else if (result.outcome === "ok" && trailer && resolved) {
      // 155: an insight run never applies or proposes; the validated chart ops are held server-side for Add chart.
      const queries = queryPort
        ? queryPort.entries().slice(0, AI_QUERY_LIST_MAX).map((q) => ({
            sql: q.sql.slice(0, 8000),
            ...(q.rowCount !== undefined ? { rowCount: q.rowCount } : {}),
            outcome: q.outcome,
            ...(q.reason ? { reason: q.reason.slice(0, 300) } : {}),
          }))
        : [];
      if (resolved.held.some((h) => h.idxs.length > 0)) registerInsight({ auditId: input.auditId, username, dashboardId: input.dashboard.id, ops: result.ops, findings: resolved.held, now: now() });
      sse.send("result", {
        answerId: input.auditId, text: insightText, ops: [], skipped: [], clarifications: [], followUps: trailer.followUps, applied: [], findings: resolved.findings,
        ...(queries.length > 0 ? { queries } : {}),
      });
    } else if (result.outcome === "ok" && trailer) {
      const choice = toChoiceClarification(trailer.text, trailer.choices);
      const clarifications = choice && !result.clarifications.some((c) => c.kind === "choose_option") ? [...result.clarifications, choice] : result.clarifications;
      const queries = queryPort
        ? queryPort.entries().slice(0, AI_QUERY_LIST_MAX).map((q) => ({
            sql: q.sql.slice(0, 8000),
            ...(q.rowCount !== undefined ? { rowCount: q.rowCount } : {}),
            outcome: q.outcome,
            ...(q.reason ? { reason: q.reason.slice(0, 300) } : {}),
          }))
        : [];
      proposing = propose && result.ops.length > 0;
      if (proposing) registerProposal({ auditId: input.auditId, username, dashboardId: input.dashboard.id, ops: result.ops, labels: result.applied.map(neutralProposalLabel), approvals: body.approvals, now: now() });
      sse.send("result", {
        answerId: input.auditId, text: trailer.text, ops: result.ops, skipped: result.skipped, clarifications, followUps: trailer.followUps,
        applied: proposing ? [] : result.applied,
        ...(proposing ? { proposed: true } : {}),
        ...(queries.length > 0 ? { queries } : {}),
      });
    } else {
      const code = errorCodeFor(result);
      sse.send("error", { code, message: result.message ?? FALLBACK_MESSAGE[code] });
    }
    finalize = {
      auditId: input.auditId,
      outcome: tooFew || empty ? "provider_error" : result.outcome,
      ...(tooFew ? { detail: "generate_too_few" } : empty ? { detail: "empty_answer" } : result.detail !== undefined ? { detail: result.detail } : {}),
      answerText: empty ? "" : insights && trailer ? insightText : trailer ? trailer.text : result.text,
      steps: result.steps,
      ...(result.usage.inputTokens !== undefined ? { inputTokens: result.usage.inputTokens } : {}),
      ...(result.usage.outputTokens !== undefined ? { outputTokens: result.usage.outputTokens } : {}),
      // 155: explanations are never stored; headlines live in changes.findings.
      tools: insights ? result.tools.map((t) => (t.name === "report_findings" ? { name: t.name, result: t.result } : t)) : result.tools,
      changes: insights
        ? { applied: [], rejected: result.rejected, findings: (resolved?.findings ?? []).map((f) => ({ headline: f.headline, chart: f.chart })) }
        : { applied: result.outcome === "ok" && !tooFew && !empty ? result.applied : [], rejected: result.rejected },
      durationMs: durationMs(),
      ...(queryPort ? { queries: [...queryPort.entries()] } : {}),
    };
    // 150: a proposal is finalized as not_decided/proposed; the Apply/Reject routes decide it later.
    if (proposing) finalize = { ...finalize, outcome: "not_decided", detail: "proposed", changes: { applied: [], rejected: result.rejected, proposed: result.applied.map(neutralProposalLabel) } };
  } catch (e) {
    const ended = e instanceof SessionEndedError;
    const code: AiErrorCode = ended ? "AI_SESSION_ENDED" : "AI_INTERNAL";
    sse.send("error", { code, message: ended ? AI_USER_MESSAGES.sessionEnded : AI_USER_MESSAGES.internal });
    finalize = {
      auditId: input.auditId,
      outcome: ended ? "cancelled" : "provider_error",
      detail: ended ? "session_ended" : "internal",
      steps,
      tools: [],
      changes: { applied: [], rejected: [] },
      durationMs: durationMs(),
      ...(queryPort ? { queries: [...queryPort.entries()] } : {}),
    };
  }
  sse.send("done", { answerId: input.auditId, outcome: finalize.outcome, steps: finalize.steps, usage });
  return finalize;
}
