// Phase 155 (INSIGHT-V22-02/03): Add chart for one finding of a held Find-insights run. No provider call, no admit (free against the caps).
// Ops are renumbered below the snapshot's temp ids, then re-checked one by one through the ONE gateway (checkAiCandidate) against the
// client's current effective snapshot and the live schema as the user. The client folds only what this returns; Keep revalidates.
// Never log request bodies, headlines or labels (OBS-01).
import type { Express, Request, Response } from "express";
import { AskRequestSchema, ASK_REQUEST_MAX_BYTES, AI_FINDINGS_MAX, AI_INSIGHTS_AF_NOTE, VIEWER_AI_OFF_CODE, VIEWER_AI_OFF_MESSAGE, type AiOp } from "@kinetica-bi/shared";
import type { AuthedRequest } from "./auth";
import { requirePermission } from "./rbac";
import { PERMISSIONS } from "./lib/permissions";
import { getAiConfig } from "./lib/aiConfig";
import { canViewDashboard } from "./lib/dashboardAccessDb";
import { resolveViewerAi } from "./lib/viewerAi";
import { checkAiCandidate } from "./lib/ai/gateway";
import { buildGatewayDeps } from "./lib/ai/gatewayDeps";
import { createLiveSchema } from "./lib/ai/liveSchema";
import { createShadow } from "./lib/ai/shadow";
import { principalForSession, SessionEndedError } from "./lib/exportRunner";
import { stripStamped } from "./lib/aiProposals";
import { firstFreeTempId, getInsight, insightRowExists, markFindingAdded, recordInsightAdd, renumberTempIds } from "./lib/aiInsights";

const usernameOf = (req: Request): string => (req as AuthedRequest).user!.creds.username;
const sidOf = (req: Request): string => (req as AuthedRequest).user!.sid;
const ID_RE = /^[1-9]\d{0,15}$/;
const SNAPSHOT_SCHEMA = AskRequestSchema.shape.snapshot;

const badRequest = (res: Response) => res.status(400).json({ error: "Invalid request.", code: "AI_INSIGHT_BAD_REQUEST" });
const notFound = (res: Response) => res.status(404).json({ error: "Findings not found.", code: "AI_INSIGHT_NOT_FOUND" });
const added = (res: Response) => res.status(409).json({ error: "This chart was already added.", code: "AI_INSIGHT_ADDED" });

function parseAddBody(raw: unknown): { index: number; snapshot: ReturnType<typeof SNAPSHOT_SCHEMA.parse> } | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (Object.keys(o).some((k) => k !== "index" && k !== "snapshot")) return null;
  const idx = o.index;
  if (typeof idx !== "number" || !Number.isInteger(idx) || idx < 0 || idx > AI_FINDINGS_MAX - 1) return null;
  const snap = SNAPSHOT_SCHEMA.safeParse(o.snapshot);
  if (!snap.success) return null;
  return { index: idx, snapshot: snap.data };
}

export function registerAiInsightRoutes(app: Express): void {
  app.post("/api/ai/insights/:id/add", ...requirePermission(PERMISSIONS.AI_USE), async (req: Request, res: Response) => {
    const idRaw = String(req.params.id);
    if (!ID_RE.test(idRaw)) return badRequest(res);
    const id = Number(idRaw);
    const cfg = getAiConfig();
    if (!cfg.enabled) return res.status(503).json({ error: "AI is not configured.", code: "AI_NOT_CONFIGURED" });
    if (Buffer.byteLength(JSON.stringify(req.body ?? null)) > ASK_REQUEST_MAX_BYTES) {
      return res.status(413).json({ error: "Request too large.", code: "AI_REQUEST_TOO_LARGE" });
    }
    const body = parseAddBody(req.body);
    if (!body) return badRequest(res);
    const username = usernameOf(req);

    const held = getInsight(id, username);
    if (!held) {
      if (insightRowExists(id, username)) return res.status(410).json({ error: "These findings expired. Run Find insights again.", code: "AI_INSIGHT_GONE" });
      return notFound(res);
    }
    if (!canViewDashboard(username, held.dashboardId)) return notFound(res);
    const viewer = resolveViewerAi(username, held.dashboardId);
    if (viewer.restricted && viewer.mode === "off") {
      return res.status(423).json({ error: VIEWER_AI_OFF_MESSAGE, code: VIEWER_AI_OFF_CODE, mode: "off" });
    }
    if (viewer.restricted && viewer.mode === "answers_filters") {
      return res.status(403).json({ error: AI_INSIGHTS_AF_NOTE, code: "AI_INSIGHT_VIEWER_AF" });
    }

    const f = held.findings[body.index];
    if (!f) return badRequest(res);
    if (f.added) return added(res);
    if (f.idxs.length === 0) return res.status(422).json({ error: "This finding has no chart.", code: "AI_INSIGHT_NO_CHART" });

    const ops = renumberTempIds(f.idxs.map((i) => stripStamped(held.ops[i])), firstFreeTempId(body.snapshot));
    const ac = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) ac.abort();
    });
    const accepted: AiOp[] = [];
    const applied: string[] = [];
    const failed: { label: string; stage: string; reasons: string[] }[] = [];
    try {
      const liveSchema = createLiveSchema({ username, principal: () => principalForSession(sidOf(req)), signal: ac.signal, tag: `insight-${id}` });
      const deps = buildGatewayDeps({ username, dashboardId: held.dashboardId, shadow: createShadow(body.snapshot), liveSchema, config: cfg.config });
      for (const op of ops) {
        const g = await checkAiCandidate(deps, op);
        if (g.ok) {
          accepted.push(g.op);
          applied.push(g.label);
        } else {
          failed.push({ label: g.label ?? "Chart", stage: g.stage, reasons: g.stage === "clarification" ? ["needs your approval; run Find insights again"] : g.reasons });
        }
      }
    } catch (e) {
      if (e instanceof SessionEndedError) return res.status(401).json({ error: "Your session ended.", code: "AI_SESSION_ENDED" });
      return res.status(500).json({ error: "Something went wrong.", code: "AI_INTERNAL" });
    }
    // All or nothing per finding: a widget without its view is never returned, nothing is recorded, the finding stays addable.
    if (failed.length > 0) return res.json({ outcome: "none", failed });

    if (!markFindingAdded(id, body.index)) return added(res);
    recordInsightAdd({ auditId: id, username, headline: f.headline, applied });
    return res.json({ outcome: "added", accepted, applied, headline: f.headline, chart: f.chart });
  });
}
