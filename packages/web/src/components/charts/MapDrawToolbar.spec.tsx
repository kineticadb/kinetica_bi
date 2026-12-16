/**
 * Phase 29 (DRAW-V15-01): MapDrawToolbar spec — covers render, click events, active state,
 * trash visibility, aria. Component is created in Task 2. This spec is the contract.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, fireEvent, screen, cleanup } from "@testing-library/react";
import MapDrawToolbar from "./MapDrawToolbar";
import type { DrawMode } from "../../lib/shapeDraw";

const EDIT_TITLE =
  "Edit shapes: drag to move or reshape; Alt-click (Option-click) a lasso point to remove it; Delete removes the selected shape";

describe("MapDrawToolbar (DRAW-V15-01)", () => {
  beforeEach(() => { cleanup(); });

  function renderToolbar(
    overrides: Partial<{
      drawMode: DrawMode;
      shapesCount: number;
      eligibleTargetTableNames: string[];
    }> = {},
  ) {
    const onModeChange = vi.fn();
    const onClearAll = vi.fn();
    const utils = render(
      <MapDrawToolbar
        drawMode={overrides.drawMode ?? "info"}
        onModeChange={onModeChange}
        shapesCount={overrides.shapesCount ?? 0}
        onClearAll={onClearAll}
        eligibleTargetTableNames={overrides.eligibleTargetTableNames ?? []}
      />
    );
    return { ...utils, onModeChange, onClearAll };
  }

  // Spatial filter menu (2026-12-11): box / lasso / circle / radius moved from the toolbar into a
  // side column that is open while one of them is armed (see MapDrawToolbar.filter.spec.tsx).
  const panelLabels = () =>
    [...screen.getByRole("group", { name: "Spatial filter tools" }).querySelectorAll("button")].map((b) => b.getAttribute("aria-label"));

  it("T1: renders the 4 toolbar buttons with exact aria-labels", () => {
    renderToolbar();
    for (const l of ["Pan", "Info", "Spatial filter", "Measure"]) expect(screen.getByLabelText(l)).toBeInTheDocument();
  });

  it("T2: Trash hidden when shapesCount === 0", () => {
    renderToolbar({ shapesCount: 0 });
    expect(screen.queryByLabelText("Clear all shapes")).toBeNull();
  });

  it("T3: Trash visible when shapesCount === 1", () => {
    renderToolbar({ drawMode: "bbox", shapesCount: 1, eligibleTargetTableNames: ["t"] });
    expect(screen.getByLabelText("Clear all shapes")).toBeInTheDocument();
  });

  it("T4: Trash visible when shapesCount === 5", () => {
    renderToolbar({ drawMode: "bbox", shapesCount: 5, eligibleTargetTableNames: ["t"] });
    expect(screen.getByLabelText("Clear all shapes")).toBeInTheDocument();
  });

  it("T5: active mode = info → Info button has is-active; others do not", () => {
    renderToolbar({ drawMode: "info" });
    expect(screen.getByLabelText("Info").className).toContain("is-active");
    expect(screen.getByLabelText("Pan").className).not.toContain("is-active");
    expect(screen.getByLabelText("Spatial filter").className).not.toContain("is-active");
  });

  it("T6: active mode = bbox → Spatial filter and Bbox are active, the other tools are not", () => {
    renderToolbar({ drawMode: "bbox", eligibleTargetTableNames: ["demo.nyctaxi"] });
    expect(screen.getByLabelText("Spatial filter").className).toContain("is-active");
    expect(screen.getByLabelText("Draw bounding box").className).toContain("is-active");
    expect(screen.getByLabelText("Pan").className).not.toContain("is-active");
    expect(screen.getByLabelText("Info").className).not.toContain("is-active");
    expect(screen.getByLabelText("Draw lasso").className).not.toContain("is-active");
    expect(screen.getByLabelText("Draw circle").className).not.toContain("is-active");
  });

  it("T7: clicking a non-active tool fires onModeChange with that mode", () => {
    const { onModeChange } = renderToolbar({ drawMode: "bbox", eligibleTargetTableNames: ["demo.nyctaxi"] });
    fireEvent.click(screen.getByLabelText("Draw lasso"));
    expect(onModeChange).toHaveBeenCalledTimes(1);
    expect(onModeChange).toHaveBeenCalledWith("lasso");
  });

  it("T8: clicking already-active mode is a no-op (the phase context re-click lock)", () => {
    const { onModeChange } = renderToolbar({ drawMode: "bbox", eligibleTargetTableNames: ["demo.nyctaxi"] });
    fireEvent.click(screen.getByLabelText("Draw bounding box"));
    expect(onModeChange).not.toHaveBeenCalled();
  });

  it("T9: clicking Trash fires onClearAll", () => {
    const { onClearAll } = renderToolbar({ drawMode: "bbox", shapesCount: 2, eligibleTargetTableNames: ["t"] });
    fireEvent.click(screen.getByLabelText("Clear all shapes"));
    expect(onClearAll).toHaveBeenCalledTimes(1);
  });

  it("T10: aria-pressed reflects active state", () => {
    renderToolbar({ drawMode: "bbox", eligibleTargetTableNames: ["demo.nyctaxi"] });
    expect(screen.getByLabelText("Draw bounding box").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByLabelText("Spatial filter").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByLabelText("Info").getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByLabelText("Pan").getAttribute("aria-pressed")).toBe("false");
  });

  it("T11: toolbar container has role=toolbar with aria-label", () => {
    renderToolbar();
    expect(screen.getByRole("toolbar", { name: /Drawing tools/i })).toBeInTheDocument();
  });

  it("T12: toolbar order is Pan, Info, Nearest, Spatial filter, Measure (Edit + trash live in the filter column)", () => {
    const { container } = renderToolbar({ shapesCount: 1 });
    const labels = Array.from(container.querySelectorAll("button")).map((b) => b.getAttribute("aria-label"));
    expect(labels).toEqual(["Pan", "Info", "Nearest", "Spatial filter", "Measure"]);
  });

  it("T13: with NO eligible targets → tool titles = action-oriented warning", () => {
    renderToolbar({ drawMode: "bbox", eligibleTargetTableNames: [] });
    const tail = " filter: no tables configured; add targets in widget config.";
    expect(screen.getByLabelText("Draw bounding box").getAttribute("title")).toBe(`Bounding box${tail}`);
    expect(screen.getByLabelText("Draw lasso").getAttribute("title")).toBe(`Lasso${tail}`);
    expect(screen.getByLabelText("Draw circle").getAttribute("title")).toBe(`Circle${tail}`);
    expect(screen.getByLabelText("Spatial filter").getAttribute("title")).toBe(`Spatial${tail}`);
  });

  it("T14: with eligible targets → titles list table names joined by comma+space", () => {
    renderToolbar({ drawMode: "bbox", eligibleTargetTableNames: ["demo.nyctaxi", "demo.zones"] });
    const tables = "demo.nyctaxi, demo.zones";
    expect(screen.getByLabelText("Draw bounding box").getAttribute("title")).toBe(`Bounding box filter on ${tables}`);
    expect(screen.getByLabelText("Draw lasso").getAttribute("title")).toBe(`Lasso filter on ${tables}`);
    expect(screen.getByLabelText("Draw circle").getAttribute("title")).toBe(`Circle filter on ${tables}`);
    expect(screen.getByLabelText("Spatial filter").getAttribute("title")).toBe(`Spatial filter on ${tables}`);
  });

  it("T15: single target → title shows single name", () => {
    renderToolbar({ drawMode: "bbox", eligibleTargetTableNames: ["demo.nyctaxi"] });
    expect(screen.getByLabelText("Draw bounding box").getAttribute("title")).toBe("Bounding box filter on demo.nyctaxi");
  });

  it("T16: Pan / Info carry mode-only titles (no tables); Trash has no title", () => {
    renderToolbar({ drawMode: "bbox", shapesCount: 1, eligibleTargetTableNames: ["demo.nyctaxi"] });
    expect(screen.getByLabelText("Pan").getAttribute("title")).toBe("Pan");
    expect(screen.getByLabelText("Info").getAttribute("title")).toBe("Info: click a point to see its details");
    expect(screen.getByLabelText("Clear all shapes").hasAttribute("title")).toBe(false);
  });

  it("T17: with NO eligible targets → Spatial filter and the tools are disabled", () => {
    renderToolbar({ drawMode: "bbox", eligibleTargetTableNames: [] });
    for (const l of ["Spatial filter", "Draw bounding box", "Draw lasso", "Draw circle", "Radius from point"]) {
      expect((screen.getByLabelText(l) as HTMLButtonElement).disabled).toBe(true);
    }
  });

  it("T18: with eligible targets → Spatial filter and the tools are enabled", () => {
    renderToolbar({ drawMode: "bbox", eligibleTargetTableNames: ["demo.nyctaxi"] });
    for (const l of ["Spatial filter", "Draw bounding box", "Draw lasso", "Draw circle", "Radius from point"]) {
      expect((screen.getByLabelText(l) as HTMLButtonElement).disabled).toBe(false);
    }
  });

  it("T19: Pan / Info are NEVER disabled regardless of target state", () => {
    renderToolbar({ eligibleTargetTableNames: [] });
    expect((screen.getByLabelText("Pan") as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByLabelText("Info") as HTMLButtonElement).disabled).toBe(false);
  });

  it("T20: disabled filter buttons keep their title-attribute tooltip", () => {
    renderToolbar({ drawMode: "bbox", eligibleTargetTableNames: [] });
    expect(screen.getByLabelText("Draw bounding box").getAttribute("title")).toBe(
      "Bounding box filter: no tables configured; add targets in widget config.",
    );
  });

  it("T21: clicking a disabled filter button does NOT fire onModeChange", () => {
    const { onModeChange } = renderToolbar({ drawMode: "bbox", eligibleTargetTableNames: [] });
    fireEvent.click(screen.getByLabelText("Draw lasso"));
    fireEvent.click(screen.getByLabelText("Draw circle"));
    fireEvent.click(screen.getByLabelText("Radius from point"));
    expect(onModeChange).not.toHaveBeenCalled();
  });

  // Phase 158 (RADIUS-V23-01/09): "Radius from point" — now the 4th tool of the side column.
  it("RAD-TB-1: the side column has Radius from point after Draw circle, then Edit shapes and Clear all", () => {
    renderToolbar({ drawMode: "lasso", shapesCount: 2, eligibleTargetTableNames: ["demo.nyctaxi"] });
    expect(panelLabels()).toEqual(["Draw bounding box", "Draw lasso", "Draw circle", "Radius from point", "Draw corridor", "Edit shapes", "Clear all shapes"]);
  });

  it("RAD-TB-2: no eligible targets -> Radius disabled with its own no-tables tooltip", () => {
    renderToolbar({ drawMode: "bbox", eligibleTargetTableNames: [] });
    const radius = screen.getByLabelText("Radius from point") as HTMLButtonElement;
    expect(radius.disabled).toBe(true);
    expect(radius.getAttribute("title")).toBe("Radius filter: no tables configured; add targets in widget config.");
  });

  it("RAD-TB-3: eligible targets -> enabled, Filters tooltip, click arms radius; active re-click is a no-op", () => {
    const { onModeChange, unmount } = renderToolbar({ drawMode: "bbox", eligibleTargetTableNames: ["demo.nyctaxi"] });
    const radius = screen.getByLabelText("Radius from point") as HTMLButtonElement;
    expect(radius.disabled).toBe(false);
    expect(radius.getAttribute("title")).toBe("Radius filter on demo.nyctaxi");
    fireEvent.click(radius);
    expect(onModeChange).toHaveBeenCalledTimes(1);
    expect(onModeChange).toHaveBeenCalledWith("radius");
    unmount();

    const active = renderToolbar({ drawMode: "radius", eligibleTargetTableNames: ["demo.nyctaxi"] });
    const btn = screen.getByLabelText("Radius from point");
    expect(btn.className).toContain("is-active");
    expect(btn.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(btn);
    expect(active.onModeChange).not.toHaveBeenCalled();
  });

  // Phase 158-06 (operator review): hover text names the tool and its tables; radius icon.
  it("R6: every button names its tool and tables on hover", () => {
    const { container, unmount } = renderToolbar({ drawMode: "bbox", eligibleTargetTableNames: ["demo.nyctaxi"] });
    const titles = screen.getAllByRole("button").map((b) => [b.getAttribute("aria-label"), b.getAttribute("title")]);
    expect(titles).toEqual([
      ["Pan", "Pan"],
      ["Info", "Info: click a point to see its details"],
      ["Nearest", "Nearest: no point or WKT layers on this map"],
      ["Spatial filter", "Spatial filter on demo.nyctaxi"],
      ["Measure", "Measure distance or area (does not filter)"],
      ["Draw bounding box", "Bounding box filter on demo.nyctaxi"],
      ["Draw lasso", "Lasso filter on demo.nyctaxi"],
      ["Draw circle", "Circle filter on demo.nyctaxi"],
      ["Radius from point", "Radius filter on demo.nyctaxi"],
      ["Draw corridor", "Corridor filter on demo.nyctaxi"],
      ["Edit shapes", EDIT_TITLE],
    ]);
    // Radius icon is location-crosshairs (crosshair + ring), not the old bullseye.
    const radiusSvg = screen.getByLabelText("Radius from point").querySelector("svg");
    expect(radiusSvg?.getAttribute("data-icon")).toBe("location-crosshairs");
    expect(container.querySelector("svg[data-icon='bullseye']")).toBeNull();
    unmount();

    renderToolbar({ drawMode: "bbox", eligibleTargetTableNames: [] });
    expect(screen.getByLabelText("Radius from point").getAttribute("title")).toBe(
      "Radius filter: no tables configured; add targets in widget config.",
    );
    expect(screen.getByLabelText("Pan").getAttribute("title")).toBe("Pan");
  });

  // Phase 161 (EDIT-V24-01): "Edit shapes". 161-06 (operator review): the hover text explains the gestures.
  it("EDIT-TB-6: the enabled Edit shapes title explains the gestures; disabled keeps the no-tables wording", () => {
    const { unmount } = renderToolbar({ drawMode: "bbox", eligibleTargetTableNames: ["demo.nyctaxi"] });
    expect(screen.getByLabelText("Edit shapes").getAttribute("title")).toBe(EDIT_TITLE);
    unmount();
    renderToolbar({ drawMode: "bbox", eligibleTargetTableNames: [] });
    expect(screen.getByLabelText("Edit shapes").getAttribute("title")).toBe(
      "Edit shapes: no tables configured; add targets in widget config.",
    );
  });

  it("EDIT-TB-2: Edit shapes is the 6th button of the filter column, after Draw corridor and before Clear all, with the pen-to-square icon", () => {
    renderToolbar({ drawMode: "bbox", shapesCount: 2, eligibleTargetTableNames: ["demo.nyctaxi"] });
    const labels = panelLabels();
    expect(labels.indexOf("Edit shapes")).toBe(5);
    expect(labels[4]).toBe("Draw corridor");
    expect(labels[6]).toBe("Clear all shapes");
    expect(labels).toHaveLength(7);
    const svg = screen.getByLabelText("Edit shapes").querySelector("svg");
    expect(svg?.getAttribute("data-icon")).toBe("pen-to-square");
  });

  it("EDIT-TB-3: with tables -> enabled, titled with the gesture help, click arms edit; active re-click is a no-op", () => {
    const { onModeChange, unmount } = renderToolbar({ drawMode: "bbox", eligibleTargetTableNames: ["demo.nyctaxi"] });
    const btn = screen.getByLabelText("Edit shapes") as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
    expect(btn.getAttribute("title")).toBe(EDIT_TITLE);
    fireEvent.click(btn);
    expect(onModeChange).toHaveBeenCalledTimes(1);
    expect(onModeChange).toHaveBeenCalledWith("edit");
    unmount();

    const active = renderToolbar({ drawMode: "edit" as DrawMode, eligibleTargetTableNames: ["demo.nyctaxi"] });
    const on = screen.getByLabelText("Edit shapes");
    expect(on.className).toContain("is-active");
    expect(on.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(on);
    expect(active.onModeChange).not.toHaveBeenCalled();
  });

  it("EDIT-TB-4: no tables -> Edit shapes disabled with its no-tables title; click does nothing", () => {
    const { onModeChange } = renderToolbar({ drawMode: "bbox", eligibleTargetTableNames: [] });
    const btn = screen.getByLabelText("Edit shapes") as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(btn.getAttribute("title")).toBe("Edit shapes: no tables configured; add targets in widget config.");
    fireEvent.click(btn);
    expect(onModeChange).not.toHaveBeenCalled();
  });

  it("EDIT-TB-5: Edit shapes is enabled with tables even when there are no shapes yet", () => {
    renderToolbar({ drawMode: "bbox", shapesCount: 0, eligibleTargetTableNames: ["demo.nyctaxi"] });
    expect((screen.getByLabelText("Edit shapes") as HTMLButtonElement).disabled).toBe(false);
  });

  it("MEAS-TB-1: Measure is the 5th (last) toolbar button (ruler icon), after Spatial filter (Phase 172: Nearest after Info)", () => {
    renderToolbar({ shapesCount: 1, eligibleTargetTableNames: ["demo.nyctaxi"] });
    const labels = screen.getAllByRole("button").map((b) => b.getAttribute("aria-label"));
    expect(labels.indexOf("Measure")).toBe(4);
    expect(labels[3]).toBe("Spatial filter");
    expect(labels).toHaveLength(5);
    const svg = screen.getByLabelText("Measure").querySelector("svg");
    expect(svg?.getAttribute("data-icon")).toBe("ruler");
  });

  it("MEAS-TB-2: Measure works without spatial tables (it filters nothing) and has its own title", () => {
    const { onModeChange } = renderToolbar({ eligibleTargetTableNames: [] });
    const btn = screen.getByLabelText("Measure") as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
    expect(btn.getAttribute("title")).toBe("Measure distance or area (does not filter)");
    fireEvent.click(btn);
    expect(onModeChange).toHaveBeenCalledWith("measure");
  });
});
