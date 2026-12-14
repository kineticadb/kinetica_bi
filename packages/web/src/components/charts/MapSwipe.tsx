/**
 * Phase 169 (SWIPE-V25-02/03/06): the swipe divider (full-height line + draggable handle) and the
 * Left / Right layer picker strip beside the Swipe toolbar button.
 *
 * The overlay covers the map with pointer-events: none so the map stays usable; only the divider's
 * hit strip, the handle and the picker take pointer events. Dragging tracks the pointer on window
 * (pointer capture is not relied on, so a fast drag never "drops" the divider). The clipping itself
 * is done by MapChartRenderer on the OpenLayers layers (lib/mapSwipe).
 */
import { useEffect, useRef, type PointerEvent as ReactPointerEvent, type SyntheticEvent } from "react";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { faArrowsLeftRight } from "@fortawesome/free-solid-svg-icons";
import { clampSwipeFrac, swipeKeyFrac, type SwipeOption, type SwipePick, type SwipeSide } from "../../lib/mapSwipe";

type Props = {
  frac: number;
  onFrac: (frac: number) => void;
  options: SwipeOption[];
  pick: SwipePick;
  onPick: (side: SwipeSide, id: number | null) => void;
  /** CSS `top` of the picker strip (the Swipe button's row in the toolbar). */
  pickerTop: string;
  /** False while another column covers the picker's place (the divider stays). Default true. */
  showPicker?: boolean;
};

const stop = (e: SyntheticEvent) => e.stopPropagation();

export default function MapSwipe({ frac, onFrac, options, pick, onPick, pickerTop, showPicker = true }: Props) {
  const rootRef = useRef<HTMLDivElement>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => dragCleanupRef.current?.(), []);

  const fracAt = (clientX: number) => {
    const r = rootRef.current?.getBoundingClientRect();
    if (!r || r.width <= 0) return null;
    return clampSwipeFrac((clientX - r.left) / r.width);
  };

  const startDrag = (e: ReactPointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragCleanupRef.current?.();
    const move = (ev: PointerEvent) => {
      const f = fracAt(ev.clientX);
      if (f !== null) onFrac(f);
    };
    const end = () => dragCleanupRef.current?.();
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
    dragCleanupRef.current = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      dragCleanupRef.current = null;
    };
  };

  const select = (side: SwipeSide, label: string) => (
    <label className="map-swipe-field">
      <span className="ds-field-label">{label === "Left layer" ? "Left" : "Right"}</span>
      <select
        className="ds-select"
        aria-label={label}
        value={pick[side] === null ? "" : String(pick[side])}
        onChange={(e) => onPick(side, e.target.value === "" ? null : Number(e.target.value))}
      >
        <option value="">None</option>
        {options.map((o) => (
          <option key={o.id} value={String(o.id)}>
            {o.name}
          </option>
        ))}
      </select>
    </label>
  );

  const pct = Math.round(clampSwipeFrac(frac) * 100);
  return (
    <>
      <div ref={rootRef} className="map-swipe">
        <div className="map-swipe-divider" data-testid="swipe-divider" style={{ left: `${clampSwipeFrac(frac) * 100}%` }} onPointerDown={startDrag}>
          <div
            className="map-swipe-handle"
            role="slider"
            tabIndex={0}
            aria-label="Swipe divider"
            aria-orientation="horizontal"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={pct}
            aria-valuetext={`${pct}% from the left`}
            title="Drag to compare layers"
            onPointerDown={startDrag}
            onKeyDown={(e) => {
              const f = swipeKeyFrac(frac, e.key, e.shiftKey);
              if (f === null) return;
              e.preventDefault();
              e.stopPropagation();
              onFrac(f);
            }}
          >
            <FontAwesomeIcon icon={faArrowsLeftRight} />
          </div>
        </div>
      </div>
      {showPicker && (
      <div
        className="map-swipe-picker"
        role="group"
        aria-label="Swipe layers"
        style={{ top: pickerTop }}
        onPointerDown={stop}
        onClick={stop}
        onDoubleClick={stop}
        onKeyDown={stop}
      >
        {select("left", "Left layer")}
        {select("right", "Right layer")}
      </div>
      )}
    </>
  );
}
