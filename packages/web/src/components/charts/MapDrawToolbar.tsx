/**
 * Phase 29 (DRAW-V15-01): MapDrawToolbar — React-rendered absolutely-positioned overlay
 * with 7 mutually-exclusive mode buttons (Pan / Info / Bbox / Lasso / Circle / Radius / Edit) and a
 * conditional Trash "Clear all" button.
 *
 * Phase 158 (RADIUS-V23-01/09): "Radius from point" is the 6th button (location-crosshairs icon,
 * 158-06). It shares the drawing buttons' disable rule and targets tooltip; arming it is just onModeChange("radius") — the
 * parent (MapChartRenderer, 158-04) opens the radius popup from that handler.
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
 */
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import {
  faHand,
  faCircleInfo,
  faCropSimple,
  faDrawPolygon,
  faCircle,
  faLocationCrosshairs,
  faPenToSquare,
  faRuler,
  faTrash,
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
  // the bbox/lasso/circle buttons' hover tooltip so the user knows BEFORE drawing whether
  // their shape will actually filter anything. Empty array → action-oriented warning.
  eligibleTargetTableNames: string[];
};

// Bbox/lasso/circle/radius/edit share the no-tables disable rule; pan/info are always enabled.
const DRAWING_MODES = new Set<DrawMode>(["bbox", "lasso", "circle", "radius", "edit"]);

// Render order locked by Phase 29 UI spec Component Inventory.
// `hint` is the hover name: drawing modes append their tables (buildDrawTooltip), Pan/Info use
// it as the whole title (158-06 operator review wording).
const MODE_BUTTONS: Array<{ mode: DrawMode; icon: IconDefinition; label: string; hint: string }> = [
  { mode: "pan",    icon: faHand,               label: "Pan",               hint: "Pan" },
  { mode: "info",   icon: faCircleInfo,         label: "Info",              hint: "Info: click a point to see its details" },
  { mode: "bbox",   icon: faCropSimple,         label: "Draw bounding box", hint: "Bounding box" },
  { mode: "lasso",  icon: faDrawPolygon,        label: "Draw lasso",        hint: "Lasso" },
  { mode: "circle", icon: faCircle,             label: "Draw circle",       hint: "Circle" },
  { mode: "radius", icon: faLocationCrosshairs, label: "Radius from point", hint: "Radius" },
  { mode: "edit",   icon: faPenToSquare,        label: "Edit shapes",       hint: "Edit shapes" },
  // Phase 163: always enabled — measuring filters nothing, so it needs no spatial tables.
  { mode: "measure", icon: faRuler,             label: "Measure",           hint: "Measure distance or area (does not filter)" },
];

/** Edit shapes hover help (161-06): the gestures that are not otherwise discoverable. */
const EDIT_SHAPES_HELP =
  "Edit shapes: drag to move or reshape; Alt-click (Option-click) a lasso point to remove it; Delete removes the selected shape";

/** Hover title: pan/info use the hint; Edit shapes names no tables (it filters nothing itself). */
function titleFor(mode: DrawMode, hint: string, names: string[]): string {
  if (mode === "edit") {
    return names.length === 0 ? `${hint}: no tables configured; add targets in widget config.` : EDIT_SHAPES_HELP;
  }
  return DRAWING_MODES.has(mode) ? buildDrawTooltip(hint, names) : hint;
}

export default function MapDrawToolbar({
  drawMode,
  onModeChange,
  shapesCount,
  onClearAll,
  eligibleTargetTableNames,
}: Props) {
  // Bbox/lasso/circle/radius/edit are disabled when this map has no eligible spatial targets —
  // drawing a shape would silently produce no chip and no materialize (orphan-shape UX).
  // The button stays focusable so the title-attribute tooltip still surfaces on hover.
  const drawingDisabled = eligibleTargetTableNames.length === 0;
  return (
    <div className="map-draw-toolbar" role="toolbar" aria-label="Drawing tools">
      {MODE_BUTTONS.map(({ mode, icon, label, hint }) => {
        const isActive = drawMode === mode;
        const isDrawing = DRAWING_MODES.has(mode);
        const disabled = isDrawing && drawingDisabled;
        return (
          <button
            key={mode}
            type="button"
            className={`map-draw-toolbar-btn${isActive ? " is-active" : ""}`}
            aria-label={label}
            aria-pressed={isActive}
            aria-disabled={disabled || undefined}
            disabled={disabled}
            title={titleFor(mode, hint, eligibleTargetTableNames)}
            onClick={() => {
              // Phase 29 context re-click lock: clicking the already-active mode is a no-op.
              if (isActive) return;
              onModeChange(mode);
            }}
          >
            <FontAwesomeIcon icon={icon} />
          </button>
        );
      })}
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
  );
}
