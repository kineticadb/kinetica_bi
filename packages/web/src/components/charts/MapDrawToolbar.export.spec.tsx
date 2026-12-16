/** Phase 173 (MEXP-V26-01): "Export map" is the last toolbar button, for everyone who can see the map. */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, fireEvent, screen, cleanup } from "@testing-library/react";
import MapDrawToolbar from "./MapDrawToolbar";

function setup(onExportMap?: () => void, eligible: string[] = ["demo.nyctaxi"]) {
  const onModeChange = vi.fn();
  render(
    <MapDrawToolbar
      drawMode="pan"
      onModeChange={onModeChange}
      shapesCount={0}
      onClearAll={vi.fn()}
      eligibleTargetTableNames={eligible}
      viewsAvailable
      onToggleViews={vi.fn()}
      onToggleGoto={vi.fn()}
      swipeAvailable
      onToggleSwipe={vi.fn()}
      onExportMap={onExportMap}
    />,
  );
  return { onModeChange };
}
const labels = () =>
  [...screen.getByRole("toolbar", { name: "Drawing tools" }).querySelectorAll("button")].map((b) => b.getAttribute("aria-label"));

describe("MEXP-TB", () => {
  beforeEach(() => cleanup());

  it("MEXP-TB1 Export map is last (after Swipe), with the download icon and a title", () => {
    setup(vi.fn());
    expect(labels().slice(-2)).toEqual(["Swipe", "Export map"]);
    const b = screen.getByRole("button", { name: "Export map" });
    expect(b.querySelector("svg")?.getAttribute("data-icon")).toBe("download");
    expect(b).toHaveAttribute("title", "Export map as PNG or PDF");
    expect(b).toHaveAttribute("aria-haspopup", "dialog");
  });

  it("MEXP-TB2 click opens the dialog (callback), never a mode change; enabled without spatial tables", () => {
    const onExportMap = vi.fn();
    const { onModeChange } = setup(onExportMap, []);
    const b = screen.getByRole("button", { name: "Export map" }) as HTMLButtonElement;
    expect(b.disabled).toBe(false);
    fireEvent.click(b);
    expect(onExportMap).toHaveBeenCalledTimes(1);
    expect(onModeChange).not.toHaveBeenCalled();
  });

  it("MEXP-TB3 no callback -> no button", () => {
    setup(undefined);
    expect(labels()).not.toContain("Export map");
  });
});
