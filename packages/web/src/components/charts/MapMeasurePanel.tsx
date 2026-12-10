/**
 * Phase 163 (MEASURE-01/04/05): the measure controls beside the Measure button while Measure is
 * armed.
 *
 * 163-04 (operator review): a vertical icon column in the draw toolbar's own look, bottom-aligned
 * with the Measure button and growing upward:
 *   ruler (distance) · corner ruler (area) · divider · unit toggle ("km" / "mi") · trash (clear).
 * Totals are on the map (the pill at the cursor while drawing, a pill on each finished one).
 */
import type { SyntheticEvent } from "react";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { faRulerHorizontal, faRulerCombined, faTrash } from "@fortawesome/free-solid-svg-icons";
import type { IconDefinition } from "@fortawesome/fontawesome-svg-core";
import type { MeasureKind, MeasureUnits } from "../../lib/measureTool";

type Props = {
  kind: MeasureKind;
  units: MeasureUnits;
  /** Finished measurements on the map. */
  count: number;
  onKind: (k: MeasureKind) => void;
  onUnits: (u: MeasureUnits) => void;
  onClear: () => void;
  onEscape: () => void;
};

const stop = (e: SyntheticEvent) => e.stopPropagation();

const KINDS: Array<{ kind: MeasureKind; icon: IconDefinition; label: string }> = [
  { kind: "distance", icon: faRulerHorizontal, label: "Measure distance" },
  { kind: "area", icon: faRulerCombined, label: "Measure area" },
];

const UNIT_TEXT: Record<MeasureUnits, string> = { metric: "km", imperial: "mi" };
const UNIT_TITLE: Record<MeasureUnits, string> = {
  metric: "Units: metric (m, km). Click for imperial (ft, mi).",
  imperial: "Units: imperial (ft, mi). Click for metric (m, km).",
};

export default function MapMeasurePanel({ kind, units, count, onKind, onUnits, onClear, onEscape }: Props) {
  return (
    <div
      className="map-draw-toolbar map-measure-panel"
      role="group"
      aria-label="Measure"
      onPointerDown={stop}
      onClick={stop}
      onDoubleClick={stop}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Escape") onEscape();
      }}
    >
      {KINDS.map((k) => {
        const on = k.kind === kind;
        return (
          <button
            key={k.kind}
            type="button"
            className={on ? "map-draw-toolbar-btn is-active" : "map-draw-toolbar-btn"}
            aria-label={k.label}
            aria-pressed={on}
            title={k.label}
            onClick={() => {
              if (!on) onKind(k.kind);
            }}
          >
            <FontAwesomeIcon icon={k.icon} />
          </button>
        );
      })}
      <div className="map-draw-toolbar-divider" aria-hidden="true" />
      <button
        type="button"
        className="map-draw-toolbar-btn map-measure-unit"
        aria-label="Units"
        title={UNIT_TITLE[units]}
        onClick={() => onUnits(units === "metric" ? "imperial" : "metric")}
      >
        {UNIT_TEXT[units]}
      </button>
      <button
        type="button"
        className="map-draw-toolbar-btn"
        aria-label="Clear measurements"
        title="Clear measurements"
        disabled={count === 0}
        onClick={onClear}
      >
        <FontAwesomeIcon icon={faTrash} />
      </button>
    </div>
  );
}
