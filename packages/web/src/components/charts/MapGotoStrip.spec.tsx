/** Phase 170 (GOTO-V25-01/02/03): the "Go to coordinates" input strip beside its toolbar button. */
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import MapGotoStrip from "./MapGotoStrip";

const setup = (over: Partial<React.ComponentProps<typeof MapGotoStrip>> = {}) => {
  const props = { top: "calc(72px + 4 * 28px)", pinned: false, onGo: vi.fn(), onClear: vi.fn(), onEscape: vi.fn(), ...over };
  render(<MapGotoStrip {...props} />);
  return props;
};
const field = () => screen.getByRole("textbox", { name: "Coordinates" }) as HTMLInputElement;

describe("GTS: go to coordinates strip", () => {
  it("GTS-1 Enter or Go goes to the parsed point with its label", () => {
    const p = setup();
    expect(field()).toHaveAttribute("placeholder", "40.7128, -74.0060");
    fireEvent.change(field(), { target: { value: "40.7128 N 74.0060 W" } });
    fireEvent.keyDown(field(), { key: "Enter" });
    expect(p.onGo).toHaveBeenCalledWith({ lat: 40.7128, lon: -74.006, label: "40.71280, -74.00600" });
    fireEvent.click(screen.getByRole("button", { name: "Go" }));
    expect(p.onGo).toHaveBeenCalledTimes(2);
  });

  it("GTS-2 unreadable / out of range: a message, no go", () => {
    const p = setup();
    fireEvent.change(field(), { target: { value: "Empire State Building" } });
    fireEvent.keyDown(field(), { key: "Enter" });
    expect(screen.getByRole("status")).toHaveTextContent("Couldn't read that as coordinates");
    fireEvent.change(field(), { target: { value: "100, 20" } });
    fireEvent.keyDown(field(), { key: "Enter" });
    expect(screen.getByRole("status")).toHaveTextContent("Latitude must be between -90 and 90");
    expect(p.onGo).not.toHaveBeenCalled();
  });

  it("GTS-3 clear (×) empties the field and removes the pin; Esc closes", () => {
    const p = setup({ pinned: true });
    fireEvent.change(field(), { target: { value: "1, 2" } });
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(field().value).toBe("");
    expect(p.onClear).toHaveBeenCalled();
    fireEvent.keyDown(field(), { key: "Escape" });
    expect(p.onEscape).toHaveBeenCalled();
  });

  it("GTS-4 with a pin, the same 'Radius filter here' action as address search", () => {
    const onClick = vi.fn();
    setup({ pinned: true, radiusAction: { label: "Radius filter here (500 m)", disabled: false, title: "Radius on demo.nyctaxi", onClick } });
    fireEvent.click(screen.getByRole("button", { name: "Radius filter here (500 m)" }));
    expect(onClick).toHaveBeenCalled();
  });
});
