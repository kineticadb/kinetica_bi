/** Unlink warning: which map layers draw from a table that is about to be removed from the dashboard. */
import { describe, it, expect } from "vitest";
import { layersUsingTable, tableRemovalWarning } from "./tableUsage";
import type { DashboardLayerDto, TableDto } from "../api/client";

const L = (id: number, table_id: number, config: Record<string, unknown> = {}, dv: number | null = null) =>
  ({ id, table_id, dynamic_view_id: dv, config: { renderMode: "raster", ...config } }) as unknown as DashboardLayerDto;
const taxi = { id: 1, name: "nyctaxi", schema: "demo" } as TableDto;

describe("TUSE-1: layersUsingTable", () => {
  it("lists table-bound layers on that table by display name; skips other tables and dynamic-view layers", () => {
    const layers = [L(1, 1, { name: "Pickups" }), L(2, 2), L(3, 1, { renderMode: "heatmap" }), L(4, 1, {}, 9), L(5, 1, { name: "  " })];
    expect(layersUsingTable(layers, taxi)).toEqual(["Pickups", "demo.nyctaxi — heatmap", "demo.nyctaxi — raster"]);
  });
  it("no layers on the table -> empty", () => {
    expect(layersUsingTable([L(1, 2)], taxi)).toEqual([]);
  });
});

describe("TUSE-2: tableRemovalWarning", () => {
  it("singular / plural wording; null when unused", () => {
    expect(tableRemovalWarning([])).toBeNull();
    expect(tableRemovalWarning(["Pickups"])).toBe("Used by 1 map layer: Pickups. It will stop drawing.");
    expect(tableRemovalWarning(["Pickups", "States"])).toBe("Used by 2 map layers: Pickups, States. They will stop drawing.");
  });
});
