/**
 * Phase 163 (MEASURE-01/04/05): the panel beside the Measure button while Measure is armed.
 * Distance | Area, Metric | Imperial (the app's segmented radiogroup--buttons control) and
 * Clear measurements. Same positioned parent and look as the radius field (map-radius-inline).
 */
import type { SyntheticEvent } from "react";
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

function Segmented<T extends string>({
  label,
  value,
  options,
  onPick,
}: {
  label: string;
  value: T;
  options: Array<{ value: T; text: string }>;
  onPick: (v: T) => void;
}) {
  return (
    <div className="radiogroup radiogroup--buttons radiogroup--horizontal" role="group" aria-label={label}>
      {options.map((o) => {
        const on = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            className={on ? "radiogroup-button radiogroup-button--selected" : "radiogroup-button"}
            aria-pressed={on}
            onClick={() => {
              if (!on) onPick(o.value);
            }}
          >
            {o.text}
          </button>
        );
      })}
    </div>
  );
}

export default function MapMeasurePanel({ kind, units, count, onKind, onUnits, onClear, onEscape }: Props) {
  return (
    <div
      className="map-radius-inline map-measure-panel"
      role="group"
      aria-label="Measure"
      title="Click to add points; double-click or Enter to finish; Esc cancels. Measurements do not filter."
      onPointerDown={stop}
      onClick={stop}
      onDoubleClick={stop}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Escape") onEscape();
      }}
    >
      <Segmented
        label="Measure what"
        value={kind}
        options={[
          { value: "distance", text: "Distance" },
          { value: "area", text: "Area" },
        ]}
        onPick={onKind}
      />
      <Segmented
        label="Units"
        value={units}
        options={[
          { value: "metric", text: "Metric" },
          { value: "imperial", text: "Imperial" },
        ]}
        onPick={onUnits}
      />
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
