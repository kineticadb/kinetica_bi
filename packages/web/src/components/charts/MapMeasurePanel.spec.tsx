// Phase 163 (MEASURE-01/04/05) + 163-03 (operator: vertical card, research-led): the measure card
// beside the Measure button. Icon buttons for Distance / Area (toolbar look), a units dropdown,
// the current total, Clear.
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
    total: "",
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
const units = () => screen.getByRole("combobox", { name: "Units" }) as HTMLSelectElement;

describe("MapMeasurePanel card (163-03)", () => {
  it("MCARD-1: Distance / Area are toolbar-style icon buttons; the current one is pressed", () => {
    setup({ kind: "area" });
    expect(screen.getByRole("group", { name: "Measure" })).toBeInTheDocument();
    const d = btn("Measure distance");
    const a = btn("Measure area");
    expect(a.getAttribute("aria-pressed")).toBe("true");
    expect(d.getAttribute("aria-pressed")).toBe("false");
    expect(a.className).toBe("map-draw-toolbar-btn is-active");
    expect(d.className).toBe("map-draw-toolbar-btn");
    expect(d.querySelector("svg")?.getAttribute("data-icon")).toBe("ruler-horizontal");
    expect(a.querySelector("svg")?.getAttribute("data-icon")).toBe("ruler-combined");
    expect(d.getAttribute("title")).toBe("Measure distance");
    expect(a.getAttribute("title")).toBe("Measure area");
  });

  it("MCARD-2: clicking the other kind reports it; the current one reports nothing", () => {
    const p = setup();
    fireEvent.click(btn("Measure distance"));
    expect(p.onKind).not.toHaveBeenCalled();
    fireEvent.click(btn("Measure area"));
    expect(p.onKind).toHaveBeenCalledWith("area");
  });

  it("MCARD-3: Units is the app's ds-select with Metric (km) / Imperial (mi)", () => {
    const p = setup();
    expect(units().className).toBe("ds-select");
    expect(units().value).toBe("metric");
    expect(Array.from(units().options).map((o) => [o.value, o.textContent])).toEqual([
      ["metric", "Metric (km)"],
      ["imperial", "Imperial (mi)"],
    ]);
    fireEvent.change(units(), { target: { value: "imperial" } });
    expect(p.onUnits).toHaveBeenCalledWith("imperial");
  });

  it("MCARD-4: the total shows the current measurement; before any, a start hint", () => {
    setup({ total: "9.21 km" });
    const t = screen.getByTestId("measure-total");
    expect(t.textContent).toBe("9.21 km");
    expect(t.className).toBe("map-measure-total");
  });

  it("MCARD-5: no total yet -> 'Click the map to start' in the muted hint style", () => {
    setup({ total: "" });
    const t = screen.getByTestId("measure-total");
    expect(t.textContent).toBe("Click the map to start");
    expect(t.className).toBe("map-measure-total map-measure-total--hint");
  });

  it("MCARD-6: Clear is disabled with no measurements; with some it clears; Esc calls onEscape", () => {
    const { onClear } = setup();
    expect(btn("Clear measurements").disabled).toBe(true);
    expect(onClear).not.toHaveBeenCalled();
  });

  it("MCARD-7: Clear with measurements calls onClear; Esc inside the card calls onEscape", () => {
    const p = setup({ count: 2 });
    const clear = btn("Clear measurements");
    expect(clear.disabled).toBe(false);
    expect(clear.className).toBe("ghost-sm");
    expect(clear.textContent).toBe("Clear");
    fireEvent.click(clear);
    expect(p.onClear).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(clear, { key: "Escape" });
    expect(p.onEscape).toHaveBeenCalledTimes(1);
  });

  it("MCARD-8: the card's classes resolve to real CSS: a column that grows up from the button", () => {
    const css = fs.readFileSync(path.resolve(__dirname, "../../styles/global.css"), "utf8");
    const rule = (sel: string) => {
      const m = css.match(new RegExp(`\\n${sel.replace(/[.-]/g, (c) => `\\${c}`)}\\s*\\{([^}]*)\\}`));
      return m ? m[1] : null;
    };
    const card = rule(".map-measure-panel");
    expect(card).toMatch(/flex-direction:\s*column/);
    expect(card).toMatch(/top:\s*calc\(72px \+ 8 \* 28px\)/); // the Measure button's bottom edge
    expect(card).toMatch(/transform:\s*translateY\(-100%\)/);
    expect(rule(".map-measure-total")).toMatch(/font-size:\s*var\(--text-lg\)/);
    expect(rule(".map-measure-total--hint")).toMatch(/color:\s*var\(--muted\)/);
    expect(rule(".measure-segment-pill")).toMatch(/font-size:\s*var\(--text-xs\)/);
    // The 163-02 strip-only rules are gone.
    expect(css).not.toMatch(/\.map-measure-panel \.radiogroup-button/);
  });
});
