/**
 * Phase 158 (RADIUS-V23-02/03): the "Radius from point" arming popup. Portalled to <body>
 * (grid CSS transforms trap position:fixed inside widgets), focus via ref (no autoFocus),
 * validation through parseRadiusInput so the wording matches the shared limits.
 */
import React from "react";
import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, fireEvent, screen, cleanup } from "@testing-library/react";
import RadiusPrompt from "./RadiusPrompt";
import type { RadiusUnit } from "../../lib/radiusShape";

function renderPrompt(
  overrides: Partial<{ open: boolean; initialValue: number; initialUnit: RadiusUnit }> = {},
) {
  const onConfirm = vi.fn();
  const onCancel = vi.fn();
  const utils = render(
    <RadiusPrompt
      open={overrides.open ?? true}
      initialValue={overrides.initialValue ?? 500}
      initialUnit={overrides.initialUnit ?? "m"}
      onConfirm={onConfirm}
      onCancel={onCancel}
    />,
  );
  return { ...utils, onConfirm, onCancel };
}

const radiusInput = () => screen.getByLabelText("Radius") as HTMLInputElement;
const unitSelect = () => screen.getByLabelText("Unit") as HTMLSelectElement;
const okButton = () => screen.getByRole("button", { name: "OK" }) as HTMLButtonElement;

describe("RadiusPrompt (RADIUS-V23-02)", () => {
  beforeEach(() => cleanup());
  afterEach(() => cleanup());

  it("RAD-PROMPT-1: closed renders nothing; open renders a dialog portalled to document.body", () => {
    const closed = renderPrompt({ open: false });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.querySelector(".modal-overlay")).toBeNull();
    closed.unmount();

    const { container } = renderPrompt({ open: true });
    const dlg = screen.getByRole("dialog", { name: "Radius filter" });
    const overlay = dlg.closest(".modal-overlay");
    expect(overlay).not.toBeNull();
    expect(overlay!.parentElement).toBe(document.body);
    expect(container.contains(dlg)).toBe(false);
  });

  it("RAD-PROMPT-2: pre-fills value + unit and focuses the number input without autoFocus", () => {
    render(
      <React.StrictMode>
        <RadiusPrompt open initialValue={2.5} initialUnit="km" onConfirm={vi.fn()} onCancel={vi.fn()} />
      </React.StrictMode>,
    );
    expect(radiusInput().value).toBe("2.5");
    expect(unitSelect().value).toBe("km");
    expect(document.activeElement).toBe(radiusInput());
    expect(screen.getByRole("dialog").querySelector("[autofocus]")).toBeNull();
  });

  it("RAD-PROMPT-3: invalid input disables OK, shows the reason, never confirms (also not on Enter)", () => {
    const { onConfirm } = renderPrompt({ initialValue: 5, initialUnit: "km" });
    const cases: Array<[string, string]> = [
      ["", "Enter a radius."],
      ["abc", "Enter a number, e.g. 500."],
      ["0", "The radius must be more than 0."],
      ["-5", "The radius must be more than 0."],
      ["1001", "The radius can be at most 1000 km."],
    ];
    for (const [text, reason] of cases) {
      fireEvent.change(radiusInput(), { target: { value: text } });
      expect(okButton().disabled).toBe(true);
      expect(screen.getByRole("alert").textContent).toBe(reason);
      fireEvent.click(okButton());
      fireEvent.keyDown(radiusInput(), { key: "Enter" });
      fireEvent.submit(radiusInput().closest("form")!);
    }
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("RAD-PROMPT-4: OK and Enter confirm with radiusM, value and unit", () => {
    const a = renderPrompt({ initialValue: 500, initialUnit: "km" });
    fireEvent.change(radiusInput(), { target: { value: "750" } });
    fireEvent.change(unitSelect(), { target: { value: "m" } });
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(okButton());
    expect(a.onConfirm).toHaveBeenCalledTimes(1);
    expect(a.onConfirm).toHaveBeenCalledWith({ radiusM: 750, value: 750, unit: "m" });
    a.unmount();

    const b = renderPrompt({ initialValue: 500, initialUnit: "m" });
    fireEvent.change(radiusInput(), { target: { value: "1.5" } });
    fireEvent.change(unitSelect(), { target: { value: "km" } });
    fireEvent.keyDown(radiusInput(), { key: "Enter" });
    expect(b.onConfirm).toHaveBeenCalledTimes(1);
    expect(b.onConfirm).toHaveBeenCalledWith({ radiusM: 1500, value: 1.5, unit: "km" });
  });

  it("RAD-PROMPT-5: Cancel, Escape and overlay click cancel; Escape does not reach window", () => {
    const { onConfirm, onCancel } = renderPrompt();
    const windowKeys = vi.fn();
    window.addEventListener("keydown", windowKeys);
    try {
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(onCancel).toHaveBeenCalledTimes(1);
      fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
      expect(onCancel).toHaveBeenCalledTimes(2);
      expect(windowKeys).not.toHaveBeenCalled();
      fireEvent.click(document.querySelector(".modal-overlay")!);
      expect(onCancel).toHaveBeenCalledTimes(3);
      // A click inside the dialog body is not a backdrop click.
      fireEvent.click(screen.getByRole("dialog"));
      expect(onCancel).toHaveBeenCalledTimes(3);
      expect(onConfirm).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", windowKeys);
    }
  });

  it("RAD-PROMPT-6: OK is btn-primary btn-sm and Cancel is ghost-sm, together in .ds-actions", () => {
    renderPrompt();
    const ok = okButton();
    const cancel = screen.getByRole("button", { name: "Cancel" });
    expect(ok.className).toBe("btn-primary btn-sm");
    expect(cancel.className).toBe("ghost-sm");
    expect(ok.parentElement!.classList.contains("ds-actions")).toBe(true);
    expect(cancel.parentElement).toBe(ok.parentElement);
  });
  // Phase 158-06 (operator review): title "Radius filter", ~360px dialog, number + unit on one row.
  it("R6-PROMPT: titled Radius filter, narrow modal modifier, radius and unit on one row", () => {
    renderPrompt();
    const dlg = screen.getByRole("dialog", { name: "Radius filter" });
    expect(dlg.querySelector(".modal-title")?.textContent?.trim()).toBe("Radius filter");
    expect(dlg.classList.contains("modal-content")).toBe(true);
    expect(dlg.classList.contains("radius-prompt-modal")).toBe(true);
    const row = dlg.querySelector(".radius-prompt-row");
    expect(row).not.toBeNull();
    expect(row!.contains(radiusInput())).toBe(true);
    expect(row!.contains(unitSelect())).toBe(true);
    expect(radiusInput().classList.contains("ds-input")).toBe(true);
    expect(unitSelect().classList.contains("ds-select")).toBe(true);
    // Both new classes resolve to real CSS (an unknown class renders unstyled and passes tsc).
    const css = fs.readFileSync(path.resolve(__dirname, "..", "..", "styles", "global.css"), "utf-8");
    expect(css).toMatch(/\.modal-content\.radius-prompt-modal\s*\{[^}]*max-width:\s*360px/);
    expect(css).toMatch(/\.radius-prompt-row\s*\{[^}]*display:\s*flex/);
  });
});
