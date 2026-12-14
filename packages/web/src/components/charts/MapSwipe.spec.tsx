/** Phase 169 (SWIPE-V25-02/03): the swipe divider + the Left / Right layer picker. */
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import MapSwipe from "./MapSwipe";

const options = [
  { id: 7, name: "Pickups" },
  { id: 9, name: "Dropoffs" },
];
const setup = (over: Partial<Omit<React.ComponentProps<typeof MapSwipe>, "onFrac">> = {}) => {
  const props = { frac: 0.5, onFrac: vi.fn<(f: number) => void>(), options, pick: { left: 7, right: null }, onPick: vi.fn(), pickerTop: "calc(72px + 4 * 28px)", ...over };
  render(<MapSwipe {...props} />);
  return props;
};

describe("MSW: swipe divider + picker", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("MSW-1 the handle is a slider at the divider position", () => {
    setup({ frac: 0.25 });
    const h = screen.getByRole("slider", { name: "Swipe divider" });
    expect(h).toHaveAttribute("aria-valuenow", "25");
    expect((screen.getByTestId("swipe-divider") as HTMLElement).style.left).toBe("25%");
  });

  it("MSW-2 arrow keys move it", () => {
    const p = setup();
    fireEvent.keyDown(screen.getByRole("slider", { name: "Swipe divider" }), { key: "ArrowLeft" });
    expect(p.onFrac).toHaveBeenCalledWith(expect.closeTo(0.48, 5));
  });

  it("MSW-3 dragging the handle follows the pointer across the map", () => {
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({ left: 100, top: 0, width: 1000, height: 500, right: 1100, bottom: 500, x: 100, y: 0, toJSON: () => ({}) } as DOMRect);
    const p = setup();
    const h = screen.getByRole("slider", { name: "Swipe divider" });
    fireEvent.pointerDown(h, { clientX: 600, pointerId: 1 });
    fireEvent.pointerMove(window, { clientX: 400, pointerId: 1 });
    expect(p.onFrac).toHaveBeenLastCalledWith(0.3);
    fireEvent.pointerUp(window, { pointerId: 1 });
    p.onFrac.mockClear();
    fireEvent.pointerMove(window, { clientX: 900, pointerId: 1 });
    expect(p.onFrac).not.toHaveBeenCalled();
  });

  it("MSW-4 Left / Right pickers list None + the layers; changes call onPick", () => {
    const p = setup();
    const left = screen.getByRole("combobox", { name: "Left layer" }) as HTMLSelectElement;
    const right = screen.getByRole("combobox", { name: "Right layer" }) as HTMLSelectElement;
    expect([...left.options].map((o) => o.text)).toEqual(["None", "Pickups", "Dropoffs"]);
    expect(left.value).toBe("7");
    expect(right.value).toBe("");
    fireEvent.change(right, { target: { value: "9" } });
    expect(p.onPick).toHaveBeenCalledWith("right", 9);
    fireEvent.change(left, { target: { value: "" } });
    expect(p.onPick).toHaveBeenCalledWith("left", null);
  });
});
