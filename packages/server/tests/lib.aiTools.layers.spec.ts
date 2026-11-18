// 153-06: per-kind AI layer tools (AILAYER-V22-01..03); MCP stays byte-identical (TOOL153-10).
import { describe, it, expect, vi } from "vitest";
import { parseAiOp } from "@kinetica-bi/shared";
import { MUTATE_TOOLS } from "../src/lib/ai/tools/mutate";
import { QUERY_TOOLS } from "../src/lib/ai/tools/query";
import { buildToolRegistry } from "../src/lib/ai/tools/registry";
import { checkAiOp, type GatewayDeps } from "../src/lib/ai/gateway";
import { createShadow } from "../src/lib/ai/shadow";
import { VIEWER_AI_TOOL_CLASS, isToolAllowedForViewerMode } from "../src/lib/viewerAi";
import { MCP_TOOL_NAMES, mcpToolNames } from "../src/mcpRoutes";
import type { ClassBreakPort, LiveSchemaPort } from "../src/lib/ai/tools/types";

const byName = (n: string) => MUTATE_TOOLS.find((t) => t.name === n)!;
const NEW_TOOLS = ["add_point_layer", "add_class_break_layer", "add_track_layer", "edit_point_layer", "edit_class_break_layer", "edit_track_layer", "make_heatmap_layer"];
const ADD_TOOLS = ["add_point_layer", "add_class_break_layer", "add_track_layer"];
const props = (spec: { jsonSchema: unknown }) => Object.keys((spec.jsonSchema as { properties: Record<string, unknown> }).properties).sort();

describe("per-kind layer tools (153)", () => {
  it("TOOL153-1 add_point_layer", () => {
    const op = byName("add_point_layer").toOp({ tempId: -2, tableId: 5, spatialMode: "latlon", latColumn: "a", lonColumn: "b", colour: "amber", pointSize: 6 });
    expect(op).toEqual({ op: "add_layer", tempId: -2, tableId: 5, renderMode: "raster", spatialMode: "latlon", latColumn: "a", lonColumn: "b", style: { colour: "amber", pointSize: 6 } });
    expect(parseAiOp({ ...(op as object), widgetId: 10 }).ok).toBe(true); // widgetId is resolved by the gateway when omitted
  });
  it("TOOL153-2 add_class_break_layer", () => {
    const t = byName("add_class_break_layer");
    const base = { tempId: -3, tableId: 5, spatialMode: "latlon", latColumn: "a", lonColumn: "b", column: "fare_amount" };
    expect(t.toOp({ ...base, classes: 7, theme: "Set2" })).toMatchObject({ op: "add_layer", renderMode: "classbreak", classBreaks: { column: "fare_amount", count: 7, theme: "Set2" } });
    expect(parseAiOp({ ...(t.toOp({ ...base, classes: 7, theme: "Set2" }) as object), widgetId: 10 }).ok).toBe(true);
    expect(t.args.safeParse({ ...base, classes: 11 }).success).toBe(false);
    expect(t.args.safeParse({ ...base, theme: "#ff0000" }).success).toBe(false);
    expect(t.args.safeParse({ ...base, breaks: [1, 2] }).success).toBe(false);
    expect(t.args.safeParse({ ...base, colour: "amber" }).success).toBe(false);
    expect(t.args.safeParse(base).success).toBe(true);
  });
  it("TOOL153-3 add_track_layer", () => {
    const t = byName("add_track_layer");
    expect(t.toOp({ tempId: -4, tableId: 6 })).toEqual({ op: "add_layer", tempId: -4, tableId: 6, renderMode: "raster", spatialMode: "track" });
    expect(t.toOp({ tempId: -4, tableId: 6, colourByColumn: "vehicle_type" })).toMatchObject({ renderMode: "classbreak", classBreaks: { column: "vehicle_type" } });
    expect(t.toOp({ tempId: -4, tableId: 6, lineWidth: 4, idColumn: "TRACKID" })).toMatchObject({ track: { idColumn: "TRACKID", lineWidth: 4 } });
  });
  it("TOOL153-4 edit tools", () => {
    expect(byName("edit_point_layer").toOp({ id: 71, colour: "teal" })).toEqual({ op: "patch", action: { target: { kind: "layer", id: 71 }, configPatch: { renderMode: "raster", colour: "teal" } } });
    expect(byName("edit_class_break_layer").toOp({ id: 71, theme: "Dark2" })).toEqual({ op: "patch", action: { target: { kind: "layer", id: 71 }, configPatch: { renderMode: "classbreak", classBreaks: { theme: "Dark2" } } } });
    expect(byName("edit_track_layer").toOp({ id: 72, lineWidth: 5 })).toEqual({ op: "patch", action: { target: { kind: "layer", id: 72 }, configPatch: { spatialMode: "track", track: { lineWidth: 5 } } } });
    expect(byName("edit_track_layer").toOp({ id: 72, colourByColumn: "vehicle_type" })).toEqual({ op: "patch", action: { target: { kind: "layer", id: 72 }, configPatch: { spatialMode: "track", renderMode: "classbreak", classBreaks: { column: "vehicle_type" } } } });
  });
  it("TOOL153-5 make_heatmap_layer", () => {
    const t = byName("make_heatmap_layer");
    expect(t.toOp({ id: 71, ramp: "plasma", spatialMode: "latlon", latColumn: "a", lonColumn: "b" })).toEqual({
      op: "patch", action: { target: { kind: "layer", id: 71 }, configPatch: { renderMode: "heatmap", spatialMode: "latlon", latColumn: "a", lonColumn: "b", colormap: "plasma" } },
    });
    expect(t.args.safeParse({ id: 71, dynamicViewId: -3 }).success).toBe(false);
  });
  it("TOOL153-6 flat schemas, no break/hex args, descriptions", () => {
    const r = buildToolRegistry({ dataAccess: "schema" });
    for (const n of NEW_TOOLS) {
      const spec = r.specs.find((s) => s.name === n)!;
      expect(spec, n).toBeDefined();
      const json = JSON.stringify(spec.jsonSchema);
      expect(json).not.toMatch(/anyOf|oneOf|\$ref/);
      for (const bad of ["breaks", "valsType", "color", "hex"]) expect(props(spec), `${n}.${bad}`).not.toContain(bad);
    }
    for (const n of ADD_TOOLS) expect(byName(n).description, n).toContain("reuse the same tempId");
    expect(byName("add_class_break_layer").description).toContain("never send break values or colours");
    expect(byName("edit_class_break_layer").description).toContain("never send break values or colours");
    expect(byName("add_track_layer").description).toContain("x, y, TIMESTAMP and TRACKID");
  });
  it("TOOL153-7 classified change at birth; invisible to MCP", () => {
    for (const n of NEW_TOOLS) {
      expect(VIEWER_AI_TOOL_CLASS[n], n).toBe("change");
      expect(isToolAllowedForViewerMode(n, "answers_filters"), n).toBe(false);
      expect(mcpToolNames("schema")).not.toContain(n);
      expect(mcpToolNames("query")).not.toContain(n);
    }
    expect([...MCP_TOOL_NAMES]).toEqual([
      "list_tables", "describe_table", "get_dashboard", "add_dynamic_view", "add_widget", "add_heatmap_layer",
      "edit_widget", "rename_widget", "change_widget_type", "set_layout", "edit_heatmap_layer", "set_layer_visibility",
      "remove_widget", "remove_layer", "remove_dynamic_view", "apply_filter", "clear_filter",
    ]);
  });
  it("TOOL153-8 the tools reach the 153-04 gateway checks", async () => {
    const table = { id: 5, schema: "demo", name: "trips", columns: [
      { name: "pickup_longitude", type: "double" }, { name: "pickup_latitude", type: "double" }, { name: "fare_amount", type: "double" }] };
    const liveSchema: LiveSchemaPort = { describe: vi.fn(async (id: number) => (id === 5 ? { ok: true as const, table } : { ok: false as const })) };
    const port: ClassBreakPort = { compute: async () => ({ ok: true, valsType: "numeric", breaks: [{ min: 1, max: 2 }, { min: 2, max: 3 }] }) };
    const deps: GatewayDeps = {
      username: "ann", dashboardId: 1, shadow: createShadow({ widgets: [{ id: 10, type: "map", title: "M" }], layers: [], dynamicViews: [], filters: [] }),
      liveSchema, getPermissions: () => new Set(["dashboards:view", "ai:use"]), canViewDashboard: () => true, dashboardTableIds: () => [5],
      classBreaks: port, dynamicViewInfo: () => undefined,
    };
    const base = { tableId: 5, spatialMode: "latlon", latColumn: "pickup_latitude", lonColumn: "pickup_longitude" };
    const ok = await checkAiOp(deps, byName("add_class_break_layer"), JSON.stringify({ tempId: -1, ...base, column: "fare_amount" }));
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(JSON.stringify(ok.op)).toContain("breaks");
    const bad = await checkAiOp(deps, byName("add_point_layer"), JSON.stringify({ tempId: -2, ...base, lonColumn: "lng" }));
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.reasons.join(" ")).toBe("Column 'lng' not found; needs a numeric longitude column. Candidates: pickup_longitude");
  });
  it("TOOL153-10 MCP behaviour is byte-identical (heatmap tools untouched)", () => {
    for (const access of ["schema", "query"] as const) {
      const full = buildToolRegistry({ dataAccess: access, extraTools: [...QUERY_TOOLS] });
      const allowed = new Set(mcpToolNames(access));
      const reg = full.tools.filter((t) => allowed.has(t.name));
      expect(reg.map((t) => t.name).sort()).toEqual([...allowed].sort());
      const edit = reg.find((t) => t.name === "edit_heatmap_layer") as typeof MUTATE_TOOLS[number];
      const add = reg.find((t) => t.name === "add_heatmap_layer") as typeof MUTATE_TOOLS[number];
      const p = (edit.toOp({ id: 4, ramp: "viridis", reverseRamp: true }) as { action: { configPatch: Record<string, unknown> } }).action.configPatch;
      expect(edit.toOp({ id: 4, ramp: "viridis", reverseRamp: true })).toEqual({ op: "patch", action: { target: { kind: "layer", id: 4 }, configPatch: { colormap: "viridis", reverseColormap: true } } });
      expect("renderMode" in p).toBe(false);
      expect((edit.toOp({ id: 4, dynamicViewId: -3 }) as { action: { configPatch: unknown } }).action.configPatch).toEqual({ dynamicViewId: -3 });
      expect(add.toOp({ tempId: -2, tableId: 5, spatialMode: "latlon", latColumn: "pickup_latitude", lonColumn: "pickup_longitude", ramp: "plasma", blurRadius: 8, opacity: 0.6, weightColumn: "fare_amount", name: "Pickups" })).toEqual({
        op: "add_layer", tempId: -2, tableId: 5, renderMode: "heatmap", spatialMode: "latlon", latColumn: "pickup_latitude", lonColumn: "pickup_longitude", name: "Pickups",
        style: { colormap: "plasma", blurRadius: 8, opacity: 0.6, valueColumn: "fare_amount" },
      });
      expect(props(full.specs.find((s) => s.name === "edit_heatmap_layer")!)).toEqual(["blurRadius", "dynamicViewId", "id", "name", "opacity", "ramp", "reverseRamp", "weightColumn"]);
      expect(props(full.specs.find((s) => s.name === "add_heatmap_layer")!)).toEqual(["blurRadius", "dynamicViewId", "latColumn", "lonColumn", "mapWidgetId", "name", "opacity", "ramp", "reverseRamp", "spatialMode", "tableId", "tempId", "weightColumn", "wkbColumn", "wktColumn"]);
    }
  });
});
