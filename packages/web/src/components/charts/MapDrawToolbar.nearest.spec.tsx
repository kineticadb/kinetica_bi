/**
 * Phase 172 (NEAR-V26-01): the "Nearest" toolbar mode button, right after Info. Clicking it asks
 * for the "nearest" mode; clicking it again while active asks again (the renderer leaves the mode,
 * so the button closes its column like the other column buttons).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, fireEvent, screen, cleanup } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import MapDrawToolbar from "./MapDrawToolbar";
import type { DrawMode } from "../../lib/shapeDraw";

function setup(drawMode: DrawMode = "info", nearestLayerCount = 2) {
  const onModeChange = vi.fn();
  render(
    <MapDrawToolbar
      drawMode={drawMode}
      onModeChange={onModeChange}
      shapesCount={0}
      onClearAll={vi.fn()}
      eligibleTargetTableNames={["demo.nyctaxi"]}
      nearestLayerCount={nearestLayerCount}
      viewsAvailable
      onToggleGoto={vi.fn()}
      swipeAvailable
    />,
  );
  return { onModeChange };
}
const labels = () =>
  [...screen.getByRole("toolbar", { name: "Drawing tools" }).querySelectorAll("button")].map((b) => b.getAttribute("aria-label"));

describe("NEAREST-TB (172)", () => {
  beforeEach(() => cleanup());

  it("NNTB-1: Nearest is the 3rd toolbar button (row 2), right after Info, with the arrows-to-dot icon", () => {
    setup();
    expect(labels()).toEqual(["Pan", "Info", "Nearest", "Spatial filter", "Measure", "Saved views", "Go to coordinates", "Swipe"]);
    const svg = screen.getByRole("button", { name: "Nearest" }).querySelector("svg");
    expect(svg?.getAttribute("data-icon")).toBe("arrows-to-dot");
  });

  it("NNTB-2: inactive -> click asks for the nearest mode; title explains it", () => {
    const { onModeChange } = setup();
    const b = screen.getByRole("button", { name: "Nearest" }) as HTMLButtonElement;
    expect(b.disabled).toBe(false);
    expect(b.getAttribute("aria-pressed")).toBe("false");
    expect(b.getAttribute("title")).toBe("Nearest: click the map to list the closest records");
    fireEvent.click(b);
    expect(onModeChange).toHaveBeenCalledWith("nearest");
  });

  it("NNTB-3: active -> pressed; clicking again asks again (the renderer closes it)", () => {
    const { onModeChange } = setup("nearest");
    const b = screen.getByRole("button", { name: "Nearest" });
    expect(b.className).toContain("is-active");
    expect(b.getAttribute("aria-pressed")).toBe("true");
    expect(b.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(b);
    expect(onModeChange).toHaveBeenCalledTimes(1);
    expect(onModeChange).toHaveBeenCalledWith("nearest");
  });

  it("NNTB-4: no searchable layers -> disabled, with the reason as its title", () => {
    const { onModeChange } = setup("info", 0);
    const b = screen.getByRole("button", { name: "Nearest" }) as HTMLButtonElement;
    expect(b.disabled).toBe(true);
    expect(b.getAttribute("title")).toBe("Nearest: no point or WKT layers on this map");
    fireEvent.click(b);
    expect(onModeChange).not.toHaveBeenCalled();
  });

  it("NNTB-5: CSS rows below Nearest moved down one: filter column row 3, Measure column bottom row 5, saved views row 5", () => {
    const css = readFileSync(resolve(__dirname, "../../styles/global.css"), "utf-8");
    const rule = (sel: string) => css.match(new RegExp(`\\n${sel.replace(/[.-]/g, (c) => `\\${c}`)}\\s*\\{([^}]*)\\}`))?.[1] ?? "";
    expect(rule(".map-draw-toolbar.map-filter-panel")).toMatch(/top:\s*calc\(72px \+ 3 \* 28px\)/);
    expect(rule(".map-draw-toolbar.map-measure-panel")).toMatch(/top:\s*calc\(72px \+ 5 \* 28px\)/);
    expect(rule(".map-views-panel")).toMatch(/top:\s*calc\(72px \+ 5 \* 28px\)/);
    expect(rule(".map-views-panel")).toMatch(/max-height:\s*calc\(100% - 72px - 5 \* 28px - var\(--space-2\)\)/);
  });
});
