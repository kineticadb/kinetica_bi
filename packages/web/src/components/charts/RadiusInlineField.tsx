/**
 * Phase 158 (RADIUS-V23-05): compact radius field shown next to the draw toolbar while the
 * radius tool is armed. A valid edit changes the radius for the NEXT clicks only (the parent
 * never resizes placed circles); invalid text is flagged (aria-invalid + reason in the title)
 * and not reported. Validation is parseRadiusInput, shared with RadiusPrompt.
 */
import { useEffect, useRef, useState } from "react";
import { parseRadiusInput, type RadiusUnit } from "../../lib/radiusShape";
import type { RadiusChoice } from "./RadiusPrompt";

type Props = {
  value: number;
  unit: RadiusUnit;
  onChange: (choice: RadiusChoice) => void;
  /** Escape inside the field: the parent disarms the tool (keydown never reaches window). */
  onEscape?: () => void;
};

// Keep pointer and keyboard events off the map and window listeners behind the field.
const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();

export default function RadiusInlineField({ value, unit, onChange, onEscape }: Props) {
  const [text, setText] = useState(() => String(value));
  const [shownUnit, setShownUnit] = useState<RadiusUnit>(unit);
  // The last radius this field reported. When the parent echoes it back as props we must not
  // re-seed (that would rewrite "1.50" to "1.5" mid-typing); any other prop change re-seeds.
  const lastReported = useRef<{ value: number; unit: RadiusUnit } | null>(null);

  useEffect(() => {
    const last = lastReported.current;
    if (last && last.value === value && last.unit === unit) return;
    lastReported.current = null;
    setText(String(value));
    setShownUnit(unit);
  }, [value, unit]);

  const parsed = parseRadiusInput(text, shownUnit);
  const invalid = !parsed.ok;

  const report = (nextText: string, nextUnit: RadiusUnit) => {
    const r = parseRadiusInput(nextText, nextUnit);
    if (!r.ok) return;
    lastReported.current = { value: r.value, unit: nextUnit };
    onChange({ radiusM: r.radiusM, value: r.value, unit: nextUnit });
  };

  return (
    <div
      className="map-radius-inline"
      role="group"
      aria-label="Radius for next clicks"
      title="Radius for the next circle. Circles already placed keep their size."
      onPointerDown={stop}
      onClick={stop}
      onDoubleClick={stop}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Escape") onEscape?.();
      }}
    >
      {/* 158-06: visible small muted label (the input keeps its own aria-label). */}
      <span className="ds-field-label" aria-hidden="true">
        Radius
      </span>
      <input
        type="text"
        inputMode="decimal"
        className="ds-input"
        aria-label="Radius"
        aria-invalid={invalid || undefined}
        title={parsed.ok ? undefined : parsed.reason}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          report(e.target.value, shownUnit);
        }}
      />
      <select
        className="ds-select"
        aria-label="Unit"
        value={shownUnit}
        onChange={(e) => {
          const next = e.target.value as RadiusUnit;
          setShownUnit(next);
          report(text, next);
        }}
      >
        <option value="m">m</option>
        <option value="km">km</option>
      </select>
    </div>
  );
}
