// Phase 163 (MEASURE-01/04/05): the measure panel beside the Measure button.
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
  render(<MapMeasurePanel {...props} />);
  return props;
}

const btn = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;

describe("MapMeasurePanel (163)", () => {
  it("MPANEL-1: Distance | Area and Metric | Imperial segmented controls show the current choice", () => {
    setup({ kind: "area", units: "imperial" });
    expect(screen.getByRole("group", { name: "Measure" })).toBeInTheDocument();
    expect(btn("Area").getAttribute("aria-pressed")).toBe("true");
    expect(btn("Distance").getAttribute("aria-pressed")).toBe("false");
    expect(btn("Imperial").getAttribute("aria-pressed")).toBe("true");
    expect(btn("Metric").getAttribute("aria-pressed")).toBe("false");
    expect(btn("Area").className).toContain("radiogroup-button--selected");
    expect(btn("Distance").className).not.toContain("radiogroup-button--selected");
  });

  it("MPANEL-2: clicks report the new kind / units; re-clicking the current one reports nothing", () => {
    const p = setup();
    fireEvent.click(btn("Area"));
    expect(p.onKind).toHaveBeenCalledWith("area");
    fireEvent.click(btn("Imperial"));
    expect(p.onUnits).toHaveBeenCalledWith("imperial");
    fireEvent.click(btn("Distance"));
    fireEvent.click(btn("Metric"));
    expect(p.onKind).toHaveBeenCalledTimes(1);
    expect(p.onUnits).toHaveBeenCalledTimes(1);
  });

  it("MPANEL-3: Clear is disabled with no measurements; enabled with some and clears them", () => {
    setup();
    expect(btn("Clear measurements").disabled).toBe(true);
  });

  it("MPANEL-4: Clear with measurements calls onClear; Esc inside the panel calls onEscape", () => {
    const p = setup({ count: 2 });
    const clear = btn("Clear measurements");
    expect(clear.disabled).toBe(false);
    expect(clear.className).toBe("ghost-sm");
    fireEvent.click(clear);
    expect(p.onClear).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(clear, { key: "Escape" });
    expect(p.onEscape).toHaveBeenCalledTimes(1);
  });

  it("MPANEL-5: the panel's own classes resolve to real CSS rules", () => {
    const css = fs.readFileSync(path.resolve(__dirname, "../../styles/global.css"), "utf8");
    expect(css).toMatch(/\n\.map-measure-panel\s*\{[^}]*top:/);
    expect(css).toMatch(/\n\.measure-segment-pill\s*\{[^}]*font-size:\s*var\(--text-xs\)/);
  });

  it("MPANEL-6 (163-02 review): compact, toolbar-height panel; Clear shows a short label", () => {
    setup({ count: 1 });
    const clear = btn("Clear measurements");
    expect(clear.textContent).toBe("Clear");
    expect(clear.getAttribute("title")).toBe("Clear measurements");
    const css = fs.readFileSync(path.resolve(__dirname, "../../styles/global.css"), "utf8");
    expect(css).toMatch(/\n\.map-measure-panel \.radiogroup-button,\s*\n\.map-measure-panel \.ghost-sm\s*\{[^}]*padding:\s*0 var\(--space-2\)/);
    expect(css).toMatch(/\n\.map-measure-panel\s*\{[^}]*padding:\s*2px/);
  });
});
