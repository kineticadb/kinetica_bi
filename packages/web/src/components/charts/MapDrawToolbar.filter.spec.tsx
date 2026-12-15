/**
 * Spatial filter menu (operator request 2026-12-11): the four filter tools (box, lasso, circle,
 * radius) collapse into ONE toolbar button with a filter icon; the tools sit in a side column beside
 * it while one of them is armed — the same pattern as the Measure tool.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, fireEvent, screen, cleanup } from "@testing-library/react";
import MapDrawToolbar from "./MapDrawToolbar";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { DrawMode } from "../../lib/shapeDraw";

const TOOLS = ["Draw bounding box", "Draw lasso", "Draw circle", "Radius from point", "Draw corridor"];

function setup(drawMode: DrawMode = "info", names: string[] = ["demo.nyctaxi"], shapesCount = 0) {
  const onModeChange = vi.fn();
  const onClearAll = vi.fn();
  const utils = render(
    <MapDrawToolbar drawMode={drawMode} onModeChange={onModeChange} shapesCount={shapesCount} onClearAll={onClearAll} eligibleTargetTableNames={names} />,
  );
  return { ...utils, onModeChange, onClearAll };
}
const panelLabels = () =>
  [...screen.getByRole("group", { name: "Spatial filter tools" }).querySelectorAll("button")].map((b) => b.getAttribute("aria-label"));
const toolbarLabels = () =>
  [...screen.getByRole("toolbar", { name: "Drawing tools" }).querySelectorAll("button")].map((b) => b.getAttribute("aria-label"));

describe("FILTER-MENU", () => {
  beforeEach(() => cleanup());

  it("FM-1: the toolbar is Pan, Info, Spatial filter, Measure — the tools, Edit shapes and the trash are not in it", () => {
    setup("info", ["demo.nyctaxi"], 3);
    expect(toolbarLabels()).toEqual(["Pan", "Info", "Nearest", "Spatial filter", "Measure"]);
    for (const t of [...TOOLS, "Edit shapes", "Clear all shapes"]) expect(screen.queryByRole("button", { name: t })).toBeNull();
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
    expect(panelLabels()).toEqual([...TOOLS, "Edit shapes"]);
    expect(screen.getByRole("button", { name: "Draw lasso" }).classList.contains("is-active")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Radius from point" }));
    expect(onModeChange).toHaveBeenLastCalledWith("radius");
    fireEvent.click(btn); // re-click while active: no-op
    expect(onModeChange).toHaveBeenCalledTimes(1);
  });

  it("FM-4: no side column outside the filter tools and Edit shapes", () => {
    for (const m of ["pan", "info", "measure"] as DrawMode[]) {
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

  it("FM-7: the button shows just the filter (funnel) icon", () => {
    setup();
    const svgs = screen.getByRole("button", { name: "Spatial filter" }).querySelectorAll("svg");
    expect([...svgs].map((x) => x.getAttribute("data-icon"))).toEqual(["filter"]);
  });

  it("FM-8 (review): Edit shapes lives in the column; arming it keeps the column open with Edit active", () => {
    const { onModeChange } = setup("bbox");
    fireEvent.click(screen.getByRole("button", { name: "Edit shapes" }));
    expect(onModeChange).toHaveBeenCalledWith("edit");
    cleanup();
    setup("edit");
    expect(screen.getByRole("button", { name: "Spatial filter" }).classList.contains("is-active")).toBe(true);
    expect(screen.getByRole("button", { name: "Edit shapes" }).classList.contains("is-active")).toBe(true);
  });

  it("FM-9 (review): with shapes, the column ends with a divider and Clear all shapes", () => {
    const { onClearAll } = setup("lasso", ["demo.nyctaxi"], 2);
    expect(panelLabels()).toEqual([...TOOLS, "Edit shapes", "Clear all shapes"]);
    const group = screen.getByRole("group", { name: "Spatial filter tools" });
    expect(group.querySelector(".map-draw-toolbar-divider")).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Clear all shapes" }));
    expect(onClearAll).toHaveBeenCalledTimes(1);
  });

  it("FM-10 (review): the Spatial filter button re-arms the last FILTER tool, not Edit", () => {
    const { rerender, onModeChange } = setup("lasso");
    rerender(<MapDrawToolbar drawMode="edit" onModeChange={onModeChange} shapesCount={0} onClearAll={vi.fn()} eligibleTargetTableNames={["t"]} />);
    rerender(<MapDrawToolbar drawMode="pan" onModeChange={onModeChange} shapesCount={0} onClearAll={vi.fn()} eligibleTargetTableNames={["t"]} />);
    fireEvent.click(screen.getByRole("button", { name: "Spatial filter" }));
    expect(onModeChange).toHaveBeenLastCalledWith("lasso");
  });

  it("FM-11 (review): the radius boxes are 28px strips joined to their button (no gap), with an accent edge", () => {
    const css = readFileSync(resolve(__dirname, "../../styles/global.css"), "utf-8");
    const rule = (sel: string) => css.match(new RegExp(`\\n${sel.replace(/[.-]/g, (c) => `\\${c}`)}\\s*\\{([^}]*)\\}`))?.[1] ?? "";
    const strip = rule(".map-radius-inline");
    expect(strip).toMatch(/height:\s*28px/);
    expect(strip).toMatch(/left:\s*calc\(0\.5em \+ 2 \* 28px \+ var\(--space-2\)\)/);
    expect(strip).toMatch(/border-left:\s*2px solid var\(--accent\)/);
    // Phase 171: Draw corridor is column row 5 (its width strip), so Edit shapes moved to row 6.
    // Phase 172: Nearest (toolbar row 2) pushes the Spatial filter button, and its column, one row down.
    expect(strip).toMatch(/top:\s*calc\(72px \+ 6 \* 28px\)/);
    expect(rule(".map-draw-toolbar.map-filter-panel")).toMatch(/top:\s*calc\(72px \+ 3 \* 28px\)/);
    expect(rule(".map-radius-inline.map-radius-inline-corridor")).toMatch(/top:\s*calc\(72px \+ 7 \* 28px\)/);
    expect(rule(".map-radius-inline.map-radius-inline-edit")).toMatch(/top:\s*calc\(72px \+ 8 \* 28px\)/);
  });

  it("FM-12 (review): the focus ring is drawn INSIDE the button (neighbours and the radius strip can't cover it); white on the active fill", () => {
    const css = readFileSync(resolve(__dirname, "../../styles/global.css"), "utf-8");
    const rule = (sel: string) => css.match(new RegExp(`\\n${sel.replace(/[.-]/g, (c) => `\\${c}`)}\\s*\\{([^}]*)\\}`))?.[1] ?? "";
    expect(rule(".map-draw-toolbar-btn:focus-visible")).toMatch(/outline-offset:\s*-3px/);
    expect(rule(".map-draw-toolbar-btn.is-active:focus-visible")).toMatch(/outline-color:\s*var\(--on-accent\)/);
  });

  it("CORR-TB-1 (171): Draw corridor sits after Radius from point with the road icon and arms corridor mode", () => {
    const { onModeChange } = setup("bbox");
    expect(panelLabels()).toEqual([...TOOLS, "Edit shapes"]);
    const btn = screen.getByRole("button", { name: "Draw corridor" });
    expect(btn.getAttribute("title")).toBe("Corridor filter on demo.nyctaxi");
    expect(btn.querySelector("svg")?.getAttribute("data-icon")).toBe("road");
    fireEvent.click(btn);
    expect(onModeChange).toHaveBeenLastCalledWith("corridor");
  });

  it("CORR-TB-2 (171): corridor mode keeps the column open with Draw corridor active; re-click is a no-op", () => {
    const { onModeChange } = setup("corridor");
    expect(screen.getByRole("button", { name: "Spatial filter" }).classList.contains("is-active")).toBe(true);
    const btn = screen.getByRole("button", { name: "Draw corridor" });
    expect(btn.classList.contains("is-active")).toBe(true);
    fireEvent.click(btn);
    expect(onModeChange).not.toHaveBeenCalled();
  });

  it("CORR-TB-3 (171): no spatial tables -> Draw corridor disabled with the no-tables title", () => {
    setup("bbox", []);
    const btn = screen.getByRole("button", { name: "Draw corridor" }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(btn.getAttribute("title")).toBe("Corridor filter: no tables configured; add targets in widget config.");
  });
});
