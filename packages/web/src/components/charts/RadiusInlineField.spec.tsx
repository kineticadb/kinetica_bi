/**
 * Phase 158 (RADIUS-V23-05): compact radius field shown while the radius tool is armed.
 * Changes the radius for the NEXT clicks only; invalid input is flagged and not reported.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, fireEvent, screen, cleanup } from "@testing-library/react";
import RadiusInlineField from "./RadiusInlineField";

const input = () => screen.getByLabelText("Radius") as HTMLInputElement;
const unit = () => screen.getByLabelText("Unit") as HTMLSelectElement;

describe("RadiusInlineField (RADIUS-V23-05)", () => {
  beforeEach(() => cleanup());

  it("RAD-INLINE-1: a labelled group with number + unit, root class map-radius-inline", () => {
    const { container } = render(<RadiusInlineField value={500} unit="m" onChange={vi.fn()} />);
    const group = screen.getByRole("group", { name: "Radius for next clicks" });
    expect(group).toBe(container.firstElementChild);
    expect(group.classList.contains("map-radius-inline")).toBe(true);
    expect(input().value).toBe("500");
    expect(unit().value).toBe("m");
  });

  it("RAD-INLINE-2: valid changes report the new radius", () => {
    const onChange = vi.fn();
    render(<RadiusInlineField value={500} unit="m" onChange={onChange} />);
    fireEvent.change(input(), { target: { value: "2" } });
    fireEvent.change(unit(), { target: { value: "km" } });
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenNthCalledWith(1, { radiusM: 2, value: 2, unit: "m" });
    expect(onChange).toHaveBeenNthCalledWith(2, { radiusM: 2000, value: 2, unit: "km" });
  });

  it("RAD-INLINE-3: invalid input is marked aria-invalid with the reason and not reported", () => {
    const onChange = vi.fn();
    render(<RadiusInlineField value={500} unit="m" onChange={onChange} />);
    expect(input().getAttribute("aria-invalid")).toBeNull();

    fireEvent.change(input(), { target: { value: "0" } });
    expect(input().getAttribute("aria-invalid")).toBe("true");
    expect(input().getAttribute("title")).toBe("The radius must be more than 0.");

    fireEvent.change(input(), { target: { value: "abc" } });
    expect(input().getAttribute("aria-invalid")).toBe("true");
    expect(input().getAttribute("title")).toBe("Enter a number, e.g. 500.");
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.change(input(), { target: { value: "300" } });
    expect(input().getAttribute("aria-invalid")).toBeNull();
    expect(input().getAttribute("title")).toBeNull();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith({ radiusM: 300, value: 300, unit: "m" });
  });

  it("RAD-INLINE-4: new value/unit props re-seed the shown text", () => {
    const onChange = vi.fn();
    const { rerender } = render(<RadiusInlineField value={2} unit="km" onChange={onChange} />);
    fireEvent.change(input(), { target: { value: "abc" } });
    rerender(<RadiusInlineField value={900} unit="m" onChange={onChange} />);
    expect(input().value).toBe("900");
    expect(unit().value).toBe("m");
    expect(input().getAttribute("aria-invalid")).toBeNull();
  });

  it("RAD-INLINE-5: Escape in the field calls onEscape; other keys never reach window listeners", () => {
    const onEscape = vi.fn();
    const windowKeys: string[] = [];
    const spy = (e: KeyboardEvent) => windowKeys.push(e.key);
    window.addEventListener("keydown", spy);
    try {
      render(<RadiusInlineField value={500} unit="m" onChange={vi.fn()} onEscape={onEscape} />);
      fireEvent.keyDown(input(), { key: "Delete" });
      fireEvent.keyDown(input(), { key: "a" });
      fireEvent.keyDown(unit(), { key: "ArrowDown" });
      expect(onEscape).not.toHaveBeenCalled();
      fireEvent.keyDown(input(), { key: "Escape" });
      expect(onEscape).toHaveBeenCalledTimes(1);
      expect(windowKeys).toEqual([]);
    } finally {
      window.removeEventListener("keydown", spy);
    }
  });
  // Phase 158-06 (operator review): small muted "Radius" label before the number + a hover hint.
  it("R6-INLINE: muted Radius label precedes the number; the group explains next-circle-only", () => {
    render(<RadiusInlineField value={500} unit="m" onChange={vi.fn()} />);
    const group = screen.getByRole("group", { name: "Radius for next clicks" });
    expect(group.getAttribute("title")).toBe(
      "Radius for the next circle. Circles already placed keep their size.",
    );
    const label = group.firstElementChild as HTMLElement;
    expect(label.tagName).toBe("SPAN");
    expect(label.textContent).toBe("Radius");
    // Reuses the existing muted small-label class (global.css .ds-field-label).
    expect(label.classList.contains("ds-field-label")).toBe(true);
    expect(label.nextElementSibling).toBe(input());
  });
});
