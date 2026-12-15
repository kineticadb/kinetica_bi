/** Phase 170 (GOTO-V25-01): the "Go to coordinates" toolbar button (a strip toggle, not a draw mode). */
import { describe, it, expect, vi } from "vitest";
import { render, fireEvent, screen } from "@testing-library/react";
import MapDrawToolbar from "./MapDrawToolbar";

describe("GOTO-TB", () => {
  it("GTTB-1 always shown after Measure; toggles the strip without a mode change", () => {
    const onToggleGoto = vi.fn();
    const onModeChange = vi.fn();
    render(
      <MapDrawToolbar drawMode="info" onModeChange={onModeChange} shapesCount={0} onClearAll={vi.fn()} eligibleTargetTableNames={[]} gotoOpen={false} onToggleGoto={onToggleGoto} />,
    );
    const labels = [...screen.getByRole("toolbar", { name: "Drawing tools" }).querySelectorAll("button")].map((b) => b.getAttribute("aria-label"));
    expect(labels).toEqual(["Pan", "Info", "Nearest", "Spatial filter", "Measure", "Go to coordinates"]);
    const b = screen.getByRole("button", { name: "Go to coordinates" });
    expect(b).toHaveAttribute("aria-expanded", "false");
    expect(b).toHaveAttribute("title", "Go to coordinates");
    expect(b).not.toBeDisabled();
    fireEvent.click(b);
    expect(onToggleGoto).toHaveBeenCalledTimes(1);
    expect(onModeChange).not.toHaveBeenCalled();
  });
});
