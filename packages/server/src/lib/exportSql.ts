/**
 * Phase 128 EXPRT-V126-05 — pure SQL layer for the export job.
 *
 * Trust model (dynamic-view-preview style): NO client-sent SQL. The table ref
 * comes from the DB row (tables.schema/name) or the deterministic dv view name;
 * filters pass through the escaping builders (buildServerWhereClause /
 * composeWhereClause) and every user-supplied identifier is IDENT_RE-validated.
 * customWhere is PERSISTED widget config, trusted per VIZSQL, and executed
 * under the exporting user's own Kinetica credentials.
 *
 * Runtime widget-action overrides (useWidgetActionStore.widgetOverrides) are
 * NOT applied: operator answer Q-D in Phase 128 spike notes = "Phase 131
 * follow-up". Columns = cfg.columns in order (IDENT_RE-filtered), or all
 * columns in schema order when none are configured (operator answer Q-C).
 *
 * Pure module: no I/O.
 */
import { buildServerWhereClause, type ActiveFilter } from "./whereClause";
import { composeWhereClause, type SpatialFilter, type SpatialTarget } from "./spatialWhereClause";
import { buildDynamicViewName } from "./dynamicViewName";
import { assertColumnsExist, tableLabel } from "./columnGuard";
import { BoundaryInputError, resolveBoundaryRef } from "./boundarySql";
import type { Widget } from "../types";
import { geoJsonSource, type GeoJsonSource } from "@kinetica-bi/shared";

export const EXPORT_IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_.]*$/; // same as WidgetRenderer.tsx:1909

export type ExportPagingMechanism = "paging_table" | "offset";
/** Approved at the Phase 128 spike checkpoint — see Phase 128 spike notes "## Decision". */
export const EXPORT_PAGING_MECHANISM: ExportPagingMechanism = "offset";

export type ExportSpec = {
  widgetId: number;
  sortField?: string | null;
  sortDir?: "asc" | "desc";
  filters?: ActiveFilter[];
  spatialFilters?: SpatialFilter[];
  spatialTarget?: SpatialTarget | null;
};

export type ExportSpecErrorCode =
  | "widget_not_found"
  | "not_records_table"
  | "invalid_source"
  | "invalid_column"
  | "invalid_sort"
  | "invalid_filter"
  | "unsupported_filter"
  | "no_geometry";

export const NO_GEOMETRY_MESSAGE = "This table has no geometry or lat/lon columns.";

export class ExportSpecError extends Error {
  constructor(
    public readonly code: ExportSpecErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ExportSpecError";
  }
}

export type ExportPlan = {
  jobId: string;
  mechanism: ExportPagingMechanism;
  dashboardId: number;
  widgetId: number;
  source: string;
  snapshotView: string;
  pagingTable: string | null;
  snapshotBody: string;
  countSql: string;
  columns: string[];
  sortField: string | null;
  sortDir: "ASC" | "DESC";
  /** Phase 165: set only for geojson exports; resolved from the REGISTERED table's columns. */
  geo?: GeoJsonSource | null;
  /** 165-04: registered columns Kinetica cannot ORDER BY (geometry/WKT, bytes/WKB); never used as tiebreaks. */
  unsortable?: string[];
};

/** 165-04: Kinetica refuses ORDER BY on these ("Unable to sort on geometry column"). */
const UNSORTABLE_TYPE_RE = /geometry|wkt|wkb|bytes/i;

export type BuildExportPlanInput = {
  spec: ExportSpec;
  widget: Widget | undefined;
  username: string;
  jobId: string;
  getTable: (id: number) => { name: string; schema: string; columns: Record<string, string> } | undefined;
  getDashboardDynamicView: (id: number) => { dashboard_id: number } | undefined;
  mechanism?: ExportPagingMechanism;
  fileType?: "csv" | "geojson";
};

export function buildExportPlan(input: BuildExportPlanInput): ExportPlan {
  const { spec, widget, username, jobId, getTable, getDashboardDynamicView } = input;
  const mechanism = input.mechanism ?? EXPORT_PAGING_MECHANISM;
  if (!widget) throw new ExportSpecError("widget_not_found", "Widget not found");
  if (widget.type !== "records") {
    throw new ExportSpecError("not_records_table", "Only records-table widgets can be exported");
  }
  const cfg = (widget.config ?? {}) as Record<string, unknown>;
  const filters = spec.filters ?? [];
  const spatialFilters = spec.spatialFilters ?? [];
  const spatialTarget = spec.spatialTarget ?? null;

  for (const f of filters) {
    if (typeof f.column !== "string" || !EXPORT_IDENT_RE.test(f.column)) {
      throw new ExportSpecError("invalid_column", `Invalid filter column: ${String(f.column)}`);
    }
  }

  let source: string;
  let filterWhere: string;
  let geo: GeoJsonSource | null = null;
  let unsortable: string[] = [];
  if (typeof cfg.dynamicViewId === "number") {
    const dv = getDashboardDynamicView(cfg.dynamicViewId);
    if (!dv || dv.dashboard_id !== widget.dashboard_id) {
      throw new ExportSpecError("invalid_source", "Dynamic view does not belong to this dashboard");
    }
    if (spatialFilters.length > 0 || spatialTarget) {
      throw new ExportSpecError("unsupported_filter", "Spatial filters are not supported on dynamic views");
    }
    filterWhere = buildServerWhereClause(filters);
    source = buildDynamicViewName({
      userId: username,
      dashboardId: widget.dashboard_id,
      dynamicViewId: cfg.dynamicViewId,
    });
  } else {
    const tableId = typeof cfg.tableId === "number" ? cfg.tableId : undefined;
    const row = tableId !== undefined ? getTable(tableId) : undefined;
    if (row) {
      source = row.schema ? `${row.schema}.${row.name}` : row.name;
    } else if (typeof cfg.table === "string" && EXPORT_IDENT_RE.test(cfg.table)) {
      source = cfg.table;
    } else {
      throw new ExportSpecError("invalid_source", "Widget has no resolvable source table");
    }
    if ((spatialFilters.length > 0) !== (spatialTarget !== null)) {
      throw new ExportSpecError("invalid_filter", "spatialFilters and spatialTarget must be provided together");
    }
    if (spatialTarget) {
      if (spatialTarget.tableId !== tableId) {
        throw new ExportSpecError("invalid_filter", "spatialTarget.tableId does not match the widget table");
      }
      if (spatialTarget.spatialMode === "wkb") {
        throw new ExportSpecError("unsupported_filter", "WKB spatial mode is not supported");
      }
      for (const c of [spatialTarget.lonCol, spatialTarget.latCol, spatialTarget.spatialCol]) {
        if (c !== undefined && (typeof c !== "string" || !EXPORT_IDENT_RE.test(c))) {
          throw new ExportSpecError("invalid_column", `Invalid spatial column: ${String(c)}`);
        }
      }
    }
    // Phase 133 (AISAFE-V20-01): client-supplied columns must exist on the REGISTERED table
    // snapshot (regex checks above stay first so malformed names keep their invalid_* codes).
    // cfg.columns / cfg.sortField are SERVER-HELD widget config: residual in Phase 133 column audit.
    if (row) {
      const clientCols: unknown[] = [
        ...filters.map((f) => f.column),
        // malformed sortField is rejected later as invalid_sort; only well-formed names reach the snapshot check
        ...(typeof spec.sortField === "string" && EXPORT_IDENT_RE.test(spec.sortField) ? [spec.sortField] : []),
        ...(spatialTarget
          ? [spatialTarget.lonCol, spatialTarget.latCol, spatialTarget.spatialCol].filter(
              (c) => c !== undefined && c !== "",
            )
          : []),
      ];
      assertColumnsExist(row.columns, clientCols, tableLabel(row));
    }
    // Phase 167: boundary shapes filter by reference; the polygon table comes from the registered row.
    try {
      filterWhere = composeWhereClause(filters, spatialFilters, spatialTarget, {
        resolveBoundary: (raw) => resolveBoundaryRef(raw, getTable),
      });
    } catch (e) {
      if (e instanceof BoundaryInputError) throw new ExportSpecError("invalid_filter", e.message);
      throw e;
    }
    if (row) unsortable = Object.keys(row.columns).filter((c) => UNSORTABLE_TYPE_RE.test(String(row.columns[c] ?? "")));
    // Phase 165: geometry source comes ONLY from the registered table's columns (geoJsonSource
    // never returns a name that is not a key of row.columns); the target merely picks among them.
    if (input.fileType === "geojson" && row) {
      geo = geoJsonSource(row.columns, spatialTarget);
      const cols = geo ? (geo.kind === "wkt" ? [geo.col] : [geo.lonCol, geo.latCol]) : [];
      if (cols.some((c) => !EXPORT_IDENT_RE.test(c))) geo = null;
    }
  }
  // dv-bound / cfg.table-only widgets have no registered schema: never GeoJSON.
  if (input.fileType === "geojson" && !geo) throw new ExportSpecError("no_geometry", NO_GEOMETRY_MESSAGE);

  const cw = String(cfg.customWhere ?? "").trim();
  const parts: string[] = [];
  if (filterWhere !== "1=1") parts.push(`(${filterWhere})`);
  if (cw) parts.push(`(${cw})`);
  const snapshotBody = `SELECT * FROM ${source}` + (parts.length ? ` WHERE ${parts.join(" AND ")}` : "");

  const columns = String(cfg.columns ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((c) => EXPORT_IDENT_RE.test(c));

  let sortField: string | null = null;
  let sortDir: "ASC" | "DESC" = "ASC";
  if (typeof spec.sortField === "string" && spec.sortField !== "") {
    if (!EXPORT_IDENT_RE.test(spec.sortField)) {
      throw new ExportSpecError("invalid_sort", "Invalid sort field");
    }
    if (spec.sortDir !== undefined && spec.sortDir !== "asc" && spec.sortDir !== "desc") {
      throw new ExportSpecError("invalid_sort", "Invalid sort direction");
    }
    sortField = spec.sortField;
    sortDir = spec.sortDir === "desc" ? "DESC" : "ASC";
  } else if (typeof cfg.sortField === "string" && EXPORT_IDENT_RE.test(cfg.sortField)) {
    sortField = cfg.sortField;
    sortDir = String(cfg.sortDirection ?? "").toLowerCase() === "desc" ? "DESC" : "ASC";
  }

  const id8 = jobId.replace(/-/g, "").slice(0, 8).toLowerCase();
  const snapshotView = `_kbi_exp_${id8}`;
  return {
    jobId,
    mechanism,
    dashboardId: widget.dashboard_id,
    widgetId: widget.id,
    source,
    snapshotView,
    pagingTable: mechanism === "paging_table" ? `${snapshotView}_pg` : null,
    snapshotBody,
    countSql: `SELECT COUNT(*) AS total FROM ${snapshotView}`,
    columns,
    sortField,
    sortDir,
    ...(geo ? { geo } : {}),
    ...(unsortable.length ? { unsortable } : {}),
  };
}

/** Phase 165: internal select-list extras appended after the exported columns in geojson mode. */
export const geoSelectExtras = (geo: GeoJsonSource | null | undefined): string[] =>
  !geo
    ? []
    : geo.kind === "wkt"
      ? [`ST_ASGEOJSON(${geo.col}) AS __kbi_geojson`]
      : [`${geo.lonCol} AS __kbi_lon`, `${geo.latCol} AS __kbi_lat`];

/** Header probe: the runner sends it with extra {limit: 1} to learn the column names. */
export function buildHeaderProbeSql(plan: ExportPlan): string {
  return `SELECT * FROM ${plan.snapshotView}`;
}

/**
 * Per-batch request. Paging is request-level (extra.offset/limit) — the SQL
 * itself never carries LIMIT/OFFSET.
 */
export function buildBatchRequest(
  plan: ExportPlan,
  headerColumns: string[],
  offset: number,
  limit: number,
  pagingTtlMinutes: number,
): { sql: string; extra: Record<string, unknown> } {
  const selectList = [plan.columns.length ? plan.columns.join(", ") : "*", ...geoSelectExtras(plan.geo)].join(", ");
  const base = `SELECT ${selectList} FROM ${plan.snapshotView}`;
  if (plan.mechanism === "paging_table") {
    const orderBy = plan.sortField ? ` ORDER BY ${plan.sortField} ${plan.sortDir}` : "";
    return {
      sql: base + orderBy,
      extra: {
        offset,
        limit,
        // Phase 128 spike notes: paging_table_ttl accepted as string minutes ("30"/"1").
        options: { paging_table: plan.pagingTable, paging_table_ttl: String(pagingTtlMinutes) },
      },
    };
  }
  // offset: tiebreak on every other exported column so paging is deterministic (D-05/D-06).
  // 165-04: geometry/bytes columns can't be sorted on by Kinetica, so they are never tiebreaks.
  const skip = new Set(plan.unsortable ?? []);
  const keys = (plan.columns.length ? plan.columns : headerColumns.filter((c) => EXPORT_IDENT_RE.test(c))).filter(
    (c) => !skip.has(c),
  );
  const orderBy = plan.sortField
    ? ` ORDER BY ${plan.sortField} ${plan.sortDir}` +
      keys
        .filter((k) => k !== plan.sortField)
        .map((k) => `, ${k}`)
        .join("")
    : keys.length
      ? ` ORDER BY ${keys.join(", ")}`
      : "";
  return { sql: base + orderBy, extra: { offset, limit } };
}
