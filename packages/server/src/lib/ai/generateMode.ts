// Phase 142 generate mode: pure helpers (recipe text, limits, nudge, deterministic band layout rewrite). No I/O.
import type { AiOp } from "@kinetica-bi/shared";
import { fitTextRows, placeFitBands, placeGenerateBands } from "@kinetica-bi/shared";
import type { AiDataAccess } from "../aiConfig";

export const GEN_MIN_STEPS = 20;
export const GEN_MIN_WIDGETS = 4;
export const GEN_MAX_WIDGETS = 8;
export const GENERATE_TOO_FEW_MESSAGE = "Couldn't build a starter dashboard from this table. Try again, or ask for specific charts.";

export const GEN_MULTI_MIN_STEPS = 30;

export function generateLimits(
  c: { maxToolSteps: number; maxNewWidgets: number },
  opts?: { tables?: number },
): { maxToolSteps: number; maxNewWidgets: number } {
  const floor = (opts?.tables ?? 1) >= 2 ? GEN_MULTI_MIN_STEPS : GEN_MIN_STEPS;
  return { maxToolSteps: Math.min(50, Math.max(c.maxToolSteps, floor)), maxNewWidgets: GEN_MAX_WIDGETS };
}

export const GENERATE_ASK_JOIN_NUDGE =
  "Ask the join question now: do not add widgets yet. End your reply with the question on its own line ending in ? and then Choices: with the choice texts from joinFacts, one per line starting with \"- \".";

/** 154: recipe for a dashboard created from several tables (the single-table recipe stays pinned). */
export function buildMultiTableRecipe(dataAccess: AiDataAccess, o: { maxJoins: number; canAsk: boolean }): string {
  const lines = [
    "- Generate mode: this dashboard was just created from the tables listed above and has no charts yet. The first table listed is the main table.",
    "- The joinFacts block (computed by the app) lists the only join keys you may use, a joins array to copy into add_dynamic_view, the choice texts, each table's size class, and the tables left out with the reason.",
  ];
  if (o.canAsk) {
    lines.push(
      "- The user has not chosen a join plan yet. Do not call add_widget, add_dynamic_view or any layer tool in this answer.",
      "- Reply in one or two sentences naming each proposed join key and the join type (left), then end with the question on its own line ending in ? and a Choices: list with exactly the choice texts from joinFacts, one per line starting with \"- \".",
      "- The user's pick comes back as your next message; you build the dashboard then.",
    );
  } else {
    lines.push(
      "- If the user's message is one of the joinFacts choice texts, build that plan: \"Keep tables separate\" means no joined view and separate charts per table; a text with \" only (left)\" means only that first join; otherwise use every join in joinFacts.",
      "- If joinFacts has no joins, do not ask: build separate charts per table and say in your reply why no join was made, using the reasons in joinFacts.",
      `- For a joined view call add_dynamic_view with baseTableId = the main table and copy joins from joinFacts (type left, at most ${o.maxJoins} joins). Use groupBy and aggregates only (never a columns row view: unfiltered row views over large tables are refused); use bucket for time. Bind charts with dynamicViewId = the view's tempId. Use at most 3 joined views.`,
      "- Add between 4 and 8 widgets with add_widget in total: most on the joined view, and 1 or 2 on each table left out of the join (tableId = that table). Use KPIs (bignumber), a time trend (timeline with timeColumn), breakdowns (bar or pie by low-cardinality text columns), and at most one map (type map, on a single table with a geometry or latitude/longitude columns, with one heatmap layer via add_layer).",
      "- When the widgets are added, reply in two or three sentences: name each join key and the join type (left), and each table left out with its reason (for example the join limit, size, or no shared key column).",
    );
  }
  lines.push(
    "- Do not call set_layout: the server arranges the widgets. Never add or change the AI Assistant widget.",
    dataAccess === "query"
      ? "- You may call run_query with SELECT COUNT(*) over a JOIN of two dashboard tables on a listed key to check that keys match, and drop a join that matches almost nothing, saying why."
      : "- Decide from the joinFacts names, types and sharding only; you cannot see row values.",
  );
  return lines.join("\n");
}

export function buildGenerateRecipe(dataAccess: AiDataAccess): string {
  const lines = [
    "- Generate mode: this dashboard was just created from the table listed above and has no charts yet. Build a starter dashboard in this answer.",
    "- Add between 4 and 8 widgets with add_widget, all on that table, following this recipe and skipping any slot that does not fit its columns:",
    "  1. One to three KPIs (type bignumber), for example a row count and the sum or average of key numeric columns.",
    "  2. One time trend (type timeline) if there is a date or timestamp column, with timeColumn set to that column; not a line chart, which groups by raw values.",
    "  3. One or two breakdowns (type bar or pie) by low-cardinality text columns; avoid ids and free text.",
    "  4. One map (type map) and one heatmap layer on it (add_layer) if the table has a geometry column or latitude and longitude columns.",
    "  5. One records table (type records).",
    "- If the user's message names a focus, follow it when choosing columns; still fill the other slots so there are at least 4 widgets.",
    "- Do not call set_layout: the server arranges the widgets. Never add or change the AI Assistant widget.",
    "- Call add_widget several times in one turn where you can. When the widgets are added, reply in two or three sentences describing what you built.",
    dataAccess === "query"
      ? "- You may call get_column_profile to check how many distinct values a column has before choosing breakdown columns."
      : "- Choose columns from their column names and types only.",
  ];
  return lines.join("\n");
}

export function generateNudge(added: number): string {
  return `Only ${added} ${added === 1 ? "widget was" : "widgets were"} added. A starter dashboard needs at least ${GEN_MIN_WIDGETS}: add more widgets from the recipe now, then reply.`;
}

export function countDataWidgetAdds(ops: readonly AiOp[]): number {
  return ops.filter((o) => o.op === "add_widget").length;
}

export function applyGenerateBands(ops: readonly AiOp[]): AiOp[] {
  return rewriteAddLayouts(ops, placeGenerateBands);
}

/** kbi-mcp finish: the full-width, fit-one-screen layout (no AI column on the dashboard). */
export function applyFitBands(ops: readonly AiOp[]): AiOp[] {
  return rewriteAddLayouts(ops, placeFitBands);
}

function rewriteAddLayouts(
  ops: readonly AiOp[],
  place: (items: readonly { key: number; type: string; rows?: number }[]) => Record<number, { x: number; y: number; w: number; h: number }>,
): AiOp[] {
  const adds = ops.filter((o): o is Extract<AiOp, { op: "add_widget" }> => o.op === "add_widget");
  const rows = (o: (typeof adds)[number]) => {
    const md = (o.config as Record<string, unknown>).markdown;
    return o.type === "text" && typeof md === "string" ? fitTextRows(md) : undefined;
  };
  const rects = place(adds.map((o) => ({ key: o.tempId, type: o.type, rows: rows(o) })));
  const out: AiOp[] = [];
  for (const o of ops) {
    if (o.op === "set_layout") continue;
    if (o.op === "add_widget") out.push({ ...o, layout: { ...rects[o.tempId] } });
    else out.push(o);
  }
  return out;
}
