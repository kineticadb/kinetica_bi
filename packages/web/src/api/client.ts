import { normalizeExportLimits, type ExportLimits } from "../lib/exportLimits";
import type { ActiveFilter } from "../store/filterStore";
import type { BoundaryShapeRef } from "../store/spatialFilterStore";
import type { SpatialTarget } from "../lib/spatialTargets";
import { useToastStore } from "../store/toast";
import type { FormatSpec } from "../lib/columnFormatter";
import { comboShortHash } from "../lib/stableComboHash";
import type { ExportJobStatus } from "../lib/exportFormat";
import type {
  RadiusCircle,
  CorridorLine,
  LonLatBounds,
  GeocoderSettings,
  GeocoderSettingsInput,
  GeocoderTestResult,
  GeocodeStatus,
  GeocodeSearchRequest,
  GeocodeResponse,
} from "@kinetica-bi/shared";
import type { ViewerAiMode, AskRequest, AiDvSpec, AiDvMaterializeRequest, AiDvMaterializeResponse, AiDvDropRequest, AiKeepRequest, AiKeepResponse, AiOp } from "@kinetica-bi/shared";
import {
  DASHBOARD_VERSION_HEADER,
  DASHBOARD_VERSION_READ_HEADER,
  parseVersionWriteHeader,
  parseVersionReadHeader,
  AI_KEEP_ERROR_CODES,
  KEEP_CONFLICT_MESSAGE,
  KEEP_FAILED_MESSAGE,
} from "@kinetica-bi/shared";
import { useDashboardVersionStore } from "../store/dashboardVersionStore";

export const API_BASE = import.meta.env.VITE_API_URL ?? "http://localhost:4000";

/**
 * Resolve a server-relative asset path (e.g. the branding logo URL) against API_BASE.
 * The server returns relative paths like "/api/branding/logo?v=…"; an <img src> / favicon
 * resolves those against the PAGE origin (Vite :5173 in dev), which has no /api proxy and
 * serves index.html → broken image. Prefixing with API_BASE makes the asset load from the
 * actual API origin in dev (cross-origin :4000) and stays correct in prod (same-origin →
 * API_BASE is "" or the API host). Already-absolute URLs pass through unchanged.
 */
export const toAbsoluteAssetUrl = (u: string | null | undefined): string | null =>
  !u ? null : /^https?:\/\//.test(u) ? u : `${API_BASE}${u}`;

export const UNAUTHORIZED_EVENT = "kbi:unauthorized";
// Phase 131: the export dialog asks App to show the Exports page (cross-tree signal, same pattern as UNAUTHORIZED_EVENT).
export const NAVIGATE_EXPORTS_EVENT = "kbi:navigate-exports";
export const PERMISSION_DENIED_EVENT = "kbi:permission-denied";

// Module-level debounce timer for PERMISSION_DENIED_EVENT dispatch.
// N parallel 403/PERMISSION_DENIED responses collapse into a single /me re-fetch.
let permissionDeniedRefetchTimer: ReturnType<typeof setTimeout> | null = null;

// --- Client-side error classes ---

export class ReauthRequiredError extends Error {
  readonly status = 401 as const;
  constructor(message: string) {
    super(message);
    this.name = "ReauthRequiredError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class PermissionError extends Error {
  readonly status = 403 as const;
  constructor(message: string) {
    super(message);
    this.name = "PermissionError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class UpstreamError extends Error {
  readonly status = 502 as const;
  constructor(message: string) {
    super(message);
    this.name = "UpstreamError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

// --- Network layer ---

// 141 D-07/D-17: every response may carry the dashboard version (own writes before->after, list reads).
// Tolerates mocked responses with no headers / no `get`.
function captureVersionHeaders(r: Response): void {
  if (typeof (r as { headers?: { get?: unknown } })?.headers?.get !== "function") return;
  const w = parseVersionWriteHeader(r.headers.get(DASHBOARD_VERSION_HEADER));
  if (w) useDashboardVersionStore.getState().noteWrite(w.dashboardId, w.before, w.after);
  const rd = parseVersionReadHeader(r.headers.get(DASHBOARD_VERSION_READ_HEADER));
  if (rd) useDashboardVersionStore.getState().noteRead(rd.dashboardId, rd.list, rd.version);
}

const apiFetch: typeof fetch = async (input, init) => {
  const response = await fetch(input, { ...init, credentials: "include" });
  captureVersionHeaders(response);
  if (response.status === 401 && typeof window !== "undefined") {
    // Body-peek for code: "REAUTH_REQUIRED". Clone so the original response stream
    // remains consumable by the caller. Failure to parse → fall back to no-dispatch
    // (defensive — future 401 reasons should NOT logout the user unless the server
    // explicitly says REAUTH_REQUIRED).
    let shouldDispatch = false;
    try {
      const peek = await response.clone().json();
      if (peek && typeof peek === "object" && (peek as { code?: string }).code === "REAUTH_REQUIRED") {
        shouldDispatch = true;
      }
    } catch {
      // body wasn't JSON or already consumed — do not dispatch
    }
    if (shouldDispatch) {
      window.dispatchEvent(new CustomEvent(UNAUTHORIZED_EVENT));
    }
  }
  if (response.status === 403 && typeof window !== "undefined") {
    try {
      const peek = await response.clone().json();
      if (peek && typeof peek === "object" && (peek as { code?: string }).code === "PERMISSION_DENIED") {
        const perm = typeof (peek as { permission?: unknown }).permission === "string"
          ? (peek as { permission: string }).permission : "a required permission";
        useToastStore.getState().showToast(`You no longer have permission: ${perm}`, "permission");
        if (permissionDeniedRefetchTimer !== null) clearTimeout(permissionDeniedRefetchTimer);
        permissionDeniedRefetchTimer = setTimeout(() => {
          permissionDeniedRefetchTimer = null;
          window.dispatchEvent(new CustomEvent(PERMISSION_DENIED_EVENT));
        }, 200);
      }
    } catch {
      // body wasn't JSON or already consumed — do not dispatch
    }
  }
  return response;
};

// --- Internal helper to extract error message and throw the right class ---

const throwForStatus = async (response: Response, fallbackMessage: string): Promise<never> => {
  // Try to read { error: string } from JSON body; fall back to text or status code.
  let message = fallbackMessage;
  try {
    const body = await response.clone().json();
    if (body && typeof body === "object" && typeof (body as { error?: unknown }).error === "string") {
      message = (body as { error: string }).error;
    }
  } catch {
    const text = await response.text().catch(() => "");
    if (text) message = `${fallbackMessage}: ${text}`;
  }
  if (response.status === 401) throw new ReauthRequiredError(message);
  if (response.status === 403) throw new PermissionError(message);
  if (response.status === 502) throw new UpstreamError(message);
  // Preserve server-extracted message when present (Phase 34 DV-V16-09 / DV-V16-10).
  // When the body had { error: "..." } JSON, `message` is the server's verbatim string.
  // When the body was text, `message` is "${fallbackMessage}: ${text}" (see catch block above).
  // When neither, `message` is the fallback. This keeps existing 4xx/5xx callers backward-compatible
  // while letting Phase 34's DynamicViewsModal surface verbatim {view}-token errors.
  throw new Error(message);
};

// --- Auth ---

export type AuthUser = { username: string; roles: string[]; permissions: string[] };

// Phase 7 (UX-08 / OIDC-01): runtime auth-mode discovery — used by store/auth.ts bootstrap()
// and by LoginPage.tsx for the OIDC SSO branch.
export type AuthMode = "password" | "oidc";
export type AuthConfig = { authMode: AuthMode };

// IMPORTANT: raw fetch (NOT apiFetch). The endpoint is unauthenticated and must NOT
// trigger UNAUTHORIZED_EVENT if it 401s or fails. Caller (bootstrap) wraps in try/catch.
export const fetchAuthConfig = async (): Promise<AuthConfig> => {
  const response = await fetch(`${API_BASE}/api/auth/config`, { credentials: "include" });
  if (!response.ok) throw new Error(`Failed to load auth config: ${response.status}`);
  return response.json() as Promise<AuthConfig>;
};

// Phase 82 (BRANDFND-03): branding types + unauthenticated GET /api/branding fetch.
// The login page needs brand applied BEFORE auth is established, so this must be a
// raw fetch (NOT apiFetch) — apiFetch dispatches UNAUTHORIZED_EVENT on 401 which would
// log the user out. Caller (brandStore.bootstrap) wraps in try/catch, falls back silently.
export type BrandConfigPayload = {
  primaryColor?: string | null;      accent2Color?: string | null;
  bgColor?: string | null;           panelColor?: string | null;
  textColor?: string | null;         mutedColor?: string | null;
  borderColor?: string | null;       dangerColor?: string | null;
  lightPrimaryColor?: string | null; lightAccent2Color?: string | null;
  lightBgColor?: string | null;      lightPanelColor?: string | null;
  lightTextColor?: string | null;    lightMutedColor?: string | null;
  lightBorderColor?: string | null;  lightDangerColor?: string | null;
  fontFamily?: string | null;        fontUrl?: string | null;
  appName?: string | null;           customCss?: string | null; // sanitized server-side
  // Display font (Phase 83 — BRANDUI-03)
  displayFontFamily?: string | null;  // maps to --font-display
  displayFontUrl?: string | null;     // optional link tag for display font
  // Accent text (Phase 83 — closes WCAG Pitfall 4; needed for --accent-text WCAG check)
  accentTextColor?: string | null;       // maps to --accent-text (dark mode)
  lightAccentTextColor?: string | null;  // maps to --accent-text (light mode)
  // Feel levers (Phase 83 — BRANDUI-04)
  densityPreset?: "compact" | "comfortable" | "spacious" | null;
  radiusPreset?: "sharp" | "default" | "round" | null;
  glowEnabled?: boolean | null;
  typeScaleBase?: number | null;
  motionSpeed?: "none" | "reduced" | "default" | "fast" | null;
};
export type BrandingResponse = {
  config: BrandConfigPayload;
  logoUrl: string | null;   // "/api/branding/logo?v=<ts>" relative URL, or null
  logoDarkUrl: string | null; // dark-mode logo override (BRANDUI-06), or null
  faviconUrl: string | null;  // dedicated favicon (BRANDUI-07), or null
  updatedAt: string | null;
};

// PUT /api/branding — persist brand config (authenticated, branding:manage)
export type BrandingPutResponse = {
  config: BrandConfigPayload;
  updatedAt: string;
};
export const updateBrandConfig = async (
  config: BrandConfigPayload
): Promise<BrandingPutResponse> => {
  const response = await apiFetch(`${API_BASE}/api/branding`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ config }),
  });
  if (!response.ok) await throwForStatus(response, "Failed to save brand config");
  return response.json() as Promise<BrandingPutResponse>;
};

// Phase 162 (ADDR-V24-05): address search (geocoder) settings — settings:manage only.
// GET /api/settings/geocoder
export const fetchGeocoderSettings = async (): Promise<GeocoderSettings> => {
  const response = await apiFetch(`${API_BASE}/api/settings/geocoder`);
  if (!response.ok) await throwForStatus(response, "Failed to load address search settings");
  return response.json() as Promise<GeocoderSettings>;
};

// PUT /api/settings/geocoder — 400 throws Error(server validation message)
export const saveGeocoderSettings = async (input: GeocoderSettingsInput): Promise<GeocoderSettings> => {
  const response = await apiFetch(`${API_BASE}/api/settings/geocoder`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!response.ok) await throwForStatus(response, "Failed to save address search settings");
  return response.json() as Promise<GeocoderSettings>;
};

// POST /api/settings/geocoder/test — tests the UNSAVED values, saves nothing; 400 throws Error(message)
export const testGeocoderSettings = async (input: GeocoderSettingsInput): Promise<GeocoderTestResult> => {
  const response = await apiFetch(`${API_BASE}/api/settings/geocoder/test`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!response.ok) await throwForStatus(response, "Failed to test address search settings");
  return response.json() as Promise<GeocoderTestResult>;
};

// Phase 162 (ADDR-V24-02): map address search, always through the app server.
/** Non-2xx from POST /api/geocode/search; `code` is the server's GEOCODE_* code when present. */
export class GeocodeRequestError extends Error {
  constructor(
    message: string,
    public status: number,
    public code?: string,
  ) {
    super(message);
    this.name = "GeocodeRequestError";
  }
}

// GET /api/geocode/status — any signed-in user; never carries the provider URL.
export const fetchGeocodeStatus = async (): Promise<GeocodeStatus> => {
  const response = await apiFetch(`${API_BASE}/api/geocode/status`);
  if (!response.ok) await throwForStatus(response, "Failed to load address search status");
  return response.json() as Promise<GeocodeStatus>;
};

// POST /api/geocode/search — the search text travels in the body, never the URL.
export const geocodeSearch = async (
  req: GeocodeSearchRequest,
  signal?: AbortSignal,
): Promise<GeocodeResponse> => {
  const response = await apiFetch(`${API_BASE}/api/geocode/search`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(req),
    signal,
  });
  if (!response.ok) {
    let message = "Address search failed";
    let code: string | undefined;
    try {
      const body = (await response.json()) as { error?: unknown; code?: unknown };
      if (typeof body?.error === "string") message = body.error;
      if (typeof body?.code === "string") code = body.code;
    } catch {
      /* non-JSON body: keep the generic message */
    }
    throw new GeocodeRequestError(message, response.status, code);
  }
  return response.json() as Promise<GeocodeResponse>;
};

// POST /api/branding/logo — upload logo variant (authenticated, branding:manage)
// variant: 'primary' (default) | 'dark' (BRANDUI-06)
export type LogoUploadResponse = {
  logoUrl?: string;       // for variant 'primary'
  logoDarkUrl?: string;   // for variant 'dark'
  faviconUrl?: string;    // for variant 'favicon'
};
export const uploadBrandLogo = async (
  file: File,
  variant: "primary" | "dark" | "favicon" = "primary"
): Promise<LogoUploadResponse> => {
  const form = new FormData();
  form.append("logo", file);
  if (variant !== "primary") form.append("variant", variant);
  const response = await apiFetch(`${API_BASE}/api/branding/logo`, {
    method: "POST",
    body: form,
    // No Content-Type header — let browser set the multipart boundary
  });
  if (!response.ok) await throwForStatus(response, "Failed to upload logo");
  const data = (await response.json()) as LogoUploadResponse;
  // Normalize to absolute so the <img>/favicon load from the API origin, not the page origin.
  return {
    logoUrl: toAbsoluteAssetUrl(data.logoUrl) ?? undefined,
    logoDarkUrl: toAbsoluteAssetUrl(data.logoDarkUrl) ?? undefined,
    faviconUrl: toAbsoluteAssetUrl(data.faviconUrl) ?? undefined,
  };
};

// DELETE /api/branding/logo — remove the stored primary (or ?variant=dark|favicon) logo.
// Used by Reset-to-default. Authenticated, branding:manage.
export const deleteBrandLogo = async (variant: "primary" | "dark" | "favicon" = "primary"): Promise<void> => {
  const q = variant === "primary" ? "" : `?variant=${variant}`;
  const response = await apiFetch(`${API_BASE}/api/branding/logo${q}`, { method: "DELETE" });
  if (!response.ok) await throwForStatus(response, "Failed to remove logo");
};

// IMPORTANT: raw fetch (NOT apiFetch). Unauthenticated — the login page must render
// branded before auth, so a 401/failure must NOT trigger UNAUTHORIZED_EVENT/logout.
// Caller (brandStore.bootstrap) wraps in try/catch and silently falls back to defaults.
export const fetchBranding = async (): Promise<BrandingResponse> => {
  const response = await fetch(`${API_BASE}/api/branding`, { credentials: "include" });
  if (!response.ok) throw new Error(`Failed to load branding: ${response.status}`);
  const data = (await response.json()) as BrandingResponse;
  // Normalize logo URLs to absolute so they load from the API origin (see toAbsoluteAssetUrl).
  return {
    ...data,
    logoUrl: toAbsoluteAssetUrl(data.logoUrl),
    logoDarkUrl: toAbsoluteAssetUrl(data.logoDarkUrl),
    faviconUrl: toAbsoluteAssetUrl(data.faviconUrl),
  };
};

// Phase 7 (UX-08): /me now returns authMode alongside user. Expanded MeResponse type.
// Phase 74 (SETTINGS-V115-03): /api/me also returns the keep-alive lead-time
// (default 1) for the Phase 78 TTL keep-alive to consume.
// Phase 90 (COMBO-V118-03): /api/me returns the per-table combination ceiling (default 10).
// Phase 94 (FSCOPE-V118-03): /api/me returns the dv filter-scope disable flag (default false = enabled).
// Phase 102 (BARGRP-V119-03): /api/me returns the deploy-time bar group-by series cap (default 12).
// Phase 127 (EXPRT-V126-01, D-07): admin in-browser CSV ceiling (default 100000).
export type MeResponse = { user: AuthUser; authMode: AuthMode; ttlKeepaliveLeadMinutes: number; maxCombinationViewsPerTable: number; dvFilterScopeDisabled: boolean; maxBarGroupBySeriesCap: number; csvInBrowserMaxRows: number; maxRowsPerQuery: number;
  // Phase 130 (EXPRT-V126-15, D-18): admin export caps (unset = null; default concurrency 2).
  exportLimits: ExportLimits;
  // Phase 143 (AIMCP-V20-04): the Claude Desktop connector routes are on (MCP_ENABLED); shows "Connect Claude Desktop".
  mcpEnabled: boolean };

export const login = async (username: string, password: string): Promise<AuthUser> => {
  const response = await apiFetch(`${API_BASE}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password })
  });
  const json = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(json?.error || `Login failed: ${response.status}`);
  }
  const u = json.user ?? {};
  // Post-48 gap fix: coalesce roles/permissions so hasPermission never sees undefined.
  return { username: u.username, roles: u.roles ?? [], permissions: u.permissions ?? [] } as AuthUser;
};

export const logout = async (): Promise<void> => {
  await apiFetch(`${API_BASE}/api/auth/logout`, { method: "POST" });
};

export const fetchMe = async (): Promise<MeResponse | null> => {
  // Intentionally uses raw fetch (not apiFetch) — treats 401 as "not authenticated",
  // not as a session expiry. DO NOT migrate to throwForStatus.
  const response = await fetch(`${API_BASE}/api/auth/me`, { credentials: "include" });
  if (response.status === 401) return null;
  if (!response.ok) throw new Error(`Failed to load session: ${response.status}`);
  const json = await response.json();
  return {
    user: {
      username: json.user.username,
      roles: json.user.roles ?? [],
      permissions: json.user.permissions ?? [],
    },
    authMode: json.authMode as AuthMode,
    // Coalesce to 1 defensively — an older server build that omits the field never yields undefined.
    // Mirrors the roles/permissions `?? []` coalescing already in this function.
    ttlKeepaliveLeadMinutes: typeof json.ttlKeepaliveLeadMinutes === "number" ? json.ttlKeepaliveLeadMinutes : 1,
    // Phase 90 (COMBO-V118-03): coalesce to 10 — an older server build that omits the field must never yield undefined.
    maxCombinationViewsPerTable: typeof json.maxCombinationViewsPerTable === "number" ? json.maxCombinationViewsPerTable : 10,
    // Phase 94 (FSCOPE-V118-03): === true (not truthy) — an older server omitting the field defaults to false (enabled).
    dvFilterScopeDisabled: json.dvFilterScopeDisabled === true,
    // Phase 102 (BARGRP-V119-03): coalesce to 12 — an older server build that omits the field must never yield undefined.
    maxBarGroupBySeriesCap: typeof json.maxBarGroupBySeriesCap === "number" ? json.maxBarGroupBySeriesCap : 12,
    // Phase 127 (D-07): coalesce to 100000 — an older server build that omits the field must never yield undefined.
    csvInBrowserMaxRows: typeof json.csvInBrowserMaxRows === "number" ? json.csvInBrowserMaxRows : 100000,
    // Phase 127 (D-12): coalesce to 20000 (server KINETICA_MAX_ROWS_PER_QUERY default) for an older server build.
    maxRowsPerQuery: typeof json.maxRowsPerQuery === "number" ? json.maxRowsPerQuery : 20000,
    // Phase 130 (D-18): normalised — an older server omitting the field yields the defaults, never undefined.
    exportLimits: normalizeExportLimits(json.exportLimits),
    // Phase 143: === true — an older server omitting the field never offers the connector.
    mcpEnabled: json.mcpEnabled === true,
  };
};

export const runSql = async <T = unknown>(
  sql: string,
  options?: Record<string, unknown>,
  signal?: AbortSignal // Phase 9 FILT-02: additive — AbortController wiring in AggregatedWidgetRenderer
): Promise<T> => {
  const response = await apiFetch(`${API_BASE}/api/sql`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sql, options }),
    signal
  });

  if (!response.ok) {
    await throwForStatus(response, "SQL request failed");
  }

  return response.json() as Promise<T>;
};

export const apiHealth = async () => {
  const response = await apiFetch(`${API_BASE}/api/health`);
  return response.json();
};

export type DashboardDto = {
  id: number;
  name: string;
  description?: string;
  // v1.20 Phase 106 (FSET-V120-02/03): per-dashboard filter display mode, mirrored from
  // the server Dashboard DTO. Always concrete on the wire (server coalesces NULL -> 'topbar').
  filter_display_mode: "topbar" | "panel";
  created_at: string;
  updated_at: string;
  // v2.0 Phase 142 (D-03/D-04): true while a generated dashboard has never been kept.
  generated_pending?: boolean;
  viewer_ai?: ViewerAiMode; // 152: absent = Session only (optional so existing fixtures stay valid)
};

export const createDashboard = async (input: Pick<DashboardDto, "name"> & Partial<Pick<DashboardDto, "description">>): Promise<DashboardDto> => {
  const response = await apiFetch(`${API_BASE}/api/dashboards`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input)
  });
  if (!response.ok) {
    await throwForStatus(response, "Failed to create dashboard");
  }
  return response.json() as Promise<DashboardDto>;
};

export const updateDashboard = async (id: number, attrs: Partial<Pick<DashboardDto, "name" | "description" | "filter_display_mode" | "viewer_ai">>): Promise<DashboardDto> => {
  const response = await apiFetch(`${API_BASE}/api/dashboards/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(attrs)
  });
  if (!response.ok) {
    await throwForStatus(response, "Failed to update dashboard");
  }
  return response.json() as Promise<DashboardDto>;
};

export const deleteDashboard = async (id: number): Promise<void> => {
  const response = await apiFetch(`${API_BASE}/api/dashboards/${id}`, { method: "DELETE" });
  if (!response.ok && response.status !== 204) {
    await throwForStatus(response, "Failed to delete dashboard");
  }
};

export type GenerateDashboardResult =
  | { ok: true; dashboard: DashboardDto }
  | { ok: false; kind: "pending"; existing: { id: number; name: string }; message: string }
  | { ok: false; kind: "error"; message: string };
export const GENERATE_FAILED_MESSAGE = "Couldn't generate the dashboard. Try again.";

/** 142 (D-01/D-06): never throws, never retries (a retry could create two dashboards). */
// 154: one table sends tableId (unchanged), several send tableIds; the server refuses 5+, duplicates and unreadable tables by name
export const generateDashboard = async (input: { name: string; description?: string; tableId?: number; tableIds?: number[] }): Promise<GenerateDashboardResult> => {
  try {
    const r = await apiFetch(`${API_BASE}/api/dashboards/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input)
    });
    if (r.ok) return { ok: true, dashboard: (await r.json()) as DashboardDto };
    let j: { error?: unknown; code?: unknown; dashboard?: { id?: unknown; name?: unknown } } = {};
    try {
      j = (await r.json()) ?? {};
    } catch {
      j = {};
    }
    if (r.status === 409 && j.code === "AI_GENERATE_PENDING" && j.dashboard && typeof j.dashboard.id === "number") {
      return {
        ok: false,
        kind: "pending",
        existing: { id: j.dashboard.id, name: String(j.dashboard.name ?? "") },
        message: typeof j.error === "string" && j.error ? j.error : "You already have a generated dashboard that isn't kept yet."
      };
    }
    return { ok: false, kind: "error", message: typeof j.error === "string" && j.error ? j.error : GENERATE_FAILED_MESSAGE };
  } catch {
    return { ok: false, kind: "error", message: GENERATE_FAILED_MESSAGE };
  }
};

export const discardGeneratedDashboard = async (id: number): Promise<void> => {
  const response = await apiFetch(`${API_BASE}/api/dashboards/${id}/discard-generated`, { method: "POST" });
  if (!response.ok && response.status !== 204) {
    await throwForStatus(response, "Failed to discard the dashboard");
  }
};

export const listDashboardTables = async (dashboardId: number): Promise<TableDto[]> => {
  const response = await apiFetch(`${API_BASE}/api/dashboards/${dashboardId}/tables`);
  if (!response.ok) {
    await throwForStatus(response, "Failed to load dashboard tables");
  }
  const json = await response.json();
  return json.data as TableDto[];
};

export const addDashboardTable = async (dashboardId: number, tableId: number): Promise<TableDto[]> => {
  const response = await apiFetch(`${API_BASE}/api/dashboards/${dashboardId}/tables`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ table_id: tableId })
  });
  if (!response.ok) {
    await throwForStatus(response, "Failed to add table");
  }
  const json = await response.json();
  return json.data as TableDto[];
};

export const removeDashboardTable = async (dashboardId: number, tableId: number): Promise<void> => {
  const response = await apiFetch(`${API_BASE}/api/dashboards/${dashboardId}/tables/${tableId}`, { method: "DELETE" });
  if (!response.ok && response.status !== 204) {
    await throwForStatus(response, "Failed to remove table");
  }
};

export const listDashboards = async (): Promise<DashboardDto[]> => {
  const response = await apiFetch(`${API_BASE}/api/dashboards`);
  if (!response.ok) {
    await throwForStatus(response, "Failed to load dashboards");
  }
  const json = await response.json();
  return json.data as DashboardDto[];
};

// ─── Dashboard Export / Import (Phase 121) ─────────────────────────────────
// v1.24 Phase 121 (DXIM-V124-01/-03/-10): dashboard export download + import upload.
// The server contract is CLOSED (Phases 119/120) — these are thin, faithful mirrors.
export type TableResolutionDto = { oldId: number; newId: number; schema: string; name: string; tableRef: string };
export type MetricResolutionDto = { oldId: number; newId: number; tableId: number; tableRef: string; label: string };
export type MetricConflictDto = MetricResolutionDto & {
  existingExpression: string;
  importedExpression: string;
  /** Operator-facing sentence built at packages/server/src/lib/dashboardImport.ts:443.
   *  It names both expressions and says which one the imported widgets now use. It is the ONLY
   *  signal for a risk the operator explicitly accepted — render it VERBATIM, never as a count. */
  message: string;
};
export type StrippedReferenceDto = { from: string; kind: string; id: number };
export type ImportReportDto = {
  dashboardId: number;
  dashboardName: string;
  widgetsCreated: number;
  layersCreated: number;
  dynamicViewsCreated: number;
  tablesMatched: TableResolutionDto[];
  tablesCreated: TableResolutionDto[];
  metricsMatched: MetricResolutionDto[];
  metricsCreated: MetricResolutionDto[];
  metricConflicts: MetricConflictDto[];
  strippedReferences: StrippedReferenceDto[];
  warnings: string[];
  /** Added by the route on top of ImportReport (index.ts:820) — Tier-2 validation's own
   *  recomputed dangling list, never trusted from the file's self-reported count. */
  preflightDangling: StrippedReferenceDto[];
};

// The server sets the authoritative filename in its attachment response header (see
// dashboardExport.ts exportFileName), but that header is invisible to cross-origin client JS:
// cors() at packages/server/src/index.ts:140-145 sets no `exposedHeaders`, so reading it off
// `response.headers` returns null in dev (SPA :5173 -> API :4000). Deriving the filename
// client-side from data already in DashboardDto is origin-agnostic and needs no server change —
// this is a byte-for-byte mirror of exportFileName's slug rule.
export const exportFileNameForClient = (dashboard: Pick<DashboardDto, "id" | "name">): string => {
  const slug = String(dashboard.name ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "");
  return `dashboard-${dashboard.id}-${slug || "export"}.json`;
};

// GET /api/dashboards/:id/export -> blob -> synthetic <a download> click.
// A `blob:` URL is same-origin to the creating page BY CONSTRUCTION, which is what makes
// `download` honored in BOTH dev (cross-origin API) and behind nginx (same-origin) with one
// code path. A plain `<a href="http://localhost:4000/...">` would have `download` IGNORED
// cross-origin and navigate the SPA away — the exact friction the operator hit in Phase 119.
export const downloadDashboardExport = async (
  dashboard: Pick<DashboardDto, "id" | "name">,
): Promise<void> => {
  const response = await apiFetch(`${API_BASE}/api/dashboards/${dashboard.id}/export`);
  if (!response.ok) await throwForStatus(response, "Failed to export dashboard");
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = exportFileNameForClient(dashboard);
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
};

// POST /api/dashboards/import — plain JSON body (no multer, no multipart — index.ts:809-842).
export const importDashboardFile = async (file: File): Promise<ImportReportDto> => {
  const fileText = await file.text();
  // Parse-and-discard. The SERVER is the single source of truth for what a valid export file looks
  // like (Phase 120's validateImportFile) — duplicating its structural checks here would create a
  // second thing to keep in sync. This parse exists ONLY so a non-JSON file gets an immediate,
  // unambiguous client-side message instead of a round trip to learn the same from MALFORMED_JSON.
  try {
    JSON.parse(fileText);
  } catch {
    throw new Error(`"${file.name}" is not valid JSON. Choose a dashboard export file.`);
  }
  const response = await apiFetch(`${API_BASE}/api/dashboards/import`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    // The file's bytes ARE already valid JSON (the parse above succeeded), so send them as-is.
    // JSON.stringify(JSON.parse(text)) would only burn CPU on a 1 MB-capped payload.
    body: fileText,
  });
  if (!response.ok) await throwForStatus(response, "Failed to import dashboard");
  const json = await response.json();
  return json.data as ImportReportDto;
};

export type TableDto = {
  id: number;
  name: string;
  schema: string;
  description?: string;
  columns: Record<string, string>;
  created_at: string;
  updated_at: string;
};

export const listTables = async (): Promise<TableDto[]> => {
  const response = await apiFetch(`${API_BASE}/api/tables`);
  if (!response.ok) {
    await throwForStatus(response, "Failed to load tables");
  }
  const json = await response.json();
  return json.data as TableDto[];
};

export const getTableById = async (id: number): Promise<TableDto> => {
  const response = await apiFetch(`${API_BASE}/api/tables/${id}`);
  if (!response.ok) {
    await throwForStatus(response, "Failed to load table");
  }
  return response.json() as Promise<TableDto>;
};

export const createTableEntry = async (input: Pick<TableDto, "name" | "schema" | "columns"> & Partial<Pick<TableDto, "description">>): Promise<TableDto> => {
  const response = await apiFetch(`${API_BASE}/api/tables`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input)
  });
  if (!response.ok) {
    await throwForStatus(response, "Failed to create table");
  }
  return response.json() as Promise<TableDto>;
};

export const fetchKineticaSchemas = async (): Promise<string[]> => {
  const response = await apiFetch(`${API_BASE}/api/kinetica/schemas`);
  if (!response.ok) {
    await throwForStatus(response, "Failed to load schemas");
  }
  const json = await response.json();
  return json.data as string[];
};

export const fetchKineticaTables = async (schema: string): Promise<string[]> => {
  const response = await apiFetch(`${API_BASE}/api/kinetica/schemas/${encodeURIComponent(schema)}/tables`);
  if (!response.ok) {
    await throwForStatus(response, "Failed to load tables");
  }
  const json = await response.json();
  return json.data as string[];
};

export const fetchKineticaColumns = async (schema: string, table: string): Promise<Record<string, string>> => {
  const response = await apiFetch(`${API_BASE}/api/kinetica/schemas/${encodeURIComponent(schema)}/tables/${encodeURIComponent(table)}/columns`);
  if (!response.ok) {
    await throwForStatus(response, "Failed to load columns");
  }
  const json = await response.json();
  return json.data as Record<string, string>;
};

// --- Widgets ---

export type WidgetDto = {
  id: number;
  dashboard_id: number;
  title: string;
  type: string;
  position: number;
  config: Record<string, unknown>;
  created_at: string;
  updated_at: string;
};

export const listWidgets = async (dashboardId: number): Promise<WidgetDto[]> => {
  const response = await apiFetch(`${API_BASE}/api/dashboards/${dashboardId}/widgets`);
  if (!response.ok) {
    await throwForStatus(response, "Failed to load widgets");
  }
  const json = await response.json();
  return json.data as WidgetDto[];
};

export const createWidget = async (
  dashboardId: number,
  input: Pick<WidgetDto, "title" | "type"> & Partial<Pick<WidgetDto, "position" | "config">>
): Promise<WidgetDto> => {
  const response = await apiFetch(`${API_BASE}/api/dashboards/${dashboardId}/widgets`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input)
  });
  if (!response.ok) {
    await throwForStatus(response, "Failed to create widget");
  }
  return response.json() as Promise<WidgetDto>;
};

export const updateWidget = async (
  id: number,
  attrs: Partial<Pick<WidgetDto, "title" | "type" | "position" | "config">>
): Promise<WidgetDto> => {
  const response = await apiFetch(`${API_BASE}/api/widgets/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(attrs)
  });
  if (!response.ok) {
    await throwForStatus(response, "Failed to update widget");
  }
  return response.json() as Promise<WidgetDto>;
};

export const deleteWidget = async (id: number): Promise<void> => {
  const response = await apiFetch(`${API_BASE}/api/widgets/${id}`, { method: "DELETE" });
  if (!response.ok && response.status !== 204) {
    await throwForStatus(response, "Failed to delete widget");
  }
};

export const deleteTableEntry = async (id: number): Promise<void> => {
  const response = await apiFetch(`${API_BASE}/api/tables/${id}`, { method: "DELETE" });
  if (!response.ok && response.status !== 204) {
    await throwForStatus(response, "Failed to delete table");
  }
};

// --- Views ---

export type ViewDto = {
  id: number;
  dashboard_id: number;
  table_id: number;
  view_name: string;
  filter_clause: string;
  status: "pending" | "created" | "error";
  error_message?: string;
  created_at: string;
  updated_at: string;
};

export const listViews = async (dashboardId: number): Promise<ViewDto[]> => {
  const response = await apiFetch(`${API_BASE}/api/dashboards/${dashboardId}/views`);
  if (!response.ok) {
    await throwForStatus(response, "Failed to load views");
  }
  const json = await response.json();
  return json.data as ViewDto[];
};

export const createView = async (
  dashboardId: number,
  input: { table_id: number; view_name: string; filter_clause: string }
): Promise<ViewDto> => {
  const response = await apiFetch(`${API_BASE}/api/dashboards/${dashboardId}/views`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input)
  });
  if (!response.ok) {
    await throwForStatus(response, "Failed to create view");
  }
  return response.json() as Promise<ViewDto>;
};

export const updateViewFilter = async (
  id: number,
  filterClause: string
): Promise<ViewDto> => {
  const response = await apiFetch(`${API_BASE}/api/views/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ filter_clause: filterClause })
  });
  if (!response.ok) {
    await throwForStatus(response, "Failed to update view");
  }
  return response.json() as Promise<ViewDto>;
};

export const deleteView = async (id: number): Promise<void> => {
  const response = await apiFetch(`${API_BASE}/api/views/${id}`, { method: "DELETE" });
  if (!response.ok && response.status !== 204) {
    await throwForStatus(response, "Failed to delete view");
  }
};

export const materializeView = async (id: number): Promise<{ view: ViewDto; ddl?: string }> => {
  const response = await apiFetch(`${API_BASE}/api/views/${id}/materialize`, { method: "POST" });
  if (!response.ok) {
    await throwForStatus(response, "Failed to materialize view");
  }
  return response.json() as Promise<{ view: ViewDto; ddl: string }>;
};

export const updateTable = async (id: number, attrs: Partial<Pick<TableDto, "name" | "schema" | "description" | "columns">>): Promise<TableDto> => {
  const response = await apiFetch(`${API_BASE}/api/tables/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(attrs)
  });
  if (!response.ok) {
    await throwForStatus(response, "Failed to update table");
  }
  return response.json() as Promise<TableDto>;
};

// ─── Dashboard Layers (Phase 12) ──────────────────────────────────────────
// CRUD against /api/dashboards/:id/layers — server route in packages/server/src/index.ts (Plan 12-01).
// PATCH /reorder is a SEPARATE endpoint registered BEFORE /:layerId (Express order matters);
// see Phase 12-01 plan for the precedence note.

export type LayerType = "KineticaWms";

export type DashboardLayerDto = {
  id: number;
  dashboard_id: number;
  table_id: number;
  layer_type: LayerType;
  position: number;
  config: Record<string, unknown>;
  // v1.4 Phase 19 (CONFIG-V14-01/02): info popup config columns mirroring the server-side
  // DashboardLayer type. SQLite returns INTEGER as number (0 | 1) and NULL TEXT as JS null.
  // info_columns is the raw JSON-array string ('["lon","lat"]') — Phase 21 popup parses it.
  // info_template is the raw HTML template string — Phase 21 popup renders it directly
  // (no sanitization per locked Key Decision in the project decisions).
  info_enabled: number;
  info_columns: string | null;
  info_template: string | null;
  // v1.6 Phase 35 (DV-V16-13): per-layer dynamic-view binding. Byte-for-byte mirror of
  // the server-side DashboardLayer.dynamic_view_id. NULL when layer is table/filter-view-bound;
  // non-null when bound to a dashboard_dynamic_views.id. Plan 35-02 buildWmsParams + Plan 35-06
  // LayersModal "Data Source" picker consume this field for the LAYERS-swap precedence.
  dynamic_view_id: number | null;
  // v1.7 Phase 38 (SCHEMA-V17-01/02): classbreak + track config JSON columns mirroring
  // the server-side DashboardLayer extension byte-for-byte. Raw JSON strings on the wire;
  // frontend deserializes via lib/cbConfig.ts coalesceCbConfig() at consumer sites (Phase
  // 38-02 wmsUrlBuilder cb_raster branch + Phase 39 form UI). NULL = "not yet configured";
  // legacy widgets render as raster because wmsUrlBuilder coalesces null → EMPTY_CB_CONFIG
  // and gates Lane C emission on isCbConfigConfigured.
  cb_config: string | null;
  track_config: string | null;
  // v1.18 Phase 93 (FSCOPE-V118-02): per-layer filter scope, TOP-LEVEL field threaded like
  // track_config — NEVER read off layer.config. snake_case matches DB column + cb_config /
  // track_config convention. mapDashboardLayer parses the JSON string to an object on read;
  // PATCH route stringifies on write. resolveFilterSet(undefined, ...) = accept-all default.
  filter_scope?: import("../types/filterSelection").FilterSelectionConfig | null;
  created_at: string;
  updated_at: string;
};

// v1.10 Phase 56 (GRANTUI-V110-01/02): Grant DTO mirroring server-side dashboardAccessDb row shape.
// grantee_type discriminator: "user" | "role"; user grantees are lowercased server-side.
export type DashboardGrantDto = {
  grantee_type: "user" | "role";
  grantee: string;
  created_at: string;
};

export const listDashboardLayers = async (dashboardId: number): Promise<DashboardLayerDto[]> => {
  const response = await apiFetch(`${API_BASE}/api/dashboards/${dashboardId}/layers`);
  if (!response.ok) await throwForStatus(response, "Failed to load layers");
  const json = await response.json();
  return json.data as DashboardLayerDto[];
};

export const createLayer = async (
  dashboardId: number,
  input: { table_id: number; layer_type?: LayerType; position?: number; config?: Record<string, unknown> }
): Promise<DashboardLayerDto> => {
  const response = await apiFetch(`${API_BASE}/api/dashboards/${dashboardId}/layers`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!response.ok) await throwForStatus(response, "Failed to create layer");
  return response.json() as Promise<DashboardLayerDto>;
};

export const updateLayer = async (
  dashboardId: number,
  layerId: number,
  attrs: Partial<Pick<DashboardLayerDto,
    | "table_id"
    | "position"
    | "config"
    | "info_enabled"
    | "info_columns"
    | "info_template"
    | "dynamic_view_id"
    | "cb_config"
    | "track_config"
    | "filter_scope"
  >>
): Promise<DashboardLayerDto> => {
  const response = await apiFetch(`${API_BASE}/api/dashboards/${dashboardId}/layers/${layerId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(attrs),
  });
  if (!response.ok) await throwForStatus(response, "Failed to update layer");
  return response.json() as Promise<DashboardLayerDto>;
};

export const deleteLayer = async (dashboardId: number, layerId: number): Promise<void> => {
  const response = await apiFetch(`${API_BASE}/api/dashboards/${dashboardId}/layers/${layerId}`, {
    method: "DELETE",
  });
  if (!response.ok && response.status !== 204) {
    await throwForStatus(response, "Failed to delete layer");
  }
};

export const reorderLayers = async (
  dashboardId: number,
  orderedIds: number[]
): Promise<DashboardLayerDto[]> => {
  const response = await apiFetch(`${API_BASE}/api/dashboards/${dashboardId}/layers/reorder`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orderedIds }),
  });
  if (!response.ok) await throwForStatus(response, "Failed to reorder layers");
  const json = await response.json();
  return json.data as DashboardLayerDto[];
};

// v1.10 Phase 56 (GRANTUI-V110-01/02): Grant CRUD fns for /api/dashboards/:id/access.
// All three return the full updated grants array from the server response body { grants: [...] }.
// DELETE sends a JSON body (grantee_type + grantee) for symmetry with POST — 55-02 delete-body
// decision. This differs from the body-less deleteLayer above.
export const listDashboardGrants = async (dashboardId: number): Promise<DashboardGrantDto[]> => {
  const response = await apiFetch(`${API_BASE}/api/dashboards/${dashboardId}/access`);
  if (!response.ok) await throwForStatus(response, "Failed to load access grants");
  const json = await response.json();
  return json.grants as DashboardGrantDto[];
};

export const addDashboardGrant = async (
  dashboardId: number,
  input: { grantee_type: "user" | "role"; grantee: string },
): Promise<DashboardGrantDto[]> => {
  const response = await apiFetch(`${API_BASE}/api/dashboards/${dashboardId}/access`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!response.ok) await throwForStatus(response, "Failed to add access grant");
  const json = await response.json();
  return json.grants as DashboardGrantDto[];
};

export const removeDashboardGrant = async (
  dashboardId: number,
  input: { grantee_type: "user" | "role"; grantee: string },
): Promise<DashboardGrantDto[]> => {
  const response = await apiFetch(`${API_BASE}/api/dashboards/${dashboardId}/access`, {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!response.ok) await throwForStatus(response, "Failed to remove access grant");
  const json = await response.json();
  return json.grants as DashboardGrantDto[];
};

// Phase 11: WMS capabilities probe (MAP-01, MAP-02)
export type WmsCapabilitiesDto = {
  renderModes: ("raster" | "heatmap" | "classbreak" | "contour")[];
  colormaps: string[];
  spatialModes: ("latlon" | "wkt" | "wkb")[];
  srs: string[];
  source: "probed" | "fallback";
};

export async function fetchWmsCapabilities(
  signal?: AbortSignal
): Promise<WmsCapabilitiesDto> {
  const response = await apiFetch(`${API_BASE}/api/wms/capabilities`, { signal });
  if (!response.ok) {
    throw new Error(`fetchWmsCapabilities failed: ${response.status}`);
  }
  return response.json() as Promise<WmsCapabilitiesDto>;
}

// ---------------------------------------------------------------------------
// Phase 14 (VSTORE-V13-04): client helpers for POST/DELETE /api/filter/materialize.
//
// Phase 13 endpoint contract:
//   POST   /api/filter/materialize  body:  { dashboardId, tableId, filters }
//                                   resp:  { viewName, expiresAt }
//   DELETE /api/filter/materialize  query: ?dashboardId=N&tableId=M
//                                   resp:  { dropped: true }   (200, NOT 204)
//
// AbortSignal threading (V13-P-10 lock): caller (Phase 15 AggregatedWidgetRenderer)
// will wire a dedicated `materializeAbortRef` SEPARATE from the chart-query
// AbortController so rapid filter changes can cancel in-flight materialize calls
// without aborting the chart-query that's about to FROM-swap.
//
// Error contract: throwForStatus maps 401/403/502 to ReauthRequiredError /
// PermissionError / UpstreamError (typed-error chain consumed by Phase 15's catch path).
// AbortError propagates natively — helpers do NOT swallow.
//
// Phase 14 ships these helpers DORMANT — Phase 15 wires the first production caller.
// ---------------------------------------------------------------------------

/**
 * Phase 30 (MAT-V15-02): wire shape of a single spatial filter sent to the server.
 *
 * BYTE-PARITY with server `packages/server/src/lib/spatialWhereClause.ts` (SpatialFilter).
 * Note this is intentionally MINIMAL — the client useSpatialFilterStore Shape carries
 * richer fields (type, label, measurement, addedAt) for UI use; only id + wkt (+ circle for
 * radius shapes, Phase 158) cross the wire. Project Shapes with toSpatialFilter below.
 */
export type SpatialFilter = {
  id: string;
  wkt: string;
  /** Phase 158: radius shapes only; the server filters exactly with ST_DWITHIN (same optional
   *  field as the server SpatialFilter since 158-01). An invalid circle falls back to `wkt`. */
  circle?: RadiusCircle;
  /** Phase 171: corridor shapes only; the server filters exactly with ST_DWITHIN to the LINESTRING
   *  (server SpatialFilter.corridor). An invalid corridor falls back to `wkt` (the buffer polygon). */
  corridor?: CorridorLine;
  /** Phase 167: boundary picks only — the server filters by reference to the polygon row
   *  (server SpatialFilter.boundary); `wkt` is sent empty. */
  boundary?: BoundaryShapeRef;
};

/**
 * Phase 158: the single Shape → SpatialFilter projection (materialize + export). Carries `circle`
 * (Phase 171: `corridor`) only when present, so other shapes stay exactly `{ id, wkt }` (no
 * `circle: undefined` key).
 */
export function toSpatialFilter(s: {
  id: string;
  wkt: string;
  circle?: RadiusCircle;
  corridor?: CorridorLine;
  boundary?: BoundaryShapeRef;
}): SpatialFilter {
  // Phase 167: a boundary pick goes by reference; its outline wkt (up to ~57 KB) never crosses the wire.
  if (s.boundary) {
    const b = s.boundary;
    return { id: s.id, wkt: "", boundary: { tableId: b.tableId, wktColumn: b.wktColumn, keyColumn: b.keyColumn, key: b.key } };
  }
  if (s.circle) return { id: s.id, wkt: s.wkt, circle: s.circle };
  if (s.corridor) return { id: s.id, wkt: s.wkt, corridor: { coords: s.corridor.coords, widthM: s.corridor.widthM } };
  return { id: s.id, wkt: s.wkt };
}

// Re-export SpatialTarget from lib/spatialTargets so client-side callers have a single
// import path for materialize args. Type is BYTE-PARITY with server (see lib/spatialTargets.ts header).
export type { SpatialTarget } from "../lib/spatialTargets";

export type MaterializeFilterArgs = {
  dashboardId: number;
  // Table path: server builds FROM the source table. Optional because the dv path
  // (dynamicViewId) carries no tableId. Exactly one of tableId / dynamicViewId is set
  // in practice — a table-backed widget sets tableId; a dv-backed widget sets dynamicViewId.
  tableId?: number;
  // v1.12 Phase 63 (DVDRILL-V112-03 client side): dynamic-view path. When present, the
  // Phase 62 server builds FROM the dynamic view's OWN materialized view (FROM <dv_view>
  // WHERE <filter>) instead of the source table — a filtered sub-view of the dv. The
  // server rejects dynamicViewId + spatial together with 400 (mutually exclusive in
  // practice). Flows through automatically via JSON.stringify(args) below.
  dynamicViewId?: number;
  /** 139 D-23: required for an AI view (negative dynamicViewId). */
  aiNonce?: string;
  aiGen?: number;
  // ActiveFilter shape is duplicated server-side at packages/server/src/lib/whereClause.ts:35-42
  // to keep the server module frontend-import-free. Field-shape parity is the contract —
  // any change to the client ActiveFilter MUST be mirrored in whereClause.ts atomically.
  filters: ActiveFilter[];
  // Phase 30 (MAT-V15-02): optional spatial extension. Both fields must be present together
  // OR both absent — the server pair-completeness check (POST /api/filter/materialize
  // step 3) returns 400 on partial submission. Plan 30-02 AggregatedWidgetRenderer is the
  // sole caller that sets these; v1.3 column-only callers leave both undefined.
  spatialFilters?: SpatialFilter[];
  spatialTarget?: SpatialTarget;
  // Phase 90 (COMBO-V118-01): the stableComboHash string for this combination. When present,
  // the server appends _c<hash8> to the view name (Phase 89-02) AND the in-flight dedup cache
  // keys on the combination (not just the table) so distinct combinations for the same tableId
  // do not collapse into one in-flight promise. Absent = byte-identical v1.17 behavior.
  combinationKey?: string;
};

export type MaterializeFilterResponse = {
  viewName: string;
  expiresAt: number;
};

// Post-VERIFY (Phase 35 follow-up): in-flight dedup for concurrent materializeFilter calls
// on the same (dashboardId, tableId). Phase 30's RecordsTableRenderer materialize trigger
// (WidgetRenderer.tsx:1385) intentionally duplicates AggregatedWidgetRenderer's Effect 1 to
// close TD-V15-MAP-ONLY-TRIGGER. When a dashboard has BOTH a chart AND a records-table on
// the same table, every spatial-filter mutation fires two parallel POSTs (observed: ~100ms
// apart). The server's CREATE OR REPLACE is correct but the redundant DDL load is wasteful
// and surfaces as user-visible "2 materialize calls per filter."
//
// Cache key = `${dashboardId}:t${tableId}` for the table path, `${dashboardId}:dv${dynamicViewId}`
// for the dv path (NOT the full args — different filters/shapes on the SAME (dashboardId, kind+id)
// should still collapse: the first call materializes one canonical view name for that pair, and
// stale args would be re-fired on the next debounce tick anyway. The server's last-write-wins
// (V13-P-09) handles content drift.)
//
// v1.12 Phase 63 (DVDRILL-V112-03): the `t`/`dv` kind prefix is LOAD-BEARING — a dynamic-view id
// and a table id are both numbers, so a dv-filter call {dashboardId:5, dynamicViewId:7} must NOT
// collapse into a table call {dashboardId:5, tableId:7} that shares the numeric id. The prefix
// keeps them in separate cache buckets (mirrors the parallel dv-keyed store slices).
//
// On abort: dropped from the cache so a subsequent call re-fires. On any settle (resolve or
// reject), entry is removed via promise.finally so transient failures don't poison the cache.
const inFlightMaterialize = new Map<string, Promise<MaterializeFilterResponse>>();

export const materializeFilter = async (
  args: MaterializeFilterArgs,
  signal?: AbortSignal
): Promise<MaterializeFilterResponse> => {
  const cacheKey = args.combinationKey !== undefined && args.combinationKey !== ""
    ? `${args.dashboardId}:c${comboShortHash(args.combinationKey)}`
    : args.dynamicViewId !== undefined
    ? `${args.dashboardId}:dv${args.dynamicViewId}`
    : `${args.dashboardId}:t${args.tableId}`;
  const existing = inFlightMaterialize.get(cacheKey);
  if (existing) {
    // Concurrent caller (e.g. RecordsTableRenderer trigger firing alongside
    // AggregatedWidgetRenderer Effect 1 for the same table) — join the in-flight promise.
    // We deliberately do NOT honor the caller's `signal` here: aborting one consumer's
    // request would also abort the in-flight shared promise that other consumers are
    // awaiting. The caller can ignore the resolved result via its own AbortController
    // pattern (the renderer's existing materializeAbortRef does this — Effect 2's chart
    // query checks viewName freshness via the store version counter).
    return existing;
  }
  const promise = (async () => {
    const response = await apiFetch(`${API_BASE}/api/filter/materialize`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(args),
      signal,
    });
    if (!response.ok) {
      await throwForStatus(response, "Failed to materialize filter view");
    }
    return response.json() as Promise<MaterializeFilterResponse>;
  })();
  inFlightMaterialize.set(cacheKey, promise);
  // Clear entry on settle (success OR failure) so the NEXT call re-fires fresh.
  // Using explicit then(onFulfilled, onRejected) instead of .finally().catch() — the
  // dual-handler form does NOT create a derived promise that would propagate the
  // original rejection as an "unhandled rejection." The caller (returned `promise`)
  // is responsible for its own .catch handling; our cleanup is fire-and-forget.
  void promise.then(
    () => {
      if (inFlightMaterialize.get(cacheKey) === promise) {
        inFlightMaterialize.delete(cacheKey);
      }
    },
    () => {
      if (inFlightMaterialize.get(cacheKey) === promise) {
        inFlightMaterialize.delete(cacheKey);
      }
    },
  );
  return promise;
};

export type DropFilterViewArgs = {
  dashboardId: number;
  // Table path. Optional because the dv path (dynamicViewId) carries no tableId.
  tableId?: number;
  // v1.12 Phase 63 (DVDRILL-V112-03 client side): dv path. When present, the DELETE
  // sends ?dynamicViewId= and the Phase 62 server drops the dv-filter view (not a
  // table-keyed view). Exactly one of tableId / dynamicViewId is set in practice.
  dynamicViewId?: number;
};

export type DropFilterViewResponse = {
  dropped: true;
};

// Post-VERIFY (Phase 35 follow-up): in-flight dedup for dropFilterView.
// Same pattern as materializeFilter's inFlightMaterialize cache. AggregatedWidget
// Effect 1 AND RecordsTableRenderer's spatial-trigger effect both fire dropFilterView
// when filters clear for a table, producing two parallel DELETE requests with
// identical (dashboardId, tableId) query params (observed: ~6ms apart in live UAT).
// The server endpoint is idempotent (DROP IF EXISTS) but the redundant DDL load +
// network noise is wasteful and visible to the operator. Concurrent callers
// collapse to one HTTP DELETE; both await the same promise.
const inFlightDrop = new Map<string, Promise<DropFilterViewResponse>>();

export const dropFilterView = async (
  args: DropFilterViewArgs,
  signal?: AbortSignal
): Promise<DropFilterViewResponse> => {
  // Kind-scoped cache key mirrors materializeFilter (Phase 63): a dv drop and a table
  // drop sharing the same numeric id must never collapse into one DELETE.
  const cacheKey = args.dynamicViewId !== undefined
    ? `${args.dashboardId}:dv${args.dynamicViewId}`
    : `${args.dashboardId}:t${args.tableId}`;
  const existing = inFlightDrop.get(cacheKey);
  if (existing) {
    // Concurrent caller (e.g. RecordsTableRenderer drop firing alongside
    // AggregatedWidgetRenderer Effect 1 drop for the same table) — join the
    // in-flight promise. AbortSignal handling matches materializeFilter:
    // deliberately NOT honored on cache joins to avoid aborting the shared
    // promise that other consumers are awaiting.
    return existing;
  }
  // Inline template literal for the query string — matches the existing convention used by
  // deleteDashboard at client.ts:183. URLSearchParams is overkill for two known number params.
  // Phase 63: dv path sends ?dynamicViewId= so the server drops the dv-filter view; table path
  // sends ?tableId= byte-unchanged.
  const url = args.dynamicViewId !== undefined
    ? `${API_BASE}/api/filter/materialize?dashboardId=${args.dashboardId}&dynamicViewId=${args.dynamicViewId}`
    : `${API_BASE}/api/filter/materialize?dashboardId=${args.dashboardId}&tableId=${args.tableId}`;
  const promise = (async () => {
    const response = await apiFetch(url, {
      method: "DELETE",
      signal,
    });
    // Phase 13 endpoint returns 200 with { dropped: true } — NOT 204. Do NOT replicate the
    // `response.status !== 204` short-circuit from deleteDashboard at client.ts:184.
    if (!response.ok) {
      await throwForStatus(response, "Failed to drop filter view");
    }
    return response.json() as Promise<DropFilterViewResponse>;
  })();
  inFlightDrop.set(cacheKey, promise);
  // Clear on settle so a subsequent drop fires fresh. Explicit dual-handler form
  // avoids the unhandled-rejection chain that .finally().catch() produces.
  void promise.then(
    () => {
      if (inFlightDrop.get(cacheKey) === promise) {
        inFlightDrop.delete(cacheKey);
      }
    },
    () => {
      if (inFlightDrop.get(cacheKey) === promise) {
        inFlightDrop.delete(cacheKey);
      }
    },
  );
  return promise;
};

// ---------------------------------------------------------------------------
// Phase 89 Plan 01 (COMBO-V118-02): combination-view DROP helper.
//
// Mirrors dropFilterView exactly, except it targets the view by DIRECT name rather
// than by tableId/dynamicViewId. The client already knows the exact view name from the
// combination registry (client-predicted via comboShortHash before the POST returns).
//
// Plan 89-02 (server) extends DELETE /api/filter/materialize to accept
// `?viewName=<name>` as an alternative selector. dropCombinationView uses that param.
//
// In-flight dedup: a separate `inFlightDropCombo` Map keyed by
// "${dashboardId}:c:${viewName}" prevents duplicate DELETEs for the same combination
// view (mirrors inFlightDrop for dropFilterView — same pattern as Phase 35 follow-up).

export type DropCombinationViewArgs = {
  dashboardId: number;
  viewName: string;
};

const inFlightDropCombo = new Map<string, Promise<DropFilterViewResponse>>();

export const dropCombinationView = async (
  args: DropCombinationViewArgs,
  signal?: AbortSignal,
): Promise<DropFilterViewResponse> => {
  const cacheKey = `${args.dashboardId}:c:${args.viewName}`;
  const existing = inFlightDropCombo.get(cacheKey);
  if (existing) {
    // Concurrent caller — join the in-flight promise. AbortSignal deliberately not
    // honored on cache joins to avoid aborting the shared promise (mirrors dropFilterView).
    return existing;
  }
  const url = `${API_BASE}/api/filter/materialize?dashboardId=${args.dashboardId}&viewName=${encodeURIComponent(args.viewName)}`;
  const promise = (async () => {
    const response = await apiFetch(url, {
      method: "DELETE",
      signal,
    });
    if (!response.ok) {
      await throwForStatus(response, "Failed to drop combination view");
    }
    return response.json() as Promise<DropFilterViewResponse>;
  })();
  inFlightDropCombo.set(cacheKey, promise);
  // Clear on settle so a subsequent drop fires fresh. Explicit dual-handler form
  // avoids the unhandled-rejection chain that .finally().catch() produces.
  void promise.then(
    () => {
      if (inFlightDropCombo.get(cacheKey) === promise) {
        inFlightDropCombo.delete(cacheKey);
      }
    },
    () => {
      if (inFlightDropCombo.get(cacheKey) === promise) {
        inFlightDropCombo.delete(cacheKey);
      }
    },
  );
  return promise;
};

// ---------------------------------------------------------------------------
// Phase 21 (POPUP-V14-01..06): client helper for POST /api/info/query.
//
// Phase 18 endpoint contract (see packages/server/src/index.ts, POST /api/info/query):
//   POST /api/info/query
//     body:  { layerId, tableId, schema, table, spatialMode, spatialColumns,
//              clickLon, clickLat, radiusPx, mapBbox, mapWidthPx, mapHeightPx, page }
//     resp:  { rows, columns, hasMore, page }
//     501:   spatialMode='wkb' returns { error: 'WKB mode deferred', td: 'TD-V14-WKB-SPIKE' }
//
// AbortSignal threading (mirrors V13-P-10 lock from materializeFilter): caller (Plan 21-03
// MapChartRenderer click handler) wires a dedicated `infoQueryAbortRef` to abort the
// sequential fan-out on re-click and on dropdown switch.
//
// Error contract: throwForStatus maps 401/403/502 to ReauthRequiredError /
// PermissionError / UpstreamError. AbortError propagates natively (helper does NOT swallow).
// 501 (WKB-deferred) flows through throwForStatus as a generic non-2xx — caller is
// responsible for filtering WKB layers BEFORE calling this helper (Plan 21-03 eligibleLayers
// useMemo). The helper itself stays mode-agnostic.
// ---------------------------------------------------------------------------

/** Mirrors server SpatialColumns at packages/server/src/lib/spatialQuery.ts:55-60. Field-shape parity is the contract. */
export type SpatialColumns = {
  lonCol?: string;
  latCol?: string;
  wktCol?: string;
  wkbCol?: string;
};

/** Mirrors server SpatialMode at packages/server/src/lib/spatialQuery.ts:45. */
export type InfoSpatialMode = "latlon" | "wkt" | "wkb";

export type InfoQueryRequest = {
  layerId: number;
  tableId: number;
  schema: string;
  table: string;
  // When non-empty, server queries the active v1.3 filter view (FROM <viewName>)
  // instead of the source table. Caller looks up useFilterViewStore.views[tableId]
  // with isViewExpired guard — same pattern WMS layers use.
  viewName?: string;
  spatialMode: InfoSpatialMode;
  spatialColumns: SpatialColumns;
  clickLon: number;      // EPSG:4326 (geographic degrees) — caller transforms from EPSG:3857 OL coord
  clickLat: number;      // EPSG:4326
  radiusPx: number;      // > 0 (server validates)
  mapBbox: [number, number, number, number];  // EPSG:4326 [minLon, minLat, maxLon, maxLat] — caller transforms via transformExtent
  mapWidthPx: number;    // > 0
  mapHeightPx: number;   // > 0
  page: number;          // >= 0 integer (server validates)
};

export type InfoQueryResponse = {
  rows: Record<string, unknown>[];
  columns: string[];
  hasMore: boolean;
  page: number;
  totalEstimate?: number;  // optional per SPATIAL-V14-04; the phase context notes it may be surfaced inline by popup (design discretion)
};

export const infoQuery = async (
  args: InfoQueryRequest,
  signal?: AbortSignal
): Promise<InfoQueryResponse> => {
  const response = await apiFetch(`${API_BASE}/api/info/query`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(args),
    signal,
  });
  if (!response.ok) {
    await throwForStatus(response, "Failed to fetch info records");
  }
  return response.json() as Promise<InfoQueryResponse>;
};

// Phase 160 (ZOOM-V24-01..03): exact extent of a map layer's current rows, for the
// "Zoom to layer" button. POST /api/map/layer-extent, run as the user against the same
// FROM view the layer's tiles read (viewName omitted -> the registered base table).
// `bounds` is null when no valid row exists. 504 = the extent query timed out (the
// server cancels the job). An aborted request rejects with the native AbortError.
export type LayerExtentRequest = {
  tableId: number;
  viewName?: string;
  spatialMode: InfoSpatialMode;
  spatialColumns: SpatialColumns;
};

export type LayerExtentResponse = { bounds: LonLatBounds | null; count: number };

export const layerExtent = async (
  args: LayerExtentRequest,
  signal?: AbortSignal
): Promise<LayerExtentResponse> => {
  const response = await apiFetch(`${API_BASE}/api/map/layer-extent`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(args),
    signal,
  });
  if (!response.ok) {
    await throwForStatus(response, "Failed to load the layer extent");
  }
  return response.json() as Promise<LayerExtentResponse>;
};

// Phase 172 (NEAR-V26-02): the N records of one map layer nearest to a point, closest first.
// POST /api/map/nearest, run as the user against the same FROM view the layer's tiles and info
// click read (viewName omitted -> the registered base table). distanceM is metres on the sphere
// (to the geometry for WKT layers); lon/lat is the record's point (WKT: its closest point), null
// when the server could not read one. 504 = timed out (the server cancels the job). An aborted
// request rejects with the native AbortError.
export type MapNearestRequest = {
  layerId: number;
  tableId: number;
  viewName?: string;
  spatialMode: InfoSpatialMode;
  spatialColumns: SpatialColumns;
  lon: number;
  lat: number;
  limit: number;
};

export type MapNearestRow = {
  distanceM: number;
  lon: number | null;
  lat: number | null;
  fields: Record<string, unknown>;
};

export type MapNearestResponse = { rows: MapNearestRow[]; columns: string[] };

export const mapNearest = async (args: MapNearestRequest, signal?: AbortSignal): Promise<MapNearestResponse> => {
  const response = await apiFetch(`${API_BASE}/api/map/nearest`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(args),
    signal,
  });
  if (!response.ok) {
    await throwForStatus(response, "Failed to load the nearest records");
  }
  return response.json() as Promise<MapNearestResponse>;
};

// Phase 167 (boundaries layer): per-user choropleth view of a polygon table + clicked-polygon lookup.
export type BoundaryMaterializeRequest = {
  /** The polygon table (wkt layer's table). */
  tableId: number;
  wktColumn: string;
  keyColumn: string;
  labelColumn?: string;
  /** Absent → outlines only. */
  points?: {
    tableId: number;
    /** The points table's filter view for this layer (orchestrator vizKey bp:<layerId>); omitted → base table. */
    sourceViewName?: string;
    lonColumn: string;
    latColumn: string;
    agg: "count" | "sum" | "avg" | "min" | "max";
    valueColumn?: string;
  };
};

export type BoundaryMaterializeResponse = {
  viewName: string;
  featureCount: number;
  min: number | null;
  max: number | null;
  breaks: number[];
  expiresAt: number;
};

export const materializeBoundary = async (
  args: BoundaryMaterializeRequest,
  signal?: AbortSignal,
): Promise<BoundaryMaterializeResponse> => {
  const response = await apiFetch(`${API_BASE}/api/boundary/materialize`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(args),
    signal,
  });
  if (!response.ok) {
    await throwForStatus(response, "Failed to build the boundaries layer");
  }
  return response.json() as Promise<BoundaryMaterializeResponse>;
};

export type BoundaryFeatureResponse =
  | { key: string; label: string; wkt: string; value: number | null }
  | { key: null };

export const lookupBoundaryFeature = async (
  args: { viewName: string; lon: number; lat: number },
  signal?: AbortSignal,
): Promise<BoundaryFeatureResponse> => {
  const response = await apiFetch(`${API_BASE}/api/boundary/feature`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(args),
    signal,
  });
  if (!response.ok) {
    await throwForStatus(response, "Failed to look up the boundary");
  }
  return response.json() as Promise<BoundaryFeatureResponse>;
};

// Phase 166 (H3 hexagon layer): per-user aggregate view of a latlon layer's source + clicked-cell lookup.
export type H3MaterializeRequest = {
  tableId: number;
  /** The layer's current filter view (resolveLayerViewName); omitted → base table. */
  sourceViewName?: string;
  lonColumn: string;
  latColumn: string;
  resolution: number;
  agg: "count" | "sum" | "avg" | "min" | "max";
  valueColumn?: string;
};

export type H3MaterializeResponse = {
  viewName: string;
  /** EFFECTIVE resolution (the server steps down to stay under its cell cap). */
  resolution: number;
  cellCount: number;
  min: number | null;
  max: number | null;
  breaks: number[];
  expiresAt: number;
};

export const materializeH3 = async (
  args: H3MaterializeRequest,
  signal?: AbortSignal,
): Promise<H3MaterializeResponse> => {
  const response = await apiFetch(`${API_BASE}/api/h3/materialize`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(args),
    signal,
  });
  if (!response.ok) {
    await throwForStatus(response, "Failed to build the hexagon layer");
  }
  return response.json() as Promise<H3MaterializeResponse>;
};

export type H3CellResponse = { cell: string; wkt: string; value: number | null } | { cell: null };

export const lookupH3Cell = async (
  args: { viewName: string; lon: number; lat: number; resolution: number },
  signal?: AbortSignal,
): Promise<H3CellResponse> => {
  const response = await apiFetch(`${API_BASE}/api/h3/cell`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(args),
    signal,
  });
  if (!response.ok) {
    await throwForStatus(response, "Failed to look up the hexagon");
  }
  return response.json() as Promise<H3CellResponse>;
};

// ===========================================================================
// Phase 33 Plan 03 (DV-V16-07): Dynamic Views client helpers.
//
// Pure pass-through — NONE of these helpers import useDynamicViewStore. Callers
// (Phase 34 modal at create/edit/preview/delete; Phase 35 renderer at markPending →
// materialize → setView; this plan's lifecycle wiring at App.tsx + DashboardsPage.tsx)
// own all store side-effects. Locked across v1.3 / v1.4 / v1.5 / v1.6.
//
// All helpers thread AbortSignal? per V13-P-10 — caller may abort in-flight calls
// when dropdowns switch, dashboards unmount, or AbortControllers re-fire.
//
// Type byte-parity (Plan 32 § D3 pattern): DynamicViewRow mirrors server
// DashboardDynamicView at packages/server/src/db.ts verbatim.
// ===========================================================================

/** Server-side row shape from packages/server/src/db.ts DashboardDynamicView (Plan 32). */
export type DynamicViewRow = {
  id: number;
  dashboard_id: number;
  source_table_id: number;
  name: string;
  template_sql: string;
  max_records: number; // 0 = unlimited (no row cap); positive = row-count threshold
  // Post-VERIFY type fix: server-side `mapDashboardDynamicView` (db.ts:574) parses the
  // stored TEXT and ships a parsed array on the wire — NOT the raw stringified form. The
  // original type `string | null` was incorrect and caused consumers (e.g., LayersModal
  // formColumns derivation) to JSON.parse a non-string and silently fall through to []
  // (empty column pickers). The union accommodates BOTH for backward-compat with any
  // pre-fix data paths; runtime consumers must accept either shape.
  columns_json: { name: string; type: string }[] | string | null;
  created_at: string;
  updated_at: string;
  /** 139 D-03: server-derived (GROUP BY / DISTINCT / LIMIT n); undefined = false. */
  aggregated?: boolean;
  /** 139: present only on AI session rows (negative id). */
  ai?: { nonce: string; gen: number; spec: AiDvSpec; baseLabel: string; suggestColumn?: { name: string; kind: "date" | "string" } };
};

/** Preview response column metadata — name + Kinetica column datatype string. */
export type DynamicViewColumn = {
  name: string;
  type: string;
};

/** Discriminated union by `status` — three response branches from POST /api/dynamic-view/materialize. */
export type MaterializeDynamicViewResponse =
  | { status: "materialized"; view_name: string; row_count: number; expires_at: number }
  | { status: "over_threshold"; reason: "no_filter" }
  | { status: "over_threshold"; reason: "exceeds_max_records"; row_count: number };

/** Preview response — rows are column-major arrays (raw Kinetica shape). */
export type PreviewDynamicViewResponse = {
  rows: unknown[][];
  columns: DynamicViewColumn[];
};

/** GET /api/dashboards/:dashboardId/dynamic-views — list. */
export const listDynamicViews = async (
  dashboardId: number,
  signal?: AbortSignal,
): Promise<{ dynamic_views: DynamicViewRow[] }> => {
  const response = await apiFetch(`${API_BASE}/api/dashboards/${dashboardId}/dynamic-views`, {
    method: "GET",
    signal,
  });
  if (!response.ok) {
    await throwForStatus(response, "Failed to list dynamic views");
  }
  return response.json() as Promise<{ dynamic_views: DynamicViewRow[] }>;
};

export type CreateDynamicViewArgs = {
  source_table_id: number;
  name: string;
  template_sql: string;
  max_records: number;
  // Phase 34 post-VERIFY fix: optional on CREATE. The modal sends this when Preview ran
  // successfully before Save. Without it, columns_json stays null on the new row and
  // Phase 35 column pickers (ChartConfigPanel + LayersModal) have nothing to show.
  columns_json?: { name: string; type: string }[];
};

/** POST /api/dashboards/:dashboardId/dynamic-views — create (server validates {view} token; 400 on miss). */
export const createDynamicView = async (
  dashboardId: number,
  body: CreateDynamicViewArgs,
  signal?: AbortSignal,
): Promise<{ dynamic_view: DynamicViewRow }> => {
  const response = await apiFetch(`${API_BASE}/api/dashboards/${dashboardId}/dynamic-views`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) {
    await throwForStatus(response, "Failed to create dynamic view");
  }
  return response.json() as Promise<{ dynamic_view: DynamicViewRow }>;
};

export type UpdateDynamicViewArgs = Partial<{
  source_table_id: number;
  name: string;
  template_sql: string;
  max_records: number;
  // Post-VERIFY type fix: server PUT handler expects PARSED array (validates shape at
  // line 927). The original `string | null` declaration caused silent double-encoding
  // (client JSON.stringify'd a string → server stored "\"[...]\"" in SQLite).
  columns_json: { name: string; type: string }[] | null;
}>;

/** PUT /api/dynamic-views/:id — partial update; server clears columns_json automatically on template_sql change. */
export const updateDynamicView = async (
  id: number,
  body: UpdateDynamicViewArgs,
  signal?: AbortSignal,
): Promise<{ dynamic_view: DynamicViewRow }> => {
  const response = await apiFetch(`${API_BASE}/api/dynamic-views/${id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) {
    await throwForStatus(response, "Failed to update dynamic view");
  }
  return response.json() as Promise<{ dynamic_view: DynamicViewRow }>;
};

/**
 * DELETE /api/dynamic-view/:id — DESTRUCTIVE: drops Kinetica view AND removes SQLite row.
 * Phase 34 modal "Delete" button is the only authorized caller; NEVER called from reset() path
 * (the reset path uses dropDynamicView for lifecycle cleanup, which preserves the SQLite row).
 */
export const deleteDynamicView = async (
  id: number,
  signal?: AbortSignal,
): Promise<{ deleted: true; dropped?: true }> => {
  const response = await apiFetch(`${API_BASE}/api/dynamic-view/${id}`, {
    method: "DELETE",
    signal,
  });
  if (!response.ok) {
    await throwForStatus(response, "Failed to delete dynamic view");
  }
  return response.json() as Promise<{ deleted: true; dropped?: true }>;
};

export type PreviewDynamicViewArgs = {
  template_sql: string;
  source_table_id: number;
  dashboard_id: number;
  sample_limit?: number;
  /** dvSourceComboHash(source_table_id, filters) — selects the `_c<hash8>` filter view to probe. Omit when no filter. */
  combination_key?: string;
};

/** POST /api/dynamic-view/preview — one-shot read; probes the combination filter view named by `combination_key` and falls back to bare source-table when it does not exist. Server clamps sample_limit to [1, 1000], default 100. */
export const previewDynamicView = async (
  body: PreviewDynamicViewArgs,
  signal?: AbortSignal,
): Promise<PreviewDynamicViewResponse> => {
  const response = await apiFetch(`${API_BASE}/api/dynamic-view/preview`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) {
    await throwForStatus(response, "Failed to preview dynamic view");
  }
  return response.json() as Promise<PreviewDynamicViewResponse>;
};

/** POST /api/dynamic-view/materialize — threshold-gated CREATE OR REPLACE. Response is a discriminated union by `status`. */
export const materializeDynamicView = async (
  dynamicViewId: number,
  signal?: AbortSignal,
  combinationKey?: string,
): Promise<MaterializeDynamicViewResponse> => {
  const response = await apiFetch(`${API_BASE}/api/dynamic-view/materialize`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      dynamic_view_id: dynamicViewId,
      ...(combinationKey ? { combination_key: combinationKey } : {}),
    }),
    signal,
  });
  if (!response.ok) {
    await throwForStatus(response, "Failed to materialize dynamic view");
  }
  return response.json() as Promise<MaterializeDynamicViewResponse>;
};

/**
 * POST /api/dynamic-view/:id/drop — Phase 33 Plan 02 endpoint. DROP-only lifecycle
 * cleanup primitive — drops the Kinetica view but leaves the SQLite row intact.
 * Used exclusively by the dynamicViewStore.reset() DROP loop in App.tsx UNAUTHORIZED +
 * DashboardsPage.tsx DashboardOpen cleanup. Fire-and-forget at the callsite:
 * `dropDynamicView(id).catch(() => {})` swallows errors so logout / dashboard switch
 * is never blocked (V13-P-12 carry-forward).
 */
export const dropDynamicView = async (
  id: number,
  signal?: AbortSignal,
): Promise<{ dropped: true }> => {
  const response = await apiFetch(`${API_BASE}/api/dynamic-view/${id}/drop`, {
    method: "POST",
    signal,
  });
  if (!response.ok) {
    await throwForStatus(response, "Failed to drop dynamic view");
  }
  return response.json() as Promise<{ dropped: true }>;
};

/** 139: POST /api/ai/dynamic-view/materialize — the server re-validates + compiles the spec and chooses the name. */
export const materializeAiDynamicView = async (
  body: AiDvMaterializeRequest,
  signal?: AbortSignal,
): Promise<AiDvMaterializeResponse> => {
  const response = await apiFetch(`${API_BASE}/api/ai/dynamic-view/materialize`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) await throwForStatus(response, "Failed to build the AI view");
  return response.json() as Promise<AiDvMaterializeResponse>;
};

/** 139: idempotent DROP of one AI view (own user+session only, server-built name). keepalive so leave/close still sends it. */
export const dropAiDynamicView = async (body: AiDvDropRequest): Promise<{ dropped: true }> => {
  const response = await apiFetch(`${API_BASE}/api/ai/dynamic-view/drop`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    keepalive: true,
  });
  if (!response.ok) await throwForStatus(response, "Failed to drop the AI view");
  return response.json() as Promise<{ dropped: true }>;
};

/** 139: verification aid (UAT): the caller's AI views as Kinetica lists them. */
export const listAiDynamicViews = async (): Promise<{ views: string[] }> => {
  const response = await apiFetch(`${API_BASE}/api/ai/dynamic-view/list`);
  if (!response.ok) await throwForStatus(response, "Failed to list AI views");
  return response.json() as Promise<{ views: string[] }>;
};

// ---------------------------------------------------------------------------
// v1.7 Phase 38 (SCHEMA-V17-06): /api/quantile client helper for Phase 39
// Auto-suggest classbreak boundaries.
//
// Server route: POST /api/quantile { schema, table, column, n } → { breaks: number[] }.
// SQL template locked by the Phase 37 class-break/track WMS spike.
//
// AbortSignal threading mirrors materializeFilter — Phase 39 Auto-suggest button
// wires a dedicated AbortController so rapid re-clicks cancel the in-flight call.
// NO in-flight dedup needed (single quantile call per operator action; not a fan-out).
//
// Error contract: throwForStatus maps 401/403/502 to ReauthRequiredError /
// PermissionError / UpstreamError (typed-error chain). Phase 39 useApiQuery
// surfaces failures as inline error text under the [Auto-suggest] CTA — no toast.
// ---------------------------------------------------------------------------

export type QuantileArgs = {
  schema: string;
  table: string;
  column: string;
  n: number;
};

export type QuantileResponse = {
  breaks: number[]; // length === n - 1 (server drops bucket 1's MIN per Phase 37 spike notes)
};

export const quantileFn = async (
  args: QuantileArgs,
  signal?: AbortSignal,
): Promise<QuantileResponse> => {
  const response = await apiFetch(`${API_BASE}/api/quantile`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(args),
    signal,
  });
  if (!response.ok) {
    await throwForStatus(response, "Failed to fetch quantile breaks");
  }
  return response.json() as Promise<QuantileResponse>;
};

// Categorical Auto-suggest: top-N distinct values by frequency (GROUP BY + COUNT(*)).
export type TopValuesArgs = {
  schema: string;
  table: string;
  column: string;
  n: number;
};

export type TopValuesResponse = {
  values: string[]; // descending-frequency distinct values, length <= n
};

export const topValuesFn = async (
  args: TopValuesArgs,
  signal?: AbortSignal,
): Promise<TopValuesResponse> => {
  const response = await apiFetch(`${API_BASE}/api/top-values`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(args),
    signal,
  });
  if (!response.ok) {
    await throwForStatus(response, "Failed to fetch top values");
  }
  return response.json() as Promise<TopValuesResponse>;
};

// Numeric column stats backing Equal-Interval + Standard-Deviation classification.
export type ColumnStatsArgs = {
  schema: string;
  table: string;
  column: string;
};

export type ColumnStatsResponse = {
  min: number;
  max: number;
  mean: number;
  stddev: number;
};

export const columnStatsFn = async (
  args: ColumnStatsArgs,
  signal?: AbortSignal,
): Promise<ColumnStatsResponse> => {
  const response = await apiFetch(`${API_BASE}/api/column-stats`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(args),
    signal,
  });
  if (!response.ok) {
    await throwForStatus(response, "Failed to fetch column stats");
  }
  return response.json() as Promise<ColumnStatsResponse>;
};

// --- Users & Roles Management (Phase 49) ---

export type RoleDto = {
  id: number;
  name: string;
  description: string;
  built_in: boolean;
  permissions: string[];
  holders_count: number;
};

export type UserRow = {
  username: string;
  roles: string[];
  last_seen: string | null;
  is_bootstrap: boolean;
};

export const listUsers = async (signal?: AbortSignal): Promise<UserRow[]> => {
  const response = await apiFetch(`${API_BASE}/api/users`, { signal });
  if (!response.ok) throw new Error(`Failed to load users (${response.status})`);
  const json = await response.json();
  return json.users as UserRow[];
};

export const listRoles = async (signal?: AbortSignal): Promise<RoleDto[]> => {
  const response = await apiFetch(`${API_BASE}/api/roles`, { signal });
  if (!response.ok) throw new Error(`Failed to load roles (${response.status})`);
  const json = await response.json();
  return json.roles as RoleDto[];
};

// Returns { ok: true } on success, or { ok: false, error } carrying the verbatim
// server message (e.g. the SAFE-V18-01 last-admin 400) so callers can surface it.
export const assignRole = async (
  username: string,
  roleName: string,
): Promise<{ ok: boolean; error?: string }> => {
  const response = await apiFetch(
    `${API_BASE}/api/users/${encodeURIComponent(username)}/roles`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ roleName }),
    },
  );
  const json = await response.json().catch(() => ({}));
  return response.ok
    ? { ok: true }
    : { ok: false, error: (json as { error?: string }).error || `Failed (${response.status})` };
};

export const revokeRole = async (
  username: string,
  roleName: string,
): Promise<{ ok: boolean; error?: string }> => {
  const response = await apiFetch(
    `${API_BASE}/api/users/${encodeURIComponent(username)}/roles/${encodeURIComponent(roleName)}`,
    { method: "DELETE" },
  );
  const json = await response.json().catch(() => ({}));
  return response.ok
    ? { ok: true }
    : { ok: false, error: (json as { error?: string }).error || `Failed (${response.status})` };
};

export const updateRolePermissions = async (
  roleId: number,
  permissions: string[],
): Promise<{ ok: boolean; error?: string }> => {
  const response = await apiFetch(`${API_BASE}/api/roles/${roleId}/permissions`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ permissions }),
  });
  const json = await response.json().catch(() => ({}));
  return response.ok
    ? { ok: true }
    : { ok: false, error: (json as { error?: string }).error || `Failed (${response.status})` };
};

export const createRole = async (
  name: string,
  permissions: string[],
): Promise<{ ok: boolean; role?: RoleDto; error?: string }> => {
  const response = await apiFetch(`${API_BASE}/api/roles`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, permissions }),
  });
  const json = await response.json().catch(() => ({}));
  return response.ok
    ? { ok: true, role: (json as { role: RoleDto }).role }
    : { ok: false, error: (json as { error?: string }).error || `Failed (${response.status})` };
};

export const deleteRole = async (
  roleId: number,
): Promise<{ ok: boolean; error?: string }> => {
  const response = await apiFetch(`${API_BASE}/api/roles/${roleId}`, {
    method: "DELETE",
  });
  const json = await response.json().catch(() => ({}));
  return response.ok
    ? { ok: true }
    : { ok: false, error: (json as { error?: string }).error || `Failed (${response.status})` };
};

// --- Column Display Config ---

export type ColumnDisplayConfigRow = {
  table_id: number;
  column_name: string;
  label: string | null;
  format_spec: FormatSpec | null;
  created_at: string;
  updated_at: string;
};

export const listColumnDisplayConfig = async (tableId: number): Promise<ColumnDisplayConfigRow[]> => {
  const response = await apiFetch(`${API_BASE}/api/tables/${tableId}/column-display-config`);
  if (!response.ok) await throwForStatus(response, "Failed to load column display config");
  const json = await response.json();
  return json.data as ColumnDisplayConfigRow[];
};

export const upsertColumnDisplayConfig = async (
  tableId: number,
  columnName: string,
  label: string | null,
  formatSpec: FormatSpec | null,
): Promise<ColumnDisplayConfigRow> => {
  const response = await apiFetch(
    `${API_BASE}/api/tables/${tableId}/column-display-config/${encodeURIComponent(columnName)}`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ label, format_spec: formatSpec }),
    },
  );
  if (!response.ok) await throwForStatus(response, "Failed to save column display config");
  return (await response.json()) as ColumnDisplayConfigRow;
};

export const deleteColumnDisplayConfig = async (tableId: number, columnName: string): Promise<void> => {
  const response = await apiFetch(
    `${API_BASE}/api/tables/${tableId}/column-display-config/${encodeURIComponent(columnName)}`,
    { method: "DELETE" },
  );
  if (!response.ok) await throwForStatus(response, "Failed to delete column display config");
};

// --- Custom Metrics (Phase 99 v1.19 METRIC-V119-01/02) ---

export type CustomMetricRow = {
  id: number;
  table_id: number;
  label: string;
  expression: string;
  format_spec: FormatSpec | null;
  created_at: string;
  updated_at: string;
};

export const listCustomMetrics = async (tableId: number): Promise<CustomMetricRow[]> => {
  const response = await apiFetch(`${API_BASE}/api/tables/${tableId}/custom-metrics`);
  if (!response.ok) await throwForStatus(response, "Failed to load custom metrics");
  const json = await response.json();
  return json.data as CustomMetricRow[];
};

export const createCustomMetric = async (
  tableId: number,
  label: string,
  expression: string,
  formatSpec: FormatSpec | null,
): Promise<CustomMetricRow> => {
  const response = await apiFetch(`${API_BASE}/api/tables/${tableId}/custom-metrics`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ label, expression, format_spec: formatSpec }),
  });
  if (!response.ok) await throwForStatus(response, "Failed to create custom metric");
  return (await response.json()) as CustomMetricRow;
};

export const updateCustomMetric = async (
  tableId: number,
  id: number,
  label: string,
  expression: string,
  formatSpec: FormatSpec | null,
): Promise<CustomMetricRow> => {
  const response = await apiFetch(`${API_BASE}/api/tables/${tableId}/custom-metrics/${id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ label, expression, format_spec: formatSpec }),
  });
  if (!response.ok) await throwForStatus(response, "Failed to update custom metric");
  return (await response.json()) as CustomMetricRow;
};

export const deleteCustomMetric = async (tableId: number, id: number): Promise<void> => {
  const response = await apiFetch(`${API_BASE}/api/tables/${tableId}/custom-metrics/${id}`, {
    method: "DELETE",
  });
  if (!response.ok) await throwForStatus(response, "Failed to delete custom metric");
};

// --- Schema Sync (v1.25 Phase 126 — SSYNC-V125-01/-18/-19) ---

// These DTOs mirror the server's own shapes. This repo has no cross-package imports, so they
// are re-declared here exactly as `TableDto`, `ImportReportDto` and
// `MaterializeDynamicViewResponse` already are.

export type ColumnFingerprint = { base: string; refinements: string[] };
export type ColumnFingerprintMap = Record<string, ColumnFingerprint>;

export type AddedColumn = { column: string; live: ColumnFingerprint; liveType: string };
export type RemovedColumn = { column: string; stored: ColumnFingerprint; storedType: string };
export type RetypedColumn = {
  column: string;
  stored: ColumnFingerprint;
  storedType: string;
  live: ColumnFingerprint;
  liveType: string;
};

export type ImpactAdvisoryKind = "unnamed-record" | "ambiguous-name";
export type ImpactAdvisory = { kind: ImpactAdvisoryKind; message: string };

export type RefConfidence = "exact" | "heuristic" | "low-confidence";
export type ColumnRefTableScope = "scoped" | "free-sql" | "unresolved";
export type ColumnRefRecordKind =
  | "widget"
  | "layer"
  | "customMetric"
  | "dynamicView"
  | "tableView"
  | "columnDisplayConfig";
export type ColumnRefMatch = { line: string; lineNumber: number; offset: number };
// Deliberately `string`, not the server's 40-member ColumnRefSite union: it is display-only on
// the client, and a server-side site rename must not become a web compile error.
export type ColumnRefSite = string;

export type ImpactSeverity = "breaking" | "changed" | "harmless";
export type ImpactChangeKind = "removed" | "retyped" | "added";

export type ImpactReference = {
  site: ColumnRefSite;
  path: string;
  confidence: RefConfidence;
  tableScope: ColumnRefTableScope;
  certainty: string;
  matches: ColumnRefMatch[];
};

export type ImpactRecord = {
  recordKind: ColumnRefRecordKind;
  recordId: number | null;
  name: string;
  dashboardName: string | null;
  displayLabel: string;
  advisories: ImpactAdvisory[];
  references: ImpactReference[];
  staleDrillDownType?: { frozenType: string; message: string };
};

export type ImpactColumn = {
  column: string;
  changeKind: ImpactChangeKind;
  storedType: string | null;
  liveType: string | null;
  // storedClass/liveClass are `string | null`, not the server's ColumnTypeClass union: that
  // union is server-internal and the UI renders neither value directly.
  storedClass: string | null;
  liveClass: string | null;
  summary: string;
  records: ImpactRecord[];
};

// `sections` is ALWAYS 3 entries, ALWAYS breaking / changed / harmless, in that order.
export type ImpactSection = { severity: ImpactSeverity; columns: ImpactColumn[] };

export type ImpactReport = {
  v: 1;
  table: string;
  tableId: number;
  outcome: "changes" | "no_changes";
  sections: ImpactSection[];
  advisorySummary: ImpactAdvisory[];
  knownGaps: string[];
};

export type SchemaCheckResult =
  | {
      outcome: "diff";
      table: string;
      hasChanges: boolean;
      added: AddedColumn[];
      removed: RemovedColumn[];
      retyped: RetypedColumn[];
      live: ColumnFingerprintMap;
    }
  | { outcome: "baseline_required"; table: string; message: string; live: ColumnFingerprintMap }
  | { outcome: "table_missing"; table: string; message: string };

// `impact` is OPTIONAL by design: its PRESENCE (not an empty array) is what distinguishes
// "no findings" from "the report was not run". Never default it.
export type SchemaCheckResponse = SchemaCheckResult & { impact?: ImpactReport };

export type SyncChangeset = {
  v: 1;
  added: { column: string; liveType: string }[];
  removed: { column: string; storedType: string }[];
  retyped: { column: string; storedType: string; liveType: string }[];
};

export type TableSyncHistoryEntry = {
  id: number;
  table_id: number;
  ts: string;
  actor: string;
  kind: "baseline" | "diff";
  changeset: SyncChangeset | null;
  report: ImpactReport | null;
};

export type TableSyncHistory = {
  entries: TableSyncHistoryEntry[];
  droppedCount: number;
  lastDroppedTs: string | null;
  cap: number;
};

export type SchemaApplyResult =
  | {
      outcome: "applied";
      kind: "baseline" | "diff";
      table: string;
      tableId: number;
      recorded: true;
      historyId: number;
      droppedThisApply: number;
      columns: Record<string, string>;
      changeset: SyncChangeset | null;
      message: string;
    }
  | { outcome: "no_changes"; table: string; tableId: number; message: string }
  | { outcome: "stale"; table: string; tableId: number; message: string }
  | { outcome: "table_missing"; table: string; tableId: number; message: string };

export const checkTableSchema = async (tableId: number): Promise<SchemaCheckResponse> => {
  const response = await apiFetch(`${API_BASE}/api/tables/${tableId}/schema-check`);
  if (!response.ok) await throwForStatus(response, "Failed to check the table schema");
  return (await response.json()) as SchemaCheckResponse;
};

export const applyTableSchema = async (
  tableId: number,
  live: ColumnFingerprintMap,
): Promise<SchemaApplyResult> => {
  const response = await apiFetch(`${API_BASE}/api/tables/${tableId}/schema-apply`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ live }),
  });
  // A 409 here is the server's REFUSAL, not a failure. `stale` and `table_missing` are modelled
  // outcomes carrying operator-facing text that throwForStatus() would DESTROY: it reads only an
  // `{ error }` key (client.ts:97-118) and a 409 body has none, so the approved refusal message
  // would be replaced by the generic fallback below. Parsed as a result, not an error, so the
  // whole apply surface is one discriminated union on `outcome` — the shape the server already
  // models. 401/403/502 keep their existing error classes; 400/404 still throw.
  if (response.status === 409) return (await response.json()) as SchemaApplyResult;
  if (!response.ok) await throwForStatus(response, "Failed to apply the schema");
  return (await response.json()) as SchemaApplyResult;
};

export const listTableSyncHistory = async (tableId: number): Promise<TableSyncHistory> => {
  const response = await apiFetch(`${API_BASE}/api/tables/${tableId}/sync-history`);
  if (!response.ok) await throwForStatus(response, "Failed to load sync history");
  return (await response.json()) as TableSyncHistory;
};

export const deleteTableSyncHistoryEntry = async (
  tableId: number,
  entryId: number,
): Promise<void> => {
  const response = await apiFetch(
    `${API_BASE}/api/tables/${tableId}/sync-history/${entryId}`,
    { method: "DELETE" },
  );
  if (!response.ok) await throwForStatus(response, "Failed to delete the sync history entry");
};

// --- Exports (Phase 131) ---

export type { ExportJobStatus };

export type ExportJobDto = {
  id: string;
  status: ExportJobStatus;
  widgetId: number | null;
  dashboardId: number | null;
  rowsWritten: number;
  totalRows: number | null;
  fileBytes: number | null;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  expiresAt: string | null;
  compress: boolean;
  name: string | null;
  /** Phase 165: older servers omit it (= csv). */
  fileType?: ExportFileType;
  dashboardName: string | null;
  widgetTitle: string | null;
};

export type ExportFormat = "raw" | "formatted";
/** Phase 165: file type is NOT `format` (that is raw/formatted values). Absent = csv. */
export type ExportFileType = "csv" | "geojson";
export type ExportStartOptions = { compress: boolean; format: ExportFormat; name: string; fileType?: ExportFileType };
export type StartExportBody = {
  widgetId: number;
  filters: ActiveFilter[];
  spatialFilters?: SpatialFilter[];
  spatialTarget?: SpatialTarget;
  sortField?: string;
  sortDir?: "asc" | "desc";
  options: ExportStartOptions;
};

export const startExport = async (body: StartExportBody): Promise<ExportJobDto> => {
  const response = await apiFetch(`${API_BASE}/api/exports`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) await throwForStatus(response, "Failed to start export");
  const json = await response.json();
  return json.data as ExportJobDto;
};

export const getExportJob = async (id: string): Promise<ExportJobDto | null> => {
  const response = await apiFetch(`${API_BASE}/api/exports/${encodeURIComponent(id)}`);
  if (response.status === 404) return null;
  if (!response.ok) await throwForStatus(response, "Failed to load export");
  const json = await response.json();
  return json.data as ExportJobDto;
};

export const listExportJobs = async (): Promise<ExportJobDto[]> => {
  const response = await apiFetch(`${API_BASE}/api/exports`);
  if (!response.ok) await throwForStatus(response, "Failed to load exports");
  const json = await response.json();
  return json.data as ExportJobDto[];
};

export const cancelExportJob = async (id: string): Promise<ExportJobDto | null> => {
  const response = await apiFetch(`${API_BASE}/api/exports/${encodeURIComponent(id)}/cancel`, { method: "POST" });
  if (response.status === 409) return null;
  if (!response.ok) await throwForStatus(response, "Failed to cancel export");
  const json = await response.json();
  return json.data as ExportJobDto;
};

export const deleteExportJob = async (id: string): Promise<void> => {
  const response = await apiFetch(`${API_BASE}/api/exports/${encodeURIComponent(id)}`, { method: "DELETE" });
  if (response.status === 204 || response.status === 404) return;
  if (!response.ok) await throwForStatus(response, "Failed to delete export");
};

export const exportDownloadUrl = (id: string): string =>
  `${API_BASE}/api/exports/${encodeURIComponent(id)}/download`;

// A plain navigation to a 4xx JSON body would replace the SPA, so probe with a 1-byte Range request first.
export const preflightExportDownload = async (
  id: string,
): Promise<{ ok: true } | { ok: false; status: number; message: string }> => {
  const r = await apiFetch(exportDownloadUrl(id), { headers: { Range: "bytes=0-0" } });
  if (r.status === 206 || r.ok) {
    await r.body?.cancel().catch(() => {});
    return { ok: true };
  }
  let message = "Download failed.";
  try {
    const b = await r.json();
    if (b && typeof b.error === "string") message = b.error;
  } catch {
    // non-JSON body: keep fallback
  }
  return { ok: false, status: r.status, message };
};

/** 137: SSE over POST. Returns the raw Response; callers must check `ok` before reading the stream. Never retried. */
export const askAi = (body: AskRequest, signal: AbortSignal): Promise<Response> =>
  apiFetch(`${API_BASE}/api/ai/ask`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
    body: JSON.stringify(body),
    signal,
  });

export type AiDataAccess = "schema" | "query";
export const getAiConfig = async (): Promise<{ enabled: boolean; dataAccess?: AiDataAccess }> => {
  const r = await apiFetch(`${API_BASE}/api/ai/config`);
  if (!r.ok) return { enabled: false };
  const j = (await r.json()) as { enabled?: unknown; dataAccess?: unknown };
  if (j.enabled !== true) return { enabled: false };
  return j.dataAccess === "schema" || j.dataAccess === "query" ? { enabled: true, dataAccess: j.dataAccess } : { enabled: true };
};

// --- 149: answer rating + per-user AI prefs ---

export const AI_RATING_REASONS = ["wrong_data", "wrong_chart", "not_what_asked", "other"] as const;
export type AiRatingReason = (typeof AI_RATING_REASONS)[number];
export type AiAnswerRating = "up" | "down";

async function failFrom(r: Response, what: string): Promise<never> {
  const j = (await r.json().catch(() => ({}))) as { error?: string };
  throw new Error(j.error ?? `${what} failed (${r.status})`);
}

export const rateAiAnswer = async (
  answerId: number,
  body: { rating: AiAnswerRating | null; reasons?: AiRatingReason[]; note?: string },
): Promise<{ rating: AiAnswerRating | null }> => {
  const r = await apiFetch(`${API_BASE}/api/ai/answers/${answerId}/rating`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) return failFrom(r, "Rating");
  return (await r.json()) as { rating: AiAnswerRating | null };
};

export type AiPrefsDto = { showRatingButtons: boolean; approveFirst: boolean };

// --- 150: Approve changes first ---

export type AiProposalFailure = { index: number; label: string; stage: string; reasons: string[] };
export type AiProposalApplyDto = {
  outcome: "applied" | "partly_applied" | "none";
  accepted: unknown[];
  acceptedIndexes: number[];
  applied: string[];
  failed: AiProposalFailure[];
  unticked: string[];
};
export type AiProposalCall<T> = { ok: true; data: T } | { ok: false; status: number; code?: string; message?: string };

async function proposalCall<T>(url: string, body: unknown): Promise<AiProposalCall<T>> {
  const r = await apiFetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (r.ok) return { ok: true, data: (await r.json()) as T };
  const j = (await r.json().catch(() => ({}))) as { error?: string; code?: string; message?: string };
  return { ok: false, status: r.status, code: j.code, message: typeof j.error === "string" ? j.error : j.message };
}

/** Network failures throw (caller toasts and leaves the proposal pending); HTTP errors resolve as { ok: false }. */
export const applyAiProposal = async (
  answerId: number,
  body: { selected: number[]; snapshot: AskRequest["snapshot"] },
): Promise<AiProposalCall<AiProposalApplyDto>> => proposalCall(`${API_BASE}/api/ai/proposals/${answerId}/apply`, body);

export const rejectAiProposal = async (answerId: number): Promise<AiProposalCall<{ outcome: "rejected" }>> =>
  proposalCall(`${API_BASE}/api/ai/proposals/${answerId}/reject`, {});

// --- 155: Find insights - add one finding's pre-built chart (server re-checks it) ---
export type AiInsightAddDto =
  | { outcome: "added"; accepted: unknown[]; applied: string[]; headline: string; chart: string }
  | { outcome: "none"; failed: { label: string; stage: string; reasons: string[] }[] };
/** Network failures throw (caller toasts, finding stays addable); HTTP errors resolve as { ok: false }. */
export const addAiInsight = async (
  answerId: number,
  body: { index: number; snapshot: AskRequest["snapshot"] },
): Promise<AiProposalCall<AiInsightAddDto>> => proposalCall(`${API_BASE}/api/ai/insights/${answerId}/add`, body);

export const getAiPrefs = async (): Promise<AiPrefsDto> => {
  const r = await apiFetch(`${API_BASE}/api/ai/prefs`);
  if (!r.ok) return failFrom(r, "Loading AI preferences");
  return (await r.json()) as AiPrefsDto;
};

export const setAiPrefs = async (patch: Partial<AiPrefsDto>): Promise<AiPrefsDto> => {
  const r = await apiFetch(`${API_BASE}/api/ai/prefs`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  if (!r.ok) return failFrom(r, "Saving AI preferences");
  return (await r.json()) as AiPrefsDto;
};

// --- 141: Keep AI changes ---

export type KeepAiResult =
  | { ok: true; response: AiKeepResponse }
  | { ok: false; kind: "conflict" | "permission" | "invalid" | "failed"; message: string };

export const KEEP_GONE_MESSAGE = "This dashboard no longer exists, so nothing was saved. Unkept dashboards are removed when the server restarts or when they expire.";

/** Never throws, never retries (a retry could double-apply). */
export const keepAiChanges = async (dashboardId: number, body: AiKeepRequest): Promise<KeepAiResult> => {
  const failed: KeepAiResult = { ok: false, kind: "failed", message: KEEP_FAILED_MESSAGE };
  try {
    const response = await apiFetch(`${API_BASE}/api/dashboards/${dashboardId}/ai-keep`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (response.ok) {
      return { ok: true, response: (await response.json()) as AiKeepResponse };
    }
    let json: { code?: unknown; error?: unknown } = {};
    try {
      const parsed = await response.json();
      if (parsed && typeof parsed === "object") json = parsed as typeof json;
    } catch {
      return failed;
    }
    const text = typeof json.error === "string" && json.error ? json.error : null;
    if (response.status === 409 && json.code === AI_KEEP_ERROR_CODES.conflict) {
      return { ok: false, kind: "conflict", message: KEEP_CONFLICT_MESSAGE };
    }
    if (response.status === 403 && (json.code === AI_KEEP_ERROR_CODES.permission || json.code === "PERMISSION_DENIED")) {
      return { ok: false, kind: "permission", message: text ?? "You can't save AI changes." };
    }
    if ((response.status === 400 || response.status === 422) && json.code === AI_KEEP_ERROR_CODES.invalid) {
      return { ok: false, kind: "invalid", message: text ?? KEEP_FAILED_MESSAGE };
    }
    // The dashboard is gone, e.g. an unkept build removed by a server restart or the TTL sweep: "try again" can't help.
    if (response.status === 404) return { ok: false, kind: "invalid", message: KEEP_GONE_MESSAGE };
    return failed;
  } catch {
    return failed;
  }
};

// ---- Phase 142 (AIGOV-V20-05): AI activity (audit read API, never row values) ----
export type AiAuditKind = "ask" | "generate" | "keep" | "mcp" | "insights"; // mcp: a Claude Desktop build (Phase 143); 155: Find insights run
export type AiAuditDashboardState = "live" | "pending" | "deleted" | "none";
export type AiAuditRowDto = {
  id: number;
  ts: number;
  username: string;
  dashboardId: number | null;
  dashboardName: string | null;
  dashboardState: AiAuditDashboardState;
  kind: AiAuditKind;
  question: string;
  summary: string | null;
  outcome: string | null;
  outcomeDetail: string | null;
  steps: number | null;
  durationMs: number | null;
  rating: AiAnswerRating | null;
};
export type AiAuditListDto = { rows: AiAuditRowDto[]; total: number; page: number; pageSize: 50 };
export type AiAuditDetailDto = Omit<AiAuditRowDto, "question"> & {
  viewerAi?: ViewerAiMode | null; // 152: set only for users without edit rights
  question: string;
  ratingReasons: string[] | null;
  ratingNote: string | null;
  answerText: string | null;
  provider: string | null;
  model: string | null;
  dataAccess: string | null;
  allowListVersion: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  tools: { name: string; result: string; stage?: string; reasons?: string[] }[] | null;
  changes:
    | { applied?: string[]; rejected?: { label: string; stage: string; reasons: string[] }[]; unticked?: string[]; proposed?: string[]; findings?: { headline: string; chart: string }[]; added?: string[] }
    | { added?: unknown; edited?: unknown; removed?: unknown }
    | null;
  queries: { sql: string; rowCount?: number; durationMs?: number; outcome?: string; reason?: string }[] | null;
};
export type AiAuditDashboardsDto = {
  dashboards: { id: number; name: string | null; state: AiAuditDashboardState }[];
};

export const listAiAudit = async (
  q: { from?: number; to?: number; outcomes?: string[]; dashboardId?: number; page?: number; rating?: "up" | "down" | "none"; kind?: AiAuditKind },
  signal?: AbortSignal,
): Promise<AiAuditListDto> => {
  const p = new URLSearchParams();
  if (q.from !== undefined) p.set("from", String(q.from));
  if (q.to !== undefined) p.set("to", String(q.to));
  if (q.outcomes && q.outcomes.length > 0) p.set("outcome", q.outcomes.join(","));
  if (q.dashboardId !== undefined) p.set("dashboardId", String(q.dashboardId));
  if (q.page !== undefined) p.set("page", String(q.page));
  if (q.rating) p.set("rating", q.rating);
  if (q.kind) p.set("kind", q.kind);
  const qs = p.toString();
  const response = await apiFetch(`${API_BASE}/api/ai/audit${qs ? `?${qs}` : ""}`, { signal });
  if (!response.ok) throw new Error(`Failed to load AI activity (${response.status})`);
  return (await response.json()) as AiAuditListDto;
};

/** MCP connector (143): ops an MCP client (Claude Desktop) built for this dashboard; the server hands them over once. */
// Phase 143: mode "new" = Claude built this (unkept) dashboard; "edit" = Claude changed a saved one.
export type McpHandoffDto = { prompt: string; answer: string; ops: AiOp[]; applied: string[]; mode?: "new" | "edit";
  /** 145: server-held Keep baseline for a Claude Desktop edit. */
  baselineVersion?: number;
};
export const getMcpHandoff = async (sessionId: string, dashboardId: number): Promise<McpHandoffDto | null> => {
  const response = await apiFetch(`${API_BASE}/api/mcp/sessions/${encodeURIComponent(sessionId)}/handoff?dashboardId=${dashboardId}`);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Failed to load the Claude Desktop changes (${response.status})`);
  return (await response.json()) as McpHandoffDto;
};

// Phase 143 (AIMCP-V20-04): personal access tokens for the Claude Desktop connector.
export type McpTokenDto = { id: number; name: string; createdAt: string; lastUsedAt: string | null; expiresAt: string };
export type McpTokenCreatedDto = { id: number; token: string; name: string; expiresAt: string };

const mcpTokenError = async (response: Response, fallback: string): Promise<Error> => {
  const json = await response.json().catch(() => ({}));
  return new Error(typeof json?.error === "string" ? json.error : `${fallback} (${response.status})`);
};

export const listMcpTokens = async (): Promise<McpTokenDto[]> => {
  const response = await apiFetch(`${API_BASE}/api/mcp/tokens`);
  if (!response.ok) throw await mcpTokenError(response, "Failed to load access tokens");
  return ((await response.json()) as { tokens: McpTokenDto[] }).tokens;
};

export const createMcpToken = async (name: string): Promise<McpTokenCreatedDto> => {
  const response = await apiFetch(`${API_BASE}/api/mcp/tokens`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  });
  if (!response.ok) throw await mcpTokenError(response, "Failed to create the access token");
  return (await response.json()) as McpTokenCreatedDto;
};

export const revokeMcpToken = async (id: number): Promise<void> => {
  const response = await apiFetch(`${API_BASE}/api/mcp/tokens/${id}`, { method: "DELETE" });
  if (!response.ok) throw await mcpTokenError(response, "Failed to revoke the access token");
};

export const getAiAuditEntry = async (id: number, signal?: AbortSignal): Promise<AiAuditDetailDto> => {
  const response = await apiFetch(`${API_BASE}/api/ai/audit/${id}`, { signal });
  if (!response.ok) throw new Error(`Failed to load AI activity (${response.status})`);
  return (await response.json()) as AiAuditDetailDto;
};

export const listAiAuditDashboards = async (
  q: { from?: number; to?: number },
  signal?: AbortSignal,
): Promise<AiAuditDashboardsDto> => {
  const p = new URLSearchParams();
  if (q.from !== undefined) p.set("from", String(q.from));
  if (q.to !== undefined) p.set("to", String(q.to));
  const qs = p.toString();
  const response = await apiFetch(`${API_BASE}/api/ai/audit/dashboards${qs ? `?${qs}` : ""}`, { signal });
  if (!response.ok) throw new Error(`Failed to load AI activity (${response.status})`);
  return (await response.json()) as AiAuditDashboardsDto;
};
