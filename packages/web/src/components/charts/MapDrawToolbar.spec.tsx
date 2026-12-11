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

  it("T1: renders all 5 mode buttons with exact aria-labels", () => {
    renderToolbar();
    expect(screen.getByLabelText("Pan")).toBeInTheDocument();
    expect(screen.getByLabelText("Info")).toBeInTheDocument();
    expect(screen.getByLabelText("Draw bounding box")).toBeInTheDocument();
    expect(screen.getByLabelText("Draw lasso")).toBeInTheDocument();
    expect(screen.getByLabelText("Draw circle")).toBeInTheDocument();
  });

  it("T2: Trash hidden when shapesCount === 0", () => {
    renderToolbar({ shapesCount: 0 });
    expect(screen.queryByLabelText("Clear all shapes")).toBeNull();
  });

  it("T3: Trash visible when shapesCount === 1", () => {
    renderToolbar({ shapesCount: 1 });
    expect(screen.getByLabelText("Clear all shapes")).toBeInTheDocument();
  });

  it("T4: Trash visible when shapesCount === 5", () => {
    renderToolbar({ shapesCount: 5 });
    expect(screen.getByLabelText("Clear all shapes")).toBeInTheDocument();
  });

  it("T5: active mode = info → Info button has is-active; others do not", () => {
    renderToolbar({ drawMode: "info" });
    expect(screen.getByLabelText("Info").className).toContain("is-active");
    expect(screen.getByLabelText("Pan").className).not.toContain("is-active");
    expect(screen.getByLabelText("Draw bounding box").className).not.toContain("is-active");
    expect(screen.getByLabelText("Draw lasso").className).not.toContain("is-active");
    expect(screen.getByLabelText("Draw circle").className).not.toContain("is-active");
  });

  it("T6: active mode = bbox → only Bbox has is-active", () => {
    renderToolbar({ drawMode: "bbox" });
    expect(screen.getByLabelText("Draw bounding box").className).toContain("is-active");
    expect(screen.getByLabelText("Pan").className).not.toContain("is-active");
    expect(screen.getByLabelText("Info").className).not.toContain("is-active");
    expect(screen.getByLabelText("Draw lasso").className).not.toContain("is-active");
    expect(screen.getByLabelText("Draw circle").className).not.toContain("is-active");
  });

  it("T7: clicking non-active mode fires onModeChange with that mode", () => {
    const { onModeChange } = renderToolbar({
      drawMode: "info",
      // Drawing buttons require eligible spatial targets to be enabled.
      eligibleTargetTableNames: ["demo.nyctaxi"],
    });
    fireEvent.click(screen.getByLabelText("Draw bounding box"));
    expect(onModeChange).toHaveBeenCalledTimes(1);
    expect(onModeChange).toHaveBeenCalledWith("bbox");
  });

  it("T8: clicking already-active mode is a no-op (the phase context re-click lock)", () => {
    const { onModeChange } = renderToolbar({ drawMode: "bbox" });
    fireEvent.click(screen.getByLabelText("Draw bounding box"));
    expect(onModeChange).not.toHaveBeenCalled();
  });

  it("T9: clicking Trash fires onClearAll", () => {
    const { onClearAll } = renderToolbar({ shapesCount: 2 });
    fireEvent.click(screen.getByLabelText("Clear all shapes"));
    expect(onClearAll).toHaveBeenCalledTimes(1);
  });

  it("T10: aria-pressed reflects active state", () => {
    renderToolbar({ drawMode: "bbox" });
    expect(screen.getByLabelText("Draw bounding box").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByLabelText("Info").getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByLabelText("Pan").getAttribute("aria-pressed")).toBe("false");
  });

  it("T11: toolbar container has role=toolbar with aria-label", () => {
    renderToolbar();
    expect(screen.getByRole("toolbar", { name: /Drawing tools/i })).toBeInTheDocument();
  });

  // Phase 158: the Radius button sits between Draw circle and Trash; the first five are unchanged.
  it("T12: button order is Pan, Info, Bbox, Lasso, Circle, Radius, Edit, Measure, [Trash]", () => {
    const { container } = renderToolbar({ shapesCount: 1 });
    const buttons = container.querySelectorAll("button");
    const labels = Array.from(buttons).map((b) => b.getAttribute("aria-label"));
    expect(labels).toEqual([
      "Pan",
      "Info",
      "Draw bounding box",
      "Draw lasso",
      "Draw circle",
      "Radius from point",
      "Edit shapes",
      "Measure",
      "Clear all shapes",
    ]);
  });

  it("T13: with NO eligible targets → bbox/lasso/circle title=action-oriented warning", () => {
    renderToolbar({ eligibleTargetTableNames: [] });
    const tail = " filter: no tables configured; add targets in widget config.";
    expect(screen.getByLabelText("Draw bounding box").getAttribute("title")).toBe(`Bounding box${tail}`);
    expect(screen.getByLabelText("Draw lasso").getAttribute("title")).toBe(`Lasso${tail}`);
    expect(screen.getByLabelText("Draw circle").getAttribute("title")).toBe(`Circle${tail}`);
  });

  it("T14: with eligible targets → title lists table names joined by comma+space", () => {
    renderToolbar({ eligibleTargetTableNames: ["demo.nyctaxi", "demo.zones"] });
    const tables = "demo.nyctaxi, demo.zones";
    expect(screen.getByLabelText("Draw bounding box").getAttribute("title")).toBe(`Bounding box filter on ${tables}`);
    expect(screen.getByLabelText("Draw lasso").getAttribute("title")).toBe(`Lasso filter on ${tables}`);
    expect(screen.getByLabelText("Draw circle").getAttribute("title")).toBe(`Circle filter on ${tables}`);
  });

  it("T15: single target → title shows single name", () => {
    renderToolbar({ eligibleTargetTableNames: ["demo.nyctaxi"] });
    expect(screen.getByLabelText("Draw bounding box").getAttribute("title")).toBe(
      "Bounding box filter on demo.nyctaxi",
    );
  });

  it("T16: Pan / Info carry mode-only titles (no tables); Trash has no title", () => {
    renderToolbar({ shapesCount: 1, eligibleTargetTableNames: ["demo.nyctaxi"] });
    expect(screen.getByLabelText("Pan").getAttribute("title")).toBe("Pan");
    expect(screen.getByLabelText("Info").getAttribute("title")).toBe("Info: click a point to see its details");
    expect(screen.getByLabelText("Clear all shapes").hasAttribute("title")).toBe(false);
  });

  it("T17: with NO eligible targets → bbox/lasso/circle are disabled", () => {
    renderToolbar({ eligibleTargetTableNames: [] });
    expect((screen.getByLabelText("Draw bounding box") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByLabelText("Draw lasso") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByLabelText("Draw circle") as HTMLButtonElement).disabled).toBe(true);
  });

  it("T18: with eligible targets → bbox/lasso/circle are enabled", () => {
    renderToolbar({ eligibleTargetTableNames: ["demo.nyctaxi"] });
    expect((screen.getByLabelText("Draw bounding box") as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByLabelText("Draw lasso") as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByLabelText("Draw circle") as HTMLButtonElement).disabled).toBe(false);
  });

  it("T19: Pan / Info are NEVER disabled regardless of target state", () => {
    renderToolbar({ eligibleTargetTableNames: [] });
    expect((screen.getByLabelText("Pan") as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByLabelText("Info") as HTMLButtonElement).disabled).toBe(false);
  });

  it("T20: disabled draw buttons keep their title-attribute tooltip", () => {
    renderToolbar({ eligibleTargetTableNames: [] });
    expect(screen.getByLabelText("Draw bounding box").getAttribute("title")).toBe(
      "Bounding box filter: no tables configured; add targets in widget config.",
    );
  });

  it("T21: clicking a disabled draw button does NOT fire onModeChange", () => {
    const { onModeChange } = renderToolbar({ eligibleTargetTableNames: [] });
    fireEvent.click(screen.getByLabelText("Draw bounding box"));
    fireEvent.click(screen.getByLabelText("Draw lasso"));
    fireEvent.click(screen.getByLabelText("Draw circle"));
    expect(onModeChange).not.toHaveBeenCalled();
  });
  // Phase 158 (RADIUS-V23-01/09): the 6th "Radius from point" button.
  it("RAD-TB-1: buttons in DOM order end with Radius from point after Draw circle", () => {
    renderToolbar({ shapesCount: 2, eligibleTargetTableNames: ["demo.nyctaxi"] });
    const labels = screen
      .getAllByRole("button")
      .map((b) => b.getAttribute("aria-label"))
      .filter((l) => l !== "Clear all shapes");
    expect(labels).toEqual([
      "Pan",
      "Info",
      "Draw bounding box",
      "Draw lasso",
      "Draw circle",
      "Radius from point",
      "Edit shapes",
      "Measure",
    ]);
  });

  it("RAD-TB-2: no eligible targets -> Radius disabled with its own no-tables tooltip", () => {
    renderToolbar({ eligibleTargetTableNames: [] });
    const radius = screen.getByLabelText("Radius from point") as HTMLButtonElement;
    expect(radius.disabled).toBe(true);
    expect(radius.getAttribute("title")).toBe(
      "Radius filter: no tables configured; add targets in widget config.",
    );
  });

  it("RAD-TB-3: eligible targets -> enabled, Filters tooltip, click arms radius; active re-click is a no-op", () => {
    const { onModeChange, unmount } = renderToolbar({ eligibleTargetTableNames: ["demo.nyctaxi"] });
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
  // Phase 158-06 (operator review): hover text names the tool and its tables; new radius icon.
  it("R6: every toolbar button names its tool and tables on hover", () => {
    const { container, unmount } = renderToolbar({ eligibleTargetTableNames: ["demo.nyctaxi"] });
    const titles = screen
      .getAllByRole("button")
      .map((b) => [b.getAttribute("aria-label"), b.getAttribute("title")]);
    expect(titles).toEqual([
      ["Pan", "Pan"],
      ["Info", "Info: click a point to see its details"],
      ["Draw bounding box", "Bounding box filter on demo.nyctaxi"],
      ["Draw lasso", "Lasso filter on demo.nyctaxi"],
      ["Draw circle", "Circle filter on demo.nyctaxi"],
      ["Radius from point", "Radius filter on demo.nyctaxi"],
      ["Edit shapes", EDIT_TITLE],
      ["Measure", "Measure distance or area (does not filter)"],
    ]);
    // Radius icon is location-crosshairs (crosshair + ring), not the old bullseye.
    const radiusSvg = screen.getByLabelText("Radius from point").querySelector("svg");
    expect(radiusSvg?.getAttribute("data-icon")).toBe("location-crosshairs");
    expect(container.querySelector("svg[data-icon='bullseye']")).toBeNull();
    unmount();

    renderToolbar({ eligibleTargetTableNames: [] });
    expect(screen.getByLabelText("Radius from point").getAttribute("title")).toBe(
      "Radius filter: no tables configured; add targets in widget config.",
    );
    expect(screen.getByLabelText("Pan").getAttribute("title")).toBe("Pan");
  });

  // Phase 161 (EDIT-V24-01): the 7th "Edit shapes" button.
  // 161-06 (operator review): the hover text explains the edit gestures.
  it("EDIT-TB-6: the enabled Edit shapes title explains the gestures; disabled keeps the no-tables wording", () => {
    const { unmount } = renderToolbar({ eligibleTargetTableNames: ["demo.nyctaxi"] });
    const btn = screen.getByLabelText("Edit shapes");
    expect(btn.getAttribute("title")).toBe(
      "Edit shapes: drag to move or reshape; Alt-click (Option-click) a lasso point to remove it; Delete removes the selected shape",
    );
    unmount();
    renderToolbar({ eligibleTargetTableNames: [] });
    expect(screen.getByLabelText("Edit shapes").getAttribute("title")).toBe(
      "Edit shapes: no tables configured; add targets in widget config.",
    );
  });

  it("EDIT-TB-2: Edit shapes is the 7th mode button, before Clear all shapes, with the pen-to-square icon", () => {
    renderToolbar({ shapesCount: 2, eligibleTargetTableNames: ["demo.nyctaxi"] });
    const labels = screen.getAllByRole("button").map((b) => b.getAttribute("aria-label"));
    expect(labels.indexOf("Edit shapes")).toBe(6);
    expect(labels[5]).toBe("Radius from point");
    expect(labels[7]).toBe("Measure");
    expect(labels[8]).toBe("Clear all shapes");
    expect(labels).toHaveLength(9);
    const svg = screen.getByLabelText("Edit shapes").querySelector("svg");
    expect(svg?.getAttribute("data-icon")).toBe("pen-to-square");
  });

  it("EDIT-TB-3: with tables -> enabled, titled with the gesture help, click arms edit; active re-click is a no-op", () => {
    const { onModeChange, unmount } = renderToolbar({ eligibleTargetTableNames: ["demo.nyctaxi"] });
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
    const { onModeChange } = renderToolbar({ eligibleTargetTableNames: [] });
    const btn = screen.getByLabelText("Edit shapes") as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(btn.getAttribute("title")).toBe("Edit shapes: no tables configured; add targets in widget config.");
    fireEvent.click(btn);
    expect(onModeChange).not.toHaveBeenCalled();
  });

  it("EDIT-TB-5: Edit shapes is enabled with tables even when there are no shapes yet", () => {
    renderToolbar({ shapesCount: 0, eligibleTargetTableNames: ["demo.nyctaxi"] });
    expect((screen.getByLabelText("Edit shapes") as HTMLButtonElement).disabled).toBe(false);
  });

  it("MEAS-TB-1: Measure is the 8th button (ruler icon), after Edit shapes and before the trash", () => {
    renderToolbar({ shapesCount: 1, eligibleTargetTableNames: ["demo.nyctaxi"] });
    const labels = screen.getAllByRole("button").map((b) => b.getAttribute("aria-label"));
    expect(labels.indexOf("Measure")).toBe(7);
    expect(labels[6]).toBe("Edit shapes");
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
