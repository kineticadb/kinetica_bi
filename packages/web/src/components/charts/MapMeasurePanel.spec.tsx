// Phase 163 (MEASURE-01/04/05) + 163-04 (operator review): the measure controls are a vertical
// icon column beside the Measure button, in the draw toolbar's own look:
//   ruler (distance) · corner ruler (area) · divider · km/mi unit toggle · trash (clear).
// Totals stay on the map (cursor pill while drawing, pill on each finished measurement).
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import fs from "fs";
import path from "path";
import MapMeasurePanel from "./MapMeasurePanel";

function setup(over: Partial<React.ComponentProps<typeof MapMeasurePanel>> = {}) {
  const props = {
    kind: "distance" as const,
    units: "metric" as const,
    count: 0,
    onKind: vi.fn(),
    onUnits: vi.fn(),
    onClear: vi.fn(),
    onEscape: vi.fn(),
    ...over,
  };
  const utils = render(<MapMeasurePanel {...props} />);
  return { ...utils, props };
}

const btn = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;

describe("MapMeasurePanel column (163-04)", () => {
  it("MCOL-1: a vertical column in the toolbar look: distance, area, divider, units, trash", () => {
    const { container } = setup();
    const col = screen.getByRole("group", { name: "Measure" });
    expect(col.className).toBe("map-draw-toolbar map-measure-panel");
    const kids = Array.from(col.children).map((c) => c.getAttribute("aria-label") ?? c.className);
    expect(kids).toEqual(["Measure distance", "Measure area", "map-draw-toolbar-divider", "Units", "Clear measurements"]);
    for (const b of Array.from(col.querySelectorAll("button"))) expect(b.className).toMatch(/^map-draw-toolbar-btn/);
    expect(btn("Measure distance").querySelector("svg")?.getAttribute("data-icon")).toBe("ruler-horizontal");
    expect(btn("Measure area").querySelector("svg")?.getAttribute("data-icon")).toBe("ruler-combined");
    expect(btn("Clear measurements").querySelector("svg")?.getAttribute("data-icon")).toBe("trash");
    expect(container.querySelector("select")).toBeNull(); // no dropdown any more
  });

  it("MCOL-2: the current kind is pressed; clicking the other reports it, the current reports nothing", () => {
    const { props } = setup({ kind: "area" });
    expect(btn("Measure area").getAttribute("aria-pressed")).toBe("true");
    expect(btn("Measure area").className).toBe("map-draw-toolbar-btn is-active");
    expect(btn("Measure distance").getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(btn("Measure area"));
    expect(props.onKind).not.toHaveBeenCalled();
    fireEvent.click(btn("Measure distance"));
    expect(props.onKind).toHaveBeenCalledWith("distance");
  });

  it("MCOL-3: the unit button shows only the unit (km / mi) and switches on click", () => {
    const { props, unmount } = setup();
    const u = btn("Units");
    expect(u.textContent).toBe("km");
    expect(u.className).toBe("map-draw-toolbar-btn map-measure-unit");
    expect(u.getAttribute("title")).toBe("Units: metric (m, km). Click for imperial (ft, mi).");
    fireEvent.click(u);
    expect(props.onUnits).toHaveBeenCalledWith("imperial");
    unmount();
    const again = setup({ units: "imperial" });
    expect(btn("Units").textContent).toBe("mi");
    expect(btn("Units").getAttribute("title")).toBe("Units: imperial (ft, mi). Click for metric (m, km).");
    fireEvent.click(btn("Units"));
    expect(again.props.onUnits).toHaveBeenCalledWith("metric");
  });

  it("MCOL-4: trash is disabled with no measurements; with some it clears; Esc calls onEscape", () => {
    const { props, unmount } = setup();
    expect(btn("Clear measurements").disabled).toBe(true);
    unmount();
    const s2 = setup({ count: 2 });
    const trash = btn("Clear measurements");
    expect(trash.disabled).toBe(false);
    expect(trash.getAttribute("title")).toBe("Clear measurements");
    fireEvent.click(trash);
    expect(s2.props.onClear).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(trash, { key: "Escape" });
    expect(s2.props.onEscape).toHaveBeenCalledTimes(1);
    expect(props.onClear).not.toHaveBeenCalled();
  });

  it("MCOL-5: CSS: the column sits beside the Measure button, bottom-aligned, growing up; the card rules are gone", () => {
    const css = fs.readFileSync(path.resolve(__dirname, "../../styles/global.css"), "utf8");
    const rule = (sel: string) => {
      const m = css.match(new RegExp(`\\n${sel.replace(/[.-]/g, (c) => `\\${c}`)}\\s*\\{([^}]*)\\}`));
      return m ? m[1] : null;
    };
    const col = rule(".map-draw-toolbar.map-measure-panel");
    // Spatial filter menu (2026-12-11 review): Measure was the 4th toolbar button; Phase 172's Nearest
    // (after Info) makes it the 5th → its bottom is 72px + 5 × 28px.
    expect(col).toMatch(/top:\s*calc\(72px \+ 5 \* 28px\)/);
    expect(col).toMatch(/left:\s*calc\(0\.5em \+ 28px \+ var\(--space-2\)\)/);
    expect(col).toMatch(/transform:\s*translateY\(-100%\)/);
    expect(rule(".map-measure-unit")).toMatch(/font-size:\s*var\(--text-xs\)/);
    expect(rule(".measure-segment-pill")).toMatch(/font-size:\s*var\(--text-xs\)/);
    expect(css).not.toMatch(/\.map-measure-total/);
    expect(css).not.toMatch(/\.map-measure-kinds/);
  });
});
