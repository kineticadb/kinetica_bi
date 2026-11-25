import { describe, it, expect } from "vitest";
import { AI_INSIGHTS_NEEDS_QUERY_MESSAGE, AI_INSIGHTS_AF_NOTE } from "@kinetica-bi/shared";
import { friendlyProgressLabel, formatElapsed, describeSkipped, TOOL_PROGRESS, TOOL_NOUN, INSIGHT_COPY, insightQuestion } from "./chatText";

describe("chatText", () => {
  it("CT-1: friendly progress labels", () => {
    expect(friendlyProgressLabel({ event: "step", data: { n: 1, tool: "add_widget", label: 'Added bar "T"' } })).toBe("Adding a chart…");
    expect(friendlyProgressLabel({ event: "step", data: { n: 1, tool: "describe_table", label: "x" } })).toBe("Reading the table columns…");
    expect(friendlyProgressLabel({ event: "step", data: { n: 1, tool: "mystery", label: "Raw label" } })).toBe("Raw label");
    expect(friendlyProgressLabel({ event: "status", data: { phase: "thinking", label: "Thinking…" } })).toBe("Thinking…");
    expect(friendlyProgressLabel({ event: "status", data: { phase: "waiting_provider", label: "w", seconds: 7 } })).toBe(
      "Waiting for the AI provider, retrying in 7s…",
    );
  });
  it("CT-2: elapsed formatting", () => {
    expect(formatElapsed(9_999)).toBe("");
    expect(formatElapsed(12_400)).toBe(" · 12s");
  });
  it("CT-3: skipped wording", () => {
    expect(describeSkipped({ label: "add_widget", stage: "shape", reasons: ["type: invalid"] })).toBe("Couldn't do: add a chart (type: invalid)");
    expect(describeSkipped({ label: "x", stage: "clarification", reasons: [] })).toBeNull();
    expect(describeSkipped({ label: 'Add bar "T"', stage: "shape", reasons: ["bad"] })).toBe('Couldn\'t do: Add bar "T" (bad)');
    expect(describeSkipped({ label: "unknown_tool", stage: "shape", reasons: [] })).toBe("Couldn't do: make a change");
  });
  it("CHATF-5: filter tool copy", () => {
    expect(friendlyProgressLabel({ event: "step", data: { n: 1, tool: "apply_filter", label: "x" } })).toBe("Applying a filter…");
    expect(friendlyProgressLabel({ event: "step", data: { n: 1, tool: "clear_filter", label: "x" } })).toBe("Clearing filters…");
    expect(describeSkipped({ label: "apply_filter", stage: "cap", reasons: ["too many"] })).toContain("apply a filter");
  });

  it("TXT153-1: layer tools have progress words", () => {
    expect(TOOL_PROGRESS.add_point_layer).toBe("Adding a point layer…");
    expect(TOOL_PROGRESS.add_class_break_layer).toBe("Adding a class-break layer…");
    expect(TOOL_PROGRESS.add_track_layer).toBe("Adding a track layer…");
    expect(TOOL_PROGRESS.edit_point_layer).toBe("Updating a point layer…");
    expect(TOOL_PROGRESS.edit_class_break_layer).toBe("Updating a class-break layer…");
    expect(TOOL_PROGRESS.edit_track_layer).toBe("Updating a track layer…");
    expect(TOOL_PROGRESS.make_heatmap_layer).toBe("Making a heatmap layer…");
  });
  it("TXT153-2: layer tool refusals read in words", () => {
    expect(TOOL_NOUN.add_point_layer).toBe("add a point layer");
    expect(TOOL_NOUN.add_class_break_layer).toBe("add a class-break layer");
    expect(TOOL_NOUN.add_track_layer).toBe("add a track layer");
    expect(TOOL_NOUN.edit_point_layer).toBe("change a point layer");
    expect(TOOL_NOUN.edit_class_break_layer).toBe("change a class-break layer");
    expect(TOOL_NOUN.edit_track_layer).toBe("change a track layer");
    expect(TOOL_NOUN.make_heatmap_layer).toBe("make a heatmap layer");
    const t = describeSkipped({
      label: "add_track_layer",
      stage: "live_schema",
      reasons: ["No track id column given and the table has no 'TRACKID' column; needs a track id column (text or number). Candidates: vendor_id"],
    });
    expect(t?.startsWith("Couldn't do: add a track layer (No track id column given")).toBe(true);
    expect(describeSkipped({ label: 'Add class-break layer "Fares"', stage: "x", reasons: [] })).toBe('Couldn\'t do: Add class-break layer "Fares"');
  });
});

describe("Find insights copy (155)", () => {
  it("INSWEB-1: insightQuestion", () => {
    expect(insightQuestion("")).toBe("Find insights");
    expect(insightQuestion("   ")).toBe("Find insights");
    expect(insightQuestion("  tips ")).toBe("Find insights about tips");
    const long = insightQuestion("x".repeat(2500));
    expect(long.length).toBeLessThanOrEqual(2000);
    expect(long.startsWith("Find insights about ")).toBe(true);
  });
  it("INSWEB-2: INSIGHT_COPY strings", () => {
    expect(INSIGHT_COPY.button).toBe("Find insights");
    expect(INSIGHT_COPY.needsQuery).toBe(AI_INSIGHTS_NEEDS_QUERY_MESSAGE);
    expect(INSIGHT_COPY.afNote).toBe(AI_INSIGHTS_AF_NOTE);
    expect(INSIGHT_COPY.addChart).toBe("Add chart");
    expect(INSIGHT_COPY.adding).toBe("Adding…");
    expect(INSIGHT_COPY.added).toBe("Added");
    expect(INSIGHT_COPY.noChart).toBe("No chart available");
    expect(INSIGHT_COPY.expired).toBe("These findings expired. Run Find insights again.");
    expect(INSIGHT_COPY.addFailed).toBe("Couldn't add the chart. Try again.");
    expect(INSIGHT_COPY.preparingChart).toBe("Preparing a chart…");
    expect(INSIGHT_COPY.filtersNotApplied(["payment_type", "zone"])).toBe("Findings cover all rows; your filters on payment_type, zone are not applied.");
    expect(INSIGHT_COPY.addPrompt("Card trips tip 3x more")).toBe("Add chart: Card trips tip 3x more");
    expect(INSIGHT_COPY.addAnswer("Bar: avg tip")).toBe("Added: Bar: avg tip");
    expect(INSIGHT_COPY.notAdded(["column fare not found"])).toBe("Couldn't add this chart: column fare not found");
  });
  it("INSWEB-3: report_findings progress", () => {
    expect(TOOL_PROGRESS.report_findings).toBe("Writing up findings…");
  });
});
