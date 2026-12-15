/**
 * Phase 170 (GOTO-V25-01/02/03): the "Go to coordinates" strip, attached to its toolbar button in
 * the same 28px strip look as the radius box. Enter or Go goes; a message explains input it can't
 * read; × clears the field and the pin; with a pin down it offers the address search's
 * "Radius filter here" action. Works on every map (no geocoder).
 *
 * Keys and clicks are stopped here so typing never reaches the map's hotkeys or tools.
 */
import { useState, type SyntheticEvent } from "react";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { faXmark } from "@fortawesome/free-solid-svg-icons";
import { parseCoordinates, formatCoordLabel, COORD_HINT } from "../../lib/parseCoordinates";

export type GotoTarget = { lat: number; lon: number; label: string };
export type GotoRadiusAction = { label: string; disabled: boolean; title: string; onClick: () => void };

type Props = {
  /** CSS `top` (the button's toolbar row). */
  top: string;
  pinned: boolean;
  onGo: (t: GotoTarget) => void;
  onClear: () => void;
  onEscape: () => void;
  radiusAction?: GotoRadiusAction;
  /** Phase 172 (NEAR-V26-05): "Nearest here" next to the radius action (same shape). */
  nearestAction?: GotoRadiusAction;
};

const stop = (e: SyntheticEvent) => e.stopPropagation();

export default function MapGotoStrip({ top, pinned, onGo, onClear, onEscape, radiusAction, nearestAction }: Props) {
  const [text, setText] = useState("");
  const [message, setMessage] = useState<string | null>(null);

  const go = () => {
    const r = parseCoordinates(text);
    if (!r) {
      setMessage(COORD_HINT);
      return;
    }
    if (!r.ok) {
      setMessage(r.error);
      return;
    }
    setMessage(null);
    onGo({ lat: r.lat, lon: r.lon, label: formatCoordLabel(r.lat, r.lon) });
  };

  return (
    <div
      className="map-goto-strip"
      role="group"
      aria-label="Go to coordinates"
      style={{ top }}
      onPointerDown={stop}
      onClick={stop}
      onDoubleClick={stop}
      onWheel={stop}
    >
      <div className="map-goto-row">
        <input
          className="ds-input map-goto-input"
          aria-label="Coordinates"
          placeholder="40.7128, -74.0060"
          value={text}
          autoFocus
          spellCheck={false}
          aria-invalid={message ? true : undefined}
          onChange={(e) => {
            setText(e.target.value);
            if (message) setMessage(null);
          }}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Enter") {
              e.preventDefault();
              go();
            }
            if (e.key === "Escape") onEscape();
          }}
        />
        <button type="button" className="btn-primary btn-sm" onClick={go}>
          Go
        </button>
        {(text !== "" || pinned) && (
          <button
            type="button"
            className="map-goto-clear"
            aria-label="Clear"
            title="Clear"
            onClick={() => {
              setText("");
              setMessage(null);
              onClear();
            }}
          >
            <FontAwesomeIcon icon={faXmark} />
          </button>
        )}
        {pinned && radiusAction && (
          <button
            type="button"
            className="ghost-sm map-goto-radius"
            disabled={radiusAction.disabled}
            title={radiusAction.title}
            onClick={radiusAction.onClick}
          >
            {radiusAction.label}
          </button>
        )}
        {pinned && nearestAction && (
          <button
            type="button"
            className="ghost-sm map-goto-radius"
            disabled={nearestAction.disabled}
            title={nearestAction.title}
            onClick={nearestAction.onClick}
          >
            {nearestAction.label}
          </button>
        )}
      </div>
      {message && (
        <div className="map-goto-message" role="status">
          {message}
        </div>
      )}
    </div>
  );
}
