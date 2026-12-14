/**
 * Phase 168 (SVIEW-V25-01/02/03): the saved views column beside the "Saved views" toolbar button.
 *
 * Everyone: click a name to go there. Editors (canEdit): "+ Save current view" (inline name,
 * prefilled "View N"), rename (inline) and delete (inline confirm) per row. Esc on a row's input
 * cancels that edit only; Esc elsewhere in the column closes it (onEscape).
 *
 * Map events: pointer/click/wheel are stopped here so typing or clicking in the column never pans,
 * draws or runs an Info query on the map underneath (same rule as MapMeasurePanel).
 */
import { useState, type SyntheticEvent } from "react";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { faPen, faTrash, faPlus } from "@fortawesome/free-solid-svg-icons";
import { cleanViewName, nextViewName, MAX_SAVED_VIEWS, MAX_VIEW_NAME, type SavedView } from "../../lib/savedViews";

type Props = {
  views: SavedView[];
  canEdit: boolean;
  onGo: (view: SavedView) => void;
  onSave: (name: string) => void;
  onRename: (id: string, name: string) => void;
  onDelete: (id: string) => void;
  onEscape: () => void;
};

const stop = (e: SyntheticEvent) => e.stopPropagation();

type Editing = { kind: "new" } | { kind: "rename"; id: string } | { kind: "delete"; id: string } | null;

export default function MapSavedViewsPanel({ views, canEdit, onGo, onSave, onRename, onDelete, onEscape }: Props) {
  const [editing, setEditing] = useState<Editing>(null);
  const [draft, setDraft] = useState("");
  const atLimit = views.length >= MAX_SAVED_VIEWS;

  const startNew = () => {
    setDraft(nextViewName(views));
    setEditing({ kind: "new" });
  };
  const commit = () => {
    const name = cleanViewName(draft);
    if (!name || !editing) return;
    if (editing.kind === "new") onSave(name);
    else if (editing.kind === "rename") onRename(editing.id, name);
    setEditing(null);
  };
  const inputKeys = (e: React.KeyboardEvent) => {
    e.stopPropagation();
    if (e.key === "Enter") commit();
    if (e.key === "Escape") setEditing(null);
  };

  return (
    <div
      className="map-views-panel"
      role="group"
      aria-label="Saved views"
      onPointerDown={stop}
      onClick={stop}
      onDoubleClick={stop}
      onWheel={stop}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Escape") onEscape();
      }}
    >
      {views.length === 0 && <div className="map-views-empty muted">No saved views yet</div>}
      <ul className="map-views-list">
        {views.map((v) => {
          if (editing?.kind === "rename" && editing.id === v.id) {
            return (
              <li key={v.id} className="map-views-row">
                <input
                  className="ds-input map-views-input"
                  aria-label="View name"
                  value={draft}
                  maxLength={MAX_VIEW_NAME}
                  autoFocus
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={inputKeys}
                />
              </li>
            );
          }
          if (editing?.kind === "delete" && editing.id === v.id) {
            return (
              <li key={v.id} className="map-views-row map-views-confirm">
                <span className="map-views-confirm-text">Delete?</span>
                <button
                  type="button"
                  className="btn-danger btn-sm"
                  aria-label={`Confirm delete ${v.name}`}
                  onClick={() => {
                    setEditing(null);
                    onDelete(v.id);
                  }}
                >
                  Delete
                </button>
                <button type="button" className="ghost-sm" onClick={() => setEditing(null)}>
                  Keep
                </button>
              </li>
            );
          }
          return (
            <li key={v.id} className="map-views-row">
              <button type="button" className="map-views-go" aria-label={`Go to ${v.name}`} title={v.name} onClick={() => onGo(v)}>
                {v.name}
              </button>
              {canEdit && (
                <>
                  <button
                    type="button"
                    className="map-views-icon"
                    aria-label={`Rename ${v.name}`}
                    title="Rename"
                    onClick={() => {
                      setDraft(v.name);
                      setEditing({ kind: "rename", id: v.id });
                    }}
                  >
                    <FontAwesomeIcon icon={faPen} />
                  </button>
                  <button
                    type="button"
                    className="map-views-icon map-views-icon-danger"
                    aria-label={`Delete ${v.name}`}
                    title="Delete"
                    onClick={() => setEditing({ kind: "delete", id: v.id })}
                  >
                    <FontAwesomeIcon icon={faTrash} />
                  </button>
                </>
              )}
            </li>
          );
        })}
      </ul>
      {canEdit && (
        <div className="map-views-save">
          {atLimit ? (
            <span className="muted">{`Limit of ${MAX_SAVED_VIEWS} views reached`}</span>
          ) : editing?.kind === "new" ? (
            <>
              <input
                className="ds-input map-views-input"
                aria-label="New view name"
                value={draft}
                maxLength={MAX_VIEW_NAME}
                autoFocus
                onFocus={(e) => e.currentTarget.select()}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={inputKeys}
              />
              <button type="button" className="btn-primary btn-sm" disabled={!cleanViewName(draft)} onClick={commit}>
                Save
              </button>
            </>
          ) : (
            <button type="button" className="map-views-add" aria-label="Save current view" onClick={startNew}>
              <FontAwesomeIcon icon={faPlus} /> Save current view
            </button>
          )}
        </div>
      )}
    </div>
  );
}
