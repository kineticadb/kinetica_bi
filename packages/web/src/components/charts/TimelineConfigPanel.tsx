/**
 * Phase 45 Plan 02 (TIMELINE-V17-03): CustomConfigPanel for the 'timeline' chart type.
 *
 * Mirrors v1.7 Phase 44 DataFilterConfigPanel precedent (base-table picker + N-row builder).
 *
 * Sections (top → bottom):
 *   1. Data Source — base-table picker from props.tables
 *   2. Time column — single-select dropdown, filtered to datetime types via inferDataTypeFromColumn
 *   3. Metrics — N-row builder (max 4): column picker (numeric+safe) + aggregation + color swatch + label
 *   4. Options — maxIntervals / showLegend / showTooltip / colorTheme / dateFormatOverride
 *
 * Color theme default: "Set2" (locked in the phase context 2026-05-29 post-research decisions —
 * Tableau-10 from earlier RESEARCH was not in ColorBrewer; Set2 is 8-color qualitative).
 *
 * NO data fetch. NO Apply/Clear. This is config-only; Plan 45-03 ships the renderer.
 */

import { HexColorText } from "./HexColorText";
import { COUNT_ALL_NOTE, hasAggregateInput, isCountAll } from "../../lib/aggregationLabels";
import { useEffect, useMemo } from "react";
import type { ConfigPanelProps } from "./registry";
import {
  inferDataTypeFromColumn,
  isColumnDrillDownSafe,
} from "../../lib/columnTypes";
import { CB_COLOR_THEMES, getCbColorTheme, themeColorsFor } from "../../lib/cbColorThemes";
import type { TimelineMetric, TimelineAggregation } from "../../lib/timelineBin";
import { DEFAULT_MAX_INTERVALS } from "../../lib/timelineBin";
import { type FormatSpec } from "../../lib/columnFormatter";
import { FormatSpecEditor } from "./FormatSpecEditor";
import { type YAxisScaleMode } from "../../lib/yAxisScale";
import {
  isCustomSelection,
  encodeCustomValue,
  decodeMetricSelection,
  metricSelectValue,
  isOrphanedMetric,
} from "../../lib/customMetricSql";
import { useCustomMetricsStore, selectMetrics } from "../../store/customMetricsStore";
import { FilterSelectionPanel } from "./FilterSelectionPanel";
import type { FilterSelectionConfig } from "../../types/filterSelection";
import { useAuthStore } from "../../store/auth";

export const MAX_METRICS = 4;
export const DEFAULT_COLOR_THEME = "Set2"; // 8-color ColorBrewer qualitative (locked)

export type TimelineConfig = {
  tableId?: number;
  tableRef?: string;          // "schema.name"
  dynamicViewId?: number;     // future-compat; not exposed in picker yet (defer to follow-up)
  timeCol: string;
  groupByColumn?: string;     // Phase 72: optional group-by dimension. Non-empty → single-metric series-split.
  yAxisFormat?: FormatSpec;   // Phase 86: per-widget Y-axis tick formatter override. Absent → bound column default.
  yAxisScale?: YAxisScaleMode; // Phase 101 (YAXIS-V119-01): absent → no axis props (byte-identical)
  metrics: TimelineMetric[];  // length 0..4
  maxIntervals: number;       // default 200
  showLegend: boolean;
  showTooltip: boolean;
  vertical: boolean;          // true → render with the bucket axis vertical (Recharts layout="vertical")
  playerControls?: boolean;   // Phase 174 (TPLAY-V26-01): show the player row; absent/false → OFF (unchanged)
  colorTheme: string;         // ColorBrewer scheme id; default "Set2"
  dateFormatOverride: string; // "" → "auto" smart format
  customWhere?: string;       // Phase 98 (VIZSQL-V119-01): raw SQL predicate ANDed into the query; absent → byte-identical
  filterSelection?: FilterSelectionConfig; // Phase 109.1 (FSCOPE-V120-04): per-viz filter scope; absent → accept-all.
};

const AGGREGATIONS: { value: TimelineAggregation; label: string }[] = [
  { value: "SUM",            label: "SUM" },
  { value: "AVG",            label: "AVG" },
  { value: "MIN",            label: "MIN" },
  { value: "MAX",            label: "MAX" },
  { value: "COUNT",          label: "COUNT" },
  { value: "COUNT_DISTINCT", label: "COUNT_DISTINCT" },
  { value: "COUNT_ALL",      label: "COUNT(*)" },
  { value: "STDDEV",         label: "STDDEV" },
  { value: "VARIANCE",       label: "VARIANCE" },
];

// AARRGGBB ("FF66C2A5") → "#66C2A5" for HTML color input + Recharts stroke.
function toCssColor(aarrggbb: string): string {
  // Defensive: accept already-hex inputs verbatim.
  if (aarrggbb.startsWith("#")) return aarrggbb;
  const hex = aarrggbb.length === 8 ? aarrggbb.slice(2) : aarrggbb;
  return "#" + hex.toLowerCase();
}

// "#66C2A5" → "FF66C2A5" (canonical AARRGGBB storage).
function toAarrggbb(css: string): string {
  const hex = css.replace(/^#/, "").toUpperCase();
  if (hex.length === 8) return hex;
  if (hex.length === 6) return "FF" + hex;
  return "FF66C2A5"; // safe Set2[0] fallback
}

export default function TimelineConfigPanel({
  config,
  onChange,
  tables,
  isValid,
  widgets,
  widgetId,
}: ConfigPanelProps): JSX.Element {
  const cfg = config as Partial<TimelineConfig>;
  const tableId = cfg.tableId;
  const dynamicViewId = cfg.dynamicViewId;
  const dvFilterScopeDisabled = useAuthStore((s) => s.dvFilterScopeDisabled);
  const allTables = tables ?? [];
  const timeCol = cfg.timeCol ?? "";
  const groupByColumn = cfg.groupByColumn ?? "";
  const grouped = groupByColumn !== "";
  const yAxisFormat = cfg.yAxisFormat ?? null;
  const yAxisScale = cfg.yAxisScale;
  const metrics = cfg.metrics ?? [];
  const maxIntervals = cfg.maxIntervals ?? DEFAULT_MAX_INTERVALS;
  const showLegend = cfg.showLegend ?? true;
  const showTooltip = cfg.showTooltip ?? true;
  const vertical = cfg.vertical ?? false;
  const playerControls = cfg.playerControls === true;
  const colorTheme = cfg.colorTheme ?? DEFAULT_COLOR_THEME;
  const dateFormatOverride = cfg.dateFormatOverride ?? "";
  const customWhere = cfg.customWhere ?? "";

  // Resolve selected table
  const selectedTable = useMemo(
    () => (tableId !== undefined ? allTables.find((t) => t.id === tableId) : undefined),
    [tableId, allTables],
  );
  const columns: Record<string, string> = selectedTable?.columns ?? {};

  // Datetime columns for time-col picker (inferDataTypeFromColumn-based per the phase context 2026-05-29 lock).
  const timeColumns = useMemo(
    () =>
      Object.keys(columns).filter(
        (name) => inferDataTypeFromColumn(name, columns) === "datetime",
      ),
    [columns],
  );

  // Numeric + drilldown-safe columns for metric pickers.
  const metricColumns = useMemo(
    () =>
      Object.entries(columns)
        .filter(
          ([name, type]) =>
            inferDataTypeFromColumn(name, columns) === "number" &&
            isColumnDrillDownSafe(type),
        )
        .map(([name]) => name),
    [columns],
  );

  // Phase 72: group-eligible dimensions (drilldown-safe; excludes the selected timeCol).
  // Mirrors ChartConfigPanel's `isColumnDrillDownSafe` group-by eligibility precedent.
  const groupByColumns = useMemo(
    () =>
      Object.entries(columns)
        .filter(([name, type]) => name !== timeCol && isColumnDrillDownSafe(type))
        .map(([name]) => name),
    [columns, timeCol],
  );

  // Phase 100 (METRIC-V119-01/03): subscribe to configVersion so metric rows re-render on edits.
  const customMetricsConfigVersion = useCustomMetricsStore((s) => s.configVersion);
  void customMetricsConfigVersion; // reactive via subscription

  // Load custom metrics for the current table on mount / table change.
  useEffect(() => {
    if (tableId !== undefined) {
      useCustomMetricsStore.getState().loadConfig(tableId).catch(() => {});
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tableId]);

  // Phase 100: custom metrics for the current table (always independent of numeric-only filter).
  const customMetrics = tableId !== undefined ? selectMetrics(tableId) : [];

  // Form validity:
  //  - ungrouped: tableId + timeCol + 1..MAX_METRICS, each metric complete.
  //    Phase 100: a row with a custom metric (isCustomSelection) counts as complete.
  //  - grouped: tableId + timeCol + a complete metrics[0] (metrics[1..] ignored).
  const formValid = useMemo(() => {
    if (tableId === undefined || timeCol === "") return false;
    if (grouped) {
      const m0 = metrics[0];
      if (m0 === undefined) return false;
      return isCustomSelection(m0.metricId) || hasAggregateInput(m0.aggregation, m0.column);
    }
    return (
      metrics.length >= 1 &&
      metrics.length <= MAX_METRICS &&
      metrics.every((m) => isCustomSelection(m.metricId) || hasAggregateInput(m.aggregation, m.column))
    );
  }, [tableId, timeCol, grouped, metrics]);

  useEffect(() => {
    isValid?.(formValid);
  }, [formValid, isValid]);

  // Theme palette (size = current metrics count, min 1)
  const themePalette = useMemo(() => {
    const t = getCbColorTheme(colorTheme) ?? getCbColorTheme(DEFAULT_COLOR_THEME);
    if (!t) return [];
    return themeColorsFor(t, Math.max(1, metrics.length || 1));
  }, [colorTheme, metrics.length]);

  // The palette's DISTINCT colors, for the grouped-mode preview swatch strip. Sized to
  // the theme's largest defined count (capped at 8) so the preview shows real, non-repeated
  // colors — the renderer cycles these across the actual group values at draw time.
  const palettePreview = useMemo(() => {
    const t = getCbColorTheme(colorTheme) ?? getCbColorTheme(DEFAULT_COLOR_THEME);
    if (!t) return [];
    const maxN = Math.max(...Object.keys(t.byCount).map(Number));
    return themeColorsFor(t, Math.min(8, maxN));
  }, [colorTheme]);

  // ----- Handlers -----

  const patch = (partial: Partial<TimelineConfig>) => {
    onChange({ ...(config as Record<string, unknown>), ...partial });
  };

  const handleTableChange = (newValue: string) => {
    if (newValue === "") {
      patch({ tableId: undefined, tableRef: undefined, timeCol: "", groupByColumn: "", metrics: [] });
      return;
    }
    const newTable = allTables.find((t) => `${t.schema}.${t.name}` === newValue);
    if (!newTable) return;
    // Old timeCol / groupByColumn / metrics may not exist on the new schema — clear all.
    patch({
      tableId: newTable.id,
      tableRef: `${newTable.schema}.${newTable.name}`,
      timeCol: "",
      groupByColumn: "",
      metrics: [],
    });
  };

  const handleTimeColChange = (newCol: string) =>
    // If the new time column equals the current group-by, clear the group-by
    // (a column can't be both the time axis and the series split).
    patch({ timeCol: newCol, ...(newCol === groupByColumn ? { groupByColumn: "" } : {}) });

  // Phase 72: toggle the group-by dimension. NON-DESTRUCTIVE — never mutates the metrics
  // array on enable (metrics[1..] stay in config so clearing restores the multi-metric
  // builder). Only seeds metrics[0] when enabling with zero metrics so a single row renders.
  const handleGroupByChange = (newCol: string) => {
    if (newCol !== "" && metrics.length === 0) {
      const palette = themePalette.length > 0
        ? themePalette
        : themeColorsFor(getCbColorTheme(DEFAULT_COLOR_THEME)!, 1);
      const seedColor = palette[0] ?? "FF66C2A5";
      patch({
        groupByColumn: newCol,
        metrics: [{ column: "", aggregation: "SUM", color: seedColor, label: "" }],
      });
      return;
    }
    patch({ groupByColumn: newCol });
  };

  const handleAddMetric = () => {
    if (metrics.length >= MAX_METRICS) return;
    const palette = themePalette.length > 0
      ? themePalette
      : themeColorsFor(getCbColorTheme(DEFAULT_COLOR_THEME)!, metrics.length + 1);
    const nextColor = palette[metrics.length % palette.length] ?? "FF66C2A5";
    const newMetric: TimelineMetric = {
      column: "",
      aggregation: "SUM",
      color: nextColor,
      label: "",
    };
    patch({ metrics: [...metrics, newMetric] });
  };

  const handleRemoveMetric = (idx: number) =>
    patch({ metrics: metrics.filter((_, i) => i !== idx) });

  const updateMetric = (idx: number, partial: Partial<TimelineMetric>) => {
    const next = [...metrics];
    next[idx] = { ...next[idx], ...partial };
    patch({ metrics: next });
  };

  // Re-color all existing metrics from the newly-picked theme palette
  const handleThemeChange = (newTheme: string) => {
    const t = getCbColorTheme(newTheme);
    if (!t) {
      patch({ colorTheme: newTheme });
      return;
    }
    const palette = themeColorsFor(t, Math.max(1, metrics.length));
    const recolored = metrics.map((m, i) => ({
      ...m,
      color: palette[i % palette.length] ?? m.color,
    }));
    patch({ colorTheme: newTheme, metrics: recolored });
  };

  // ----- Render -----

  const baseTableValue = selectedTable ? `${selectedTable.schema}.${selectedTable.name}` : "";
  const qualitativeThemes = CB_COLOR_THEMES.filter((t) => t.group === "Qualitative");

  return (
    <div className="config-group" role="group" aria-labelledby="timeline-config-label">
      <label id="timeline-config-label" className="config-group-label">
        TIMELINE CONFIG
      </label>

      {/* Data Source */}
      <div className="ds-field">
        <span className="ds-field-label">Base table</span>
        <select
          className="ds-select"
          aria-label="Base table"
          value={baseTableValue}
          onChange={(e) => handleTableChange(e.target.value)}
        >
          <option value="">Select a base table...</option>
          {allTables.map((t) => {
            const full = `${t.schema}.${t.name}`;
            return <option key={t.id} value={full}>{full}</option>;
          })}
        </select>
      </div>

      {tableId === undefined ? (
        <div className="config-hint">Pick a base table first.</div>
      ) : (
        <>
          {/* Time column */}
          <div className="ds-field">
            <span className="ds-field-label">Time column (X-axis)</span>
            <select
              className="ds-select"
              aria-label="Time column"
              value={timeCol}
              onChange={(e) => handleTimeColChange(e.target.value)}
            >
              <option value="">Pick a datetime column...</option>
              {timeColumns.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
            {timeColumns.length === 0 && (
              <div className="config-hint">
                No datetime columns on this table. Pick a different table.
              </div>
            )}
          </div>

          {/* Group By (optional) — Phase 72. Selecting a dimension collapses the
              chart to a single metric split into one series per group value;
              "None" restores the 1-4 multi-metric builder. */}
          <div className="ds-field">
            <span className="ds-field-label">Group By (optional)</span>
            <select
              className="ds-select"
              aria-label="Group by"
              value={groupByColumn}
              onChange={(e) => handleGroupByChange(e.target.value)}
            >
              <option value="">None</option>
              {groupByColumns.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          </div>

          {/* Color theme — placed above Metrics so re-picking a theme visibly
              recolors each metric's swatch below. When grouped, this palette is the
              ONLY color control: series colors cycle it (the per-metric swatch is hidden). */}
          <div className="ds-field">
            <span className="ds-field-label">{grouped ? "Color palette" : "Color theme"}</span>
            <select
              className="ds-select"
              aria-label="Color theme"
              value={colorTheme}
              onChange={(e) => handleThemeChange(e.target.value)}
            >
              {qualitativeThemes.map((t) => (
                <option key={t.id} value={t.id}>{t.label}</option>
              ))}
            </select>
            {/* Phase 72 follow-up: when grouped, preview the palette + clarify it drives
                series colors (cycling/repeating once groups exceed the palette length). */}
            {grouped && (
              <>
                <div
                  className="timeline-palette-preview"
                  aria-label="Color palette preview"
                  style={{ display: "flex", gap: 3, marginTop: 6 }}
                >
                  {palettePreview.map((c, i) => (
                    <span
                      key={`${c}_${i}`}
                      title={c}
                      style={{
                        width: 16,
                        height: 16,
                        borderRadius: 3,
                        backgroundColor: toCssColor(c),
                        display: "inline-block",
                      }}
                    />
                  ))}
                </div>
                <div className="config-hint" style={{ marginTop: 4 }}>
                  One color per group, cycling this palette. Groups beyond {palettePreview.length} reuse colors.
                </div>
              </>
            )}
          </div>

          {/* Metrics — when grouped, a single metric is split into one series per
              group value (multi-metric is mutually exclusive with group-by). */}
          <div className="config-group-label" style={{ marginTop: 16 }}>
            {grouped ? `METRIC (grouped by ${groupByColumn})` : `METRICS (max ${MAX_METRICS})`}
          </div>

          {metrics.length === 0 && (
            <div className="config-hint">
              No metrics. Click &quot;Add metric&quot; below to add up to {MAX_METRICS} lines.
            </div>
          )}

          {(grouped ? metrics.slice(0, 1) : metrics).map((m, idx) => {
            const columnMissing = m.column !== "" && columns[m.column] === undefined;
            return (
              <div
                key={idx}
                className="timeline-metric-row"
                data-testid={`timeline-metric-row-${idx}`}
                style={{ display: "flex", gap: 8, marginBottom: 8, alignItems: "center", flexWrap: "wrap" }}
              >
                {/* Phase 100: custom-metric-aware metric column picker. */}
                <select
                  className="ds-select"
                  aria-label={`Metric ${idx + 1} column`}
                  value={metricSelectValue(m.metricId, m.column)}
                  onChange={(e) => {
                    const sel = decodeMetricSelection(e.target.value);
                    if (sel.kind === "custom") {
                      updateMetric(idx, { metricId: sel.metricId, column: "" });
                    } else {
                      updateMetric(idx, { metricId: undefined, column: sel.column });
                    }
                  }}
                >
                  <option value="">Pick a column...</option>
                  {metricColumns.map((c) => <option key={c} value={c}>{c}</option>)}
                  <optgroup label="Custom metrics">
                    {isOrphanedMetric(m.metricId, cfg.tableId) && (
                      <option value={encodeCustomValue(m.metricId!)}>(deleted metric)</option>
                    )}
                    {customMetrics.map((cm) => (
                      <option key={cm.id} value={encodeCustomValue(cm.id)}>{cm.label}</option>
                    ))}
                  </optgroup>
                </select>

                {/* Aggregation: hidden per-row when that row has a custom metric selected. */}
                {!isCustomSelection(m.metricId) && (
                <select
                  className="ds-select"
                  aria-label={`Metric ${idx + 1} aggregation`}
                  value={m.aggregation}
                  onChange={(e) => updateMetric(idx, { aggregation: e.target.value as TimelineAggregation })}
                  disabled={columnMissing}
                >
                  {AGGREGATIONS.map((a) => <option key={a.value} value={a.value}>{a.label}</option>)}
                </select>
                )}

                {/* Per-metric color swatch — hidden when grouped: series colors come from
                    the Color palette above (the swatch would mislead, looking like the only
                    color control). v1.14 Phase 72 follow-up. */}
                {!grouped && (
                  <input
                    type="color"
                    aria-label={`Metric ${idx + 1} color`}
                    value={toCssColor(m.color)}
                    onChange={(e) => updateMetric(idx, { color: toAarrggbb(e.target.value) })}
                    style={{ width: 40, height: 28, padding: 0, border: "none" }}
                  />
                )}
                {!grouped && (
                  <HexColorText
                    ariaLabel={`Metric ${idx + 1} color (hex)`}
                    value={toCssColor(m.color)}
                    onChange={(hex) => updateMetric(idx, { color: toAarrggbb(hex) })}
                    className="ds-input"
                    style={{ width: 92, flex: "0 0 92px", fontFamily: "monospace" }}
                  />
                )}

                <input
                  type="text"
                  className="ds-input"
                  aria-label={`Metric ${idx + 1} label`}
                  placeholder="Label (optional)"
                  value={m.label ?? ""}
                  onChange={(e) => updateMetric(idx, { label: e.target.value })}
                  style={{ flex: "1 1 120px", minWidth: 120 }}
                />

                {!grouped && (
                  <button
                    type="button"
                    className="ghost-sm ghost-danger"
                    aria-label={`Remove metric ${idx + 1}`}
                    onClick={() => handleRemoveMetric(idx)}
                  >
                    Remove
                  </button>
                )}

                {!isCustomSelection(m.metricId) && isCountAll(m.aggregation) && (
                  <span className="config-hint">{COUNT_ALL_NOTE}</span>
                )}

                {columnMissing && (
                  <span className="config-hint" style={{ color: "var(--danger)" }}>
                    Column &apos;{m.column}&apos; not found on base table
                  </span>
                )}
              </div>
            );
          })}

          {!grouped && (
            <button
              type="button"
              className="ghost-sm"
              aria-label="Add metric"
              onClick={handleAddMetric}
              disabled={metrics.length >= MAX_METRICS}
            >
              + Add metric {metrics.length >= MAX_METRICS && `(max ${MAX_METRICS})`}
            </button>
          )}

          {/* Options */}
          <div className="config-group-label" style={{ marginTop: 16 }}>
            OPTIONS
          </div>

          <div className="ds-field">
            <span className="ds-field-label">Max intervals</span>
            <input
              type="number"
              className="ds-input"
              aria-label="Max intervals"
              min={2}
              max={1000}
              value={maxIntervals}
              onChange={(e) => {
                const n = Number(e.target.value);
                if (Number.isFinite(n) && n >= 2 && n <= 1000) patch({ maxIntervals: n });
              }}
            />
          </div>

          <label className="config-toggle">
            <input
              type="checkbox"
              aria-label="Show legend"
              checked={showLegend}
              onChange={(e) => patch({ showLegend: e.target.checked })}
            />
            <span>Show legend</span>
          </label>

          <label className="config-toggle">
            <input
              type="checkbox"
              aria-label="Show tooltip"
              checked={showTooltip}
              onChange={(e) => patch({ showTooltip: e.target.checked })}
            />
            <span>Show tooltip</span>
          </label>

          <label className="config-toggle">
            <input
              type="checkbox"
              aria-label="Vertical orientation"
              checked={vertical}
              onChange={(e) => patch({ vertical: e.target.checked })}
            />
            <span>Vertical orientation</span>
          </label>

          {/* Phase 174 (TPLAY-V26-01): player row; default OFF. */}
          <label className="config-toggle" title="Adds Play / Pause, Step and Mode / Speed controls. While on, the timeline keeps its full range instead of zooming into its own band.">
            <input
              type="checkbox"
              aria-label="Player controls"
              checked={playerControls}
              onChange={(e) => patch({ playerControls: e.target.checked })}
            />
            <span>Player controls</span>
          </label>

          <div className="ds-field">
            <span className="ds-field-label">Date format override</span>
            <input
              type="text"
              className="ds-input"
              aria-label="Date format override"
              placeholder='"auto" — smart format by interval (leave blank)'
              value={dateFormatOverride}
              onChange={(e) => patch({ dateFormatOverride: e.target.value })}
            />
          </div>

          {/* Y-Axis Format — Phase 86 */}
          <div className="config-group-label" style={{ marginTop: 16 }}>Y-AXIS FORMAT</div>
          <FormatSpecEditor
            spec={yAxisFormat}
            onChange={(s) => patch({ yAxisFormat: s ?? undefined })}
          />
          <div className="config-hint">
            Applied to the Y-axis tick labels only (tooltips + data labels keep their column
            formatting). Applied to all Y-axis metrics. Clear to use the bound column&apos;s default.
          </div>

          {/* Y-axis scale — Phase 101 (YAXIS-V119-01) */}
          <div className="ds-field">
            <span className="ds-field-label">Y-axis scale</span>
            <select
              className="ds-select"
              aria-label="Y-axis scale"
              value={yAxisScale ?? ""}
              onChange={(e) => patch({ yAxisScale: (e.target.value || undefined) as YAxisScaleMode | undefined })}
            >
              <option value="">Default</option>
              <option value="zero">Zero-based</option>
              <option value="smart">Smart</option>
              <option value="log">Logarithmic</option>
            </select>
          </div>

          {/* Custom filter (SQL) — Phase 98 (VIZSQL-V119-01) */}
          <div className="config-group-label" style={{ marginTop: 16 }}>CUSTOM FILTER</div>
          <div className="ds-field">
            <span className="ds-field-label">Custom filter (SQL)</span>
            <textarea
              className="config-textarea"
              value={customWhere}
              onChange={(e) => patch({ customWhere: e.target.value })}
              placeholder="Raw SQL predicate ANDed with active filters, e.g. region = 'West'"
              rows={3}
            />
          </div>

          {/* Phase 109.1 (FSCOPE-V120-04): per-visualization Filter Scope — mirrors
              ChartConfigPanel's generic usage. FilterSelectionPanel renders its own
              config-group wrapper; do NOT wrap it again. Hidden for dv-bound widgets
              when dvFilterScopeDisabled (matches the generic panel). */}
          {(() => {
            const filterSourceWidgets =
              dynamicViewId !== undefined
                ? (widgets ?? []).filter((w) => (w.config.dynamicViewId as number | undefined) === dynamicViewId)
                : (widgets ?? []);
            return !(dynamicViewId !== undefined && dvFilterScopeDisabled) && (
              <FilterSelectionPanel
                value={cfg.filterSelection as FilterSelectionConfig | undefined}
                onChange={(next) => patch({ filterSelection: next })}
                widgets={filterSourceWidgets}
                selfWidgetId={widgetId}
                allowSpatial={dynamicViewId === undefined}
              />
            );
          })()}
        </>
      )}
    </div>
  );
}
