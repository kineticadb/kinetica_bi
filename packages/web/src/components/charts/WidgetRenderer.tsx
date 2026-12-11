import { useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { legendTextFormatter } from "../../lib/chartLegend";
import { mergeWidgetOverlay } from "../../lib/widgetOverlay";
import MapChartRenderer from "./MapChartRenderer";
import WidgetErrorBoundary from "../WidgetErrorBoundary";
import InfoCardRenderer from "./InfoCardRenderer";
import LegendRenderer from "./LegendRenderer";
import DataFilterRenderer from "./DataFilterRenderer";
import RadioGroupRenderer from "./RadioGroupRenderer";
import TimelineRenderer from "./TimelineRenderer";
import CalendarRenderer from "./CalendarRenderer";
import { AiWidgetRenderer } from "./AiWidgetRenderer";
import HeatmapRenderer from "./HeatmapRenderer";
import NumericLineRenderer from "./NumericLineRenderer";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  LabelList,
  Legend,
  Line,
  LineChart,
  Pie,
  PieChart,
  ResponsiveContainer,
  Scatter,
  ScatterChart,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { runSql, materializeFilter, dropFilterView } from "../../api/client";
import type { WidgetDto, TableDto, ExportStartOptions } from "../../api/client";
import ExportDialog from "../ExportDialog";
import { buildExportRequest } from "../../lib/exportRequest";
import { recordsGeoJsonSource } from "../../lib/exportGeo";
import { isViewNotFoundError } from "../../lib/kineticaErrors";
import {
  useFilterStore,
  type ActiveFilter,
} from "../../store/filterStore";
import { useFilterViewStore } from "../../store/filterViewStore";
import { useFilterCombinationStore } from "../../store/filterCombinationStore";
import { NOFILTER_SENTINEL } from "../../lib/stableComboHash";
// Phase 35 Plan 05 (DV-V16-13/14): dynamic-view scoped selectors for dv-bound widgets.
// Effect 2 (chart-query) flips viewName source to useDynamicViewStore when
// widget.config.dynamicViewId is set; render-body status gates branch on dvStatus.
// Phase 94 (FSCOPE-V118-03): Effect 1 (AggregatedWidgetRenderer filter-view materialize trigger)
// REMOVED — the combination orchestrator (useCombinationOrchestrator) is now the sole trigger.
import { useDynamicViewStore } from "../../store/dynamicViewStore";
import { useDashboardContext } from "../DashboardContext";
import { useSpatialFilterStore } from "../../store/spatialFilterStore";
import { aggregateSpatialTargetsByTable } from "../../lib/spatialTargets";
import { fromSwap } from "../../lib/fromSwap";
import { useChartAxisColors } from "../../lib/chartColors";
import { buildChipText, type DrillDownDataType } from "../../lib/columnTypes";
import { bigNumberLabel, formatBigNumberValue, pickBigNumberColor, type BigNumberColorRule } from "../../lib/bigNumberFormat";
import { rowsToCsv, buildCsvFilename } from "../../lib/csvExport";
import { useToastStore } from "../../store/toast";
import { useWidgetActionStore } from "../../store/widgetActionStore";
// Phase 77 Plan 01 (COLAPPLY-V115-01): column display config resolution for RecordsTableRenderer.
// Phase 77 Plan 02 (COLAPPLY-V115-02): ColumnFormatTooltip for chart renderers.
import {
  useColumnDisplayConfigStore,
  resolveLabel,
  resolveFormatter,
  resolveAxisFormatter,
} from "../../store/columnDisplayConfigStore";
import { ColumnFormatTooltip } from "./ColumnFormatTooltip";
import TextRenderer from "./TextRenderer";
import { countTickFormatter, valueFormatColumn, aggregateExpr, isCountAll } from "../../lib/aggregationLabels";
import { buildFormatter, type FormatSpec } from "../../lib/columnFormatter";
import { estimateValueAxisWidth } from "../../lib/estimateAxisWidth";
import {
  RECHARTS_TOOLTIP_PROPS,
  DEFAULT_CHART_PALETTE,
  DEFAULT_BAR_COLOR,
  DEFAULT_LINE_COLOR,
  DEFAULT_SCATTER_COLOR,
  DEFAULT_TABLE_BAR_COLOR,
  DEFAULT_BIGNUMBER_COLOR,
} from "../../lib/chartTheme";
import { whereCustomWhere } from "../../lib/customWhere";
// Phase 101 (YAXIS-V119-01/02/03/04): Y-axis scale mode — absent → {} → byte-identical.
import { yAxisScaleProps } from "../../lib/yAxisScale";
// Phase 102 (BARGRP-V119-02/03/04): multi-column bar group-by pivot + series cap + guard.
import { isMultiColumnBarGroupBy, toBarPivotInput, BAR_SERIES_SEPARATOR } from "../../lib/barGroupedSeries";
import { isCustomSelection, resolveMetricLabel } from "../../lib/customMetricSql";
import { useCustomMetricsStore } from "../../store/customMetricsStore";
import { readTableExtraMetrics, extraMetricAlias, extraMetricHeader } from "../../lib/tableExtraMetrics";
// Phase 121 gap closure (DXIM-V124-10): resolve a custom metric's expression at RENDER time.
// widget.config.sql freezes whatever expression was live when Apply was last pressed, so an
// imported widget rendered the SOURCE environment's definition and an edited metric kept
// rendering the OLD one (the frozen config.sql metric-expression defect).
import { applyLiveMetricExpr } from "../../lib/liveMetricSql";
import { selectTopSeries, pivotSeriesRows } from "../../lib/groupedSeries";
import { getCbColorTheme, seriesPaletteColors, themeColorsFor } from "../../lib/cbColorThemes";
import { resolveLineMetricTitle } from "../../lib/lineChartTitle";
import { categoryLabel } from "../../lib/categoryLabel";
import { computeBarXAxisLayout, truncateBarLabel } from "../../lib/barChartLayout";
import { computeLineXAxisLayout, isIsolatedLinePoint, lineGroupByColumns, lineXColumn, LINE_DOT_DENSITY_MAX } from "../../lib/lineChartLayout";
import {
  barTimeSettings, readBarTimeUnit, swapBarTimeUnit, buildBarTimeRangeSql, readBarTimeRangeMs, pickBarTimeUnit,
  barTimeBucketRange, type BarTimeUnit,
} from "../../lib/barTimeBucket";
import { formatTimelineTick, bucketsSpanYears } from "../../lib/timelineBin";
import { sortLineRowsByX, buildLineCategoryCountSql, parseCategoryCount, lineCategoryNoteText, LINE_CATEGORY_NOTE_TITLE, type LineCategoryTruncation } from "../../lib/lineChartData";
import { DEFAULT_COLOR_THEME } from "./TimelineConfigPanel";
import { useAuthStore } from "../../store/auth";
import {
  readHasMore,
  DEPLOYMENT_MAX_HINT,
  bumpTrailingLimit,
  detectTruncation,
  type TruncationInfo,
} from "../../lib/rowTruncation";

// "FF66C2A5" → "#66c2a5" for Recharts fill prop (recharts SVG needs #hex; sanctioned exception —
// same pattern as TimelineRenderer.tsx toCssColor).
function toCssColor(aarrggbb: string): string {
  if (aarrggbb.startsWith("#")) return aarrggbb;
  const hex = aarrggbb.length === 8 ? aarrggbb.slice(2) : aarrggbb;
  return "#" + hex.toLowerCase();
}

type Props = {
  widget: WidgetDto;
  /**
   * Phase 42 (Plan 42-01): callback to request the widget config modal to open.
   * Threaded down from DashboardsPage (which owns setConfiguringWidget state).
   * Consumed by Plan 42-02 LegendRenderer's Reconfigure button. Optional — non-legend
   * renderers ignore.
   */
  onConfigureWidget?: (widget: WidgetDto) => void;
};

type WidgetRendererProps = Props & {
  tables?: TableDto[];
};

type Row = Record<string, unknown>;

/* ------------------------------------------------------------------ */
/*  Phase 10 DRILL-01 + DRILL-04 — drill-down click dispatcher         */
/* ------------------------------------------------------------------ */

/**
 * Dispatch a drill-down click into useFilterStore.
 *
 * Pre-checks the store state for dedupe/replace status BEFORE the addFilter
 * dispatch, so the confirmation toast fires only on first add for a previously
 * unfiltered column. Phase 9 dedupe + replace paths keep the chip change as
 * feedback (the phase context "Toast suppression rules").
 *
 * Caller MUST handle:
 *   - dim-peers transient via local clickedElement state
 *   - 300ms setTimeout BEFORE invoking this function (PITFALL C-03 sequencing —
 *     the dim render must be visible before Phase 9's data-clear → loading takes over)
 *
 * AP-3 lock (v1.3): value is passed verbatim to addFilter; SQL escaping is now
 * SERVER-SIDE in packages/server/src/lib/whereClause.ts (Phase 13 VIEW-V13-06).
 * Phase 15-02 deleted the client-side counterparts; FROM-swap (Plan 15-02) consumes
 * the server-built view name. Never bypass server-side escaping.
 */
function dispatchDrillDown(args: {
  // Phase 63 (DVDRILL-V112-01): tableId optional — a dv-backed widget may carry no tableId.
  tableId?: number;
  // Phase 63 (DVDRILL-V112-01): when present, route the drill into the dv-scoped slice
  // (dvFilters[dynamicViewId]) INSTEAD of the table-keyed slice. This is the root-cause fix —
  // pre-v1.12 the drill always keyed by tableId, so a dv drill mis-landed in filters[sourceTableId].
  dynamicViewId?: number;
  dashboardId: number;
  column: string;
  value: unknown;
  dataType: DrillDownDataType;
  widgetId: number;
  /** Quick 261116-bti: a time-bucketed bar drills with a `between` range. Absent = "eq" (legacy). */
  operator?: ActiveFilter["operator"];
}): void {
  const { tableId, dynamicViewId, dashboardId, column, value, dataType, widgetId, operator } = args;

  // ── Phase 63 dv branch ────────────────────────────────────────────────────
  // When the widget is dv-bound, the drill filters THAT dynamic view's data (dv-isolated
  // scope, LOCKED). Mirrors the table path VERBATIM but reads/writes the dv slices:
  // dvFilters[dvId] for dedupe + addDvFilter; markDvMaterializing for the sync gate.
  // The source table's filters[tableId] is NEVER touched (the bug was exactly that).
  if (dynamicViewId !== undefined) {
    const existing = useFilterStore.getState().dvFilters[dynamicViewId] ?? [];
    const sameCol = existing.find((f) => f.column === column);
    const isDedupe =
      sameCol !== undefined && sameCol.value === (value as ActiveFilter["value"]);
    const isReplace = sameCol !== undefined && !isDedupe;

    if (!isDedupe && !isReplace) {
      const chipText = buildChipText(column, value, dataType, operator);
      useToastStore.getState().showToast(chipText, "info");
    }

    useFilterStore.getState().addDvFilter(dynamicViewId, {
      column,
      value: value as ActiveFilter["value"],
      dataType,
      ...(operator ? { operator } : {}),
      sourceWidgetId: widgetId,
      addedAt: Date.now(),
    });

    // Sync materializing flag on the dv slice (mirrors the table path's markMaterializing).
    // Skip on dedupe: filterVersion does NOT tick on dedupe, so no Effect 1 re-fire.
    if (!isDedupe) {
      useFilterViewStore.getState().markDvMaterializing(dynamicViewId, dashboardId);
    }
    return;
  }

  // ── Table path (UNCHANGED) ────────────────────────────────────────────────
  // A dv widget may have no tableId; the table path requires one. Defensive guard.
  if (tableId === undefined) return;
  const existing = useFilterStore.getState().filters[tableId] ?? [];
  const sameCol = existing.find((f) => f.column === column);
  const isDedupe =
    sameCol !== undefined && sameCol.value === (value as ActiveFilter["value"]);
  const isReplace = sameCol !== undefined && !isDedupe;

  // First-add (column not in filters): show confirmation toast with chip text.
  // Suppressed on dedupe (no change) and replace (chip change is the feedback).
  if (!isDedupe && !isReplace) {
    const chipText = buildChipText(column, value, dataType, operator);
    useToastStore.getState().showToast(chipText, "info");
  }

  // Dispatch — addFilter handles dedupe/replace/cap internally (Phase 9 lock).
  useFilterStore.getState().addFilter(tableId, {
    column,
    value: value as ActiveFilter["value"],
    dataType,
    ...(operator ? { operator } : {}),
    sourceWidgetId: widgetId,
    addedAt: Date.now(),
  });

  // Phase 17-03 gap-closure: flip the view-store entry's materializing flag SYNCHRONOUSLY with
  // addFilter. Pre-17-03, markMaterializing was buried inside Effect 1's 300ms setTimeout, leaving
  // a t=0..t=300 window where Effect 2 (chart SQL), Effect 3 (WMS), and RecordsTableRenderer effects
  // all raced ahead and fired queries against raw FROM/LAYERS. By marking here — in the same
  // synchronous tick as addFilter — by the time React re-renders subscribers, the entry already
  // has materializing=true and every renderer's suspend gate engages.
  // Skip on dedupe: filterVersion does NOT tick on dedupe (Phase 9 lock), so no Effect 1 re-fire,
  // no materialize POST. Marking here would leave materializing=true with no setView ever firing.
  if (!isDedupe) {
    useFilterViewStore.getState().markMaterializing(tableId, dashboardId);
  }
}

/**
 * Parse Kinetica's columnar response into an array of row objects.
 *
 * Kinetica ALWAYS returns data under positional keys (column_1, column_2, …)
 * regardless of whether the SELECT list named columns explicitly.
 * The real column names are always present in a sibling "column_headers" array.
 * "column_datatypes" is also a sibling metadata key and must be excluded from
 * the data pivot.
 *
 * Two shapes accepted:
 *   1. v1.0+ (Phase 2 kineticaSql helper unwraps server-side):
 *        { column_1: [...], column_2: [...], column_headers: [...], column_datatypes: [...] }
 *   2. Pre-v1.0 raw Kinetica wrapper (kept for backwards-compat):
 *        { data_str: [{ json_encoded_response: "..." }] }
 * We need: [{ real_col_name: val, ... }, ...]
 */
function parseKineticaResponse(payload: Record<string, unknown>): Row[] {
  try {
    // Check for Kinetica error
    if (payload.status === "ERROR") {
      throw new Error((payload.message as string) || "Kinetica query error");
    }

    let columnar: Record<string, unknown> | undefined;

    if ("data_str" in payload) {
      // Pre-v1.0 wrapper shape — unwrap data_str -> json_encoded_response.
      let dataStr = payload.data_str;
      if (typeof dataStr === "string") dataStr = JSON.parse(dataStr);
      if (Array.isArray(dataStr) && dataStr.length > 0) dataStr = dataStr[0];
      let encoded = (dataStr as Record<string, unknown>)?.json_encoded_response;
      if (typeof encoded === "string") encoded = JSON.parse(encoded);
      columnar = encoded as Record<string, unknown> | undefined;
    } else {
      // v1.0+ shape — payload is already the columnar object.
      columnar = payload as unknown as Record<string, unknown>;
    }

    if (!columnar || typeof columnar !== "object") return [];

    // Extract the real column names from column_headers (always present in
    // Kinetica responses). Metadata-only keys are excluded from data iteration.
    // Phase 127: /api/sql now carries Kinetica's has_more_records / total_number_of_records beside the columns; they are not data columns.
    const METADATA_KEYS = new Set(["column_headers", "column_datatypes", "has_more_records", "total_number_of_records"]);
    const columnHeaders = Array.isArray(columnar.column_headers)
      ? (columnar.column_headers as string[])
      : null;

    // Collect only the positional data keys (column_1, column_2, …) in insertion order.
    const dataKeys = Object.keys(columnar).filter((k) => !METADATA_KEYS.has(k));
    if (dataKeys.length === 0) return [];

    // Build a mapping: column_N (or whatever the raw key is) -> real name.
    // If column_headers has fewer entries than data keys, fall back to the raw key.
    const keyToName: Record<string, string> = {};
    dataKeys.forEach((rawKey, idx) => {
      keyToName[rawKey] = (columnHeaders && columnHeaders[idx]) ? columnHeaders[idx] : rawKey;
    });

    const firstDataKey = dataKeys[0];
    const numRows = Array.isArray(columnar[firstDataKey])
      ? (columnar[firstDataKey] as unknown[]).length
      : 0;

    // Pivot columnar -> row-based using real column names.
    const rows: Row[] = [];
    for (let i = 0; i < numRows; i++) {
      const row: Row = {};
      for (const rawKey of dataKeys) {
        const realName = keyToName[rawKey];
        row[realName] = (columnar[rawKey] as unknown[])[i];
      }
      rows.push(row);
    }
    return rows;
  } catch (e) {
    if (e instanceof Error && e.message.includes("Kinetica")) throw e;
    // If parsing fails, try treating it as already-row-based data
    if (Array.isArray(payload)) return payload as Row[];
    if (Array.isArray((payload as any).data)) return (payload as any).data;
    if (Array.isArray((payload as any).rows)) return (payload as any).rows;
    return [];
  }
}

/**
 * Renders the actual chart for a widget based on its type and config.
 * Fetches data via the SQL query stored in widget.config.sql.
 *
 * The "records" type owns its own data-fetch lifecycle (server-side pagination
 * + interactive sort), so it short-circuits the shared SQL effect below.
 */
const WidgetRenderer = ({ widget, tables = [], onConfigureWidget }: WidgetRendererProps) => {
  // Phase 12: MapChartRenderer reads layers from useDashboardLayersStore. Each layer carries
  // its own table_id; `tables` is threaded through so the renderer can resolve table_id →
  // schema.name for the WMS LAYERS param.
  //
  // Post-VERIFY (Phase 35 follow-up): each widget's render is isolated by a
  // WidgetErrorBoundary so a render-phase exception (e.g. OpenLayers / React reconciler
  // desync when a dv-bound layer fires imageloaderror mid-render — observed live after
  // adding a second map widget to a dashboard with a dv-bound layer in
  // `over_threshold`/`error` state) doesn't cascade up and crash the entire dashboard.
  // Each widget gets its own boundary keyed by widget.id so a retry resets that widget's
  // tree independently.

  // Phase 58 Plan 02 (ENGINE-V111-02/03): widget.config overlay merge.
  // Scoped selector — only re-renders when THIS widget's overlay changes.
  // Depth-1 merge, consistent with the allow-list field granularity.
  // map widgets skip this merge because their layer config is handled by
  // MapChartRenderer via effectiveLayers (useDashboardLayersStore + layerOverrides).
  // The widget.config merge still applies to non-layer widget-level config fields
  // (e.g. show_popup / show_scale_bar for map widgets). Allow-list snake keys are translated to the
  // renderer's real keys (showScaleBar / showFullscreenButton / infoEnabled / pageSize) by
  // translateWidgetOverlay — GAP-134-01.
  const widgetOverlay = useWidgetActionStore((s) => s.widgetOverrides[widget.id] ?? null);
  // Phase 136 (D-01, D-19): SQL-affecting overlays regenerate sql + drill columns with the panel's own generator.
  const maxBarGroupBySeriesCap = useAuthStore((s) => s.maxBarGroupBySeriesCap);
  const effectiveWidget = useMemo(
    () => mergeWidgetOverlay(widget, widgetOverlay, { tables, maxBarGroupBySeriesCap }),
    [widget, widgetOverlay, tables, maxBarGroupBySeriesCap],
  );

  let body: ReactElement;
  if (effectiveWidget.type === "map") {
    // Pass effectiveWidget so widget.config-level fields (showScaleBar, infoEnabled, etc., after translation)
    // reflect any overlay-merged config. Map LAYER overlays are handled separately inside
    // MapChartRenderer via effectiveLayers (see Phase 58 Plan 02 wiring there).
    body = <MapChartRenderer widget={effectiveWidget} tables={tables} />;
  } else if (effectiveWidget.type === "records") {
    body = <RecordsTableRenderer widget={effectiveWidget} tables={tables} />;
  } else if (effectiveWidget.type === "info-card") {
    // Phase 23 (CARD-V14-01): info-card short-circuits BEFORE AggregatedWidgetRenderer so it
    // does not try to read widget.config.sql (info-card defaultConfig is {} — no SQL).
    body = <InfoCardRenderer widget={effectiveWidget} tables={tables} />;
  } else if (effectiveWidget.type === "text") {
    // kbi-mcp: markdown text short-circuits BEFORE AggregatedWidgetRenderer (no SQL).
    body = <TextRenderer widget={effectiveWidget} />;
  } else if (effectiveWidget.type === "legend") {
    // Phase 42 Plan 02 (WIDGET-V17-01): legend short-circuits BEFORE AggregatedWidgetRenderer
    // so it does not try to read widget.config.sql (legend defaultConfig is {} — no SQL).
    // onConfigureWidget threaded from DashboardsPage (Plan 42-01) for the Reconfigure CTA.
    body = <LegendRenderer widget={effectiveWidget} onConfigureWidget={onConfigureWidget} />;
  } else if (effectiveWidget.type === "datafilter") {
    // Phase 44 Plan 03 (FILTER-V17-16): datafilter short-circuits BEFORE AggregatedWidgetRenderer
    // — it owns its own lifecycle (no SQL, dispatches into useFilterStore on Apply).
    // Sole materialize trigger invariant (Phase 15/30 lock): DataFilterRenderer NEVER calls
    // the materialize function directly; Effect 1 in AggregatedWidgetRenderer fires off the
    // filterVersion tick produced by setBulkFilters.
    // tables prop mirrors InfoCardRenderer pattern (tables not in DashboardContext).
    body = <DataFilterRenderer widget={effectiveWidget} tables={tables} />;
  } else if (effectiveWidget.type === "timeline") {
    // Phase 45 Plan 03 (TIMELINE-V17-02): timeline owns multi-axis Recharts + drag-to-filter
    // lifecycle. Sole materialize trigger invariant (Phase 15/30 lock): TimelineRenderer NEVER
    // calls the materialize function directly; Effect 1 in AggregatedWidgetRenderer fires off
    // the filterVersion tick produced by setBulkFilters.
    body = <TimelineRenderer widget={effectiveWidget} tables={tables} />;
  } else if (effectiveWidget.type === "numericline") {
    // Numeric Line chart — numeric-X analog of timeline; owns multi-axis Recharts +
    // drag-to-filter lifecycle. Same sole-materialize-trigger invariant as TimelineRenderer.
    body = <NumericLineRenderer widget={effectiveWidget} tables={tables} />;
  } else if (effectiveWidget.type === "radiogroup") {
    // Phase 60 Plan 02 (RADIO-V111-03): radiogroup short-circuits BEFORE AggregatedWidgetRenderer
    // — it is a pure action-engine consumer (no SQL, no filter-store contact). The renderer reads
    // its RadioGroupConfig live and dispatches selections via applyWidgetAction(action, widget.id).
    // Runtime wiring follows the same WidgetRenderer-dispatch pattern as datafilter + legend.
    // (Registry def radio-group.ts has no renderer field — runtime dispatched here exclusively.)
    body = <RadioGroupRenderer widget={effectiveWidget} />;
  } else if (effectiveWidget.type === "calendar") {
    // Phase 67 (CAL-V113-04): calendar short-circuits BEFORE AggregatedWidgetRenderer
    // (usesAggregation:false → sole-materialize-trigger invariant preserved). The real
    // SVG CalendarRenderer is live as of Phase 67; CalendarRenderer owns its own data
    // lifecycle (no materializeFilter / dropFilterView) — AggregatedWidgetRenderer is
    // NOT called, preserving the sole-materialize-trigger invariant.
    body = <CalendarRenderer widget={effectiveWidget} tables={tables} />;
  } else if (effectiveWidget.type === "ai") {
    // Phase 137 (AIWID-V20-01): AI Assistant short-circuits BEFORE AggregatedWidgetRenderer (no SQL, no filters).
    body = <AiWidgetRenderer widget={effectiveWidget} />;
  } else {
    body = <AggregatedWidgetRenderer widget={effectiveWidget} />;
  }
  return (
    <WidgetErrorBoundary widgetLabel={effectiveWidget.title || effectiveWidget.type}>
      {body}
    </WidgetErrorBoundary>
  );
};

const AggregatedWidgetRenderer = ({ widget }: Props) => {
  const [data, setData] = useState<Row[]>([]);
  // Phase 127: heatmap banner (own-LIMIT+1 probe / has_more_records) and the
  // generic "Limited to N rows" notice for every other aggregated chart.
  const [heatmapTruncation, setHeatmapTruncation] = useState<TruncationInfo | null>(null);
  // Phase 132 (O-2): line categories dropped by the widget's own Result limit (LIMIT+1 probe) -> notice, never silent.
  const [lineCategoryTruncation, setLineCategoryTruncation] = useState<LineCategoryTruncation | null>(null);
  const [chartLimitedRows, setChartLimitedRows] = useState<number | null>(null);
  // Quick 261116-bti: the DATE_TRUNC unit of the rows in `data` (time-bucketed bar), else null.
  const [barTimeUnit, setBarTimeUnit] = useState<BarTimeUnit | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const cfg = widget.config ?? {};
  // Plan 09-02 persists tableId at widget save time; legacy widgets may have it undefined.
  const tableId = cfg.tableId as number | undefined;
  const storedSql = cfg.sql as string | undefined;
  const metricId = cfg.metricId as number | undefined;
  // Data Table additional metrics: their custom metrics re-resolve live exactly like the primary.
  // Keyed by JSON so a fresh-but-equal config array does not re-run the memo.
  const extraMetricsKey = widget.type === "table" ? JSON.stringify(cfg.extraMetrics ?? null) : "null";
  const extraMetrics = useMemo(
    () => (widget.type === "table" ? readTableExtraMetrics(cfg) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [extraMetricsKey],
  );
  const hasCustomExtra = extraMetrics.some((m) => isCustomSelection(m.metricId));

  // Phase 121 gap closure (DXIM-V124-10). cfg.sql is a frozen snapshot: ChartConfigPanel resolved
  // metricId -> expression at Apply time and baked the TEXT in. Re-resolve it here so this renderer
  // behaves like TimelineRenderer / NumericLineRenderer / CalendarRenderer, which have always
  // resolved live. Subscribe to configVersion so an expression edit re-runs this memo; hydrate the
  // store ourselves, because on a plain dashboard open no config panel has loaded it and an
  // unhydrated store resolves to null (the 4a8c117 failure mode, one layer up).
  const customMetricsConfigVersion = useCustomMetricsStore((s) => s.configVersion);
  useEffect(() => {
    if ((isCustomSelection(metricId) || hasCustomExtra) && tableId !== undefined) {
      useCustomMetricsStore.getState().loadConfig(tableId).catch(() => {});
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [metricId, tableId, hasCustomExtra]);

  const liveMetric = useMemo(
    () => applyLiveMetricExpr(storedSql, metricId, tableId, extraMetrics),
    // customMetricsConfigVersion is the reactive trigger — every store mutation bumps it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [storedSql, metricId, tableId, extraMetrics, customMetricsConfigVersion],
  );
  // While the table's metrics are still loading, SUSPEND rather than fall back to the frozen text —
  // falling back would flash the stale number on every dashboard open.
  const metricsPending = liveMetric.kind === "pending";
  const sql = liveMetric.kind === "ready" ? liveMetric.sql : storedSql;
  // Phase 35 Plan 05 (DV-V16-13): dv-bound widget — points to a dashboard_dynamic_views row.
  // When set, this widget reads viewName from useDynamicViewStore.views[dynamicViewId]
  // instead of useFilterViewStore.views[tableId]. Effect 1 (filter-view materialize trigger)
  // STAYS UNCHANGED — filter view is the `{view}` substitution source for the dv template.
  const dynamicViewId = cfg.dynamicViewId as number | undefined;
  // Phase 10 DRILL-02: drill-down config is persisted by ChartConfigPanel (Plan 10-03).
  // Empty drillDownColumn → click handlers no-op (legacy widget compatibility).
  const drillDownColumn = (cfg.drillDownColumn as string) || "";
  const drillDownColumnType =
    (cfg.drillDownColumnType as DrillDownDataType) || "string";

  // PITFALL C-02 lock: scope the selector to filters[tableId] — NEVER state.filters whole.
  // Subscribing to the whole map would cause this widget to re-render on any other table's mutation.
  // PITFALL AP-1 / S-01 lock: filter state lives ONLY in useFilterStore — no useState shadow copy.
  const tableFilters = useFilterStore((state) =>
    tableId !== undefined ? state.filters[tableId] ?? [] : []
  );
  // PITFALL S-02 lock: filterVersion (primitive) is the useEffect dep — NEVER the array reference.
  // An empty-array reference can be stable across mutations (e.g., clearFilters via `delete next[tableId]`),
  // which would prevent useEffect from re-firing. The version counter always advances on mutation.
  const filterVersion = useFilterStore((state) => state.filterVersion);

  // Phase 91 (READ-V118-01): table-bound read flips from filterViewStore.views[tableId]
  // to filterCombinationStore (orchestrator-owned combo registry). dv path is unchanged.
  // vizKey is stable for the component's life — widget.id never changes while mounted.
  const vizKey = `w:${widget.id}`;
  // PITFALL S-02 lock: ONE primitive comboKey selector (viewName:expiresAt:materializing),
  // mirrors MapChartRenderer.viewsKey. NEVER subscribe to s.registry (object) — re-render storm.
  // NOFILTER hashes (end ":NOFILTER") and an undefined hash (orchestrator not yet run) both
  // resolve to viewName "" → base table (fromSwap("") === fromSwap(undefined)).
  const comboKey = useFilterCombinationStore((s) => {
    const h = s.vizToHash[vizKey];
    const e = h && !h.endsWith(`:${NOFILTER_SENTINEL}`) ? s.registry[h] : undefined;
    return `${e?.viewName ?? ""}:${e?.expiresAt ?? 0}:${e?.materializing ? "1" : "0"}`;
  });
  // combinationVersion replaces clearMaterializingVersion as the Effect 2 suspend-lift dep.
  // setEntry / markMaterializing / clearEntry all bump it (covers success AND error).
  const combinationVersion = useFilterCombinationStore((s) => s.combinationVersion);

  // Phase 35 Plan 05 (DV-V16-13): scoped selectors to useDynamicViewStore for dv-bound widgets.
  // PITFALL C-02 lock — scope to s.views[dynamicViewId], NEVER the whole views map.
  // When dynamicViewId is undefined, selectors return undefined → legacy path unchanged.
  const dvEntry = useDynamicViewStore((s) =>
    dynamicViewId !== undefined ? s.views[dynamicViewId] : undefined,
  );
  const dvStatus = dvEntry?.status;
  const dvViewName = dvEntry?.viewName;
  const dvError = dvEntry?.error;
  // dvReason distinguishes the over_threshold empty state: "no_filter" offers an
  // on-demand "Load full table" CTA (server falls back to the unfiltered base table
  // when unlimited or base < max_records); "exceeds_max_records" keeps the
  // narrow-your-filters message (a filter IS applied but its result is too large).
  const dvReason = dvEntry?.reason;

  // Phase 94 (FSCOPE-V118-03): dvFilterEntry / dvFilterViewName / dvFilterMaterializing RETIRED.
  // The dv-filter materialize trigger was moved to the orchestrator (useCombinationOrchestrator).
  // The effectiveViewName dv branch now reads filterCombinationStore.vizToHash[vizKey] instead of
  // filterViewStore.dvViews[dynamicViewId]. See effectiveViewName dv branch in Effect 2 below.

  // Phase 15-02: dashboardId from DashboardContext (15-01 ships the provider).
  // Throws if no provider — tests MUST wrap in <DashboardContextProvider dashboardId={N}>.
  // Phase 30 (MAT-V15-02): read both dashboardId and widgets from context. widgets feeds
  // the per-table SpatialTarget aggregation memo below. Provider supplies widgets via
  // Plan 30-01 wiring in DashboardsPage.tsx.
  // Phase 35 Plan 05 (DV-V16-13): also read dynamicViews (for orphan detection) and
  // retryDynamicView (for the error-state Retry button).
  const { dashboardId, widgets, dynamicViews: dashboardDynamicViews, retryDynamicView } =
    useDashboardContext();

  // Phase 35 Plan 05 (DV-V16-13): orphan detection — widget references a dynamic view
  // that has been deleted (no entry in store + not in the dashboard's dv list).
  const isOrphanDynamicView =
    dynamicViewId !== undefined &&
    dvEntry === undefined &&
    !dashboardDynamicViews.some((dv) => dv.id === dynamicViewId);

  // Phase 30 (MAT-V15-02 + MAT-V15-03): resolve per-table eligible spatial target.
  // First-eligible-target-per-table from the lowest-id map widget wins (deterministic
  // across renders; see lib/spatialTargets.ts aggregateSpatialTargetsByTable contract).
  // WKB and incomplete targets are filtered out by isSpatialTargetEligible inside the
  // helper — myTarget is GUARANTEED eligible or undefined.
  const targetsByTable = useMemo(
    () => aggregateSpatialTargetsByTable(widgets),
    [widgets],
  );
  const myTarget = tableId !== undefined
    ? targetsByTable.get(tableId)
    : undefined;

  // Phase 30 (MAT-V15-01): primitive-selector subscription to spatialFilterVersion.
  // Increments on every successful shape mutation (addShape / removeShape existing /
  // clearAll when non-empty); resets to 0 on store.reset(). This is the 5th dep of
  // Effect 1 below — mirrors PITFALL S-02 lock (counter, NOT array reference, in dep array).
  const spatialFilterVersion = useSpatialFilterStore((s) => s.spatialFilterVersion);

  // Phase 94 (FSCOPE-V118-03): Effect 1 REMOVED entirely.
  // Phase 91 had already removed the table-path materialize branch; Phase 94 removes the
  // dv-branch (materializeFilter({ dynamicViewId, filters: dvFilters }) → setDvView).
  // The orchestrator (useCombinationOrchestrator) is now the SOLE materialize trigger for
  // the dv combination path. AggregatedWidgetRenderer is a READ-ONLY consumer of
  // filterCombinationStore (dv path reads vizToHash[vizKey] → registry[hash] in Effect 2).
  // materializeAbortRef also removed — it was only used by the dv-branch.

  // Phase 15-04 (LIFE-V13-02): retry tracking — max 1 reactive retry per chart-query invocation.
  // useRef survives effect re-creates within the same component instance; reset on viewName change
  // (a new viewName means we're querying a freshly-materialized view, so retry budget renews).
  const retryRef = useRef<{ viewName: string | undefined; retried: boolean }>({
    viewName: undefined,
    retried: false,
  });

  // Effect 2 (EXTENDED from 15-02 with LIFE-V13-01 proactive + LIFE-V13-02 reactive paths)
  // Replaces the deleted buildWhereClause + injectWhereClause path with fromSwap(sql, viewName).
  // When viewName is undefined (no filters or pre-materialize), fromSwap returns sql unchanged
  // (FILT-V13-03 zero-overhead lock).
  //
  // Phase 35 Plan 05 (DV-V16-13):
  //   - For dv-bound widgets (dynamicViewId !== undefined), viewName source flips to
  //     useDynamicViewStore.views[dynamicViewId]?.viewName (NOT useFilterViewStore).
  //   - Suspend-gate extends to dvStatus === "pending" — research finding #7 lock,
  //     prevents stale-viewName race during cascade re-materialize.
  //   - Status short-circuits for over_threshold / error / orphan are pure-render side effects
  //     (no runSql fire); the render-body status gates below handle the JSX. Effect 2 simply
  //     skips runSql when dvStatus is not "materialized".
  useEffect(() => {
    if (!sql?.trim()) {
      setData([]);
      setHeatmapTruncation(null);
      setLineCategoryTruncation(null);
      setChartLimitedRows(null);
      return;
    }

    // Phase 121 (DXIM-V124-10): the table's custom metrics are still loading. Firing now would
    // query the frozen (possibly foreign-environment) expression. Effect re-fires on metricsPending.
    if (metricsPending) return;

    // Phase 91: imperative entry read for table-bound suspend gate (avoids stale closure —
    // mirrors the `shapes` imperative read in Effect 1). comboKey/combinationVersion are the
    // reactive deps; actual entry fields read here at effect-call time for accuracy.
    const comboHash = useFilterCombinationStore.getState().vizToHash[vizKey];
    const comboEntry =
      comboHash && !comboHash.endsWith(`:${NOFILTER_SENTINEL}`)
        ? useFilterCombinationStore.getState().registry[comboHash]
        : undefined;
    if (dynamicViewId === undefined && comboEntry?.materializing) return; // table suspend gate

    // Phase 35 Plan 05 (research finding #7): extend the suspend-gate to dvStatus === "pending"
    // for dv-bound widgets. Without this, the chart query race-fires against the prior (stale)
    // dv viewName during cascade re-materialize.
    if (dynamicViewId !== undefined && dvStatus === "pending") return;

    // Phase 94 (FSCOPE-V118-03): dv suspend gate — reads the dv-combo entry's materializing flag
    // via the same imperative comboEntry path as the table gate above (comboEntry reads vizToHash[vizKey]).
    // The comboEntry variable already handles both table AND dv paths (vizKey = "w:<id>" in both cases;
    // the hash prefix determines the path). If a dv-combo is materializing, suspend the chart query.
    if (dynamicViewId !== undefined && comboEntry?.materializing) return;

    // Phase 35 Plan 05: short-circuit for non-materialized dv statuses. Render-body status
    // gates below render the appropriate empty/error JSX; here we just skip runSql.
    if (dynamicViewId !== undefined) {
      if (isOrphanDynamicView) return; // orphan render handled below
      if (dvStatus === undefined) return; // initial render — render-body shows loading
      if (dvStatus === "over_threshold") return; // empty-state render below — NO runSql
      if (dvStatus === "error") return; // error+retry render below — NO runSql
      // dvStatus === "materialized" → fall through to fromSwap + runSql with dv viewName.
    }

    // LIFE-V13-01 PROACTIVE: if combo view exists and is past expiresAt, clear the entry.
    // Phase 91: replaced filterViewStore.clearView(tableId) with clearEntry(comboHash).
    // The orchestrator re-materializes on its next filterVersion tick.
    // Phase 35 Plan 05: applies ONLY to table-bound path (dv expiry owned by orchestrator).
    if (
      dynamicViewId === undefined &&
      comboEntry?.viewName &&
      comboEntry.expiresAt > 0 &&
      Date.now() >= comboEntry.expiresAt &&
      comboHash
    ) {
      useFilterCombinationStore.getState().clearEntry(comboHash);
      return; // orchestrator re-materializes on next tick; effect re-fires on combinationVersion
    }

    // Phase 35 Plan 05 (Pitfall 4 lock from Phase 35 research): viewName source selection.
    //   - dv-bound + materialized → combo view (Phase 94) or raw dv view (Phase 94 fallback)
    //   - legacy / non-dv-bound → combo entry viewName (existing path)
    // Pitfall 4 defense-in-depth: materialized with empty viewName is an internal error.
    let effectiveViewName: string | undefined;
    if (dynamicViewId !== undefined) {
      // Phase 94 (FSCOPE-V118-03): prefer the dv-combination view (from filterCombinationStore)
      // when available; fall back to the raw dv view (dvViewName).
      // Imperative getState() read — same S-02 pattern as the table-path comboEntry read above.
      const dvComboHash = useFilterCombinationStore.getState().vizToHash[vizKey];
      const dvComboEntry =
        dvComboHash && !dvComboHash.endsWith(`:${NOFILTER_SENTINEL}`)
          ? useFilterCombinationStore.getState().registry[dvComboHash]
          : undefined;
      const dvSource = dvComboEntry?.viewName || dvViewName;
      if (!dvSource) {
        setData([]);
        setHeatmapTruncation(null);
        setLineCategoryTruncation(null);
        setChartLimitedRows(null);
        setLoading(false);
        setError("Internal error: materialized dynamic view has no viewName");
        return;
      }
      effectiveViewName = dvSource;
    } else {
      // Phase 91: table path reads combo entry (NOFILTER/undefined → "" → base table).
      effectiveViewName = comboEntry?.viewName ?? "";
    }

    // Reset retry budget when viewName changes (fresh view = fresh retry budget)
    if (retryRef.current.viewName !== effectiveViewName) {
      retryRef.current = { viewName: effectiveViewName, retried: false };
    }

    // Phase 9 FILT-02: cancel any in-flight fetch when filter changes before response arrives.
    const controller = new AbortController();
    const finalSql = fromSwap(sql, effectiveViewName);
    setLoading(true);
    setError(null);

    // Quick 261116-bti: a time-bucketed bar on Auto re-picks its DATE_TRUNC unit from the MIN/MAX
    // of the rows it is about to read — sqlToRun is already FROM-swapped to the filter/dv view, so
    // a narrower filter yields a finer interval. Fixed units run as stored. Any probe failure (other
    // than an abort) falls back to the stored unit; null = not a time-bucketed bar.
    const resolveBarTime = async (sqlToRun: string): Promise<{ sql: string; unit: BarTimeUnit | null } | "aborted"> => {
      if (widget.type !== "bar") return { sql: sqlToRun, unit: null };
      const groupCols = Array.isArray(cfg.groupByColumns) ? (cfg.groupByColumns as string[]).filter(Boolean) : [];
      const xCol = groupCols[0] || (cfg.groupByColumn as string) || "";
      const stored = xCol ? readBarTimeUnit(sqlToRun, xCol) : null;
      if (!stored) return { sql: sqlToRun, unit: null };
      const settings = barTimeSettings(cfg);
      const probeSql = settings.mode === "auto" ? buildBarTimeRangeSql(sqlToRun, xCol) : null;
      if (!probeSql) return { sql: sqlToRun, unit: stored };
      try {
        const res = await runSql<Record<string, unknown>>(probeSql, undefined, controller.signal);
        const rangeMs = readBarTimeRangeMs(parseKineticaResponse(res));
        if (!Number.isFinite(rangeMs)) return { sql: sqlToRun, unit: stored }; // no rows: nothing to fit
        const unit = pickBarTimeUnit({ rangeMs, target: settings.target, floor: settings.floor });
        const swapped = swapBarTimeUnit(sqlToRun, xCol, unit);
        return swapped ? { sql: swapped, unit } : { sql: sqlToRun, unit: stored };
      } catch (probeErr) {
        if ((probeErr as Error)?.name === "AbortError") return "aborted";
        return { sql: sqlToRun, unit: stored };
      }
    };

    const runChartQuery = async (sqlToRunIn: string): Promise<void> => {
      try {
        const barTime = await resolveBarTime(sqlToRunIn);
        if (barTime === "aborted") return;
        const sqlToRun = barTime.sql;
        // Phase 127: a heatmap asks for its own LIMIT n+1 so "exactly n cells" is
        // distinguishable from "more than n exist". Bumped HERE so the view-not-found
        // retry paths (which re-enter runChartQuery) get it too.
        const lineX = widget.type === "line" ? lineXColumn(cfg) : "";
        const lineCountSql = lineX ? buildLineCategoryCountSql(sqlToRun, lineX) : null;
        const bump = widget.type === "heatmap" || lineCountSql ? bumpTrailingLimit(sqlToRun) : null;
        const res = await runSql<Record<string, unknown>>(bump ? bump.sql : sqlToRun, undefined, controller.signal);
        const rows = parseKineticaResponse(res);
        const serverHasMore = readHasMore(res);
        if (widget.type === "heatmap") {
          setHeatmapTruncation(
            detectTruncation({ fetched: rows.length, ownLimit: bump ? bump.limit : null, serverHasMore }),
          );
          // ORDER BY value keeps the top n; the dropped row is the n+1th probe row.
          setData(bump && rows.length > bump.limit ? rows.slice(0, bump.limit) : rows);
          setChartLimitedRows(null);
          setLineCategoryTruncation(null);
        } else if (lineCountSql && bump) {
          const hit = rows.length > bump.limit;
          let lineTrunc: LineCategoryTruncation | null = null;
          if (hit) {
            // Only now pay for the count: M = distinct column-1 values over the SAME source/filters.
            let total: number | null = null;
            try {
              const countRes = await runSql<Record<string, unknown>>(lineCountSql, undefined, controller.signal);
              total = parseCategoryCount(parseKineticaResponse(countRes));
            } catch (countErr) {
              if ((countErr as Error)?.name === "AbortError") return;
              total = null; // notice still shows, without M
            }
            lineTrunc = { totalCategories: total };
          }
          setData(hit ? rows.slice(0, bump.limit) : rows);
          setLineCategoryTruncation(lineTrunc);
          setChartLimitedRows(serverHasMore === true ? Math.min(rows.length, bump.limit) : null);
          setHeatmapTruncation(null);
        } else {
          setBarTimeUnit(barTime.unit); // batched with setData: the unit always matches the rows
          setData(rows);
          setChartLimitedRows(serverHasMore === true ? rows.length : null);
          setHeatmapTruncation(null);
          setLineCategoryTruncation(null);
        }
      } catch (err) {
        // AbortError is expected control flow on filter change — never route to setError
        // (would flash red error UI on every filter mutation).
        if ((err as Error)?.name === "AbortError") return;

        // LIFE-V13-02 REACTIVE: detect view-not-found.
        // Phase 35 Plan 05: scoped to non-dv-bound widgets — dv-bound widget retry is owned by
        // the orchestrator hook (retryDynamicView from DashboardContext, surfaced via the Retry
        // button in the error-state render gate below).
        // Phase 91: table path no longer re-materializes inline (orchestrator owns it).
        // Clear the stale entry so the orchestrator re-materializes on its next tick,
        // and render base-table data now (no flash of error). Open Decision 2 → option (a).
        if (
          dynamicViewId === undefined &&
          isViewNotFoundError(err) &&
          comboEntry?.viewName &&
          comboHash &&
          !retryRef.current.retried
        ) {
          retryRef.current = { viewName: comboEntry.viewName, retried: true };
          useFilterCombinationStore.getState().clearEntry(comboHash);
          await runChartQuery(fromSwap(sql, undefined));
          return;
        }

        // Non-view-not-found error OR already retried OR no viewName — surface normally.
        // Pitfall 3 lock: max 1 reactive retry; second view-not-found falls through silently to raw FROM <table>.
        if (isViewNotFoundError(err) && retryRef.current.retried) {
          // Second view-not-found — do not loop. Fall through silently to raw FROM <table>.
          await runChartQuery(fromSwap(sql, undefined));
          return;
        }

        setError((err as Error).message);
      }
    };

    runChartQuery(finalSql).finally(() => setLoading(false));

    return () => controller.abort();
    // PITFALL S-02: filterVersion stays in deps; comboKey drives re-fire on combo-entry changes
    // (viewName/expiresAt/materializing encoded as primitive string). combinationVersion replaces
    // clearMaterializingVersion as the suspend-gate lift dep — bumped by setEntry/markMaterializing/
    // clearEntry (covers success, error, and stale-view-clear paths).
    // Phase 91: viewName/expiresAt/clearMaterializingVersion removed; comboKey+combinationVersion added.
    // Phase 35 Plan 05 (DV-V16-13): dv deps (dvStatus, dvViewName) unchanged.
    // Phase 94 (FSCOPE-V118-03): dvFilterViewName + dvFilterMaterializing REMOVED (retired selectors);
    // comboKey/combinationVersion now drive the dv-combo path (same primitives as the table path).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    sql,
    // Phase 121 (DXIM-V124-10): load-bearing, not cosmetic. The pending -> ready transition for an
    // orphaned or unparseable custom metric leaves `sql` UNCHANGED (applyLiveMetricExpr falls back
    // to storedSql), so without this dep in the array that widget would suspend forever — it would
    // never re-fire the fetch once hydration completes. See mutation probe M4.
    metricsPending,
    filterVersion,
    comboKey,
    combinationVersion,
    dynamicViewId,
    dvStatus,
    dvViewName,
  ]);

  if (!sql?.trim()) {
    return (
      <div className="widget-placeholder">
        <span>Select a table and configure metrics to load data</span>
      </div>
    );
  }

  // Phase 121 (DXIM-V124-10): custom metrics still loading — same placeholder as the dv pending gate.
  if (metricsPending) {
    return (
      <div className="widget-placeholder">
        <span>Loading...</span>
      </div>
    );
  }

  // Phase 35 Plan 05 (DV-V16-13/14): status-aware render gates for dv-bound widgets.
  // ORDER: orphan first (highest priority — dv reference is dangling), then status branches.
  // After all dv gates, fall through to the existing loading/error/data-empty/switch chain.
  if (isOrphanDynamicView) {
    return (
      <div className="widget-placeholder widget-orphan-dynamic-view">
        <span>This dynamic view was deleted. Reconfigure the widget.</span>
      </div>
    );
  }
  if (dynamicViewId !== undefined) {
    if (dvStatus === undefined || dvStatus === "pending") {
      return (
        <div className="widget-placeholder">
          <span>Loading...</span>
        </div>
      );
    }
    if (dvStatus === "over_threshold") {
      // no_filter: no filter is applied. Offer an on-demand CTA — the server falls back
      // to the unfiltered base table when the DV is unlimited OR the base row count is
      // below max_records (otherwise it returns no_filter again → "too large").
      if (dvReason === "no_filter") {
        return (
          <div className="widget-placeholder widget-over-threshold">
            <span>No filter applied — load the full table, or apply a filter to narrow it.</span>
            <button
              type="button"
              className="widget-retry-btn"
              onClick={() => retryDynamicView(dynamicViewId)}
            >
              Load full table
            </button>
          </div>
        );
      }
      // exceeds_max_records — a filter IS applied but its result is still too large.
      return (
        <div className="widget-placeholder widget-over-threshold">
          <span>Too much data — narrow your filters to enable this view.</span>
        </div>
      );
    }
    if (dvStatus === "error") {
      return (
        <div className="widget-placeholder widget-error">
          <span>{dvError ?? "Dynamic view materialize failed"}</span>
          <button
            type="button"
            className="widget-retry-btn"
            onClick={() => retryDynamicView(dynamicViewId)}
          >
            Retry
          </button>
        </div>
      );
    }
    // dvStatus === "materialized" → fall through to existing render chain
  }

  if (loading) {
    return (
      <div className="widget-placeholder">
        <span>Loading...</span>
      </div>
    );
  }

  if (error) {
    return (
      <div className="widget-placeholder widget-error">
        <span>{error}</span>
      </div>
    );
  }

  if (data.length === 0) {
    return (
      <div className="widget-placeholder">
        <span>No data returned</span>
      </div>
    );
  }

  // Drill-down props threaded through to renderers — Plan 10-04 wiring + Phase 17-03 dashboardId.
  const drillProps = {
    widgetId: widget.id,
    tableId,
    // Phase 63 (DVDRILL-V112-01): thread the dv binding so each chart renderer's drill
    // handler routes to the dv slice when set.
    dynamicViewId,
    dashboardId,
    drillDownColumn,
    drillDownColumnType,
  };

  const chart = (() => { switch (widget.type) {
    case "bar":
      return <BarRenderer data={data} config={cfg} timeUnit={barTimeUnit} {...drillProps} />;
    case "line":
      // Phase 132 UAT (V9): a Line Chart saved with no X axis column used to plot the first raw rows
      // (repeating, unaggregated categories). Prompt for the required column instead of drawing that.
      if (lineXColumn(cfg) === "") {
        return (
          <div className="widget-placeholder" data-testid="line-needs-x">
            <span>Choose an X axis column in this chart&apos;s settings.</span>
          </div>
        );
      }
      return <LineRenderer data={data} config={cfg} categoryTruncation={lineCategoryTruncation} {...drillProps} />;
    case "pie":
      return <PieRenderer data={data} config={cfg} {...drillProps} />;
    case "scatter":
      return <ScatterRenderer data={data} config={cfg} {...drillProps} />;
    case "table":
      return <TableRenderer data={data} config={cfg} tableFilters={tableFilters} {...drillProps} />;
    case "bignumber":
      return <BigNumberRenderer data={data} config={cfg} />;
    case "heatmap":
      // Rides the shared aggregated contract (2-entry groupByColumns + AGG(metric)
      // AS value), so `data` already carries one row per (x,y) intersection and no
      // drill props are threaded — supportsDrillDown is false because a single-column
      // drill cannot express a 2-dimension cell.
      return <HeatmapRenderer data={data} config={cfg} truncation={heatmapTruncation} />;
    case "map":
      // Phase 12: MapChartRenderer reads layers from useDashboardLayersStore. Each layer carries
      // its own table_id; the renderer resolves table_id → schema.name for the WMS LAYERS param.
      // Note: map widgets are short-circuited BEFORE this component via the early-return in
      // WidgetRenderer. This branch is unreachable at runtime but serves as a documentation landmark.
      return <MapChartRenderer widget={widget} />;
    default:
      return (
        <div className="widget-placeholder">
          <span>Renderer not available for "{widget.type}"</span>
        </div>
      );
  } })();

  if (chartLimitedRows === null || widget.type === "heatmap") return chart;
  return (
    <div style={{ display: "flex", flexDirection: "column", width: "100%", height: "100%" }}>
      <div
        className="config-hint"
        data-testid="chart-limited-note"
        title={`This query returned more rows than this deployment's per-query maximum, so only the first ${chartLimitedRows.toLocaleString()} are shown. ${DEPLOYMENT_MAX_HINT}`}
        style={{
          fontSize: 10,
          padding: "1px 2px",
          margin: 0,
          whiteSpace: "nowrap",
          overflow: "hidden",
          textOverflow: "ellipsis",
          flexShrink: 0,
        }}
      >
        Limited to {chartLimitedRows.toLocaleString()} rows
      </div>
      <div style={{ flex: 1, minHeight: 0 }}>{chart}</div>
    </div>
  );
};

/* ------------------------------------------------------------------ */
/*  Shared helpers                                                     */
/* ------------------------------------------------------------------ */

// Grid/axis colors are theme-aware (useChartAxisColors) and resolved per-renderer —
// SVG stroke/fill attributes can't read CSS vars, so each chart renderer reads the hook.

/** Phase 10 DRILL-01: drill-down props threaded from AggregatedWidgetRenderer to each chart renderer. */
/** Phase 17-03: dashboardId added so dispatchDrillDown can flip materializing synchronously. */
type DrillProps = {
  widgetId: number;
  tableId: number | undefined;
  // Phase 63 (DVDRILL-V112-01): dv binding. When set, the renderer's drill handler routes
  // the click into dvFilters[dynamicViewId] instead of filters[tableId].
  dynamicViewId: number | undefined;
  dashboardId: number;
  drillDownColumn: string;
  drillDownColumnType: DrillDownDataType;
};

/**
 * Resolve the x (category) and y (value) keys from config.
 * The generated SQL uses `groupByColumn` as the first column and `value` as the alias.
 */
function resolveKeys(data: Row[], config: Record<string, unknown>) {
  const keys = Object.keys(data[0] ?? {});
  const groupBy = config.groupByColumn as string;
  const x = groupBy && keys.includes(groupBy) ? groupBy : keys[0] ?? "x";
  const y = keys.includes("value") ? "value" : keys[1] ?? "y";
  return { x, y };
}

/**
 * Drill target for AGGREGATED charts (bar/line/area/pie). Their rows are shaped
 * `{ <groupByColumn>: category, value: n }`, so the only column a click can meaningfully
 * filter on is the group-by column — that IS the clicked category. A separately-configured
 * `drillDownColumn` that differs from the group-by column is absent from the aggregated row,
 * so reading it yields `undefined` (the filter then shows `= 'undefined'` and matches nothing).
 * Always prefer the group-by column; keep the persisted type only when the two agree, else
 * infer from the clicked value (categorical group-bys → string, numeric → number).
 */
export function resolveAggregatedDrillTarget(
  row: Row | undefined,
  groupByColumn: string,
  drillDownColumn: string,
  drillDownColumnType: DrillDownDataType,
): { column: string; value: unknown; dataType: DrillDownDataType } {
  const column = groupByColumn || drillDownColumn;
  const value = row?.[column];
  const dataType: DrillDownDataType =
    column === drillDownColumn
      ? drillDownColumnType
      : typeof value === "number"
        ? "number"
        : "string";
  return { column, value, dataType };
}

/* ------------------------------------------------------------------ */
/*  Chart renderers                                                    */
/* ------------------------------------------------------------------ */

const BarRenderer = ({
  data,
  config,
  widgetId,
  tableId,
  dynamicViewId,
  dashboardId,
  drillDownColumn,
  drillDownColumnType,
  timeUnit = null,
}: { data: Row[]; config: Record<string, unknown>; timeUnit?: BarTimeUnit | null } & DrillProps) => {
  const { grid: GRID_COLOR, axis: AXIS_COLOR } = useChartAxisColors();
  // Phase 77 Plan 02 (COLAPPLY-V115-02): configVersion subscription forces re-render on label/format edit.
  const configVersion = useColumnDisplayConfigStore((s) => s.configVersion);
  void configVersion; // referenced to prevent tree-shaking; reactive via subscription
  const { loadConfig } = useColumnDisplayConfigStore.getState();
  useEffect(() => {
    if (tableId !== undefined) loadConfig(tableId);
  }, [tableId, loadConfig]);
  // Custom-metric label subscription: a custom metric has no metricColumn (keyed by
  // metricId), so its axis title / series name must come from the metric's stored label.
  const customMetricsConfigVersion = useCustomMetricsStore((s) => s.configVersion);
  void customMetricsConfigVersion; // reactive via subscription
  useEffect(() => {
    if (tableId !== undefined) useCustomMetricsStore.getState().loadConfig(tableId).catch(() => {});
  }, [tableId]);
  const groupByColumn = (config.groupByColumn as string) || "";
  const metricColumn = (config.metricColumn as string) || "";
  const valueColumn = valueFormatColumn(metricColumn, config.aggregation); // a count ignores the column format
  const metricId = config.metricId as number | undefined;
  // Effective metric label: custom → the stored metric label; real column → its display label, else
  // "<Aggregation> of <column>" (142 UAT: the line chart's rule, so a COUNT bar never reads as the raw column).
  const metricLabel = isCustomSelection(metricId)
    ? (resolveMetricLabel(metricId, tableId) ?? "")
    : (tableId !== undefined && (metricColumn || isCountAll(config.aggregation))
      ? resolveLineMetricTitle({ columnLabel: resolveLabel(tableId, metricColumn), metricColumn, aggregation: config.aggregation as string | undefined })
      : "");
  const { x, y } = resolveKeys(data, config);
  const color = (config.color as string) || DEFAULT_BAR_COLOR;

  // Phase 102 (BARGRP-V119-02/03/04): multi-column group-by → N <Bar> series.
  const groupByColumns = (config.groupByColumns as string[] | undefined) ?? [];
  const multiSeries = isMultiColumnBarGroupBy(config);
  // Quick 261116-bti: time-bucketed rows arrive newest-first (ORDER BY … DESC keeps the latest
  // periods under LIMIT) — plot them oldest → newest. Untouched when the bar is not time-bucketed.
  const timeXCol = groupByColumns.filter(Boolean)[0] || groupByColumn;
  data = timeUnit ? sortLineRowsByX(data, (r) => (r as Record<string, unknown>)[timeXCol]) : data;
  const maxCap = useAuthStore((s) => s.maxBarGroupBySeriesCap);
  const colorTheme = (config.colorTheme as string) ?? DEFAULT_COLOR_THEME;
  // Compute pivot only when multiSeries; single-series path is untouched.
  const pivotInput = multiSeries ? toBarPivotInput(data as Record<string, unknown>[], groupByColumns) : [];
  const top = multiSeries
    ? selectTopSeries(pivotInput, { max: maxCap })
    : { series: [] as string[], truncated: false, total: 0 };
  const chartData = multiSeries ? pivotSeriesRows(pivotInput, top.series) : data;
  const seriesColors = multiSeries
    ? seriesPaletteColors(colorTheme, top.series.length, DEFAULT_COLOR_THEME, config.reverseColors === true)
    : [];
  const stacked = config.stacked === true;
  // x key: "bucket" in multi mode (pivotSeriesRows output), else resolved single-series x.
  const xKey = multiSeries ? "bucket" : x;
  // scaleProps: in multi mode compute over flattened series values; single mode unchanged.
  void BAR_SERIES_SEPARATOR; // referenced to prevent tree-shaking (compound series label via toBarPivotInput)
  const radius = (config.barRadius as number) ?? 4;
  const showGrid = config.showGrid !== false;
  const showLegend = config.showLegend !== false;
  const showTooltip = config.showTooltip !== false;
  const showValueLabels = config.showValueLabels === true;
  const horizontal = config.horizontal === true; // horizontal bars (Recharts layout="vertical")
  // Minimum bar thickness (px). When many categories would otherwise squeeze bars too thin to
  // read, size the category axis so each bar clears this minimum and let the chart scroll along
  // that axis (width for vertical bars, height for horizontal). 0 = disabled → fit-to-container
  // (the byte-identical pre-existing path). Stacked series share one column, so they don't
  // multiply the per-category thickness; clustered (multi-series) bars do.
  const minBarSize = Math.max(0, Number(config.minBarSize) || 0);
  const barsPerCategory = multiSeries && !stacked ? Math.max(1, top.series.length) : 1;
  // Each category needs room for its bars at minBarSize plus a gap (half a bar, min 8px).
  const neededCategoryPx =
    minBarSize > 0
      ? Math.ceil(chartData.length * (barsPerCategory * minBarSize + Math.max(minBarSize * 0.5, 8)))
      : 0;
  const scrollActive = neededCategoryPx > 0;
  // Axis titles are SEMANTIC, not physical: categoryTitle = the grouping dimension,
  // valueTitle = the metric. They follow the DATA so flipping orientation moves each title
  // to whichever axis now carries it (xAxisLabel = category, yAxisLabel = value by default).
  const categoryTitle = (config.xAxisLabel as string) || (tableId !== undefined && groupByColumn ? resolveLabel(tableId, groupByColumn) : "");
  const valueTitle = (config.yAxisLabel as string) || metricLabel;
  // Map to the physical axes: vertical → bottom=category, left=value;
  // horizontal → bottom=value, left=category.
  const bottomTitle = horizontal ? valueTitle : categoryTitle;
  const leftTitle = horizontal ? categoryTitle : valueTitle;
  // Axis title objects positioned for their physical axis (or undefined when blank).
  const bottomLabelObj = bottomTitle
    ? { value: bottomTitle, position: "insideBottom" as const, offset: -4, fill: AXIS_COLOR, fontSize: 11 }
    : undefined;
  const leftLabelObj = leftTitle
    ? { value: leftTitle, angle: -90, position: "insideLeft" as const, fill: AXIS_COLOR, fontSize: 11, style: { textAnchor: "middle" as const } }
    : undefined;

  // Phase 10 DRILL-04: dim-peers transient — non-active <Cell> elements drop to 0.3
  // fillOpacity for 300ms before addFilter dispatch (PITFALL C-03 sequencing).
  const [clickedElement, setClickedElement] = useState<unknown>(null);
  // Clear local clicked state when data arrives (refetch completed)
  useEffect(() => {
    setClickedElement(null);
  }, [data]);

  const drillEnabled =
    !!drillDownColumn && (tableId !== undefined || dynamicViewId !== undefined);
  const wrapperStyle = { cursor: drillEnabled ? "pointer" : "default" };

  const handleChartClick = (nextState: unknown) => {
    if (!drillEnabled) return;
    const payload = (nextState as { activePayload?: Array<{ payload?: Row }> } | null)
      ?.activePayload?.[0]?.payload;
    if (!payload) return;
    // Quick 261116-bti: a time bucket is a RANGE — drill `between` its first and last instant
    // (an equality on the bucket start would match only rows at exactly that instant).
    if (timeUnit) {
      const bucket = (payload as Record<string, unknown>)[multiSeries ? "bucket" : x];
      const range = bucket != null ? barTimeBucketRange(String(bucket), timeUnit) : null;
      if (!range) return;
      setClickedElement(bucket);
      setTimeout(() => {
        dispatchDrillDown({
          tableId, dynamicViewId, dashboardId, column: timeXCol, value: range,
          dataType: "datetime", operator: "between", widgetId,
        });
      }, 300);
      return;
    }
    // Phase 102 (BARGRP-V119-02): multi-series drill — bucket is the col1 category,
    // column is groupByColumns[0] (never the synthetic "bucket" key).
    if (multiSeries) {
      const value = (payload as Record<string, unknown>)["bucket"];
      const column = groupByColumns[0] ?? "";
      setClickedElement(value);
      setTimeout(() => {
        dispatchDrillDown({
          tableId,
          dynamicViewId,
          dashboardId,
          column,
          value,
          dataType: typeof value === "number" ? "number" : "string",
          widgetId,
        });
      }, 300);
      return;
    }
    // Aggregated chart → drill on the group-by column (the clicked category), never a
    // diverged drillDownColumn that isn't in the aggregated row (would filter `= 'undefined'`).
    const { column, value, dataType } = resolveAggregatedDrillTarget(
      payload, groupByColumn, drillDownColumn, drillDownColumnType,
    );
    // 1. dim-peers transient (PITFALL C-03 sequencing)
    setClickedElement(value);
    // 2. dispatch addFilter after 300ms — gives the dim render visible time before
    //    Phase 9 data-clear → loading state takes over.
    setTimeout(() => {
      dispatchDrillDown({
        tableId,
        dynamicViewId,
        dashboardId,
        column,
        value,
        dataType,
        widgetId,
      });
    }, 300);
  };

  // Phase 101 (YAXIS-V119-01/02/03/04): Y-axis scale. Bar defaultConfig is "" (not undefined),
  // so coalesce "" → undefined to hit the no-props path (byte-identical when unset).
  const yAxisScale = ((config.yAxisScale as ("zero" | "smart" | "log" | "")) || undefined);
  // Phase 102: multi-series scaleProps computed over ALL series values (flattened);
  // single-series path byte-identical to pre-102 (unchanged formula).
  const scaleValues = multiSeries
    ? chartData.flatMap((row) => top.series.map((sk) => Number((row as Record<string, unknown>)[sk])))
    : data.map((r) => Number((r as Record<string, unknown>)[y]));
  const scaleProps = yAxisScaleProps(yAxisScale, scaleValues);
  const valueAxisMaxAbs = scaleValues.reduce((m, n) => (Number.isFinite(n) ? Math.max(m, Math.abs(n)) : m), 0);

  // Phase 87 (UAT): value-axis number format — per-widget override → bound metric column
  // default → raw. Mirrors the timeline/line hybrid; unconfigured bars keep their raw tick
  // appearance. Applied to the VALUE axis (YAxis when vertical, XAxis when horizontal).
  const yAxisFormatSpec = config.yAxisFormat as FormatSpec | undefined;
  const valueAxisTickFormatter = (v: unknown): string => {
    if (yAxisFormatSpec) return String(buildFormatter(yAxisFormatSpec)(v) ?? v);
    if (tableId !== undefined && valueColumn) {
      const out = resolveAxisFormatter(tableId, valueColumn, valueAxisMaxAbs)(v);
      if (out !== v) return String(out);
    }
    const countTick = countTickFormatter(config.aggregation);
    if (countTick && typeof v === "number") return countTick(v);
    return v == null ? "" : String(v);
  };
  // Size the vertical value axis to its formatted labels so short SI ticks ("1.2M") reclaim
  // left-edge space; recharts 2.x YAxis width is a fixed number (no "auto").
  const valueAxisWidth = estimateValueAxisWidth(
    scaleValues,
    valueAxisTickFormatter,
  );
  // Vertical bars show every category label, tilting them when they do not fit flat (Recharts would
  // otherwise drop labels silently). Measure the outer wrapper, as the line chart does.
  const barWrapRef = useRef<HTMLDivElement>(null);
  const [barWrapW, setBarWrapW] = useState(0);
  useEffect(() => {
    const el = barWrapRef.current;
    if (!el || typeof ResizeObserver === "undefined") return; // jsdom has none -> width unknown -> fallback
    const ro = new ResizeObserver(() => setBarWrapW(el.clientWidth));
    ro.observe(el);
    setBarWrapW(el.clientWidth);
    return () => ro.disconnect();
  }, []);
  const barPlotWidthPx = Math.max(0, barWrapW - valueAxisWidth - (leftTitle ? 16 : 0) - 10);
  // Quick 261116-bti: time buckets are labelled at their interval's granularity ("2015 Q1", "Mar 5").
  const timeWithYear = timeUnit ? bucketsSpanYears(chartData.map((r) => String(r[xKey] ?? ""))) : false;
  const categoryText = (v: unknown): string =>
    timeUnit && v != null ? formatTimelineTick(String(v), timeUnit, { withYear: timeWithYear }) : categoryLabel(v);
  const barMaxLabelChars = chartData.reduce((m, r) => Math.max(m, categoryText(r[xKey]).length), 0);
  const barXLayout = computeBarXAxisLayout({ n: chartData.length, plotWidthPx: barPlotWidthPx, maxLabelChars: barMaxLabelChars });
  const barCategoryTick = (v: unknown): string => (barXLayout.tilt ? truncateBarLabel(categoryText(v)) : categoryText(v));

  const chartEl = (
    <ResponsiveContainer width="100%" height="100%">
      <BarChart
        data={chartData}
        layout={horizontal ? "vertical" : "horizontal"}
        margin={{
          top: 8,
          right: 10,
          left: horizontal ? 8 : 0,
          // Extra bottom room for the axis title so it clears the tick labels AND the
          // legend below it (was 8 — the title crowded the legend).
          bottom: bottomTitle ? 22 : 0,
        }}
        onClick={handleChartClick}
        style={wrapperStyle}
      >
        {showGrid && <CartesianGrid stroke={GRID_COLOR} vertical={horizontal} horizontal={!horizontal} />}
        {horizontal ? (
          <>
            <XAxis type="number" stroke={AXIS_COLOR} tick={{ fontSize: 11 }} label={bottomLabelObj} tickFormatter={valueAxisTickFormatter} {...scaleProps} />
            <YAxis type="category" dataKey={xKey} stroke={AXIS_COLOR} tick={{ fontSize: 11 }} tickFormatter={categoryText} width={leftTitle ? 104 : 90} label={leftLabelObj} />
          </>
        ) : (
          <>
            <XAxis
              dataKey={xKey}
              stroke={AXIS_COLOR}
              tick={{ fontSize: 11 }}
              tickFormatter={barCategoryTick}
              label={bottomLabelObj}
              height={barXLayout.xAxisHeight}
              {...(barXLayout.showAll ? { interval: 0 } : {})}
              {...(barXLayout.tilt ? { angle: -45, textAnchor: "end" as const } : {})}
            />
            <YAxis stroke={AXIS_COLOR} tick={{ fontSize: 11 }} width={valueAxisWidth + (leftTitle ? 16 : 0)} label={leftLabelObj} tickFormatter={valueAxisTickFormatter} {...scaleProps} />
          </>
        )}
        {showTooltip && (
          <Tooltip
            {...RECHARTS_TOOLTIP_PROPS}
            // recharts' default bar hover cursor is an opaque light-gray band (reads as a
            // glaring white block in dark mode). Use a subtle theme-aware fill (--color-chart-axis
            // via useChartAxisColors) at low opacity so the hovered-category highlight follows
            // the active theme/brand instead.
            cursor={{ fill: AXIS_COLOR, fillOpacity: 0.12 }}
            content={<ColumnFormatTooltip tableId={tableId} groupByColumn={multiSeries ? (groupByColumns[0] ?? "") : groupByColumn} metricColumn={metricColumn} aggregation={config.aggregation as string | undefined} formatCategory={timeUnit ? categoryText : undefined} />}
          />
        )}
        {/* One series repeats the chart title, so only a multi-series bar shows its legend (as the timeline does). */}
        {showLegend && multiSeries && <Legend formatter={legendTextFormatter} wrapperStyle={{ paddingTop: bottomTitle ? 14 : 6, fontSize: 11 }} />}
        {/* Phase 102 (BARGRP-V119-02): multi-series path — N <Bar> elements, no <Cell>/<LabelList>. */}
        {multiSeries ? (
          top.series.map((sk, i) => (
            <Bar
              key={`series_${sk}`}
              dataKey={sk}
              name={sk}
              fill={toCssColor(seriesColors[i] ?? seriesColors[0] ?? "FF66C2A5")}
              radius={stacked ? 0 : (horizontal ? [0, radius, radius, 0] : [radius, radius, 0, 0])}
              {...(stacked ? { stackId: "stacked" } : {})}
              isAnimationActive={false}
            />
          ))
        ) : (
          /* Single-series path — BYTE-IDENTICAL to pre-102 (BARGRP-V119-04 backward-compat). */
          <Bar
            dataKey={y}
            fill={color}
            radius={horizontal ? [0, radius, radius, 0] : [radius, radius, 0, 0]}
            name={(config.yFieldLabel as string) || metricLabel || y}
          >
            {showValueLabels && (
              <LabelList
                dataKey={y}
                position={horizontal ? "right" : "top"}
                fill={AXIS_COLOR}
                fontSize={11}
                // Phase 77 follow-up (COLAPPLY-V115-02): run on-bar value labels through the
                // column formatter for consistency with the tooltip + pie slice labels. When no
                // format spec is set, resolveFormatter is identity → fall back to the prior
                // toLocaleString() default (thousands separator) so unconfigured bars look unchanged.
                formatter={(v: unknown) => {
                  if (tableId !== undefined && valueColumn) {
                    const out = resolveFormatter(tableId, valueColumn)(v);
                    if (out !== v) return String(out); // a real format spec was applied
                  }
                  return typeof v === "number" ? v.toLocaleString() : String(v ?? "");
                }}
              />
            )}
            {data.map(row => (
              <Cell
                key={String(row[x])}
                fill={color}
                fillOpacity={
                  clickedElement !== null
                    ? String(row[x]) === String(clickedElement)
                      ? 1.0
                      : 0.3
                    : 1.0
                }
              />
            ))}
          </Bar>
        )}
      </BarChart>
    </ResponsiveContainer>
  );

  return (
    // Bulletproof fill: a relative full-height box with an absolutely-positioned inset:0
    // child gives ResponsiveContainer a concrete pixel-sized parent, so the chart fills the
    // widget body even when the flex percentage-height chain resolves late. Phase 87 (UAT) —
    // plain height:100% left dead space below the bars.
    <div ref={barWrapRef} data-testid="bar-chart" style={{ position: "relative", width: "100%", height: "100%", display: "flex", flexDirection: "column" }}>
    {/* Phase 102 (BARGRP-V119-03): truncation note — takes its own row above the plot (flex column) so it never overlaps the chart (UAT gap). */}
    {multiSeries && top.truncated && (
      <div className="config-hint" data-testid="bar-truncated-note" style={{ color: "var(--accent-text)", fontSize: 11, padding: "2px 6px", flexShrink: 0 }}>
        Showing top {maxCap} of {top.total} series
      </div>
    )}
    {scrollActive ? (
      // Min-bar-size path: the chart region scrolls along the category axis so each bar clears
      // minBarSize. The inner box uses min-width/min-height so it fills the widget when the bars
      // DO fit (no scrollbar) and grows past it (scrollbar appears) only when they don't.
      <div
        data-testid="bar-scroll-region"
        style={{
          flex: "1 1 auto",
          minHeight: 0,
          overflowX: horizontal ? "hidden" : "auto",
          overflowY: horizontal ? "auto" : "hidden",
        }}
      >
        <div
          style={
            horizontal
              ? { width: "100%", height: "100%", minHeight: neededCategoryPx }
              : { width: "100%", height: "100%", minWidth: neededCategoryPx }
          }
        >
          {chartEl}
        </div>
      </div>
    ) : (
      /* Chart region: flexes to fill the space below the note; the absolute-inset child keeps the bulletproof ResponsiveContainer fill. */
      <div style={{ position: "relative", flex: "1 1 auto", minHeight: 0 }}>
        <div style={{ position: "absolute", inset: 0 }}>
          {chartEl}
        </div>
      </div>
    )}
    </div>
  );
};

const LINE_Y_AXIS_MAX_PX = 160;

const LineRenderer = ({
  data,
  config,
  categoryTruncation,
  widgetId,
  tableId,
  dynamicViewId,
  dashboardId,
  drillDownColumn,
  drillDownColumnType,
}: { data: Row[]; config: Record<string, unknown>; categoryTruncation?: LineCategoryTruncation | null } & DrillProps) => {
  const { grid: GRID_COLOR, axis: AXIS_COLOR } = useChartAxisColors();
  // Phase 77 Plan 02 (COLAPPLY-V115-02): configVersion subscription forces re-render on label/format edit.
  const configVersion = useColumnDisplayConfigStore((s) => s.configVersion);
  void configVersion; // referenced to prevent tree-shaking; reactive via subscription
  const { loadConfig } = useColumnDisplayConfigStore.getState();
  useEffect(() => {
    if (tableId !== undefined) loadConfig(tableId);
  }, [tableId, loadConfig]);
  // Custom-metric label subscription (ported from BarRenderer): a custom metric has no
  // metricColumn (keyed by metricId), so its axis title / series name comes from the stored label.
  const customMetricsConfigVersion = useCustomMetricsStore((s) => s.configVersion);
  void customMetricsConfigVersion; // reactive via subscription
  useEffect(() => {
    if (tableId !== undefined) useCustomMetricsStore.getState().loadConfig(tableId).catch(() => {});
  }, [tableId]);
  const groupByColumn = (config.groupByColumn as string) || "";
  const metricColumn = (config.metricColumn as string) || "";
  const valueColumn = valueFormatColumn(metricColumn, config.aggregation); // a count ignores the column format
  const metricId = config.metricId as number | undefined;
  const { x, y } = resolveKeys(data, config);
  const color = (config.color as string) || DEFAULT_LINE_COLOR;
  const strokeWidth = (config.strokeWidth as number) ?? 2;
  const curved = config.curved !== false;
  const showDots = config.showDots !== false;
  const fillArea = config.fillArea === true;
  const showGrid = config.showGrid !== false;
  const showLegend = config.showLegend !== false;
  const showTooltip = config.showTooltip !== false;
  const gradientId = `area-fill-${y}`;

  // Phase 132 (LINE-V126-01): a second Group By column makes N series, exactly as the bar chart's
  // pivot does. Blank builder rows are dropped (lineGroupByColumns) so they never make a phantom series.
  const groupByColumns = lineGroupByColumns(config);
  const multiSeries = groupByColumns.length >= 2;
  const maxCap = useAuthStore((s) => s.maxBarGroupBySeriesCap);
  const pivotInput = multiSeries ? toBarPivotInput(data as Record<string, unknown>[], groupByColumns) : [];
  const top = multiSeries
    ? selectTopSeries(pivotInput, { max: maxCap })
    : { series: [] as string[], truncated: false, total: 0 };
  // D-08: X ascending. A legacy chart with no configured X keeps the query's order.
  const xConfigured = lineXColumn(config) !== "";
  const chartData: Row[] = multiSeries
    ? sortLineRowsByX(pivotSeriesRows(pivotInput, top.series) as Row[], (r) => r.bucket)
    : xConfigured
      ? sortLineRowsByX(data, (r) => r[x])
      : data;
  const xKey = multiSeries ? "bucket" : x;
  // The pivot stringifies X buckets; keep the raw value so a click can drill with its real type.
  const rawXByBucket = multiSeries
    ? new Map(data.map((r) => [String(r[groupByColumns[0]]), r[groupByColumns[0]]] as const))
    : null;
  // D-11: Line has no colour-theme control; multi-series always uses the default (Set2) theme.
  const seriesColors = multiSeries
    ? themeColorsFor(getCbColorTheme(DEFAULT_COLOR_THEME)!, Math.max(1, top.series.length))
    : [];
  // D-09: the legend / Y title never says "value".
  const yTitle = resolveLineMetricTitle({
    yFieldLabel: config.yFieldLabel as string | undefined,
    customLabel: isCustomSelection(metricId) ? resolveMetricLabel(metricId, tableId) : null,
    columnLabel: tableId !== undefined && metricColumn ? resolveLabel(tableId, metricColumn) : null,
    metricColumn,
    aggregation: config.aggregation as string | undefined,
    fallbackKey: y,
  });
  const valueAxisMaxAbs = chartData.reduce((m, r) => {
    for (const k of multiSeries ? top.series : [y]) { const n = Number((r as Record<string, unknown>)[k]); if (Number.isFinite(n)) m = Math.max(m, Math.abs(n)); }
    return m;
  }, 0);
  const valueAxisTickFormatter = (v: unknown): string => {
    if (tableId !== undefined && valueColumn) {
      const out = resolveAxisFormatter(tableId, valueColumn, valueAxisMaxAbs)(v);
      if (out !== v) return String(out);
    }
    const countTick = countTickFormatter(config.aggregation);
    if (countTick && typeof v === "number") return countTick(v);
    return v == null ? "" : String(v);
  };

  // Phase 10 DRILL-04: clickedElement state is preserved across line/area branches
  // for consistency, though Recharts Line/Area do not support per-point opacity easily —
  // the user feedback comes from the filter bar chip + toast + the chart-card's data
  // refetch. The 300ms setTimeout is preserved across chart types per PITFALL C-03.
  const [, setClickedElement] = useState<unknown>(null);
  useEffect(() => {
    setClickedElement(null);
  }, [data]);

  const drillEnabled =
    !!drillDownColumn && (tableId !== undefined || dynamicViewId !== undefined);
  const wrapperStyle = { cursor: drillEnabled ? "pointer" : "default" };

  const handleChartClick = (nextState: unknown) => {
    if (!drillEnabled) return;
    const payload = (nextState as { activePayload?: Array<{ payload?: Row }> } | null)
      ?.activePayload?.[0]?.payload;
    if (!payload) return;
    // Aggregated chart → drill on the group-by / x-dimension column (the clicked category).
    // Phase 132 (D-10, LINE-V126-04): multi-series drill = the multi-series bar's: column 1 = clicked X,
    // series column never filtered, 300 ms. The pivot stringifies buckets, so map back to the RAW X
    // value and let resolveAggregatedDrillTarget apply column 1's persisted type (numeric X stays a number).
    if (multiSeries) {
      const column = groupByColumns[0];
      const bucket = String((payload as Record<string, unknown>)["bucket"] ?? "");
      const raw = rawXByBucket && rawXByBucket.has(bucket) ? rawXByBucket.get(bucket) : bucket;
      const { value, dataType } = resolveAggregatedDrillTarget({ [column]: raw }, column, drillDownColumn, drillDownColumnType);
      setClickedElement(value);
      setTimeout(() => {
        dispatchDrillDown({ tableId, dynamicViewId, dashboardId, column, value, dataType, widgetId });
      }, 300);
      return;
    }
    const { column, value, dataType } = resolveAggregatedDrillTarget(
      payload, groupByColumn, drillDownColumn, drillDownColumnType,
    );
    setClickedElement(value);
    // PITFALL C-03 sequencing: dispatch addFilter after 300ms.
    setTimeout(() => {
      dispatchDrillDown({
        tableId,
        dynamicViewId,
        dashboardId,
        column,
        value,
        dataType,
        widgetId,
      });
    }, 300);
  };

  const chartMargin = { top: 10, right: 10, left: 0, bottom: 0 };
  // Measure the OUTER wrapper (never the inner scroll box, or tilt/scroll would oscillate as it grows).
  const wrapRef = useRef<HTMLDivElement>(null);
  const [wrapW, setWrapW] = useState(0);
  useEffect(() => {
    const el = wrapRef.current;
    if (!el || typeof ResizeObserver === "undefined") return; // jsdom has none -> width unknown -> fallback
    const ro = new ResizeObserver(() => setWrapW(el.clientWidth));
    ro.observe(el);
    setWrapW(el.clientWidth);
    return () => ro.disconnect();
  }, []);
  // Phase 132 UAT (V9): size the value axis to its formatted tick labels, as BarRenderer does; a fixed
  // 72px clipped long formats ("40,000.00000"). Only finite numbers count (Number(null) would read as 0).
  const yValueKeys = multiSeries ? top.series : [y];
  const yValues: number[] = [];
  for (const r of chartData) for (const k of yValueKeys) { const v = r[k]; if (typeof v === "number" && Number.isFinite(v)) yValues.push(v); }
  // Cap 160 (not the bar's 80): an 80px cap still clipped labels like "40,000.00000" (~95px). +16 for the rotated title.
  const Y_AXIS_WIDTH = estimateValueAxisWidth(yValues, (v) => valueAxisTickFormatter(v), LINE_Y_AXIS_MAX_PX) + 16;
  const plotWidthPx = Math.max(0, wrapW - Y_AXIS_WIDTH - chartMargin.left - chartMargin.right);
  const maxLabelChars = chartData.reduce((m, r) => Math.max(m, String(r[xKey] ?? "").length), 0);
  const layout = computeLineXAxisLayout({ n: chartData.length, plotWidthPx, maxLabelChars });
  const yAxisEl = (
    <YAxis
      stroke={AXIS_COLOR}
      tick={{ fontSize: 11, fill: AXIS_COLOR }}
      width={Y_AXIS_WIDTH}
      tickFormatter={valueAxisTickFormatter}
      label={{ value: yTitle, angle: -90, position: "insideLeft", fill: AXIS_COLOR, fontSize: 11, style: { textAnchor: "middle" } }}
    />
  );
  const xAxisEl = (
    <XAxis
      dataKey={xKey}
      stroke={AXIS_COLOR}
      interval={0}
      tick={{ fontSize: 11, fill: AXIS_COLOR }}
      tickFormatter={categoryLabel}
      height={layout.xAxisHeight}
      {...(layout.tilt ? { angle: -45, textAnchor: "end" as const } : {})}
    />
  );
  const tooltipEl = showTooltip ? (
    <Tooltip
      {...RECHARTS_TOOLTIP_PROPS}
      content={
        <ColumnFormatTooltip
          tableId={tableId}
          groupByColumn={multiSeries ? groupByColumns[0] : groupByColumn}
          metricColumn={metricColumn}
          aggregation={config.aggregation as string | undefined}
          multiSeries={multiSeries}
          metricTitle={multiSeries ? undefined : yTitle}
        />
      }
    />
  ) : null;
  const legendEl = showLegend && multiSeries ? <Legend formatter={legendTextFormatter} wrapperStyle={{ paddingTop: 6, fontSize: 11 }} /> : null;
  const gridEl = showGrid ? <CartesianGrid stroke={GRID_COLOR} vertical={false} /> : null;

  const chart = multiSeries ? (
    <LineChart data={chartData} margin={chartMargin} onClick={handleChartClick} style={wrapperStyle}>
      {gridEl}
      {xAxisEl}
      {yAxisEl}
      {tooltipEl}
      {legendEl}
      {top.series.map((sk, i) => (
        <Line
          key={`series_${sk}`}
          type={curved ? "monotone" : "linear"}
          dataKey={sk}
          name={sk}
          stroke={toCssColor(seriesColors[i] ?? seriesColors[0] ?? "FF66C2A5")}
          strokeWidth={strokeWidth}
          connectNulls={false}
          isAnimationActive={false}
          dot={makeLineDot(showDots, chartData.length > LINE_DOT_DENSITY_MAX)}
          activeDot={{ r: 5 }}
        />
      ))}
    </LineChart>
  ) : fillArea ? (
    <AreaChart data={chartData} margin={chartMargin} onClick={handleChartClick} style={wrapperStyle}>
      <defs>
        <linearGradient id={gradientId} x1="0" x2="0" y1="0" y2="1">
          <stop offset="5%" stopColor={color} stopOpacity={0.5} />
          <stop offset="95%" stopColor={color} stopOpacity={0.05} />
        </linearGradient>
      </defs>
      {gridEl}
      {xAxisEl}
      {yAxisEl}
      {tooltipEl}
      {legendEl}
      <Area
        type={curved ? "monotone" : "linear"}
        dataKey={y}
        stroke={color}
        fill={`url(#${gradientId})`}
        strokeWidth={strokeWidth}
        dot={showDots ? { r: 3 } : false}
        name={yTitle}
      />
    </AreaChart>
  ) : (
    <LineChart data={chartData} margin={chartMargin} onClick={handleChartClick} style={wrapperStyle}>
      {gridEl}
      {xAxisEl}
      {yAxisEl}
      {tooltipEl}
      {legendEl}
      <Line
        type={curved ? "monotone" : "linear"}
        dataKey={y}
        stroke={color}
        strokeWidth={strokeWidth}
        dot={showDots ? { r: 3 } : false}
        name={yTitle}
      />
    </LineChart>
  );
  const responsiveChart = (
    <ResponsiveContainer width="100%" height="100%">
      {chart}
    </ResponsiveContainer>
  );

  return (
    <div
      data-testid="line-chart"
      ref={wrapRef}
      style={{ position: "relative", width: "100%", height: "100%", display: "flex", flexDirection: "column" }}
    >
      {multiSeries && top.truncated && (
        <div
          className="config-hint"
          data-testid="line-truncated-note"
          style={{ color: "var(--accent-text)", fontSize: 11, padding: "2px 6px", flexShrink: 0 }}
        >
          Showing top {maxCap} of {top.total} series
        </div>
      )}
      {categoryTruncation && (
        <div
          className="config-hint"
          data-testid="line-categories-note"
          title={LINE_CATEGORY_NOTE_TITLE}
          style={{ color: "var(--accent-text)", fontSize: 11, padding: "2px 6px", flexShrink: 0 }}
        >
          {lineCategoryNoteText({ shown: chartData.length, total: categoryTruncation.totalCategories })}
        </div>
      )}
      {layout.scroll ? (
        <div data-testid="line-scroll-region" style={{ flex: "1 1 auto", minHeight: 0, overflowX: "auto", overflowY: "auto" }}>
          <div style={{ width: "100%", height: "100%", minWidth: layout.minInnerWidth, minHeight: layout.minInnerHeight }}>{responsiveChart}</div>
        </div>
      ) : (
        <div data-testid="line-plot-region" style={{ position: "relative", flex: "1 1 auto", minHeight: 0, overflowY: "auto" }}>
          <div style={{ position: "absolute", inset: 0, minHeight: layout.minInnerHeight }}>{responsiveChart}</div>
        </div>
      )}
    </div>
  );
};

// Phase 132 (D-06/D-11): per-point dot for multi-series lines. A point whose neighbours are both
// missing has no line segment, so it is drawn REGARDLESS of density (else it is invisible);
// otherwise dots follow showDots and hide when the X axis is dense. Recharts maps EVERY point,
// including missing ones (cx/cy null), and its DotType requires an element, so return <g/>.
function makeLineDot(showDots: boolean, dense: boolean) {
  return (p: {
    key?: string;
    cx?: number | null;
    cy?: number | null;
    index: number;
    points?: ReadonlyArray<{ y?: number | null }>;
    stroke?: string;
  }): ReactElement => {
    const { key, cx, cy, index, points = [], stroke } = p;
    if (cx == null || cy == null) return <g key={key} />;
    if (isIsolatedLinePoint(points, index) || (showDots && !dense)) {
      return <circle key={key} cx={cx} cy={cy} r={3} fill={stroke} stroke={stroke} />;
    }
    return <g key={key} />;
  };
}

const PieRenderer = ({
  data,
  config,
  widgetId,
  tableId,
  dynamicViewId,
  dashboardId,
  drillDownColumn,
  drillDownColumnType,
}: { data: Row[]; config: Record<string, unknown> } & DrillProps) => {
  // Phase 77 Plan 02 (COLAPPLY-V115-02): configVersion subscription forces re-render on label/format edit.
  const configVersion = useColumnDisplayConfigStore((s) => s.configVersion);
  void configVersion; // referenced to prevent tree-shaking; reactive via subscription
  const { loadConfig } = useColumnDisplayConfigStore.getState();
  useEffect(() => {
    if (tableId !== undefined) loadConfig(tableId);
  }, [tableId, loadConfig]);
  const groupByColumn = (config.groupByColumn as string) || "";
  const metricColumn = (config.metricColumn as string) || "";
  const valueColumn = valueFormatColumn(metricColumn, config.aggregation); // a count ignores the column format
  const { x: nameKey, y: valueKey } = resolveKeys(data, config);
  const innerRadius = (config.innerRadius as number) ?? 0;
  const padAngle = (config.padAngle as number) ?? 2;
  const showLegend = config.showLegend !== false;
  const showTooltip = config.showTooltip !== false;

  const colors = [
    config.color1, config.color2, config.color3,
    config.color4, config.color5, config.color6,
  ].filter(Boolean) as string[];
  const palette = colors.length > 0 ? colors : DEFAULT_CHART_PALETTE;

  // Phase 10 DRILL-04: dim-peers transient via per-Cell fillOpacity comparison
  // against clickedElement (the nameKey value of the clicked slice).
  const [clickedElement, setClickedElement] = useState<unknown>(null);
  useEffect(() => {
    setClickedElement(null);
  }, [data]);

  const drillEnabled =
    !!drillDownColumn && (tableId !== undefined || dynamicViewId !== undefined);
  const wrapperStyle = { cursor: drillEnabled ? "pointer" : "default" };

  // Slice value → display string: prefer the metric column formatter (matches the tooltip),
  // else a plain number capped at 2 decimals so raw floats ("15.53458581142423") don't leak.
  const formatSliceValue = (v: unknown): string => {
    if (tableId !== undefined && valueColumn) {
      const out = resolveFormatter(tableId, valueColumn)(v);
      if (out !== v && out != null) return String(out);
    }
    const n = typeof v === "number" ? v : Number(v);
    return Number.isFinite(n) ? n.toLocaleString(undefined, { maximumFractionDigits: 2 }) : String(v ?? "");
  };

  // Render labels INSIDE each slice (at 60% of the radius) rather than recharts' default
  // outside-with-leader-lines placement — those lines clipped at the top edge and collided
  // with the bottom legend (the reported bug). The dark stroke + paint-order gives the text a
  // legible outline on any slice fill.
  const RADIAN = Math.PI / 180;
  const renderSliceLabel = (props: {
    cx: number; cy: number; midAngle: number; innerRadius: number; outerRadius: number; value?: unknown;
  }) => {
    const { cx, cy, midAngle, innerRadius, outerRadius, value } = props;
    const r = innerRadius + (outerRadius - innerRadius) * 0.6;
    const x = cx + r * Math.cos(-midAngle * RADIAN);
    const y = cy + r * Math.sin(-midAngle * RADIAN);
    return (
      <text
        x={x}
        y={y}
        fill="var(--on-accent)"
        stroke="rgba(0, 0, 0, 0.55)"
        strokeWidth={2.5}
        paintOrder="stroke"
        textAnchor="middle"
        dominantBaseline="central"
        fontSize={12}
        style={{ pointerEvents: "none" }}
      >
        {formatSliceValue(value)}
      </text>
    );
  };

  // the phase research Pitfall 1: Pie click signature differs — slice.payload is the
  // source row, NOT slice directly.
  const handleSliceClick = (slice: unknown) => {
    if (!drillEnabled) return;
    const row = (slice as { payload?: Row })?.payload;
    if (!row) return;
    // Aggregated chart → drill on the group-by column (the clicked slice's category).
    const { column, value, dataType } = resolveAggregatedDrillTarget(
      row, groupByColumn, drillDownColumn, drillDownColumnType,
    );
    setClickedElement(value);
    // PITFALL C-03 sequencing: dispatch addFilter after 300ms.
    setTimeout(() => {
      dispatchDrillDown({
        tableId,
        dynamicViewId,
        dashboardId,
        column,
        value,
        dataType,
        widgetId,
      });
    }, 300);
  };

  return (
    <ResponsiveContainer width="100%" height="100%">
      <PieChart style={wrapperStyle}>
        <Pie
          data={data}
          dataKey={valueKey}
          nameKey={nameKey}
          innerRadius={innerRadius}
          outerRadius="80%"
          paddingAngle={padAngle}
          labelLine={false}
          // Phase 77 follow-up (COLAPPLY-V115-02): slice labels run the metric value through
          // the column formatter (e.g. raw 252191.8498… → $252,191.85) for consistency with the
          // tooltip. Rendered inside the slice (renderSliceLabel) so labels never overflow the
          // widget or overlap the legend.
          label={config.showLabels === false ? false : renderSliceLabel}
          onClick={handleSliceClick}
        >
          {data.map((row, index) => (
            <Cell
              key={index}
              fill={palette[index % palette.length]}
              fillOpacity={
                clickedElement !== null
                  ? String(row[nameKey]) === String(clickedElement)
                    ? 1.0
                    : 0.3
                  : 1.0
              }
            />
          ))}
        </Pie>
        {/* ColumnFormatTooltip handles item color via var(--text) and entry.color — these
            explicit itemStyle/labelStyle props are preserved for fallback but content= takes precedence. */}
        {showTooltip && (
          <Tooltip
            {...RECHARTS_TOOLTIP_PROPS}
            itemStyle={{ color: "var(--text)" }}
            labelStyle={{ color: "var(--text)" }}
            content={<ColumnFormatTooltip tableId={tableId} groupByColumn={groupByColumn} metricColumn={metricColumn} aggregation={config.aggregation as string | undefined} />}
          />
        )}
        {showLegend && <Legend formatter={legendTextFormatter} />}
      </PieChart>
    </ResponsiveContainer>
  );
};

const ScatterRenderer = ({
  data,
  config,
  widgetId,
  tableId,
  dynamicViewId,
  dashboardId,
  drillDownColumn,
  drillDownColumnType,
}: { data: Row[]; config: Record<string, unknown> } & DrillProps) => {
  const { grid: GRID_COLOR, axis: AXIS_COLOR } = useChartAxisColors();
  // Phase 77 Plan 02 (COLAPPLY-V115-02): configVersion subscription forces re-render on label/format edit.
  const configVersion = useColumnDisplayConfigStore((s) => s.configVersion);
  void configVersion; // referenced to prevent tree-shaking; reactive via subscription
  const { loadConfig } = useColumnDisplayConfigStore.getState();
  useEffect(() => {
    if (tableId !== undefined) loadConfig(tableId);
  }, [tableId, loadConfig]);
  const groupByColumn = (config.groupByColumn as string) || "";
  const metricColumn = (config.metricColumn as string) || "";
  const { x, y } = resolveKeys(data, config);
  const color = (config.color as string) || DEFAULT_SCATTER_COLOR;
  const dotSize = (config.dotSize as number) ?? 6;
  const showGrid = config.showGrid !== false;
  const showTooltip = config.showTooltip !== false;

  // Phase 10 DRILL-04: dim-peers transient — clickedElement holds the x-value of
  // the clicked dot for the 300ms window.
  const [clickedElement, setClickedElement] = useState<unknown>(null);
  useEffect(() => {
    setClickedElement(null);
  }, [data]);

  const drillEnabled =
    !!drillDownColumn && (tableId !== undefined || dynamicViewId !== undefined);
  const wrapperStyle = { cursor: drillEnabled ? "pointer" : "default" };

  const handleChartClick = (nextState: unknown) => {
    if (!drillEnabled) return;
    const payload = (nextState as { activePayload?: Array<{ payload?: Row }> } | null)
      ?.activePayload?.[0]?.payload;
    if (!payload) return;
    // Aggregated chart → drill on the group-by / x-dimension column (the clicked category).
    const { column, value, dataType } = resolveAggregatedDrillTarget(
      payload, groupByColumn, drillDownColumn, drillDownColumnType,
    );
    setClickedElement(value);
    // PITFALL C-03 sequencing: dispatch addFilter after 300ms.
    setTimeout(() => {
      dispatchDrillDown({
        tableId,
        dynamicViewId,
        dashboardId,
        column,
        value,
        dataType,
        widgetId,
      });
    }, 300);
  };

  return (
    <ResponsiveContainer width="100%" height="100%">
      <ScatterChart
        margin={{ top: 10, right: 10, left: -10, bottom: 0 }}
        onClick={handleChartClick}
        style={wrapperStyle}
      >
        {showGrid && <CartesianGrid stroke={GRID_COLOR} />}
        <XAxis
          dataKey={x}
          stroke={AXIS_COLOR}
          tick={{ fontSize: 12 }}
          name={(config.xLabel as string) || x}
          type="number"
        />
        <YAxis
          dataKey={y}
          stroke={AXIS_COLOR}
          tick={{ fontSize: 12 }}
          name={(config.yLabel as string) || y}
          type="number"
        />
        {showTooltip && (
          <Tooltip
            {...RECHARTS_TOOLTIP_PROPS}
            content={<ColumnFormatTooltip tableId={tableId} groupByColumn={groupByColumn} metricColumn={metricColumn} aggregation={config.aggregation as string | undefined} />}
          />
        )}
        <Scatter data={data} fill={color}>
          {data.map((row, i) => (
            <Cell
              key={i}
              r={dotSize}
              fillOpacity={
                clickedElement !== null
                  ? String(row[x]) === String(clickedElement)
                    ? 1.0
                    : 0.3
                  : 1.0
              }
            />
          ))}
        </Scatter>
      </ScatterChart>
    </ResponsiveContainer>
  );
};

const TableRenderer = ({
  data,
  config,
  widgetId,
  tableId,
  dynamicViewId,
  dashboardId,
  drillDownColumn,
  drillDownColumnType,
  tableFilters,
}: { data: Row[]; config: Record<string, unknown>; tableFilters: ActiveFilter[] } & DrillProps) => {
  const compact = config.compact !== false; // default compact to match the compact theme
  const showValueBars = config.showValueBars !== false; // default ON
  const barColor = (config.barColor as string) || DEFAULT_TABLE_BAR_COLOR;

  // Aggregated contract: ChartConfigPanel emits SQL of the form
  //   SELECT <col1>[, <col2>…], AGG(<metricColumn>) AS value FROM ... GROUP BY <col1>[, <col2>…]
  // so result rows carry one column per group-by column plus `value`.
  // Detect aggregation from the data shape (presence of a `value` column + ≥1 other column)
  // rather than config keys: older widgets carry only `sql` in config, and the un-configured
  // fallback path (SELECT * LIMIT 100) returns rows that lack `value`, naturally landing on
  // the empty-state branch.
  const dataKeys = Object.keys(data[0] ?? {});
  const hasValueCol = dataKeys.includes("value");
  // Group columns to render, in order: prefer the multi-column `groupByColumns` array, then the
  // legacy single `groupByColumn`, else infer every non-`value` column from the data shape
  // (legacy sql-only widgets). Keep only columns actually present in the returned rows.
  const configGroupCols = Array.isArray(config.groupByColumns)
    ? (config.groupByColumns as unknown[]).map(String).filter(Boolean)
    : [];
  const singleGroupBy = (config.groupByColumn as string) || "";
  // Data Table additional metrics: one column per extra whose positional alias (value_2, …) is
  // actually in the result — an entry skipped at SQL-build time simply has no column.
  const extraMetricCols = readTableExtraMetrics(config)
    .map((m, idx) => ({ m, idx, key: extraMetricAlias(idx) }))
    .filter(({ key }) => dataKeys.includes(key));
  const extraKeys = new Set(extraMetricCols.map((c) => c.key));
  const requestedGroupCols =
    configGroupCols.length > 0 ? configGroupCols
    : singleGroupBy ? [singleGroupBy]
    : dataKeys.filter((k) => k !== "value" && !extraKeys.has(k));
  const groupCols = requestedGroupCols.filter((c) => dataKeys.includes(c));
  const metricColumn = (config.metricColumn as string) || "";
  const aggregation = (config.aggregation as string) || "";
  const isAggregated = hasValueCol && groupCols.length >= 1;

  // No `value` column → SQL fell back to SELECT *. Don't render raw rows with bars.
  if (!isAggregated) {
    return (
      <div className="widget-placeholder">
        <span>Configure Group By, Metric, and Aggregation to see aggregated values.</span>
      </div>
    );
  }

  // Rows are already capped by the aggregation SQL's "Result limit" (LIMIT) — the Data Table
  // has no pagination, so render every returned row rather than clipping to a second limit.
  const displayData = data;

  // Per-column max scan on each metric column. Bar width = (row[key] / colMax) * 100%.
  // Scaled across rendered rows so each column's largest aggregated value fills its cell.
  const columnMax = (key: string): number => {
    let max = -Infinity;
    for (const row of displayData) {
      const raw = row[key];
      if (raw === null || raw === undefined || raw === "") continue;
      const n = typeof raw === "number" ? raw : Number(raw);
      if (Number.isFinite(n) && n > max) max = n;
    }
    return max > 0 ? max : 1; // guard divide-by-zero when all values are 0/null
  };

  // Build a human header. If config carries the discrete fields we prefer
  // `AGG(metric)`; legacy widgets that only stored `sql` fall back to `value`.
  const valueHeader = aggregation && (metricColumn || isCountAll(aggregation))
    ? aggregateExpr(aggregation, metricColumn)
    : "value";
  // Primary metric first (it drives sort order), then the extras in configured order.
  const metricCols = [
    { key: "value", header: valueHeader },
    ...extraMetricCols.map(({ m, idx, key }) => ({
      key,
      header: extraMetricHeader(m, idx, resolveMetricLabel(m.metricId, tableId) ?? undefined),
    })),
  ].map((c) => ({ ...c, max: columnMax(c.key) }));

  const drillEnabled =
    !!drillDownColumn && (tableId !== undefined || dynamicViewId !== undefined);
  // This "Data Table" is an AGGREGATED chart (group-by + value), so — like bar/pie — the
  // drill filters on the PRIMARY group-by column (the clicked row's first category), never a
  // diverged drillDownColumn that isn't in the aggregated row (which produced `= 'undefined'`).
  // Multi-column tables drill on the first column only (a single filter dispatch).
  const primaryGroupCol = groupCols[0] || "";
  const drillCol = primaryGroupCol || drillDownColumn;
  // Phase 10 DRILL-04: row-tint — find the active filter value for the drill column so
  // matching rows get the highlight class.
  const activeFilterValue = tableFilters.find((f) => f.column === drillCol)?.value;

  const handleRowClick = (row: Row) => {
    if (!drillEnabled) return;
    const { column, value, dataType } = resolveAggregatedDrillTarget(
      row, primaryGroupCol, drillDownColumn, drillDownColumnType,
    );
    // No dim-peers transient on table — direct dispatch, but still 300ms-delayed
    // for consistency with bar/pie/scatter timing AND to keep the data-clear visible
    // (PITFALL C-03 sequencing — same across chart types).
    setTimeout(() => {
      dispatchDrillDown({
        tableId,
        dynamicViewId,
        dashboardId,
        column,
        value,
        dataType,
        widgetId,
      });
    }, 300);
  };

  return (
    <div className="widget-table-wrap">
      <table className={`widget-table ${compact ? "widget-table-compact" : ""}`}>
        <thead>
          <tr>
            {groupCols.map((c) => (
              <th key={c}>{c.toUpperCase()}</th>
            ))}
            {metricCols.map((c) => (
              <th key={c.key}>{c.header}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {displayData.map((row, i) => {
            const isFiltered =
              drillEnabled &&
              activeFilterValue !== undefined &&
              String(row[drillCol]) === String(activeFilterValue);
            const classes = isFiltered ? "widget-table-row-active" : "";
            return (
              <tr
                key={i}
                className={classes}
                onClick={() => handleRowClick(row)}
                style={{ cursor: drillEnabled ? "pointer" : undefined }}
              >
                {groupCols.map((c) => (
                  <td key={c}>{String(row[c] ?? "")}</td>
                ))}
                {metricCols.map((c) => {
                  const rawValue = row[c.key];
                  const n = typeof rawValue === "number" ? rawValue : Number(rawValue);
                  const safeN = Number.isFinite(n) ? n : 0;
                  const pct = safeN > 0 ? Math.min(100, (safeN / c.max) * 100) : 0;
                  const display = formatBigNumberValue(safeN, { format: "smart" });
                  return showValueBars ? (
                    <td key={c.key} className="widget-table-cell-bar">
                      <div
                        className="widget-table-cell-bar-fill"
                        style={{
                          width: `${pct}%`,
                          background: `linear-gradient(to right, ${barColor}b3 0%, ${barColor}33 100%)`,
                        }}
                        aria-hidden="true"
                      />
                      <span className="widget-table-cell-bar-text">{display}</span>
                    </td>
                  ) : (
                    <td key={c.key}>{display}</td>
                  );
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
};

/** "Font Size Scaling": a positive finite number clamped to [0.25, 4]; anything else is 1. */
const bigNumberFontScale = (raw: unknown): number => {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 1;
  return Math.min(4, Math.max(0.25, n));
};

const BigNumberRenderer = ({ data, config }: { data: Row[]; config: Record<string, unknown> }) => {
  const keys = Object.keys(data[0] ?? {});
  const valueField = keys.includes("value") ? "value" : keys[0] || "";
  const rawValue = data[0]?.[valueField];
  const prefix = (config.prefix as string) || "";
  const suffix = (config.suffix as string) || "";
  const color = (config.color as string) || DEFAULT_BIGNUMBER_COLOR;
  const label = bigNumberLabel(config, valueField);
  const subLabel = (config.subLabel as string) || "";

  const formatted = formatBigNumberValue(rawValue, {
    format: config.format as string | undefined,
    decimals: config.decimals as number | undefined,
  });
  // Auto-fit: global.css sizes the text from container units; --bn-chars lets the value's width
  // share shrink for long numbers, --bn-scale is the operator's "Font Size Scaling" multiplier.
  const fitStyle = {
    "--bn-scale": String(bigNumberFontScale(config.fontScale)),
    "--bn-chars": String(Math.max(1, `${prefix}${formatted}${suffix}`.length)),
  } as React.CSSProperties;
  const effectiveColor = pickBigNumberColor(
    rawValue,
    color,
    config.colorRules as BigNumberColorRule[] | undefined,
  );

  return (
    <div
      className={`widget-bignumber${label !== "" || subLabel ? " widget-bignumber--labeled" : ""}`}
      style={fitStyle}
    >
      {label !== "" && <div className="widget-bignumber-label">{label}</div>}
      <div className="widget-bignumber-value" style={{ color: effectiveColor }}>
        {prefix}{formatted}{suffix}
      </div>
      {subLabel && <div className="widget-bignumber-sub">{subLabel}</div>}
    </div>
  );
};

/* ------------------------------------------------------------------ */
/*  Records Table — server-paginated, interactive sort, total count    */
/* ------------------------------------------------------------------ */

const IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_.]*$/;

const RecordsTableRenderer = ({ widget, tables = [] }: WidgetRendererProps) => {
  const cfg = widget.config ?? {};
  const table = (cfg.table as string) || "";
  const columnsRaw = ((cfg.columns as string) || "").split(",").map((c) => c.trim()).filter(Boolean);
  const safeColumns = columnsRaw.filter((c) => IDENT_RE.test(c));
  const initialSortField = (cfg.sortField as string) || "";
  const initialSortDir = ((cfg.sortDirection as string) || "asc").toLowerCase() === "desc" ? "desc" : "asc";
  const configuredPageSize = Math.max(1, Number(cfg.pageSize) || 25);
  // Phase 127 (D-12): a page larger than the deploy per-query max would be cut by the server while
  // OFFSET still advanced by the configured size, skipping rows. Clamp so paging stays contiguous.
  const maxRowsPerQuery = useAuthStore((s) => s.maxRowsPerQuery);
  // /me is read once at bootstrap, so a tab open across an admin restart holds a stale max. A page
  // the server cut short (has_more_records + fewer rows than asked) teaches the real cap.
  const [learnedPageCap, setLearnedPageCap] = useState<number | null>(null);
  useEffect(() => { setLearnedPageCap(null); }, [configuredPageSize, maxRowsPerQuery]);
  const pageSize = Math.min(configuredPageSize, maxRowsPerQuery, learnedPageCap ?? Infinity);
  const pageClamped = pageSize < configuredPageSize;
  const compact = cfg.compact !== false; // default compact to match the compact theme
  const striped = cfg.striped !== false;
  // Phase 98-02 (VIZSQL-V119-02): compute WHERE clause for non-empty customWhere.
  // whereCustomWhere returns ' WHERE (<predicate>)' with leading space, or '' for empty/absent.
  const cw = whereCustomWhere((cfg.customWhere as string | undefined) ?? "");

  // Phase 10 DRILL-01 + DRILL-04: drill-down config + filter subscription.
  // the phase research Pitfall 3: RecordsTableRenderer was previously NOT subscribed to
  // the filter store (only AggregatedWidgetRenderer was). For DRILL-04's row-tint
  // we MUST subscribe directly here — the records short-circuit at line 175 means
  // AggregatedWidgetRenderer's subscription never reaches us.
  const tableId = cfg.tableId as number | undefined;
  // Phase 77-01 (COLAPPLY-V115-01): subscribe to configVersion (primitive selector) so
  // Phase 76 editor mutations re-render this component and re-invoke resolve* helpers.
  // Mirror the filterVersion pattern at :394 — primitive selector, not the whole state.
  const configVersion = useColumnDisplayConfigStore((s) => s.configVersion);
  // Phase 35 Plan 05 (DV-V16-13): dv-bound widget — same semantics as AggregatedWidget.
  // Effect 1 (Phase 30 spatial materialize trigger) STAYS UNCHANGED — filter view is the
  // `{view}` substitution source for the dv template.
  const dynamicViewId = cfg.dynamicViewId as number | undefined;
  const drillDownColumn = (cfg.drillDownColumn as string) || "";
  const drillDownColumnType =
    (cfg.drillDownColumnType as DrillDownDataType) || "string";
  const drillEnabled =
    !!drillDownColumn && (tableId !== undefined || dynamicViewId !== undefined);
  // Phase 17-03: dashboardId from DashboardContext for synchronous markMaterializing in row-click drill.
  // Phase 96-01 GAP 2: records is now part of the combination model (orchestrator owns
  // materialization, incl. spatial), so this renderer no longer reads `widgets` to fire its own
  // spatial materialize — that legacy island was removed.
  // Phase 35 Plan 05 (DV-V16-13): also read dynamicViews (orphan detection) + retryDynamicView (error retry).
  const { dashboardId, dynamicViews: dashboardDynamicViews, retryDynamicView, widgets: dashboardWidgets } =
    useDashboardContext();
  const recordsTableFilters = useFilterStore((state) =>
    tableId !== undefined ? state.filters[tableId] ?? [] : []
  );
  // Phase 96-01 GAP 2: migrated into the combination model — selectors now read
  // filterCombinationStore (vizToHash → registry) instead of the legacy filterViewStore.
  // Mirrors AggregatedWidgetRenderer's combo-read pattern (Phase 91).
  const recordsVizKey = `w:${widget.id}`;
  // PITFALL S-02 lock: ONE primitive comboKey selector (viewName:expiresAt:materializing).
  const recordsComboKey = useFilterCombinationStore((s) => {
    const h = s.vizToHash[recordsVizKey];
    const e = h && !h.endsWith(`:${NOFILTER_SENTINEL}`) ? s.registry[h] : undefined;
    return `${e?.viewName ?? ""}:${e?.expiresAt ?? 0}:${e?.materializing ? "1" : "0"}`;
  });
  // combinationVersion is the suspend-lift dep (mirrors AggregatedWidgetRenderer pattern).
  const recordsCombinationVersion = useFilterCombinationStore((s) => s.combinationVersion);
  // Phase 35 Plan 05 (DV-V16-13): scoped dv selectors for dv-bound records-table widgets.
  // PITFALL C-02 lock — scope to s.views[dynamicViewId], NEVER the whole views map.
  // KEPT as fallback for dv path (combo view prefers dv-combo entry, falls back to raw dv view).
  const recordsDvEntry = useDynamicViewStore((s) =>
    dynamicViewId !== undefined ? s.views[dynamicViewId] : undefined,
  );
  const recordsDvStatus = recordsDvEntry?.status;
  const recordsDvViewName = recordsDvEntry?.viewName;
  const recordsDvError = recordsDvEntry?.error;
  const recordsDvReason = recordsDvEntry?.reason;
  // Phase 35 Plan 05: orphan detection — dynamicViewId set + no entry + not in dashboard list.
  const isOrphanRecordsDynamicView =
    dynamicViewId !== undefined &&
    recordsDvEntry === undefined &&
    !dashboardDynamicViews.some((dv) => dv.id === dynamicViewId);

  const activeFilterValue = recordsTableFilters.find(
    (f) => f.column === drillDownColumn,
  )?.value;

  const [page, setPage] = useState(1);
  const [sortField, setSortField] = useState<string>(initialSortField);
  const [sortDir, setSortDir] = useState<"asc" | "desc">(initialSortDir);
  const [data, setData] = useState<Row[]>([]);
  const [columnOrder, setColumnOrder] = useState<string[]>([]);
  const [totalCount, setTotalCount] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // FK4: CSV export state
  const enableCsvDownload = cfg.enableCsvDownload !== false;
  // Phase 127 D-07: the admin CSV_INBROWSER_MAX_ROWS ceiling wins over the per-widget cap
  // (mirrors ChartConfigPanel's maxBarGroupBySeriesCap clamp).
  const csvInBrowserMaxRows = useAuthStore((s) => s.csvInBrowserMaxRows);
  const csvDownloadRowCap = Math.min(
    Math.max(1, Math.floor(Number(cfg.csvDownloadRowCap) || 100000)),
    csvInBrowserMaxRows,
  );
  const [exporting, setExporting] = useState(false);
  const [exportDialogOpen, setExportDialogOpen] = useState(false);
  // Phase 165: GeoJSON is offered only when the widget's registered table has geometry or lat/lon columns.
  const geoJsonAvailable = recordsGeoJsonSource(cfg, tables) !== null;
  const [exportFileType, setExportFileType] = useState<"csv" | "geojson">("csv");
  const [downloadMenuOpen, setDownloadMenuOpen] = useState(false);
  const downloadMenuRef = useRef<HTMLDivElement>(null);
  // Click-outside + Escape dismiss — mirrors Topbar's user menu.
  useEffect(() => {
    if (!downloadMenuOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      if (downloadMenuRef.current && !downloadMenuRef.current.contains(e.target as Node)) setDownloadMenuOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setDownloadMenuOpen(false);
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [downloadMenuOpen]);
  // Phase 131 D-04: exports use the SAVED widget; flag an active overlay so the dialog can say so (primitive selector).
  const overrideActive = useWidgetActionStore((s) => Object.keys(s.widgetOverrides[widget.id] ?? {}).length > 0);
  const [exportedRows, setExportedRows] = useState(0);
  const exportAbortRef = useRef<AbortController | null>(null);

  // FK4: abort in-flight export on unmount
  useEffect(() => () => exportAbortRef.current?.abort(), []);

  // Phase 77-01 (COLAPPLY-V115-01): load column display config for this table once when
  // tableId is known. The store caches; loadConfig replaces the entry and bumps configVersion.
  // Guard against undefined (dv-bound widgets have no tableId — raw fallback is accepted).
  useEffect(() => {
    if (tableId !== undefined) {
      void useColumnDisplayConfigStore.getState().loadConfig(tableId);
    }
  }, [tableId]);

  const handleDownloadCsv = async () => {
    // Abort previous in-flight export if still running
    exportAbortRef.current?.abort();
    const controller = new AbortController();
    exportAbortRef.current = controller;

    // Phase 96-01 GAP 2: Resolve source via combo store (mirrors page-fetch effect).
    const comboHashCsv = useFilterCombinationStore.getState().vizToHash[recordsVizKey];
    const comboEntryCsv = comboHashCsv && !comboHashCsv.endsWith(`:${NOFILTER_SENTINEL}`)
      ? useFilterCombinationStore.getState().registry[comboHashCsv]
      : undefined;
    const effectiveViewNameCsv = dynamicViewId !== undefined
      ? (comboEntryCsv?.viewName || recordsDvViewName)
      : (comboEntryCsv?.viewName ?? "");
    const fromSourceCsv = effectiveViewNameCsv || table;

    // Columns: use columnOrder if non-empty (on-screen order), else fall back to effectiveColumns
    const exportCols = columnOrder.length > 0 ? columnOrder : effectiveColumns;
    const colsClause = exportCols.length > 0 ? exportCols.join(", ") : "*";
    const orderBy =
      sortField && IDENT_RE.test(sortField)
        ? ` ORDER BY ${sortField} ${sortDir.toUpperCase()}`
        : "";

    setExporting(true);
    setExportedRows(0);
    const PAGE = 5000;
    const all: Row[] = [];
    let offset = 0;
    try {
      while (all.length < csvDownloadRowCap) {
        const remaining = csvDownloadRowCap - all.length;
        const limit = Math.min(PAGE, remaining);
        const sql = `SELECT ${colsClause} FROM ${fromSourceCsv}${cw}${orderBy} LIMIT ${limit} OFFSET ${offset}`;
        const res = await runSql<Record<string, unknown>>(sql, undefined, controller.signal);
        const rows = parseKineticaResponse(res);
        const hasMore = readHasMore(res);
        all.push(...rows);
        offset += rows.length;
        setExportedRows(all.length);
        if (rows.length === 0) break; // never spin
        // has_more_records=true on a SHORT page means the server cut the page (old 1,000
        // envelope / lowered KINETICA_MAX_ROWS_PER_QUERY) — keep paging. A bare
        // `rows.length < limit` break is what produced the silent 1,000-row file.
        if (hasMore !== true && rows.length < limit) break;
      }

      const finalCols = exportCols.length > 0 ? exportCols : Object.keys(all[0] ?? {});
      const csv = rowsToCsv(all, finalCols);
      const filename = buildCsvFilename(
        widget.title && widget.title.trim() ? widget.title : table,
        new Date(),
      );

      if (typeof document !== "undefined") {
        const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = filename;
        a.style.display = "none";
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
      }

      const reachedCap = all.length >= csvDownloadRowCap;
      const leftOut = totalCount !== null ? totalCount > all.length : reachedCap;
      if (reachedCap && leftOut) {
        useToastStore.getState().showToast(
          totalCount !== null
            ? `Downloaded the first ${all.length.toLocaleString()} of ${totalCount.toLocaleString()} rows`
            : `Downloaded the first ${all.length.toLocaleString()} rows (row cap reached)`,
          "info",
        );
      }
    } catch (err) {
      if ((err as Error)?.name === "AbortError") return;
      useToastStore.getState().showToast((err as Error).message, "error");
    } finally {
      if (exportAbortRef.current === controller) setExporting(false);
    }
  };

  // Reset page when sort changes
  useEffect(() => {
    setPage(1);
  }, [sortField, sortDir]);

  // Phase 131 D-01/D-03: above the in-browser cap, or with an unknown count (loading/failed), take the background route.
  const handleDownloadClick = () => {
    if (totalCount === null || totalCount > csvDownloadRowCap) {
      setExportFileType("csv");
      setExportDialogOpen(true);
      return;
    }
    void handleDownloadCsv();
  };
  // Phase 165: GeoJSON is always a background export job, even for small tables.
  const handleDownloadGeoJson = () => {
    setExportFileType("geojson");
    setExportDialogOpen(true);
  };
  // Phase 131 (EXPRT-V126-05): read filter/spatial state at click time (S-02), resolved exactly like the orchestrator.
  const buildExportBody = (options: ExportStartOptions) =>
    buildExportRequest({
      widgetId: widget.id,
      config: cfg,
      sortField,
      sortDir,
      options,
      filters: useFilterStore.getState().filters,
      dvFilters: useFilterStore.getState().dvFilters,
      shapes: useSpatialFilterStore.getState().shapes,
      dashboardWidgets,
      dvScopeDisabled: useAuthStore.getState().dvFilterScopeDisabled,
    });

  // Phase 96-01 GAP 2: The records-table materialize-trigger effect has been REMOVED.
  // The combination orchestrator (useCombinationOrchestrator) is now the SOLE trigger for
  // records' combination view. RecordsTableRenderer is a READ-ONLY consumer of
  // filterCombinationStore (reads vizToHash[recordsVizKey] → registry[hash] in page/count effects).

  // Effective columns: user-configured list, or empty (SELECT * — Kinetica always
  // returns positional keys column_N, but parseKineticaResponse remaps them via
  // column_headers so real names flow through automatically).
  const effectiveColumns = safeColumns;

  // Fetch one page of records
  // Phase 96-01 GAP 2: reads combo store imperatively (mirrors AggregatedWidgetRenderer Effect 2).
  // Suspend gate: comboEntry?.materializing (replaces legacy recordsTableMaterializing).
  // effectiveViewName: comboEntry?.viewName (table) or dvComboEntry?.viewName || recordsDvViewName (dv).
  // Phase 35 Plan 05 (DV-V16-13): for dv-bound widgets, dv status gates apply (pending / error / etc.).
  useEffect(() => {
    if (!table) {
      setData([]);
      setError(null);
      return;
    }
    if (!IDENT_RE.test(table)) {
      setError(`Invalid table name: ${table}`);
      return;
    }

    // Phase 96-01: imperative combo read (avoids stale closure — mirrors AWR Effect 2).
    // recordsComboKey / recordsCombinationVersion are the reactive deps; actual entry fields
    // read here at effect-call time for accuracy (PITFALL S-02 pattern).
    const comboHash = useFilterCombinationStore.getState().vizToHash[recordsVizKey];
    const comboEntry = comboHash && !comboHash.endsWith(`:${NOFILTER_SENTINEL}`)
      ? useFilterCombinationStore.getState().registry[comboHash]
      : undefined;

    // Suspend gate: combo materializing (covers both table and dv paths via same vizKey).
    if (comboEntry?.materializing) return;

    // Phase 35 Plan 05 (research finding #7): extend suspend-gate to dv pending status.
    if (dynamicViewId !== undefined && recordsDvStatus === "pending") return;

    // Phase 35 Plan 05: short-circuit for non-materialized dv statuses.
    if (dynamicViewId !== undefined) {
      if (isOrphanRecordsDynamicView) return;
      if (recordsDvStatus === undefined) return; // initial — render-body shows loading
      if (recordsDvStatus === "over_threshold") return; // empty-state render below
      if (recordsDvStatus === "error") return; // error+retry render below
      // recordsDvStatus === "materialized" → fall through with effectiveViewName below.
    }

    // LIFE-V13-01 PROACTIVE: clear stale combo entry; orchestrator re-materializes on next tick.
    // Phase 96-01: replaced filterViewStore.clearView with clearEntry(comboHash).
    if (
      dynamicViewId === undefined &&
      comboEntry?.viewName &&
      comboEntry.expiresAt > 0 &&
      Date.now() >= comboEntry.expiresAt &&
      comboHash
    ) {
      useFilterCombinationStore.getState().clearEntry(comboHash);
      return; // effect re-fires when recordsComboKey selector flips
    }

    const colsClause = effectiveColumns.length > 0 ? effectiveColumns.join(", ") : "*";
    const orderBy = sortField && IDENT_RE.test(sortField)
      ? ` ORDER BY ${sortField} ${sortDir.toUpperCase()}`
      : "";
    const offset = (page - 1) * pageSize;
    // Phase 96-01: FROM-swap — dv path prefers dv-combo view, falls back to raw dv view.
    // table path uses combo entry viewName ("" → base table). `||` not `??` — empty string falls through.
    const effectiveViewName = dynamicViewId !== undefined
      ? (comboEntry?.viewName || recordsDvViewName)
      : (comboEntry?.viewName ?? "");
    const fromSource = effectiveViewName || table;
    const sql = `SELECT ${colsClause} FROM ${fromSource}${cw}${orderBy} LIMIT ${pageSize} OFFSET ${offset}`;

    setLoading(true);
    setError(null);
    runSql<Record<string, unknown>>(sql)
      .then((res) => {
        const rows = parseKineticaResponse(res);
        setData(rows);
        if (readHasMore(res) === true && rows.length > 0 && rows.length < pageSize) setLearnedPageCap(rows.length);
        // Lock in column order from effectiveColumns (preferred) or response keys
        const firstRowKeys = Object.keys(rows[0] ?? {});
        setColumnOrder(effectiveColumns.length > 0 ? effectiveColumns : firstRowKeys);
      })
      .catch((err) => setError(err.message))
      .finally(() => setLoading(false));
    // Phase 96-01: recordsComboKey + recordsCombinationVersion replace legacy filterViewStore deps.
    // dynamicViewId + recordsDvStatus + recordsDvViewName still drive dv re-fires.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    table,
    recordsComboKey,
    recordsCombinationVersion,
    effectiveColumns.join(","),
    sortField,
    sortDir,
    page,
    pageSize,
    dynamicViewId,
    recordsDvStatus,
    recordsDvViewName,
  ]);

  // Fetch total count — Phase 15-03 (FILT-V13-02 success criterion #2): re-fires on comboKey change
  // so the count narrows when filter is activated.
  // Phase 96-01 GAP 2: mirrors page-fetch effect — reads combo store, same suspend gate.
  useEffect(() => {
    if (!table || !IDENT_RE.test(table)) {
      setTotalCount(null);
      return;
    }

    // Phase 96-01: imperative combo read (mirrors page-fetch effect).
    const comboHash = useFilterCombinationStore.getState().vizToHash[recordsVizKey];
    const comboEntry = comboHash && !comboHash.endsWith(`:${NOFILTER_SENTINEL}`)
      ? useFilterCombinationStore.getState().registry[comboHash]
      : undefined;

    // Suspend gate: combo materializing.
    if (comboEntry?.materializing) return;

    // Phase 35 Plan 05 (research finding #7): extend suspend-gate to dv pending status.
    if (dynamicViewId !== undefined && recordsDvStatus === "pending") return;

    // Phase 35 Plan 05: short-circuit for non-materialized dv statuses.
    if (dynamicViewId !== undefined) {
      if (isOrphanRecordsDynamicView) return;
      if (recordsDvStatus === undefined) return;
      if (recordsDvStatus === "over_threshold") return;
      if (recordsDvStatus === "error") return;
    }

    // LIFE-V13-01 PROACTIVE: clear stale combo entry.
    if (
      dynamicViewId === undefined &&
      comboEntry?.viewName &&
      comboEntry.expiresAt > 0 &&
      Date.now() >= comboEntry.expiresAt &&
      comboHash
    ) {
      useFilterCombinationStore.getState().clearEntry(comboHash);
      return;
    }

    // Phase 96-01: FROM-swap via combo store.
    const effectiveViewName = dynamicViewId !== undefined
      ? (comboEntry?.viewName || recordsDvViewName)
      : (comboEntry?.viewName ?? "");
    const fromSource = effectiveViewName || table;
    runSql<Record<string, unknown>>(`SELECT COUNT(*) AS total FROM ${fromSource}${cw}`)
      .then((res) => {
        const rows = parseKineticaResponse(res);
        const v = rows[0]?.total;
        const n = typeof v === "number" ? v : Number(v);
        setTotalCount(Number.isFinite(n) ? n : null);
      })
      .catch(() => setTotalCount(null));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    table,
    recordsComboKey,
    recordsCombinationVersion,
    dynamicViewId,
    recordsDvStatus,
    recordsDvViewName,
    cw,
  ]);

  const handleHeaderClick = (col: string) => {
    if (!IDENT_RE.test(col)) return;
    if (sortField === col) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortField(col);
      setSortDir("asc");
    }
  };

  if (!table) {
    return <div className="widget-placeholder"><span>Select a data source to load records</span></div>;
  }

  // Phase 35 Plan 05 (DV-V16-13/14): status-aware render gates for dv-bound records-table widgets.
  // ORDER: orphan first (highest priority — dv reference is dangling), then status branches.
  if (isOrphanRecordsDynamicView) {
    return (
      <div className="widget-placeholder widget-orphan-dynamic-view">
        <span>This dynamic view was deleted. Reconfigure the widget.</span>
      </div>
    );
  }
  if (dynamicViewId !== undefined) {
    if (recordsDvStatus === undefined || recordsDvStatus === "pending") {
      return (
        <div className="widget-placeholder">
          <span>Loading...</span>
        </div>
      );
    }
    if (recordsDvStatus === "over_threshold") {
      if (recordsDvReason === "no_filter") {
        return (
          <div className="widget-placeholder widget-over-threshold">
            <span>No filter applied — load the full table, or apply a filter to narrow it.</span>
            <button
              type="button"
              className="widget-retry-btn"
              onClick={() => retryDynamicView(dynamicViewId)}
            >
              Load full table
            </button>
          </div>
        );
      }
      return (
        <div className="widget-placeholder widget-over-threshold">
          <span>Too much data — narrow your filters to enable this view.</span>
        </div>
      );
    }
    if (recordsDvStatus === "error") {
      return (
        <div className="widget-placeholder widget-error">
          <span>{recordsDvError ?? "Dynamic view materialize failed"}</span>
          <button
            type="button"
            className="widget-retry-btn"
            onClick={() => retryDynamicView(dynamicViewId)}
          >
            Retry
          </button>
        </div>
      );
    }
    // recordsDvStatus === "materialized" → fall through to existing render chain.
  }

  if (error) {
    return <div className="widget-placeholder widget-error"><span>{error}</span></div>;
  }
  if (loading && data.length === 0) {
    return <div className="widget-placeholder"><span>Loading records…</span></div>;
  }
  if (!loading && data.length === 0) {
    return <div className="widget-placeholder"><span>No records returned</span></div>;
  }

  const totalPages = totalCount !== null ? Math.max(1, Math.ceil(totalCount / pageSize)) : null;
  const fromRow = (page - 1) * pageSize + 1;
  const toRow = (page - 1) * pageSize + data.length;
  const canPrev = page > 1;
  const canNext = totalPages !== null ? page < totalPages : data.length === pageSize;

  return (
    <div className="widget-records">
      <div className="widget-table-wrap">
        <table className={`widget-table ${compact ? "widget-table-compact" : ""}`}>
          <thead>
            <tr>
              {columnOrder.map((col) => {
                const isSorted = sortField === col;
                const arrow = isSorted ? (sortDir === "asc" ? " ▲" : " ▼") : "";
                // Phase 77-01 (COLAPPLY-V115-01): resolve display label.
                // Guard against undefined tableId (dv-bound widget) — raw col name as fallback.
                // configVersion subscription above ensures re-render when config changes.
                const headerLabel = tableId !== undefined ? resolveLabel(tableId, col) : col;
                return (
                  <th
                    key={col}
                    className="widget-table-th-sortable"
                    onClick={() => handleHeaderClick(col)}
                    title={`Sort by ${col}`}
                  >
                    {headerLabel}{arrow}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {data.map((row, i) => {
              const isFiltered =
                drillEnabled &&
                activeFilterValue !== undefined &&
                String(row[drillDownColumn]) === String(activeFilterValue);
              const classes = [
                striped && i % 2 === 1 ? "widget-table-stripe" : "",
                isFiltered ? "widget-table-row-active" : "",
              ]
                .filter(Boolean)
                .join(" ");
              const handleRowClick = () => {
                if (!drillEnabled) return;
                const value = row[drillDownColumn];
                // PITFALL C-03 sequencing: dispatch addFilter after 300ms.
                setTimeout(() => {
                  dispatchDrillDown({
                    tableId,
                    dynamicViewId,
                    dashboardId,
                    column: drillDownColumn,
                    value,
                    dataType: drillDownColumnType,
                    widgetId: widget.id,
                  });
                }, 300);
              };
              return (
                <tr
                  key={i}
                  className={classes}
                  onClick={handleRowClick}
                  style={{ cursor: drillEnabled ? "pointer" : undefined }}
                >
                  {columnOrder.map((col) => {
                    // Phase 77-01 (COLAPPLY-V115-01): resolve formatter for this column.
                    // Guard against undefined tableId (dv-bound widget) — identity passthrough.
                    const fmt = tableId !== undefined ? resolveFormatter(tableId, col) : (v: unknown) => v;
                    const formatted = fmt(row[col]);
                    return <td key={col}>{String(formatted ?? "")}</td>;
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="widget-records-footer">
        {enableCsvDownload && !geoJsonAvailable && (
          <button
            type="button"
            className="widget-csv-download ghost-sm"
            disabled={exporting}
            onClick={handleDownloadClick}
          >
            {exporting ? `Exporting… ${exportedRows.toLocaleString()} rows` : "Download"}
          </button>
        )}
        {enableCsvDownload && geoJsonAvailable && (
          <div className="download-menu-container" ref={downloadMenuRef}>
            <button
              type="button"
              className="widget-csv-download ghost-sm"
              disabled={exporting}
              aria-haspopup="menu"
              aria-expanded={downloadMenuOpen}
              onClick={() => setDownloadMenuOpen((o) => !o)}
            >
              {exporting ? `Exporting… ${exportedRows.toLocaleString()} rows` : "Download ▾"}
            </button>
            {downloadMenuOpen && (
              <div className="download-menu" role="menu">
                <button
                  type="button"
                  role="menuitem"
                  className="download-menu-item"
                  onClick={() => {
                    setDownloadMenuOpen(false);
                    handleDownloadClick();
                  }}
                >
                  CSV
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="download-menu-item"
                  onClick={() => {
                    setDownloadMenuOpen(false);
                    handleDownloadGeoJson();
                  }}
                >
                  GeoJSON
                </button>
              </div>
            )}
          </div>
        )}
        {pageClamped && (
          <span
            className="config-hint"
            data-testid="records-limited-note"
            title={`Page size is set to ${configuredPageSize.toLocaleString()} rows but this deployment's per-query maximum is ${pageSize.toLocaleString()}, so each page shows ${pageSize.toLocaleString()} rows. Lower the page size, or ${DEPLOYMENT_MAX_HINT.charAt(0).toLowerCase()}${DEPLOYMENT_MAX_HINT.slice(1)}`}
            style={{ margin: 0, whiteSpace: "nowrap" }}
          >
            Limited to {pageSize.toLocaleString()} rows per page
          </span>
        )}
        <span className="widget-records-count">
          {totalCount !== null
            ? `Showing ${fromRow.toLocaleString()}–${toRow.toLocaleString()} of ${totalCount.toLocaleString()}`
            : `Showing ${fromRow.toLocaleString()}–${toRow.toLocaleString()}`}
        </span>
        <div className="widget-records-pager">
          <button
            className="ghost-sm"
            disabled={!canPrev}
            onClick={() => setPage((p) => Math.max(1, p - 1))}
          >
            Prev
          </button>
          <span className="widget-records-page-indicator">
            Page {page}{totalPages !== null ? ` of ${totalPages.toLocaleString()}` : ""}
          </span>
          <button
            className="ghost-sm"
            disabled={!canNext}
            onClick={() => setPage((p) => p + 1)}
          >
            Next
          </button>
        </div>
      </div>
      {exportDialogOpen && (
        <ExportDialog
          widgetTitle={widget.title?.trim() ? widget.title : table}
          totalCount={totalCount}
          inBrowserCap={csvDownloadRowCap}
          formattedAvailable={typeof tableId === "number"}
          overrideActive={overrideActive}
          dvNotReady={dynamicViewId !== undefined && recordsDvStatus !== "materialized"}
          buildRequest={buildExportBody}
          geoJsonAvailable={geoJsonAvailable}
          initialFileType={exportFileType}
          onPartialDownload={() => {
            void handleDownloadCsv();
          }}
          onClose={() => setExportDialogOpen(false)}
        />
      )}
    </div>
  );
};

export default WidgetRenderer;
