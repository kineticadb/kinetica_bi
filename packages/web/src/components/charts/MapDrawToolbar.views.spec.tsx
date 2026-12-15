/** Phase 168 (SVIEW-V25-01/03): the "Saved views" toolbar button (a column toggle, not a draw mode). */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, fireEvent, screen, cleanup } from "@testing-library/react";
import MapDrawToolbar from "./MapDrawToolbar";

function setup(viewsAvailable: boolean, viewsOpen = false) {
  const onToggleViews = vi.fn();
  const onModeChange = vi.fn();
  render(
    <MapDrawToolbar
      drawMode="info"
      onModeChange={onModeChange}
      shapesCount={0}
      onClearAll={vi.fn()}
      eligibleTargetTableNames={["demo.nyctaxi"]}
      viewsAvailable={viewsAvailable}
      viewsOpen={viewsOpen}
      onToggleViews={onToggleViews}
    />,
  );
  return { onToggleViews, onModeChange };
}
const labels = () =>
  [...screen.getByRole("toolbar", { name: "Drawing tools" }).querySelectorAll("button")].map((b) => b.getAttribute("aria-label"));

describe("SVIEW-TB", () => {
  beforeEach(() => cleanup());

  it("SVTB-1 no views and no edit right -> no button (toolbar unchanged)", () => {
    setup(false);
    expect(labels()).toEqual(["Pan", "Info", "Nearest", "Spatial filter", "Measure"]);
  });

  it("SVTB-2 the button sits below Measure and toggles the column", () => {
    const { onToggleViews, onModeChange } = setup(true);
    expect(labels()).toEqual(["Pan", "Info", "Nearest", "Spatial filter", "Measure", "Saved views"]);
    const btn = screen.getByRole("button", { name: "Saved views" });
    expect(btn).toHaveAttribute("aria-expanded", "false");
    expect(btn).toHaveAttribute("title", "Saved views");
    fireEvent.click(btn);
    expect(onToggleViews).toHaveBeenCalledTimes(1);
    expect(onModeChange).not.toHaveBeenCalled();
  });

  it("SVTB-3 open -> active + expanded; clicking again toggles (closes)", () => {
    const { onToggleViews } = setup(true, true);
    const btn = screen.getByRole("button", { name: "Saved views" });
    expect(btn.className).toContain("is-active");
    expect(btn).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(btn);
    expect(onToggleViews).toHaveBeenCalledTimes(1);
  });
});
