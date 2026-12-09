/**
 * Phase 158 (RADIUS-V23-05): compact radius field shown next to the draw toolbar while the
 * radius tool is armed. A valid edit changes the radius for the NEXT clicks only (the parent
 * never resizes placed circles); invalid text is flagged (aria-invalid + reason in the title)
 * and not reported. Validation is parseRadiusInput, shared with RadiusPrompt.
 *
 * Phase 161 (EDIT-V24-05): commit mode (`commitOnEnter`) for editing a PLACED circle. Typing
 * and unit changes stay local; one report on Enter or when focus leaves the field, and only if
 * the text is valid and differs from the props (so one commit = one re-filter).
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
  /** Phase 161: report on Enter / focus leaving the field instead of on every valid change. */
  commitOnEnter?: boolean;
  /** Accessible group name (default: the armed-radius wording). */
  groupLabel?: string;
  /** Hover hint on the group (default: the armed-radius wording). */
  hint?: string;
  /** Extra class appended to map-radius-inline (positional modifier). */
  className?: string;
};

const DEFAULT_GROUP_LABEL = "Radius for next clicks";
const DEFAULT_HINT = "Radius for the next circle. Circles already placed keep their size.";

// Keep pointer and keyboard events off the map and window listeners behind the field.
const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();

export default function RadiusInlineField({
  value,
  unit,
  onChange,
  onEscape,
  commitOnEnter = false,
  groupLabel = DEFAULT_GROUP_LABEL,
  hint = DEFAULT_HINT,
  className,
}: Props) {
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

  // Commit mode: report the shown text/unit once, if valid and not the current radius.
  const commit = () => {
    const r = parseRadiusInput(text, shownUnit);
    if (!r.ok) return;
    if (r.value === value && shownUnit === unit) return;
    report(text, shownUnit);
  };

  return (
    <div
      className={className ? `map-radius-inline ${className}` : "map-radius-inline"}
      role="group"
      aria-label={groupLabel}
      title={hint}
      onPointerDown={stop}
      onClick={stop}
      onDoubleClick={stop}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Escape") onEscape?.();
        else if (commitOnEnter && e.key === "Enter") commit();
      }}
      onBlur={
        commitOnEnter
          ? (e) => {
              // Focus moving between the number and the unit stays inside: no commit.
              if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
              commit();
            }
          : undefined
      }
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
          if (!commitOnEnter) report(e.target.value, shownUnit);
        }}
      />
      <select
        className="ds-select"
        aria-label="Unit"
        value={shownUnit}
        onChange={(e) => {
          const next = e.target.value as RadiusUnit;
          setShownUnit(next);
          if (!commitOnEnter) report(text, next);
        }}
      >
        <option value="m">m</option>
        <option value="km">km</option>
      </select>
    </div>
  );
}
