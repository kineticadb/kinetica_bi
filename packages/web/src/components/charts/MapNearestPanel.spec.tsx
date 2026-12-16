/**
 * Phase 172 (NEAR-V26-02/03/04): the Nearest column beside the Nearest toolbar button.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, cleanup, within } from "@testing-library/react";
import fs from "node:fs";
import path from "node:path";
import MapNearestPanel, { type MapNearestPanelProps } from "./MapNearestPanel";

const ROWS = [
  { key: "0", rank: 1, distance: "2 m", fields: [{ label: "Name", value: "Alpha" }, { label: "Fare", value: "$12" }], canGo: true },
  { key: "1", rank: 2, distance: "1.24 km", fields: [{ label: "Name", value: "Beta" }], canGo: true },
  { key: "2", rank: 3, distance: "3.00 km", fields: [], canGo: false },
];

function setup(over: Partial<MapNearestPanelProps> = {}) {
  const props: MapNearestPanelProps = {
    layers: [
      { id: 2, name: "Zones" },
      { id: 1, name: "Pickups" },
    ],
    layerId: 2,
    onLayer: vi.fn(),
    limit: 10,
    onLimit: vi.fn(),
    hasPoint: true,
    status: "ok",
    rows: ROWS,
    activeIndex: null,
    onRow: vi.fn(),
    filter: { kind: "ready", onClick: vi.fn() },
    onEscape: vi.fn(),
    ...over,
  };
  render(<MapNearestPanel {...props} />);
  return props;
}

describe("MapNearestPanel (172)", () => {
  beforeEach(() => cleanup());
  const group = () => screen.getByRole("group", { name: "Nearest records" });

  it("NNP-1: Layer and Show selects; changing them reports the new value", () => {
    const p = setup();
    const layer = within(group()).getByRole("combobox", { name: "Layer" }) as HTMLSelectElement;
    expect([...layer.options].map((o) => o.text)).toEqual(["Zones", "Pickups"]);
    expect(layer.value).toBe("2");
    fireEvent.change(layer, { target: { value: "1" } });
    expect(p.onLayer).toHaveBeenCalledWith(1);
    const show = within(group()).getByRole("combobox", { name: "Show" }) as HTMLSelectElement;
    expect([...show.options].map((o) => o.value)).toEqual(["5", "10", "25", "50", "100"]);
    expect(show.value).toBe("10");
    fireEvent.change(show, { target: { value: "50" } });
    expect(p.onLimit).toHaveBeenCalledWith(50);
  });

  it("NNP-2: rows show rank, distance and up to two fields, closest first; a click goes to that record", () => {
    const p = setup({ activeIndex: 1 });
    const rows = within(group()).getAllByRole("button", { name: /^Go to record/ });
    expect(rows).toHaveLength(3);
    expect(rows[0].textContent).toContain("1");
    expect(rows[0].textContent).toContain("2 m");
    expect(rows[0].textContent).toContain("Name: Alpha");
    expect(rows[0].textContent).toContain("Fare: $12");
    expect(rows[1].getAttribute("aria-pressed")).toBe("true");
    expect(rows[0].getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(rows[1]);
    expect(p.onRow).toHaveBeenCalledWith(1);
    expect((rows[2] as HTMLButtonElement).disabled).toBe(true);
  });

  it("NNP-3: no point yet -> a hint; loading; error; empty", () => {
    setup({ hasPoint: false, rows: [], status: "idle" });
    expect(group().textContent).toContain("Click the map to list the nearest records.");
    cleanup();
    setup({ status: "loading", rows: [] });
    expect(within(group()).getByRole("status").textContent).toContain("Loading");
    cleanup();
    setup({ status: "error", rows: [], error: "Couldn't load the nearest records." });
    expect(within(group()).getByRole("alert").textContent).toBe("Couldn't load the nearest records.");
    cleanup();
    setup({ status: "ok", rows: [] });
    expect(group().textContent).toContain("No records found");
    expect(screen.queryByRole("button", { name: "Filter to these" })).toBeNull();
  });

  it("NNP-4: Filter to these (ready) calls back; unavailable -> no button, the reason instead; applied -> a note", () => {
    const p = setup();
    fireEvent.click(screen.getByRole("button", { name: "Filter to these" }));
    expect((p.filter as { onClick: () => void }).onClick).toHaveBeenCalledTimes(1);
    cleanup();
    setup({ filter: { kind: "unavailable", reason: "This layer's table is not a spatial filter target of this map." } });
    expect(screen.queryByRole("button", { name: "Filter to these" })).toBeNull();
    expect(group().textContent).toContain("This layer's table is not a spatial filter target of this map.");
    cleanup();
    setup({ filter: { kind: "applied" } });
    expect(screen.queryByRole("button", { name: "Filter to these" })).toBeNull();
    expect(group().textContent).toContain("Radius filter added");
  });

  it("NNP-5: Esc inside the column closes it; map events are stopped at the column", () => {
    const p = setup();
    const onDown = vi.fn();
    const g = group();
    // The map viewport is an ancestor of the column's React root: a stopped event never reaches it.
    document.body.addEventListener("pointerdown", onDown);
    fireEvent.pointerDown(g);
    document.body.removeEventListener("pointerdown", onDown);
    expect(onDown).not.toHaveBeenCalled();
    fireEvent.keyDown(within(g).getByRole("combobox", { name: "Show" }), { key: "Escape" });
    expect(p.onEscape).toHaveBeenCalledTimes(1);
  });

  it("NNP-6: no layers -> explains instead of selects", () => {
    setup({ layers: [], layerId: null, rows: [], status: "idle", hasPoint: false });
    expect(screen.queryByRole("combobox", { name: "Layer" })).toBeNull();
    expect(group().textContent).toContain("No point or WKT layers on this map.");
  });

  it("NNP-7: CSS: the column sits beside the Nearest button (toolbar row 2), tokens only, reuses the saved views column look", () => {
    setup();
    const css = fs.readFileSync(path.resolve(__dirname, "../../styles/global.css"), "utf8");
    const rule = (sel: string) => css.match(new RegExp(`\\n${sel.replace(/[.-]/g, (c) => `\\${c}`)}\\s*\\{([^}]*)\\}`))?.[1] ?? null;
    const col = rule(".map-views-panel.map-nearest-panel");
    expect(col).toMatch(/top:\s*calc\(72px \+ 2 \* 28px\)/);
    expect(col).toMatch(/max-height:\s*calc\(100% - 72px - 2 \* 28px - var\(--space-2\)\)/);
    expect(group().className).toContain("map-views-panel");
    const block = css.slice(css.indexOf("/* Phase 172 (NEAR-V26"), css.indexOf("/* end Phase 172 */"));
    expect(block.length).toBeGreaterThan(100);
    expect(block).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(block).not.toMatch(/rgba?\(/);
  });
});
