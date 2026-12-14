/** Unlink warning: which map layers draw from a table that is about to be removed from the dashboard. */
import { describe, it, expect } from "vitest";
import { layersUsingTable, tableRemovalWarning, widgetsUsingTable } from "./tableUsage";
import type { DashboardLayerDto, TableDto, WidgetDto } from "../api/client";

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

const W = (id: number, type: string, title: string, config: Record<string, unknown>) =>
  ({ id, type, title, config }) as unknown as WidgetDto;

describe("TUSE-3: widgetsUsingTable", () => {
  it("lists widgets bound to the table by title; skips other tables, dynamic-view widgets, maps and unbound widgets", () => {
    const widgets = [
      W(1, "bar", "Fares by hour", { tableId: 1 }),
      W(2, "records", "Trips", { tableId: 1 }),
      W(3, "bar", "Other table", { tableId: 2 }),
      W(4, "bar", "From a view", { tableId: 1, dynamicViewId: 7 }),
      W(5, "map", "Map", { tableId: 1 }),
      W(6, "text", "Notes", {}),
      W(7, "pie", "  ", { tableId: 1 }),
    ];
    expect(widgetsUsingTable(widgets, taxi)).toEqual(["Fares by hour", "Trips", "Untitled pie"]);
  });
});

describe("TUSE-4: tableRemovalWarning with widgets", () => {
  it("widgets only / widgets + layers; the layers-only wording is unchanged", () => {
    expect(tableRemovalWarning([], [])).toBeNull();
    expect(tableRemovalWarning([], ["Trips"])).toBe("Used by 1 widget: Trips. It will stop showing data.");
    expect(tableRemovalWarning([], ["Trips", "Fares"])).toBe("Used by 2 widgets: Trips, Fares. They will stop showing data.");
    expect(tableRemovalWarning(["Pickups"], ["Trips"])).toBe(
      "Used by 1 widget (Trips) and 1 map layer (Pickups). They will stop showing data.",
    );
    expect(tableRemovalWarning(["Pickups"], [])).toBe("Used by 1 map layer: Pickups. It will stop drawing.");
  });
});
