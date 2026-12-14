/** Phase 169 (SWIPE-V25-01): the Swipe toolbar button is a toggle, not a draw mode. */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, fireEvent, screen, cleanup } from "@testing-library/react";
import MapDrawToolbar from "./MapDrawToolbar";

function setup(swipeAvailable: boolean, swipeOn = false) {
  const onToggleSwipe = vi.fn();
  const onModeChange = vi.fn();
  render(
    <MapDrawToolbar
      drawMode="info"
      onModeChange={onModeChange}
      shapesCount={0}
      onClearAll={vi.fn()}
      eligibleTargetTableNames={["demo.nyctaxi"]}
      swipeAvailable={swipeAvailable}
      swipeOn={swipeOn}
      onToggleSwipe={onToggleSwipe}
    />,
  );
  return { onToggleSwipe, onModeChange };
}
const labels = () =>
  [...screen.getByRole("toolbar", { name: "Drawing tools" }).querySelectorAll("button")].map((b) => b.getAttribute("aria-label"));

describe("SWIPE-TB", () => {
  beforeEach(() => cleanup());
  it("SWTB-1 no visible layers -> no Swipe button", () => {
    setup(false);
    expect(labels()).not.toContain("Swipe");
  });
  it("SWTB-2 Swipe is last; pressed state follows swipeOn; click toggles without a mode change", () => {
    const { onToggleSwipe, onModeChange } = setup(true);
    expect(labels().at(-1)).toBe("Swipe");
    const b = screen.getByRole("button", { name: "Swipe" });
    expect(b).toHaveAttribute("aria-pressed", "false");
    expect(b).toHaveAttribute("title", "Swipe: compare layers with a divider");
    fireEvent.click(b);
    expect(onToggleSwipe).toHaveBeenCalledTimes(1);
    expect(onModeChange).not.toHaveBeenCalled();
    cleanup();
    setup(true, true);
    expect(screen.getByRole("button", { name: "Swipe" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Swipe" }).className).toContain("is-active");
  });
});
