/**
 * Phase 158 (RADIUS-V23-02/03): "Radius filter" arming popup (renamed in 158-06; ~360px wide,
 * radius and unit on one row).
 *
 * Portalled to <body>: the map sits inside a grid widget whose CSS transform traps
 * position:fixed. Focus goes to the number input via a ref in an effect (not the JSX auto-focus prop:
 * StrictMode's double effect steals it). Validation is parseRadiusInput, the single
 * validator that shares its limits with @kinetica-bi/shared.
 */
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { parseRadiusInput, type RadiusUnit } from "../../lib/radiusShape";

export type RadiusChoice = { radiusM: number; value: number; unit: RadiusUnit };

type Props = {
  open: boolean;
  initialValue: number;
  initialUnit: RadiusUnit;
  onConfirm: (choice: RadiusChoice) => void;
  onCancel: () => void;
};

export default function RadiusPrompt({ open, ...rest }: Props) {
  // Mounted fresh on every open, so the fields seed from the remembered radius each time.
  if (!open) return null;
  return createPortal(<RadiusPromptDialog {...rest} />, document.body);
}

function RadiusPromptDialog({ initialValue, initialUnit, onConfirm, onCancel }: Omit<Props, "open">) {
  const [text, setText] = useState(() => String(initialValue));
  const [unit, setUnit] = useState<RadiusUnit>(initialUnit);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const returnTo = document.activeElement as HTMLElement | null;
    inputRef.current?.focus();
    inputRef.current?.select();
    return () => {
      returnTo?.focus?.();
    };
  }, []);

  const parsed = parseRadiusInput(text, unit);
  const confirm = () => {
    if (!parsed.ok) return;
    onConfirm({ radiusM: parsed.radiusM, value: parsed.value, unit });
  };

  return (
    <div className="modal-overlay" onClick={onCancel}>
      <div
        className="modal-content radius-prompt-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="radius-prompt-title"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.stopPropagation();
            onCancel();
          }
        }}
      >
        <div className="modal-header">
          <div className="modal-title" id="radius-prompt-title">
            Radius filter
          </div>
        </div>
        <div className="modal-body">
          <form
            className="config-panel"
            onSubmit={(e) => {
              e.preventDefault();
              confirm();
            }}
          >
            <div className="ds-field">
              <span className="ds-field-label" id="radius-prompt-label">
                Radius
              </span>
              <div className="radius-prompt-row">
                <input
                  ref={inputRef}
                  type="text"
                  inputMode="decimal"
                  className="ds-input"
                  aria-labelledby="radius-prompt-label"
                  value={text}
                  aria-invalid={!parsed.ok || undefined}
                  onChange={(e) => setText(e.target.value)}
                  onKeyDown={(e) => {
                    // Explicit Enter handling: implicit form submission is not guaranteed
                    // (and preventDefault stops a second, implicit submit).
                    if (e.key === "Enter") {
                      e.preventDefault();
                      confirm();
                    }
                  }}
                />
                <select
                  className="ds-select"
                  aria-label="Unit"
                  value={unit}
                  onChange={(e) => setUnit(e.target.value as RadiusUnit)}
                >
                  <option value="m">m</option>
                  <option value="km">km</option>
                </select>
              </div>
            </div>
            {!parsed.ok && (
              <div className="error" role="alert">
                {parsed.reason}
              </div>
            )}
            <div className="ds-actions">
              <button type="submit" className="btn-primary btn-sm" disabled={!parsed.ok}>
                OK
              </button>
              <button type="button" className="ghost-sm" onClick={onCancel}>
                Cancel
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}
