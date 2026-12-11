/**
 * v1.7 Phase 41 (PANEL-V17-01): Pure presentational LayersLegendPanel component.
 *
 * PANEL-V17-01 lock: This component has NO internal store subscriptions.
 * It is driven entirely by props. The caller (MapChartRenderer in Plan 41-02) reads
 * the store via the legendKey primitive selector and passes the derived
 * ResolvedLegendLayer[] array as a prop.
 *
 * Props contract:
 *   layers         — array of { layer: DashboardLayerDto; visible: boolean }
 *   corner         — one of LEGEND_PANEL_CORNERS (drives corner modifier class)
 *   collapsed      — boolean; collapse state is session-only, owned by the consumer
 *   onToggleCollapse — callback fired on header click (no internal useState)
 *
 * Per-render-mode rendering:
 *   raster / heatmap / contour  → header row + render-mode chip only; no break rows
 *   classbreak (configured)     → header row + N break-rows (swatch + label/value)
 *   classbreak (empty cb_config) → header row + italic hint "No breaks configured"
 *
 * <other> value is rendered verbatim (no titlecasing) per Phase 39 spec lock.
 * Label fallback: if break.label is empty/undefined, shows String(break.value).
 *
 * Phase 118 (ZLGND-V123-01/02/03/06/07): a THIRD per-layer visual state — zoom-inactive —
 * distinct from `hidden` (eye-off) and `--stale` (dv not materialized). The three are
 * mutually exclusive by JS PRECEDENCE, computed once per layer (`showZoomInactive`),
 * NOT by CSS cascade/source order:
 *   hidden (operator chose it)  >  stale (dv cannot render)  >  zoom-inactive (map zoom)
 * A layer with no configured range, or a configured range but unknown live zoom
 * (`zoomActive === undefined`), renders EXACTLY as before this phase — zero new markup.
 * The configured-range chip (reused `.layers-legend-panel-mode-chip`) renders independently
 * whenever the range is known AND the zoom is known, regardless of active/inactive.
 *
 * Phase 160 (ZOOM-V24-01): optional `onZoomToLayer` adds a last-in-row "Zoom to layer" icon
 * button reusing the eye button's class (no new CSS).
 */

import type { LegendPanelCorner } from "../lib/legendPanelConfig";
import { coalesceCbConfig, isCbConfigConfigured, type CbBreak } from "../lib/cbConfig";
import { normalizeAARRGGBB } from "../lib/colorHex";
import { useId, useState } from "react";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { faEye, faEyeSlash, faChevronDown, faChevronRight, faExpand } from "@fortawesome/free-solid-svg-icons";

// ─── Exported types ───────────────────────────────────────────────────────────

// Phase 42 (Plan 42-01): ResolvedLegendLayer lifted to lib/resolveLegendLayers.ts
// (2nd-consumer extraction per Phase 40 precedent). Back-compat re-export below
// keeps LayersLegendPanel.spec.tsx:6 and MapChartRenderer.tsx:90 working unchanged.
// Both the local import AND the re-export are required — the re-export alone does NOT
// bring the name into local scope for use in LayersLegendPanelProps (per Phase 30 note).
import type { DvLayerStatus, ResolvedLegendLayer } from "../lib/resolveLegendLayers";
import type { DynamicViewReason } from "../store/dynamicViewStore";
export type { DvLayerStatus, ResolvedLegendLayer } from "../lib/resolveLegendLayers";

export type LayersLegendPanelProps = {
  layers: ResolvedLegendLayer[];
  corner: LegendPanelCorner;
  collapsed: boolean;
  onToggleCollapse: () => void;
  /**
   * Phase 42 (Plan 42-01): when false, header renders the "Layers" label only —
   * no chevron icon, no onClick on the header div, no role/aria-expanded/aria-controls,
   * no pointer cursor, and the body ALWAYS renders regardless of `collapsed`.
   * Default `true` preserves Phase 41 in-map overlay behavior.
   * Phase 42 LegendRenderer (Plan 42-02) passes `false` to render a non-collapsible
   * panel inside a dashboard grid cell.
   */
  showChevron?: boolean;
  /**
   * When provided, each layer row renders an eye toggle that flips the layer's
   * visibility on the map. The panel stays presentational (no store import) — the
   * caller owns persistence via the callback. `nextVisible` is the desired state
   * after the click (the inverse of the entry's current `visible`). When omitted,
   * no eye button renders (read-only legend, preserves any caller that wants that).
   */
  onToggleVisible?: (layerId: number, nextVisible: boolean) => void;
  /**
   * Phase 160 (ZOOM-V24-01): when provided, each layer row ends with a "Zoom to layer"
   * button (faExpand). The panel stays presentational: the caller asks the server for
   * the layer's extent and fits the map. Disabled while a dv layer is not materialized
   * (nothing to measure). Omitted by the standalone Legend widget (no map to move).
   */
  onZoomToLayer?: (layerId: number) => void;
};

// ─── Internal helpers ─────────────────────────────────────────────────────────

/**
 * Convert 8-char AARRGGBB to CSS rgba() string for swatch background.
 * Uses normalizeAARRGGBB to handle legacy 6-char values + case normalization.
 */
function aarrggbbToCssColor(aarrggbb: string): string {
  const norm = normalizeAARRGGBB(aarrggbb, "FF000000");
  const a = parseInt(norm.slice(0, 2), 16) / 255;
  const r = parseInt(norm.slice(2, 4), 16);
  const g = parseInt(norm.slice(4, 6), 16);
  const b = parseInt(norm.slice(6, 8), 16);
  return `rgba(${r},${g},${b},${a.toFixed(2)})`;
}

/**
 * Determine display text for a classbreak row.
 *
 * Precedence:
 *   1. brk.label — explicit operator-set legend label (always wins when non-empty).
 *   1b. <other> sink bucket — render the keyword verbatim regardless of valsType
 *       (numeric <other> carries min/max = 0, which would otherwise read as "0 – 0").
 *   2. Numeric breaks — render the bucket boundaries. Kinetica CB_VALS semantics are
 *      `lo:hi` (lo INCLUSIVE, hi EXCLUSIVE) per cbConfig.ts:27-33. The form allows
 *      either bound to be empty (open-ended bucket — typical for the first/last row):
 *        - both defined  → "min – max"   (en-dash range)
 *        - only min      → "≥ min"       (open-upper — min is inclusive)
 *        - only max      → "< max"       (open-lower — max is exclusive)
 *      The `value` field is unused for numeric breaks (defaults to 0); rendering
 *      String(value) for open-ended buckets was the pre-fix bug that produced
 *      "0" rows for the first and last break.
 *   3. Categorical break — render brk.value verbatim, preserving "<other>" sink
 *      keyword without titlecasing.
 */
function breakDisplayText(brk: CbBreak): string {
  if (brk.label && brk.label.length > 0) return brk.label;
  // <other> sink bucket — render the keyword verbatim regardless of valsType.
  // Numeric <other> rows carry min/max = 0 (createDefaultBreak default), which would
  // otherwise fall through to the "0 – 0" range branch below (v1.14 Phase 70 follow-up).
  if (brk.value === "<other>") return "<other>";
  const hasMin = typeof brk.min === "number";
  const hasMax = typeof brk.max === "number";
  if (hasMin && hasMax) {
    return `${formatRangeBound(brk.min as number)} – ${formatRangeBound(brk.max as number)}`;
  }
  if (hasMin) {
    return `≥ ${formatRangeBound(brk.min as number)}`;
  }
  if (hasMax) {
    return `< ${formatRangeBound(brk.max as number)}`;
  }
  // Categorical break (or malformed numeric with neither bound): render value verbatim.
  return String(brk.value);
}

/**
 * Format a single numeric range bound for the legend. Integers stay integer-formatted;
 * floats trim to at most 3 decimals (strips trailing zeros). Keeps legend readable
 * when auto-suggest produces high-precision boundaries like 1108667.34375.
 */
function formatRangeBound(n: number): string {
  if (Number.isInteger(n)) return String(n);
  // Round to 3 decimals, then trim trailing zeros (e.g. 1.20000 → "1.2")
  return n.toFixed(3).replace(/\.?0+$/, "");
}

/**
 * Phase 118 (ZLGND-V123-03): render a layer's CONFIGURED zoom range for the legend chip.
 * Both wire bounds are INCLUSIVE (see lib/zoomRangeBounds.ts), so an open bound reads
 * ≥ / ≤ — deliberately NOT breakDisplayText's `<`, whose upper bound is exclusive.
 * Callers only invoke this when at least one bound is defined.
 */
function zoomRangeChipText(range: { minZoom?: number; maxZoom?: number }): string {
  const { minZoom, maxZoom } = range;
  if (minZoom !== undefined && maxZoom !== undefined) return `zoom ${minZoom}–${maxZoom}`;
  if (minZoom !== undefined) return `zoom ≥ ${minZoom}`;
  return `zoom ≤ ${maxZoom}`;
}

/**
 * Phase 44 follow-up: map dv-materialization status → inline legend-badge label.
 * Returns null for "materialized" (no badge — the normal case).
 * Operator-facing copy locked here so screen reader + visual stay in sync.
 */
function dvStatusBadgeLabel(status: DvLayerStatus, reason?: DynamicViewReason): string | null {
  switch (status) {
    case "materialized":   return null;
    case "pending":        return "Materializing…";
    case "over_threshold": return reason === "no_filter" ? "No filter applied" : "Over threshold";
    case "error":          return "Error";
    case "absent":         return "Not materialized";
  }
}

// ─── Component ────────────────────────────────────────────────────────────────

/**
 * Pure presentational in-map legend overlay.
 * PANEL-V17-01: NO Zustand store imports — props-only, no side effects.
 */
export function LayersLegendPanel({
  layers,
  corner,
  collapsed,
  onToggleCollapse,
  showChevron = true,
  onToggleVisible,
  onZoomToLayer,
}: LayersLegendPanelProps): JSX.Element {
  const bodyId = useId();
  const rootClass = `layers-legend-panel layers-legend-panel--${corner}`;

  // Session-only per-layer collapse for classbreak legend rows. Default = expanded
  // (rows visible) to preserve existing behavior; users click the chevron next to
  // a layer name to fold/unfold that layer's break list. State is intentionally
  // internal (purely ephemeral UI) — mirrors the panel-level collapse contract
  // which lives in the consumer, but per-layer fold is not worth lifting.
  const [collapsedLayerIds, setCollapsedLayerIds] = useState<Set<number>>(new Set());
  const toggleLayerCollapsed = (id: number) => {
    setCollapsedLayerIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <div className={rootClass} role="region" aria-label="Map layer legend">
      {/* Header — click target is the entire header div for usability */}
      <div
        className="layers-legend-panel-header"
        onClick={showChevron ? onToggleCollapse : undefined}
        style={{ cursor: showChevron ? "pointer" : "default" }}
      >
        {showChevron && (
          <button
            type="button"
            aria-expanded={!collapsed}
            aria-controls={bodyId}
            onClick={(e) => {
              // Prevent double-fire with the parent div onClick
              e.stopPropagation();
              onToggleCollapse();
            }}
            style={{ background: "none", border: "none", padding: 0, cursor: "pointer", color: "inherit" }}
          >
            {collapsed ? "▸" : "▾"}
          </button>
        )}
        <span>Layers</span>
      </div>

      {/* Body — rendered when not collapsed; when showChevron=false, always rendered (PANEL-V17-06: session-only collapse) */}
      {(!showChevron || !collapsed) && (
        <div className="layers-legend-panel-body" id={bodyId}>
          {layers.length === 0 ? (
            <div className="layers-legend-panel-empty">
              No layers configured on this widget.
            </div>
          ) : (
            layers.map(({ layer, visible, dvStatus, dvReason, filterSummary, zoomRange, zoomActive, h3Label, boundaryLabel }) => {
              const renderMode =
                ((layer.config as { renderMode?: string })?.renderMode) ?? "raster";
              const cb = coalesceCbConfig(layer.cb_config);
              // Phase 166: an h3 layer's runtime classes render exactly like class breaks.
              const isH3 = renderMode === "h3";
              // Phase 167: a boundaries layer with a points table also shows runtime classes; an
              // outlines-only one (empty label) shows just its name.
              const isBnd = renderMode === "boundary" && !!boundaryLabel;
              const isCb = renderMode === "classbreak" || isH3 || isBnd;
              const cbConfigured = isCb && isCbConfigConfigured(cb);

              // Defensive name resolution: DashboardLayerDto has no top-level name field;
              // fall through to config.name (some integrations store it there) then to Layer ID.
              const layerName =
                (layer as unknown as { name?: string }).name ??
                (layer.config as { name?: string })?.name ??
                `Layer ${layer.id}`;

              const isLayerCollapsed = collapsedLayerIds.has(layer.id);
              const breaksFoldable = isCb && cbConfigured;
              const breaksBodyId = `${bodyId}-layer-${layer.id}-breaks`;

              // Phase 44 follow-up: dv-status surfacing
              // - badgeLabel non-null → render the inline status pill
              // - stale = TRUE for any non-materialized dv state → dim the row + disable the eye
              //   (toggling visibility on a layer that can't render is meaningless)
              // Pending is included in "stale" — even though it's transient, the layer is not on
              // the map right now and dimming reads as "not currently displayed."
              const badgeLabel = dvStatus ? dvStatusBadgeLabel(dvStatus, dvReason) : null;
              const stale = dvStatus !== undefined && dvStatus !== "materialized";

              // Phase 118 (ZLGND-V123-01/02) — D1: precedence is computed HERE in JS, not left to
              // the global.css cascade. .hidden and --stale already resolve against each other by
              // source order alone (same specificity, an accident not a design); a third
              // independent boolean modifier would compound that. Mutual exclusion also makes
              // "zoom-inactive must not look like eye-off" true by construction.
              //   hidden (operator chose it)  >  stale (dv cannot render)  >  zoom-inactive
              const showZoomInactive = visible && !stale && zoomActive === false;
              // D2: the chip shows whenever the range is configured AND the live zoom is known —
              // active or not. zoomActive === undefined covers BOTH "no range" (ZLGND-07) and
              // "zoom unavailable" (ZLGND-06) with one condition, so neither needs its own branch.
              const showZoomRangeChip = zoomActive !== undefined && zoomRange !== undefined;

              return (
                <div
                  key={layer.id}
                  className={`layers-legend-panel-layer-block${visible ? "" : " hidden"}${stale ? " layers-legend-panel-layer-block--stale" : ""}${showZoomInactive ? " layers-legend-panel-layer-block--zoom-inactive" : ""}`}
                >
                  {/* Per-layer header: eye toggle (optional) + fold chevron (classbreak only) + name + dv-status badge */}
                  <div className="layers-legend-panel-layer">
                    {onToggleVisible && (
                      <button
                        type="button"
                        className={`layers-legend-panel-eye layers-legend-panel-icon-btn${visible ? "" : " hidden"}`}
                        aria-label={visible ? "Hide layer" : "Show layer"}
                        aria-pressed={!visible}
                        title={
                          stale
                            ? "Layer cannot be displayed — see status badge"
                            : visible ? "Hide layer" : "Show layer"
                        }
                        disabled={stale}
                        onClick={(e) => {
                          // Don't bubble to the header's collapse handler.
                          e.stopPropagation();
                          if (stale) return;
                          onToggleVisible(layer.id, !visible);
                        }}
                      >
                        <FontAwesomeIcon icon={visible ? faEye : faEyeSlash} />
                      </button>
                    )}
                    {breaksFoldable && (
                      <button
                        type="button"
                        className="layers-legend-panel-fold"
                        aria-expanded={!isLayerCollapsed}
                        aria-controls={breaksBodyId}
                        aria-label={isLayerCollapsed ? "Show legend values" : "Hide legend values"}
                        title={isLayerCollapsed ? "Show legend values" : "Hide legend values"}
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleLayerCollapsed(layer.id);
                        }}
                        style={{
                          background: "none",
                          border: "none",
                          padding: 0,
                          marginRight: 4,
                          cursor: "pointer",
                          color: "inherit",
                          fontSize: 10,
                        }}
                      >
                        <FontAwesomeIcon icon={isLayerCollapsed ? faChevronRight : faChevronDown} />
                      </button>
                    )}
                    <span className="layers-legend-panel-layer-name">{layerName}</span>
                    {isH3 && (
                      <span className="layers-legend-panel-mode-chip">
                        {`Hexagons · ${h3Label ?? "Count"}`}
                      </span>
                    )}
                    {isBnd && (
                      <span className="layers-legend-panel-mode-chip">
                        {`Boundaries · ${boundaryLabel}`}
                      </span>
                    )}
                    {showZoomRangeChip && (
                      <span
                        className="layers-legend-panel-mode-chip"
                        title={
                          zoomActive
                            ? "Drawing at the current zoom"
                            : "Not drawing — zoom into this range to show this layer"
                        }
                      >
                        {zoomRangeChipText(zoomRange!)}
                      </span>
                    )}
                    {badgeLabel !== null && (
                      <span
                        className={`layers-legend-panel-dv-badge layers-legend-panel-dv-badge--${dvStatus}`}
                        role="status"
                        title={
                          dvStatus === "over_threshold" && dvReason === "no_filter"
                            ? `Layer is not rendering — ${badgeLabel}: apply a filter or tick Unlimited on the dynamic view`
                            : `Layer is not rendering — ${badgeLabel}`
                        }
                      >
                        {badgeLabel}
                      </span>
                    )}
                    {/* COMM-V118-02 (GAP 6 + GAP 3 legend): per-layer "X of Y filters" indicator.
                        Rendered ONLY when the layer ignores ≥1 active filter (appliedCount < totalCount).
                        Reuses the existing widget-filter-badge class — no invented class names, no raw hex. */}
                    {filterSummary && filterSummary.appliedCount < filterSummary.totalCount && (
                      <span
                        className="widget-filter-badge"
                        role="status"
                        aria-label={`${filterSummary.appliedCount} of ${filterSummary.totalCount} filters applied`}
                      >
                        {filterSummary.appliedCount} of {filterSummary.totalCount} filters
                      </span>
                    )}
                    {/* Phase 160 (ZOOM-V24-01): zoom to this layer's data. LAST in the row so the
                        eye stays the first .layers-legend-panel-eye; works for hidden layers too. */}
                    {onZoomToLayer && (
                      <button
                        type="button"
                        className="layers-legend-panel-eye layers-legend-panel-icon-btn"
                        aria-label="Zoom to layer"
                        title={stale ? "Layer cannot be displayed — see status badge" : "Zoom to layer"}
                        disabled={stale}
                        onClick={(e) => {
                          // Don't bubble to the header's collapse handler.
                          e.stopPropagation();
                          if (stale) return;
                          onZoomToLayer(layer.id);
                        }}
                      >
                        <FontAwesomeIcon icon={faExpand} />
                      </button>
                    )}
                  </div>

                  {/* Classbreak break rows (only when cb_config is configured AND this layer is expanded) */}
                  {breaksFoldable && !isLayerCollapsed && (
                    <div id={breaksBodyId}>
                      {cb.breaks.map((brk, i) => (
                        <div key={i} className="layers-legend-panel-break-row">
                          <span
                            className="layers-legend-panel-swatch"
                            style={{ backgroundColor: aarrggbbToCssColor(brk.color) }}
                            aria-hidden="true"
                          />
                          <span>{breakDisplayText(brk)}</span>
                        </div>
                      ))}
                    </div>
                  )}

                  {/* Empty classbreak hint */}
                  {isCb && !cbConfigured && (
                    <div className="layers-legend-panel-empty">
                      {isH3 ? "Building hexagons…" : isBnd ? "Building boundaries…" : "No breaks configured"}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}
