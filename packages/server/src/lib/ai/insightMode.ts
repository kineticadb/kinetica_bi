// 155 Find insights: pure helpers (recipe, limits, nudge, finding -> held op indexes). Guidance lives here, not in AI_SYSTEM_RULES (30-line cap).
import { AI_FINDINGS_MAX, aiOpDependencies, closeSelection, type AiFinding, type AiOp } from "@kinetica-bi/shared";
import type { InsightReport } from "./tools/types";

export const INSIGHT_MIN_STEPS = 16;
export const INSIGHT_MIN_QUERIES = 8;
export const INSIGHT_MAX_WIDGETS = 3;
export const INSIGHT_CHART_TYPES: readonly string[] = ["bar", "line", "pie", "timeline", "bignumber"];
export const INSIGHT_NOTHING_TEXT = "Nothing in the data stood out enough to report.";
export const INSIGHT_NUDGE =
  "Call report_findings now with 2 or 3 findings, best first (or fewer with a reason if nothing stands out), then reply in one or two sentences.";

export function insightLimits(c: { maxToolSteps: number; maxNewWidgets: number; queryMaxPerAnswer: number }): {
  maxToolSteps: number;
  maxNewWidgets: number;
  queryMaxPerAnswer: number;
} {
  return {
    maxToolSteps: Math.min(50, Math.max(c.maxToolSteps, INSIGHT_MIN_STEPS)),
    maxNewWidgets: INSIGHT_MAX_WIDGETS,
    queryMaxPerAnswer: Math.max(c.queryMaxPerAnswer, INSIGHT_MIN_QUERIES),
  };
}

export function buildInsightRecipe(o: { af: boolean }): string {
  const lines = [
    "- Find insights mode: the user asked you to look at this dashboard's data and point out the 2 or 3 most notable things. If their message names a focus (\"Find insights about ...\"), stay on that focus.",
    "- Use run_query and get_column_profile on the dashboard tables: look for big differences between groups, strong trends over time, outliers and concentrations. Make several tool calls in one turn and stop after about 5 queries.",
    "- The dashboard's active filters are not applied to your queries, so your findings cover all rows. Never say they match the filtered view.",
    o.af
      ? "- This user can only read data and apply filters: do not add charts or views. Report the findings in text only and omit widgetTempId."
      : "- For each finding, add the one chart that shows it with add_widget (type bar, line, pie, timeline or bignumber; never table, records, map or text) on a dashboard table. Use add_dynamic_view only when the chart needs a join or a grouped view, with groupBy and aggregates (never a row view), and give each finding its own view. These charts are not on the dashboard yet: the user adds each one with Add chart.",
    "- Then call report_findings once with the findings, best first: headline (one line, e.g. \"Card trips tip 3x more than cash\"), explanation (1-2 sentences with the key number), chart (a few words, e.g. \"Bar: average tip by payment type\") and widgetTempId. If fewer than 2 things stand out, report what there is and give the reason (e.g. \"The data is too uniform for anything to stand out\").",
    "- Finally reply in one or two sentences introducing the findings. Do not say you added or changed anything; the user adds charts with Add chart.",
  ];
  return lines.join("\n");
}

export type HeldFindingSpec = { headline: string; chart: string; idxs: number[] };

export function resolveFindings(
  report: InsightReport | null,
  ops: readonly AiOp[],
  o: { af: boolean },
): { findings: AiFinding[]; held: HeldFindingSpec[] } {
  const list = (report?.findings ?? []).slice(0, AI_FINDINGS_MAX);
  const deps = aiOpDependencies(ops);
  const used = new Set<number>();
  const findings: AiFinding[] = [];
  const held: HeldFindingSpec[] = [];
  list.forEach((f, k) => {
    let idxs: number[] = [];
    if (!o.af && f.widgetTempId !== undefined) {
      const i = ops.findIndex((op) => op.op === "add_widget" && op.tempId === f.widgetTempId);
      if (i >= 0 && INSIGHT_CHART_TYPES.includes((ops[i] as { type: string }).type)) {
        const c = closeSelection([i], deps);
        const clean = c.every((j) => (ops[j].op === "add_widget" || ops[j].op === "add_dynamic_view") && !used.has(j));
        if (clean) {
          idxs = c;
          c.forEach((j) => used.add(j));
        }
      }
    }
    findings.push({ index: k, headline: f.headline, explanation: f.explanation, chart: f.chart, addable: idxs.length > 0 });
    held.push({ headline: f.headline, chart: f.chart, idxs });
  });
  return { findings, held };
}
