/**
 * Spatial filter menu (operator request 2026-12-11): the four filter tools (box, lasso, circle,
 * radius) collapse into ONE toolbar button with a filter icon; the tools sit in a side column beside
 * it while one of them is armed — the same pattern as the Measure tool.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, fireEvent, screen, cleanup } from "@testing-library/react";
import MapDrawToolbar from "./MapDrawToolbar";
import type { DrawMode } from "../../lib/shapeDraw";

const TOOLS = ["Draw bounding box", "Draw lasso", "Draw circle", "Radius from point"];

function setup(drawMode: DrawMode = "info", names: string[] = ["demo.nyctaxi"]) {
  const onModeChange = vi.fn();
  const utils = render(
    <MapDrawToolbar drawMode={drawMode} onModeChange={onModeChange} shapesCount={0} onClearAll={vi.fn()} eligibleTargetTableNames={names} />,
  );
  return { ...utils, onModeChange };
}
const toolbarLabels = () =>
  [...screen.getByRole("toolbar", { name: "Drawing tools" }).querySelectorAll("button")].map((b) => b.getAttribute("aria-label"));

describe("FILTER-MENU", () => {
  beforeEach(() => cleanup());

  it("FM-1: the toolbar is Pan, Info, Spatial filter, Edit shapes, Measure — the four tools are not in it", () => {
    setup();
    expect(toolbarLabels()).toEqual(["Pan", "Info", "Spatial filter", "Edit shapes", "Measure"]);
    for (const t of TOOLS) expect(screen.queryByRole("button", { name: t })).toBeNull();
  });

  it("FM-2: clicking Spatial filter arms the box tool first; its title names the tables", () => {
    const { onModeChange } = setup();
    const btn = screen.getByRole("button", { name: "Spatial filter" });
    expect(btn.getAttribute("title")).toBe("Spatial filter on demo.nyctaxi");
    fireEvent.click(btn);
    expect(onModeChange).toHaveBeenCalledWith("bbox");
  });

  it("FM-3: while a tool is armed the button is active and the side column lists the four tools", () => {
    const { onModeChange } = setup("lasso");
    const btn = screen.getByRole("button", { name: "Spatial filter" });
    expect(btn.classList.contains("is-active")).toBe(true);
    expect(btn.getAttribute("aria-expanded")).toBe("true");
    const group = screen.getByRole("group", { name: "Spatial filter tools" });
    expect([...group.querySelectorAll("button")].map((b) => b.getAttribute("aria-label"))).toEqual(TOOLS);
    expect(screen.getByRole("button", { name: "Draw lasso" }).classList.contains("is-active")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Radius from point" }));
    expect(onModeChange).toHaveBeenLastCalledWith("radius");
    fireEvent.click(btn); // re-click while active: no-op
    expect(onModeChange).toHaveBeenCalledTimes(1);
  });

  it("FM-4: no side column outside the filter tools", () => {
    for (const m of ["pan", "info", "edit", "measure"] as DrawMode[]) {
      cleanup();
      setup(m);
      expect(screen.queryByRole("group", { name: "Spatial filter tools" })).toBeNull();
      expect(screen.getByRole("button", { name: "Spatial filter" }).getAttribute("aria-expanded")).toBe("false");
    }
  });

  it("FM-5: Spatial filter re-arms the tool used last", () => {
    const { rerender, onModeChange } = setup("circle");
    rerender(<MapDrawToolbar drawMode="pan" onModeChange={onModeChange} shapesCount={0} onClearAll={vi.fn()} eligibleTargetTableNames={["t"]} />);
    fireEvent.click(screen.getByRole("button", { name: "Spatial filter" }));
    expect(onModeChange).toHaveBeenLastCalledWith("circle");
  });

  it("FM-6: no spatial tables -> Spatial filter disabled with the no-tables title", () => {
    const { onModeChange } = setup("info", []);
    const btn = screen.getByRole("button", { name: "Spatial filter" }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(btn.getAttribute("title")).toBe("Spatial filter: no tables configured; add targets in widget config.");
    fireEvent.click(btn);
    expect(onModeChange).not.toHaveBeenCalled();
  });

  it("FM-7: the button shows a filter icon with a map-pin badge", () => {
    setup();
    const btn = screen.getByRole("button", { name: "Spatial filter" });
    expect(btn.querySelector(".map-filter-icon svg[data-icon='filter']")).not.toBeNull();
    expect(btn.querySelector(".map-filter-icon-badge[data-icon='location-dot']")).not.toBeNull();
  });
});
