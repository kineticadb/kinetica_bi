/**
 * Phase 163 (MEASURE-01/04/05): the measure card beside the Measure button while Measure is armed.
 *
 * 163-03 (operator review, after looking at ArcGIS / Google Maps / Google Earth measure tools):
 * a small vertical card that grows up from the button — Distance / Area as toolbar-style icon
 * buttons, a Units dropdown (ds-select), the current total in large text, Clear. The per-segment
 * and total labels stay on the map as well.
 */
import type { SyntheticEvent } from "react";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { faRulerHorizontal, faRulerCombined } from "@fortawesome/free-solid-svg-icons";
import type { IconDefinition } from "@fortawesome/fontawesome-svg-core";
import type { MeasureKind, MeasureUnits } from "../../lib/measureTool";

type Props = {
  kind: MeasureKind;
  units: MeasureUnits;
  /** Finished measurements on the map. */
  count: number;
  /** The measurement being drawn, else the last finished one; "" for none. */
  total: string;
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

export default function MapMeasurePanel({ kind, units, count, total, onKind, onUnits, onClear, onEscape }: Props) {
  return (
    <div
      className="map-measure-panel"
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
      <div className="map-measure-kinds">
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
      </div>
      <select
        className="ds-select"
        aria-label="Units"
        title="Units"
        value={units}
        onChange={(e) => onUnits(e.target.value as MeasureUnits)}
      >
        <option value="metric">Metric (km)</option>
        <option value="imperial">Imperial (mi)</option>
      </select>
      <div
        data-testid="measure-total"
        className={total ? "map-measure-total" : "map-measure-total map-measure-total--hint"}
        aria-live="polite"
        title={total ? undefined : "Click to add points; double-click or Enter to finish; Esc cancels. Measurements do not filter."}
      >
        {total || "Click the map to start"}
      </div>
      <button
        type="button"
        className="ghost-sm"
        aria-label="Clear measurements"
        title="Clear measurements"
        disabled={count === 0}
        onClick={onClear}
      >
        Clear
      </button>
    </div>
  );
}
