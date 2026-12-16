/**
 * Phase 172 (NEAR-V26-01..04): the Nearest column beside the "Nearest" toolbar button.
 *
 * Layer + Show selects, then the N nearest records of that layer to the picked point, closest
 * first: rank, distance and up to two info-popup fields per row. A row click goes to (and rings)
 * that record. "Filter to these" turns the result into a radius filter; when it can't (the layer's
 * table is not a spatial target of this map, or the result is too far apart) a line says why.
 *
 * Same look and event rules as the saved views column (MapSavedViewsPanel): pointer / click / wheel
 * are stopped here so nothing in the column pans the map or picks a new point; Esc closes it.
 */
import type { SyntheticEvent } from "react";
import { NEAREST_LIMITS } from "../../lib/nearest";

export type NearestPanelRow = {
  key: string;
  rank: number;
  distance: string;
  fields: Array<{ label: string; value: string }>;
  /** False when the record has no point to go to. */
  canGo: boolean;
};

export type NearestFilterState =
  | { kind: "ready"; onClick: () => void }
  | { kind: "unavailable"; reason: string }
  | { kind: "applied" };

export type MapNearestPanelProps = {
  layers: Array<{ id: number; name: string }>;
  layerId: number | null;
  onLayer: (id: number) => void;
  limit: number;
  onLimit: (n: number) => void;
  /** A point has been picked. */
  hasPoint: boolean;
  status: "idle" | "loading" | "error" | "ok";
  error?: string;
  rows: NearestPanelRow[];
  activeIndex: number | null;
  onRow: (index: number) => void;
  filter: NearestFilterState;
  onEscape: () => void;
};

const stop = (e: SyntheticEvent) => e.stopPropagation();

export default function MapNearestPanel({
  layers,
  layerId,
  onLayer,
  limit,
  onLimit,
  hasPoint,
  status,
  error,
  rows,
  activeIndex,
  onRow,
  filter,
  onEscape,
}: MapNearestPanelProps) {
  const showRows = status === "ok" && rows.length > 0;
  return (
    <div
      className="map-views-panel map-nearest-panel"
      role="group"
      aria-label="Nearest records"
      onPointerDown={stop}
      onClick={stop}
      onDoubleClick={stop}
      onWheel={stop}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Escape") onEscape();
      }}
    >
      {layers.length === 0 ? (
        <div className="map-views-empty muted">No point or WKT layers on this map.</div>
      ) : (
        <div className="map-nearest-controls">
          <label className="ds-field map-nearest-layer">
            <span className="ds-field-label">Layer</span>
            <select
              className="ds-select"
              aria-label="Layer"
              value={layerId ?? ""}
              onChange={(e) => onLayer(Number(e.target.value))}
            >
              {layers.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.name}
                </option>
              ))}
            </select>
          </label>
          <label className="ds-field">
            <span className="ds-field-label">Show</span>
            <select className="ds-select" aria-label="Show" value={limit} onChange={(e) => onLimit(Number(e.target.value))}>
              {NEAREST_LIMITS.map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>
        </div>
      )}

      {layers.length > 0 && !hasPoint && <div className="map-views-empty muted">Click the map to list the nearest records.</div>}
      {hasPoint && status === "loading" && (
        <div className="map-views-empty muted" role="status">
          Loading…
        </div>
      )}
      {hasPoint && status === "error" && (
        <div className="map-nearest-error" role="alert">
          {error ?? "Couldn't load the nearest records."}
        </div>
      )}
      {hasPoint && status === "ok" && rows.length === 0 && <div className="map-views-empty muted">No records found</div>}

      {showRows && (
        <ol className="map-views-list">
          {rows.map((r, i) => (
            <li key={r.key} className="map-views-row">
              <button
                type="button"
                className={`map-views-go map-nearest-go${activeIndex === i ? " is-active" : ""}`}
                aria-label={`Go to record ${r.rank}`}
                aria-pressed={activeIndex === i}
                disabled={!r.canGo}
                onClick={() => onRow(i)}
              >
                <span className="map-nearest-head">
                  <span className="map-nearest-rank">{r.rank}</span>
                  <span className="map-nearest-dist">{r.distance}</span>
                </span>
                {r.fields.map((f) => (
                  <span key={f.label} className="map-nearest-field">
                    {`${f.label}: ${f.value}`}
                  </span>
                ))}
              </button>
            </li>
          ))}
        </ol>
      )}

      {showRows && (
        <div className="map-views-save">
          {filter.kind === "ready" && (
            <button type="button" className="btn-primary btn-sm" onClick={filter.onClick}>
              Filter to these
            </button>
          )}
          {filter.kind === "unavailable" && <span className="muted">{filter.reason}</span>}
          {filter.kind === "applied" && <span className="muted">Radius filter added</span>}
        </div>
      )}
    </div>
  );
}
