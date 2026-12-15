/**
 * Phase 158 (RADIUS-V23-05): compact radius field shown next to the draw toolbar while the
 * radius tool is armed. A valid edit changes the radius for the NEXT clicks only (the parent
 * never resizes placed circles); invalid text is flagged (aria-invalid + reason in the title)
 * and not reported. Validation is parseRadiusInput, shared with RadiusPrompt.
 *
 * Phase 161 (EDIT-V24-05): commit mode (`commitOnEnter`) for editing a PLACED circle. Typing
 * and unit changes stay local; one report on Enter or when focus leaves the field, and only if
 * the text is valid and differs from the props (so one commit = one re-filter).
 *
 * Phase 171 (CORR-V26-02): the corridor tool reuses this field as "Width" (`label`). With
 * `onSubmit` it also shows Apply (btn-primary btn-sm) and a Cancel ×; Enter submits when the text
 * is valid. Valid edits still report through onChange first (the renderer previews the buffer).
 */
import { useEffect, useRef, useState } from "react";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { faXmark } from "@fortawesome/free-solid-svg-icons";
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
  /** Phase 171: visible label + input name, and the noun in validation reasons (default "Radius"). */
  label?: string;
  /** Phase 171: Enter (valid text) or the Apply button. When set, Apply and Cancel are shown. */
  onSubmit?: () => void;
  /** Phase 171: the Cancel × button. */
  onCancel?: () => void;
  /** Phase 171: focus the number when the field appears (the corridor width right after the line). */
  autoFocus?: boolean;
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
  label = "Radius",
  onSubmit,
  onCancel,
  autoFocus = false,
}: Props) {
  const noun = label.toLowerCase();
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

  const parsed = parseRadiusInput(text, shownUnit, noun);
  const invalid = !parsed.ok;

  const report = (nextText: string, nextUnit: RadiusUnit) => {
    const r = parseRadiusInput(nextText, nextUnit, noun);
    if (!r.ok) return;
    lastReported.current = { value: r.value, unit: nextUnit };
    onChange({ radiusM: r.radiusM, value: r.value, unit: nextUnit });
  };

  // Commit mode: report the shown text/unit once, if valid and not the current radius.
  const commit = () => {
    const r = parseRadiusInput(text, shownUnit, noun);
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
        else if (onSubmit && e.key === "Enter" && parsed.ok) {
          e.preventDefault();
          onSubmit();
        }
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
        {label}
      </span>
      <input
        type="text"
        inputMode="decimal"
        className="ds-input"
        aria-label={label}
        autoFocus={autoFocus}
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
      {onSubmit && (
        <>
          <button type="button" className="btn-primary btn-sm" disabled={invalid} onClick={() => onSubmit()}>
            Apply
          </button>
          <button type="button" className="map-goto-clear" aria-label="Cancel" title="Cancel" onClick={() => onCancel?.()}>
            <FontAwesomeIcon icon={faXmark} />
          </button>
        </>
      )}
    </div>
  );
}
