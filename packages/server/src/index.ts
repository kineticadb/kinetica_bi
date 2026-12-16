// env first — see env.ts: must evaluate before modules that fail-fast on env
// at import time (sessionStore.ts SESSION_ENCRYPTION_KEY boot validation).
import "./env";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import cookieParser from "cookie-parser";
import cors from "cors";
import express, { NextFunction, Request, Response } from "express";
import {
  clearSessionCookie,
  decodeAndVerifyJwt,
  issueSessionCookie,
  loadSessionForRequest,
  requireAuth,
  verifyKineticaCredentials,
  type AuthedRequest,
} from "./auth";
import { isTableNotFoundError, decodeCountResult, isAggregatedTemplate, decideThreshold, decideAfterPreflight, buildOutputCountSql } from "./lib/dvThreshold";
import { cancelKineticaJobsByTag } from "./lib/kineticaJobs";
import { kineticaSql as kineticaSqlHelper, kineticaWms, kineticaShowTable, getRowLimitConfig } from "./kinetica";
import { parseTemporalColumns } from "./lib/showTableTypes";
import { createViewColumnsCache, buildViewColumnsProbeSql, parseProbeColumns } from "./lib/viewColumns";
import { assertColumnsExist, assertIdentifier, assertSchemaTableColumn, tableLabel, ColumnGuardError, SQL_IDENT_RE } from "./lib/columnGuard";
// v1.25 Phase 122 (SSYNC-V125-02/-03/-04): pure /show/table-body parser + three-outcome
// diff contract for the on-demand schema-check route.
import { tablePresence, parseColumnFingerprints, parseFingerprintSnapshot } from "./lib/schemaFingerprint";
import { diffResult, baselineRequiredResult, tableMissingResult } from "./lib/schemaDiff";
// v1.25 Phase 125 (SSYNC-V125-13/-14/-15/-16/-17): the apply transaction -- the milestone's
// only write path. The route below it stays thin; the write lives in the lib.
import { applySchemaSync } from "./lib/schemaApply";
import type { ColumnFingerprintMap } from "./lib/schemaFingerprint";
// v1.25 Phase 124 (SSYNC-V125-06/-09/-10/-11/-12): the operator-facing impact report.
import { buildImpactReport } from "./lib/schemaImpact";
import type { SchemaCheckResponse } from "./lib/schemaImpact";
import { buildFilterViewName, sanitizeForViewName } from "./lib/viewNaming";
import { createOrReplaceMaterialized } from "./lib/materializedView";
// v1.6 Phase 32 Plan 03: dynamic-view materialize + delete need the Kinetica view-name
// composer (the phase context § D7 — _kbi_dv_u<userId>_d<dashboardId>_<dynamicViewId>).
import { buildDynamicViewName } from "./lib/dynamicViewName";
// v1.24 Phase 119 (DXIM-V124-01/-02/-08): dashboard export assembler + download filename helper.
import { buildDashboardExport, exportFileName } from "./lib/dashboardExport";
// v1.24 Phase 120 (DXIM-V124-03/-10/-11): dashboard import — structural validation then apply.
import { validateImportFile, applyDashboardImport } from "./lib/dashboardImport";
// v1.7 Phase 38 (SCHEMA-V17-06): /api/quantile NTILE bucket-MIN query backing Phase 39 Auto-suggest.
import { buildQuantileSql, parseQuantileResponse } from "./lib/quantileSql";
import { buildTopValuesSql, parseTopValuesResponse } from "./lib/topValuesSql";
import { buildColumnStatsSql, parseColumnStatsResponse } from "./lib/columnStatsSql";
import { buildServerWhereClause, type ActiveFilter } from "./lib/whereClause";
import { composeWhereClause, type SpatialFilter, type SpatialTarget } from "./lib/spatialWhereClause";
// v1.4 Phase 18 — Map info popup spatial-proximity SQL builders + radius conversion.
// All three modes (latlon, wkt, wkb=Kinetica geometry column) are live. The
// wkb mode shares STXY_DISTANCE with wkt — they differ only in column name.
import {
  buildLatLonQuery,
  buildWktQuery,
  buildWkbQuery,
  type SpatialMode,
  type SpatialColumns,
} from "./lib/spatialQuery";
import { pxToGroundDistance, pxToGroundDegrees } from "./lib/radiusConversion";
import { buildLayerExtentSql, runLayerExtent, layerExtentTimeoutMs, type LayerExtentTarget } from "./lib/layerExtent";
import { buildNearestSql, runNearest, nearestTimeoutMs, isValidNearestLimit, type NearestTarget } from "./lib/nearestQuery";
import { getCachedCapabilities } from "./wmsCapabilities";
import {
  KineticaAuthError,
  KineticaPermissionError,
  KineticaUpstreamError,
} from "./kineticaErrors";
import { reconcileExportsOnBoot, startExportSweep } from "./lib/exportCleanup";
import { dropViewsForSid, sweepAiViewsOnBoot, getAiSessionView } from "./lib/aiSessionViews";
import { buildAiDynamicViewName } from "./lib/aiDvName";
import { startAiAuditSweep } from "./lib/aiAudit";
import { discardGeneratedDashboard, discardPendingForUser, sweepGeneratedOnBoot, startGeneratedSweep } from "./lib/aiGenerate";
import { registerAiGenerateRoutes } from "./aiGenerateRoutes";
import { getExportLimits } from "./lib/exportCaps";
import { loadAiConfig } from "./lib/aiConfig";
import { createSession, deleteSession, getSession, startSessionSweep, tryDecodeAccessTokenExp } from "./sessionStore";
import {
  createDashboard,
  createWidget,
  createTable,
  createView,
  db,
  deleteDashboard,
  deleteWidget,
  deleteTable,
  deleteView,
  getDashboard,
  getWidget,
  getTable,
  getView,
  listDashboards,
  listKeptDashboards,
  listWidgets,
  listTables,
  listViews,
  updateDashboard,
  updateWidget,
  updateTable,
  updateViewFilter,
  updateViewStatus,
  listDashboardTables,
  addDashboardTable,
  removeDashboardTable,
  listDashboardLayers,
  createDashboardLayer,
  updateDashboardLayer,
  deleteDashboardLayer,
  reorderDashboardLayers,
  getDashboardLayer,
  // v1.6 Phase 32 Plan 02: Dynamic-view CRUD helpers (DV-V16-01).
  listDashboardDynamicViews,
  createDashboardDynamicView,
  getDashboardDynamicView,
  updateDashboardDynamicView,
  // v1.6 Phase 32 Plan 03: DELETE /api/dynamic-view/:id needs the row-removal helper.
  deleteDashboardDynamicView,
  // v1.15 Phase 75 (COLCFG-V115-01): column display config CRUD helpers.
  listColumnDisplayConfig,
  upsertColumnDisplayConfig,
  deleteColumnDisplayConfig,
  // v1.19 Phase 99 (METRIC-V119-01/02): custom metrics CRUD helpers.
  listCustomMetrics,
  createCustomMetric,
  updateCustomMetric,
  deleteCustomMetric,
  // v1.25 Phase 122 (SSYNC-V125-05): SELECT-only stored-baseline accessor for the schema-check route.
  getTableColumnsFingerprint,
  // v1.25 Phase 124 (SSYNC-V125-06/-09/-10/-11/-12): SELECT-only all-dashboards loader for the
  // impact report's ColumnRefsInput.
  loadColumnRefsInput,
  // v1.25 Phase 125 (SSYNC-V125-16/-17): the sync-history read + per-entry delete accessors.
  listTableSyncHistory,
  getTableSyncHistoryEntry,
  deleteTableSyncHistoryEntry,
  getTableBySchemaName,
} from "./db";
import { DashboardLayer, Table, Widget } from "./types";
// v1.6 Phase 32 Plan 02: substituteViewToken validates that operator-supplied
// template_sql contains `{view}` at create + update time (the phase context D1).
// Throwing MissingViewTokenError → route returns 400 BEFORE persistence.
import { substituteViewToken, MissingViewTokenError } from "./lib/dynamicViewSql";
import {
  validateOidcEnv,
  initOidcClient,
  buildAuthorizationUrl,
  exchangeCode,
  extractUsername,
  mapOidcError,
  type OidcConfig,
} from "./oidc";
// v1.8 RBAC (SCHEMA-V18-03): bootstrap admin username resolution — used for the OIDC
// default-admin boot warning. Import AFTER "./env" (env must stay the first import).
// v1.8 Phase 48 Plan 01 (GATE-V18-01): getEffectiveRolesAndPermissions wired to /me handler.
import { getAppAdminUsername, getEffectiveRolesAndPermissions, getEffectiveRoles, getEffectivePermissions } from "./lib/rbacDb";
import { emitRbacAudit } from "./lib/rbacAudit";
// v1.8 Phase 47 Plan 03 (GUARD-V18-02/03/04): requirePermission factory for mutation route gating.
import { requirePermission } from "./rbac";
// v1.8 Phase 47: PERMISSIONS catalog — canonical permission constants for server enforcement.
import { PERMISSIONS, BUILTIN_ROLES } from "./lib/permissions";
import type { Permission } from "./lib/permissions";
// v1.10 Phase 55-02 (ENFORCE-V110-01..04): per-dashboard view access enforcement + grant CRUD.
import { canViewDashboard, listDashboardGrants, addDashboardGrant, removeDashboardGrant } from "./lib/dashboardAccessDb";
// v1.16 Phase 81 (BRANDFND-02, SECA-V116-01): branding deps — multer upload, magic-byte
// type detection, jsdom DOM environment, DOMPurify SVG sanitization.
import { registerExportRoutes } from "./exportRoutes";
import { registerAiRoutes } from "./aiRoutes";
import { registerAiAuditRoutes } from "./aiAuditRoutes";
import { registerAiFeedbackRoutes } from "./aiFeedbackRoutes";
import { registerGeocodeRoutes } from "./geocodeRoutes";
import { registerH3Routes } from "./h3Routes";
import { registerBoundaryRoutes } from "./boundaryRoutes";
import { BoundaryInputError, resolveBoundaryRef } from "./lib/boundarySql";
import { registerAiProposalRoutes } from "./aiProposalRoutes";
import { registerAiInsightRoutes } from "./aiInsightRoutes";
import { registerAiDvRoutes } from "./aiDvRoutes";
import { registerAiKeepRoutes } from "./aiKeepRoutes";
import { registerMcpRoutes, registerMcpTokenLoginRoute } from "./mcpRoutes";
import multer from "multer";
import { fileTypeFromBuffer } from "file-type";
import { JSDOM } from "jsdom";
import DOMPurify from "dompurify";
// v1.16 Phase 81 (CSS-V116-02): PostCSS AST sanitizer for custom CSS at save time.
import { sanitizeCssPostcss } from "./lib/brandCssSanitizer";
// v2.0 Phase 141 (D-17/D-07): own-write attribution + list read-baseline stamps.
import { stampWrite, stampRead } from "./lib/dashboardVersion";
import { DASHBOARD_VERSION_HEADER, DASHBOARD_VERSION_READ_HEADER, isViewerAiMode } from "@kinetica-bi/shared";

export const createApp = async (): Promise<express.Express> => {
  const app = express();

  const corsOrigins = (process.env.CORS_ORIGIN || "").split(",").map((s) => s.trim()).filter(Boolean);
  app.use(
    cors({
      origin: corsOrigins.length ? corsOrigins : true,
      credentials: true,
      // 141 D-17/D-07: expose ONLY the two dashboard-version headers. client.ts relies on
      // Content-Disposition staying unexposed cross-origin - do not add more here.
      exposedHeaders: [DASHBOARD_VERSION_HEADER, DASHBOARD_VERSION_READ_HEADER]
    })
  );
  app.use(express.json({ limit: "1mb" }));
  app.use(cookieParser());

  // ---- Plan 05-03: AUTH_MODE + OIDC boot ----
  // Read ONCE at createApp() top — NEVER per-route (ARCHITECTURE AP-5).
  // Note: process.env.AUTH_MODE legitimately appears TWICE in this file:
  //   1. The canonical read on the next line (the only "logical" read).
  //   2. The error-message interpolation in the throw below (renders the offending value
  //      so the operator sees what they actually set in the environment).
  // AP-5 forbids per-route reads — both occurrences are at boot, inside createApp(),
  // before any route handler is mounted.
  const authMode = (process.env.AUTH_MODE || "password") as "password" | "oidc";
  if (authMode !== "password" && authMode !== "oidc") {
    throw new Error(`[boot] AUTH_MODE must be 'password' or 'oidc' (got: ${process.env.AUTH_MODE})`);
  }

  // ---- Phase 74 (SETTINGS-V115-01/02/03): env-driven TTL config ----
  // Read ONCE at boot (ARCHITECTURE AP-5 — never re-read process.env per-route).
  // UNLIKE AUTH_MODE, an invalid value does NOT fail-fast: TTL is a non-critical
  // tuning knob, so a deploy typo must not take the app down. Fall back + warn.
  const readPositiveIntEnv = (name: string, def: number): number => {
    const raw = process.env[name];
    if (raw === undefined || raw.trim() === "") return def;
    const n = Number(raw);
    if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0) {
      console.warn(
        `[boot] ${name} must be a positive integer (got: ${JSON.stringify(raw)}); falling back to default ${def}`,
      );
      return def;
    }
    return n;
  };
  const DEFAULT_VIEW_TTL_MINUTES = readPositiveIntEnv("DEFAULT_VIEW_TTL_MINUTES", 5);
  // Phase 133 (AISAFE-V20-01): per-dv-view column list for the filter/materialize guard.
  const viewColumnsCache = createViewColumnsCache({ ttlMs: DEFAULT_VIEW_TTL_MINUTES * 60 * 1000 });
  const TTL_KEEPALIVE_LEAD_MINUTES = readPositiveIntEnv("TTL_KEEPALIVE_LEAD_MINUTES", 1);

  // ---- Phase 90 (COMBO-V118-03): per-table combination-view ceiling ----
  // Deploy-time tuning knob; read ONCE at boot, fallback+warn on invalid (mirrors the TTL knobs).
  // Default 10 matches the web-side MAX_COMBINATION_VIEWS_PER_TABLE constant (filterCombinationStore.ts).
  const MAX_COMBINATION_VIEWS_PER_TABLE = readPositiveIntEnv("MAX_COMBINATION_VIEWS_PER_TABLE", 10);

  // ---- Phase 102 (BARGRP-V119-03): deploy-time cap on rendered bar group-by SERIES ----
  // Read ONCE at boot, fallback+warn on invalid (mirrors the TTL / combination-ceiling knobs).
  // Default 12 matches the web MAX_SERIES timeline cap + auth-store default.
  const MAX_BAR_GROUP_BY_SERIES = readPositiveIntEnv("MAX_BAR_GROUP_BY_SERIES", 12);

  // ---- Phase 127 (EXPRT-V126-01, D-07): admin hard ceiling on the in-browser CSV download. Read ONCE at boot, fallback+warn. Default 100,000 = the per-widget csvDownloadRowCap default and the Phase 131 hand-off point to the background export.
  const CSV_INBROWSER_MAX_ROWS = readPositiveIntEnv("CSV_INBROWSER_MAX_ROWS", 100000);
  // Phase 127 (D-12): per-query max on /me so the records table clamps its page size and paging never skips rows.
  const MAX_ROWS_PER_QUERY = getRowLimitConfig().maxRowsPerQuery;
  // Phase 130 (EXPRT-V126-15, D-18): admin export caps for the Phase 131 dialog. Unset caps are null. Read once.
  const EXPORT_LIMITS = getExportLimits();

  // Phase 133 (AIPRV-V20-01): AI config is read ONCE at boot. Invalid -> AI disabled + loud log; NEVER exits (D-06), NEVER calls the provider (D-07).
  loadAiConfig(process.env);

  // Phase 127 caller audit: INFORMATION_SCHEMA lists feed un-paginated dropdowns; pin an explicit limit so they never inherit an admin-raised KINETICA_MAX_ROWS_PER_QUERY (and are still clamped by it if lowered).
  const DISCOVERY_ROW_LIMIT = 20_000;

  // ---- Phase 94 (FSCOPE-V118-03): deploy-time disable switch for the dv filter-scope UI ----
  // Boolean — absent or anything but "true" → enabled (default, UI shown). "true" → UI hidden for dv-bound vizs.
  // Unlike the TTL/ceiling ints, this is boolean — simple string compare, NOT readPositiveIntEnv.
  const DISABLE_DV_FILTER_SCOPE = process.env.DISABLE_DV_FILTER_SCOPE === "true";

  // Dev-mode split-port workaround (TD-V11-01): when set, prefixes post-OIDC-callback
  // redirects with an absolute origin so the SPA on Vite loads after login. Empty in
  // production (Express serves the built SPA same-origin, so relative paths just work).
  const webRedirectBase = process.env.WEB_REDIRECT_BASE ?? "";

  // ---- Plan 08-01: AUTH_MODE-change session wipe (MODE-05) ----
  // Data-derived contradiction check: if any sessions row has credential_type that
  // contradicts the current authMode, delete those rows before app.listen() so the
  // server never serves a request that could resurrect a wrong-mode session via cookie
  // cache (PITFALLS M-01, M-04). Self-healing: after one successful wipe the
  // contradicting count is 0 and subsequent boots are no-ops.
  // Anti-patterns avoided: AP-1 (this is NOT in db.ts), AP-2 (NOT in sessionStore.ts).
  // Runs unconditionally in BOTH modes — symmetric for password→oidc upgrade AND
  // oidc→password rollback. The COUNT is essentially free.
  const wipeSessionsOnModeChange = (): void => {
    const contradictingType: "password" | "oidc" = authMode === "oidc" ? "password" : "oidc";
    db.transaction(() => {
      const countRow = db
        .prepare("SELECT COUNT(*) AS n FROM sessions WHERE credential_type = ?")
        .get(contradictingType) as { n: number } | undefined;
      const contradictingCount = countRow?.n ?? 0;
      if (contradictingCount === 0) return; // silent no-op
      const result = db
        .prepare("DELETE FROM sessions WHERE credential_type = ?")
        .run(contradictingType);
      console.log(
        JSON.stringify({
          ts: new Date().toISOString(),
          level: "info",
          event: "auth_mode_change_wipe",
          from: contradictingType,
          to: authMode,
          deleted: result.changes,
        })
      );
    })();
  };
  wipeSessionsOnModeChange();

  let oidcConfig: OidcConfig | null = null;
  if (authMode === "oidc") {
    // SC6 fail-fast: validateOidcEnv throws on missing var; initOidcClient throws on
    // Issuer.discover network/parse failure. createApp() rejects; bootstrap IIFE crashes
    // the process before app.listen.
    oidcConfig = validateOidcEnv();
    await initOidcClient(oidcConfig);

    // Structured boot log (pre-empts Phase 8 SC5 wording for I-06 diagnosability).
    // Operators searchable via: jq 'select(.event == "oidc_boot")'
    console.log(
      JSON.stringify({
        ts: new Date().toISOString(),
        level: "info",
        event: "oidc_boot",
        message: `Kinetica must be configured to trust tokens from ${oidcConfig.issuer} with audience ${oidcConfig.clientId}`,
        issuer: oidcConfig.issuer,
        audience: oidcConfig.clientId,
        redirect_uri: oidcConfig.redirectUri,
      })
    );

    // v1.8 RBAC (SCHEMA-V18-03): warn-and-boot when the bootstrap admin is still the
    // default "admin" in OIDC mode. OIDC usernames come from the IdP claim (post-regex),
    // which is rarely literally "admin" — so no OIDC user would short-circuit to admin and
    // roles could only be assigned by users already granted admin. NON-FATAL (analyst default
    // means nobody is locked out). Operators search: jq 'select(.event=="rbac_bootstrap_admin_warning")'.
    const appAdminUsername = getAppAdminUsername();
    if (appAdminUsername.toLowerCase() === "admin") {
      console.warn(
        JSON.stringify({
          ts: new Date().toISOString(),
          level: "warn",
          event: "rbac_bootstrap_admin_warning",
          message:
            "AUTH_MODE=oidc but APP_ADMIN_USERNAME is the default 'admin'. OIDC usernames come from the IdP claim and are rarely literally 'admin'. Set APP_ADMIN_USERNAME to the intended admin's OIDC username (post-regex claim value), or roles can only be assigned by a user already granted the admin role.",
          app_admin_username: appAdminUsername,
          auth_mode: authMode,
        })
      );
    }

    // Unauthenticated reachability probe — fire-and-forget.
    // NOT an OIDC-trust test (no token to send); catches DNS/TLS/connectivity at boot.
    // Failure → structured warn + continue (the phase context: "Don't fail-fast on Kinetica unreachability").
    // Wrapped in async IIFE so any sync throw, async rejection, or non-thenable return
    // from fetch() is fully contained and never propagates to createApp's caller.
    const kineticaUrl = process.env.KINETICA_URL;
    if (kineticaUrl) {
      const probeUrl = `${kineticaUrl.replace(/\/$/, "")}/version`;
      // TODO: Could be made env-configurable via KINETICA_HEALTHCHECK_PATH if any
      // deployment lacks /version. Default hardcoded per the phase context design discretion.
      void (async () => {
        try {
          const response = await fetch(probeUrl);
          if (!response.ok) {
            console.warn(
              JSON.stringify({
                ts: new Date().toISOString(),
                level: "warn",
                event: "kinetica_unreachable",
                url: probeUrl,
                status: response.status,
                message: "Kinetica /version probe returned non-2xx; check KINETICA_URL and trust config",
              })
            );
          }
        } catch (err) {
          console.warn(
            JSON.stringify({
              ts: new Date().toISOString(),
              level: "warn",
              event: "kinetica_unreachable",
              url: probeUrl,
              status: 0,
              message: `Kinetica /version probe failed: ${err instanceof Error ? err.message : String(err)}`,
            })
          );
        }
      })();
    }
  }

  const requireConfig = (req: Request, res: Response, next: NextFunction) => {
    if (!process.env.KINETICA_URL) {
      return res.status(500).json({ error: "Missing KINETICA_URL environment variable." });
    }
    return next();
  };

  // asyncHandler: wraps async route handlers so that thrown errors (including typed Kinetica errors)
  // are forwarded to Express's error middleware via next(err). Without this, Express 4 silently
  // swallows promise rejections from async handlers. Plan 03-02 uses Option A (file-local helper,
  // zero new deps) per the phase context interface note.
  const asyncHandler =
    <T extends Request = Request>(
      fn: (req: T, res: Response, next: NextFunction) => Promise<unknown>
    ) =>
    (req: T, res: Response, next: NextFunction): void => {
      Promise.resolve(fn(req, res, next)).catch(next);
    };

  // v1.16 Phase 81 (BRANDFND-02, SECA-V116-01): branding singletons — instantiated
  // once per app (jsdom JSDOM() startup is ~10-50 ms; pay the cost once per process).
  const _brandDomWindow = new JSDOM("").window;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const _brandPurify = DOMPurify(_brandDomWindow as any);
  const logoUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 256 * 1024 }, // 256 KB hard cap
  });
  // Raster MIMEs that file-type's magic-byte detection can VERIFY. SVG is XML with
  // no magic bytes, so it is NEVER in this set — SVG is detected by content-sniff
  // (see POST /api/branding/logo), never by file-type or by the client-supplied Content-Type.
  const ALLOWED_RASTER_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
  type BrandConfigRow = {
    config_json: string;
    logo_data?: string | null;
    logo_mime?: string | null;
    logo_updated_at?: string | null;
    logo_dark_mime?: string | null;
    logo_dark_updated_at?: string | null;
    favicon_mime?: string | null;
    favicon_updated_at?: string | null;
    updated_at?: string | null;
    updated_by?: string | null;
  };

  app.get("/api/health", (_req, res) => {
    res.json({ status: "ok", service: "kinetica-bi-backend", version: "0.1.0" });
  });

  // Auth
  app.post("/api/auth/login", async (req, res) => {
    // Plan 05-03: OIDC mode disables password login (MODE-01)
    if (authMode !== "password") {
      return res.status(400).json({ error: "Password login is disabled. Use OIDC." });
    }

    const { username, password } = (req.body ?? {}) as { username?: string; password?: string };
    if (!username || !password) {
      return res.status(400).json({ error: "username and password are required." });
    }
    const result = await verifyKineticaCredentials(username, password);
    if (!result.ok) {
      return res.status(result.status).json({ error: result.message });
    }
    const kineticaUrl = process.env.KINETICA_URL;
    if (!kineticaUrl) {
      return res.status(500).json({ error: "KINETICA_URL is not configured." });
    }
    try {
      const sid = createSession({ username, secret: password, kineticaUrl });
      // Phase 47 (v1.8): upsert into known_users on successful login so GET /api/users
      // can list every user who has ever logged in (union with user_roles).
      // Username lowercased per Phase 46 convention. Placed on success path only (Pitfall 4).
      db.prepare(
        `INSERT INTO known_users (username, first_seen, last_seen)
         VALUES (lower(?), datetime('now'), datetime('now'))
         ON CONFLICT(username) DO UPDATE SET last_seen = datetime('now')`
      ).run(username);
      issueSessionCookie(res, username, sid);
    } catch (error) {
      return res.status(500).json({ error: String(error) });
    }
    // v1.8 (post-48 gap fix): login response mirrors /me — without roles/permissions here,
    // hasPermission() is false for everything until a refresh re-runs bootstrap (/me).
    const rp = getEffectiveRolesAndPermissions(username);
    return res.json({ user: { username, roles: rp.roles, permissions: rp.permissions } });
  });

  app.post("/api/auth/logout", async (req, res) => {
    // Best-effort: extract sid even if cookie is malformed; idempotent delete.
    const decoded = decodeAndVerifyJwt(req);
    if (decoded?.sid) {
      // 139 (AISAFE-V20-06): drop this session's AI views AS the user BEFORE the session row (and its credentials) is
      // deleted. The client cannot do it: its DROP calls run after this response clears the cookie. Bounded; never fails logout.
      try { await dropViewsForSid(decoded.sid, { timeoutMs: 3000 }); } catch { /* swallow */ }
      // 142 D-03a: an unkept generated dashboard does not outlive its creator's logout. Bounded; never fails logout.
      try {
        const s = getSession(decoded.sid);
        if (s) await discardPendingForUser(s.username, { timeoutMs: 3000 });
      } catch { /* swallow */ }
      try { deleteSession(decoded.sid); } catch { /* swallow — logout never fails */ }
    }
    clearSessionCookie(res);
    return res.status(204).send();
  });

  app.get("/api/auth/me", (req, res) => {
    // MIGRATION (Pitfall P13): /me must require the sessions row to exist.
    // Previously this only did a JWT signature check; now it checks row existence.
    const loaded = loadSessionForRequest(req);
    if (!loaded) {
      clearSessionCookie(res);
      return res.status(401).json({ error: "Not authenticated.", code: "REAUTH_REQUIRED" });
    }
    // Phase 7 (UX-08 / D-3): include authMode top-level. Closes over the boot-captured const at
    // line 82 — NEVER re-read process.env here (the architecture research AP-5).
    // Phase 48 (GATE-V18-01): extend with roles + permissions for frontend hasPermission gating.
    // Bootstrap-admin short-circuit and analyst fallback are handled inside getEffectiveRolesAndPermissions.
    const { roles, permissions } = getEffectiveRolesAndPermissions(loaded.session.username);
    return res.json({ user: { username: loaded.session.username, roles, permissions }, authMode, ttlKeepaliveLeadMinutes: TTL_KEEPALIVE_LEAD_MINUTES, maxCombinationViewsPerTable: MAX_COMBINATION_VIEWS_PER_TABLE, dvFilterScopeDisabled: DISABLE_DV_FILTER_SCOPE, maxBarGroupBySeriesCap: MAX_BAR_GROUP_BY_SERIES, csvInBrowserMaxRows: CSV_INBROWSER_MAX_ROWS, maxRowsPerQuery: MAX_ROWS_PER_QUERY, exportLimits: EXPORT_LIMITS, mcpEnabled: process.env.MCP_ENABLED === "true" });
  });

  // ---- Plan 05-03: AUTH_MODE-aware routes ----

  // GET /api/auth/config — unauthenticated; bare {authMode}; Cache-Control: no-store (PITFALLS I-03).
  // Mounted BEFORE requireAuth so frontend bootstrap can read it without a session cookie.
  app.get("/api/auth/config", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    return res.json({ authMode });
  });

  // v1.16 Phase 81 (BRANDFND-02): unauthenticated brand config — mounted BEFORE
  // app.use("/api", requireAuth) so the login page can fetch brand without a session.
  // Cache-Control: no-cache, no-store so a reverse proxy cannot serve a stale brand.
  app.get("/api/branding", (_req, res) => {
    res.setHeader("Cache-Control", "no-cache, no-store");
    const row = db
      .prepare("SELECT config_json, logo_mime, logo_updated_at, logo_dark_mime, logo_dark_updated_at, favicon_mime, favicon_updated_at, updated_at FROM brand_config WHERE id = 1")
      .get() as BrandConfigRow | undefined;
    if (!row) return res.json({ config: {}, logoUrl: null, logoDarkUrl: null, faviconUrl: null, updatedAt: null });
    const config = JSON.parse(row.config_json || "{}");
    const logoUrl = row.logo_mime && row.logo_updated_at
      ? `/api/branding/logo?v=${encodeURIComponent(row.logo_updated_at)}`
      : null;
    const logoDarkUrl = row.logo_dark_mime && row.logo_dark_updated_at
      ? `/api/branding/logo?variant=dark&v=${encodeURIComponent(row.logo_dark_updated_at)}`
      : null;
    const faviconUrl = row.favicon_mime && row.favicon_updated_at
      ? `/api/branding/logo?variant=favicon&v=${encodeURIComponent(row.favicon_updated_at)}`
      : null;
    return res.json({ config, logoUrl, logoDarkUrl, faviconUrl, updatedAt: row.updated_at ?? null });
  });

  // v1.16 Phase 81 (SECA-V116-01): public logo bytes, cache-busted by ?v= timestamp.
  // nosniff + immutable cache; rendered client-side as <img> (never inline).
  // Phase 83 Plan 04 (BRANDUI-06): supports ?variant=dark to serve the dark-mode logo.
  app.get("/api/branding/logo", (_req, res) => {
    const qv = (_req.query as Record<string, string>).variant;
    const variant = qv === "dark" ? "dark" : qv === "favicon" ? "favicon" : "primary";
    let logoData: string | null = null;
    let logoMime: string | null = null;
    if (variant === "dark") {
      const row = db
        .prepare("SELECT logo_dark_data, logo_dark_mime FROM brand_config WHERE id = 1")
        .get() as { logo_dark_data: string | null; logo_dark_mime: string | null } | undefined;
      logoData = row?.logo_dark_data ?? null;
      logoMime = row?.logo_dark_mime ?? null;
    } else if (variant === "favicon") {
      const row = db
        .prepare("SELECT favicon_data, favicon_mime FROM brand_config WHERE id = 1")
        .get() as { favicon_data: string | null; favicon_mime: string | null } | undefined;
      logoData = row?.favicon_data ?? null;
      logoMime = row?.favicon_mime ?? null;
    } else {
      const row = db
        .prepare("SELECT logo_data, logo_mime FROM brand_config WHERE id = 1")
        .get() as { logo_data: string | null; logo_mime: string | null } | undefined;
      logoData = row?.logo_data ?? null;
      logoMime = row?.logo_mime ?? null;
    }
    if (!logoData || !logoMime) return res.status(404).end();
    const buf = Buffer.from(logoData, "base64");
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    res.setHeader("Content-Type", logoMime);
    res.setHeader("X-Content-Type-Options", "nosniff");
    return res.send(buf);
  });

  // GET /api/auth/oidc/start — generates state+nonce, sets oidc_state httpOnly cookie, 302→IdP.
  // Returns 400 in password mode (route mounted but inactive, per the phase context).
  app.get("/api/auth/oidc/start", (req, res) => {
    if (authMode !== "oidc") {
      return res.status(400).json({ error: "OIDC is not enabled." });
    }
    const state = randomBytes(32).toString("base64url");
    const nonce = randomBytes(32).toString("base64url");
    res.cookie("oidc_state", JSON.stringify({ state, nonce }), {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      maxAge: 10 * 60 * 1000,           // 10-minute window
      secure: process.env.NODE_ENV === "production",
    });
    const url = buildAuthorizationUrl(state, nonce);
    return res.redirect(url);
  });

  // GET /api/auth/oidc/callback — uses asyncHandler so errors forward to errorMiddleware.
  // Every exit path clears the oidc_state cookie (the phase context locked).
  // All errors redirect to /login?error=<friendlyCode>; never 500/blank (Phase 5 SC2).
  app.get("/api/auth/oidc/callback", asyncHandler(async (req, res) => {
    if (authMode !== "oidc") {
      return res.status(400).json({ error: "OIDC is not enabled." });
    }

    // Parse stored state cookie. Clear it UNCONDITIONALLY before any other logic
    // (the phase context: cookie cleared on every callback exit — success + all errors).
    const rawCookie = (req.cookies as Record<string, string | undefined> | undefined)?.oidc_state;
    res.clearCookie("oidc_state", { path: "/" });

    let stored: { state: string; nonce: string } | null = null;
    try {
      stored = rawCookie ? (JSON.parse(rawCookie) as { state: string; nonce: string }) : null;
    } catch {
      stored = null;
    }

    const query = req.query as Record<string, string | undefined>;
    const codeParam = query.code;
    const returnedState = query.state;
    const idpError = query.error;

    // IdP returned error before code exchange.
    if (idpError) {
      console.error("[oidc] callback: IdP returned error", {
        idpError,
        desc: query.error_description,
      });
      const friendly = idpError === "access_denied" ? "oidc_denied" : "oidc_invalid";
      return res.redirect(`${webRedirectBase}/login?error=${friendly}`);
    }

    // Missing required params or cookie.
    if (!codeParam || !returnedState || !stored) {
      console.error("[oidc] callback: missing code/state/cookie", {
        hasCode: Boolean(codeParam),
        hasState: Boolean(returnedState),
        hasCookie: Boolean(stored),
      });
      return res.redirect(`${webRedirectBase}/login?error=oidc_invalid`);
    }

    // Timing-safe state comparison (PITFALLS C-02).
    // Length check first — timingSafeEqual throws if buffers differ in length (RESEARCH Pitfall 6).
    const a = Buffer.from(returnedState);
    const b = Buffer.from(stored.state);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      console.error("[oidc] callback: state mismatch");
      return res.redirect(`${webRedirectBase}/login?error=oidc_invalid`);
    }

    // Token exchange + ID token verification.
    // exchangeCode internally checks: signature (JWKS), aud, iss, exp, nonce.
    let exchange: { accessToken: string; idToken: string; claims: Record<string, unknown> };
    try {
      exchange = await exchangeCode(codeParam, stored.state, stored.nonce);
    } catch (err) {
      const friendly = mapOidcError(err);
      console.error("[oidc] callback: token exchange failed", {
        friendlyCode: friendly.code,
        rawError: err instanceof Error ? err.message : String(err),
      });
      return res.redirect(`${webRedirectBase}/login?error=${friendly.code}`);
    }

    const { accessToken, idToken, claims } = exchange;

    // Username extraction (PITFALLS T-02: ONLY id_token claims, NEVER access_token).
    if (!oidcConfig) {
      // Defensive: oidcConfig is set when authMode==='oidc' at boot. Reaching here without
      // it is a logic regression. Treat as oidc_invalid; route guard above is the primary defense.
      console.error("[oidc] callback: oidcConfig missing despite authMode=oidc");
      return res.redirect(`${webRedirectBase}/login?error=oidc_invalid`);
    }
    const username = extractUsername(claims, oidcConfig);
    if (!username) {
      console.error("[oidc] callback: username claim absent or empty", {
        claim: oidcConfig.usernameClaim,
      });
      return res.redirect(`${webRedirectBase}/login?error=oidc_no_username`);
    }

    // Session creation. Phase 4 contract:
    //   createSession({ username, secret, kineticaUrl, credentialType, idToken })
    const kineticaUrl = process.env.KINETICA_URL;
    if (!kineticaUrl) {
      console.error("[oidc] callback: KINETICA_URL not configured");
      return res.redirect(`${webRedirectBase}/login?error=oidc_invalid`);
    }

    // PITFALL T-05: warn (do not abort) if the access_token is opaque or its exp claim is unparseable.
    // This means the proactive expiry check in getSession (Plan 06-02) will be skipped for this session;
    // a Kinetica reactive 401 still fires the existing REAUTH chain.
    // Once-per-login: fires at session creation, NOT per request.
    if (tryDecodeAccessTokenExp(accessToken) === null) {
      console.warn(
        JSON.stringify({
          ts: new Date().toISOString(),
          level: "warn",
          event: "oidc_opaque_access_token",
          message: "access_token is opaque or has no parseable exp claim — proactive expiry detection disabled for this session; verify Kinetica trust accepts opaque tokens",
          username,
        })
      );
    }

    const sid = createSession({
      username,
      secret: accessToken,
      kineticaUrl,
      credentialType: "oidc",
      idToken,
    });
    // Phase 47 (v1.8): upsert into known_users on successful OIDC login.
    // Username lowercased per Phase 46 convention. Placed on success path only (Pitfall 4).
    db.prepare(
      `INSERT INTO known_users (username, first_seen, last_seen)
       VALUES (lower(?), datetime('now'), datetime('now'))
       ON CONFLICT(username) DO UPDATE SET last_seen = datetime('now')`
    ).run(username);
    issueSessionCookie(res, username, sid);
    return res.redirect(`${webRedirectBase}/`);
  }));

  // Phase 143: the Claude Desktop connector exchanges its access token for a session (no session yet).
  if (process.env.MCP_ENABLED === "true") registerMcpTokenLoginRoute(app, { wrap: asyncHandler });

  // All routes below require authentication.
  app.use("/api", requireAuth);

  // ─── Branding API — gated writes (BRANDFND-01, SECA-V116-01) ─────────────────
  // The two unauthenticated GETs (GET /api/branding, GET /api/branding/logo) are
  // mounted ABOVE this wall. Only PUT + POST require branding:manage.

  // v1.16 Phase 81 (BRANDFND-01): persist brand config. customCss sanitization is
  // wired in Plan 81-03 — for now store config_json verbatim.
  app.put("/api/branding", ...requirePermission(PERMISSIONS.BRANDING_MANAGE), (req, res) => {
    const { config } = req.body as { config?: unknown };
    if (!config || typeof config !== "object") {
      return res.status(400).json({ error: "config object required" });
    }
    const configObj = config as Record<string, unknown>;
    // v1.16 Phase 81 (CSS-V116-02): sanitize customCss BEFORE storage (defense before write).
    // PostCSS AST walk strips url(), @import, @font-face, expression(), behavior, -moz-binding.
    if (typeof configObj.customCss === "string") {
      configObj.customCss = sanitizeCssPostcss(configObj.customCss);
    }
    const username = (req as AuthedRequest).user!.creds.username;
    db.prepare(
      "UPDATE brand_config SET config_json = ?, updated_at = datetime('now'), updated_by = ? WHERE id = 1"
    ).run(JSON.stringify(configObj), username);
    const row = db
      .prepare("SELECT config_json, updated_at FROM brand_config WHERE id = 1")
      .get() as BrandConfigRow;
    return res.json({ config: JSON.parse(row.config_json), updatedAt: row.updated_at });
  });

  // v1.16 Phase 81 (SECA-V116-01): logo upload — multer memoryStorage. CRITICAL:
  // SVG is XML with NO magic bytes, so fileTypeFromBuffer() returns undefined for
  // every SVG. NEVER decide "is this an SVG?" from file-type OR from the client's
  // req.file.mimetype — an attacker can upload SVG bytes with Content-Type: image/png
  // to skip sanitization (the phase research Pitfall 2). Instead: content-sniff the buffer
  // for SVG/XML markers (independent of declared/detected MIME) and ALWAYS run
  // DOMPurify on anything that looks like SVG; only accept rasters that file-type's
  // magic bytes positively identify; reject everything else with 415.
  app.post(
    "/api/branding/logo",
    ...requirePermission(PERMISSIONS.BRANDING_MANAGE),
    (req, res, next) => {
      // multer MulterError (e.g. LIMIT_FILE_SIZE) does NOT flow through asyncHandler/
      // errorMiddleware — catch here and map fileSize overflow to 413.
      logoUpload.single("logo")(req, res, (err: unknown) => {
        if (err instanceof multer.MulterError) {
          if (err.code === "LIMIT_FILE_SIZE") {
            return res.status(413).json({ error: "Logo exceeds 256 KB limit" });
          }
          return res.status(400).json({ error: err.message });
        }
        if (err) return next(err);
        return next();
      });
    },
    async (req, res) => {
      if (!req.file) return res.status(400).json({ error: "logo file required" });
      const buf = req.file.buffer;
      const detected = await fileTypeFromBuffer(buf); // undefined for SVG (no magic bytes)
      // Content-sniff for SVG/XML in the first ~1KB, independent of any MIME claim.
      const head = buf.subarray(0, 1024).toString("utf8").trimStart();
      const looksSvg = head.startsWith("<?xml") || /<svg[\s>]/i.test(head);

      let storedMime: string;
      let storedData: string;
      if (looksSvg) {
        // Mislabeled or honestly-labeled — if it LOOKS like SVG, sanitize it as SVG.
        const clean = _brandPurify.sanitize(buf.toString("utf8"), {
          USE_PROFILES: { svg: true, svgFilters: true },
          FORBID_TAGS: ["script", "use", "foreignObject"],
          FORBID_ATTR: ["onload", "onclick", "onerror"],
        });
        storedMime = "image/svg+xml";
        storedData = Buffer.from(clean, "utf8").toString("base64");
      } else if (detected && ALLOWED_RASTER_MIMES.has(detected.mime)) {
        // Raster accepted ONLY when magic bytes positively identify an allowed type.
        storedMime = detected.mime;
        storedData = buf.toString("base64");
      } else {
        // Neither content-sniffed SVG nor magic-byte raster → reject.
        return res.status(415).json({ error: "Unsupported logo type" });
      }

      const username = (req as AuthedRequest).user!.creds.username;
      const ts = new Date().toISOString();
      // Phase 83 Plan 04 (BRANDUI-06): branch on variant field from multipart form.
      // multer reads text fields into req.body; variant is sent by uploadBrandLogo(file, "dark").
      // Validation (SVG content-sniff + DOMPurify + magic-byte) is IDENTICAL for both variants —
      // only the target columns and response key differ.
      const bodyVariant = (req.body as Record<string, unknown>)?.variant;
      const variant = bodyVariant === "dark" ? "dark" : bodyVariant === "favicon" ? "favicon" : "primary";
      if (variant === "dark") {
        db.prepare(
          "UPDATE brand_config SET logo_dark_data = ?, logo_dark_mime = ?, logo_dark_updated_at = ?, updated_at = datetime('now'), updated_by = ? WHERE id = 1"
        ).run(storedData, storedMime, ts, username);
        return res.json({ logoDarkUrl: `/api/branding/logo?variant=dark&v=${encodeURIComponent(ts)}` });
      }
      if (variant === "favicon") {
        db.prepare(
          "UPDATE brand_config SET favicon_data = ?, favicon_mime = ?, favicon_updated_at = ?, updated_at = datetime('now'), updated_by = ? WHERE id = 1"
        ).run(storedData, storedMime, ts, username);
        return res.json({ faviconUrl: `/api/branding/logo?variant=favicon&v=${encodeURIComponent(ts)}` });
      }
      db.prepare(
        "UPDATE brand_config SET logo_data = ?, logo_mime = ?, logo_updated_at = ?, updated_at = datetime('now'), updated_by = ? WHERE id = 1"
      ).run(storedData, storedMime, ts, username);
      return res.json({ logoUrl: `/api/branding/logo?v=${encodeURIComponent(ts)}` });
    }
  );

  // DELETE /api/branding/logo — remove the stored logo (used by Reset-to-default and any
  // future per-slot "remove" affordance). ?variant=dark clears the dark override; default
  // clears the primary. Gated on branding:manage. Nulling already-null columns is a safe no-op.
  app.delete(
    "/api/branding/logo",
    ...requirePermission(PERMISSIONS.BRANDING_MANAGE),
    (req, res) => {
      const dv = (req.query as Record<string, string>).variant;
      const variant = dv === "dark" ? "dark" : dv === "favicon" ? "favicon" : "primary";
      const username = (req as AuthedRequest).user!.creds.username;
      if (variant === "dark") {
        db.prepare(
          "UPDATE brand_config SET logo_dark_data = NULL, logo_dark_mime = NULL, logo_dark_updated_at = NULL, updated_at = datetime('now'), updated_by = ? WHERE id = 1"
        ).run(username);
      } else if (variant === "favicon") {
        db.prepare(
          "UPDATE brand_config SET favicon_data = NULL, favicon_mime = NULL, favicon_updated_at = NULL, updated_at = datetime('now'), updated_by = ? WHERE id = 1"
        ).run(username);
      } else {
        db.prepare(
          "UPDATE brand_config SET logo_data = NULL, logo_mime = NULL, logo_updated_at = NULL, updated_at = datetime('now'), updated_by = ? WHERE id = 1"
        ).run(username);
      }
      return res.json({ cleared: true });
    }
  );

  // Dashboard persistence
  // 144 (ACCESS-V21-01): a dashboard-scoped write on a dashboard the caller cannot open gets the same 404 as opening it.
  // Runs AFTER requirePermission (403 first, like ai-keep) and before any validation, write or Kinetica call.
  // Returns true when it has already sent the 404 (mirrors denyAiWidget).
  const denyHiddenDashboard = (req: Request, res: Response, dashboardId: number | undefined): boolean => {
    const username = (req as AuthedRequest).user!.creds.username;
    if (dashboardId !== undefined && Number.isFinite(dashboardId) && getDashboard(dashboardId) && canViewDashboard(username, dashboardId)) return false;
    res.status(404).json({ error: "Dashboard not found." });
    return true;
  };

  // ENFORCE-V110-01: server-side filter — bypass users (manage_access) get all;
  // everyone else gets only dashboards for which canViewDashboard returns true.
  app.get("/api/dashboards", (req, res) => {
    const username = (req as AuthedRequest).user!.creds.username;
    const all = listDashboards();
    const visible = all.filter((d) => canViewDashboard(username, d.id));
    return res.json({ data: visible });
  });

  app.post("/api/dashboards", ...requirePermission(PERMISSIONS.DASHBOARDS_CREATE), (req, res) => {
    const { name, description } = req.body as { name?: string; description?: string };
    if (!name) return res.status(400).json({ error: "Dashboard name is required." });
    const dashboard = createDashboard(name, description);
    return res.status(201).json(dashboard);
  });

  // v1.24 Phase 120 (DXIM-V124-03/10/11): dashboard import.
  //
  // Gate: dashboards:create AND datasets:manage. Both already exist — designer and admin hold both,
  // analyst and user_admin hold neither. requirePermission()'s element [0] (requireAuth) is
  // documented idempotent, which is what makes two back-to-back spreads a genuine AND-gate.
  // No new PERMISSIONS entry is added; doing so would ripple across four spec files and
  // permissionGroups wiring for no behavioural gain.
  //
  // NOTE: no non-leak 404 here. The per-dashboard GETs collapse "missing" and "denied" into one 404
  // so export cannot enumerate dashboard ids. Import CREATES — there is no existing id to leak — so
  // the RBAC 403 is the correct and honest answer. Do not "fix" this into a 404.
  app.post(
    "/api/dashboards/import",
    ...requirePermission(PERMISSIONS.DASHBOARDS_CREATE),
    ...requirePermission(PERMISSIONS.DATASETS_MANAGE),
    (req, res) => {
      // Tier 1 runs entirely in memory, BEFORE any transaction opens — which is what makes
      // DXIM-V124-11's "changes nothing" guarantee true by construction rather than by rollback.
      const result = validateImportFile(req.body);
      if (!result.ok) {
        return res.status(400).json({ error: result.rejection.message, code: result.rejection.code });
      }
      try {
        const report = applyDashboardImport(result.file);
        return res.status(201).json({ data: { ...report, preflightDangling: result.dangling } });
      } catch (err) {
        // The ONE place import diverges from this file's "let typed errors bubble to
        // errorMiddleware" convention: a SQLite constraint error mid-import is not a typed
        // Kinetica error, so it would become a bare 500 and the operator would not learn the
        // crucial fact — that the transaction rolled back and nothing was left behind.
        console.error(
          JSON.stringify({
            ts: new Date().toISOString(),
            level: "error",
            event: "dashboard_import_failed",
            message: err instanceof Error ? err.message : String(err),
          })
        );
        return res.status(422).json({
          error: "Import failed partway through and was rolled back. No dashboard, widgets, layers or table entries were created.",
          code: "IMPORT_FAILED",
        });
      }
    }
  );

  app.patch("/api/dashboards/:id", ...requirePermission(PERMISSIONS.DASHBOARDS_EDIT), (req, res) => {
    const id = Number(req.params.id);
    if (denyHiddenDashboard(req, res, id)) return;
    const body = req.body as { filter_display_mode?: unknown; viewer_ai?: unknown };
    if ("filter_display_mode" in body && body.filter_display_mode !== "topbar" && body.filter_display_mode !== "panel") {
      return res.status(400).json({ error: "filter_display_mode must be 'topbar' or 'panel'." });
    }
    if ("viewer_ai" in body && !isViewerAiMode(body.viewer_ai)) {
      return res.status(400).json({ error: "viewer_ai must be 'off', 'answers_filters' or 'session_only'." });
    }
    const updated = stampWrite(res, id, () => updateDashboard(id, req.body));
    if (!updated) return res.status(404).json({ error: "Dashboard not found." });
    return res.json(updated);
  });

  app.delete("/api/dashboards/:id", ...requirePermission(PERMISSIONS.DASHBOARDS_DELETE), asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    if (denyHiddenDashboard(req, res, id)) return;
    // 142: a pending generated dashboard goes through the one discard helper (drops its AI session views too).
    if (getDashboard(id)?.generated_pending) {
      const r = await discardGeneratedDashboard(id);
      return r.deleted ? res.status(204).send() : res.status(404).json({ error: "Dashboard not found." });
    }
    const ok = deleteDashboard(id);
    if (!ok) return res.status(404).json({ error: "Dashboard not found." });
    return res.status(204).send();
  }));

  // ─── Dashboard Access Grant CRUD (ENFORCE-V110-03/04) ─────────────────────────
  // All three routes are gated by dashboards:manage_access. Admin and designer hold it
  // by default; manage_access holders are also bypass users (see canViewDashboard), so
  // 404 here means truly absent (not a denied visibility case).
  // Audit emitted on-change only (audit-on-change decision) to avoid noise from idempotent re-grants.

  // GET /api/dashboards/:id/access — list grants (manage_access holders only)
  app.get("/api/dashboards/:id/access", ...requirePermission(PERMISSIONS.DASHBOARDS_MANAGE_ACCESS), (req, res) => {
    const id = Number(req.params.id);
    if (!getDashboard(id)) return res.status(404).json({ error: "Dashboard not found." });
    return res.json({ grants: listDashboardGrants(id) });
  });

  // POST /api/dashboards/:id/access — add a user or role grant
  app.post("/api/dashboards/:id/access", ...requirePermission(PERMISSIONS.DASHBOARDS_MANAGE_ACCESS), (req, res) => {
    const id = Number(req.params.id);
    const { grantee_type, grantee } = req.body as { grantee_type?: string; grantee?: string };
    if ((grantee_type !== "user" && grantee_type !== "role") || typeof grantee !== "string" || grantee.trim() === "") {
      return res.status(400).json({ error: "grantee_type ('user'|'role') and grantee are required." });
    }
    if (denyHiddenDashboard(req, res, id)) return;
    const target = getDashboard(id)!;
    if (target.generated_pending) return res.status(409).json({ error: "This dashboard hasn't been kept yet, so it can't be shared.", code: "DASHBOARD_NOT_KEPT" });
    const actor = (req as AuthedRequest).user!.creds.username;
    const before = listDashboardGrants(id);
    const inserted = addDashboardGrant(id, grantee_type, grantee);
    const after = listDashboardGrants(id);
    if (inserted) {
      emitRbacAudit(db, {
        actor,
        action: "dashboard_access_granted",
        target: `dashboard:${id}:${grantee_type}:${grantee.trim().toLowerCase()}`,
        before_json: JSON.stringify(before),
        after_json: JSON.stringify(after),
      });
    }
    return res.status(201).json({ grants: after });
  });

  // DELETE /api/dashboards/:id/access — remove a user or role grant (body carries grantee_type + grantee)
  // Idempotent: removing a non-existent grant returns 200 with current grants (not 404).
  app.delete("/api/dashboards/:id/access", ...requirePermission(PERMISSIONS.DASHBOARDS_MANAGE_ACCESS), (req, res) => {
    const id = Number(req.params.id);
    const { grantee_type, grantee } = req.body as { grantee_type?: string; grantee?: string };
    if ((grantee_type !== "user" && grantee_type !== "role") || typeof grantee !== "string" || grantee.trim() === "") {
      return res.status(400).json({ error: "grantee_type ('user'|'role') and grantee are required." });
    }
    if (denyHiddenDashboard(req, res, id)) return;
    const actor = (req as AuthedRequest).user!.creds.username;
    const before = listDashboardGrants(id);
    const removed = removeDashboardGrant(id, grantee_type, grantee);
    const after = listDashboardGrants(id);
    if (removed) {
      emitRbacAudit(db, {
        actor,
        action: "dashboard_access_revoked",
        target: `dashboard:${id}:${grantee_type}:${grantee.trim().toLowerCase()}`,
        before_json: JSON.stringify(before),
        after_json: JSON.stringify(after),
      });
    }
    return res.json({ grants: after });
  });

  // Widget persistence
  // ENFORCE-V110-02: collapse access check into existing 404 guard (404, NOT 403 — hides existence).
  app.get("/api/dashboards/:id/widgets", (req, res) => {
    const id = Number(req.params.id);
    const username = (req as AuthedRequest).user!.creds.username;
    if (!getDashboard(id) || !canViewDashboard(username, id)) return res.status(404).json({ error: "Dashboard not found." });
    stampRead(res, id, "widgets");
    return res.json({ data: listWidgets(id) });
  });

  // v1.24 Phase 119 (DXIM-V124-01): dashboard export.
  // Auth mirrors the five sibling per-dashboard GETs exactly: 404 for BOTH "no such dashboard"
  // and "not permitted", so export does not become the one endpoint that reveals which dashboard
  // ids exist. No additional permission gate is added — dashboards:view has zero enforcement
  // call sites in this file and canViewDashboard IS the control. No Kinetica-config guard either
  // — export never touches Kinetica.
  app.get("/api/dashboards/:id/export", (req, res) => {
    const id = Number(req.params.id);
    const username = (req as AuthedRequest).user!.creds.username;
    if (!getDashboard(id) || !canViewDashboard(username, id)) return res.status(404).json({ error: "Dashboard not found." });
    const payload = buildDashboardExport(id)!;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${exportFileName(payload.dashboard)}"`);
    // Explicit send of a pre-stringified body: res.json() would re-derive Content-Type and would
    // minify. Pretty-print is deliberate — the file exists to be reviewed, diffed and attached to
    // a ticket (the phase context locked decision 1).
    return res.send(JSON.stringify(payload, null, 2));
  });

  // 137 (AIGOV-V20-01): adding the AI Assistant widget needs "Use AI"; the UI gate alone is not enough.
  const denyAiWidget = (req: Request, res: Response): boolean => {
    const username = (req as AuthedRequest).user!.creds.username;
    if (getEffectivePermissions(username).has(PERMISSIONS.AI_USE)) return false;
    res.status(403).json({ error: "You need the Use AI permission to add the AI assistant.", code: "PERMISSION_DENIED", permission: PERMISSIONS.AI_USE });
    return true;
  };

  app.post("/api/dashboards/:id/widgets", ...requirePermission(PERMISSIONS.DASHBOARDS_EDIT), (req, res) => {
    const dashboardId = Number(req.params.id);
    if (denyHiddenDashboard(req, res, dashboardId)) return;
    const input = req.body as Omit<Widget, "id" | "dashboard_id" | "created_at" | "updated_at">;
    if (!input?.title || !input?.type) {
      return res.status(400).json({ error: "Widget requires 'title' and 'type'." });
    }
    if (input.type === ("ai" as Widget["type"]) && denyAiWidget(req, res)) return;
    const widget = stampWrite(res, dashboardId, () => createWidget(dashboardId, {
      title: input.title,
      type: input.type,
      position: input.position ?? 0,
      config: input.config ?? {}
    }));
    return res.status(201).json(widget);
  });

  app.patch("/api/widgets/:id", ...requirePermission(PERMISSIONS.WIDGETS_CONFIGURE), (req, res) => {
    const id = Number(req.params.id);
    const widget = getWidget(id);
    if (!widget) return res.status(404).json({ error: "Widget not found." });
    if (denyHiddenDashboard(req, res, widget.dashboard_id)) return;
    if (req.body?.type === "ai" && widget.type !== ("ai" as Widget["type"]) && denyAiWidget(req, res)) return;
    const updated = stampWrite(res, widget.dashboard_id, () => updateWidget(id, req.body));
    if (!updated) return res.status(404).json({ error: "Widget not found." });
    return res.json(updated);
  });

  app.delete("/api/widgets/:id", ...requirePermission(PERMISSIONS.DASHBOARDS_EDIT), (req, res) => {
    const id = Number(req.params.id);
    const widget = getWidget(id);
    if (!widget) return res.status(404).json({ error: "Widget not found." });
    if (denyHiddenDashboard(req, res, widget.dashboard_id)) return;
    const ok = stampWrite(res, widget.dashboard_id, () => deleteWidget(id));
    if (!ok) return res.status(404).json({ error: "Widget not found." });
    return res.status(204).send();
  });

  // Dashboard-Table associations
  // ENFORCE-V110-02: collapse access check into existing 404 guard.
  app.get("/api/dashboards/:id/tables", (req, res) => {
    const id = Number(req.params.id);
    const username = (req as AuthedRequest).user!.creds.username;
    if (!getDashboard(id) || !canViewDashboard(username, id)) return res.status(404).json({ error: "Dashboard not found." });
    stampRead(res, id, "tables");
    return res.json({ data: listDashboardTables(id) });
  });

  app.post("/api/dashboards/:id/tables", ...requirePermission(PERMISSIONS.DASHBOARDS_EDIT), (req, res) => {
    const dashboardId = Number(req.params.id);
    if (denyHiddenDashboard(req, res, dashboardId)) return;
    const { table_id } = req.body as { table_id?: number };
    if (!table_id) return res.status(400).json({ error: "table_id is required." });
    if (!getTable(table_id)) return res.status(404).json({ error: "Table not found." });
    stampWrite(res, dashboardId, () => addDashboardTable(dashboardId, table_id));
    return res.status(201).json({ data: listDashboardTables(dashboardId) });
  });

  app.delete("/api/dashboards/:dashboardId/tables/:tableId", ...requirePermission(PERMISSIONS.DASHBOARDS_EDIT), (req, res) => {
    const dashboardId = Number(req.params.dashboardId);
    const tableId = Number(req.params.tableId);
    if (denyHiddenDashboard(req, res, dashboardId)) return;
    const ok = stampWrite(res, dashboardId, () => removeDashboardTable(dashboardId, tableId));
    if (!ok) return res.status(404).json({ error: "Association not found." });
    return res.status(204).send();
  });

  // ─── Dashboard Layers (Phase 12) ──────────────────────────────────────────
  // PITFALL (RESEARCH Open Q1): reorder route MUST be registered BEFORE the
  // :layerId parameterised route. Express matches routes in registration order;
  // if reversed, "reorder" would be matched as the literal value of :layerId.

  // ENFORCE-V110-02: collapse access check into existing 404 guard.
  app.get("/api/dashboards/:id/layers", (req, res) => {
    const id = Number(req.params.id);
    const username = (req as AuthedRequest).user!.creds.username;
    if (!getDashboard(id) || !canViewDashboard(username, id)) return res.status(404).json({ error: "Dashboard not found." });
    stampRead(res, id, "layers");
    return res.json({ data: listDashboardLayers(id) });
  });

  app.post("/api/dashboards/:id/layers", ...requirePermission(PERMISSIONS.LAYERS_MANAGE), (req, res) => {
    const dashboardId = Number(req.params.id);
    if (denyHiddenDashboard(req, res, dashboardId)) return;
    const { table_id, layer_type, position, config } = req.body as {
      table_id?: number; layer_type?: "KineticaWms"; position?: number; config?: Record<string, unknown>;
    };
    if (typeof table_id !== "number") {
      return res.status(400).json({ error: "table_id (number) is required." });
    }
    if (layer_type !== undefined && layer_type !== "KineticaWms") {
      return res.status(400).json({ error: "layer_type must be 'KineticaWms'." });
    }
    const layer = stampWrite(res, dashboardId, () => createDashboardLayer(dashboardId, { table_id, layer_type, position, config }));
    return res.status(201).json(layer);
  });

  // REORDER — must precede :layerId
  app.patch("/api/dashboards/:id/layers/reorder", ...requirePermission(PERMISSIONS.LAYERS_MANAGE), (req, res) => {
    const dashboardId = Number(req.params.id);
    if (denyHiddenDashboard(req, res, dashboardId)) return;
    const { orderedIds } = req.body as { orderedIds?: number[] };
    if (!Array.isArray(orderedIds) || orderedIds.some((n) => typeof n !== "number")) {
      return res.status(400).json({ error: "orderedIds (number[]) is required." });
    }
    try {
      const layers = stampWrite(res, dashboardId, () => reorderDashboardLayers(dashboardId, orderedIds));
      return res.json({ data: layers });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "reorder failed";
      return res.status(400).json({ error: msg });
    }
  });

  app.patch("/api/dashboards/:id/layers/:layerId", ...requirePermission(PERMISSIONS.LAYERS_MANAGE), (req, res) => {
    const layerId = Number(req.params.layerId);
    const layer = getDashboardLayer(layerId);
    if (!layer) return res.status(404).json({ error: "Layer not found." });
    if (denyHiddenDashboard(req, res, layer.dashboard_id)) return;
    // v1.4 Phase 19 (CONFIG-V14-01): pass-through forwarding of info_enabled / info_columns /
    // info_template alongside existing table_id / position / config. No strict validation here —
    // Phase 22 UI will validate; Phase 19 keeps the existing pass-through pattern.
    // v1.6 Phase 35 (DV-V16-13): additionally forwards dynamic_view_id (number | null) — same
    // pass-through trust model (frontend picker constructs an integer, server forwards verbatim).
    // v1.7 Phase 38 (SCHEMA-V17-02): additionally forwards cb_config + track_config JSON strings.
    // Same trust model as info_* / dynamic_view_id — frontend constructs / validates the JSON
    // string; server forwards verbatim to updateDashboardLayer. Phase 39 form UI does client-side
    // validation; server validation intentionally absent (Kinetica accepts permissive CB_VALS
    // shapes per Phase 37 OQ-4).
    const body = req.body as Partial<Pick<DashboardLayer,
      | "table_id"
      | "position"
      | "config"
      | "info_enabled"
      | "info_columns"
      | "info_template"
      | "dynamic_view_id"
      // v1.7 Phase 38 (SCHEMA-V17-02): classbreak + track config JSON pass-through.
      // Same trust model as info_* / dynamic_view_id — frontend constructs / validates
      // the JSON string; server forwards verbatim to updateDashboardLayer. Phase 39 form
      // UI does client-side Zod-free validation; Kinetica accepts permissive CB_VALS
      // shapes (Phase 37 OQ-4) so server validation is intentionally absent.
      | "cb_config"
      | "track_config"
      // v1.18 Phase 93 (FSCOPE-V118-02): filter_scope — TOP-LEVEL column, never inside config.
      // Body field is typed string | null (column shape), but client sends a FilterSelectionConfig
      // OBJECT. Route stringifies on write so updateDashboardLayer receives a string. Both the
      // write=stringify (here) and read=JSON.parse (mapDashboardLayer) sides are explicit so the
      // object round-trips cleanly and server tsc stays clean.
      | "filter_scope"
    >>;
    // v1.18 Phase 93: stringify filter_scope object → string before persisting.
    // Guarded by "filter_scope" in body so omitted field stays absent (preserve-on-omit).
    if ("filter_scope" in body) {
      const rawFilterScope = (body as any).filter_scope;
      body.filter_scope = rawFilterScope == null ? null : JSON.stringify(rawFilterScope);
    }
    const updated = stampWrite(res, layer.dashboard_id, () => updateDashboardLayer(layerId, body));
    if (!updated) return res.status(404).json({ error: "Layer not found." });
    return res.json(updated);
  });

  app.delete("/api/dashboards/:id/layers/:layerId", ...requirePermission(PERMISSIONS.LAYERS_MANAGE), (req, res) => {
    const layerId = Number(req.params.layerId);
    const layer = getDashboardLayer(layerId);
    if (!layer) return res.status(404).json({ error: "Layer not found." });
    if (denyHiddenDashboard(req, res, layer.dashboard_id)) return;
    const ok = stampWrite(res, layer.dashboard_id, () => deleteDashboardLayer(layerId));
    if (!ok) return res.status(404).json({ error: "Layer not found." });
    return res.status(204).send();
  });

  // Dashboard-Table Views
  // ENFORCE-V110-02: collapse access check into existing 404 guard.
  app.get("/api/dashboards/:id/views", (req, res) => {
    const id = Number(req.params.id);
    const username = (req as AuthedRequest).user!.creds.username;
    if (!getDashboard(id) || !canViewDashboard(username, id)) return res.status(404).json({ error: "Dashboard not found." });
    return res.json({ data: listViews(id) });
  });

  app.post("/api/dashboards/:id/views", ...requirePermission(PERMISSIONS.DASHBOARDS_EDIT), (req, res) => {
    const dashboardId = Number(req.params.id);
    if (denyHiddenDashboard(req, res, dashboardId)) return;
    const { table_id, view_name, filter_clause } = req.body as {
      table_id?: number;
      view_name?: string;
      filter_clause?: string;
    };
    if (!table_id || !view_name) {
      return res.status(400).json({ error: "table_id and view_name are required." });
    }
    if (!getTable(table_id)) return res.status(404).json({ error: "Table not found." });
    const view = createView(dashboardId, table_id, view_name, filter_clause ?? "");
    return res.status(201).json(view);
  });

  app.patch("/api/views/:id", ...requirePermission(PERMISSIONS.DASHBOARDS_EDIT), (req, res) => {
    const id = Number(req.params.id);
    const existingView = getView(id);
    if (!existingView) return res.status(404).json({ error: "View not found." });
    if (denyHiddenDashboard(req, res, existingView.dashboard_id)) return;
    const { filter_clause } = req.body as { filter_clause?: string };
    if (filter_clause === undefined) return res.status(400).json({ error: "filter_clause is required." });
    const updated = updateViewFilter(id, filter_clause);
    if (!updated) return res.status(404).json({ error: "View not found." });
    return res.json(updated);
  });

  app.delete("/api/views/:id", ...requirePermission(PERMISSIONS.DASHBOARDS_EDIT), (req, res) => {
    const id = Number(req.params.id);
    const view = getView(id);
    if (!view) return res.status(404).json({ error: "View not found." });
    if (denyHiddenDashboard(req, res, view.dashboard_id)) return;
    deleteView(id);
    return res.status(204).send();
  });

  // Create (or recreate) the materialized view on Kinetica
  // PHASE 3 NOTE: Materialize keeps its try/catch because it must call updateViewStatus("error")
  // as a side effect on every failure path (status persistence). The catch block does the side
  // effect, then forwards via next(err) so the middleware translates the HTTP response.
  // (the phase context §"Single exception: materialize")
  app.post("/api/views/:id/materialize", requireConfig, ...requirePermission(PERMISSIONS.DASHBOARDS_EDIT), asyncHandler(async (req, res, next) => {
    const id = Number(req.params.id);
    const view = getView(id);
    if (!view) return res.status(404).json({ error: "View not found." });
    if (denyHiddenDashboard(req, res, view.dashboard_id)) return;

    const table = getTable(view.table_id);
    if (!table) return res.status(404).json({ error: "Source table not found." });

    const sourceTable = table.schema ? `${table.schema}.${table.name}` : table.name;
    const whereClause = view.filter_clause?.trim() ? ` WHERE ${view.filter_clause}` : "";
    const ddl = `CREATE OR REPLACE MATERIALIZED VIEW ${view.view_name} AS SELECT * FROM ${sourceTable}${whereClause}`;

    try {
      await kineticaSqlHelper(req as AuthedRequest, ddl, {
        route: "POST /api/views/:id/materialize",
        op: "MATERIALIZE",
        extra: { limit: 1 },
      });
      const updated = updateViewStatus(id, "created");
      return res.json({ view: updated, ddl });
    } catch (err) {
      // PRESERVE: persist view status="error" with the error message before forwarding.
      // Middleware sends the 401/403/502 response; route is responsible for the side effect.
      if (
        err instanceof KineticaAuthError ||
        err instanceof KineticaPermissionError ||
        err instanceof KineticaUpstreamError
      ) {
        updateViewStatus(id, "error", err.message);
      } else {
        // Defensive: unexpected non-typed error — still persist as error.
        updateViewStatus(id, "error", "Failed to materialize view");
      }
      return next(err);
    }
  }));

  // ═══════════════════════════════════════════════════════════════════════════════
  // ANALYST-PASSTHROUGH BOUNDARY (GUARD-V18-03)
  // ═══════════════════════════════════════════════════════════════════════════════
  //
  // Routes below this comment are gated by requireAuth ONLY — NO requirePermission.
  // These are the "analyst interaction" routes: every authenticated user can reach
  // them regardless of their assigned role or the analyst-passthrough fallback.
  //
  // WHY each route is here:
  //   POST /api/filter/materialize   — click-through drill-down; the core product value.
  //                                    Session-scoped view name (username+sid) prevents
  //                                    cross-user leakage. Gating this on ANY write
  //                                    permission breaks the analyst role entirely.
  //   DELETE /api/filter/materialize — analyst clears their own session filter.
  //   POST /api/dynamic-view/materialize — fires on every filter change for widgets
  //                                    bound to a dynamic view; analysts trigger this.
  //   POST /api/dynamic-view/:id/drop — lifecycle cleanup at logout/dashboard-switch;
  //                                    called automatically, not by user intent.
  //                                    DISTINCT from DELETE /api/dynamic-view/:id which
  //                                    deletes the saved config and requires DYNAMIC_VIEWS_MANAGE.
  //   POST /api/dynamic-view/preview — reads data only; no persistent resource created.
  //                                    Designer surface (DynamicViewsModal) but auth-only
  //                                    route since it performs no writes.
  //   POST /api/info/query           — spatial nearest-neighbor read; map popup interaction.
  //   POST /api/top-values           — column cardinality probe for Data Filter widget dropdowns.
  //   POST /api/column-stats         — chart config column stats; visible to all roles.
  //   POST /api/quantile             — NTILE query backing class-break auto-suggest.
  //   POST /api/sql                  — general Kinetica passthrough for all widget renders.
  //                                    DATA ACCESS enforced by Kinetica per-user creds.
  //   GET  /api/wms                  — map tile proxy; analyst views maps.
  //   GET  /api/wms/capabilities     — WMS metadata; all roles may view maps.
  //   GET  /api/kinetica/*           — schema/table/column discovery; auth-only per CONTEXT.
  //   GET  /api/tables               — app table registry reads.
  //   GET  /api/tables/:id           — single table read.
  //   POST   /api/exports            — start a background export of a records widget; gated by
  //                                    canViewDashboard on the widget's dashboard (EXPRT-V126-17).
  //   GET    /api/exports            — the caller's own export history.
  //   GET    /api/exports/:id        — status; ownership-checked (404 for not-yours).
  //   POST   /api/exports/:id/cancel — cancel own running export.
  //   DELETE /api/exports/:id        — delete own export (cancels first if running).
  //   GET    /api/exports/:id/download — own COMPLETE export only, Range-resumable (Plan 129-03).
  //
  // If adding a new route, ask: "Can an analyst (dashboards:view only) need this?"
  //   YES → place here with requireAuth (or requireAuth + requireConfig) only.
  //   NO  → place in the guarded section with requirePermission(...).
  // ═══════════════════════════════════════════════════════════════════════════════

  // v1.26 Phase 129: background export routes (requireAuth only — see boundary list above).
  registerExportRoutes(app);
  // v2.0 Phase 135: AI routes (POST /api/ai/ask requires ai:use; GET /api/ai/config requireAuth).
  registerAiRoutes(app);
  registerAiAuditRoutes(app);
  registerAiFeedbackRoutes(app);
  registerGeocodeRoutes(app, { wrap: asyncHandler });
  // Phase 166: H3 hexagon layer (aggregate view + click-to-filter cell lookup).
  registerH3Routes(app, { requireConfig, wrap: asyncHandler, ttlMinutes: DEFAULT_VIEW_TTL_MINUTES });
  // Phase 167: boundaries layer (choropleth view of a polygon table + clicked-polygon lookup).
  registerBoundaryRoutes(app, { requireConfig, wrap: asyncHandler, ttlMinutes: DEFAULT_VIEW_TTL_MINUTES });
  registerAiProposalRoutes(app);
  // v2.2 Phase 155: Find insights - Add chart
  registerAiInsightRoutes(app);
  // v2.0 Phase 139: ad-hoc AI dynamic views (materialize/drop/list); session-only, registry-backed.
  registerAiDvRoutes(app, { requireConfig, wrap: asyncHandler, ttlMinutes: DEFAULT_VIEW_TTL_MINUTES, viewColumnsCache });
  // v2.0 Phase 141: Keep (persist the AI session's folded change set); the server is the authority.
  registerAiKeepRoutes(app, { requireConfig, wrap: asyncHandler, viewColumnsCache });
  // v2.0 Phase 142: Generate from a table (pending dashboard) + creator-only discard.
  registerAiGenerateRoutes(app, { requireConfig, wrap: asyncHandler });
  // MCP connector (143): tools for the Kinetica BI MCP server (Claude Desktop); off unless MCP_ENABLED=true.
  if (process.env.MCP_ENABLED === "true") registerMcpRoutes(app, { wrap: asyncHandler, appUrl: process.env.MCP_APP_URL ?? "http://localhost:5173" });

  // ----- v1.3 Phase 13: Filter materialize (transient, session-scoped) -----
  // POST /api/filter/materialize — apply filters by creating/replacing a transient materialized view.
  // DELETE /api/filter/materialize — clear filters by dropping the transient view.
  //
  // Differences from /api/views/:id/materialize (the persisted view CRUD endpoint above):
  //   - Server is stateless re views (no SQLite reads/writes; Kinetica TTL=5 is sole cleanup)
  //   - View name is composed from session context (user, session, dashboard, table), not read from a row
  //   - WHERE clause is built server-side from request body filters (VIEW-V13-06)
  //   - NO try/catch — typed errors bubble through asyncHandler → errorMiddleware (no side effects to persist)
  //
  // V13-P-08: Username sanitization happens inside buildFilterViewName (lib/viewNaming.ts).
  // the phase context decisions § View-name details: shape is _kbi_filt_u<userId>_d<dashId>_t<tableId>_s<sessionShort>.
  // S4 outcome: BOTH qualified and unqualified WMS LAYERS forms work — endpoint returns the
  // UNQUALIFIED bare view name (no schema lookup needed; Plan 13-02 builder takes no schema param).

  app.post("/api/filter/materialize", requireConfig, asyncHandler(async (req, res) => {
    const body = (req.body ?? {}) as {
      dashboardId?: number;
      tableId?: number;
      // v1.12 DVDRILL-V112-03 (server): the dv-source contract Phase 63 consumes.
      // When present → the dv path (filter the dv's OWN materialized view). When
      // absent → the existing table path, byte-unchanged.
      dynamicViewId?: number;
      // 139 D-23: a NEGATIVE dynamicViewId is an AI session view; the registry name is rebuilt server-side from these + the caller's user/sid.
      aiNonce?: string;
      aiGen?: number;
      filters?: ActiveFilter[];
      spatialFilters?: SpatialFilter[];
      spatialTarget?: SpatialTarget;
      // COMBO-V118-04: optional resolved-combination key. The client computes
      // comboShortHash(stableComboHash(...)) locally and sends it here. When present,
      // buildFilterViewName appends _c<hash8> to the view name so client-predicted
      // names match actual Kinetica view names. When absent → byte-identical to v1.17.
      combinationKey?: string;
    };
    const {
      dashboardId,
      tableId,
      dynamicViewId,
      aiNonce,
      aiGen,
      filters = [],
      spatialFilters,
      spatialTarget,
      combinationKey,
    } = body;

    // ── Validation step 1: dashboardId numeric (always); tableId numeric only on
    // the table path. v1.12: the dv path requires dynamicViewId + dashboardId instead. ──
    if (typeof dashboardId !== "number") {
      return res.status(400).json({ error: "dashboardId is required (number)." });
    }
    const isDvPath = typeof dynamicViewId === "number";
    if (!isDvPath && typeof tableId !== "number") {
      return res.status(400).json({ error: "dashboardId and tableId are required numbers." });
    }

    // ── v1.12 DV PATH (DVDRILL-V112-03 server) ──────────────────────────
    // Materialize a filtered sub-view of the dynamic view's OWN materialized
    // view: CREATE OR REPLACE MATERIALIZED VIEW <dv-filter-view> AS
    //   SELECT * FROM <buildDynamicViewName(...)> WHERE <column filters>.
    // Column-filters only (spatial-on-dv is v2 / DVX-V2-01). The table path
    // below runs UNCHANGED when dynamicViewId is absent.
    if (isDvPath) {
      const dvFiltersArr: ActiveFilter[] = Array.isArray(filters) ? filters : [];
      // dv path is COLUMN-FILTERS ONLY — reject spatial combined with dynamicViewId.
      const hasSpatialReq =
        (Array.isArray(spatialFilters) && spatialFilters.length > 0) || !!spatialTarget;
      if (hasSpatialReq) {
        return res.status(400).json({
          error: "Spatial filtering is not supported on a dynamic-view source (dynamicViewId).",
        });
      }
      // empty filters → 400 (use DELETE to clear), mirrors the table path.
      if (dvFiltersArr.length === 0) {
        return res.status(400).json({
          error: "filters must be non-empty on the dynamic-view path (use DELETE to clear).",
        });
      }
      const dvAuthedReq = req as AuthedRequest;
      let dvViewName: string;
      let dvLabel: string;
      if ((dynamicViewId as number) < 0) {
        // 139 D-23: AI session view. Name rebuilt from the caller's own user+sid (never client-supplied), resolved via the registry.
        const gen = aiGen ?? 0;
        if (typeof aiNonce !== "string" || !/^[a-f0-9]{8}$/.test(aiNonce) || !Number.isInteger(gen) || gen < 0 || gen > 999) {
          return res.status(400).json({ error: "aiNonce is required for an AI dynamic view." });
        }
        let aiName: string;
        try {
          aiName = buildAiDynamicViewName({
            username: dvAuthedReq.user!.creds.username,
            sid: dvAuthedReq.user!.sid,
            nonce: aiNonce,
            tempId: dynamicViewId as number,
            gen,
          });
        } catch {
          return res.status(400).json({ error: "aiNonce is required for an AI dynamic view." });
        }
        const aiRow = getAiSessionView(aiName);
        if (!aiRow || aiRow.dashboardId !== dashboardId) {
          return res.status(404).json({ error: "Dynamic view not found." });
        }
        dvViewName = aiName;
        dvLabel = `AI view ${dynamicViewId}`;
      } else {
        // dv row must exist AND belong to dashboardId (same-dashboard scoping).
        const dvRow = getDashboardDynamicView(dynamicViewId as number);
        if (!dvRow || dvRow.dashboard_id !== dashboardId) {
          return res.status(404).json({ error: "Dynamic view not found." });
        }
        dvViewName = buildDynamicViewName({
          userId: dvAuthedReq.user!.creds.username,
          dashboardId,
          dynamicViewId: dynamicViewId as number,
        });
        dvLabel = dvRow.name;
      }
      const dvFilterViewName = buildFilterViewName({
        username: dvAuthedReq.user!.creds.username,
        sessionId: dvAuthedReq.user!.sid,
        dashboardId,
        dynamicViewId: dynamicViewId as number,
        combinationKey,
      });
      // Phase 133 (AISAFE-V20-01): dv filter columns must exist on the dv's materialized view (S1-decided lookup, cached per view for the TTL window).
      let dvColumns = viewColumnsCache.get(dvViewName);
      if (!dvColumns) {
        const probe = await kineticaSqlHelper(dvAuthedReq, buildViewColumnsProbeSql(dvViewName), {
          route: "POST /api/filter/materialize",
          op: "MATERIALIZE",
        });
        dvColumns = parseProbeColumns(probe);
        if (dvColumns.length > 0) viewColumnsCache.set(dvViewName, dvColumns);
      }
      assertColumnsExist(dvColumns, dvFiltersArr.map((f) => (f as { column?: unknown }).column), `dynamic view "${dvLabel}"`);
      const dvWhereClause = buildServerWhereClause(dvFiltersArr);
      // FROM the dv's OWN materialized view. If that view isn't materialized yet,
      // Kinetica's "object not found" bubbles through asyncHandler → errorMiddleware
      // (fail-safe; NO opaque 500 constructed here). Client (Phase 63) gates on dv status first.
      await createOrReplaceMaterialized({
        req: dvAuthedReq,
        view: dvFilterViewName,
        sqlBody: `SELECT * FROM ${dvViewName} WHERE ${dvWhereClause}`,
        ttl: DEFAULT_VIEW_TTL_MINUTES,
        route: "POST /api/filter/materialize",
        op: "MATERIALIZE",
      });
      const dvExpiresAt = Date.now() + DEFAULT_VIEW_TTL_MINUTES * 60 * 1000;
      return res.json({ viewName: dvFilterViewName, expiresAt: dvExpiresAt });
    }

    // Table path (non-dv): the relaxed step-1 guard above already enforced
    // `typeof tableId === "number"` when !isDvPath, but TS can't carry that
    // narrowing past the dv early-return — re-narrow here (same 400 shape).
    if (typeof tableId !== "number") {
      return res.status(400).json({ error: "dashboardId and tableId are required numbers." });
    }

    // Defensive: coerce filters to [] when caller sends null / undefined / non-array.
    // The default-value destructuring above handles `undefined` but not `null`.
    const filtersArr: ActiveFilter[] = Array.isArray(filters) ? filters : [];
    const hasFilters = filtersArr.length > 0;
    const hasSpatial = Array.isArray(spatialFilters) && spatialFilters.length > 0;

    // ── Validation step 2: empty input (BOTH column AND spatial absent/empty) ──
    // v1.3 backward compat: filters-only callers still pass through. Spatial-only callers
    // (filters: [] + spatialFilters: [...] + spatialTarget: {...}) also pass through.
    if (!hasFilters && (!hasSpatial || !spatialTarget)) {
      return res.status(400).json({
        error: "filters or (spatialFilters + spatialTarget) must be non-empty (use DELETE to clear).",
      });
    }

    // ── Validation step 3: pair-completeness (spatialFilters ↔ spatialTarget) ──
    // The Phase 30 client always emits both together; reject mismatched halves.
    if (hasSpatial && !spatialTarget) {
      return res.status(400).json({ error: "spatialTarget is required when spatialFilters are provided." });
    }
    if (spatialTarget && !hasSpatial) {
      return res.status(400).json({ error: "spatialFilters are required when spatialTarget is provided." });
    }

    // ── Validation step 4: spatialTarget.tableId must match body.tableId ──
    if (spatialTarget && spatialTarget.tableId !== tableId) {
      return res.status(400).json({
        error: "spatialTarget.tableId must match body.tableId.",
      });
    }

    // ── Validation step 5: WKB mode 501 early-return (BEFORE composeWhereClause) ──
    // Mirrors Phase 18 intent at index.ts:776-783. The throwing stub in
    // spatialWhereClause.ts is a static guarantee; this early-return is the
    // production code path. TD-V14-WKB-SPIKE carry-forward.
    if (spatialTarget?.spatialMode === "wkb") {
      return res.status(501).json({
        error: "WKB mode deferred",
        td: "TD-V14-WKB-SPIKE",
      });
    }

    // ── Table lookup ────────────────────────────────────────────────────
    const table = getTable(tableId);
    if (!table) return res.status(404).json({ error: "Table not found." });
    const tableRef = table.schema ? `${table.schema}.${table.name}` : table.name;

    // Phase 133 (AISAFE-V20-01): client column names must exist in the registered snapshot (D-01/D-02). No SQL is built or sent on rejection.
    assertColumnsExist(
      table.columns,
      [
        ...filtersArr.map((f) => (f as { column?: unknown } | null)?.column),
        ...(spatialTarget
          ? [spatialTarget.lonCol, spatialTarget.latCol, spatialTarget.spatialCol].filter(
              (c) => c !== undefined && c !== "",
            )
          : []),
      ],
      tableLabel(table),
    );

    const authedReq = req as AuthedRequest;
    const viewName = buildFilterViewName({
      username: authedReq.user!.creds.username,
      sessionId: authedReq.user!.sid,
      dashboardId,
      tableId,
      combinationKey,
    });

    // ── Compose WHERE: spatial OR-chain AND'd with column AND-chain ─────
    // Phase 167: boundary shapes filter by reference to a polygon row of a REGISTERED table
    // (resolved + column-checked server-side); a bad reference is a 400 before any SQL is sent.
    let whereClause: string;
    try {
      whereClause = composeWhereClause(filtersArr, spatialFilters ?? [], spatialTarget ?? null, {
        resolveBoundary: (raw) => resolveBoundaryRef(raw, getTable),
      });
    } catch (e) {
      if (e instanceof BoundaryInputError) {
        return res.status(400).json({ error: e.message, code: "INVALID_BOUNDARY" });
      }
      throw e;
    }
    // Phase 32 Plan 01: extracted to lib/materializedView.ts so dynamic-view
    // materialize (Plan 03) shares the same Kinetica race-recovery retry.
    // the phase context § D5: same retry pattern across filter-view and dynamic-view.
    // Happy path remains a single CREATE OR REPLACE; on the specific race
    // ('Could not find the table' from Kinetica's internal drop step) the
    // helper retries with DROP IF EXISTS + plain CREATE.
    await createOrReplaceMaterialized({
      req: authedReq,
      view: viewName,
      sqlBody: `SELECT * FROM ${tableRef} WHERE ${whereClause}`,
      ttl: DEFAULT_VIEW_TTL_MINUTES,
      route: "POST /api/filter/materialize",
      op: "MATERIALIZE",
    });

    const expiresAt = Date.now() + DEFAULT_VIEW_TTL_MINUTES * 60 * 1000; // TTL (sliding)
    return res.json({ viewName, expiresAt });
  }));

  app.delete("/api/filter/materialize", requireConfig, asyncHandler(async (req, res) => {
    const dashboardId = Number(req.query.dashboardId);
    // v1.12 DVDRILL-V112-03 (server): optional dynamicViewId query param selects
    // the dv path — drop the dv-filter view (_kbi_filt_..._dv<id>_s...). Absent →
    // the table path, byte-unchanged.
    const dynamicViewIdRaw = req.query.dynamicViewId;
    const hasDvId = dynamicViewIdRaw !== undefined && dynamicViewIdRaw !== "";
    const dynamicViewId = hasDvId ? Number(dynamicViewIdRaw) : undefined;

    if (!Number.isFinite(dashboardId)) {
      return res.status(400).json({ error: "dashboardId query param is required (number)." });
    }

    const authedReq = req as AuthedRequest;
    let viewName: string;

    // COMBO-V118-04: direct-drop branch — client already knows the exact combination
    // view name (predicted locally via buildFilterViewName + combinationKey). Accepts
    // ?viewName=<name> and drops it without re-deriving from tableId/dynamicViewId.
    // Phase 133 (AISAFE-V20-01): the name is client-supplied and interpolated into DROP
    // TABLE, so it must be a plain identifier AND carry the caller's own
    // _kbi_filt_u<user>_ prefix — otherwise it could drop any table or another user's view.
    const directViewName = req.query.viewName;
    if (typeof directViewName === "string" && directViewName !== "") {
      const ownPrefix = `_kbi_filt_u${sanitizeForViewName(authedReq.user!.creds.username)}_`;
      if (!directViewName.startsWith(ownPrefix) || !SQL_IDENT_RE.test(directViewName)) {
        return res.status(400).json({ error: "viewName must be one of your own filter views.", code: "VIEWNAME_NOT_OWNED" });
      }
      viewName = directViewName;
    } else if (dynamicViewId !== undefined && Number.isFinite(dynamicViewId)) {
      // dv path — drop the dv-filter view.
      viewName = buildFilterViewName({
        username: authedReq.user!.creds.username,
        sessionId: authedReq.user!.sid,
        dashboardId,
        dynamicViewId,
      });
    } else {
      // table path — UNCHANGED.
      const tableId = Number(req.query.tableId);
      if (!Number.isFinite(tableId)) {
        return res.status(400).json({ error: "dashboardId and tableId query params are required numbers." });
      }
      viewName = buildFilterViewName({
        username: authedReq.user!.creds.username,
        sessionId: authedReq.user!.sid,
        dashboardId,
        tableId,
      });
    }

    await kineticaSqlHelper(authedReq, `DROP TABLE IF EXISTS ${viewName}`, {
      route: "DELETE /api/filter/materialize",
      op: "MATERIALIZE",
    });

    return res.json({ dropped: true });
  }));

  // ===== v1.7 Phase 38 (SCHEMA-V17-06): POST /api/quantile =====
  // NTILE bucket-MIN quantile query backing Phase 39 Auto-suggest classbreak boundaries.
  // Per-user Kinetica passthrough via kineticaSql (same auth + audit pipeline as
  // /api/filter/materialize + /api/dynamic-view/*). No caching (single round-trip per
  // operator click — see Phase 38 context § /api/quantile endpoint contract).
  //
  // SQL template locked verbatim from the Phase 37 class-break/track WMS spike
  // ## Decision § NTILE syntax locked (PARTITION BY 0 form + bucket-MIN wrapper).
  //
  // AUTH_MODE-agnostic — works under both password and OIDC modes via the existing
  // kineticaSql credential-type branch.
  app.post("/api/quantile", requireConfig, asyncHandler(async (req, res) => {
    const body = (req.body ?? {}) as {
      schema?: unknown;
      table?: unknown;
      column?: unknown;
      n?: unknown;
    };

    // Validation step 1: schema/table/column must be non-empty strings
    if (
      typeof body.schema !== "string" ||
      typeof body.table !== "string" || body.table.length === 0 ||
      typeof body.column !== "string" || body.column.length === 0
    ) {
      // schema may be an empty string when the caller is querying an unprefixed
      // identifier (e.g. a dynamic view's materialized view name) — table+column remain required.
      return res.status(400).json({ error: "table + column required as non-empty strings; schema may be empty." });
    }

    // Validation step 2: n must be an integer in [2, 256] (Phase 11 cardinality cap)
    if (
      typeof body.n !== "number" ||
      !Number.isInteger(body.n) ||
      body.n < 2 ||
      body.n > 256
    ) {
      return res.status(400).json({ error: "n must be integer in [2, 256]." });
    }

    const { schema, table, column, n } = body as {
      schema: string;
      table: string;
      column: string;
      n: number;
    };

    // Build the locked NTILE SQL via the pure lib module + run via per-user kineticaSql.
    // Kinetica permission / upstream / column-not-found / non-numeric-column errors bubble
    // through asyncHandler → errorMiddleware unchanged (typed-error middleware handles them).
    assertSchemaTableColumn({ schema, table, column }, getTableBySchemaName);
    const sql = buildQuantileSql({ schema, table, column, n });
    const authedReq = req as AuthedRequest;
    const encoded = await kineticaSqlHelper(authedReq, sql, {
      route: "POST /api/quantile",
      op: "QUANTILE",
    });

    // Parse Kinetica's bucket-MIN columnar response → drop bucket 1's MIN → return N-1 breaks.
    const breaks = parseQuantileResponse(encoded);
    return res.json({ breaks });
  }));

  // POST /api/top-values — top-N distinct values by frequency (GROUP BY + COUNT(*)),
  // backing categorical Auto-suggest in the Class Break form and Data Filter dropdowns.
  // Same auth + audit pipeline as /api/quantile; per-user kineticaSql passthrough; AUTH_MODE-agnostic.
  app.post("/api/top-values", requireConfig, asyncHandler(async (req, res) => {
    const body = (req.body ?? {}) as {
      schema?: unknown;
      table?: unknown;
      column?: unknown;
      n?: unknown;
    };

    if (
      typeof body.schema !== "string" ||
      typeof body.table !== "string" || body.table.length === 0 ||
      typeof body.column !== "string" || body.column.length === 0
    ) {
      // schema may be an empty string when the caller is querying an unprefixed
      // identifier (e.g. a dynamic view's materialized view name) — table+column remain required.
      return res.status(400).json({ error: "table + column required as non-empty strings; schema may be empty." });
    }

    if (
      typeof body.n !== "number" ||
      !Number.isInteger(body.n) ||
      body.n < 2 ||
      body.n > 1000
    ) {
      // Phase 44 (FILTER-V17-06): cap raised from 256 → 1000 for Data Filter widget dropdown population.
      // Server cost bounded by Kinetica `GROUP BY ... LIMIT 1000`.
      return res.status(400).json({ error: "n must be integer in [2, 1000]." });
    }

    const { schema, table, column, n } = body as {
      schema: string;
      table: string;
      column: string;
      n: number;
    };

    assertSchemaTableColumn({ schema, table, column }, getTableBySchemaName);
    const sql = buildTopValuesSql({ schema, table, column, n });
    const authedReq = req as AuthedRequest;
    const encoded = await kineticaSqlHelper(authedReq, sql, {
      route: "POST /api/top-values",
      op: "TOP_VALUES",
    });

    const values = parseTopValuesResponse(encoded);
    return res.json({ values });
  }));

  // POST /api/column-stats — MIN/MAX/AVG/STDDEV for a numeric column, backing the
  // Equal-Interval + Standard-Deviation classification methods (client computes the
  // break boundaries from these stats). Same pipeline as /api/quantile.
  app.post("/api/column-stats", requireConfig, asyncHandler(async (req, res) => {
    const body = (req.body ?? {}) as {
      schema?: unknown;
      table?: unknown;
      column?: unknown;
    };

    if (
      typeof body.schema !== "string" ||
      typeof body.table !== "string" || body.table.length === 0 ||
      typeof body.column !== "string" || body.column.length === 0
    ) {
      // schema may be an empty string when the caller is querying an unprefixed
      // identifier (e.g. a dynamic view's materialized view name) — table+column remain required.
      return res.status(400).json({ error: "table + column required as non-empty strings; schema may be empty." });
    }

    const { schema, table, column } = body as { schema: string; table: string; column: string };
    assertSchemaTableColumn({ schema, table, column }, getTableBySchemaName);
    const sql = buildColumnStatsSql({ schema, table, column });
    const authedReq = req as AuthedRequest;
    const encoded = await kineticaSqlHelper(authedReq, sql, {
      route: "POST /api/column-stats",
      op: "COLUMN_STATS",
    });

    const stats = parseColumnStatsResponse(encoded);
    return res.json(stats);
  }));

  // ===== v1.6 Phase 32 Plan 02: Dynamic Views CRUD (DV-V16-01) =====
  // the phase context § "CRUD (round-out)": list / create / update only.
  // Preview / materialize / delete live in Plan 03 (separate route surface
  // — appended below this block; do not interleave handlers).
  //
  // Validation pattern: at create + update time, call substituteViewToken with
  // a dummy view name to detect MissingViewTokenError BEFORE persistence.
  // This guarantees the DB never holds a template that materialize cannot run.
  // the phase context § D1: "{view} absent → 400, configuration error not runtime degrade".
  //
  // INSERTION ANCHOR (for Plan 03): Plan 03 routes MUST be appended AFTER the
  // closing of the PUT /api/dynamic-views/:id handler below and BEFORE the
  // "v1.4 Phase 18: Map info popup spatial query" block. Routes added by
  // Plan 03 use disjoint paths (/api/dynamic-view/preview, /api/dynamic-view/materialize,
  // /api/dynamic-view/:id with DELETE method) so the two plans share only this
  // route-registration region — no handler-body conflict possible.

  // ENFORCE-V110-02: dynamic-views GET previously had NO getDashboard guard. Add both
  // getDashboard and canViewDashboard checks here so denial is 404 (existence hidden).
  app.get(
    "/api/dashboards/:dashboardId/dynamic-views",
    requireConfig,
    asyncHandler(async (req, res) => {
      const dashboardId = Number(req.params.dashboardId);
      if (!Number.isFinite(dashboardId)) {
        return res.status(400).json({ error: "dashboardId path param must be numeric." });
      }
      const username = (req as AuthedRequest).user!.creds.username;
      if (!getDashboard(dashboardId) || !canViewDashboard(username, dashboardId)) {
        return res.status(404).json({ error: "Dashboard not found." });
      }
      stampRead(res, dashboardId, "dynamic-views");
      const rows = listDashboardDynamicViews(dashboardId);
      // 139 D-03: derived (not stored) - lets the web fast-path send aggregated views to the server
      return res.json({ dynamic_views: rows.map((r) => ({ ...r, aggregated: isAggregatedTemplate(r.template_sql) })) });
    })
  );

  app.post(
    "/api/dashboards/:dashboardId/dynamic-views",
    requireConfig,
    ...requirePermission(PERMISSIONS.DYNAMIC_VIEWS_MANAGE),
    asyncHandler(async (req, res) => {
      const dashboardId = Number(req.params.dashboardId);
      if (!Number.isFinite(dashboardId)) {
        return res.status(400).json({ error: "dashboardId path param must be numeric." });
      }
      if (denyHiddenDashboard(req, res, dashboardId)) return;
      const body = (req.body ?? {}) as {
        source_table_id?: number;
        name?: string;
        template_sql?: string;
        max_records?: number;
        // Phase 34 post-VERIFY fix: accept optional columns_json on CREATE. The Phase 34 modal
        // sends this when the operator ran Preview successfully before clicking Save. The original
        // BLOCKER #1 fix prevented sending columns_json on edit-without-Preview, but inadvertently
        // also blocked the Preview→Save→create flow — leaving columns_json null forever and breaking
        // downstream consumers (Phase 35 ChartConfigPanel column pickers, LayersModal column lists).
        columns_json?: { name: string; type: string }[] | null;
      };
      // Field validation (all four are required at create time; columns_json is optional).
      if (typeof body.source_table_id !== "number") {
        return res.status(400).json({ error: "source_table_id is required and must be a number." });
      }
      if (typeof body.name !== "string" || body.name.trim() === "") {
        return res.status(400).json({ error: "name is required and must be a non-empty string." });
      }
      if (typeof body.template_sql !== "string" || body.template_sql.trim() === "") {
        return res.status(400).json({ error: "template_sql is required and must be a non-empty string." });
      }
      // max_records: 0 means UNLIMITED (no row cap — materialize regardless of count).
      // Any positive number is a cap; negatives are invalid.
      if (typeof body.max_records !== "number" || body.max_records < 0) {
        return res.status(400).json({ error: "max_records is required and must be 0 (unlimited) or a positive number." });
      }
      // the phase context § D1: template must contain {view} token. substituteViewToken throws on absence.
      try {
        substituteViewToken(body.template_sql, "_dummy_validation_view_name_");
      } catch (err) {
        if (err instanceof MissingViewTokenError) {
          return res.status(400).json({ error: err.message });
        }
        throw err;
      }
      // columns_json acceptance (post-VERIFY): when caller supplies it (Preview-then-Save flow),
      // persist it. When omitted, default null (legacy callers + CreateView-without-Preview path).
      // Shape validation mirrors PUT handler at lines 958-970 (array of { name: string, type: string }).
      let columnsJsonOnCreate: { name: string; type: string }[] | null = null;
      if ("columns_json" in body && body.columns_json !== undefined) {
        if (body.columns_json === null) {
          columnsJsonOnCreate = null;
        } else if (
          Array.isArray(body.columns_json) &&
          body.columns_json.every(
            (c) =>
              c !== null &&
              typeof c === "object" &&
              typeof (c as { name?: unknown }).name === "string" &&
              typeof (c as { type?: unknown }).type === "string",
          )
        ) {
          columnsJsonOnCreate = body.columns_json;
        } else {
          return res.status(400).json({ error: "columns_json must be null or an array of { name: string, type: string }." });
        }
      }
      // Re-bind narrowed body fields as consts: TS drops narrowing inside the stampWrite closure.
      const { source_table_id, name, template_sql, max_records } = body;
      const row = stampWrite(res, dashboardId, () => createDashboardDynamicView(dashboardId, {
        source_table_id,
        name,
        template_sql,
        max_records,
        columns_json: columnsJsonOnCreate,
      }));
      return res.status(201).json({ dynamic_view: row });
    })
  );

  app.put(
    "/api/dynamic-views/:id",
    requireConfig,
    ...requirePermission(PERMISSIONS.DYNAMIC_VIEWS_MANAGE),
    asyncHandler(async (req, res) => {
      const id = Number(req.params.id);
      if (!Number.isFinite(id)) {
        return res.status(400).json({ error: "id path param must be numeric." });
      }
      const existing = getDashboardDynamicView(id);
      if (!existing) {
        return res.status(404).json({ error: "Dynamic view not found." });
      }
      if (denyHiddenDashboard(req, res, existing.dashboard_id)) return;
      const body = (req.body ?? {}) as {
        source_table_id?: number;
        name?: string;
        template_sql?: string;
        max_records?: number;
        columns_json?: { name: string; type: string }[] | null;
      };
      // If template_sql is being updated, validate the new SQL contains {view}.
      if (typeof body.template_sql === "string") {
        if (body.template_sql.trim() === "") {
          return res.status(400).json({ error: "template_sql must be a non-empty string when provided." });
        }
        try {
          substituteViewToken(body.template_sql, "_dummy_validation_view_name_");
        } catch (err) {
          if (err instanceof MissingViewTokenError) {
            return res.status(400).json({ error: err.message });
          }
          throw err;
        }
      }
      // the phase context § D3: when template_sql changes, columns_json MUST be cleared.
      // Operator must run Preview again before the next Save populates columns_json afresh.
      // If the caller explicitly supplies columns_json in the same request body, the caller's
      // value wins (Plan 34 flow: Preview returns new columns, UI sends template_sql +
      // columns_json together on Save). If the caller omits columns_json but updates template_sql,
      // we clear it.
      let columnsJsonAttr: { name: string; type: string }[] | null | undefined;
      if ("columns_json" in body) {
        columnsJsonAttr = body.columns_json ?? null;
      } else if (
        typeof body.template_sql === "string" &&
        body.template_sql !== existing.template_sql
      ) {
        columnsJsonAttr = null;
      } else {
        columnsJsonAttr = undefined; // omit — preserve existing
      }
      const attrs: Partial<{
        source_table_id: number;
        name: string;
        template_sql: string;
        max_records: number;
        columns_json: { name: string; type: string }[] | null;
      }> = {};
      if (typeof body.source_table_id === "number") attrs.source_table_id = body.source_table_id;
      if (typeof body.name === "string") attrs.name = body.name;
      if (typeof body.template_sql === "string") attrs.template_sql = body.template_sql;
      if (typeof body.max_records === "number" && body.max_records >= 0) attrs.max_records = body.max_records;
      if (columnsJsonAttr !== undefined) attrs.columns_json = columnsJsonAttr;

      const updated = stampWrite(res, existing.dashboard_id, () => updateDashboardDynamicView(id, attrs));
      return res.json({ dynamic_view: updated });
    })
  );
  // ===== End Phase 32 Plan 02 — Plan 03 routes append after this line =====

  // ===== v1.6 Phase 32 Plan 03: Dynamic Views runtime endpoints =====
  // DV-V16-03 preview, DV-V16-04 materialize, DV-V16-05 delete.
  //
  // the phase context locked decisions wired here:
  //   - D1: substituteViewToken (case-insensitive, whitespace-tolerant, throws on absence)
  //   - D2: no filter view → return over_threshold + drop dynamic view
  //   - D5: TM/SMc:1078 retry — delegated to createOrReplaceMaterialized helper
  //   - D6: TTL=5 minutes on materialized dynamic view
  //   - D7: buildDynamicViewName produces `_kbi_dv_u<userId>_d<dashboardId>_<dynamicViewId>`
  //
  // Architectural note (deviation from the plan — see the plan summary):
  //   The original plan attempted to detect "active filter view" via a
  //   `dashboard_table_views` row with `status === "ready"`. That status value
  //   doesn't exist (DashboardTableView.status is "pending" | "created" | "error")
  //   AND, more fundamentally, the session-scoped filter views produced by
  //   `POST /api/filter/materialize` are NEVER inserted into dashboard_table_views
  //   — they live exclusively as Kinetica materialized views with deterministic
  //   names built by buildFilterViewName(). So the only authoritative existence
  //   check is a Kinetica round-trip. We use the COUNT(*) probe (which we need
  //   anyway for the materialize threshold gate) and treat "Could not find the
  //   table" (TM/SMc:1078 family) as the no_filter signal. For Preview, we use a
  //   single SELECT 1 probe up-front to choose between filter-view and
  //   bare-table substitution.

  // POST /api/dynamic-view/preview — one-shot read; does NOT create a permanent view.
  app.post(
    "/api/dynamic-view/preview",
    requireConfig,
    asyncHandler(async (req, res) => {
      const body = (req.body ?? {}) as {
        template_sql?: string;
        source_table_id?: number;
        dashboard_id?: number;
        sample_limit?: number;
        combination_key?: unknown;
      };
      if (typeof body.template_sql !== "string" || body.template_sql.trim() === "") {
        return res.status(400).json({ error: "template_sql is required and must be a non-empty string." });
      }
      if (typeof body.source_table_id !== "number") {
        return res.status(400).json({ error: "source_table_id is required and must be a number." });
      }
      if (typeof body.dashboard_id !== "number") {
        return res.status(400).json({ error: "dashboard_id is required and must be a number." });
      }
      if (
        body.combination_key !== undefined &&
        (typeof body.combination_key !== "string" || body.combination_key.length > 4096)
      ) {
        return res.status(400).json({ error: "combination_key must be a string." });
      }
      const previewCombinationKey =
        typeof body.combination_key === "string" && body.combination_key !== "" ? body.combination_key : undefined;
      // Clamp sample_limit to [1, 1000] (1000 caps Preview cost; default 100 matches the phase context endpoint example).
      const sampleLimit = typeof body.sample_limit === "number" && body.sample_limit > 0
        ? Math.min(body.sample_limit, 1000)
        : 100;

      const table = getTable(body.source_table_id);
      if (!table) {
        return res.status(404).json({ error: "Source table not found." });
      }
      const sourceTableRef = table.schema ? `${table.schema}.${table.name}` : table.name;

      const authedReq = req as AuthedRequest;
      const expectedFilterViewName = buildFilterViewName({
        username: authedReq.user!.creds.username,
        sessionId: authedReq.user!.sid,
        dashboardId: body.dashboard_id,
        tableId: body.source_table_id,
        combinationKey: previewCombinationKey,
      });

      // Probe Kinetica for the session-scoped filter view. If it exists, use
      // its name as the {view} substitution; otherwise fall back to the bare
      // source-table reference so operators can develop SQL without first
      // applying a filter (the phase context § Preview).
      let sourceForSubstitution: string;
      try {
        await kineticaSqlHelper(
          authedReq,
          `SELECT 1 FROM ${expectedFilterViewName} LIMIT 0`,
          { route: "POST /api/dynamic-view/preview", op: "DYNAMIC_PREVIEW" },
        );
        sourceForSubstitution = expectedFilterViewName;
      } catch (err) {
        if (isTableNotFoundError(err)) {
          sourceForSubstitution = sourceTableRef;
        } else {
          throw err;
        }
      }

      // the phase context § D1: substituteViewToken throws MissingViewTokenError if {view} is absent.
      let substituted: string;
      try {
        substituted = substituteViewToken(body.template_sql, sourceForSubstitution);
      } catch (err) {
        if (err instanceof MissingViewTokenError) {
          return res.status(400).json({ error: err.message });
        }
        throw err;
      }

      const previewSql = `SELECT * FROM (${substituted}) LIMIT ${sampleLimit}`;
      const result = (await kineticaSqlHelper(authedReq, previewSql, {
        route: "POST /api/dynamic-view/preview",
        op: "DYNAMIC_PREVIEW",
      })) as Record<string, unknown> | null;

      // Kinetica returns column-major: { column_headers: string[], column_1, column_2, ... }
      // Mirrors the convention used by POST /api/info/query and the discovery routes.
      // Re-pack to row-major for the response.
      const columnNames: string[] = Array.isArray((result as { column_headers?: unknown })?.column_headers)
        ? ((result as { column_headers: string[] }).column_headers)
        : [];
      // Kinetica's standard /execute/sql encoded response does NOT include column types
      // (verified by reading existing consumers — info-query, discovery routes — and
      // kinetica.ts unwrap). We default `type` to "unknown" so the response shape stays
      // stable for Plan 35's ChartConfigPanel; types can be inferred client-side from
      // the sampled values if needed. If a future Kinetica response variant adds
      // `column_datatypes`, the decoder picks it up transparently.
      const columnTypes: string[] = Array.isArray((result as { column_datatypes?: unknown })?.column_datatypes)
        ? ((result as { column_datatypes: string[] }).column_datatypes)
        : [];
      const firstCol = columnNames.length > 0
        ? ((result as Record<string, unknown>)[`column_1`] as unknown[] | undefined)
        : undefined;
      const rowCount = Array.isArray(firstCol) ? firstCol.length : 0;
      const rows: unknown[][] = [];
      for (let i = 0; i < rowCount; i++) {
        const row: unknown[] = [];
        for (let c = 0; c < columnNames.length; c++) {
          const colArr = (result as Record<string, unknown>)[`column_${c + 1}`] as unknown[] | undefined;
          row.push(colArr ? colArr[i] : null);
        }
        rows.push(row);
      }
      const columns = columnNames.map((name, i) => ({ name, type: columnTypes[i] ?? "unknown" }));

      return res.json({ rows, columns });
    })
  );

  // POST /api/dynamic-view/materialize — threshold-gated CREATE OR REPLACE.
  app.post(
    "/api/dynamic-view/materialize",
    requireConfig,
    asyncHandler(async (req, res) => {
      const body = (req.body ?? {}) as { dynamic_view_id?: number; combination_key?: unknown };
      if (typeof body.dynamic_view_id !== "number") {
        return res.status(400).json({ error: "dynamic_view_id is required and must be a number." });
      }
      if (
        body.combination_key !== undefined &&
        (typeof body.combination_key !== "string" || body.combination_key.length > 4096)
      ) {
        return res.status(400).json({ error: "combination_key must be a string." });
      }
      const dvCombinationKey =
        typeof body.combination_key === "string" && body.combination_key !== "" ? body.combination_key : undefined;
      const row = getDashboardDynamicView(body.dynamic_view_id);
      if (!row) {
        return res.status(404).json({ error: "Dynamic view not found." });
      }
      const table = getTable(row.source_table_id);
      if (!table) {
        return res.status(404).json({ error: "Source table not found." });
      }
      const authedReq = req as AuthedRequest;
      const dynamicViewName = buildDynamicViewName({
        userId: authedReq.user!.creds.username,
        dashboardId: row.dashboard_id,
        dynamicViewId: row.id,
      });
      viewColumnsCache.delete(dynamicViewName); // Phase 133: re-materialize may change the column list
      const expectedFilterViewName = buildFilterViewName({
        username: authedReq.user!.creds.username,
        sessionId: authedReq.user!.sid,
        dashboardId: row.dashboard_id,
        tableId: row.source_table_id,
        // Key = client's dvSourceComboHash (all filters on the dv's source table). Without it
        // the probe targets the legacy unsuffixed name, which is always absent since v1.18
        // (every filter view is created with a _c<hash8> suffix) -> base-table branch.
        combinationKey: dvCombinationKey,
      });

      const dropStale = () =>
        kineticaSqlHelper(authedReq, `DROP TABLE IF EXISTS ${dynamicViewName}`, {
          route: "POST /api/dynamic-view/materialize",
          op: "DYNAMIC_MATERIALIZE",
        });

      // Resolve the source the DV's {view} token runs against, plus its row count.
      //
      //   - Filter applied (filter view exists): run against the filter view, gated by
      //     max_records (UNLIMITED max_records === 0 skips the gate).
      //   - No filter (filter view absent): fall back to the configured BASE table,
      //     UNFILTERED, when allowed — unlimited (0), OR the base row count is below
      //     max_records. Otherwise the unfiltered base would exceed the cap → no_filter
      //     (operator must apply a filter to narrow it). This base-fallback path fires
      //     on-demand: the orchestrator's no_filter fast-path means it is reached only
      //     via an explicit retry (the "Load full table" CTA), never auto on mount.
      const baseRef = table.schema ? `${table.schema}.${table.name}` : table.name;
      let targetRef: string;
      let responseRowCount: number;
      // 139 D-02/D-03: aggregated templates over the source cap get an output-count preflight.
      const aggregated = isAggregatedTemplate(row.template_sql);
      let needsPreflight = false;

      let filterCountResult: Record<string, unknown> | null = null;
      let filterViewExists = true;
      try {
        // the phase context § D2 + DV-V16-04: COUNT(*) doubles as existence check + threshold input.
        filterCountResult = (await kineticaSqlHelper(
          authedReq,
          `SELECT COUNT(*) FROM ${expectedFilterViewName}`,
          { route: "POST /api/dynamic-view/materialize", op: "DYNAMIC_MATERIALIZE" },
        )) as Record<string, unknown> | null;
      } catch (err) {
        if (!isTableNotFoundError(err)) throw err;
        filterViewExists = false; // filter view never materialised OR TTL'd out → no filter
      }

      if (filterViewExists) {
        const rowCount = decodeCountResult(filterCountResult);
        // max_records === 0 → UNLIMITED: skip the threshold entirely.
        const d = decideThreshold({ maxRecords: row.max_records, sourceCount: rowCount, sourceKind: "filter", aggregated });
        if (d.kind === "over") {
          await dropStale();
          return res.json({ status: "over_threshold", reason: "exceeds_max_records", row_count: rowCount });
        }
        needsPreflight = d.kind === "preflight";
        targetRef = expectedFilterViewName;
        responseRowCount = rowCount;
      } else {
        // No filter → base-table fallback. Count the base table (cheap) to both gate
        // the fallback and report row_count.
        let baseCount: number;
        try {
          baseCount = decodeCountResult(
            (await kineticaSqlHelper(authedReq, `SELECT COUNT(*) FROM ${baseRef}`, {
              route: "POST /api/dynamic-view/materialize",
              op: "DYNAMIC_MATERIALIZE",
            })) as Record<string, unknown> | null,
          );
        } catch (baseErr) {
          if (isTableNotFoundError(baseErr)) {
            await dropStale();
            return res.json({ status: "over_threshold", reason: "no_filter" });
          }
          throw baseErr;
        }
        // Unlimited (0) → always use base. Otherwise only when base is under the cap.
        const d = decideThreshold({ maxRecords: row.max_records, sourceCount: baseCount, sourceKind: "base", aggregated });
        if (d.kind === "over") {
          await dropStale();
          return res.json({ status: "over_threshold", reason: "no_filter" });
        }
        needsPreflight = d.kind === "preflight";
        targetRef = baseRef;
        responseRowCount = baseCount;
      }

      // Substitute {view} → targetRef, then CREATE OR REPLACE via the shared helper
      // (TM/SMc:1078 race-recovery is owned by the helper — Plan 01 § D5).
      let substituted: string;
      try {
        substituted = substituteViewToken(row.template_sql, targetRef);
      } catch (err) {
        if (err instanceof MissingViewTokenError) {
          // Defensive: Plan 02 validates {view} at create + update time, but DB
          // rows may be edited out-of-band. Surface as 400 rather than 500.
          return res.status(400).json({ error: err.message });
        }
        throw err;
      }

      let preflightTag: string | undefined;
      let preflightSignal: AbortSignal | undefined;
      if (needsPreflight) {
        const tag = `dvp-${randomUUID()}`;
        const ac = new AbortController();
        const onClose = () => {
          if (!res.writableEnded) {
            ac.abort();
            void cancelKineticaJobsByTag(authedReq, tag);
          }
        };
        res.on("close", onClose);
        try {
          const countRes = (await kineticaSqlHelper(authedReq, buildOutputCountSql(substituted, row.max_records), {
            route: "POST /api/dynamic-view/materialize",
            op: "DYNAMIC_MATERIALIZE",
            tag,
            signal: ac.signal,
          })) as Record<string, unknown> | null;
          const outputCount = decodeCountResult(countRes);
          const after = decideAfterPreflight({
            maxRecords: row.max_records,
            outputCount,
            sourceKind: filterViewExists ? "filter" : "base",
          });
          if (after.kind === "over") {
            await dropStale();
            return res.json({ status: "over_threshold", reason: after.reason, row_count: outputCount });
          }
          responseRowCount = outputCount;
          preflightTag = tag;
          preflightSignal = ac.signal;
          await createOrReplaceMaterialized({
            req: authedReq,
            view: dynamicViewName,
            sqlBody: substituted,
            ttl: DEFAULT_VIEW_TTL_MINUTES,
            route: "POST /api/dynamic-view/materialize",
            op: "DYNAMIC_MATERIALIZE",
            tag: preflightTag,
            signal: preflightSignal,
          });
        } finally {
          res.off("close", onClose);
        }
      } else {
        await createOrReplaceMaterialized({
          req: authedReq,
          view: dynamicViewName,
          sqlBody: substituted,
          ttl: DEFAULT_VIEW_TTL_MINUTES,
          route: "POST /api/dynamic-view/materialize",
          op: "DYNAMIC_MATERIALIZE",
        });
      }
      viewColumnsCache.delete(dynamicViewName);

      const expiresAt = Date.now() + DEFAULT_VIEW_TTL_MINUTES * 60 * 1000;
      return res.json({
        status: "materialized",
        view_name: dynamicViewName,
        row_count: responseRowCount,
        expires_at: expiresAt,
      });
    })
  );

  // ----- v1.6 Phase 33 (DV-V16-07): Dynamic Views DROP-only primitive -----
  // POST /api/dynamic-view/:id/drop — DROP-only lifecycle-cleanup primitive used by
  // the frontend dynamicViewStore.reset() DROP loop (logout + dashboard switch).
  //
  // CONTRAST with DELETE /api/dynamic-view/:id below: DELETE drops the Kinetica view
  // AND deletes the SQLite row (destructive — operator's "delete this saved config" path).
  // This endpoint drops the Kinetica view ONLY — the SQLite row stays intact so the
  // operator's saved config survives logout. Mirrors the existing filter-view DROP
  // primitive (DELETE /api/filter/materialize at index.ts:801-823) which has no
  // config-row equivalent — filter views live only as Kinetica views.
  //
  // Idempotent — DROP IF EXISTS is silent on missing views. The frontend reset() loop
  // is fire-and-forget (.catch(()=>{})) so a 4xx/5xx here never blocks logout.
  app.post(
    "/api/dynamic-view/:id/drop",
    requireConfig,
    asyncHandler(async (req, res) => {
      const id = Number(req.params.id);
      if (!Number.isFinite(id)) {
        return res.status(400).json({ error: "id path param must be numeric." });
      }
      const row = getDashboardDynamicView(id);
      if (!row) {
        return res.status(404).json({ error: "Dynamic view not found." });
      }
      const authedReq = req as AuthedRequest;
      const dynamicViewName = buildDynamicViewName({
        userId: authedReq.user!.creds.username,
        dashboardId: row.dashboard_id,
        dynamicViewId: row.id,
      });
      viewColumnsCache.delete(dynamicViewName);
      // DROP-only — NO call to deleteDashboardDynamicView. SQLite row stays intact.
      // Errors bubble through errorMiddleware (auth/permission/upstream — frontend swallows them).
      await kineticaSqlHelper(authedReq, `DROP TABLE IF EXISTS ${dynamicViewName}`, {
        route: "POST /api/dynamic-view/:id/drop",
        op: "DYNAMIC_DROP",
      });
      return res.json({ dropped: true });
    })
  );

  // DELETE /api/dynamic-view/:id — drop materialized view + delete row.
  app.delete(
    "/api/dynamic-view/:id",
    requireConfig,
    ...requirePermission(PERMISSIONS.DYNAMIC_VIEWS_MANAGE),
    asyncHandler(async (req, res) => {
      const id = Number(req.params.id);
      if (!Number.isFinite(id)) {
        return res.status(400).json({ error: "id path param must be numeric." });
      }
      const row = getDashboardDynamicView(id);
      if (!row) {
        return res.status(404).json({ error: "Dynamic view not found." });
      }
      if (denyHiddenDashboard(req, res, row.dashboard_id)) return;
      const authedReq = req as AuthedRequest;
      const dynamicViewName = buildDynamicViewName({
        userId: authedReq.user!.creds.username,
        dashboardId: row.dashboard_id,
        dynamicViewId: row.id,
      });
      viewColumnsCache.delete(dynamicViewName);
      // DROP first (best-effort — DROP IF EXISTS is idempotent on missing views);
      // then delete the SQLite row. If the DROP fails for non-existence reasons
      // (auth, permission, upstream), errorMiddleware translates it and the
      // SQLite row is NOT deleted — caller can retry safely.
      await kineticaSqlHelper(authedReq, `DROP TABLE IF EXISTS ${dynamicViewName}`, {
        route: "DELETE /api/dynamic-view/:id",
        op: "DYNAMIC_MATERIALIZE",
      });
      const deleted = stampWrite(res, row.dashboard_id, () => deleteDashboardDynamicView(id));
      return res.json({ deleted, dropped: true });
    })
  );
  // ===== End Phase 32 Plan 03 — Dynamic Views runtime endpoints =====

  // ----- v1.4 Phase 18: Map info popup spatial query (SPATIAL-V14-04) -----
  // POST /api/info/query — resolve a map click to nearby records via Kinetica
  // spatial-distance. Backed by Plan 18-02's pure SQL builders (spatialQuery.ts)
  // + radius-conversion helpers (radiusConversion.ts).
  //
  // Request body shape (locked in the milestone requirements SPATIAL-V14-04):
  //   { layerId, tableId, schema, table, spatialMode, spatialColumns,
  //     clickLon, clickLat, radiusPx, mapBbox, mapWidthPx, mapHeightPx, page }
  //
  // Response shape:
  //   { rows: Record<string, unknown>[], columns: string[],
  //     totalEstimate?: number, hasMore: boolean, page: number }
  //
  // Phase 18 locks (planning_context):
  //   - View-of-views (v1.4 follow-up): when the request includes a non-empty
  //     `viewName`, the SQL builder emits `FROM <viewName>` so the info popup
  //     reflects the same record set the WMS layer is showing. Caller looks up
  //     useFilterViewStore.views[tableId] with isViewExpired guard. When absent,
  //     falls through to `FROM <schema>.<table>` (Phase 18 default).
  //   - No try/catch: typed Kinetica errors bubble through asyncHandler →
  //     errorMiddleware (mirrors POST /api/filter/materialize, distinct from
  //     POST /api/views/:id/materialize which persists a status row).
  //   - Per-user creds via kineticaSql(req, sql, { op: "INFO_QUERY" }) —
  //     credential-type-aware auth header in auth.ts buildAuthHeader.
  //   - radiusPx → ground distance is computed SERVER-SIDE: pxToGroundDistance
  //     (meters; GEODIST consumer) for spatialMode='latlon'; pxToGroundDegrees
  //     (degrees; STXY_DISTANCE consumer) for spatialMode='wkt'. Avoids client
  //     trigonometry duplication and keeps the threshold consistent across
  //     zoom levels.
  //   - WKB SQL template DEFERRED to TD-V14-WKB-SPIKE — Plan 18-01 spike
  //     landed NONE_ESCALATE (operator has no WKB-binary column reachable;
  //     runner-bug-tainted first run + WKT-typed fixture column prevented
  //     characterization). Endpoint returns 501 for spatialMode='wkb' with
  //     body { error: 'WKB mode deferred', td: 'TD-V14-WKB-SPIKE' }. The
  //     buildWkbQuery function in spatialQuery.ts throws WkbDeferredError by
  //     design — the endpoint early-returns 501 BEFORE invoking it (and
  //     intentionally does NOT import it). See Phase 18 spike notes ## Decision.
  app.post("/api/info/query", requireConfig, asyncHandler(async (req, res) => {
    const body = (req.body ?? {}) as Partial<{
      layerId: number;
      tableId: number;
      schema: string;
      table: string;
      viewName: string;
      spatialMode: SpatialMode;
      spatialColumns: SpatialColumns;
      clickLon: number;
      clickLat: number;
      radiusPx: number;
      mapBbox: [number, number, number, number];
      mapWidthPx: number;
      mapHeightPx: number;
      page: number;
    }>;

    // ── Validation: required scalars ────────────────────────────────────
    if (typeof body.layerId !== "number" || typeof body.tableId !== "number") {
      return res.status(400).json({ error: "layerId and tableId are required numbers." });
    }
    if (typeof body.schema !== "string" || typeof body.table !== "string" ||
        body.schema.length === 0 || body.table.length === 0) {
      return res.status(400).json({ error: "schema and table are required non-empty strings." });
    }
    if (body.viewName !== undefined &&
        (typeof body.viewName !== "string" || body.viewName.length === 0)) {
      return res.status(400).json({ error: "viewName, when provided, must be a non-empty string." });
    }
    if (body.spatialMode !== "latlon" && body.spatialMode !== "wkt" && body.spatialMode !== "wkb") {
      return res.status(400).json({ error: "spatialMode must be 'latlon', 'wkt', or 'wkb'." });
    }
    if (typeof body.spatialColumns !== "object" || body.spatialColumns === null) {
      return res.status(400).json({ error: "spatialColumns is required." });
    }
    if (typeof body.clickLon !== "number" || typeof body.clickLat !== "number") {
      return res.status(400).json({ error: "clickLon and clickLat are required numbers." });
    }
    if (typeof body.radiusPx !== "number" || body.radiusPx <= 0) {
      return res.status(400).json({ error: "radiusPx must be a positive number." });
    }
    if (!Array.isArray(body.mapBbox) || body.mapBbox.length !== 4 ||
        !body.mapBbox.every((n) => typeof n === "number")) {
      return res.status(400).json({ error: "mapBbox must be a 4-number array." });
    }
    if (typeof body.mapWidthPx !== "number" || typeof body.mapHeightPx !== "number" ||
        body.mapWidthPx <= 0 || body.mapHeightPx <= 0) {
      return res.status(400).json({ error: "mapWidthPx and mapHeightPx must be positive numbers." });
    }
    if (typeof body.page !== "number" || body.page < 0 || !Number.isInteger(body.page)) {
      return res.status(400).json({ error: "page must be a non-negative integer." });
    }

    // ── Validation: spatialColumns matches spatialMode ──────────────────
    if (body.spatialMode === "latlon" &&
        (typeof body.spatialColumns.lonCol !== "string" || typeof body.spatialColumns.latCol !== "string")) {
      return res.status(400).json({ error: "spatialColumns.lonCol and spatialColumns.latCol are required for spatialMode='latlon'." });
    }
    if (body.spatialMode === "wkt" && typeof body.spatialColumns.wktCol !== "string") {
      return res.status(400).json({ error: "spatialColumns.wktCol is required for spatialMode='wkt'." });
    }
    if (body.spatialMode === "wkb" && typeof body.spatialColumns.wkbCol !== "string") {
      return res.status(400).json({ error: "spatialColumns.wkbCol is required for spatialMode='wkb'." });
    }

    // ── Verify the table is registered in the admin metadata (404 guard) ─
    const tableRow = getTable(body.tableId);
    if (!tableRow) {
      return res.status(404).json({ error: "Table not found." });
    }

    // Phase 133 (AISAFE-V20-01): schema/table/columns are interpolated unquoted into SQL, so
    // they must match the registered table. All checks run BEFORE any SQL is built.
    if (body.schema !== tableRow.schema || body.table !== tableRow.name) {
      return res.status(400).json({ error: "schema and table must match the registered table for tableId." });
    }
    if (body.viewName !== undefined) assertIdentifier(body.viewName, "viewName");
    const spatialCols =
      body.spatialMode === "latlon"
        ? [body.spatialColumns.lonCol, body.spatialColumns.latCol]
        : body.spatialMode === "wkt"
          ? [body.spatialColumns.wktCol]
          : [body.spatialColumns.wkbCol];
    const isTableShaped =
      body.viewName === undefined ||
      new RegExp(`^_kbi_filt_u[A-Za-z0-9_]*_d\\d+_t${tableRow.id}_s`).test(body.viewName);
    if (isTableShaped) {
      assertColumnsExist(tableRow.columns, spatialCols, tableLabel(tableRow));
    } else {
      // dv-backed views project columns not in the table snapshot (Tier B residual in the audit).
      spatialCols.forEach((c) => assertIdentifier(c, "spatial column"));
    }

    const authedReq = req as AuthedRequest;

    // ── Build SQL: dispatch by spatialMode ──────────────────────────────
    // GEODIST returns meters → pxToGroundDistance (meters).
    // STXY_DISTANCE returns SRS-units (degrees-equivalent for EPSG:4326)
    //   → pxToGroundDegrees (degrees). Both wkt and wkb (Kinetica geometry
    //   column) use STXY_DISTANCE — same template, different column name.
    const builderArgs = {
      schema: body.schema,
      table: body.table,
      viewName: body.viewName,
      spatialColumns: body.spatialColumns,
      clickLon: body.clickLon,
      clickLat: body.clickLat,
      page: body.page,
    };

    let sql: string;
    if (body.spatialMode === "latlon") {
      const radiusMeters = pxToGroundDistance(
        body.radiusPx,
        body.mapBbox,
        body.mapWidthPx,
        body.mapHeightPx,
        body.clickLat,
      );
      sql = buildLatLonQuery({ ...builderArgs, radiusGroundDistance: radiusMeters });
    } else {
      // wkt or wkb — wkt uses STXY_DISTANCE (text columns), wkb uses ST_DISTANCE
      // (GEOMETRY columns). See spatialQuery.ts § buildWktQuery / buildWkbQuery
      // for the type-vs-function contract.
      const radiusDegrees = pxToGroundDegrees(
        body.radiusPx,
        body.mapBbox,
        body.mapWidthPx,
      );
      sql = body.spatialMode === "wkt"
        ? buildWktQuery({ ...builderArgs, radiusGroundDistance: radiusDegrees })
        : buildWkbQuery({ ...builderArgs, radiusGroundDistance: radiusDegrees });
    }

    // Post-VERIFY auto-fallback for the WKT-vs-GEOMETRY column-type mismatch:
    // operators sometimes pick "WKT geometry column" mode for a column that is
    // actually a Kinetica native GEOMETRY type (e.g. dynamic views that project
    // H3_CELLTOBOUNDARY output into a column named "WKT"). STXY_DISTANCE rejects
    // those with "function: 'stxy_distance' has invalid argument list: geometry,
    // decimal8,decimal8,int (U/TRCc:2056)". Catch that exact error and retry
    // with the GEOMETRY-aware ST_DISTANCE builder so the operator doesn't have
    // to know the column's actual storage type.
    const isStxyOnGeometryError = (err: unknown): boolean => {
      const msg = (err as Error)?.message ?? "";
      return (
        /stxy_distance.*invalid argument list/i.test(msg) &&
        /\bgeometry\b/i.test(msg)
      );
    };

    let result: Record<string, unknown> | null;
    try {
      // The SQL itself has LIMIT 50 OFFSET <page*50>; the kineticaSql `extra.limit`
      // is the Kinetica request envelope's limit (distinct from the SQL LIMIT clause).
      // Set it to 50 for clarity — keeps the response envelope from over-allocating.
      result = (await kineticaSqlHelper(authedReq, sql, {
        route: "POST /api/info/query",
        op: "INFO_QUERY",
        extra: { limit: 50 },
      })) as Record<string, unknown> | null;
    } catch (err) {
      // Auto-fallback ONLY for the wkt-mode-on-geometry case.
      if (body.spatialMode === "wkt" && isStxyOnGeometryError(err)) {
        const radiusDegrees = pxToGroundDegrees(
          body.radiusPx,
          body.mapBbox,
          body.mapWidthPx,
        );
        // buildWkbQuery reads spatialColumns.wkbCol — map the operator's wktCol
        // value over so the GEOMETRY column name is passed through verbatim.
        const wkbBuilderArgs = {
          ...builderArgs,
          spatialColumns: {
            ...builderArgs.spatialColumns,
            wkbCol: builderArgs.spatialColumns.wktCol,
          },
          radiusGroundDistance: radiusDegrees,
        };
        const fallbackSql = buildWkbQuery(wkbBuilderArgs);
        result = (await kineticaSqlHelper(authedReq, fallbackSql, {
          route: "POST /api/info/query",
          op: "INFO_QUERY",
          extra: { limit: 50 },
        })) as Record<string, unknown> | null;
      } else {
        throw err;
      }
    }

    // Parse Kinetica's encoded response (column-major):
    //   { column_headers: string[], column_1: T1[], column_2: T2[], ... }
    // into row-major:
    //   [{ col1: v1, col2: v2, ... }, ...]
    // Mirrors the convention used elsewhere (e.g. discovery routes' column_1
    // string[] consumption at index.ts:771-782); here we generalize across N columns.
    const columns: string[] = Array.isArray((result as { column_headers?: unknown })?.column_headers)
      ? ((result as { column_headers: string[] }).column_headers)
      : [];
    const firstCol = columns.length > 0
      ? ((result as Record<string, unknown>)[`column_1`] as unknown[] | undefined)
      : undefined;
    const rowCount = Array.isArray(firstCol) ? firstCol.length : 0;
    const rows: Record<string, unknown>[] = [];
    for (let i = 0; i < rowCount; i++) {
      const row: Record<string, unknown> = {};
      for (let c = 0; c < columns.length; c++) {
        const colArr = (result as Record<string, unknown>)[`column_${c + 1}`] as unknown[] | undefined;
        row[columns[c]] = colArr ? colArr[i] : null;
      }
      rows.push(row);
    }

    return res.json({
      rows,
      columns,
      hasMore: rows.length === 50,
      page: body.page,
    });
  }));

  // ----- v2.4 Phase 160: exact extent for "Zoom to layer" (ZOOM-V24-01..03) -----
  // POST /api/map/layer-extent { tableId, viewName?, spatialMode, spatialColumns } -> { bounds | null, count }.
  // Same FROM target and access model as the info click above: registered table required, schema/table from the
  // registry (never the client), the view name the layer reads when given, SQL run as the user. Exact MIN/MAX with
  // invalid coordinates excluded (lib/layerExtent.ts). Tagged (kbi-ai:ext-<uuid>) and cancelled on timeout or
  // client disconnect; timeout -> 504. Kinetica errors flow through errorMiddleware.
  app.post("/api/map/layer-extent", requireConfig, asyncHandler(async (req, res) => {
    const body = (req.body ?? {}) as Partial<{
      tableId: number;
      viewName: string;
      spatialMode: "latlon" | "wkt" | "wkb";
      spatialColumns: { lonCol?: string; latCol?: string; wktCol?: string; wkbCol?: string };
    }>;

    if (typeof body.tableId !== "number") {
      return res.status(400).json({ error: "tableId is a required number." });
    }
    if (body.viewName !== undefined &&
        (typeof body.viewName !== "string" || body.viewName.length === 0)) {
      return res.status(400).json({ error: "viewName, when provided, must be a non-empty string." });
    }
    if (body.spatialMode !== "latlon" && body.spatialMode !== "wkt" && body.spatialMode !== "wkb") {
      return res.status(400).json({ error: "spatialMode must be 'latlon', 'wkt', or 'wkb'." });
    }
    if (typeof body.spatialColumns !== "object" || body.spatialColumns === null) {
      return res.status(400).json({ error: "spatialColumns is required." });
    }
    const sc = body.spatialColumns;
    if (body.spatialMode === "latlon" && (typeof sc.lonCol !== "string" || typeof sc.latCol !== "string")) {
      return res.status(400).json({ error: "spatialColumns.lonCol and spatialColumns.latCol are required for spatialMode='latlon'." });
    }
    if (body.spatialMode === "wkt" && typeof sc.wktCol !== "string") {
      return res.status(400).json({ error: "spatialColumns.wktCol is required for spatialMode='wkt'." });
    }
    if (body.spatialMode === "wkb" && typeof sc.wkbCol !== "string") {
      return res.status(400).json({ error: "spatialColumns.wkbCol is required for spatialMode='wkb'." });
    }

    const tableRow = getTable(body.tableId);
    if (!tableRow) {
      return res.status(404).json({ error: "Table not found." });
    }

    // Every interpolated identifier is vetted BEFORE any SQL is built.
    if (body.viewName !== undefined) assertIdentifier(body.viewName, "viewName");
    if (tableRow.schema) assertIdentifier(tableRow.schema, "schema");
    assertIdentifier(tableRow.name, "name");
    const spatialCols =
      body.spatialMode === "latlon"
        ? [sc.lonCol as string, sc.latCol as string]
        : body.spatialMode === "wkt"
          ? [sc.wktCol as string]
          : [sc.wkbCol as string];
    const isTableShaped =
      body.viewName === undefined ||
      new RegExp(`^_kbi_filt_u[A-Za-z0-9_]*_d\\d+_t${tableRow.id}_s`).test(body.viewName);
    if (isTableShaped) {
      assertColumnsExist(tableRow.columns, spatialCols, tableLabel(tableRow));
    } else {
      // dv-backed views project columns not in the table snapshot (same residual as the info route).
      spatialCols.forEach((c) => assertIdentifier(c, "spatial column"));
    }

    const from = body.viewName ?? (tableRow.schema ? `${tableRow.schema}.${tableRow.name}` : tableRow.name);
    const target: LayerExtentTarget =
      body.spatialMode === "latlon"
        ? { from, mode: "latlon", lon: spatialCols[0], lat: spatialCols[1] }
        : { from, mode: "geom", geom: spatialCols[0] };

    const tag = `ext-${randomUUID()}`;
    const ac = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) ac.abort();
    });
    const out = await runLayerExtent(req as AuthedRequest, buildLayerExtentSql(target), {
      signal: ac.signal,
      tag,
      timeoutMs: layerExtentTimeoutMs(),
    });
    if (out.kind === "ok") return res.json({ bounds: out.bounds, count: out.count });
    if (out.kind === "timeout") return res.status(504).json({ error: "The extent query took too long." });
    return; // aborted: the client is gone
  }));

  // ----- v2.6 Phase 172: nearest N records of one layer to a point (NEAR-V26-02) -----
  // POST /api/map/nearest { layerId?, tableId, schema?, table?, viewName?, spatialMode, spatialColumns, lon, lat, limit }
  //   -> { rows: [{ distanceM, lon, lat, fields }], columns }.
  // Same FROM target and access model as layer-extent / the info click: registered table required, schema/table
  // from the registry (client values, when sent, must match), the view the layer reads when given (filter view,
  // dynamic view or AI-session view; vetted identifiers), SQL run as the user. Distance in metres on the sphere
  // (lib/nearestQuery.ts). Tagged (kbi-ai:nn-<uuid>) and cancelled on timeout or client disconnect; timeout -> 504.
  // wkb -> 501 like the info query (TD-V14-WKB-SPIKE). Kinetica errors flow through errorMiddleware.
  app.post("/api/map/nearest", requireConfig, asyncHandler(async (req, res) => {
    const body = (req.body ?? {}) as Partial<{
      layerId: number;
      tableId: number;
      schema: string;
      table: string;
      viewName: string;
      spatialMode: "latlon" | "wkt" | "wkb";
      spatialColumns: { lonCol?: string; latCol?: string; wktCol?: string; wkbCol?: string };
      lon: number;
      lat: number;
      limit: number;
    }>;

    if (typeof body.tableId !== "number") {
      return res.status(400).json({ error: "tableId is a required number." });
    }
    if (body.layerId !== undefined && (typeof body.layerId !== "number" || !Number.isFinite(body.layerId))) {
      return res.status(400).json({ error: "layerId, when provided, must be a number." });
    }
    if (body.viewName !== undefined &&
        (typeof body.viewName !== "string" || body.viewName.length === 0)) {
      return res.status(400).json({ error: "viewName, when provided, must be a non-empty string." });
    }
    if (body.spatialMode !== "latlon" && body.spatialMode !== "wkt" && body.spatialMode !== "wkb") {
      return res.status(400).json({ error: "spatialMode must be 'latlon', 'wkt', or 'wkb'." });
    }
    if (typeof body.spatialColumns !== "object" || body.spatialColumns === null) {
      return res.status(400).json({ error: "spatialColumns is required." });
    }
    const sc = body.spatialColumns;
    if (body.spatialMode === "latlon" && (typeof sc.lonCol !== "string" || typeof sc.latCol !== "string")) {
      return res.status(400).json({ error: "spatialColumns.lonCol and spatialColumns.latCol are required for spatialMode='latlon'." });
    }
    if (body.spatialMode === "wkt" && typeof sc.wktCol !== "string") {
      return res.status(400).json({ error: "spatialColumns.wktCol is required for spatialMode='wkt'." });
    }
    if (body.spatialMode === "wkb" && typeof sc.wkbCol !== "string") {
      return res.status(400).json({ error: "spatialColumns.wkbCol is required for spatialMode='wkb'." });
    }
    if (typeof body.lon !== "number" || !Number.isFinite(body.lon) || body.lon < -180 || body.lon > 180) {
      return res.status(400).json({ error: "lon must be a number from -180 to 180." });
    }
    if (typeof body.lat !== "number" || !Number.isFinite(body.lat) || body.lat < -90 || body.lat > 90) {
      return res.status(400).json({ error: "lat must be a number from -90 to 90." });
    }
    if (!isValidNearestLimit(body.limit)) {
      return res.status(400).json({ error: "limit must be an integer from 1 to 100." });
    }
    if (body.spatialMode === "wkb") {
      return res.status(501).json({ error: "WKB mode deferred", td: "TD-V14-WKB-SPIKE" });
    }

    const tableRow = getTable(body.tableId);
    if (!tableRow) {
      return res.status(404).json({ error: "Table not found." });
    }
    if ((body.schema !== undefined && body.schema !== tableRow.schema) ||
        (body.table !== undefined && body.table !== tableRow.name)) {
      return res.status(400).json({ error: "schema and table must match the registered table for tableId." });
    }

    // Every interpolated identifier is vetted BEFORE any SQL is built.
    if (body.viewName !== undefined) assertIdentifier(body.viewName, "viewName");
    if (tableRow.schema) assertIdentifier(tableRow.schema, "schema");
    assertIdentifier(tableRow.name, "name");
    const spatialCols =
      body.spatialMode === "latlon" ? [sc.lonCol as string, sc.latCol as string] : [sc.wktCol as string];
    const isTableShaped =
      body.viewName === undefined ||
      new RegExp(`^_kbi_filt_u[A-Za-z0-9_]*_d\\d+_t${tableRow.id}_s`).test(body.viewName);
    if (isTableShaped) {
      assertColumnsExist(tableRow.columns, spatialCols, tableLabel(tableRow));
    } else {
      // dv-backed views project columns not in the table snapshot (same residual as the info route).
      spatialCols.forEach((c) => assertIdentifier(c, "spatial column"));
    }

    const from = body.viewName ?? (tableRow.schema ? `${tableRow.schema}.${tableRow.name}` : tableRow.name);
    const target: NearestTarget =
      body.spatialMode === "latlon"
        ? { from, mode: "latlon", lon: spatialCols[0], lat: spatialCols[1] }
        : { from, mode: "geom", geom: spatialCols[0] };
    const stmt = buildNearestSql(target, { lon: body.lon, lat: body.lat, limit: body.limit });

    const tag = `nn-${randomUUID()}`;
    const ac = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) ac.abort();
    });
    const out = await runNearest(req as AuthedRequest, stmt, {
      signal: ac.signal,
      tag,
      limit: body.limit,
      timeoutMs: nearestTimeoutMs(),
    });
    if (out.kind === "ok") return res.json({ rows: out.rows, columns: out.columns });
    if (out.kind === "timeout") return res.status(504).json({ error: "The nearest query took too long." });
    return; // aborted: the client is gone
  }));

  // Table persistence
  app.get("/api/tables", (_req, res) => {
    res.json({ data: listTables() });
  });

  app.get("/api/tables/:id", (req, res) => {
    const id = Number(req.params.id);
    const table = getTable(id);
    if (!table) return res.status(404).json({ error: "Table not found." });
    return res.json(table);
  });

  app.post("/api/tables", ...requirePermission(PERMISSIONS.DATASETS_MANAGE), (req, res) => {
    const { name, schema, description, columns } = req.body as Partial<Table>;
    if (!name) return res.status(400).json({ error: "Table name is required." });
    if (schema === undefined) return res.status(400).json({ error: "Table schema is required." });
    const table = createTable({ name, schema, description, columns });
    return res.status(201).json(table);
  });

  app.patch("/api/tables/:id", ...requirePermission(PERMISSIONS.DATASETS_MANAGE), (req, res) => {
    const id = Number(req.params.id);
    const updated = updateTable(id, req.body);
    if (!updated) return res.status(404).json({ error: "Table not found." });
    return res.json(updated);
  });

  app.delete("/api/tables/:id", ...requirePermission(PERMISSIONS.DATASETS_MANAGE), (req, res) => {
    const id = Number(req.params.id);
    const ok = deleteTable(id);
    if (!ok) return res.status(404).json({ error: "Table not found." });
    return res.status(204).send();
  });

  // v1.25 Phase 122 (SSYNC-V125-02/-03/-04/-05): on-demand schema check for ONE registered
  // table. READS ONLY — no INSERT, no UPDATE, no DELETE, not even a baseline write. Phase 125's
  // apply owns every write; phase success criterion 4 requires the five config tables to be
  // byte-identical after a check.
  //
  // ONE Kinetica call, /show/table, with no_error_if_not_exists. That option is the whole
  // three-outcome design: WITHOUT it a missing table returns HTTP 400 status:"ERROR", which
  // kinetica.ts maps to KineticaUpstreamError — the SAME class a connection failure throws — so
  // "your table was deleted" and "the network blipped" become indistinguishable. WITH it, a
  // missing table is HTTP 200 / status:"OK" / table_names: [], which no failure can imitate.
  // Verified live: Phase 122 spike notes Q5.
  //
  // INFORMATION_SCHEMA is deliberately NOT consulted: it reports character(256) for char1,
  // char4 and char16 alike (spike Q4), so it cannot contribute anything the fingerprint may
  // trust, and a second source of truth is how the outcomes get confused again later.
  //
  // NO try/catch. The existing discovery route's best-effort fallback (index.ts ~2607) would
  // report every temporal column as retyped timestamp -> bigint from an intermittent upstream
  // failure. Here a thrown typed error IS the "could not reach Kinetica" outcome, and
  // errorMiddleware turns it into 401/403/502 — structurally incapable of being a 200 finding.
  // v1.25 Phase 124 route-gate amendment (SSYNC-V125-06/-09/-10/-11/-12, operator decision
  // 2026-09-24): the impact report (wired below) names widgets and dashboards across EVERY
  // dashboard, deliberately -- a report scoped to what the caller can already see would
  // under-report. datasets:manage alone does not govern cross-dashboard visibility
  // (canViewDashboard bypasses on dashboards:manage_access, lib/dashboardAccessDb.ts:11, a
  // DIFFERENT permission), so this route now requires BOTH -- the same AND-gate spread form as
  // the v1.24 dashboard-import route (:817-818). Adds NO new permission to the catalog.
  app.get(
    "/api/tables/:id/schema-check",
    requireConfig,
    ...requirePermission(PERMISSIONS.DATASETS_MANAGE),
    ...requirePermission(PERMISSIONS.DASHBOARDS_MANAGE_ACCESS),
    asyncHandler(async (req, res) => {
      const id = Number(req.params.id);
      const table = getTable(id);
      if (!table) return res.status(404).json({ error: "Table not found." });

      const qualified = `${table.schema}.${table.name}`;

      const body = await kineticaShowTable(req as AuthedRequest, qualified, {
        route: "GET /api/tables/:id/schema-check",
        op: "DISCOVERY",
        showOptions: { no_error_if_not_exists: "true" },
      });

      const presence = tablePresence(body);
      if (presence === "unreadable") {
        throw new KineticaUpstreamError(
          "Kinetica returned an unreadable /show/table response; the schema check could not complete."
        );
      }
      if (presence === "missing") {
        return res.json(tableMissingResult(qualified));
      }

      const live = parseColumnFingerprints(body, qualified);
      if (Object.keys(live).length === 0) {
        // The table exists but no column types could be read. Reporting a diff here would say
        // every column was removed — a confidently wrong finding from a degraded response.
        throw new KineticaUpstreamError(
          "Kinetica reported the table exists but returned no readable column types; the schema check could not complete."
        );
      }

      const stored = parseFingerprintSnapshot(getTableColumnsFingerprint(id));
      if (!stored) return res.json(baselineRequiredResult(qualified, live));

      const diff = diffResult(qualified, stored, live);
      // The impact report is attached ONLY to the "diff" outcome. Its ABSENCE is what tells
      // Phase 126 "not yet run / not applicable" — a baseline_required or table_missing response
      // carries no `impact` key at all, and an empty report would be indistinguishable from one.
      if (diff.outcome !== "diff") return res.json(diff); // unreachable; narrows the union
      const impact = buildImpactReport({
        check: diff,
        tableId: id,
        refsInput: loadColumnRefsInput(id),
        dashboards: listKeptDashboards().map((d) => ({ id: d.id, name: d.name })),
      });
      const response: SchemaCheckResponse = { ...diff, impact };
      return res.json(response);
    })
  );

  // v1.25 Phase 125 (SSYNC-V125-13/-14/-15/-16/-17): apply the refreshed schema. THE FIRST
  // WRITE ROUTE of this milestone -- 122-124 all carried criteria proving they wrote nothing.
  //
  // Gated on datasets:manage AND dashboards:manage_access, the same AND-gate spread as the
  // check above. A write route must be at least as strict as the read it follows, and the
  // history entry this creates PERSISTS the impact report, which names widgets and dashboards
  // across every dashboard -- so the stricter of the two gates is the floor, not a ceiling.
  //
  // ONE Kinetica call, /show/table with no_error_if_not_exists, exactly as the check makes.
  // The re-read is the whole point: the client posts back the fingerprint map its report was
  // built from, and if Kinetica has moved since, this route REFUSES rather than storing a
  // snapshot the operator never saw. A history entry must never record a report that fails to
  // describe what was written.
  //
  // NO try/catch, for the same reason the check has none: a thrown typed Kinetica error IS the
  // "could not reach Kinetica" outcome and errorMiddleware turns it into 401/403/502. A write
  // route swallowing that would be strictly worse than a read one doing it.
  //
  // A breaking change NEVER blocks this route (SSYNC-V125-15). There is no force flag, no
  // acknowledgement step, and no branch that inspects severity -- the operator decides with
  // the report in front of them. `stale` and `table_missing` are the only refusals.
  app.post(
    "/api/tables/:id/schema-apply",
    requireConfig,
    ...requirePermission(PERMISSIONS.DATASETS_MANAGE),
    ...requirePermission(PERMISSIONS.DASHBOARDS_MANAGE_ACCESS),
    asyncHandler(async (req, res) => {
      const id = Number(req.params.id);
      const table = getTable(id);
      if (!table) return res.status(404).json({ error: "Table not found." });

      // THE most dangerous edge in this phase, and the reason this check precedes the Kinetica
      // call rather than following it. `isStaleAgainst({}, {})` is false and
      // `renderColumnsMap({})` is {} -- by design, per 125-02 -- so an empty map reaching
      // applySchemaSync would be applied happily and would WIPE tables.columns. The lib
      // deliberately does not defend against it; this route is where that defence lives.
      const { live: reportedLive } = req.body as { live?: unknown };
      if (
        !reportedLive ||
        typeof reportedLive !== "object" ||
        Array.isArray(reportedLive) ||
        Object.keys(reportedLive as object).length === 0
      ) {
        return res.status(400).json({
          error:
            "Body must include `live`: the column fingerprint map the schema check returned. " +
            "Re-run the check and apply the result it gave you.",
        });
      }

      const qualified = `${table.schema}.${table.name}`;
      const body = await kineticaShowTable(req as AuthedRequest, qualified, {
        route: "POST /api/tables/:id/schema-apply",
        op: "DISCOVERY",
        showOptions: { no_error_if_not_exists: "true" },
      });

      const presence = tablePresence(body);
      if (presence === "unreadable") {
        throw new KineticaUpstreamError(
          "Kinetica returned an unreadable /show/table response; nothing was applied."
        );
      }
      if (presence === "missing") {
        // The message is SPREAD from the check's own tableMissingResult rather than retyped,
        // so the check and the apply cannot drift into describing the same situation
        // differently. 409 rather than the check's 200: for a read, "the table is gone" is a
        // finding; for a write, it is a conflict with current reality that stopped the write.
        // Note this is NOT applySchemaSync's table_missing arm, which covers an unknown table
        // ROW -- that one is unreachable here because of the 404 above.
        return res.status(409).json({ ...tableMissingResult(qualified), tableId: id });
      }

      const live = parseColumnFingerprints(body, qualified);
      if (Object.keys(live).length === 0) {
        throw new KineticaUpstreamError(
          "Kinetica reported the table exists but returned no readable column types; nothing was applied."
        );
      }

      const result = applySchemaSync({
        tableId: id,
        table: qualified,
        live,
        reportedLive: reportedLive as ColumnFingerprintMap,
        actor: (req as AuthedRequest).user!.creds.username,
      });

      // 409 for the two refusals, 200 for applied and no_changes. A refusal is a CONFLICT with
      // current reality, not a malformed request -- 400 would tell the operator they did
      // something wrong when they did not.
      if (result.outcome === "stale" || result.outcome === "table_missing") {
        return res.status(409).json(result);
      }
      return res.json(result);
    })
  );

  // v1.25 Phase 125 (SSYNC-V125-16/-17): read one table's sync history. Gated identically to
  // the apply that writes it -- entries embed the impact report, which names widgets and
  // dashboards across EVERY dashboard, so a looser gate here would leak exactly what the
  // check route's Phase 124 widening exists to contain.
  //
  // No requireConfig on this route or the delete below: neither touches a Kinetica connection,
  // matching the column-display-config and custom-metrics routes, which are permission-gated
  // but not config-gated.
  //
  // Phase 126 renders this. `cap` and `droppedCount` are returned so the UI can state "older
  // entries were dropped" from server-side fact rather than inferring it from entries.length.
  app.get(
    "/api/tables/:id/sync-history",
    ...requirePermission(PERMISSIONS.DATASETS_MANAGE),
    ...requirePermission(PERMISSIONS.DASHBOARDS_MANAGE_ACCESS),
    (req, res) => {
      const id = Number(req.params.id);
      if (!getTable(id)) return res.status(404).json({ error: "Table not found." });
      return res.json(listTableSyncHistory(id));
    }
  );

  // Delete ONE entry (ROADMAP criterion 5). The table id in the path is checked against the
  // entry's own table_id -- an entry id alone would let a caller delete another table's
  // history through a path that claims otherwise.
  //
  // droppedCount is deliberately NOT decremented: it records what the CAP removed, which is a
  // different fact from how many entries remain. Resetting it here would let the operator
  // clear one entry and silently stop being told that older ones were lost.
  app.delete(
    "/api/tables/:id/sync-history/:entryId",
    ...requirePermission(PERMISSIONS.DATASETS_MANAGE),
    ...requirePermission(PERMISSIONS.DASHBOARDS_MANAGE_ACCESS),
    (req, res) => {
      const id = Number(req.params.id);
      const entryId = Number(req.params.entryId);
      const entry = getTableSyncHistoryEntry(entryId);
      if (!entry || entry.table_id !== id) {
        return res.status(404).json({ error: "Sync history entry not found." });
      }
      deleteTableSyncHistoryEntry(entryId);
      return res.status(204).send();
    }
  );

  // v1.15 Phase 75 (COLCFG-V115-01): global per-table column display config.
  // READ ungated (requireAuth only) — render surfaces (Phase 77) resolve labels for any viewer.
  app.get("/api/tables/:tableId/column-display-config", requireAuth, (req, res) => {
    const tableId = Number(req.params.tableId);
    return res.json({ data: listColumnDisplayConfig(tableId) });
  });

  // UPSERT — gated by datasets:manage (mirrors /api/tables writes).
  app.put(
    "/api/tables/:tableId/column-display-config/:columnName",
    ...requirePermission(PERMISSIONS.DATASETS_MANAGE),
    (req, res) => {
      const tableId = Number(req.params.tableId);
      const columnName = req.params.columnName;
      const { label, format_spec } = req.body as { label?: string | null; format_spec?: unknown };
      const row = upsertColumnDisplayConfig(tableId, columnName, label ?? null, format_spec ?? null);
      return res.json(row);
    }
  );

  // DELETE — gated by datasets:manage.
  app.delete(
    "/api/tables/:tableId/column-display-config/:columnName",
    ...requirePermission(PERMISSIONS.DATASETS_MANAGE),
    (req, res) => {
      const tableId = Number(req.params.tableId);
      const columnName = req.params.columnName;
      const ok = deleteColumnDisplayConfig(tableId, columnName);
      if (!ok) return res.status(404).json({ error: "Column display config not found." });
      return res.status(204).send();
    }
  );

  // v1.19 Phase 99 (METRIC-V119-01/02): per-table custom metric CRUD.
  // GET ungated (requireAuth only) — any authenticated viewer/Phase-100 picker can read metrics.
  // Writes gated by datasets:manage — NO new RBAC permission (mirrors column_display_config).
  // Divergence from column_display_config: id-keyed POST create / PUT:id / DELETE:id because
  // a custom metric has no natural business key (label may be edited without losing widget refs).

  // GET — ungated (requireAuth only). Lists a table's custom metrics.
  app.get("/api/tables/:tableId/custom-metrics", requireAuth, (req, res) => {
    const tableId = Number(req.params.tableId);
    return res.json({ data: listCustomMetrics(tableId) });
  });

  // CREATE — datasets:manage. Validates non-empty label + expression; UNIQUE(table_id,label) -> 409.
  app.post(
    "/api/tables/:tableId/custom-metrics",
    ...requirePermission(PERMISSIONS.DATASETS_MANAGE),
    (req, res) => {
      const tableId = Number(req.params.tableId);
      const { label, expression, format_spec } = req.body as {
        label?: string; expression?: string; format_spec?: unknown;
      };
      const trimmedLabel = (label ?? "").trim();
      const trimmedExpr = (expression ?? "").trim();
      if (!trimmedLabel || !trimmedExpr) {
        return res.status(400).json({ error: "label and expression are required." });
      }
      try {
        const row = createCustomMetric(tableId, trimmedLabel, trimmedExpr, format_spec ?? null);
        return res.status(201).json(row);
      } catch (e: any) {
        if (String(e?.code).startsWith("SQLITE_CONSTRAINT")) {
          return res.status(409).json({ error: "A custom metric with this label already exists on this table." });
        }
        throw e;
      }
    }
  );

  // UPDATE — datasets:manage. Same validation; rename-to-existing-label -> 409; missing id -> 404.
  app.put(
    "/api/tables/:tableId/custom-metrics/:id",
    ...requirePermission(PERMISSIONS.DATASETS_MANAGE),
    (req, res) => {
      const id = Number(req.params.id);
      const { label, expression, format_spec } = req.body as {
        label?: string; expression?: string; format_spec?: unknown;
      };
      const trimmedLabel = (label ?? "").trim();
      const trimmedExpr = (expression ?? "").trim();
      if (!trimmedLabel || !trimmedExpr) {
        return res.status(400).json({ error: "label and expression are required." });
      }
      try {
        const row = updateCustomMetric(id, trimmedLabel, trimmedExpr, format_spec ?? null);
        if (!row) return res.status(404).json({ error: "Custom metric not found." });
        return res.json(row);
      } catch (e: any) {
        if (String(e?.code).startsWith("SQLITE_CONSTRAINT")) {
          return res.status(409).json({ error: "A custom metric with this label already exists on this table." });
        }
        throw e;
      }
    }
  );

  // DELETE — datasets:manage. Missing id -> 404.
  app.delete(
    "/api/tables/:tableId/custom-metrics/:id",
    ...requirePermission(PERMISSIONS.DATASETS_MANAGE),
    (req, res) => {
      const id = Number(req.params.id);
      const ok = deleteCustomMetric(id);
      if (!ok) return res.status(404).json({ error: "Custom metric not found." });
      return res.status(204).send();
    }
  );

  // Kinetica discovery routes — all routed through kineticaSqlHelper with per-user creds
  // PHASE 3: try/catch removed; typed errors bubble to errorMiddleware via asyncHandler.
  app.get("/api/kinetica/schemas", requireConfig, asyncHandler(async (req, res) => {
    const result = (await kineticaSqlHelper(
      req as AuthedRequest,
      "SELECT SCHEMA_NAME FROM INFORMATION_SCHEMA.SCHEMATA WHERE SCHEMA_NAME NOT IN ('SYSTEM', 'information_schema', 'ki_catalog', 'pg_catalog') ORDER BY SCHEMA_NAME ASC",
      { route: "GET /api/kinetica/schemas", op: "DISCOVERY", extra: { limit: DISCOVERY_ROW_LIMIT } }
    )) as { column_1?: string[] };
    if ((result as { has_more_records?: unknown })?.has_more_records === true) console.warn(`[discovery] GET /api/kinetica/schemas result truncated at ${DISCOVERY_ROW_LIMIT} rows`);
    const schemas: string[] = result?.column_1 || [];
    return res.json({ data: schemas });
  }));

  app.get("/api/kinetica/schemas/:schema/tables", requireConfig, asyncHandler(async (req, res) => {
    const schema = req.params.schema;
    const result = (await kineticaSqlHelper(
      req as AuthedRequest,
      `SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = '${schema.replace(/'/g, "''")}' ORDER BY TABLE_NAME ASC`,
      { route: "GET /api/kinetica/schemas/:schema/tables", op: "DISCOVERY", extra: { limit: DISCOVERY_ROW_LIMIT } }
    )) as { column_1?: string[] };
    if ((result as { has_more_records?: unknown })?.has_more_records === true) console.warn(`[discovery] GET /api/kinetica/schemas/:schema/tables result truncated at ${DISCOVERY_ROW_LIMIT} rows`);
    const tables: string[] = result?.column_1 || [];
    return res.json({ data: tables });
  }));

  app.get("/api/kinetica/schemas/:schema/tables/:table/columns", requireConfig, asyncHandler(async (req, res) => {
    const schema = req.params.schema;
    const table = req.params.table;
    const result = (await kineticaSqlHelper(
      req as AuthedRequest,
      `SELECT COLUMN_NAME, DATA_TYPE FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = '${schema.replace(/'/g, "''")}' AND TABLE_NAME = '${table.replace(/'/g, "''")}' ORDER BY ORDINAL_POSITION ASC`,
      { route: "GET /api/kinetica/schemas/:schema/tables/:table/columns", op: "DISCOVERY", extra: { limit: DISCOVERY_ROW_LIMIT } }
    )) as { column_1?: string[]; column_2?: string[] };
    if ((result as { has_more_records?: unknown })?.has_more_records === true) console.warn(`[discovery] GET /api/kinetica/schemas/:schema/tables/:table/columns result truncated at ${DISCOVERY_ROW_LIMIT} rows`);
    const names: string[] = result?.column_1 || [];
    const types: string[] = result?.column_2 || [];
    const columns: Record<string, string> = {};
    names.forEach((name, i) => { columns[name] = types[i] || "unknown"; });

    // INFORMATION_SCHEMA.COLUMNS.DATA_TYPE reports only the base storage type, so
    // Kinetica TIMESTAMP/DATE/TIME/DATETIME columns arrive as "bigint"/"long" and
    // never qualify as datetime in the UI (e.g. Timeline's Time-column picker).
    // Recover the temporal sub-type from the native /show/table `properties` and
    // OVERRIDE those columns only. Best-effort: any failure falls back to the pure
    // INFORMATION_SCHEMA result above (zero regression).
    try {
      const showTable = await kineticaShowTable(
        req as AuthedRequest,
        `${schema}.${table}`,
        { route: "GET /api/kinetica/schemas/:schema/tables/:table/columns", op: "DISCOVERY" }
      );
      const temporal = parseTemporalColumns(showTable, `${schema}.${table}`);
      for (const [col, t] of Object.entries(temporal)) {
        if (col in columns) columns[col] = t;
      }
    } catch (err) {
      console.error("[columns] /show/table temporal enrichment failed; using INFORMATION_SCHEMA types", err);
    }

    return res.json({ data: columns });
  }));

  // WMS proxy to Kinetica
  // PHASE 3: try/catch removed; typed errors bubble to errorMiddleware via asyncHandler.
  app.get("/api/wms", requireConfig, asyncHandler(async (req, res) => {
    // PITFALL M-08 lock: browser cache is not auth-aware; never serve stale tiles after filter change OR after OIDC token rotation
    res.setHeader("Cache-Control", "no-store");
    const queryString = new URLSearchParams(req.query as Record<string, string>).toString();
    const response = await kineticaWms(req as AuthedRequest, queryString, {
      route: "GET /api/wms",
    });
    const contentType = response.headers.get("content-type");
    if (contentType) res.setHeader("Content-Type", contentType);
    const buffer = Buffer.from(await response.arrayBuffer());
    return res.send(buffer);
  }));

  // WMS capabilities probe — returns cached JSON shape with supported renderModes, colormaps,
  // spatialModes, and srs. Browser-cacheable for 5 min (capabilities rarely change at runtime).
  // M-08-adjacent lock: short private cache (NOT no-store) since this is not tile data and does
  // not encode per-user state. An app reload picks up any server-side capability changes.
  app.get("/api/wms/capabilities", requireConfig, asyncHandler(async (_req, res) => {
    res.setHeader("Cache-Control", "private, max-age=300");
    try {
      const capabilities = await getCachedCapabilities();
      res.json(capabilities);
    } catch (err) {
      console.error("WMS capabilities probe failed", err);
      // Graceful degradation: return fallback shape with all modes assumed supported.
      res.json({
        renderModes: ["raster", "heatmap", "classbreak", "contour"],
        colormaps: ["viridis", "plasma", "inferno", "magma", "cividis", "turbo", "jet", "hot"],
        spatialModes: ["latlon", "wkt", "wkb"],
        srs: ["EPSG:3857"],
        source: "fallback",
      });
    }
  }));

  // SQL proxy to Kinetica
  // PHASE 3: try/catch removed; typed errors bubble to errorMiddleware via asyncHandler.
  app.post("/api/sql", requireConfig, asyncHandler(async (req, res) => {
    const { sql, options } = req.body as { sql?: string; options?: Record<string, unknown> };
    if (!sql || typeof sql !== "string") {
      return res.status(400).json({ error: "Body must include a 'sql' string." });
    }
    const data = await kineticaSqlHelper(req as AuthedRequest, sql, {
      route: "POST /api/sql",
      op: "SQL",
      extra: options,
    });
    return res.json(data);
  }));

  // ─── v1.8 Phase 47 Plan 03: RBAC Management Routes (GUARD-V18-04) ────────────
  // 7 management routes for user/role administration. All gated with requirePermission.
  // No requireConfig needed — these routes are SQLite-only; no Kinetica calls.
  // REST shapes intentionally detailed to lock the Phase 49 contract now.
  //
  // SAFE-V18-01 (last-admin protection) is implemented in Phase 49 in the DELETE role handler.
  // SAFE-V18-02 (escalation guards) are implemented in Phase 50 (POST /api/users/:username/roles
  // Guard 1 and PUT /api/roles/:id/permissions Guards 2 + 3).
  //
  // Pitfall-6-safe targeting: target = req.params.username.toLowerCase() (the user being
  // administered); actor = req.user!.creds.username (the admin caller for Phase 50 audit).

  // GET /api/users — list all known+assigned users with their roles, last_seen, and is_bootstrap flag
  // USERS-V18-01: extends Phase 47 union query to include last_seen from known_users and
  // is_bootstrap flag. Synthesizes a bootstrap row when the bootstrap username is absent from
  // both tables (e.g. fresh deployment with no logins yet).
  app.get("/api/users", ...requirePermission(PERMISSIONS.USERS_VIEW), (req, res) => {
    // LEFT JOIN known_users ku2 to pick up last_seen without disturbing the UNION de-dup.
    // The UNION subquery (ku) is the source of distinct usernames; ku2 provides last_seen only.
    const rows = db.prepare(`
      SELECT ku.username,
             ku2.last_seen AS last_seen,
             json_group_array(DISTINCT r.name) FILTER (WHERE r.name IS NOT NULL) AS roles
      FROM (
        SELECT username FROM known_users
        UNION
        SELECT DISTINCT username FROM user_roles
      ) AS ku
      LEFT JOIN known_users ku2 ON ku2.username = ku.username
      LEFT JOIN user_roles ur ON ur.username = ku.username
      LEFT JOIN roles r ON r.id = ur.role_id
      GROUP BY ku.username
      ORDER BY ku.username
    `).all() as Array<{ username: string; last_seen: string | null; roles: string }>;
    const bootstrapUsername = (process.env.APP_ADMIN_USERNAME || "admin").toLowerCase();
    const users = rows.map((row) => ({
      username: row.username,
      roles: JSON.parse(row.roles) as string[],
      last_seen: row.last_seen ?? null,
      is_bootstrap: row.username === bootstrapUsername,
    }));
    // Synthesize the bootstrap row if absent from both tables (never-logged-in, no roles).
    if (!users.some((u) => u.username === bootstrapUsername)) {
      users.unshift({ username: bootstrapUsername, roles: [], last_seen: null, is_bootstrap: true });
    }
    return res.json({ users });
  });

  // POST /api/users/:username/roles — assign a role to a user
  app.post("/api/users/:username/roles", ...requirePermission(PERMISSIONS.USERS_ASSIGN_ROLES), (req, res) => {
    const target = req.params.username.toLowerCase(); // Pitfall 6: target from path, not session
    const { roleName } = req.body as { roleName?: string };
    if (!roleName) return res.status(400).json({ error: "roleName is required." });
    const roleRow = db.prepare("SELECT id FROM roles WHERE name = ?").get(roleName) as { id: number } | undefined;
    if (!roleRow) return res.status(404).json({ error: `Role '${roleName}' not found.` });
    // SAFE-V18-02 Guard 1: only admins can assign the admin role.
    const actor = (req as AuthedRequest).user!.creds.username;
    const callerIsAdmin = getEffectiveRoles(actor).includes("admin");
    if (!callerIsAdmin && roleName === "admin") {
      return res.status(403).json({ error: "Only admins can assign the admin role." });
    }
    // Capture the target's ASSIGNED role names (raw rows, not analyst-fallback) before INSERT.
    const beforeRoles = (db.prepare(
      "SELECT r.name FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.username = lower(?)"
    ).all(target) as Array<{ name: string }>).map((r) => r.name);
    db.prepare("INSERT OR IGNORE INTO user_roles (username, role_id) VALUES (lower(?), ?)").run(target, roleRow.id);
    // Capture after state.
    const afterRoles = (db.prepare(
      "SELECT r.name FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.username = lower(?)"
    ).all(target) as Array<{ name: string }>).map((r) => r.name);
    emitRbacAudit(db, {
      actor,
      action: "role_assigned",
      target,
      before_json: JSON.stringify(beforeRoles),
      after_json: JSON.stringify(afterRoles),
    });
    return res.json({ ok: true, username: target, roleName });
  });

  // DELETE /api/users/:username/roles/:roleName — revoke a role from a user (idempotent)
  // SAFE-V18-01: last-admin protection guard implemented in Phase 49.
  app.delete("/api/users/:username/roles/:roleName", ...requirePermission(PERMISSIONS.USERS_ASSIGN_ROLES), (req, res) => {
    const target = req.params.username.toLowerCase(); // Pitfall 6
    const roleName = req.params.roleName;
    const roleRow = db.prepare("SELECT id FROM roles WHERE name = ?").get(roleName) as { id: number } | undefined;
    if (!roleRow) return res.status(404).json({ error: `Role '${roleName}' not found.` });

    // SAFE-V18-01: last-admin protection. Only engages for the admin role when the
    // target currently holds it. Bootstrap admin is exempt and never counted.
    if (roleName === "admin") {
      const bootstrapUsername = (process.env.APP_ADMIN_USERNAME || "admin").toLowerCase();
      const holdsAdmin = db.prepare(
        "SELECT 1 FROM user_roles WHERE username = lower(?) AND role_id = ?"
      ).get(target, roleRow.id);
      if (holdsAdmin) {
        const remaining = (db.prepare(
          "SELECT COUNT(*) AS cnt FROM user_roles WHERE role_id = ? AND username != lower(?)"
        ).get(roleRow.id, bootstrapUsername) as { cnt: number }).cnt;
        // remaining counts non-bootstrap admin holders INCLUDING the target. If <= 1,
        // the target is the last one; deleting it would leave zero non-bootstrap admins.
        if (remaining <= 1) {
          return res.status(400).json({
            error: "Cannot revoke: this is the last admin. At least one non-bootstrap user must hold the admin role.",
          });
        }
      }
    }

    // Capture the target's ASSIGNED role names before DELETE.
    const actor = (req as AuthedRequest).user!.creds.username;
    const beforeRoles = (db.prepare(
      "SELECT r.name FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.username = lower(?)"
    ).all(target) as Array<{ name: string }>).map((r) => r.name);
    db.prepare("DELETE FROM user_roles WHERE username = lower(?) AND role_id = ?").run(target, roleRow.id);
    // Capture after state.
    const afterRoles = (db.prepare(
      "SELECT r.name FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.username = lower(?)"
    ).all(target) as Array<{ name: string }>).map((r) => r.name);
    emitRbacAudit(db, {
      actor,
      action: "role_revoked",
      target,
      before_json: JSON.stringify(beforeRoles),
      after_json: JSON.stringify(afterRoles),
    });
    return res.json({ ok: true, username: target, roleName });
  });

  // GET /api/roles — list all roles with their permissions
  app.get("/api/roles", ...requirePermission(PERMISSIONS.ROLES_VIEW), (_req, res) => {
    const roleRows = db.prepare("SELECT id, name, description, built_in FROM roles ORDER BY name").all() as Array<{
      id: number; name: string; description: string; built_in: number;
    }>;
    const roles = roleRows.map((role) => {
      const perms = db.prepare(
        "SELECT permission FROM role_permissions WHERE role_id = ? ORDER BY permission"
      ).all(role.id) as Array<{ permission: string }>;
      const { cnt } = db.prepare(
        "SELECT COUNT(*) AS cnt FROM user_roles WHERE role_id = ?"
      ).get(role.id) as { cnt: number };
      return {
        id: role.id,
        name: role.name,
        description: role.description,
        built_in: Boolean(role.built_in),
        permissions: perms.map((p) => p.permission),
        holders_count: cnt,
      };
    });
    return res.json({ roles });
  });

  // POST /api/roles — create a custom role
  app.post("/api/roles", ...requirePermission(PERMISSIONS.ROLES_CREATE_CUSTOM), (req, res) => {
    const { name, description, permissions: perms } = req.body as {
      name?: string; description?: string; permissions?: string[];
    };
    if (!name) return res.status(400).json({ error: "name is required." });
    if (!Array.isArray(perms)) return res.status(400).json({ error: "permissions array is required." });
    // ROLES-V18-03: slug validation — lowercase letters, digits, underscores only.
    if (!/^[a-z0-9_]+$/.test(name)) {
      return res.status(400).json({ error: "Role name must be a lowercase slug (letters, digits, underscore)." });
    }
    // ROLES-V18-03: reserved built-in name check.
    if (BUILTIN_ROLES.includes(name as (typeof BUILTIN_ROLES)[number])) {
      return res.status(400).json({ error: `'${name}' is a reserved built-in role name.` });
    }
    // 409 if name already exists (case-insensitive)
    const existing = db.prepare("SELECT id FROM roles WHERE lower(name) = lower(?)").get(name);
    if (existing) return res.status(409).json({ error: `Role '${name}' already exists.` });
    const result = db.prepare(
      "INSERT INTO roles (name, description, built_in) VALUES (?, ?, 0)"
    ).run(name, description ?? "");
    const roleId = result.lastInsertRowid as number;
    // Insert permissions
    const insertPerm = db.prepare("INSERT OR IGNORE INTO role_permissions (role_id, permission) VALUES (?, ?)");
    for (const perm of perms) {
      insertPerm.run(roleId, perm);
    }
    const newRole = {
      id: roleId,
      name,
      description: description ?? "",
      built_in: false,
      permissions: perms,
    };
    emitRbacAudit(db, {
      actor: (req as AuthedRequest).user!.creds.username,
      action: "role_created",
      target: name,
      before_json: null,
      after_json: JSON.stringify(perms),
    });
    return res.status(201).json({ role: newRole });
  });

  // PUT /api/roles/:id/permissions — replace a role's permission set
  app.put("/api/roles/:id/permissions", ...requirePermission(PERMISSIONS.ROLES_MANAGE_PERMISSIONS), (req, res) => {
    const roleId = Number(req.params.id);
    if (!Number.isFinite(roleId)) return res.status(400).json({ error: "id must be numeric." });
    const roleRow = db.prepare("SELECT id, name FROM roles WHERE id = ?").get(roleId) as { id: number; name: string } | undefined;
    if (!roleRow) return res.status(404).json({ error: "Role not found." });
    const { permissions: newPerms } = req.body as { permissions?: string[] };
    if (!Array.isArray(newPerms)) return res.status(400).json({ error: "permissions array is required." });
    // Validate each permission string against the catalog
    const validPerms = new Set(Object.values(PERMISSIONS));
    const invalid = newPerms.filter((p) => !validPerms.has(p as typeof PERMISSIONS[keyof typeof PERMISSIONS]));
    if (invalid.length > 0) {
      return res.status(400).json({ error: `Unknown permissions: ${invalid.join(", ")}` });
    }
    // SAFE-V18-02 Guard 2: only admins can modify the admin role's permission set.
    const actor = (req as AuthedRequest).user!.creds.username;
    const callerIsAdmin = getEffectiveRoles(actor).includes("admin");
    if (!callerIsAdmin && roleRow.name === "admin") {
      return res.status(403).json({ error: "Only admins can modify the admin role." });
    }
    // SAFE-V18-02 Guard 3: caller cannot grant permissions they do not hold.
    if (!callerIsAdmin) {
      const callerPerms = getEffectivePermissions(actor);
      const unheld = newPerms.filter((p) => !callerPerms.has(p as Permission));
      if (unheld.length > 0) {
        return res.status(403).json({ error: `Cannot grant permissions you do not hold: ${unheld.join(", ")}` });
      }
    }
    // Capture before_json BEFORE the DELETE (plan requirement: before captured before mutation).
    const beforePerms = (db.prepare(
      "SELECT permission FROM role_permissions WHERE role_id = ? ORDER BY permission"
    ).all(roleId) as Array<{ permission: string }>).map((r) => r.permission);
    // Replace: DELETE existing then INSERT new set
    db.prepare("DELETE FROM role_permissions WHERE role_id = ?").run(roleId);
    const insertPerm = db.prepare("INSERT OR IGNORE INTO role_permissions (role_id, permission) VALUES (?, ?)");
    for (const perm of newPerms) {
      insertPerm.run(roleId, perm);
    }
    emitRbacAudit(db, {
      actor,
      action: "mappings_updated",
      target: roleRow.name,
      before_json: JSON.stringify(beforePerms),
      after_json: JSON.stringify(newPerms),
    });
    return res.json({ ok: true, roleId, permissions: newPerms });
  });

  // DELETE /api/roles/:id — delete a custom role
  app.delete("/api/roles/:id", ...requirePermission(PERMISSIONS.ROLES_DELETE_CUSTOM), (req, res) => {
    const roleId = Number(req.params.id);
    if (!Number.isFinite(roleId)) return res.status(400).json({ error: "id must be numeric." });
    const roleRow = db.prepare("SELECT id, name, built_in FROM roles WHERE id = ?").get(roleId) as { id: number; name: string; built_in: number } | undefined;
    if (!roleRow) return res.status(404).json({ error: "Role not found." });
    // Block deletion of built-in roles (400) — fires BEFORE the holder check.
    if (roleRow.built_in) return res.status(400).json({ error: "Cannot delete a built-in role." });
    // ROLES-V18-04: block deletion of a role that still has active holders (409).
    const holders = (db.prepare("SELECT COUNT(*) AS cnt FROM user_roles WHERE role_id = ?").get(roleId) as { cnt: number }).cnt;
    if (holders > 0) {
      return res.status(409).json({ error: `Cannot delete: ${holders} user(s) currently hold this role.` });
    }
    // Capture before_json (role's permissions) BEFORE the DELETE.
    const beforePerms = (db.prepare(
      "SELECT permission FROM role_permissions WHERE role_id = ? ORDER BY permission"
    ).all(roleId) as Array<{ permission: string }>).map((r) => r.permission);
    const roleName = roleRow.name;
    const actor = (req as AuthedRequest).user!.creds.username;
    db.prepare("DELETE FROM roles WHERE id = ?").run(roleId);
    emitRbacAudit(db, {
      actor,
      action: "role_deleted",
      target: roleName,
      before_json: JSON.stringify(beforePerms),
      after_json: null,
    });
    return res.json({ ok: true, roleId });
  });

  // Global error-handling middleware — translates typed Kinetica errors to user-visible responses.
  // Must be mounted before the 404 handler (the phase context §"Backend global error middleware" → "Mount location").
  // 4-arg signature is Express's contract for error middleware.
  app.use(errorMiddleware);

  app.use((req, res) => {
    res.status(404).json({ error: "Not found", path: req.path });
  });

  return app;
};

/**
 * Global Express error-handling middleware.
 *
 * Translates Phase 2's typed Kinetica errors into the user-visible HTTP responses
 * Phase 3 promises (UX-01/02/03). Exported so tests can mount it standalone.
 *
 * Translation rules (the phase context §"Backend global error middleware"):
 *   - KineticaAuthError       → 401 + { error, code: "REAUTH_REQUIRED" } + clearSessionCookie
 *   - KineticaPermissionError → 403 + { error }  (NO code field)
 *   - KineticaUpstreamError   → 502 + { error }  (NO code field)
 *   - body-parser JSON parse failure  → 400 + { error, code } (v1.24 Phase 120, see below)
 *   - body-parser payload-too-large   → 413 + { error, code } (v1.24 Phase 120, see below)
 *   - Anything else           → 500 + generic error message + console.error
 *
 * NOTE: The middleware does NOT call deleteSession — orphaned rows are GC'd by the
 * Phase 1 sweep within 1 hour. (the phase context §"401-REAUTH cookie clearing" para 3.)
 */
export const errorMiddleware = (
  err: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction
): void => {
  if (err instanceof ColumnGuardError) {
    res.status(400).json(err.toBody());
    return;
  }
  if (err instanceof KineticaAuthError) {
    clearSessionCookie(res);
    res.status(401).json({ error: err.message, code: "REAUTH_REQUIRED" });
    return;
  }
  if (err instanceof KineticaPermissionError) {
    res.status(403).json({ error: err.message });
    return;
  }
  if (err instanceof KineticaUpstreamError) {
    res.status(502).json({ error: err.message });
    return;
  }
  // v1.24 Phase 120 (DXIM-V124-11): body-parser failures. The global 1 MB JSON body-size limit
  // (see createApp() near the top of this file) is enforced BEFORE routing, so a route's own
  // validation never sees these two cases. Without these branches both surface as a bare
  // 500 "Internal server error", which is the opposite of the clear rejection message
  // DXIM-V124-11 requires for a truncated or oversized dashboard-import file.
  const bodyErrType = (err as { type?: unknown } | null)?.type;
  if (bodyErrType === "entity.parse.failed") {
    res.status(400).json({
      error: "Request body is not valid JSON. If this is a dashboard export file, it may be truncated or hand-edited.",
      code: "MALFORMED_JSON",
    });
    return;
  }
  if (bodyErrType === "entity.too.large") {
    res.status(413).json({
      error: "Request body exceeds the 1 MB limit. A dashboard export of this size is unexpected — check the file.",
      code: "PAYLOAD_TOO_LARGE",
    });
    return;
  }
  // Defensive: non-typed error — should not happen once routes are stripped (Plan 03-02).
  console.error(err);
  res.status(500).json({ error: "Internal server error" });
};

if (process.env.NODE_ENV !== "test") {
  // Async IIFE — the bootstrap regex test (tests/bootstrap.spec.ts) verifies that this
  // gate body contains BOTH app.listen AND startSessionSweep() (plus the Phase 130 boot reconcile before listen, startExportSweep() after, and the Phase 135 AI audit sweep and Phase 142 generated sweep last). All live inside the IIFE
  // body which is itself inside the gate's brace block, so the regex matches.
  void (async () => {
    try {
      const port = process.env.PORT || 4000;
      const app = await createApp();
      // Phase 130 D-05/D-07: reconcile export jobs/files ONCE, before accepting traffic. Never inside createApp():
      // every route spec and the routes smoke call createApp() while their own exports may be in flight.
      reconcileExportsOnBoot();
      // Phase 139 D-16: drop AI session views left by the previous process (as their users, via stored sessions); the rest fall back to the TTL. Bounded, never throws.
      await sweepAiViewsOnBoot({ timeoutMs: 10000 });
      // Phase 142 D-03a: delete generated dashboards nobody kept (views were just swept). Runs even when AI is off. Never throws.
      await sweepGeneratedOnBoot({ timeoutMs: 10000 });
      app.listen(port, () => {
        console.log(`Kinetica BI backend running on http://localhost:${port}`);
      });
      // Kick off the GC sweep AFTER listen so any startup error in sessionStore
      // surfaces before we accept traffic. .unref() inside startSessionSweep keeps
      // test processes able to exit cleanly.
      startSessionSweep();
      // Phase 130 D-04: export expiry sweep (first pass immediately, then every 5 min, .unref()'d).
      startExportSweep();
      // Phase 135 D-10: AI audit retention sweep — runs even when AI is disabled (rows outlive a config change).
      startAiAuditSweep();
      // Phase 142 D-03a: hourly AI_GENERATED_TTL_HOURS sweep (.unref()'d).
      startGeneratedSweep();
    } catch (err) {
      console.error(
        JSON.stringify({
          ts: new Date().toISOString(),
          level: "error",
          event: "boot_failed",
          message: err instanceof Error ? err.message : String(err),
          stack: err instanceof Error ? err.stack : undefined,
        })
      );
      process.exit(1);
    }
  })();
}
