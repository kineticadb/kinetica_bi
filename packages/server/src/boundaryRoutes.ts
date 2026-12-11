// Phase 167 (boundaries layer): build a per-user choropleth view of a polygon table (optionally aggregating a
// points table inside each polygon) and look up the polygon under a click. Same trust model as the H3 routes:
// the client never sends SQL or a table name — the polygon and points tables come from the registered tables
// (by tableId), every column must exist in their registered snapshots, the points source is the base table or
// the caller's OWN filter view for that table, and /api/boundary/feature only reads boundary views whose name
// carries the caller's user + session.
import type { Express, NextFunction, Request, RequestHandler, Response } from "express";
import type { AuthedRequest } from "./auth";
import { getTable } from "./db";
import { kineticaSql } from "./kinetica";
import { assertColumnsExist, tableLabel } from "./lib/columnGuard";
import { NUMERIC_TYPES, normalizeType } from "./lib/columnTypeClass";
import { isTableNotFoundError, decodeCountResult } from "./lib/dvThreshold";
import { createOrReplaceMaterialized } from "./lib/materializedView";
import { isOwnFilterViewForTable } from "./lib/h3Sql";
import {
  BoundaryInputError,
  isBoundaryAgg,
  isWktHostingType,
  buildBoundaryViewSelect,
  buildBoundaryCountSql,
  buildBoundaryValuesSql,
  parseBoundaryValues,
  boundaryBreaks,
  buildBoundaryLookupSql,
  parseBoundaryLookup,
  buildBoundaryViewName,
  parseOwnBoundaryViewName,
  type BoundaryPointsArgs,
} from "./lib/boundarySql";

export type BoundaryRouteDeps = {
  requireConfig: RequestHandler;
  wrap: (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>) => RequestHandler; // index.ts asyncHandler
  ttlMinutes: number; // DEFAULT_VIEW_TTL_MINUTES (never re-read the env here)
};

const MAT_ROUTE = "POST /api/boundary/materialize";
const FEATURE_ROUTE = "POST /api/boundary/feature";

const bad = (res: Response, error: string) => res.status(400).json({ error });
const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);
const optString = (v: unknown): v is string | undefined => v === undefined || typeof v === "string";

export function registerBoundaryRoutes(app: Express, deps: BoundaryRouteDeps): void {
  app.post(
    "/api/boundary/materialize",
    deps.requireConfig,
    deps.wrap(async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const { tableId, wktColumn, keyColumn, labelColumn, points } = body;

      if (!isInt(tableId)) return bad(res, "tableId is required (number).");
      if (typeof wktColumn !== "string" || typeof keyColumn !== "string" || wktColumn === "" || keyColumn === "") {
        return bad(res, "wktColumn and keyColumn are required strings.");
      }
      if (!optString(labelColumn)) return bad(res, "labelColumn, when provided, must be a string.");
      if (points !== undefined && points !== null && (typeof points !== "object" || Array.isArray(points))) {
        return bad(res, "points, when provided, must be an object.");
      }
      const p = (points ?? undefined) as Record<string, unknown> | undefined;
      if (p) {
        if (!isInt(p.tableId)) return bad(res, "points.tableId is required (number).");
        if (typeof p.lonColumn !== "string" || typeof p.latColumn !== "string") {
          return bad(res, "points.lonColumn and points.latColumn are required strings.");
        }
        if (!isBoundaryAgg(p.agg)) return bad(res, "points.agg must be one of count, sum, avg, min, max.");
        if (p.agg !== "count" && (typeof p.valueColumn !== "string" || p.valueColumn === "")) {
          return bad(res, `points.valueColumn is required for agg "${p.agg}".`);
        }
        if (!optString(p.sourceViewName)) return bad(res, "points.sourceViewName, when provided, must be a string.");
      }

      const table = getTable(tableId);
      if (!table) return res.status(404).json({ error: "Table not found." });
      const label = labelColumn === undefined || labelColumn === "" ? undefined : labelColumn;
      // Identifiers are trusted only by membership in the registered column snapshot (ColumnGuardError → 400).
      assertColumnsExist(table.columns, label ? [wktColumn, keyColumn, label] : [wktColumn, keyColumn], tableLabel(table));
      if (!isWktHostingType(String(table.columns[wktColumn]))) {
        return bad(res, `wktColumn "${wktColumn}" does not hold polygons.`);
      }
      const polygons = table.schema ? `${table.schema}.${table.name}` : table.name;

      const authedReq = req as AuthedRequest;
      const username = authedReq.user!.creds.username;
      const sid = authedReq.user!.sid;

      let pointsArgs: BoundaryPointsArgs | undefined;
      if (p) {
        const pTableId = p.tableId as number;
        const pTable = getTable(pTableId);
        if (!pTable) return res.status(404).json({ error: "Points table not found." });
        const agg = p.agg as BoundaryPointsArgs["agg"];
        const valueCol = agg === "count" ? undefined : (p.valueColumn as string);
        const lonCol = p.lonColumn as string;
        const latCol = p.latColumn as string;
        assertColumnsExist(pTable.columns, valueCol ? [lonCol, latCol, valueCol] : [lonCol, latCol], tableLabel(pTable));
        if (valueCol && !NUMERIC_TYPES.has(normalizeType(String(pTable.columns[valueCol])))) {
          return bad(res, `points.valueColumn "${valueCol}" is not numeric.`);
        }
        const sourceViewName = p.sourceViewName as string | undefined;
        if (
          sourceViewName !== undefined &&
          sourceViewName !== "" &&
          !isOwnFilterViewForTable(sourceViewName, { username, sid, tableId: pTableId })
        ) {
          return bad(res, "points.sourceViewName must be your own filter view for the points table.");
        }
        const source =
          sourceViewName !== undefined && sourceViewName !== ""
            ? sourceViewName
            : pTable.schema
              ? `${pTable.schema}.${pTable.name}`
              : pTable.name;
        pointsArgs = { source, lonCol, latCol, agg, valueCol };
      }

      const selectArgs = { polygons, wktCol: wktColumn, keyCol: keyColumn, labelCol: label, points: pointsArgs };
      const opts = { route: MAT_ROUTE, op: "MATERIALIZE" as const };
      try {
        const sqlBody = buildBoundaryViewSelect(selectArgs);
        const viewName = buildBoundaryViewName({
          username,
          sid,
          tableId,
          signature: JSON.stringify(selectArgs),
          hasValue: !!pointsArgs,
        });
        await createOrReplaceMaterialized({
          req: authedReq,
          view: viewName,
          sqlBody,
          ttl: deps.ttlMinutes,
          route: MAT_ROUTE,
          op: "MATERIALIZE",
        });
        const featureCount = decodeCountResult(
          (await kineticaSql(authedReq, buildBoundaryCountSql(viewName), opts)) as Record<string, unknown> | null,
        );
        let stats: { min: number | null; max: number | null; breaks: number[] } = { min: null, max: null, breaks: [] };
        if (pointsArgs) {
          stats = boundaryBreaks(parseBoundaryValues(await kineticaSql(authedReq, buildBoundaryValuesSql(viewName), opts)));
        }
        return res.json({
          viewName,
          featureCount,
          min: stats.min,
          max: stats.max,
          breaks: stats.breaks,
          expiresAt: Date.now() + deps.ttlMinutes * 60 * 1000,
        });
      } catch (err) {
        if (err instanceof BoundaryInputError) return bad(res, err.message);
        // The points filter view expired between the client's resolve and this call.
        if (isTableNotFoundError(err)) {
          return res.status(409).json({ error: "The layer's source view is gone; retry.", code: "BOUNDARY_SOURCE_GONE" });
        }
        throw err;
      }
    }),
  );

  app.post(
    "/api/boundary/feature",
    deps.requireConfig,
    deps.wrap(async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const authedReq = req as AuthedRequest;
      const own = parseOwnBoundaryViewName(body.viewName, {
        username: authedReq.user!.creds.username,
        sid: authedReq.user!.sid,
      });
      if (!own) return bad(res, "viewName must be a boundary view built for this session.");
      let sql: string;
      try {
        sql = buildBoundaryLookupSql({
          view: body.viewName as string,
          lon: body.lon as number,
          lat: body.lat as number,
          hasValue: own.hasValue,
        });
      } catch (e) {
        return bad(res, (e as Error).message);
      }
      try {
        const hit = parseBoundaryLookup(
          await kineticaSql(authedReq, sql, { route: FEATURE_ROUTE, op: "INFO_QUERY" }),
          own.hasValue,
        );
        return res.json(hit ?? { key: null });
      } catch (err) {
        if (isTableNotFoundError(err)) {
          return res.status(409).json({ error: "The boundary view is gone; retry.", code: "BOUNDARY_VIEW_GONE" });
        }
        throw err;
      }
    }),
  );
}
