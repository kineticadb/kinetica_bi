// 155: the model's structured findings for a Find insights run. Read-class (records into a per-run sink, changes nothing). Offered only via INSIGHT_TOOLS (extraTools) on insight runs; never in READ_TOOLS (MCP unchanged).
import { z } from "zod/v4";
import { part } from "../outbound";
import type { ReadTool } from "./types";

const finding = z
  .object({
    headline: z.string().min(1).max(120),
    explanation: z.string().min(1).max(400),
    chart: z.string().min(1).max(120),
    widgetTempId: z.number().int().negative().optional(),
  })
  .strict();
const reportArgs = z.object({ findings: z.array(finding).max(3), reason: z.string().max(300).optional() }).strict();

export const reportFindings: ReadTool = {
  kind: "read",
  name: "report_findings",
  description:
    "Find insights only: report your 2 or 3 findings, best first, in ONE call after adding their charts. headline = one line; explanation = 1-2 sentences with the key number; chart = the chart in a few words (e.g. \"Bar: average tip by payment type\"); widgetTempId = the tempId of the add_widget that shows it (omit if none). If fewer than 2 things stand out, give reason.",
  args: reportArgs,
  async run(args, ctx) {
    const a = reportArgs.parse(args);
    if (!ctx.findings) return { parts: [part.config("Findings are not available here.")], isError: true };
    ctx.findings.set({ findings: a.findings, ...(a.reason !== undefined ? { reason: a.reason } : {}) });
    return { parts: [part.config(`Recorded ${a.findings.length} finding${a.findings.length === 1 ? "" : "s"}.`)] };
  },
};

export const INSIGHT_TOOLS: readonly ReadTool[] = [reportFindings];
