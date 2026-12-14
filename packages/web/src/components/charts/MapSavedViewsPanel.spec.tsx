/** Phase 168 (SVIEW-V25-01/02/03): the saved views column beside the "Saved views" button. */
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import MapSavedViewsPanel from "./MapSavedViewsPanel";
import type { SavedView } from "../../lib/savedViews";
import { MAX_SAVED_VIEWS } from "../../lib/savedViews";

const views: SavedView[] = [
  { id: "a", name: "Manhattan", center: [1, 2], zoom: 12 },
  { id: "b", name: "JFK airport", center: [3, 4], zoom: 13 },
];

const setup = (over: Partial<React.ComponentProps<typeof MapSavedViewsPanel>> = {}) => {
  const props = {
    views,
    canEdit: true,
    onGo: vi.fn(),
    onSave: vi.fn(),
    onRename: vi.fn(),
    onDelete: vi.fn(),
    onEscape: vi.fn(),
    ...over,
  };
  render(<MapSavedViewsPanel {...props} />);
  return props;
};

describe("SVP: saved views column", () => {
  it("SVP-1 lists the views; clicking a name goes there", () => {
    const p = setup();
    expect(screen.getByRole("group", { name: "Saved views" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Go to JFK airport" }));
    expect(p.onGo).toHaveBeenCalledWith(views[1]);
  });

  it("SVP-2 viewers: no save row, no rename/delete", () => {
    setup({ canEdit: false });
    expect(screen.queryByRole("button", { name: "Save current view" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Rename Manhattan" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Delete Manhattan" })).toBeNull();
  });

  it("SVP-3 save: name prefilled 'View 3', Enter saves the trimmed name; blank can't be saved", () => {
    const p = setup();
    fireEvent.click(screen.getByRole("button", { name: "Save current view" }));
    const input = screen.getByRole("textbox", { name: "New view name" }) as HTMLInputElement;
    expect(input.value).toBe("View 3");
    fireEvent.change(input, { target: { value: "   " } });
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    fireEvent.change(input, { target: { value: "  Midtown " } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(p.onSave).toHaveBeenCalledWith("Midtown");
  });

  it("SVP-4 rename inline: Enter commits, Escape cancels without closing the column", () => {
    const p = setup();
    fireEvent.click(screen.getByRole("button", { name: "Rename Manhattan" }));
    const input = screen.getByRole("textbox", { name: "View name" });
    fireEvent.change(input, { target: { value: "Lower Manhattan" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(p.onRename).toHaveBeenCalledWith("a", "Lower Manhattan");

    fireEvent.click(screen.getByRole("button", { name: "Rename JFK airport" }));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "View name" }), { key: "Escape" });
    expect(screen.queryByRole("textbox", { name: "View name" })).toBeNull();
    expect(p.onEscape).not.toHaveBeenCalled();
  });

  it("SVP-5 delete asks first; only 'Delete' removes", () => {
    const p = setup();
    fireEvent.click(screen.getByRole("button", { name: "Delete Manhattan" }));
    expect(p.onDelete).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Keep" }));
    expect(p.onDelete).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Delete Manhattan" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm delete Manhattan" }));
    expect(p.onDelete).toHaveBeenCalledWith("a");
  });

  it("SVP-6 at the limit the save row says so instead", () => {
    const full = Array.from({ length: MAX_SAVED_VIEWS }, (_, i) => ({ id: String(i), name: `V${i}`, center: [0, 0] as [number, number], zoom: 2 }));
    setup({ views: full });
    expect(screen.queryByRole("button", { name: "Save current view" })).toBeNull();
    expect(screen.getByText(`Limit of ${MAX_SAVED_VIEWS} views reached`)).toBeInTheDocument();
  });

  it("SVP-7 editors with no views see an empty hint; Escape on the column calls onEscape", () => {
    const p = setup({ views: [] });
    expect(screen.getByText("No saved views yet")).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("group", { name: "Saved views" }), { key: "Escape" });
    expect(p.onEscape).toHaveBeenCalled();
  });
});
