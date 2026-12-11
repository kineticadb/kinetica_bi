// Phase 166 (H3 hexagon layer): build a per-user H3 aggregate view of a lat/lon layer's source and look up a
// clicked cell. The client never sends SQL or an arbitrary view name: the source is the registered base table or
// the caller's OWN filter view for that table (name rebuilt from the session), columns must exist on the registered
// table, and /api/h3/cell only reads h3 views whose name carries the caller's user + session.
import type { Express, NextFunction, Request, RequestHandler, Response } from "express";
import type { AuthedRequest } from "./auth";
import { getTable } from "./db";
import { kineticaSql } from "./kinetica";
import { assertColumnsExist, tableLabel } from "./lib/columnGuard";
import { NUMERIC_TYPES, normalizeType } from "./lib/columnTypeClass";
import { isTableNotFoundError, decodeCountResult } from "./lib/dvThreshold";
import { createOrReplaceMaterialized } from "./lib/materializedView";
import { buildQuantileSql, parseQuantileResponse } from "./lib/quantileSql";
import {
  H3_MAX_CELLS,
  H3_MAX_CLASSES,
  H3InputError,
  assertH3Resolution,
  isH3Agg,
  buildH3ViewSelect,
  buildH3CellCountSql,
  buildH3StatsSql,
  parseH3Stats,
  buildH3CellLookupSql,
  parseH3CellLookup,
  stepDownResolution,
  normalizeH3Breaks,
  logH3Breaks,
  buildH3ViewName,
  parseOwnH3ViewName,
  isOwnFilterViewForTable,
} from "./lib/h3Sql";

export type H3RouteDeps = {
  requireConfig: RequestHandler;
  wrap: (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>) => RequestHandler; // index.ts asyncHandler
  ttlMinutes: number; // DEFAULT_VIEW_TTL_MINUTES (never re-read the env here)
};

const MAT_ROUTE = "POST /api/h3/materialize";
const CELL_ROUTE = "POST /api/h3/cell";

const bad = (res: Response, error: string) => res.status(400).json({ error });

export function registerH3Routes(app: Express, deps: H3RouteDeps): void {
  app.post(
    "/api/h3/materialize",
    deps.requireConfig,
    deps.wrap(async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const { tableId, sourceViewName, lonColumn, latColumn, resolution, agg, valueColumn } = body;

      if (typeof tableId !== "number" || !Number.isInteger(tableId)) return bad(res, "tableId is required (number).");
      if (typeof lonColumn !== "string" || typeof latColumn !== "string") {
        return bad(res, "lonColumn and latColumn are required strings.");
      }
      let requestedRes: number;
      try {
        requestedRes = assertH3Resolution(resolution);
      } catch (e) {
        return bad(res, (e as Error).message);
      }
      if (!isH3Agg(agg)) return bad(res, "agg must be one of count, sum, avg, min, max.");
      if (agg !== "count" && (typeof valueColumn !== "string" || valueColumn === "")) {
        return bad(res, `valueColumn is required for agg "${agg}".`);
      }
      if (sourceViewName !== undefined && typeof sourceViewName !== "string") {
        return bad(res, "sourceViewName, when provided, must be a string.");
      }

      const table = getTable(tableId);
      if (!table) return res.status(404).json({ error: "Table not found." });

      // Identifiers are trusted only by membership in the registered column snapshot (ColumnGuardError → 400).
      const valueCol = agg === "count" ? undefined : (valueColumn as string);
      assertColumnsExist(table.columns, valueCol ? [lonColumn, latColumn, valueCol] : [lonColumn, latColumn], tableLabel(table));
      if (valueCol && !NUMERIC_TYPES.has(normalizeType(String(table.columns[valueCol])))) {
        return bad(res, `valueColumn "${valueCol}" is not numeric.`);
      }

      const authedReq = req as AuthedRequest;
      const username = authedReq.user!.creds.username;
      const sid = authedReq.user!.sid;
      if (
        sourceViewName !== undefined &&
        sourceViewName !== "" &&
        !isOwnFilterViewForTable(sourceViewName, { username, sid, tableId })
      ) {
        return bad(res, "sourceViewName must be your own filter view for this table.");
      }
      const source =
        typeof sourceViewName === "string" && sourceViewName !== ""
          ? sourceViewName
          : table.schema
            ? `${table.schema}.${table.name}`
            : table.name;

      const opts = { route: MAT_ROUTE, op: "MATERIALIZE" as const };
      const cellArgs = { source, lonCol: lonColumn, latCol: latColumn };
      try {
        // Cell cap: step the resolution down until the view stays under H3_MAX_CELLS (or res 0).
        let effectiveRes = requestedRes;
        for (let i = 0; i < 16; i++) {
          const cells = decodeCountResult(
            (await kineticaSql(authedReq, buildH3CellCountSql({ ...cellArgs, res: effectiveRes }), opts)) as Record<
              string,
              unknown
            > | null,
          );
          if (cells <= H3_MAX_CELLS || effectiveRes === 0) break;
          effectiveRes = stepDownResolution(effectiveRes, cells);
        }

        const viewName = buildH3ViewName({ username, sid, tableId, source, res: effectiveRes, agg, valueCol });
        await createOrReplaceMaterialized({
          req: authedReq,
          view: viewName,
          sqlBody: buildH3ViewSelect({ ...cellArgs, res: effectiveRes, agg, valueCol }),
          ttl: deps.ttlMinutes,
          route: MAT_ROUTE,
          op: "MATERIALIZE",
        });

        const stats = parseH3Stats(await kineticaSql(authedReq, buildH3StatsSql(viewName), opts));
        let breaks: number[] = [];
        const logBreaks = stats.count > 1 && stats.min !== null && stats.max !== null ? logH3Breaks(stats.min, stats.max) : null;
        if (logBreaks) {
          breaks = logBreaks;
        } else if (stats.count > 1 && stats.min !== null && stats.max !== null && stats.min < stats.max) {
          const q = await kineticaSql(
            authedReq,
            buildQuantileSql({ schema: "", table: viewName, column: "h3_value", n: H3_MAX_CLASSES }),
            { route: MAT_ROUTE, op: "QUANTILE" },
          );
          breaks = normalizeH3Breaks(parseQuantileResponse(q), stats.min, stats.max);
        }

        return res.json({
          viewName,
          resolution: effectiveRes,
          cellCount: stats.count,
          min: stats.min,
          max: stats.max,
          breaks,
          expiresAt: Date.now() + deps.ttlMinutes * 60 * 1000,
        });
      } catch (err) {
        if (err instanceof H3InputError) return bad(res, err.message);
        // The filter view the layer reads expired between the client's resolve and this call.
        if (isTableNotFoundError(err)) {
          return res.status(409).json({ error: "The layer's source view is gone; retry.", code: "H3_SOURCE_GONE" });
        }
        throw err;
      }
    }),
  );

  app.post(
    "/api/h3/cell",
    deps.requireConfig,
    deps.wrap(async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const authedReq = req as AuthedRequest;
      const own = parseOwnH3ViewName(body.viewName, {
        username: authedReq.user!.creds.username,
        sid: authedReq.user!.sid,
      });
      if (!own) return bad(res, "viewName must be an H3 view built for this session.");
      if (body.resolution !== undefined && body.resolution !== own.res) {
        return bad(res, "resolution does not match the view.");
      }
      let sql: string;
      try {
        sql = buildH3CellLookupSql({
          view: body.viewName as string,
          lon: body.lon as number,
          lat: body.lat as number,
          res: own.res,
        });
      } catch (e) {
        return bad(res, (e as Error).message);
      }
      try {
        const hit = parseH3CellLookup(await kineticaSql(authedReq, sql, { route: CELL_ROUTE, op: "INFO_QUERY" }));
        return res.json(hit ?? { cell: null });
      } catch (err) {
        if (isTableNotFoundError(err)) {
          return res.status(409).json({ error: "The hexagon view is gone; retry.", code: "H3_VIEW_GONE" });
        }
        throw err;
      }
    }),
  );
}
