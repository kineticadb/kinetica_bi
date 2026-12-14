/** Manage Dashboard Tables: removing a table that map layers draw from warns and names them first. */
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import type { DashboardLayerDto, TableDto, WidgetDto } from "../api/client";

vi.mock("../api/client", async (orig) => ({
  ...(await orig<typeof import("../api/client")>()),
  listTables: vi.fn().mockResolvedValue([]),
}));

import { TablePickerModal } from "./DashboardsPage";

const taxi = { id: 1, name: "nyctaxi", schema: "demo", columns: { a: "int" } } as unknown as TableDto;
const states = { id: 2, name: "us_states", schema: "ki_home", columns: { WKT: "geometry" } } as unknown as TableDto;
const layer = { id: 49, table_id: 1, dynamic_view_id: null, config: { name: "Pickups", renderMode: "heatmap" } } as unknown as DashboardLayerDto;

const setup = () => {
  const onRemove = vi.fn();
  render(<TablePickerModal associatedTables={[taxi, states]} layers={[layer]} onAdd={vi.fn()} onRemove={onRemove} onClose={vi.fn()} />);
  return onRemove;
};
const removeBtns = () => screen.getAllByRole("button", { name: "Remove" });

describe("UNLINK-WARN", () => {
  it("UNLINK-1: a table used by a map layer warns with the layer names; 'Remove anyway' removes", () => {
    const onRemove = setup();
    fireEvent.click(removeBtns()[0]);
    expect(screen.getByRole("alert")).toHaveTextContent("Used by 1 map layer: Pickups. It will stop drawing.");
    expect(screen.queryByRole("button", { name: "Yes" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Remove anyway" }));
    expect(onRemove).toHaveBeenCalledWith(1);
  });
  it("UNLINK-2: Cancel closes the warning without removing", () => {
    const onRemove = setup();
    fireEvent.click(removeBtns()[0]);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(onRemove).not.toHaveBeenCalled();
  });
  it("UNLINK-3: a table no layer uses keeps the plain 'Remove? Yes' confirm", () => {
    const onRemove = setup();
    fireEvent.click(removeBtns()[1]);
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Yes" }));
    expect(onRemove).toHaveBeenCalledWith(2);
  });
  it("UNLINK-4: widgets bound to the table are named too", () => {
    const widget = { id: 5, type: "bar", title: "Fares by hour", config: { tableId: 2 } } as unknown as WidgetDto;
    render(<TablePickerModal associatedTables={[taxi, states]} layers={[layer]} widgets={[widget]} onAdd={vi.fn()} onRemove={vi.fn()} onClose={vi.fn()} />);
    fireEvent.click(removeBtns()[1]);
    expect(screen.getByRole("alert")).toHaveTextContent("Used by 1 widget: Fares by hour. It will stop showing data.");
    expect(screen.getByRole("button", { name: "Remove anyway" })).toBeInTheDocument();
  });
});
