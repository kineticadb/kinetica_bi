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

// Phase 161 (EDIT-V24-05): commit mode for the typed radius of a SELECTED circle. Changes are
// local until Enter or focus leaves the field; one report per commit, none per keystroke.
describe("RadiusInlineField commit mode (EDIT-V24-05)", () => {
  beforeEach(() => cleanup());

  it("EDIT-RAD-1: commitOnEnter reports nothing per keystroke and once on Enter", () => {
    const onChange = vi.fn();
    render(<RadiusInlineField commitOnEnter value={500} unit="m" onChange={onChange} />);
    fireEvent.change(input(), { target: { value: "750" } });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith({ radiusM: 750, value: 750, unit: "m" });
  });

  it("EDIT-RAD-2: a unit change alone is not reported; Enter then commits it", () => {
    const onChange = vi.fn();
    render(<RadiusInlineField commitOnEnter value={500} unit="m" onChange={onChange} />);
    fireEvent.change(unit(), { target: { value: "km" } });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.keyDown(unit(), { key: "Enter" });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith({ radiusM: 500000, value: 500, unit: "km" });
  });

  it("EDIT-RAD-3: focus leaving the group commits once; moving focus inside the group does not", () => {
    const onChange = vi.fn();
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    try {
      render(<RadiusInlineField commitOnEnter value={500} unit="m" onChange={onChange} />);
      fireEvent.change(input(), { target: { value: "1.2" } });
      fireEvent.change(unit(), { target: { value: "km" } });
      fireEvent.focusOut(input(), { relatedTarget: unit() });
      expect(onChange).not.toHaveBeenCalled();
      fireEvent.focusOut(unit(), { relatedTarget: outside });
      expect(onChange).toHaveBeenCalledTimes(1);
      expect(onChange).toHaveBeenCalledWith({ radiusM: 1200, value: 1.2, unit: "km" });
    } finally {
      outside.remove();
    }
  });

  it("EDIT-RAD-4: invalid text or an unchanged radius commits nothing", () => {
    const onChange = vi.fn();
    render(<RadiusInlineField commitOnEnter value={500} unit="m" onChange={onChange} />);
    fireEvent.change(input(), { target: { value: "0" } });
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(onChange).not.toHaveBeenCalled();
    expect(input().getAttribute("aria-invalid")).toBe("true");

    fireEvent.change(input(), { target: { value: "500" } });
    fireEvent.keyDown(input(), { key: "Enter" });
    fireEvent.focusOut(input(), { relatedTarget: null });
    expect(onChange).not.toHaveBeenCalled();
  });

  it("EDIT-RAD-5: groupLabel / className / hint props; Phase 158 defaults without them", () => {
    const { container } = render(
      <RadiusInlineField
        commitOnEnter
        groupLabel="Radius of the selected circle"
        className="map-radius-inline-edit"
        hint="Radius of the selected circle. Press Enter to apply."
        value={500}
        unit="m"
        onChange={vi.fn()}
      />,
    );
    const group = screen.getByRole("group", { name: "Radius of the selected circle" });
    expect(group.classList.contains("map-radius-inline")).toBe(true);
    expect(group.classList.contains("map-radius-inline-edit")).toBe(true);
    expect(group.getAttribute("title")).toBe("Radius of the selected circle. Press Enter to apply.");
    container.remove();
    cleanup();

    render(<RadiusInlineField value={500} unit="m" onChange={vi.fn()} />);
    const plain = screen.getByRole("group", { name: "Radius for next clicks" });
    expect(plain.className).toBe("map-radius-inline");
    expect(plain.getAttribute("title")).toBe(
      "Radius for the next circle. Circles already placed keep their size.",
    );
  });

  it("EDIT-RAD-6: Escape in commit mode calls onEscape and commits nothing", () => {
    const onChange = vi.fn();
    const onEscape = vi.fn();
    render(<RadiusInlineField commitOnEnter value={500} unit="m" onChange={onChange} onEscape={onEscape} />);
    fireEvent.change(input(), { target: { value: "800" } });
    fireEvent.keyDown(input(), { key: "Escape" });
    expect(onEscape).toHaveBeenCalledTimes(1);
    expect(onChange).not.toHaveBeenCalled();
  });
});

// Phase 171 (CORR-V26-02): the corridor tool reuses this field as "Width", with Apply / Cancel.
describe("RadiusInlineField — corridor width (171)", () => {
  beforeEach(() => cleanup());

  const width = () => screen.getByLabelText("Width") as HTMLInputElement;

  it("CORR-INLINE-1: label='Width' names the visible label and the input; reasons say 'width'", () => {
    render(<RadiusInlineField label="Width" groupLabel="Corridor width" value={500} unit="m" onChange={vi.fn()} />);
    const group = screen.getByRole("group", { name: "Corridor width" });
    expect(group.querySelector(".ds-field-label")?.textContent).toBe("Width");
    expect(screen.queryByLabelText("Radius")).toBeNull();
    fireEvent.change(width(), { target: { value: "0" } });
    expect(width().getAttribute("aria-invalid")).toBe("true");
    expect(width().getAttribute("title")).toBe("The width must be more than 0.");
  });

  it("CORR-INLINE-2: with onSubmit, Enter (valid) and the Apply button submit; invalid text does not", () => {
    const onSubmit = vi.fn();
    const onChange = vi.fn();
    render(<RadiusInlineField label="Width" value={500} unit="m" onChange={onChange} onSubmit={onSubmit} onCancel={vi.fn()} />);
    fireEvent.keyDown(width(), { key: "Enter" });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(onSubmit).toHaveBeenCalledTimes(2);
    fireEvent.change(width(), { target: { value: "abc" } });
    fireEvent.keyDown(width(), { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(onSubmit).toHaveBeenCalledTimes(2);
    expect((screen.getByRole("button", { name: "Apply" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("CORR-INLINE-3: the Cancel (×) button calls onCancel; Apply uses the paired small primary class", () => {
    const onCancel = vi.fn();
    render(<RadiusInlineField label="Width" value={500} unit="m" onChange={vi.fn()} onSubmit={vi.fn()} onCancel={onCancel} />);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Apply" }).className).toBe("btn-primary btn-sm");
  });

  it("CORR-INLINE-4: without onSubmit there are no Apply / Cancel buttons (radius tool unchanged)", () => {
    render(<RadiusInlineField value={500} unit="m" onChange={vi.fn()} />);
    expect(screen.queryByRole("button", { name: "Apply" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
  });
});
