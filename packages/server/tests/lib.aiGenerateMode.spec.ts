import { describe, it, expect } from "vitest";
import { placeGenerateBands, type AiOp } from "@kinetica-bi/shared";
import {
  GENERATE_ASK_JOIN_NUDGE, GEN_MULTI_MIN_STEPS, buildMultiTableRecipe,
  GENERATE_TOO_FEW_MESSAGE, applyGenerateBands, buildGenerateRecipe, countDataWidgetAdds, generateLimits, generateNudge,
} from "../src/lib/ai/generateMode";

const add = (tempId: number, type: string, layout?: { x: number; y: number; w: number; h: number }): AiOp =>
  ({ op: "add_widget", tempId, type, title: `w${tempId}`, config: {}, ...(layout ? { layout } : {}) }) as AiOp;

describe("generateMode", () => {
  it("GENMODE-1 limits", () => {
    expect(generateLimits({ maxToolSteps: 8, maxNewWidgets: 6 })).toEqual({ maxToolSteps: 20, maxNewWidgets: 8 });
    expect(generateLimits({ maxToolSteps: 30, maxNewWidgets: 30 })).toEqual({ maxToolSteps: 30, maxNewWidgets: 8 });
    expect(generateLimits({ maxToolSteps: 50, maxNewWidgets: 2 }).maxToolSteps).toBe(50);
    expect(generateLimits({ maxToolSteps: 80, maxNewWidgets: 2 }).maxToolSteps).toBe(50);
  });
  it("GENMODE-2 recipe", () => {
    const s = buildGenerateRecipe("schema");
    for (const f of ["between 4 and 8", "bignumber", "line", "records", "add_layer", "heatmap", "Do not call set_layout", "column names and types"]) {
      expect(s).toContain(f);
    }
    expect(s).not.toContain("get_column_profile");
    expect(buildGenerateRecipe("query")).toContain("get_column_profile");
    expect(s).not.toContain("12 tools");
    expect(buildGenerateRecipe("query")).not.toContain("12 tools");
  });
  it("GENMODE-3 nudge", () => {
    expect(generateNudge(2)).toBe("Only 2 widgets were added. A starter dashboard needs at least 4: add more widgets from the recipe now, then reply.");
    expect(generateNudge(1)).toContain("1 widget was added");
  });
  it("GENMODE-4 count", () => {
    const ops = [add(-1, "bar"), { op: "add_layer", tempId: -9, widgetId: -1, tableId: "t", renderMode: "heatmap" } as unknown as AiOp, add(-2, "map")];
    expect(countDataWidgetAdds(ops)).toBe(2);
  });
  it("GENMODE-5 rewrite", () => {
    const layer = { op: "add_layer", tempId: -9, widgetId: -2, tableId: "t", renderMode: "heatmap" } as unknown as AiOp;
    const ops: AiOp[] = [
      add(-1, "bignumber", { x: 0, y: 50, w: 9, h: 14 }), layer, add(-2, "map", { x: 3, y: 3, w: 28, h: 45 }),
      { op: "set_layout", items: [{ id: -1, x: 0, y: 0, w: 9, h: 14 }] } as AiOp, add(-3, "records"),
    ];
    const snap = JSON.stringify(ops);
    const out = applyGenerateBands(ops);
    const rects = placeGenerateBands([{ key: -1, type: "bignumber" }, { key: -2, type: "map" }, { key: -3, type: "records" }]);
    expect(out).toHaveLength(4);
    expect(out.map((o) => o.op)).toEqual(["add_widget", "add_layer", "add_widget", "add_widget"]);
    expect(out[1]).toBe(layer);
    expect((out[0] as { layout: unknown }).layout).toEqual(rects[-1]);
    expect((out[2] as { layout: unknown }).layout).toEqual(rects[-2]);
    expect((out[3] as { layout: unknown }).layout).toEqual(rects[-3]);
    expect(JSON.stringify(ops)).toBe(snap);
  });
  it("GENMODE-6 constant", () => {
    expect(GENERATE_TOO_FEW_MESSAGE).toBe("Couldn't build a starter dashboard from this table. Try again, or ask for specific charts.");
  });
});

const PIN_SCHEMA = "- Generate mode: this dashboard was just created from the table listed above and has no charts yet. Build a starter dashboard in this answer.\n- Add between 4 and 8 widgets with add_widget, all on that table, following this recipe and skipping any slot that does not fit its columns:\n  1. One to three KPIs (type bignumber), for example a row count and the sum or average of key numeric columns.\n  2. One time trend (type timeline) if there is a date or timestamp column, with timeColumn set to that column; not a line chart, which groups by raw values.\n  3. One or two breakdowns (type bar or pie) by low-cardinality text columns; avoid ids and free text.\n  4. One map (type map) and one heatmap layer on it (add_layer) if the table has a geometry column or latitude and longitude columns.\n  5. One records table (type records).\n- If the user's message names a focus, follow it when choosing columns; still fill the other slots so there are at least 4 widgets.\n- Do not call set_layout: the server arranges the widgets. Never add or change the AI Assistant widget.\n- Call add_widget several times in one turn where you can. When the widgets are added, reply in two or three sentences describing what you built.\n- Choose columns from their column names and types only.";
const PIN_QUERY = "- Generate mode: this dashboard was just created from the table listed above and has no charts yet. Build a starter dashboard in this answer.\n- Add between 4 and 8 widgets with add_widget, all on that table, following this recipe and skipping any slot that does not fit its columns:\n  1. One to three KPIs (type bignumber), for example a row count and the sum or average of key numeric columns.\n  2. One time trend (type timeline) if there is a date or timestamp column, with timeColumn set to that column; not a line chart, which groups by raw values.\n  3. One or two breakdowns (type bar or pie) by low-cardinality text columns; avoid ids and free text.\n  4. One map (type map) and one heatmap layer on it (add_layer) if the table has a geometry column or latitude and longitude columns.\n  5. One records table (type records).\n- If the user's message names a focus, follow it when choosing columns; still fill the other slots so there are at least 4 widgets.\n- Do not call set_layout: the server arranges the widgets. Never add or change the AI Assistant widget.\n- Call add_widget several times in one turn where you can. When the widgets are added, reply in two or three sentences describing what you built.\n- You may call get_column_profile to check how many distinct values a column has before choosing breakdown columns.";

describe("generateMode several tables (GENMULTI)", () => {
  it("GENMMODE-1 single-table recipe byte-identical", () => {
    expect(buildGenerateRecipe("schema")).toBe(PIN_SCHEMA);
    expect(buildGenerateRecipe("query")).toBe(PIN_QUERY);
    expect(generateLimits({ maxToolSteps: 8, maxNewWidgets: 6 })).toEqual({ maxToolSteps: 20, maxNewWidgets: 8 });
    expect(generateLimits({ maxToolSteps: 30, maxNewWidgets: 30 })).toEqual({ maxToolSteps: 30, maxNewWidgets: 8 });
  });
  it("GENMMODE-2 step floor", () => {
    expect(GEN_MULTI_MIN_STEPS).toBe(30);
    expect(generateLimits({ maxToolSteps: 8, maxNewWidgets: 6 }, { tables: 2 })).toEqual({ maxToolSteps: 30, maxNewWidgets: 8 });
    expect(generateLimits({ maxToolSteps: 8, maxNewWidgets: 6 }, { tables: 1 }).maxToolSteps).toBe(20);
    expect(generateLimits({ maxToolSteps: 80, maxNewWidgets: 6 }, { tables: 3 }).maxToolSteps).toBe(50);
  });
  it("GENMMODE-3 ask variant", () => {
    const s = buildMultiTableRecipe("schema", { maxJoins: 3, canAsk: true });
    for (const f of ["Do not call add_widget, add_dynamic_view or any layer tool in this answer", "Choices:", "exactly the choice texts", "ending in ?"]) expect(s).toContain(f);
    expect(s).not.toContain("Add between 4 and 8 widgets");
  });
  it("GENMMODE-4 build variant", () => {
    const s = buildMultiTableRecipe("schema", { maxJoins: 3, canAsk: false });
    for (const f of ["copy joins from joinFacts", "type left", "groupBy and aggregates only", "never a columns row view", "at most 3 joins", "Add between 4 and 8 widgets", "1 or 2", "Keep tables separate", "has no joins, do not ask", "name each join key and the join type", "Do not call set_layout"]) expect(s).toContain(f);
    expect(buildMultiTableRecipe("schema", { maxJoins: 2, canAsk: false })).toContain("at most 2 joins");
  });
  it("GENMMODE-5 data access", () => {
    const q = buildMultiTableRecipe("query", { maxJoins: 3, canAsk: false });
    expect(q).toContain("run_query");
    expect(q).toContain("SELECT COUNT(*)");
    const s = buildMultiTableRecipe("schema", { maxJoins: 3, canAsk: false });
    expect(s).toContain("you cannot see row values");
    expect(s).not.toContain("run_query");
  });
  it("GENMMODE-6 nudge and shared lines", () => {
    expect(GENERATE_ASK_JOIN_NUDGE).toContain("Ask the join question now");
    expect(GENERATE_ASK_JOIN_NUDGE).toContain("Choices:");
    for (const canAsk of [true, false]) {
      const s = buildMultiTableRecipe("schema", { maxJoins: 3, canAsk });
      expect(s).toContain("Never add or change the AI Assistant widget.");
      expect(s.startsWith("- Generate mode: this dashboard was just created from the tables listed above")).toBe(true);
    }
  });
});
