/**
 * Phase 29 (DRAW-V15-01): MapDrawToolbar — React-rendered absolutely-positioned overlay
 * with 7 mutually-exclusive mode buttons (Pan / Info / Bbox / Lasso / Circle / Radius / Edit) and a
 * conditional Trash "Clear all" button.
 *
 * Phase 158 (RADIUS-V23-01/09): "Radius from point" is the 6th button (location-crosshairs icon,
 * 158-06). It shares the drawing buttons' disable rule and targets tooltip; arming it is just onModeChange("radius") — the
 * parent (MapChartRenderer, 158-04) opens the radius popup from that handler.
 *
 * Phase 171 (CORR-V26-01): "Draw corridor" (road icon) follows Radius in the filter column; arming
 * it is onModeChange("corridor") and the renderer runs the line + width flow.
 *
 * Phase 163: "Measure" is the 8th button (ruler), always enabled; see MapMeasurePanel.
 *
 * Phase 161 (EDIT-V24-01): "Edit shapes" is the 7th button (pen-to-square icon), after Radius and
 * before the trash. Same disable rule as the drawing buttons; it names no tables because it
 * filters nothing by itself. Its title explains the edit gestures (161-06 operator review), or
 * is the no-tables warning when disabled.
 *
 * Anti-pattern lock (Phase 29 context / the project state notes): NEVER subclass ol/control/Control.
 * Root-cause family of GAP-24-01-A / GAP-24-02-A. This is a pure React component;
 * positioning is via CSS, pointer-events: none on container + pointer-events: auto
 * on buttons (V15-P-17 mitigation).
 *
 * Stateless — receives drawMode + shapesCount via props; emits onModeChange + onClearAll.
 * All state lives in MapChartRenderer (Plans 01 + 03).
 *
 * Re-click already-active button = no-op (Phase 29 context operator lock).
 *
 * Spatial filter menu (operator request 2026-12-11): Bbox / Lasso / Circle / Radius are no longer
 * separate toolbar buttons. One "Spatial filter" button (funnel + map-pin badge) arms the tool used
 * last (box first); while any of them is armed, a side column beside it lists the four tools —
 * the same pattern as the Measure panel.
 *
 * Phase 168 (SVIEW-V25-01): "Saved views" (bookmark) below Measure toggles the saved views column
 * (MapSavedViewsPanel). It is not a draw mode, so it never calls onModeChange.
 *
 * Phase 170 (GOTO-V25-01): "Go to coordinates" (crosshairs, after Saved views) toggles the coordinates
 * strip (MapGotoStrip). Not a draw mode, so it never calls onModeChange.
 *
 * Phase 172 (NEAR-V26-01): "Nearest" (arrows-to-dot) right after Info. A mode: while active a map click
 * picks a point and its side column (MapNearestPanel) lists the nearest records. Clicking it again
 * asks for "nearest" again and the renderer leaves the mode, so the button closes its column like the
 * Saved views / Go to coordinates buttons. Disabled (with the reason) when the map has no point or
 * WKT layer to search. Every button below it moved down one row (CSS rows + renderer gotoRow).
 *
 * Phase 169 (SWIPE-V25-01): "Swipe" (last) turns the swipe divider on/off. It is a toggle, not a
 * draw mode — panning, Info and the filter tools keep working — so it never calls onModeChange.
 *
 * Phase 173 (MEXP-V26-01): "Export map" (download icon) is the LAST button, after Swipe. It opens the
 * export dialog for everyone who can see the map (no tables or permission needed), never a draw mode.
 * Review (2026-12-11): Edit shapes and Clear all shapes also live in that column (it stays open while
 * editing); the icon is just the funnel. Toolbar: Pan, Info, Spatial filter, Measure.
 */
import { useEffect, useState } from "react";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import {
  faHand,
  faCircleInfo,
  faCropSimple,
  faDrawPolygon,
  faCircle,
  faLocationCrosshairs,
  faRoad,
  faPenToSquare,
  faRuler,
  faTrash,
  faFilter,
  faBookmark,
  faTableColumns,
  faCrosshairs,
  faArrowsToDot,
  faDownload,
} from "@fortawesome/free-solid-svg-icons";
// Note: faVectorSquare is not in @fortawesome/free-solid-svg-icons at this version.
// Using faCropSimple (rectangular crop/selection) as semantic equivalent for bbox drawing.
import type { IconDefinition } from "@fortawesome/fontawesome-svg-core";
import type { DrawMode } from "../../lib/shapeDraw";
import { buildDrawTooltip } from "../../lib/drawTooltip";

type Props = {
  drawMode: DrawMode;
  onModeChange: (mode: DrawMode) => void;
  shapesCount: number;
  onClearAll: () => void;
  // Eligible spatial-target table names (e.g. ["demo.nyctaxi", "demo.zones"]) — used by
  // the filter buttons' hover tooltip so the user knows BEFORE drawing whether
  // their shape will actually filter anything. Empty array → action-oriented warning.
  eligibleTargetTableNames: string[];
  /** Phase 168: show the "Saved views" button (the map has views, or the user can save one). */
  viewsAvailable?: boolean;
  /** Phase 168: the saved views column is open. */
  viewsOpen?: boolean;
  /** Phase 168: open / close the saved views column (a toggle, not a draw mode). */
  onToggleViews?: () => void;
  /** Phase 170: the Go to coordinates strip is open. */
  gotoOpen?: boolean;
  /** Phase 170: open / close the Go to coordinates strip (shown when provided; not a draw mode). */
  onToggleGoto?: () => void;
  /** Phase 169: show the Swipe button (the map has at least one visible layer). */
  swipeAvailable?: boolean;
  /** Phase 169: swipe is on. */
  swipeOn?: boolean;
  /** Phase 169: turn swipe on / off (a toggle, not a draw mode). */
  onToggleSwipe?: () => void;
  /** Phase 172: how many of the map's visible layers Nearest can search (0 disables the button). */
  nearestLayerCount?: number;
  /** Phase 173: open the Export map dialog (shown when provided; not a draw mode). */
  onExportMap?: () => void;
};

type FilterMode = "bbox" | "lasso" | "circle" | "radius" | "corridor";

/** The spatial filter tools, in side-column order. */
const FILTER_TOOLS: Array<{ mode: FilterMode; icon: IconDefinition; label: string; hint: string }> = [
  { mode: "bbox",   icon: faCropSimple,         label: "Draw bounding box", hint: "Bounding box" },
  { mode: "lasso",  icon: faDrawPolygon,        label: "Draw lasso",        hint: "Lasso" },
  { mode: "circle", icon: faCircle,             label: "Draw circle",       hint: "Circle" },
  { mode: "radius", icon: faLocationCrosshairs, label: "Radius from point", hint: "Radius" },
  // Phase 171 (CORR-V26-01): draw a line, then type the width on each side.
  { mode: "corridor", icon: faRoad,             label: "Draw corridor",     hint: "Corridor" },
];
const FILTER_MODES = new Set<DrawMode>(FILTER_TOOLS.map((t) => t.mode));

/** One of the spatial filter tools is armed. */
export const isFilterMode = (m: DrawMode): m is FilterMode => FILTER_MODES.has(m);

const SIMPLE_BUTTONS: Record<"pan" | "info" | "measure", { icon: IconDefinition; label: string; hint: string }> = {
  pan:     { icon: faHand,       label: "Pan",     hint: "Pan" },
  info:    { icon: faCircleInfo, label: "Info",    hint: "Info: click a point to see its details" },
  // Phase 163: always enabled — measuring filters nothing, so it needs no spatial tables.
  measure: { icon: faRuler,      label: "Measure", hint: "Measure distance or area (does not filter)" },
};

/** Edit shapes hover help (161-06): the gestures that are not otherwise discoverable. */
const EDIT_SHAPES_HELP =
  "Edit shapes: drag to move or reshape; Alt-click (Option-click) a lasso point to remove it; Delete removes the selected shape";

const editTitle = (names: string[]) =>
  names.length === 0 ? "Edit shapes: no tables configured; add targets in widget config." : EDIT_SHAPES_HELP;

export default function MapDrawToolbar({
  drawMode,
  onModeChange,
  shapesCount,
  onClearAll,
  eligibleTargetTableNames,
  viewsAvailable = false,
  viewsOpen = false,
  onToggleViews,
  gotoOpen = false,
  onToggleGoto,
  swipeAvailable = false,
  swipeOn = false,
  onToggleSwipe,
  nearestLayerCount = 0,
  onExportMap,
}: Props) {
  // Filter tools + Edit are disabled when this map has no eligible spatial targets —
  // drawing a shape would silently produce no chip and no materialize (orphan-shape UX).
  // The button stays focusable so the title-attribute tooltip still surfaces on hover.
  const drawingDisabled = eligibleTargetTableNames.length === 0;
  // The column is open while a filter tool OR Edit shapes is armed.
  const filterOn = isFilterMode(drawMode) || drawMode === "edit";

  // The Spatial filter button re-arms the tool used last on this map (box until one is chosen).
  const [lastFilter, setLastFilter] = useState<FilterMode>("bbox");
  useEffect(() => {
    if (isFilterMode(drawMode)) setLastFilter(drawMode);
  }, [drawMode]);

  const simple = (mode: "pan" | "info" | "measure") => {
    const { icon, label, hint } = SIMPLE_BUTTONS[mode];
    const isActive = drawMode === mode;
    return (
      <button
        key={mode}
        type="button"
        className={`map-draw-toolbar-btn${isActive ? " is-active" : ""}`}
        aria-label={label}
        aria-pressed={isActive}
        title={hint}
        onClick={() => {
          // Phase 29 context re-click lock: clicking the already-active mode is a no-op.
          if (!isActive) onModeChange(mode);
        }}
      >
        <FontAwesomeIcon icon={icon} />
      </button>
    );
  };

  const editActive = drawMode === "edit";
  const nearestActive = drawMode === "nearest";
  const nearestDisabled = nearestLayerCount === 0 && !nearestActive;
  return (
    <>
      <div className="map-draw-toolbar" role="toolbar" aria-label="Drawing tools">
        {simple("pan")}
        {simple("info")}
        <button
          type="button"
          className={`map-draw-toolbar-btn${nearestActive ? " is-active" : ""}`}
          aria-label="Nearest"
          aria-pressed={nearestActive}
          aria-expanded={nearestActive}
          aria-disabled={nearestDisabled || undefined}
          disabled={nearestDisabled}
          title={
            nearestDisabled
              ? "Nearest: no point or WKT layers on this map"
              : "Nearest: click the map to list the closest records"
          }
          // Also while active: the renderer toggles the mode off (closes the column).
          onClick={() => onModeChange("nearest")}
        >
          <FontAwesomeIcon icon={faArrowsToDot} />
        </button>
        <button
          type="button"
          className={`map-draw-toolbar-btn${filterOn ? " is-active" : ""}`}
          aria-label="Spatial filter"
          aria-pressed={filterOn}
          aria-expanded={filterOn}
          aria-disabled={drawingDisabled || undefined}
          disabled={drawingDisabled}
          title={buildDrawTooltip("Spatial", eligibleTargetTableNames)}
          onClick={() => {
            if (!filterOn) onModeChange(lastFilter);
          }}
        >
          <FontAwesomeIcon icon={faFilter} />
        </button>
        {simple("measure")}
        {viewsAvailable && (
          <button
            type="button"
            className={`map-draw-toolbar-btn${viewsOpen ? " is-active" : ""}`}
            aria-label="Saved views"
            aria-expanded={viewsOpen}
            title="Saved views"
            onClick={() => onToggleViews?.()}
          >
            <FontAwesomeIcon icon={faBookmark} />
          </button>
        )}
        {onToggleGoto && (
          <button
            type="button"
            className={`map-draw-toolbar-btn${gotoOpen ? " is-active" : ""}`}
            aria-label="Go to coordinates"
            aria-expanded={gotoOpen}
            title="Go to coordinates"
            onClick={onToggleGoto}
          >
            <FontAwesomeIcon icon={faCrosshairs} />
          </button>
        )}
        {swipeAvailable && (
          <button
            type="button"
            className={`map-draw-toolbar-btn${swipeOn ? " is-active" : ""}`}
            aria-label="Swipe"
            aria-pressed={swipeOn}
            title="Swipe: compare layers with a divider"
            onClick={() => onToggleSwipe?.()}
          >
            <FontAwesomeIcon icon={faTableColumns} />
          </button>
        )}
        {onExportMap && (
          <button
            type="button"
            className="map-draw-toolbar-btn"
            aria-label="Export map"
            aria-haspopup="dialog"
            title="Export map as PNG or PDF"
            onClick={onExportMap}
          >
            <FontAwesomeIcon icon={faDownload} />
          </button>
        )}
      </div>
      {filterOn && (
        <div className="map-draw-toolbar map-filter-panel" role="group" aria-label="Spatial filter tools">
          {FILTER_TOOLS.map(({ mode, icon, label, hint }) => {
            const isActive = drawMode === mode;
            return (
              <button
                key={mode}
                type="button"
                className={`map-draw-toolbar-btn${isActive ? " is-active" : ""}`}
                aria-label={label}
                aria-pressed={isActive}
                aria-disabled={drawingDisabled || undefined}
                disabled={drawingDisabled}
                title={buildDrawTooltip(hint, eligibleTargetTableNames)}
                onClick={() => {
                  if (!isActive) onModeChange(mode);
                }}
              >
                <FontAwesomeIcon icon={icon} />
              </button>
            );
          })}
          <button
            type="button"
            className={`map-draw-toolbar-btn${editActive ? " is-active" : ""}`}
            aria-label="Edit shapes"
            aria-pressed={editActive}
            aria-disabled={drawingDisabled || undefined}
            disabled={drawingDisabled}
            title={editTitle(eligibleTargetTableNames)}
            onClick={() => {
              if (!editActive) onModeChange("edit");
            }}
          >
            <FontAwesomeIcon icon={faPenToSquare} />
          </button>
          {shapesCount > 0 && (
            <>
              <div className="map-draw-toolbar-divider" aria-hidden="true" />
              <button
                type="button"
                className="map-draw-toolbar-btn map-draw-toolbar-trash"
                aria-label="Clear all shapes"
                onClick={onClearAll}
              >
                <FontAwesomeIcon icon={faTrash} />
              </button>
            </>
          )}
        </div>
      )}
    </>
  );
}
