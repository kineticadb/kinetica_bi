import Database from "better-sqlite3";
import path from "path";
import fs from "fs";
import { ColumnDisplayConfigRow, CustomMetricRow, Dashboard, DashboardDynamicView, DashboardLayer, DashboardTableView, Table, Widget } from "./types";
import { seedRbac } from "./lib/rbacSeed";
import { DEFAULT_VIEWER_AI_MODE, isViewerAiMode } from "@kinetica-bi/shared";
// v1.25 Phase 124 (SSYNC-V125-06/-09/-10/-11/-12): type-only import for loadColumnRefsInput's
// return shape. No value import from this module — db.ts stays the SELECT-only data layer.
import type { ColumnRefsInput } from "./lib/columnRefs";
// v1.25 Phase 125 (SSYNC-V125-16/-17): type-only import for the stored report shape.
// No value import — db.ts must not start depending on the impact composer.
import type { ImpactReport } from "./lib/schemaImpact";

const ensureDir = (dbPath: string) => {
  // Skip directory creation for in-memory databases used in tests.
  if (dbPath === ":memory:") return;
  const dir = path.dirname(dbPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
};

const SCHEMA_DDL = `
  CREATE TABLE IF NOT EXISTS dashboards (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    description TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS tables (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    schema TEXT NOT NULL DEFAULT '',
    description TEXT,
    columns TEXT NOT NULL DEFAULT '{}',
    -- v1.25 Phase 122 (SSYNC-V125-02): precise per-column type fingerprint from
    -- /show/table's type_schemas + properties. NULL = snapshot predates precise
    -- capture (INFORMATION_SCHEMA reported character(256) for char1/char4/char16
    -- alike, so old values are WRONG about width, not merely lossy). Written by
    -- Phase 125's apply, never by a check.
    columns_fingerprint TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS dashboard_tables (
    dashboard_id INTEGER NOT NULL REFERENCES dashboards(id) ON DELETE CASCADE,
    table_id INTEGER NOT NULL REFERENCES tables(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (dashboard_id, table_id)
  );

  CREATE TABLE IF NOT EXISTS dashboard_table_views (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    dashboard_id INTEGER NOT NULL REFERENCES dashboards(id) ON DELETE CASCADE,
    table_id INTEGER NOT NULL REFERENCES tables(id) ON DELETE CASCADE,
    view_name TEXT NOT NULL,
    filter_clause TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    error_message TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS widgets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    dashboard_id INTEGER NOT NULL REFERENCES dashboards(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    type TEXT NOT NULL,
    position INTEGER NOT NULL DEFAULT 0,
    config TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS sessions (
    sid TEXT PRIMARY KEY,
    username TEXT NOT NULL,
    ciphertext BLOB NOT NULL,
    iv BLOB NOT NULL,
    auth_tag BLOB NOT NULL,
    kinetica_url TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_used_at TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at TEXT NOT NULL,
    credential_type TEXT NOT NULL DEFAULT 'password',
    id_token_ciphertext BLOB,
    id_token_iv BLOB,
    id_token_auth_tag BLOB
  );
  CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions (expires_at);
  CREATE INDEX IF NOT EXISTS idx_sessions_username ON sessions (username);

  -- Phase 12: dashboard_layers added in v1.2; CREATE TABLE IF NOT EXISTS handles both new and existing deployments
  -- Phase 19 (v1.4 CONFIG-V14-01): info popup columns added inline so fresh installs get them as part of CREATE TABLE.
  -- Existing v1.2/v1.3 deployments are migrated by the PRAGMA-guarded ALTER block below (mirrors v1.0→v1.1 sessions migration at lines 101-124).
  CREATE TABLE IF NOT EXISTS dashboard_layers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    dashboard_id INTEGER NOT NULL REFERENCES dashboards(id) ON DELETE CASCADE,
    -- table_id: soft FK (no REFERENCES) — layers survive table deletion; frontend renders error badge.
    -- Phase 35 lock: stays NOT NULL even for dv-bound layers — caller sets table_id = dv.source_table_id
    -- (NOT null) so drill-down + filter-bar code paths keep working; buildWmsParams precedence routes
    -- the LAYERS-swap to dv vs table at render time.
    table_id INTEGER NOT NULL,
    layer_type TEXT NOT NULL CHECK(layer_type = 'KineticaWms'),
    position INTEGER NOT NULL DEFAULT 0,
    config TEXT NOT NULL DEFAULT '{}',
    info_enabled INTEGER NOT NULL DEFAULT 1,
    info_columns TEXT,
    info_template TEXT,
    -- v1.6 Phase 35 (DV-V16-13): per-layer dynamic-view binding. Logical FK to
    -- dashboard_dynamic_views.id; NO REFERENCES — soft FK matching table_id rationale (layer
    -- survives dv deletion; renderer detects orphan and omits the layer from the WMS stack).
    -- NULL = layer is table/filter-view bound (existing routing). No DEFAULT — NULL is the
    -- empty signal; existing v1.5 rows MUST NOT be auto-bound to any dv.
    dynamic_view_id INTEGER,
    -- v1.7 Phase 38 (SCHEMA-V17-01): classbreak + track config JSON columns. Both nullable
    -- TEXT (NULL = "not yet configured"). The PRAGMA-guarded ALTER block below migrates
    -- existing v1.4/v1.5/v1.6 deployments; this CREATE TABLE block covers fresh installs.
    cb_config TEXT,
    track_config TEXT,
    -- v1.18 Phase 93 (FSCOPE-V118-02): per-layer filter scope as JSON string. NULL = not
    -- configured = accept-all. Mirrors cb_config / track_config TEXT NULL pattern.
    filter_scope TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_dashboard_layers_dashboard_id ON dashboard_layers (dashboard_id);

  -- Phase 32 (v1.6 DV-V16-01): dynamic views — saved SQL templates that re-materialize
  -- on top of an existing filter view. columns_json is refreshed on successful Preview /
  -- Save (the phase context D3); refreshed when template_sql changes (Plan 02 update endpoint).
  -- name is the user-facing label (unique per dashboard); the actual materialized Kinetica
  -- view name is computed at runtime via buildDynamicViewName() — NOT stored.
  CREATE TABLE IF NOT EXISTS dashboard_dynamic_views (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    dashboard_id INTEGER NOT NULL REFERENCES dashboards(id) ON DELETE CASCADE,
    source_table_id INTEGER NOT NULL REFERENCES tables(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    template_sql TEXT NOT NULL,
    max_records INTEGER NOT NULL DEFAULT 100000, -- 0 = unlimited (no row cap)
    columns_json TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_dashboard_dynamic_views_dashboard_id ON dashboard_dynamic_views (dashboard_id);

  -- v1.7 → v1.8 RBAC (SCHEMA-V18-01): app-local role registry. Three wholly-new tables
  -- (no ALTER needed — CREATE TABLE IF NOT EXISTS covers both fresh installs and existing
  -- v1.7 deployments). Seeded idempotently by seedRbac() in createDb (INSERT OR IGNORE).
  -- Username is the Kinetica/OIDC username; NO local users table (identity is external).
  -- Usernames are stored LOWERCASED in user_roles (Phase 46 context: OIDC casing is inconsistent;
  -- case-insensitive matching prevents silent role-assignment breakage).
  CREATE TABLE IF NOT EXISTS roles (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    description TEXT NOT NULL DEFAULT '',
    built_in INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Role → permission mapping (many-to-many). permission is a code-catalog string
  -- (lib/permissions.ts), intentionally NOT a FK; no permissions table in v1.8 per
  -- Phase 46 context. Editable by user admin in Phase 50, including for built-in roles.
  CREATE TABLE IF NOT EXISTS role_permissions (
    role_id INTEGER NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
    permission TEXT NOT NULL,
    PRIMARY KEY (role_id, permission)
  );

  -- Username → role assignment (many-to-many). username stored LOWERCASED.
  -- Multiple roles per user → union of permissions (resolved in rbacDb.ts Plan 46-03).
  CREATE TABLE IF NOT EXISTS user_roles (
    username TEXT NOT NULL,
    role_id INTEGER NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (username, role_id)
  );
  CREATE INDEX IF NOT EXISTS idx_user_roles_username ON user_roles (username);

  -- v1.8 RBAC seed history (addendum 2026-06-05): tracks which (role_name, permission)
  -- default mappings have EVER been seeded. This table implements the
  -- operator-removal-survival contract:
  --   Boot 1 → INSERT OR IGNORE into history (changes=1) → INSERT OR IGNORE into role_permissions.
  --   Operator deletes a role_permissions row → next boot: history row already exists
  --   (changes=0) → mapping NOT re-inserted (removal survives restart).
  --   Future release adds a new permission to a role's defaults → no history row
  --   (changes=1) → seeded exactly once.
  -- Intentionally stores role_name TEXT (not role_id FK) so history survives a hypothetical
  -- role drop + re-create without orphaning. role_name uniqueness is enforced by the roles
  -- table's UNIQUE constraint, so the (role_name, permission) composite PK is stable.
  CREATE TABLE IF NOT EXISTS rbac_seed_history (
    role_name TEXT NOT NULL,
    permission TEXT NOT NULL,
    PRIMARY KEY (role_name, permission)
  );

  -- Phase 47 (v1.8): durable login history independent of session GC. Upserted on every
  -- successful login (password + OIDC). Username LOWERCASED (Phase 46 convention). Feeds
  -- GET /api/users union + Phase 49 last-seen. CREATE TABLE IF NOT EXISTS covers existing deployments.
  CREATE TABLE IF NOT EXISTS known_users (
    username TEXT PRIMARY KEY,
    first_seen TEXT NOT NULL DEFAULT (datetime('now')),
    last_seen  TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Phase 50 (v1.8 AUDIT-V18-01): RBAC mutation audit log. Every role assign, revoke,
  -- mapping-save, role-create, and role-delete writes one row AND emits one OBS-01
  -- JSON log line (via emitRbacAudit helper in lib/rbacAudit.ts).
  -- before_json/after_json capture state before and after the mutation (null where
  -- not applicable — e.g. before_json=null for role_created).
  CREATE TABLE IF NOT EXISTS rbac_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL DEFAULT (datetime('now')),
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    target TEXT NOT NULL,
    before_json TEXT,
    after_json TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_rbac_audit_ts ON rbac_audit (ts);
  CREATE INDEX IF NOT EXISTS idx_rbac_audit_actor ON rbac_audit (actor);

  -- v2.0 Phase 135 (AIGOV-V20-04, D-09): one row per AI answer; never row values; also the cap counter (D-12/D-13).
  CREATE TABLE IF NOT EXISTS ai_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts_ms INTEGER NOT NULL,
    username TEXT NOT NULL,
    dashboard_id INTEGER,
    request_id TEXT,
    question TEXT NOT NULL,
    answer_text TEXT,
    status TEXT NOT NULL DEFAULT 'running',
    outcome TEXT,
    outcome_detail TEXT,
    counted INTEGER NOT NULL DEFAULT 1,
    provider TEXT, model TEXT, data_access TEXT, allow_list_version TEXT,
    steps INTEGER, input_tokens INTEGER, output_tokens INTEGER,
    tools_json TEXT,
    changes_json TEXT,
    duration_ms INTEGER,
    queries_json TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_ai_audit_ts ON ai_audit (ts_ms);
  CREATE INDEX IF NOT EXISTS idx_ai_audit_user_ts ON ai_audit (username, ts_ms);

  -- v2.0 Phase 139 (AISAFE-V20-06, D-14/D-16): live AI session dynamic views. Names/ids only - never credentials or the
  -- view definition (its filters hold user values). Powers the per-session cap, the logout drop and the boot sweep.
  CREATE TABLE IF NOT EXISTS ai_session_views (
    view_name TEXT PRIMARY KEY,
    sid TEXT NOT NULL,
    username TEXT NOT NULL,
    dashboard_id INTEGER NOT NULL,
    nonce TEXT NOT NULL,
    temp_id INTEGER NOT NULL,
    gen INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_ai_session_views_sid ON ai_session_views (sid);

  -- v2.2 Phase 149 (FEEDBACK-V22-01): per-user AI preferences, one column per preference (Phase 150 adds approve_first by ALTER).
  CREATE TABLE IF NOT EXISTS ai_user_prefs (username TEXT PRIMARY KEY, show_rating_buttons INTEGER NOT NULL DEFAULT 1, updated_ms INTEGER NOT NULL);

  -- v1.10 Phase 55 (ACCESS-V110-02): per-dashboard view-access grants. App-local
  -- visibility layer (Kinetica creds remain the data authority). Single table with a
  -- grantee_type discriminator covers BOTH user grants (lowercased free-form username —
  -- pre-provisioning allowed, intentionally NOT FK-constrained to known_users) and role
  -- grants (role NAME, not id, so a role drop+recreate does not orphan). Cascade on
  -- dashboard delete via FK ON DELETE CASCADE (matches dashboard_tables). CREATE TABLE IF
  -- NOT EXISTS covers fresh + existing deployments — no destructive migration.
  -- NOTE: foreign_keys PRAGMA is NOT enabled globally in this app (only WAL is set);
  -- the FK ON DELETE CASCADE is defined for schema correctness and future-proofing.
  -- Actual grant cleanup on dashboard delete is handled explicitly in deleteDashboard()
  -- (see below) to ensure cascade fires regardless of PRAGMA state.
  CREATE TABLE IF NOT EXISTS dashboard_access_grants (
    dashboard_id INTEGER NOT NULL REFERENCES dashboards(id) ON DELETE CASCADE,
    grantee_type TEXT NOT NULL CHECK(grantee_type IN ('user','role')),
    grantee TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (dashboard_id, grantee_type, grantee)
  );
  CREATE INDEX IF NOT EXISTS idx_dashboard_access_grants_dashboard_id ON dashboard_access_grants (dashboard_id);

  -- v1.15 Phase 75 (COLCFG-V115-01): global per-table column display config.
  -- Keyed by (table_id, column_name). label NULL = use raw column name.
  -- format_spec is JSON-encoded FormatSpec (NULL = no formatting). JSON-in-TEXT
  -- mirrors dashboard_dynamic_views.columns_json. CREATE TABLE IF NOT EXISTS covers
  -- fresh + existing installs (new table, no rows to migrate, no ALTER needed).
  CREATE TABLE IF NOT EXISTS column_display_config (
    table_id INTEGER NOT NULL,
    column_name TEXT NOT NULL,
    label TEXT,
    format_spec TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (table_id, column_name)
  );
  CREATE INDEX IF NOT EXISTS idx_column_display_config_table_id ON column_display_config (table_id);

  -- v1.19 Phase 99 (METRIC-V119-01/02): per-table custom metric definitions.
  -- Each metric is a named SQL aggregate expression reusable across all dashboards
  -- using a given table. id is an opaque autoincrement key so Phase 100 widget
  -- references survive label/expression edits -- deliberate divergence from the
  -- column_display_config PUT-upsert-by-name pattern. format_spec is JSON-as-TEXT
  -- (NULL = no metric-level format), matching the column_display_config null-guard.
  -- UNIQUE(table_id, label) enforces unique label per table (the 409 source).
  -- CREATE TABLE IF NOT EXISTS covers fresh + existing installs (no ALTER needed).
  CREATE TABLE IF NOT EXISTS custom_metrics (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    table_id INTEGER NOT NULL,
    label TEXT NOT NULL,
    expression TEXT NOT NULL,
    format_spec TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(table_id, label)
  );
  CREATE INDEX IF NOT EXISTS idx_custom_metrics_table_id ON custom_metrics (table_id);

  -- v1.16 Phase 81 (BRANDFND-01): global singleton brand configuration.
  -- Single row enforced by CHECK(id = 1) + INSERT OR IGNORE seed. Follows the
  -- column_display_config (v1.15) JSON-blob pattern: config_json holds the full
  -- BrandConfig object (token overrides, fonts, app name, custom CSS) so token
  -- additions never require a schema migration. Logo stored as base64 TEXT (not
  -- BLOB) for clean better-sqlite3 round-trips, consistent with the JSON-blob
  -- approach. CREATE TABLE IF NOT EXISTS covers fresh + existing deployments
  -- (brand_config is a NEW v1.16 table — no ALTER/PRAGMA migration needed).
  CREATE TABLE IF NOT EXISTS brand_config (
    id          INTEGER PRIMARY KEY CHECK(id = 1),
    config_json TEXT NOT NULL DEFAULT '{}',
    logo_data   TEXT,
    logo_mime   TEXT,
    logo_updated_at TEXT,
    logo_dark_data TEXT,
    logo_dark_mime TEXT,
    logo_dark_updated_at TEXT,
    favicon_data TEXT,
    favicon_mime TEXT,
    favicon_updated_at TEXT,
    updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
    updated_by  TEXT
  );

  -- v2.4 Phase 162 (ADDR-V24-05): address search (geocoder) provider + URL.
  -- Singleton like brand_config (CHECK(id = 1) + INSERT OR IGNORE seed). No CHECK on
  -- provider: it is validated in code, so adding a provider later is a code change only.
  -- url is the self-hosted base URL; it is kept when the provider is switched away.
  CREATE TABLE IF NOT EXISTS geocoder_config (
    id          INTEGER PRIMARY KEY CHECK (id = 1),
    provider    TEXT NOT NULL DEFAULT 'off',
    url         TEXT,
    updated_at  TEXT,
    updated_by  TEXT,
    -- 162-07: "Suggestions while typing" (1 = on, the default).
    suggestions INTEGER NOT NULL DEFAULT 1
  );

  -- v1.25 Phase 125 (SSYNC-V125-16/-17): per-table sync history. Shape copied from
  -- rbac_audit (autoincrement id, ts defaulting to datetime('now'), an actor column,
  -- JSON payload columns, an index on what is actually queried).
  --
  -- 'kind' is 'baseline' or 'diff'. A BASELINE apply establishes the first precise
  -- fingerprint on an old-format snapshot and carries no changeset and no report, so
  -- both JSON columns are NULL for it -- it is recorded because it explains why earlier
  -- checks could not diff types (Phase 122's baseline-before-diff rule). A NO-OP apply
  -- is never recorded at all and therefore has no 'kind' value here.
  --
  -- report_json stores JSON.stringify(ImpactReport) VERBATIM. Phase 124 built that type
  -- JSON-serialisable with a byte-stable sort precisely so it could land here unchanged;
  -- nothing in this layer re-sorts, re-formats or re-keys it.
  --
  -- The index is (table_id, id DESC) because every read is "this table's entries, newest
  -- first" and every cap sweep is "this table's ids, newest first". Ordering is by 'id',
  -- NOT by 'ts': datetime('now') has one-second resolution, so two applies inside the same
  -- second tie on ts, and AUTOINCREMENT id is the only stable tiebreaker.
  --
  -- NO PRAGMA-guarded ALTER accompanies these two: they are NEW tables, so
  -- CREATE TABLE IF NOT EXISTS alone covers fresh installs AND existing deployments
  -- (the brand_config precedent above). Do not go looking for a missing migration.
  CREATE TABLE IF NOT EXISTS table_sync_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    table_id INTEGER NOT NULL REFERENCES tables(id) ON DELETE CASCADE,
    ts TEXT NOT NULL DEFAULT (datetime('now')),
    actor TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('baseline','diff')),
    changeset_json TEXT,
    report_json TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_table_sync_history_table_id ON table_sync_history (table_id, id DESC);

  -- The "older entries were dropped" fact, per table. It lives in its OWN table rather
  -- than on a history row for one reason that decides it: ROADMAP criterion 5 lets the
  -- operator delete ANY single entry, so a counter carried on an entry (even the newest)
  -- would vanish the moment that entry was deleted, and the operator would silently go
  -- back to believing they are seeing everything. It is also deliberately NOT a column on
  -- 'tables': keeping it out of that row leaves the 'Table' type, 'mapTable' and the
  -- dashboard-export payload at zero diff, the same discipline Phase 122 used for
  -- columns_fingerprint.
  --
  -- dropped_count is CUMULATIVE and monotonic. It is never decremented, including when
  -- the operator deletes entries by hand -- it records what the CAP removed, which is a
  -- different fact from how many entries are present now.
  CREATE TABLE IF NOT EXISTS table_sync_history_meta (
    table_id INTEGER PRIMARY KEY REFERENCES tables(id) ON DELETE CASCADE,
    dropped_count INTEGER NOT NULL DEFAULT 0,
    last_dropped_ts TEXT
  );

  -- v1.26 Phase 128: export job registry. NEW table, so CREATE TABLE IF NOT EXISTS alone
  -- covers fresh and existing installs. No FK on dashboard_id/widget_id so deleting a widget
  -- never cascades away history. sid is the session lookup key ONLY -- credentials are never
  -- stored (D-17). Terminal writes are guarded (see finalizeExportJob).
  CREATE TABLE IF NOT EXISTS export_jobs (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL,
    sid TEXT NOT NULL,
    dashboard_id INTEGER,
    widget_id INTEGER,
    status TEXT NOT NULL DEFAULT 'queued'
      CHECK(status IN ('queued','running','complete','failed','cancelled','session_expired')),
    error_code TEXT,
    error_message TEXT,
    total_rows INTEGER,
    rows_written INTEGER NOT NULL DEFAULT 0,
    file_path TEXT,
    file_bytes INTEGER,
    spec_json TEXT NOT NULL,
    options_json TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    started_at TEXT,
    finished_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_export_jobs_user ON export_jobs (username, created_at DESC);

  -- v2.0 Phase 143 (AIMCP-V20-04): personal access tokens for the Claude Desktop connector. The user's Kinetica
  -- password is encrypted with a key derived from the token itself (never stored), so a row alone cannot be used.
  CREATE TABLE IF NOT EXISTS mcp_tokens (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    public_id TEXT NOT NULL UNIQUE,
    username TEXT NOT NULL,
    name TEXT NOT NULL,
    token_hash BLOB NOT NULL,
    salt BLOB NOT NULL,
    ciphertext BLOB NOT NULL,
    iv BLOB NOT NULL,
    auth_tag BLOB NOT NULL,
    kinetica_url TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_used_at TEXT,
    expires_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_mcp_tokens_user ON mcp_tokens (username);
  -- Sessions a token opened, so revoking the token ends them too.
  CREATE TABLE IF NOT EXISTS mcp_token_sessions (
    sid TEXT PRIMARY KEY,
    token_id INTEGER NOT NULL
  );
`;

export const createDb = (dbPath: string): Database.Database => {
  ensureDir(dbPath);
  const instance = new Database(dbPath);
  instance.pragma("journal_mode = WAL");
  instance.exec(SCHEMA_DDL);

  // v1.0 → v1.1 migration: add credential_type + id_token_* columns to existing
  // sessions tables that predate v1.1. CREATE TABLE IF NOT EXISTS above does NOT
  // alter an existing table, so for v1.0 deployments we issue idempotent
  // ALTER TABLE ADD COLUMN statements guarded by PRAGMA table_info.
  // (PITFALLS I-02 — missing column = #1 "login works, everything else fails";
  //  PITFALLS M-02 — runs at boot before app.listen, never mid-flight.)
  const cols = instance
    .prepare("PRAGMA table_info(sessions)")
    .all() as Array<{ name: string }>;
  const colNames = new Set(cols.map((c) => c.name));
  const auditCols = new Set((instance.prepare("PRAGMA table_info(ai_audit)").all() as Array<{ name: string }>).map((c) => c.name));
  if (!auditCols.has("queries_json")) instance.exec("ALTER TABLE ai_audit ADD COLUMN queries_json TEXT"); // 140 D-12
  if (!auditCols.has("kind")) instance.exec("ALTER TABLE ai_audit ADD COLUMN kind TEXT"); // 142 D-20: ask | generate | keep (NULL = legacy, derived on read)
  if (!auditCols.has("rating")) instance.exec("ALTER TABLE ai_audit ADD COLUMN rating TEXT"); // 149: answer rating 'up' | 'down' | NULL
  if (!auditCols.has("rating_reasons")) instance.exec("ALTER TABLE ai_audit ADD COLUMN rating_reasons TEXT"); // 149: JSON array of reason codes
  if (!auditCols.has("rating_note")) instance.exec("ALTER TABLE ai_audit ADD COLUMN rating_note TEXT"); // 149: user text, never logged
  if (!auditCols.has("viewer_ai")) instance.exec("ALTER TABLE ai_audit ADD COLUMN viewer_ai TEXT"); // 152: mode at ask time for users without edit rights; NULL for editors
  if (!auditCols.has("rated_ts_ms")) instance.exec("ALTER TABLE ai_audit ADD COLUMN rated_ts_ms INTEGER"); // 149
  const prefCols = new Set((instance.prepare("PRAGMA table_info(ai_user_prefs)").all() as Array<{ name: string }>).map((c) => c.name));
  if (!prefCols.has("approve_first")) instance.exec("ALTER TABLE ai_user_prefs ADD COLUMN approve_first INTEGER NOT NULL DEFAULT 0"); // 150 APPROVE-V22-01
  instance.exec("CREATE INDEX IF NOT EXISTS idx_ai_audit_dash_ts ON ai_audit (dashboard_id, ts_ms)");
  if (!colNames.has("credential_type")) {
    instance.exec(
      "ALTER TABLE sessions ADD COLUMN credential_type TEXT NOT NULL DEFAULT 'password'"
    );
  }
  if (!colNames.has("id_token_ciphertext")) {
    instance.exec("ALTER TABLE sessions ADD COLUMN id_token_ciphertext BLOB");
  }
  if (!colNames.has("id_token_iv")) {
    instance.exec("ALTER TABLE sessions ADD COLUMN id_token_iv BLOB");
  }
  if (!colNames.has("id_token_auth_tag")) {
    instance.exec("ALTER TABLE sessions ADD COLUMN id_token_auth_tag BLOB");
  }

  // v1.3 → v1.4 migration: add info_enabled / info_columns / info_template columns to existing
  // dashboard_layers tables that predate v1.4 (CONFIG-V14-01). CREATE TABLE IF NOT EXISTS above
  // does NOT alter an existing table, so for v1.2/v1.3 deployments we issue idempotent
  // ALTER TABLE ADD COLUMN statements guarded by PRAGMA table_info.
  // Pattern verbatim from the v1.0→v1.1 sessions migration above (PITFALLS M-02 lock — runs at
  // boot before app.listen, never mid-flight; first ALTER picks DEFAULT 1 for existing rows
  // so all pre-v1.4 layers opt in to info popup automatically).
  const layerCols = instance
    .prepare("PRAGMA table_info(dashboard_layers)")
    .all() as Array<{ name: string }>;
  const layerColNames = new Set(layerCols.map((c) => c.name));
  if (!layerColNames.has("info_enabled")) {
    instance.exec(
      "ALTER TABLE dashboard_layers ADD COLUMN info_enabled INTEGER NOT NULL DEFAULT 1"
    );
  }
  if (!layerColNames.has("info_columns")) {
    instance.exec("ALTER TABLE dashboard_layers ADD COLUMN info_columns TEXT");
  }
  if (!layerColNames.has("info_template")) {
    instance.exec("ALTER TABLE dashboard_layers ADD COLUMN info_template TEXT");
  }

  // v1.5 → v1.6 migration: add dynamic_view_id column to existing dashboard_layers tables
  // that predate Phase 35 (DV-V16-13). No DEFAULT — NULL is the empty signal (existing rows
  // must NOT be auto-bound to any dynamic-view). PRAGMA-guard pattern verbatim mirror of the
  // info_* block above (PITFALLS M-02 — runs at boot before app.listen, never mid-flight).
  if (!layerColNames.has("dynamic_view_id")) {
    instance.exec("ALTER TABLE dashboard_layers ADD COLUMN dynamic_view_id INTEGER");
  }

  // v1.6 → v1.7 migration (SCHEMA-V17-01): add cb_config + track_config JSON columns to
  // existing dashboard_layers tables that predate Phase 38. Mirrors v1.4 info_* + v1.6
  // dynamic_view_id PRAGMA-guarded ALTER pattern above. Both nullable TEXT — NULL signals
  // "not yet configured"; backward-compat readers (wmsUrlBuilder Phase 38-02 cb_raster
  // branch) coalesce null → EMPTY_CB_CONFIG via lib/cbConfig.ts.
  // Acceptance: second server restart against a v1.7 database is a no-op (PRAGMA guard
  // prevents double-ALTER; matches the established info_* / dynamic_view_id idempotency).
  if (!layerColNames.has("cb_config")) {
    instance.exec("ALTER TABLE dashboard_layers ADD COLUMN cb_config TEXT");
  }
  if (!layerColNames.has("track_config")) {
    instance.exec("ALTER TABLE dashboard_layers ADD COLUMN track_config TEXT");
  }
  // v1.18 Phase 93 (FSCOPE-V118-02): add filter_scope TEXT column to existing deployments.
  // Idempotent: second boot is a no-op (PRAGMA guard prevents double-ALTER).
  if (!layerColNames.has("filter_scope")) {
    instance.exec("ALTER TABLE dashboard_layers ADD COLUMN filter_scope TEXT");
  }

  // v1.20 Phase 106 (FSET-V120-02/03): add filter_display_mode TEXT to existing dashboards.
  // NULL = unconfigured = default 'topbar' (mirrors filter_scope NULL = accept-all).
  // Idempotent: PRAGMA guard makes a second boot a no-op (no double-ALTER crash).
  const dashboardCols = instance
    .prepare("PRAGMA table_info(dashboards)")
    .all() as Array<{ name: string }>;
  const dashboardColNames = new Set(dashboardCols.map((c) => c.name));
  if (!dashboardColNames.has("filter_display_mode")) {
    instance.exec("ALTER TABLE dashboards ADD COLUMN filter_display_mode TEXT");
  }
  if (!dashboardColNames.has("viewer_ai")) instance.exec("ALTER TABLE dashboards ADD COLUMN viewer_ai TEXT"); // 152: NULL = session_only
  // v2.0 Phase 141 (AISES-V20-06, D-05/D-17): dashboard-wide change counter for Keep's 409.
  if (!dashboardColNames.has("version")) instance.exec("ALTER TABLE dashboards ADD COLUMN version INTEGER NOT NULL DEFAULT 0");
  // v2.0 Phase 142 (AIGEN-V20-02, D-03/D-06): "generated, never kept" marker. NULL/NULL = an ordinary dashboard.
  if (!dashboardColNames.has("generated_by")) instance.exec("ALTER TABLE dashboards ADD COLUMN generated_by TEXT");
  if (!dashboardColNames.has("generated_pending_at")) instance.exec("ALTER TABLE dashboards ADD COLUMN generated_pending_at INTEGER");
  // 'mcp' marks a Claude Desktop build (browser logout spares it); NULL = in-app generated or ordinary. Only read for pending rows, so a kept dashboard's leftover value is inert.
  if (!dashboardColNames.has("generated_source")) instance.exec("ALTER TABLE dashboards ADD COLUMN generated_source TEXT");
  // D-06 hard guarantee (race-proof); the generate route's app-level check only exists to return a friendly 409.
  instance.exec("CREATE UNIQUE INDEX IF NOT EXISTS uq_dashboards_one_pending ON dashboards (generated_by) WHERE generated_pending_at IS NOT NULL");
  for (const t of ["widgets", "dashboard_layers", "dashboard_dynamic_views", "dashboard_tables"] as const) {
    instance.exec(`
      CREATE TRIGGER IF NOT EXISTS kbi_ver_${t}_i AFTER INSERT ON ${t} BEGIN UPDATE dashboards SET version = version + 1 WHERE id = NEW.dashboard_id; END;
      CREATE TRIGGER IF NOT EXISTS kbi_ver_${t}_u AFTER UPDATE ON ${t} BEGIN UPDATE dashboards SET version = version + 1 WHERE id = NEW.dashboard_id; END;
      CREATE TRIGGER IF NOT EXISTS kbi_ver_${t}_d AFTER DELETE ON ${t} BEGIN UPDATE dashboards SET version = version + 1 WHERE id = OLD.dashboard_id; END;`);
  }

  // v1.25 Phase 122 (SSYNC-V125-02): add columns_fingerprint TEXT to existing `tables`.
  // NULL = this table's snapshot predates precise type capture, so the first schema check
  // reports baseline_required instead of diffing types (Phase 122 spike notes Q4: the stored
  // INFORMATION_SCHEMA values are actively wrong about char width, so a diff would emit a
  // false retype for every char column). Idempotent: PRAGMA guard makes a second boot a no-op.
  const tableCols = instance
    .prepare("PRAGMA table_info(tables)")
    .all() as Array<{ name: string }>;
  const tableColNames = new Set(tableCols.map((c) => c.name));
  if (!tableColNames.has("columns_fingerprint")) {
    instance.exec("ALTER TABLE tables ADD COLUMN columns_fingerprint TEXT");
  }

  // v1.8 RBAC (SCHEMA-V18-01): idempotent built-in role + default-mapping seed.
  // Runs every boot; INSERT OR IGNORE makes it a no-op on subsequent restarts.
  seedRbac(instance);

  // v1.16 Phase 81 (BRANDFND-01): seed the singleton brand_config row.
  // INSERT OR IGNORE — first boot inserts the row with defaults (config_json='{}'),
  // a no-op on every subsequent restart. Mirrors the seedRbac idempotency model.
  instance.exec("INSERT OR IGNORE INTO brand_config (id) VALUES (1)");
  // v2.4 Phase 162 (ADDR-V24-05): seed the singleton geocoder_config row (provider 'off').
  instance.exec("INSERT OR IGNORE INTO geocoder_config (id) VALUES (1)");

  // v1.16 Phase 83 Plan 04 (BRANDUI-06): add logo_dark_* columns to existing Phase-81
  // deployments that have brand_config without the dark-logo columns.
  // SCHEMA_DDL CREATE TABLE above includes these columns for fresh installs.
  // PRAGMA-guarded ALTER pattern verbatim from sessions (above) and dashboard_layers.
  const brandCols = instance
    .prepare("PRAGMA table_info(brand_config)")
    .all() as Array<{ name: string }>;
  const brandColNames = new Set(brandCols.map((c) => c.name));
  if (!brandColNames.has("logo_dark_data")) {
    instance.exec("ALTER TABLE brand_config ADD COLUMN logo_dark_data TEXT");
  }
  if (!brandColNames.has("logo_dark_mime")) {
    instance.exec("ALTER TABLE brand_config ADD COLUMN logo_dark_mime TEXT");
  }
  if (!brandColNames.has("logo_dark_updated_at")) {
    instance.exec("ALTER TABLE brand_config ADD COLUMN logo_dark_updated_at TEXT");
  }
  if (!brandColNames.has("favicon_data")) {
    instance.exec("ALTER TABLE brand_config ADD COLUMN favicon_data TEXT");
  }
  if (!brandColNames.has("favicon_mime")) {
    instance.exec("ALTER TABLE brand_config ADD COLUMN favicon_mime TEXT");
  }
  if (!brandColNames.has("favicon_updated_at")) {
    instance.exec("ALTER TABLE brand_config ADD COLUMN favicon_updated_at TEXT");
  }

  // v2.4 Phase 162-07: "Suggestions while typing" on geocoder_config for DBs created before
  // it existed. Additive; the existing row gets the default (on).
  const geoCols = new Set(
    (instance.prepare("PRAGMA table_info(geocoder_config)").all() as Array<{ name: string }>).map((c) => c.name),
  );
  if (!geoCols.has("suggestions")) {
    instance.exec("ALTER TABLE geocoder_config ADD COLUMN suggestions INTEGER NOT NULL DEFAULT 1");
  }

  return instance;
};

const defaultDbPath = process.env.DB_PATH || path.join(process.cwd(), "data", "kinetica.db");
export const db = createDb(defaultDbPath);

const mapDashboard = (row: any): Dashboard => ({
  id: row.id,
  name: row.name,
  description: row.description ?? "",
  // v1.20 Phase 106 (FSET-V120-02/03): coalesce NULL / anything-not-'panel' to 'topbar'
  // so the wire value is always concrete — never null (backward-compat default).
  filter_display_mode: row.filter_display_mode === "panel" ? "panel" : "topbar",
  viewer_ai: isViewerAiMode(row.viewer_ai) ? row.viewer_ai : DEFAULT_VIEWER_AI_MODE,
  generated_pending: row.generated_pending_at !== null && row.generated_pending_at !== undefined,
  created_at: row.created_at,
  updated_at: row.updated_at
});

const mapWidget = (row: any): Widget => ({
  id: row.id,
  dashboard_id: row.dashboard_id,
  title: row.title,
  type: row.type,
  position: row.position,
  config: JSON.parse(row.config || "{}"),
  created_at: row.created_at,
  updated_at: row.updated_at
});

const mapDashboardLayer = (row: any): DashboardLayer => ({
  id: row.id,
  dashboard_id: row.dashboard_id,
  table_id: row.table_id,
  layer_type: row.layer_type,
  position: row.position,
  config: JSON.parse(row.config || "{}"),
  // v1.4 Phase 19 (CONFIG-V14-01): info popup columns. SQLite returns INTEGER as number
  // and NULL TEXT as JS null. Surface them verbatim — Phase 22 UI will format/validate.
  info_enabled: row.info_enabled,
  info_columns: row.info_columns ?? null,
  info_template: row.info_template ?? null,
  // v1.6 Phase 35 (DV-V16-13): per-layer dynamic-view binding. SQLite returns INTEGER NULL
  // as JS null; surface verbatim (Phase 35-02 buildWmsParams + Phase 35-06 LayersModal consume).
  dynamic_view_id: row.dynamic_view_id ?? null,
  // v1.7 Phase 38 (SCHEMA-V17-01/02): raw JSON strings, NULL surfaces as JS null.
  // Phase 38-02 wmsUrlBuilder reads cb_config via coalesceCbConfig(layer.cb_config);
  // Phase 40 form code reads track_config via inline JSON.parse.
  cb_config: row.cb_config ?? null,
  track_config: row.track_config ?? null,
  // v1.18 Phase 93 (FSCOPE-V118-02): filter_scope stored as JSON string in DB, emitted as
  // parsed object on the DTO (read side). Route stringifies on write (write side).
  // cast to any: DashboardLayer.filter_scope is string | null (column shape); the DTO wire
  // format carries FilterSelectionConfig | undefined (parsed object). Both sides explicit
  // so the object round-trips cleanly.
  filter_scope: (row.filter_scope ? JSON.parse(row.filter_scope) : undefined) as any,
  created_at: row.created_at,
  updated_at: row.updated_at
});

export const listDashboards = (): Dashboard[] => {
  return db.prepare("SELECT * FROM dashboards ORDER BY updated_at DESC").all().map(mapDashboard);
};

export const listKeptDashboards = (): Dashboard[] => listDashboards().filter((d) => !d.generated_pending);

export const getDashboard = (id: number): Dashboard | undefined => {
  const row = db.prepare("SELECT * FROM dashboards WHERE id = ?").get(id);
  return row ? mapDashboard(row) : undefined;
};

export const getDashboardVersion = (id: number): number | undefined =>
  (db.prepare("SELECT version FROM dashboards WHERE id = ?").get(id) as { version: number } | undefined)?.version;

export const getGeneratedPending = (id: number): { generatedBy: string; pendingAt: number } | null | undefined => {
  const r = db.prepare("SELECT generated_by, generated_pending_at FROM dashboards WHERE id = ?").get(id) as { generated_by: string | null; generated_pending_at: number | null } | undefined;
  if (!r) return undefined;
  return r.generated_pending_at !== null && r.generated_by !== null ? { generatedBy: r.generated_by, pendingAt: r.generated_pending_at } : null;
};

export const createDashboard = (name: string, description?: string): Dashboard => {
  const stmt = db.prepare("INSERT INTO dashboards (name, description) VALUES (?, ?)");
  const result = stmt.run(name, description ?? null);
  return getDashboard(Number(result.lastInsertRowid)) as Dashboard;
};

export const updateDashboard = (id: number, attrs: Partial<Pick<Dashboard, "name" | "description" | "filter_display_mode" | "viewer_ai">>): Dashboard | undefined => {
  const existing = getDashboard(id);
  if (!existing) return undefined;
  db.prepare("UPDATE dashboards SET name = ?, description = ?, filter_display_mode = ?, viewer_ai = ?, updated_at = datetime('now'), version = version + 1 WHERE id = ?").run(
    attrs.name ?? existing.name,
    attrs.description ?? existing.description,
    "filter_display_mode" in attrs ? attrs.filter_display_mode : existing.filter_display_mode,
    "viewer_ai" in attrs ? attrs.viewer_ai : existing.viewer_ai,
    id
  );
  return getDashboard(id);
};

export const deleteDashboard = (id: number): boolean => {
  // Explicit grant cleanup before dashboard delete. foreign_keys PRAGMA is not globally
  // ON in this app (only WAL is set), so ON DELETE CASCADE on dashboard_access_grants
  // does not fire automatically — we explicitly delete grants first (ACCESS-V110-02).
  db.prepare("DELETE FROM dashboard_access_grants WHERE dashboard_id = ?").run(id);
  const result = db.prepare("DELETE FROM dashboards WHERE id = ?").run(id);
  return result.changes > 0;
};

export const listWidgets = (dashboardId: number): Widget[] => {
  return db
    .prepare("SELECT * FROM widgets WHERE dashboard_id = ? ORDER BY position ASC")
    .all(dashboardId)
    .map(mapWidget);
};

export const createWidget = (dashboardId: number, input: Omit<Widget, "id" | "dashboard_id" | "created_at" | "updated_at">): Widget => {
  const stmt = db.prepare(
    "INSERT INTO widgets (dashboard_id, title, type, position, config) VALUES (?, ?, ?, ?, ?)"
  );
  const result = stmt.run(dashboardId, input.title, input.type, input.position ?? 0, JSON.stringify(input.config ?? {}));
  return getWidget(Number(result.lastInsertRowid)) as Widget;
};

export const getWidget = (id: number): Widget | undefined => {
  const row = db.prepare("SELECT * FROM widgets WHERE id = ?").get(id);
  return row ? mapWidget(row) : undefined;
};

export const updateWidget = (
  id: number,
  attrs: Partial<Pick<Widget, "title" | "type" | "position" | "config">>
): Widget | undefined => {
  const existing = getWidget(id);
  if (!existing) return undefined;
  db.prepare(
    "UPDATE widgets SET title = ?, type = ?, position = ?, config = ?, updated_at = datetime('now') WHERE id = ?"
  ).run(
    attrs.title ?? existing.title,
    attrs.type ?? existing.type,
    attrs.position ?? existing.position,
    JSON.stringify(attrs.config ?? existing.config),
    id
  );
  return getWidget(id);
};

export const deleteWidget = (id: number): boolean => {
  const result = db.prepare("DELETE FROM widgets WHERE id = ?").run(id);
  return result.changes > 0;
};

// --- Tables ---

const mapTable = (row: any): Table => ({
  id: row.id,
  name: row.name,
  schema: row.schema,
  description: row.description ?? "",
  columns: JSON.parse(row.columns || "{}"),
  created_at: row.created_at,
  updated_at: row.updated_at
});

export const listTables = (): Table[] => {
  return db.prepare("SELECT * FROM tables ORDER BY updated_at DESC").all().map(mapTable);
};

export const getTable = (id: number): Table | undefined => {
  const row = db.prepare("SELECT * FROM tables WHERE id = ?").get(id);
  return row ? mapTable(row) : undefined;
};

/**
 * `getTableBySchemaName` — v1.24 Phase 120 (DXIM-V124-06): application-level table matching for
 * import, so an imported dashboard reuses an existing registry row instead of duplicating it.
 *
 * `tables` has NO UNIQUE constraint on (schema, name) — confirmed against the DDL above — and
 * nothing in this app has ever prevented an operator registering the same physical table twice
 * via POST /api/tables. A real target database may therefore ALREADY hold duplicates.
 *
 * KNOWN, DELIBERATE LIMITATION: this accessor does not detect or repair pre-existing duplicates.
 * The oldest row wins, deterministically, so that import never creates a THIRD row for a
 * schema.name it can already see. Adding a UNIQUE index would be the better long-term fix but is a
 * SCHEMA CHANGE, explicitly out of this phase's scope (it would need its own migration/backfill
 * story for rows that already violate it).
 */
export const getTableBySchemaName = (schema: string, name: string): Table | undefined => {
  const row = db
    .prepare("SELECT * FROM tables WHERE schema = ? AND name = ? ORDER BY id ASC LIMIT 1")
    .get(schema, name);
  return row ? mapTable(row) : undefined;
};

/**
 * getTableColumnsFingerprint — v1.25 Phase 122 (SSYNC-V125-02/-05).
 *
 * Returns the RAW `columns_fingerprint` TEXT (or null), deliberately unparsed: decoding is
 * `lib/schemaFingerprint.ts`'s job, so db.ts stays ignorant of the fingerprint shape and
 * `mapTable` / the `Table` type / the dashboard-export payload all stay at zero diff.
 *
 * null means "no precise baseline" — an old-format row, or a corrupt snapshot. Both cases
 * are handled identically by the check (baseline_required), neither is an error.
 *
 * READ-ONLY BY CONSTRUCTION. Phase 122 ships NO writer for this column: SSYNC-V125-05 and
 * phase success criterion 4 require a check to leave the database byte-identical. The writer
 * belongs to Phase 125's apply. Do not add one here.
 */
export const getTableColumnsFingerprint = (id: number): string | null => {
  const row = db
    .prepare("SELECT columns_fingerprint FROM tables WHERE id = ?")
    .get(id) as { columns_fingerprint: string | null } | undefined;
  return row?.columns_fingerprint ?? null;
};

/** Maximum sync-history entries kept per table. Locked at 20 in Phase 125 context. */
export const SYNC_HISTORY_CAP = 20;

/**
 * setTableSchemaSnapshot — v1.25 Phase 125 (SSYNC-V125-13/-14).
 *
 * THE FIRST WRITER for `tables.columns_fingerprint`. Phase 122 shipped the read-only
 * accessor above and deliberately no setter anywhere in the tree; this is it.
 *
 * Writes BOTH halves of the snapshot in one statement:
 *   - `columns`             -- the Record<string,string> the config panels read
 *   - `columns_fingerprint` -- the precise {"v":1,"columns":{...}} payload the diff reads
 * Writing only one of the two would leave the table describing itself two different ways.
 *
 * Touches the `tables` row and NOTHING else. ROADMAP criterion 2 requires that widgets,
 * dashboard_layers, custom_metrics and column_display_config are byte-identical after an
 * apply -- this function is the only reason that is easy to guarantee.
 *
 * Returns false for an unknown id, having written nothing.
 */
export const setTableSchemaSnapshot = (
  id: number,
  columns: Record<string, string>,
  fingerprintJson: string
): boolean => {
  const result = db
    .prepare(
      "UPDATE tables SET columns = ?, columns_fingerprint = ?, updated_at = datetime('now') WHERE id = ?"
    )
    .run(JSON.stringify(columns), fingerprintJson, id);
  return result.changes > 0;
};

/** The changeset persisted with a 'diff' entry. Mirrors SchemaDiff's three groups, versioned
 *  so a later shape change is detectable rather than silently misread. */
export type SyncChangeset = {
  v: 1;
  added: { column: string; liveType: string }[];
  removed: { column: string; storedType: string }[];
  retyped: { column: string; storedType: string; liveType: string }[];
};

/** One sync-history entry, JSON columns already parsed. */
export type TableSyncHistoryEntry = {
  id: number;
  table_id: number;
  ts: string;
  actor: string;
  kind: "baseline" | "diff";
  /** null for a baseline entry -- establishing a first fingerprint has no changeset. */
  changeset: SyncChangeset | null;
  /** null for a baseline entry. Otherwise the ImpactReport exactly as it was built. */
  report: ImpactReport | null;
};

/** A table's whole history, plus the two facts the operator must not be left guessing at. */
export type TableSyncHistory = {
  /** Newest first, ordered by id DESC. At most SYNC_HISTORY_CAP long. */
  entries: TableSyncHistoryEntry[];
  /** How many entries the CAP has removed for this table, ever. 0 means nothing was lost.
   *  Phase 126 renders a "older entries were dropped" line when this is > 0 -- an operator
   *  returning to a worklist must never believe they are seeing everything when they are not. */
  droppedCount: number;
  /** When the most recent cap-drop happened, or null when none ever has. */
  lastDroppedTs: string | null;
  /** Echoed so the UI never hardcodes the number. */
  cap: number;
};

/** Parse one stored history row. A corrupt JSON payload degrades to null rather than taking
 *  the whole list down -- an unreadable entry is still evidence that an apply happened. */
const mapSyncHistoryRow = (row: any): TableSyncHistoryEntry => {
  const parse = <T>(raw: string | null): T | null => {
    if (raw === null || raw === undefined) return null;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  };
  return {
    id: row.id,
    table_id: row.table_id,
    ts: row.ts,
    actor: row.actor,
    kind: row.kind,
    changeset: parse<SyncChangeset>(row.changeset_json),
    report: parse<ImpactReport>(row.report_json),
  };
};

/**
 * insertTableSyncHistoryEntry — append one entry and enforce the per-table cap in ONE
 * transaction, so a crash can never leave an over-cap history or a dropped_count that
 * disagrees with what was actually removed.
 *
 * Cap enforcement is DELETE-ON-INSERT rather than a trigger or a sweep: it runs exactly
 * when the only thing that can breach the cap happens, it is visible in this function
 * rather than hidden in schema metadata, and it gives the caller the drop count directly.
 *
 * The sweep orders by `id DESC`, never by `ts`. datetime('now') has one-second resolution,
 * so two applies inside the same second tie on ts and an ORDER BY ts sweep would delete an
 * arbitrary one of them.
 *
 * Returns the new entry id and how many entries this insert dropped.
 */
export const insertTableSyncHistoryEntry = (input: {
  tableId: number;
  actor: string;
  kind: "baseline" | "diff";
  changeset: SyncChangeset | null;
  report: ImpactReport | null;
}): { id: number; dropped: number } => {
  const txn = db.transaction((i: typeof input) => {
    const res = db
      .prepare(
        "INSERT INTO table_sync_history (table_id, actor, kind, changeset_json, report_json) VALUES (?, ?, ?, ?, ?)"
      )
      .run(
        i.tableId,
        i.actor,
        i.kind,
        i.changeset === null ? null : JSON.stringify(i.changeset),
        i.report === null ? null : JSON.stringify(i.report)
      );
    const newId = Number(res.lastInsertRowid);

    const pruned = db
      .prepare(
        "DELETE FROM table_sync_history WHERE table_id = ? AND id NOT IN " +
          "(SELECT id FROM table_sync_history WHERE table_id = ? ORDER BY id DESC LIMIT ?)"
      )
      .run(i.tableId, i.tableId, SYNC_HISTORY_CAP);
    const dropped = pruned.changes;

    if (dropped > 0) {
      db.prepare(
        "INSERT INTO table_sync_history_meta (table_id, dropped_count, last_dropped_ts) " +
          "VALUES (?, ?, datetime('now')) " +
          "ON CONFLICT(table_id) DO UPDATE SET " +
          "dropped_count = dropped_count + excluded.dropped_count, " +
          "last_dropped_ts = excluded.last_dropped_ts"
      ).run(i.tableId, dropped);
    }
    return { id: newId, dropped };
  });
  return txn(input);
};

/** A table's history, newest first, with the cap facts. Never throws on malformed stored
 *  JSON -- a corrupt payload reads back as null rather than taking the whole list down. */
export const listTableSyncHistory = (tableId: number): TableSyncHistory => {
  const rows = db
    .prepare("SELECT * FROM table_sync_history WHERE table_id = ? ORDER BY id DESC")
    .all(tableId);
  const meta = db
    .prepare("SELECT dropped_count, last_dropped_ts FROM table_sync_history_meta WHERE table_id = ?")
    .get(tableId) as { dropped_count: number; last_dropped_ts: string | null } | undefined;
  return {
    entries: rows.map(mapSyncHistoryRow),
    droppedCount: meta?.dropped_count ?? 0,
    lastDroppedTs: meta?.last_dropped_ts ?? null,
    cap: SYNC_HISTORY_CAP,
  };
};

/** One entry by id, or undefined. Used by the delete route to 404 before deleting. */
export const getTableSyncHistoryEntry = (id: number): TableSyncHistoryEntry | undefined => {
  const row = db.prepare("SELECT * FROM table_sync_history WHERE id = ?").get(id);
  return row ? mapSyncHistoryRow(row) : undefined;
};

/** Delete ONE entry. Touches no other entry and no `tables` row (ROADMAP criterion 5).
 *  dropped_count is deliberately NOT decremented: it records what the CAP removed, which is
 *  a different fact from how many entries are present now. */
export const deleteTableSyncHistoryEntry = (id: number): boolean => {
  const result = db.prepare("DELETE FROM table_sync_history WHERE id = ?").run(id);
  return result.changes > 0;
};

// --- Export jobs (v1.26 Phase 128) ---

export type ExportJobStatus = "queued" | "running" | "complete" | "failed" | "cancelled" | "session_expired";
export type ExportJobTerminalStatus = Exclude<ExportJobStatus, "queued" | "running">;
export type ExportJob = {
  id: string; username: string; sid: string; dashboardId: number | null; widgetId: number | null;
  status: ExportJobStatus; errorCode: string | null; errorMessage: string | null;
  totalRows: number | null; rowsWritten: number; filePath: string | null; fileBytes: number | null;
  specJson: string; optionsJson: string | null; createdAt: string; startedAt: string | null; finishedAt: string | null;
};

const mapExportJob = (row: any): ExportJob => ({
  id: row.id,
  username: row.username,
  sid: row.sid,
  dashboardId: row.dashboard_id,
  widgetId: row.widget_id,
  status: row.status,
  errorCode: row.error_code,
  errorMessage: row.error_message,
  totalRows: row.total_rows,
  rowsWritten: row.rows_written,
  filePath: row.file_path,
  fileBytes: row.file_bytes,
  specJson: row.spec_json,
  optionsJson: row.options_json,
  createdAt: row.created_at,
  startedAt: row.started_at,
  finishedAt: row.finished_at,
});

export const getExportJob = (id: string): ExportJob | undefined => {
  const row = db.prepare("SELECT * FROM export_jobs WHERE id = ?").get(id);
  return row ? mapExportJob(row) : undefined;
};

export const insertExportJob = (input: {
  id: string; username: string; sid: string; dashboardId: number | null;
  widgetId: number | null; specJson: string; optionsJson: string | null;
}): ExportJob => {
  db.prepare(
    "INSERT INTO export_jobs (id, username, sid, dashboard_id, widget_id, spec_json, options_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(input.id, input.username, input.sid, input.dashboardId, input.widgetId, input.specJson, input.optionsJson);
  return getExportJob(input.id) as ExportJob;
};

/**
 * Newest first. datetime('now') has 1-second resolution, so rowid is the tiebreak.
 * Phase 129: username match is case-insensitive because the session stores the username as typed at
 * login while canViewDashboard lowercases (research Pitfall 3). Stored value is NOT lowercased on insert.
 */
export const listExportJobsForUser = (username: string): ExportJob[] =>
  db
    .prepare("SELECT * FROM export_jobs WHERE lower(username) = lower(?) ORDER BY created_at DESC, rowid DESC")
    .all(username)
    .map(mapExportJob);

export const markExportJobRunning = (id: string): boolean => {
  const r = db
    .prepare("UPDATE export_jobs SET status = 'running', started_at = datetime('now') WHERE id = ? AND status = 'queued'")
    .run(id);
  return r.changes === 1;
};

export const setExportJobTotalRows = (id: string, totalRows: number): void => {
  db.prepare("UPDATE export_jobs SET total_rows = ? WHERE id = ? AND status = 'running'").run(totalRows, id);
};

export const updateExportJobProgress = (id: string, rowsWritten: number): void => {
  db.prepare("UPDATE export_jobs SET rows_written = ? WHERE id = ? AND status = 'running'").run(rowsWritten, id);
};

/** Write-once terminal transition: only a queued/running job can be finalized. Returns false if refused. */
export const finalizeExportJob = (
  id: string,
  status: ExportJobTerminalStatus,
  fields: {
    rowsWritten?: number; errorCode?: string | null; errorMessage?: string | null;
    filePath?: string | null; fileBytes?: number | null;
  },
): boolean => {
  const r = db
    .prepare(
      `UPDATE export_jobs SET status = ?, rows_written = COALESCE(?, rows_written), error_code = ?, error_message = ?,
         file_path = ?, file_bytes = ?, finished_at = datetime('now')
       WHERE id = ? AND status IN ('queued','running')`,
    )
    .run(
      status,
      fields.rowsWritten ?? null,
      fields.errorCode ?? null,
      fields.errorMessage ?? null,
      fields.filePath ?? null,
      fields.fileBytes ?? null,
      id,
    );
  return r.changes === 1;
};

/** Phase 129: hard-delete a job row (DELETE /api/exports/:id). Files are removed by the caller. */
export const deleteExportJob = (id: string): boolean =>
  db.prepare("DELETE FROM export_jobs WHERE id = ?").run(id).changes === 1;

// Phase 130: per-user concurrency cap (D-09) - case-insensitive like listExportJobsForUser.
export const countActiveExportJobsForUser = (username: string): number =>
  (db.prepare("SELECT COUNT(*) AS n FROM export_jobs WHERE lower(username) = lower(?) AND status IN ('queued','running')").get(username) as { n: number }).n;
// Phase 130: ids of the user's queued/running jobs, so the runner can leave out runs already being cancelled.
export const listActiveExportJobIdsForUser = (username: string): string[] =>
  (db.prepare("SELECT id FROM export_jobs WHERE lower(username) = lower(?) AND status IN ('queued','running')").all(username) as { id: string }[]).map((r) => r.id);
// Phase 130: boot reconciliation (D-05).
export const listActiveExportJobs = (): ExportJob[] =>
  db.prepare("SELECT * FROM export_jobs WHERE status IN ('queued','running')").all().map(mapExportJob);
// Phase 130: expiry sweep (D-02/D-03). One clock for all terminal rows: finished_at + ttlHours. Both sides are SQLite UTC strings.
export const listExpiredExportJobs = (ttlHours: number): ExportJob[] => {
  if (!Number.isSafeInteger(ttlHours) || ttlHours <= 0) throw new Error(`listExpiredExportJobs: ttlHours must be a positive integer (got ${ttlHours})`);
  return db.prepare("SELECT * FROM export_jobs WHERE status NOT IN ('queued','running') AND finished_at IS NOT NULL AND finished_at <= datetime('now', ?)").all(`-${ttlHours} hours`).map(mapExportJob);
};
// Phase 130: boot orphan rule (D-07) - a file is kept only if a complete row names it.
export const listCompleteExportFilePaths = (): { id: string; filePath: string }[] =>
  (db.prepare("SELECT id, file_path FROM export_jobs WHERE status = 'complete' AND file_path IS NOT NULL").all() as { id: string; file_path: string }[]).map((r) => ({ id: r.id, filePath: r.file_path }));

export const createTable = (input: Pick<Table, "name" | "schema"> & Partial<Pick<Table, "description" | "columns">>): Table => {
  const stmt = db.prepare("INSERT INTO tables (name, schema, description, columns) VALUES (?, ?, ?, ?)");
  const result = stmt.run(input.name, input.schema, input.description ?? null, JSON.stringify(input.columns ?? {}));
  return getTable(Number(result.lastInsertRowid)) as Table;
};

export const updateTable = (
  id: number,
  attrs: Partial<Pick<Table, "name" | "schema" | "description" | "columns">>
): Table | undefined => {
  const existing = getTable(id);
  if (!existing) return undefined;
  db.prepare(
    "UPDATE tables SET name = ?, schema = ?, description = ?, columns = ?, updated_at = datetime('now') WHERE id = ?"
  ).run(
    attrs.name ?? existing.name,
    attrs.schema ?? existing.schema,
    attrs.description ?? existing.description,
    JSON.stringify(attrs.columns ?? existing.columns),
    id
  );
  return getTable(id);
};

export const deleteTable = (id: number): boolean => {
  // Explicit sync-history cleanup before the table row goes, mirroring deleteDashboard's
  // hand-written dashboard_access_grants cleanup (ACCESS-V110-02).
  //
  // MEASURED, not assumed: better-sqlite3 opens connections with `PRAGMA foreign_keys = ON`
  // by DEFAULT (verified 2026-09-25), so the ON DELETE CASCADE declared on
  // table_sync_history / table_sync_history_meta DOES fire here today -- the long-standing
  // comment on deleteDashboard claiming the PRAGMA is off is stale for this driver. These
  // two statements are therefore belt-and-braces, and deliberately kept: the cleanup must
  // hold if the PRAGMA is ever turned off (a raw `new Database()` elsewhere, a future
  // connection-level change), and HIST-cascade asserts it with foreign_keys = OFF.
  db.prepare("DELETE FROM table_sync_history WHERE table_id = ?").run(id);
  db.prepare("DELETE FROM table_sync_history_meta WHERE table_id = ?").run(id);
  const result = db.prepare("DELETE FROM tables WHERE id = ?").run(id);
  return result.changes > 0;
};

// --- Dashboard-Table associations ---

export const listDashboardTables = (dashboardId: number): Table[] => {
  return db
    .prepare(
      "SELECT t.* FROM tables t JOIN dashboard_tables dt ON dt.table_id = t.id WHERE dt.dashboard_id = ? ORDER BY dt.created_at ASC, dt.rowid ASC" // 154: same-second links keep insertion order (first pick = main table)
    )
    .all(dashboardId)
    .map(mapTable);
};

export const addDashboardTable = (dashboardId: number, tableId: number): boolean => {
  try {
    db.prepare("INSERT OR IGNORE INTO dashboard_tables (dashboard_id, table_id) VALUES (?, ?)").run(dashboardId, tableId);
    return true;
  } catch {
    return false;
  }
};

export const removeDashboardTable = (dashboardId: number, tableId: number): boolean => {
  const result = db.prepare("DELETE FROM dashboard_tables WHERE dashboard_id = ? AND table_id = ?").run(dashboardId, tableId);
  return result.changes > 0;
};

// --- Dashboard-Table Views ---

const mapView = (row: any): DashboardTableView => ({
  id: row.id,
  dashboard_id: row.dashboard_id,
  table_id: row.table_id,
  view_name: row.view_name,
  filter_clause: row.filter_clause ?? "",
  status: row.status,
  error_message: row.error_message ?? undefined,
  created_at: row.created_at,
  updated_at: row.updated_at,
});

export const listViews = (dashboardId: number): DashboardTableView[] => {
  return db
    .prepare("SELECT * FROM dashboard_table_views WHERE dashboard_id = ? ORDER BY created_at ASC")
    .all(dashboardId)
    .map(mapView);
};

export const listViewsForTable = (dashboardId: number, tableId: number): DashboardTableView[] => {
  return db
    .prepare("SELECT * FROM dashboard_table_views WHERE dashboard_id = ? AND table_id = ? ORDER BY created_at ASC")
    .all(dashboardId, tableId)
    .map(mapView);
};

export const getView = (id: number): DashboardTableView | undefined => {
  const row = db.prepare("SELECT * FROM dashboard_table_views WHERE id = ?").get(id);
  return row ? mapView(row) : undefined;
};

export const createView = (
  dashboardId: number,
  tableId: number,
  viewName: string,
  filterClause: string
): DashboardTableView => {
  const stmt = db.prepare(
    "INSERT INTO dashboard_table_views (dashboard_id, table_id, view_name, filter_clause, status) VALUES (?, ?, ?, ?, 'pending')"
  );
  const result = stmt.run(dashboardId, tableId, viewName, filterClause);
  return getView(Number(result.lastInsertRowid)) as DashboardTableView;
};

export const updateViewStatus = (
  id: number,
  status: DashboardTableView["status"],
  errorMessage?: string
): DashboardTableView | undefined => {
  db.prepare(
    "UPDATE dashboard_table_views SET status = ?, error_message = ?, updated_at = datetime('now') WHERE id = ?"
  ).run(status, errorMessage ?? null, id);
  return getView(id);
};

export const updateViewFilter = (
  id: number,
  filterClause: string
): DashboardTableView | undefined => {
  db.prepare(
    "UPDATE dashboard_table_views SET filter_clause = ?, status = 'pending', updated_at = datetime('now') WHERE id = ?"
  ).run(filterClause, id);
  return getView(id);
};

export const deleteView = (id: number): boolean => {
  const result = db.prepare("DELETE FROM dashboard_table_views WHERE id = ?").run(id);
  return result.changes > 0;
};

// --- Dashboard Layers (Phase 12) ---

export const listDashboardLayers = (dashboardId: number): DashboardLayer[] => {
  return db
    .prepare("SELECT * FROM dashboard_layers WHERE dashboard_id = ? ORDER BY position ASC, id ASC")
    .all(dashboardId)
    .map(mapDashboardLayer);
};

export const getDashboardLayer = (id: number): DashboardLayer | undefined => {
  const row = db.prepare("SELECT * FROM dashboard_layers WHERE id = ?").get(id);
  return row ? mapDashboardLayer(row) : undefined;
};

export const createDashboardLayer = (
  dashboardId: number,
  input: { table_id: number; layer_type?: "KineticaWms"; position?: number; config?: Record<string, unknown> }
): DashboardLayer => {
  // Default position = current max + 1 for this dashboard
  const maxRow = db
    .prepare("SELECT COALESCE(MAX(position), -1) AS max_pos FROM dashboard_layers WHERE dashboard_id = ?")
    .get(dashboardId) as { max_pos: number };
  const nextPosition = input.position ?? (maxRow.max_pos + 1);
  const stmt = db.prepare(
    "INSERT INTO dashboard_layers (dashboard_id, table_id, layer_type, position, config) VALUES (?, ?, ?, ?, ?)"
  );
  const result = stmt.run(
    dashboardId,
    input.table_id,
    input.layer_type ?? "KineticaWms",
    nextPosition,
    JSON.stringify(input.config ?? {})
  );
  return getDashboardLayer(Number(result.lastInsertRowid)) as DashboardLayer;
};

export const updateDashboardLayer = (
  id: number,
  attrs: Partial<Pick<DashboardLayer,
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
): DashboardLayer | undefined => {
  const existing = getDashboardLayer(id);
  if (!existing) return undefined;
  db.prepare(
    "UPDATE dashboard_layers SET table_id = ?, position = ?, config = ?, info_enabled = ?, info_columns = ?, info_template = ?, dynamic_view_id = ?, cb_config = ?, track_config = ?, filter_scope = ?, updated_at = datetime('now') WHERE id = ?"
  ).run(
    attrs.table_id ?? existing.table_id,
    attrs.position ?? existing.position,
    JSON.stringify(attrs.config ?? existing.config),
    // v1.4 Phase 19: info popup fields. Use `"key" in attrs` to distinguish explicit null
    // (caller clearing the field back to null) from undefined (caller omitting the field).
    // `??` is not used here because `null ?? existing` returns `existing`, silently ignoring
    // an explicit null. `||` is not used because `0 || existing.info_enabled` would drop a
    // deliberate info_enabled=0 disable. `"key" in attrs` is the correct discriminant.
    "info_enabled" in attrs ? attrs.info_enabled : existing.info_enabled,
    "info_columns" in attrs ? attrs.info_columns : existing.info_columns,
    "info_template" in attrs ? attrs.info_template : existing.info_template,
    // v1.6 Phase 35 (DV-V16-13): per-layer dynamic-view binding. Same discriminant pattern as
    // info_* — explicit `{ dynamic_view_id: null }` CLEARS the binding (operator unbinding a
    // dv-bound layer back to a plain table); omitting the key PRESERVES the existing value.
    "dynamic_view_id" in attrs ? attrs.dynamic_view_id : existing.dynamic_view_id,
    // v1.7 Phase 38 (SCHEMA-V17-02): cb_config + track_config use the same 'key' in attrs
    // discriminant as info_* and dynamic_view_id — explicit null CLEARS the field
    // (operator unbinding cb_config back to "not configured"); omitting the key PRESERVES.
    "cb_config" in attrs ? attrs.cb_config : existing.cb_config,
    "track_config" in attrs ? attrs.track_config : existing.track_config,
    // v1.18 Phase 93 (FSCOPE-V118-02): filter_scope — same discriminant pattern. Value is
    // already a STRING at this layer (route stringified the FilterSelectionConfig object before
    // calling updateDashboardLayer). Explicit null CLEARS; omitting PRESERVES.
    // NOTE: existing.filter_scope comes from mapDashboardLayer which parses it to an object;
    // when preserving we must re-stringify so better-sqlite3 receives a valid bindable value.
    "filter_scope" in attrs
      ? attrs.filter_scope
      : (existing.filter_scope == null
          ? existing.filter_scope
          : JSON.stringify(existing.filter_scope)),
    id
  );
  return getDashboardLayer(id);
};

export const deleteDashboardLayer = (id: number): boolean => {
  const result = db.prepare("DELETE FROM dashboard_layers WHERE id = ?").run(id);
  return result.changes > 0;
};

/**
 * Reorder layers atomically. Accepts an array of layer IDs in the desired order.
 * Normalises positions to 0..N-1. PITFALL (the phase research Pitfall 6) lock — eliminates
 * gaps left by previous deletes; ALL layers for the dashboard MUST be present in
 * orderedIds (caller sends the full ordered list).
 * Throws if an id does not belong to dashboardId or if the count mismatches.
 */
export const reorderDashboardLayers = (
  dashboardId: number,
  orderedIds: number[]
): DashboardLayer[] => {
  const existing = listDashboardLayers(dashboardId);
  if (existing.length !== orderedIds.length) {
    throw new Error(`reorderDashboardLayers: expected ${existing.length} ids, received ${orderedIds.length}`);
  }
  const existingIds = new Set(existing.map((l) => l.id));
  for (const id of orderedIds) {
    if (!existingIds.has(id)) {
      throw new Error(`reorderDashboardLayers: layer ${id} not found in dashboard ${dashboardId}`);
    }
  }
  const updateStmt = db.prepare(
    "UPDATE dashboard_layers SET position = ?, updated_at = datetime('now') WHERE id = ?"
  );
  const txn = db.transaction((ids: number[]) => {
    ids.forEach((id, index) => updateStmt.run(index, id));
  });
  txn(orderedIds);
  return listDashboardLayers(dashboardId);
};

// --- Dashboard Dynamic Views (Phase 32 v1.6 DV-V16-01) ---

const mapDashboardDynamicView = (row: any): DashboardDynamicView => ({
  id: row.id,
  dashboard_id: row.dashboard_id,
  source_table_id: row.source_table_id,
  name: row.name,
  template_sql: row.template_sql,
  max_records: row.max_records,
  // columns_json is TEXT in SQLite; null when never set, JSON-encoded array otherwise.
  // Mirrors mapDashboardLayer info_columns nullable-text handling.
  columns_json: row.columns_json ? JSON.parse(row.columns_json) : null,
  created_at: row.created_at,
  updated_at: row.updated_at,
});

export const listDashboardDynamicViews = (dashboardId: number): DashboardDynamicView[] => {
  return db
    .prepare("SELECT * FROM dashboard_dynamic_views WHERE dashboard_id = ? ORDER BY id ASC")
    .all(dashboardId)
    .map(mapDashboardDynamicView);
};

export const getDashboardDynamicView = (id: number): DashboardDynamicView | undefined => {
  const row = db.prepare("SELECT * FROM dashboard_dynamic_views WHERE id = ?").get(id);
  return row ? mapDashboardDynamicView(row) : undefined;
};

export const createDashboardDynamicView = (
  dashboardId: number,
  input: {
    source_table_id: number;
    name: string;
    template_sql: string;
    max_records: number;
    columns_json?: { name: string; type: string }[] | null;
  }
): DashboardDynamicView => {
  const stmt = db.prepare(
    "INSERT INTO dashboard_dynamic_views (dashboard_id, source_table_id, name, template_sql, max_records, columns_json) VALUES (?, ?, ?, ?, ?, ?)"
  );
  const result = stmt.run(
    dashboardId,
    input.source_table_id,
    input.name,
    input.template_sql,
    input.max_records,
    input.columns_json ? JSON.stringify(input.columns_json) : null
  );
  return getDashboardDynamicView(Number(result.lastInsertRowid)) as DashboardDynamicView;
};

export const updateDashboardDynamicView = (
  id: number,
  attrs: Partial<Pick<DashboardDynamicView, "name" | "template_sql" | "max_records" | "columns_json" | "source_table_id">>
): DashboardDynamicView | undefined => {
  const existing = getDashboardDynamicView(id);
  if (!existing) return undefined;
  // Phase 32 D3: if template_sql changes, columns_json MUST be cleared (forces re-preview before re-save).
  // Caller (Plan 02 PUT route) is responsible for detecting the change; this helper supports both flows.
  // Uses the `"key" in attrs` discriminant (mirrors mapDashboardLayer info_* handling) so an explicit
  // `columns_json: null` clears the field, while omitting the key preserves the existing value.
  const nextColumnsJson = "columns_json" in attrs
    ? (attrs.columns_json ? JSON.stringify(attrs.columns_json) : null)
    : (existing.columns_json ? JSON.stringify(existing.columns_json) : null);
  db.prepare(
    "UPDATE dashboard_dynamic_views SET source_table_id = ?, name = ?, template_sql = ?, max_records = ?, columns_json = ?, updated_at = datetime('now') WHERE id = ?"
  ).run(
    attrs.source_table_id ?? existing.source_table_id,
    attrs.name ?? existing.name,
    attrs.template_sql ?? existing.template_sql,
    "max_records" in attrs ? attrs.max_records : existing.max_records,
    nextColumnsJson,
    id
  );
  return getDashboardDynamicView(id);
};

export const deleteDashboardDynamicView = (id: number): boolean => {
  const result = db.prepare("DELETE FROM dashboard_dynamic_views WHERE id = ?").run(id);
  return result.changes > 0;
};

// --- Column Display Config (Phase 75 v1.15 COLCFG-V115-01) ---

const mapColumnDisplayConfig = (row: any): ColumnDisplayConfigRow => ({
  table_id: row.table_id,
  column_name: row.column_name,
  label: row.label ?? null,
  // format_spec is TEXT in SQLite; parse to object on read, re-stringify on write.
  // Null-guard mirrors mapDashboardDynamicView columns_json (Pitfall 4 — never JSON.parse(null)).
  format_spec: row.format_spec ? JSON.parse(row.format_spec) : null,
  created_at: row.created_at,
  updated_at: row.updated_at,
});

export const listColumnDisplayConfig = (tableId: number): ColumnDisplayConfigRow[] =>
  db
    .prepare("SELECT * FROM column_display_config WHERE table_id = ? ORDER BY column_name ASC")
    .all(tableId)
    .map(mapColumnDisplayConfig);

export const getColumnDisplayConfig = (
  tableId: number,
  columnName: string
): ColumnDisplayConfigRow | undefined => {
  const row = db
    .prepare("SELECT * FROM column_display_config WHERE table_id = ? AND column_name = ?")
    .get(tableId, columnName);
  return row ? mapColumnDisplayConfig(row) : undefined;
};

export const upsertColumnDisplayConfig = (
  tableId: number,
  columnName: string,
  label: string | null,
  formatSpec: unknown | null
): ColumnDisplayConfigRow => {
  db.prepare(`
    INSERT INTO column_display_config (table_id, column_name, label, format_spec)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(table_id, column_name) DO UPDATE SET
      label = excluded.label,
      format_spec = excluded.format_spec,
      updated_at = datetime('now')
  `).run(
    tableId,
    columnName,
    label ?? null,
    formatSpec ? JSON.stringify(formatSpec) : null
  );
  return getColumnDisplayConfig(tableId, columnName)!;
};

export const deleteColumnDisplayConfig = (tableId: number, columnName: string): boolean => {
  const result = db
    .prepare("DELETE FROM column_display_config WHERE table_id = ? AND column_name = ?")
    .run(tableId, columnName);
  return result.changes > 0;
};

// --- Custom Metrics (Phase 99 v1.19 METRIC-V119-01/02) ---

const mapCustomMetric = (row: any): CustomMetricRow => ({
  id: row.id,
  table_id: row.table_id,
  label: row.label,
  expression: row.expression,
  // JSON-as-TEXT — null-guard mirrors mapColumnDisplayConfig (never JSON.parse(null)).
  format_spec: row.format_spec ? JSON.parse(row.format_spec) : null,
  created_at: row.created_at,
  updated_at: row.updated_at,
});

export const listCustomMetrics = (tableId: number): CustomMetricRow[] =>
  db.prepare("SELECT * FROM custom_metrics WHERE table_id = ? ORDER BY label ASC")
    .all(tableId)
    .map(mapCustomMetric);

/**
 * v1.25 Phase 124 (SSYNC-V125-06/-09/-10/-11/-12): assemble the ColumnRefsInput the impact report
 * walks. SELECT-only — this function writes NOTHING, matching the schema-check route's own
 * no-write guarantee (proven by that route's "byte-identical config tables" spec).
 *
 * Four TABLE-WIDE selects, not a per-dashboard loop: a column reference from ANY dashboard is
 * relevant to the table that changed, and the existing listWidgets/listDashboardLayers/
 * listDashboardDynamicViews/listViews accessors are all dashboard-scoped. `ORDER BY id ASC` on
 * each makes the input deterministic, which the report's byte-stability depends on.
 *
 * Custom metrics and column-display-config rows ARE table-scoped (their tables carry table_id),
 * so those two reuse the existing accessors unchanged.
 *
 * Visibility note: this deliberately reads EVERY dashboard's rows regardless of per-dashboard view
 * grants. The schema-check route is gated on datasets:manage AND dashboards:manage_access — an
 * administrative operation whose whole purpose is "show me everything this change breaks".
 * Filtering by the caller's dashboard grants would under-report, which is the failure mode this
 * milestone exists to prevent.
 */
export const loadColumnRefsInput = (tableId: number): ColumnRefsInput => ({
  widgets: db.prepare("SELECT * FROM widgets ORDER BY id ASC").all().map(mapWidget),
  layers: db.prepare("SELECT * FROM dashboard_layers ORDER BY id ASC").all().map(mapDashboardLayer),
  dynamicViews: db
    .prepare("SELECT * FROM dashboard_dynamic_views ORDER BY id ASC")
    .all()
    .map(mapDashboardDynamicView),
  tableViews: db
    .prepare("SELECT * FROM dashboard_table_views ORDER BY id ASC")
    .all()
    .map(mapView),
  customMetrics: listCustomMetrics(tableId),
  columnDisplayConfig: listColumnDisplayConfig(tableId),
});

export const getCustomMetric = (id: number): CustomMetricRow | undefined => {
  const row = db.prepare("SELECT * FROM custom_metrics WHERE id = ?").get(id);
  return row ? mapCustomMetric(row) : undefined;
};

export const createCustomMetric = (
  tableId: number,
  label: string,
  expression: string,
  formatSpec: unknown | null
): CustomMetricRow => {
  const info = db.prepare(`
    INSERT INTO custom_metrics (table_id, label, expression, format_spec)
    VALUES (?, ?, ?, ?)
  `).run(tableId, label, expression, formatSpec ? JSON.stringify(formatSpec) : null);
  return getCustomMetric(Number(info.lastInsertRowid))!;
};

export const updateCustomMetric = (
  id: number,
  label: string,
  expression: string,
  formatSpec: unknown | null
): CustomMetricRow | undefined => {
  // Existence-check semantics (NOT result.changes): a no-op update — same
  // values written to an existing row — reports changes:0 in SQLite, which
  // would otherwise spuriously 404 an idempotent save (Phase 100 editors may
  // re-save unchanged metrics). Gate the 404 on row existence, not changes.
  if (!getCustomMetric(id)) return undefined;
  db.prepare(`
    UPDATE custom_metrics SET
      label = ?, expression = ?, format_spec = ?, updated_at = datetime('now')
    WHERE id = ?
  `).run(label, expression, formatSpec ? JSON.stringify(formatSpec) : null, id);
  return getCustomMetric(id);
};

export const deleteCustomMetric = (id: number): boolean => {
  const result = db.prepare("DELETE FROM custom_metrics WHERE id = ?").run(id);
  return result.changes > 0;
};
