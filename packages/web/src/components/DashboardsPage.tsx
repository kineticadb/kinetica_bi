import React, { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useAuthStore } from "../store/auth";
import { PERMISSIONS } from "../lib/permissions";
import { layersUsingTable, tableRemovalWarning, widgetsUsingTable } from "../lib/tableUsage";
import {
  listDashboards,
  createDashboard,
  updateDashboard,
  deleteDashboard,
  listDashboardTables,
  getMcpHandoff,
  addDashboardTable,
  removeDashboardTable,
  listTables,
  listWidgets,
  createWidget,
  updateWidget,
  deleteWidget,
  listViews,
  createView,
  downloadDashboardExport,  // Phase 121 (DXIM-V124-01)
  keepAiChanges,  // 141: called lazily inside onKeep (api/client spec mocks lack this export)
  // 142: generateDashboard / discardGeneratedDashboard are imported lazily inside DashboardCreate handlers
  // (several specs mock ../api/client without them).
  DashboardDto,
  TableDto,
  WidgetDto,
  ViewDto,
  type ImportReportDto,  // Phase 121 (DXIM-V124-10)
} from "../api/client";
import { useApiQuery } from "../hooks/useApiQuery";
import { setGenerateIntent, GENERATE_DEFAULT_QUESTION, GENERATE_MULTI_DEFAULT_QUESTION } from "../lib/aiSession/generateIntent";  // 142 (D-01): take-once first ask
import { toSessionDvRows } from "../lib/aiDv/sessionDvRows";
import { useDynamicViewMaterializeChain } from "../hooks/useDynamicViewMaterializeChain";  // Phase 35 (DV-V16-13)
import { useViewKeepAlive } from "../hooks/useViewKeepAlive";  // Phase 78 (TTLKEEP-V115-01)
import { useCombinationOrchestrator } from "../hooks/useCombinationOrchestrator";  // Phase 90 (COMBO-V118-01/03)
import { useFilterStore } from "../store/filterStore";
import { useFilterViewStore } from "../store/filterViewStore";
import { useInfoSelectionStore } from "../store/infoSelectionStore";
import { useLastInfoClickContextStore } from "../store/lastInfoClickContextStore";
import { useSpatialFilterStore } from "../store/spatialFilterStore";
import { useDynamicViewStore } from "../store/dynamicViewStore";
import { useWidgetActionStore } from "../store/widgetActionStore";
import { useColumnDisplayConfigStore } from "../store/columnDisplayConfigStore";
import { useCustomMetricsStore } from "../store/customMetricsStore";  // Phase 99 (METRIC-V119-01/02)
import { applyWidgetAction, applyWidgetActions } from "../lib/applyWidgetAction";
import LayersModal from "./LayersModal";
import DynamicViewsModal from "./DynamicViewsModal";  // Phase 34 (DV-V16-08)
import DashboardAccessModal from "./DashboardAccessModal";  // Phase 56 (GRANTUI-V110-03)
import DashboardSettingsModal from "./DashboardSettingsModal";  // Phase 110 (FSET-V120-01)
import ImportDashboardModal from "./ImportDashboardModal";  // Phase 121 (DXIM-V124-03/-10)
import { useDashboardLayersStore } from "../store/dashboardLayersStore";
import {
  listDashboardLayers,
  listDynamicViews,
  createLayer,
  updateLayer as apiUpdateLayer,
  deleteLayer as apiDeleteLayer,
  reorderLayers as apiReorderLayers,
  dropFilterView,
  dropDynamicView,
  dropCombinationView,
  type DashboardLayerDto,
} from "../api/client";
import { useFilterCombinationStore } from "../store/filterCombinationStore";
import { useMapViewportSyncStore } from "../store/mapViewportSyncStore";
import { useFilterHighlightStore } from "../store/filterHighlightStore";
import { useMapCurrentViewStore } from "../store/mapCurrentViewStore";
import { useH3LayerStore } from "../store/h3LayerStore";
import { useBoundaryLayerStore } from "../store/boundaryLayerStore";
import { useReverseFilterMap } from "../lib/useReverseFilterMap";  // Phase 108 Plan 02 (FSCOPE-V120-01/02/03)
import type { WidgetApplyEntry } from "../lib/computeReverseFilterMap";
import { useToastStore } from "../store/toast";
import ChartCard from "./ChartCard";
import ChartConfigPanel from "./charts/ChartConfigPanel";
import { DashboardContextProvider } from "./DashboardContext";
import { WidgetCard } from "./WidgetCard";  // Phase 108 Plan 01 (FSCOPE-V120-02/03)
import { FilterChip } from "./FilterChip";  // Phase 107 Plan 01 (FPANEL-V120-09)
import { FilterPanel, type FilterPanelGroupData } from "./FilterPanel";  // Phase 107 Plan 02 (FPANEL-V120-01..08)
import { FilterPanelRail } from "./FilterPanelRail";  // Phase 107 Plan 02 (FPANEL-V120-05)
import { resolveProvenance } from "../lib/resolveProvenance";  // Phase 107 Plan 01 (FPANEL-V120-08)
import { clearAllFilters } from "../lib/clearAllFilters";  // Phase 109 Plan 01 (FCLEAR-V120-01)
import { aggregateSpatialTargetsByTable } from "../lib/spatialTargets";
import { buildChipText } from "../lib/columnTypes";
import { getAllChartTypes, getChartType } from "./charts/registry";
import { openDashboardUrl, leaveDashboardUrl, clearDashboardUrl, readDashboardIdFromSearch, readDashboardModeFromSearch, setDashboardMode, type DashboardMode } from "../lib/dashboardUrl";  // Phase 113 (DLINK-V121-01/06/07) + Phase 117 (DSET-V122-01/02/06)
import type { ViewerAiMode } from "@kinetica-bi/shared";
import { useViewerAiStore, isViewerAiRestricted } from "../store/viewerAiStore";
import { resolveRect, placeWidget, refitTextLayouts, textCharsPerLine, AI_DEFAULT_SIZE, AI_MIN_W, AI_MIN_H, type GridRect } from "@kinetica-bi/shared";
import { DEFAULT_LAYER_CONFIG } from "../lib/layerDefaults";
import { useAiConfigured } from "../lib/aiSession/aiAvailability";
import { AI_ASSISTANT_TYPE, AI_ASSISTANT_DEFAULT_SIZE } from "../lib/aiSession/constants";
import { useAiSessionStore, selectHasUnsavedAiChanges, selectPendingProposal, hasUnsavedAiChanges, hasPendingProposal } from "../store/aiSessionStore";
import { removesSavedContent } from "../lib/aiSession/mcpHandoff";
import { requestLeave } from "../lib/aiLeaveGuard";  // Phase 134 (AISES-V20-01/07)
import { useAiEditLock, isAiEditLocked } from "../hooks/useAiEditLock";
import { useAiSessionActions } from "../hooks/useAiSessionActions";
import { useProposalGhosts } from "../hooks/useProposalGhosts";
import type { SessionBaseline } from "../lib/aiSession/types";
import { AiChangeBar } from "./AiChangeBar";
import { GeneratedPendingNote, GeneratedDiscardDialog } from "./GeneratedDashboardBar";  // 142 (D-05/D-07)
import { runKeep, runReloadLatest, rectsFromLayouts, type KeepLists } from "../lib/aiSession/keepRunner";
import { buildKeepPayload } from "../lib/aiSession/keepPayload";
import { cancelAsk, type AskContext } from "../lib/aiSession/askRunner";
import { buildAskSnapshot, type AskRect } from "../lib/aiSession/buildAskRequest";
import { useEffectiveLayers } from "../hooks/useEffectiveLayers";
import { applySessionToWidgets } from "../lib/aiSession/applySession";
import { ResponsiveGridLayout, useContainerWidth, type LayoutItem, type Layout } from "react-grid-layout";
import "react-grid-layout/css/styles.css";
import "react-resizable/css/styles.css";
import { shapeChipText } from "../lib/radiusShape";

/** MCP connector (143): MCP handoff session ids already requested in this page load (the server hands each over once). */
const mcpHandoffsTaken = new Set<string>();
/** Grid width minus a full-width text widget's card and body padding. */
const MCP_TEXT_PADDING_PX = 48;

type View =
  | { mode: "list" }
  | { mode: "view"; dashboard: DashboardDto }
  | { mode: "edit"; dashboard: DashboardDto }
  | { mode: "create" }
  | { mode: "open"; dashboard: DashboardDto };

// Phase 44 (FILTER-V17-05): Filter-bar chip text now comes from buildChipText in columnTypes.ts.
// Previously duplicated here; consolidated to single source of truth.

const DashboardsPage = ({ onViewChange, initialOpenDashboard }: {
  onViewChange?: (mode: string) => void;
  // Phase 114 (DLINK-V121-02) / Phase 117 (DSET-V122-03): a dashboard resolved from
  // ?dashboard=<id>[&mode=view|edit] at boot, handed down by App.tsx together with WHICH SCREEN the
  // link named. Was a bare DashboardDto before Phase 117, when `open` was the only linkable mode.
  // Consumed ONCE, by the useState initializer below.
  initialOpenDashboard?: { dashboard: DashboardDto; mode: DashboardMode };
}) => {
  const { loading, data, error, refetch } = useApiQuery<DashboardDto[]>(() => listDashboards(), []);
  const [dashboards, setDashboards] = useState<DashboardDto[]>([]);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  // Phase 114 (DLINK-V121-02): a deep link mounts us straight into the open view, so the LIST
  // IS NEVER RENDERED — that is ROADMAP criterion 1's no-flash requirement, expressed
  // structurally rather than asserted visually.
  // Lazy initializer on purpose: mount-only. A later prop change must never re-open a dashboard.
  // Note what is NOT here: openDashboardUrl(). The user ARRIVED on this URL, so the current
  // history entry already carries ?dashboard=<id>; pushing would manufacture a second entry and
  // break Phase 113's marker logic. leaveDashboardUrl()'s unmarked-entry branch then correctly
  // writes the list URL instead of history.back()-ing the user out of the app.
  // Phase 117 (DSET-V122-03): the mode now comes in WITH the dashboard, so a view/edit arrival
  // mounts straight into that screen instead of always into `open`.
  const [view, setViewState] = useState<View>(() => {
    if (!initialOpenDashboard) return { mode: "list" };
    const { dashboard, mode } = initialOpenDashboard;
    // Explicit narrowing, not a spread: View's three dashboard-carrying members are separate union
    // arms, and `create`/`list` carry no dashboard. DashboardMode's three values map 1:1 onto the
    // three that do.
    if (mode === "view") return { mode: "view", dashboard };
    if (mode === "edit") return { mode: "edit", dashboard };
    return { mode: "open", dashboard };
  });

  const hasPermission = useAuthStore((s) => s.hasPermission);
  const canCreate = hasPermission(PERMISSIONS.DASHBOARDS_CREATE);
  const canEdit   = hasPermission(PERMISSIONS.DASHBOARDS_EDIT);
  const canDelete = hasPermission(PERMISSIONS.DASHBOARDS_DELETE);
  const canManageAccess = hasPermission(PERMISSIONS.DASHBOARDS_MANAGE_ACCESS);  // Phase 56 (GRANTUI-V110-03)
  // Phase 121 (DXIM-V124-03): mirrors the import route's OWN gate exactly — index.ts:809-812 spreads
  // requirePermission(DASHBOARDS_CREATE) AND requirePermission(DATASETS_MANAGE). An AND, so the
  // control is hidden rather than offered to someone the server will refuse.
  const canImport = canCreate && hasPermission(PERMISSIONS.DATASETS_MANAGE);

  const [accessModalDashboard, setAccessModalDashboard] = useState<DashboardDto | null>(null);  // Phase 56 (GRANTUI-V110-03)
  const [showImportModal, setShowImportModal] = useState(false);  // Phase 121 (DXIM-V124-10)
  const [exportError, setExportError] = useState<string | null>(null);  // Phase 121 (DXIM-V124-01)

  // Sync dashboards state from useApiQuery data (preserves local mutation for delete)
  useEffect(() => {
    if (data) setDashboards(data);
  }, [data]);

  const setView = (v: View) => {
    setViewState(v);
    onViewChange?.(v.mode);
  };

  // Phase 113 (DLINK-V121-06/07): react to history navigation. TWO cases, neither of
  // which ever OPENS a dashboard — resolving a URL into an open dashboard is Phase 114.
  //  1. param absent  -> the user navigated back to the list; show the list.
  //  2. param present but NO dashboard screen is on screen (we are on the list, or on create) ->
  //     the user pressed browser FORWARD into an entry they had already left. The list is on
  //     screen, so a stale ?dashboard=<id> in the address bar would describe a screen they are
  //     not on (DLINK-V121-07). Reconcile the address bar down to the list, in place.
  //     replaceState via clearDashboardUrl(), NOT a push and NOT an open.
  //  Phase 117 (DSET-V122-01/02): widened from one dashboard-screen state to three (open/view/
  //  edit). The mode qualifier is deliberately NOT reconciled here. `view <-> edit` does reach a
  //  differing mode on the same entry (transitions #9 and #11), but only ever via `replaceState`,
  //  never via a `pushState`/`popstate` pair — so `popstate` itself can never observe a mismatch,
  //  and a third case would be dead code.
  useEffect(() => {
    const openId = view.mode === "open" ? view.dashboard.id : null;
    const onPopState = () => {
      // Phase 134 (D-15): popstate cannot be vetoed, so with unsaved AI changes we restore the
      // entry the browser just popped and ask. Discard resets the session BEFORE proceed(), so
      // the popstate fired by leaveDashboardUrl()'s history.back() takes the clean path.
      // MEDIUM confidence; fallback documented in 134-08-PLAN.
      if (openId !== null && readDashboardIdFromSearch(window.location.search) === null && (hasUnsavedAiChanges() || hasPendingProposal())) {
        openDashboardUrl(openId);
        requestLeave(() => {
          leaveDashboardUrl();
          setViewState({ mode: "list" });
          onViewChange?.("list");
        });
        return;
      }
      if (readDashboardIdFromSearch(window.location.search) === null) {
        setViewState({ mode: "list" });
        onViewChange?.("list");
      } else if (view.mode !== "open" && view.mode !== "view" && view.mode !== "edit") {
        clearDashboardUrl();
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [onViewChange, view]);

  const handleDelete = (dash: DashboardDto) => {
    if (!window.confirm(`Delete dashboard "${dash.name}"?`)) return;
    deleteDashboard(dash.id)
      .then(() => setDashboards((prev) => prev.filter((d) => d.id !== dash.id)))
      .catch((err) => setDeleteError(err.message));
  };

  if (view.mode === "open") {
    return (
      <DashboardOpen
        dashboard={view.dashboard}
        onBack={() => { leaveDashboardUrl(); setView({ mode: "list" }); }}
        onDashboardUpdated={(updated) => {
          setView({ mode: "open", dashboard: updated });
          setDashboards((prev) => prev.map((d) => (d.id === updated.id ? updated : d)));
        }}
        onGeneratedDiscarded={(id) => {
          leaveDashboardUrl();
          setDashboards((prev) => prev.filter((d) => d.id !== id));
          setView({ mode: "list" });
        }}
      />
    );
  }

  if (view.mode === "create") {
    return (
      <DashboardCreate
        onBack={() => setView({ mode: "list" })}
        onGenerated={(d) => {
          setDashboards((prev) => [d, ...prev]);
          openDashboardUrl(d.id);
          setView({ mode: "open", dashboard: d });
        }}
        onOpenExisting={(id) => {
          const d = dashboards.find((x) => x.id === id);
          if (d) { openDashboardUrl(id); setView({ mode: "open", dashboard: d }); }
          else { refetch(); setView({ mode: "list" }); }
        }}
        onDiscardedExisting={(id) => setDashboards((prev) => prev.filter((x) => x.id !== id))}
        onSaved={(created) => {
          setDashboards((prev) => [created, ...prev]);
          // Phase 117 (DSET-V122-01): the first-ever linkable moment for a fresh dashboard — push.
          openDashboardUrl(created.id, "view");
          setView({ mode: "view", dashboard: created });
        }}
      />
    );
  }

  if (view.mode === "view") {
    return (
      <DashboardDetail
        dashboard={view.dashboard}
        onBack={() => { leaveDashboardUrl(); setView({ mode: "list" }); }}
        onEdit={() => {
          // Phase 117 (DSET-V122-02): in-place mode change on the SAME entry — not a leave and not
          // a fresh open. No table analogue: TableDetail has no Edit affordance. setDashboardMode
          // preserves whether this entry is ours, which leaveDashboardUrl() must still read
          // correctly afterwards.
          setDashboardMode(view.dashboard.id, "edit");
          setView({ mode: "edit", dashboard: view.dashboard });
        }}
      />
    );
  }

  if (view.mode === "edit") {
    return (
      <DashboardEdit
        dashboard={view.dashboard}
        onBack={() => { leaveDashboardUrl(); setView({ mode: "list" }); }}
        onSaved={(updated) => {
          setDashboards((prev) => prev.map((d) => (d.id === updated.id ? updated : d)));
          // Phase 117 (DSET-V122-02): in-place. Reachable from TWO origins (a fresh list->edit
          // push, or an in-place view->edit) — ONE call site handles both, because setDashboardMode
          // preserves whatever window.history.state already was.
          setDashboardMode(updated.id, "view");
          setView({ mode: "view", dashboard: updated });
        }}
      />
    );
  }

  return (
    <div className="dashboard-list">
      <ChartCard
        title="Dashboards"
        description="All saved dashboards from the backend"
        actions={
          canCreate || canImport ? (
            <div className="ds-actions">
              {canCreate && (
                <button className="btn-primary btn-sm" onClick={() => setView({ mode: "create" })}>
                  + New Dashboard
                </button>
              )}
              {canImport && (
                <button className="ghost-sm" onClick={() => setShowImportModal(true)}>
                  Import dashboard
                </button>
              )}
            </div>
          ) : undefined
        }
      >
        {loading && <div className="muted">Loading dashboards…</div>}
        {error && error.kind === "permission" && (
          <div className="widget-permission-denied">Permission denied</div>
        )}
        {error && error.kind !== "permission" && (
          <div className="error">{error.message}</div>
        )}
        {deleteError && <div className="error">{deleteError}</div>}
        {exportError && <div className="error">{exportError}</div>}
        {!loading && !error && dashboards.length === 0 && <div className="muted">No dashboards have been shared with you yet.</div>}
        {!loading && !error && dashboards.length > 0 && (
          <div className="datasets-table">
            <div className="ds-header dash-grid">
              <span>Name</span>
              <span>Description</span>
              <span>Updated</span>
              <span>Actions</span>
            </div>
            {dashboards.map((dash) => (
              <div key={dash.id} className="ds-row dash-grid">
                <span className="ds-name">{dash.name}{dash.generated_pending && <span className="muted"> · Not kept yet</span>}</span>
                <span className="ds-schema">{dash.description || "—"}</span>
                <span className="ds-meta">{new Date(dash.updated_at).toLocaleString()}</span>
                <span className="ds-actions">
                  <button className="btn-primary btn-sm" onClick={() => { openDashboardUrl(dash.id); setView({ mode: "open", dashboard: dash }); }}>
                    Open
                  </button>
                  <button className="ghost-sm" onClick={() => { openDashboardUrl(dash.id, "view"); setView({ mode: "view", dashboard: dash }); }}>
                    View
                  </button>
                  {canEdit && (
                    <button className="ghost-sm" onClick={() => { openDashboardUrl(dash.id, "edit"); setView({ mode: "edit", dashboard: dash }); }}>
                      Edit
                    </button>
                  )}
                  {canDelete && (
                    <button className="ghost-sm ghost-danger" onClick={() => handleDelete(dash)}>
                      Delete
                    </button>
                  )}
                  {canManageAccess && (
                    <button className="ghost-sm" onClick={() => setAccessModalDashboard(dash)}>
                      Manage access
                    </button>
                  )}
                  <button
                    className="ghost-sm"
                    onClick={() => {
                      setExportError(null);
                      downloadDashboardExport(dash).catch((err) => setExportError((err as Error).message));
                    }}
                  >
                    Export
                  </button>
                </span>
              </div>
            ))}
          </div>
        )}
      </ChartCard>
      {accessModalDashboard && (
        <DashboardAccessModal
          dashboardId={accessModalDashboard.id}
          dashboardName={accessModalDashboard.name}
          onClose={() => setAccessModalDashboard(null)}
        />
      )}
      {showImportModal && (
        <ImportDashboardModal
          onClose={() => setShowImportModal(false)}
          // The modal stays open showing the report; the list refreshes underneath so the imported
          // dashboard is already there when the operator closes it. refetch() rather than a local
          // prepend: the report carries only dashboardId/dashboardName, not a full DashboardDto.
          onImported={() => refetch()}
        />
      )}
    </div>
  );
};

const DashboardDetail = ({
  dashboard,
  onBack,
  onEdit
}: {
  dashboard: DashboardDto;
  onBack: () => void;
  onEdit: () => void;
}) => {
  const hasPermission = useAuthStore((s) => s.hasPermission);
  const canEdit = hasPermission(PERMISSIONS.DASHBOARDS_EDIT);

  // Phase 117 (DSET-V122-06): leaving the settings screen by ANY route must clear the address bar.
  // App.tsx renders DashboardsPage conditionally, so a sidebar click to Datasets/Settings fully
  // unmounts this component while the bar still says ?dashboard=<id>&mode=view — copying the link
  // at that moment shares a screen the user is no longer on.
  //
  // NET-NEW: this screen had no such timer before Phase 117, because it was not linkable.
  // Deliberately its OWN small effect, NOT folded into DashboardOpen's existing unmount timer —
  // that one is entangled with a 13-Zustand-store reset and is keyed to a different component's
  // lifecycle.
  //
  // Deferred by one macrotask, mirroring DashboardOpen's timer, for two reasons:
  //  (a) StrictMode runs mount -> cleanup -> mount on the SAME hook state in dev (main.tsx), so the
  //      spurious cleanup fires right after a URL write; deferring lets the re-mount cancel it.
  //  (b) it lets the auth status settle, so a 401/logout teardown is reliably seen as unauthenticated.
  //
  // ⚠️ THE GUARD IS ON id AND MODE, NOT id ALONE. The in-app Edit button (transition #9) unmounts
  // THIS component while the SAME dashboard id stays in the bar under a different qualifier. An
  // id-only guard — which is all DashboardOpen ever needed, because `open` has no in-place sibling
  // transition — would pass and wipe the ?mode=edit that the click just wrote. Mode-scoping is what
  // makes a per-component timer safe here at all; DatasetsPage solved the same hazard by putting a
  // single timer on the PAGE instead.
  const detailClearUrlTimer = useRef<number | null>(null);
  useEffect(() => {
    if (detailClearUrlTimer.current !== null) {
      clearTimeout(detailClearUrlTimer.current);   // StrictMode re-mount: cancel the spurious clear
      detailClearUrlTimer.current = null;
    }
    const openedId = dashboard.id;
    return () => {
      detailClearUrlTimer.current = window.setTimeout(() => {
        if (useAuthStore.getState().status !== "authenticated") return;              // 401/logout: leave it for the re-auth journey
        if (readDashboardIdFromSearch(window.location.search) !== openedId) return;  // not OUR param (already clean, or another dashboard's)
        if (readDashboardModeFromSearch(window.location.search) !== "view") return;  // we moved to edit in place — that URL is current, not stale
        clearDashboardUrl();
      }, 0);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mount/unmount-lifetime effect; dashboard.id is fixed for this instance
  }, []);

  return (
  <div className="dashboard-list">
    <ChartCard
      title={dashboard.name}
      description={dashboard.description || "No description"}
      actions={
        <div className="ds-actions">
          {canEdit && <button className="ghost-sm" onClick={onEdit}>Edit</button>}
          <button className="ghost-sm" onClick={onBack}>Back</button>
        </div>
      }
    >
      <div className="ds-detail">
        {dashboard.description && (
          <div className="ds-detail-row">
            <span className="ds-detail-label">Description</span>
            <span>{dashboard.description}</span>
          </div>
        )}
        <div className="ds-detail-row">
          <span className="ds-detail-label">Created</span>
          <span>{new Date(dashboard.created_at).toLocaleString()}</span>
        </div>
        <div className="ds-detail-row">
          <span className="ds-detail-label">Updated</span>
          <span>{new Date(dashboard.updated_at).toLocaleString()}</span>
        </div>
      </div>
    </ChartCard>
  </div>
  );
};

const DashboardEdit = ({
  dashboard,
  onBack,
  onSaved
}: {
  dashboard: DashboardDto;
  onBack: () => void;
  onSaved: (updated: DashboardDto) => void;
}) => {
  const [name, setName] = useState(dashboard.name);
  const [description, setDescription] = useState(dashboard.description || "");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  // Phase 117 (DSET-V122-06): leaving the edit screen by ANY route must clear the address bar.
  // App.tsx renders DashboardsPage conditionally, so a sidebar click to Datasets/Settings fully
  // unmounts this component while the bar still says ?dashboard=<id>&mode=edit — copying the link
  // at that moment shares a screen the user is no longer on.
  //
  // NET-NEW: this screen had no such timer before Phase 117, because it was not linkable.
  // Deliberately its OWN small effect, NOT folded into DashboardOpen's existing unmount timer —
  // that one is entangled with a 13-Zustand-store reset and is keyed to a different component's
  // lifecycle.
  //
  // Deferred by one macrotask, mirroring DashboardOpen's timer, for two reasons:
  //  (a) StrictMode runs mount -> cleanup -> mount on the SAME hook state in dev (main.tsx), so the
  //      spurious cleanup fires right after a URL write; deferring lets the re-mount cancel it.
  //  (b) it lets the auth status settle, so a 401/logout teardown is reliably seen as unauthenticated.
  //
  // ⚠️ THE GUARD IS ON id AND MODE, NOT id ALONE. The after-Save edit->view transition (transition
  // #11) unmounts THIS component while the SAME dashboard id stays in the bar under a different
  // qualifier. An id-only guard — which is all DashboardOpen ever needed, because `open` has no
  // in-place sibling transition — would pass and wipe the ?mode=view that the Save just wrote.
  // Mode-scoping is what makes a per-component timer safe here at all; DatasetsPage solved the
  // same hazard by putting a single timer on the PAGE instead.
  const editClearUrlTimer = useRef<number | null>(null);
  useEffect(() => {
    if (editClearUrlTimer.current !== null) {
      clearTimeout(editClearUrlTimer.current);   // StrictMode re-mount: cancel the spurious clear
      editClearUrlTimer.current = null;
    }
    const openedId = dashboard.id;
    return () => {
      editClearUrlTimer.current = window.setTimeout(() => {
        if (useAuthStore.getState().status !== "authenticated") return;              // 401/logout: leave it for the re-auth journey
        if (readDashboardIdFromSearch(window.location.search) !== openedId) return;  // not OUR param (already clean, or another dashboard's)
        if (readDashboardModeFromSearch(window.location.search) !== "edit") return;  // we moved to view in place (after-Save) — that URL is current, not stale
        clearDashboardUrl();
      }, 0);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mount/unmount-lifetime effect; dashboard.id is fixed for this instance
  }, []);

  const handleSave = () => {
    setSaving(true);
    setSaveError(null);
    updateDashboard(dashboard.id, { name, description })
      .then(onSaved)
      .catch((err) => setSaveError(err.message))
      .finally(() => setSaving(false));
  };

  return (
    <div className="dashboard-list">
      <ChartCard
        title={`Edit: ${dashboard.name}`}
        actions={<button className="ghost-sm" onClick={onBack}>Cancel</button>}
      >
        <div className="ds-form">
          <label className="ds-field">
            <span className="ds-field-label">Name</span>
            <input value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          <label className="ds-field">
            <span className="ds-field-label">Description</span>
            <input value={description} onChange={(e) => setDescription(e.target.value)} />
          </label>
          {saveError && <div className="error">{saveError}</div>}
          <button className="btn-primary" onClick={handleSave} disabled={saving || !name}>
            {saving ? "Saving…" : "Save"}
          </button>
        </div>
      </ChartCard>
    </div>
  );
};

type GridBreakpoint = "lg" | "md" | "sm" | "xs" | "xxs";
const GRID_BREAKPOINTS: Record<GridBreakpoint, number> = { lg: 1200, md: 996, sm: 768, xs: 480, xxs: 0 };
const GRID_COLS: Record<GridBreakpoint, number> = { lg: 36, md: 36, sm: 18, xs: 12, xxs: 6 };
/** The breakpoint ResponsiveGridLayout picks for this width (largest whose threshold is below it); pinned to lg in panel mode. */
function activeGridBreakpoint(width: number, panelMode: boolean): GridBreakpoint {
  if (panelMode) return "lg";
  const order: GridBreakpoint[] = ["lg", "md", "sm", "xs", "xxs"];
  return order.find((b) => width > GRID_BREAKPOINTS[b]) ?? "xxs";
}

const DashboardCreate = ({
  onBack,
  onSaved,
  onGenerated,
  onOpenExisting,
  onDiscardedExisting
}: {
  onBack: () => void;
  onSaved: (created: DashboardDto) => void;
  onGenerated: (created: DashboardDto) => void;
  onOpenExisting: (id: number) => void;
  onDiscardedExisting: (id: number) => void;
}) => {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  // 142 (D-01): Generate from a table. Only for ai:use users on an AI-enabled server.
  const canAi = useAuthStore((s) => s.hasPermission)(PERMISSIONS.AI_USE);
  const aiOn = useAiConfigured(canAi) === true;
  const [generate, setGenerate] = useState(false);
  const [tables, setTables] = useState<TableDto[] | null>(null);
  const [rows, setRows] = useState<(number | null)[]>([null]);
  const [autoName, setAutoName] = useState("");
  const [prompt, setPrompt] = useState("");
  const [pending, setPending] = useState<{ id: number; name: string } | null>(null);
  const inFlight = useRef(false);
  const generating = generate && canAi && aiOn;
  const multi = rows.length > 1;
  const ids = rows.filter((x): x is number => x !== null);
  const ready = ids.length === rows.length;
  const nameFor = (r: (number | null)[]) => {
    const first = tables?.find((t) => t.id === r[0]);
    if (!first) return "";
    const more = r.filter((x) => x !== null).length - 1;
    return more > 0 ? `${first.name} and ${more} more overview` : `${first.name} overview`;
  };
  // 154: fill only while the name is empty or still the form's own suggestion
  const applyRows = (r: (number | null)[]) => {
    setRows(r);
    const n = nameFor(r);
    if (n && (!name.trim() || name === autoName)) {
      setName(n);
      setAutoName(n);
    }
  };
  const setRow = (i: number, id: number) => applyRows(rows.map((x, j) => (j === i ? id : x)));
  const addRow = () => applyRows([...rows, null]);
  const removeRow = (i: number) => applyRows(rows.filter((_, j) => j !== i));
  const available = (i: number) => (tables ?? []).filter((t) => !rows.some((x, j) => j !== i && x === t.id));

  useEffect(() => {
    if (!generating || tables !== null) return;
    let live = true;
    listTables()
      .then((t) => { if (live) setTables(t); })
      .catch((err) => { if (live) { setTables([]); setSaveError(err.message); } });
    return () => { live = false; };
  }, [generating, tables]);

  const handleSave = () => {
    setSaving(true);
    setSaveError(null);
    createDashboard({ name, description })
      .then(onSaved)
      .catch((err) => setSaveError(err.message))
      .finally(() => setSaving(false));
  };

  const handleGenerate = async () => {
    if (inFlight.current || !ready) return;
    inFlight.current = true;
    setSaving(true);
    setSaveError(null);
    setPending(null);
    try {
      const { generateDashboard } = await import("../api/client");
      const r = await generateDashboard({
        name: name.trim(),
        ...(description.trim() ? { description: description.trim() } : {}),
        ...(multi ? { tableIds: ids } : { tableId: ids[0] })
      });
      if (r.ok) {
        setGenerateIntent(r.dashboard.id, prompt, multi ? GENERATE_MULTI_DEFAULT_QUESTION : GENERATE_DEFAULT_QUESTION);
        onGenerated(r.dashboard);
      } else if (r.kind === "pending") {
        setPending(r.existing);
      } else {
        setSaveError(r.message);
      }
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  };

  const discardPending = async () => {
    if (!pending) return;
    const { id } = pending;
    try {
      const { discardGeneratedDashboard } = await import("../api/client");
      await discardGeneratedDashboard(id);
      setPending(null);
      onDiscardedExisting(id);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : "Failed to discard the dashboard");
    }
  };

  return (
    <div className="dashboard-list">
      <ChartCard
        title="New Dashboard"
        actions={<button className="ghost-sm" onClick={onBack}>Cancel</button>}
      >
        <div className="ds-form">
          <label className="ds-field">
            <span className="ds-field-label">Name</span>
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Dashboard name" />
          </label>
          <label className="ds-field">
            <span className="ds-field-label">Description</span>
            <input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Optional description" />
          </label>
          {canAi && aiOn && (
            <div className="config-group">
              <label className="config-toggle">
                <input type="checkbox" checked={generate} onChange={(e) => setGenerate(e.target.checked)} /> {multi ? "Generate from tables" : "Generate from a table"}
              </label>
              {generate && (
                <>
                  <label className="ds-field">
                    <span className="ds-field-label">Table</span>
                    <select
                      className="ds-select"
                      value={rows[0] ?? ""}
                      onChange={(e) => setRow(0, Number(e.target.value))}
                    >
                      <option value="" disabled>Choose a table</option>
                      {available(0).map((t) => (
                        <option key={t.id} value={t.id}>{t.schema ? `${t.schema}.${t.name}` : t.name}</option>
                      ))}
                    </select>
                  </label>
                  {rows.slice(1).map((row, k) => {
                    const i = k + 1;
                    const n = i + 1;
                    return (
                      <div className="ds-field" key={i}>
                        <span className="ds-field-label">Table {n}</span>
                        <div className="ds-actions gen-table-row">
                          <select
                            className="ds-select"
                            aria-label={`Table ${n}`}
                            value={row ?? ""}
                            onChange={(e) => setRow(i, Number(e.target.value))}
                          >
                            <option value="" disabled>Choose a table</option>
                            {available(i).map((t) => (
                              <option key={t.id} value={t.id}>{t.schema ? `${t.schema}.${t.name}` : t.name}</option>
                            ))}
                          </select>
                          <button type="button" className="ghost-sm" aria-label={`Remove table ${n}`} onClick={() => removeRow(i)}>×</button>
                        </div>
                      </div>
                    );
                  })}
                  {rows.length < 4 && (
                    <div className="ds-actions">
                      <button type="button" className="ghost-sm" onClick={addRow}>Add table</button>
                    </div>
                  )}
                  <label className="ds-field">
                    <span className="ds-field-label">What do you want to see?</span>
                    <input value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="Optional, for example: tips by payment type" />
                  </label>
                  <span className="muted">
                    {multi
                      ? "The AI builds 4 to 8 charts from these tables and joins them where it can. Nothing is saved until you keep it."
                      : "The AI builds 4 to 8 charts from this table. Nothing is saved until you keep it."}
                  </span>
                </>
              )}
            </div>
          )}
          {pending ? (
            <div className="config-group">
              <span>You already have a generated dashboard that isn't kept yet: "{pending.name}". Keep or discard it first.</span>
              <div className="ds-actions">
                <button className="btn-primary btn-sm" onClick={() => onOpenExisting(pending.id)}>Open it</button>
                <button className="ghost-sm ghost-danger" onClick={discardPending}>Discard it</button>
              </div>
            </div>
          ) : (
            saveError && <div className="error">{saveError}</div>
          )}
          {generating ? (
            <button className="btn-primary" onClick={handleGenerate} disabled={saving || !name.trim() || !ready}>
              {saving ? "Generating…" : "Generate dashboard"}
            </button>
          ) : (
            <button className="btn-primary" onClick={handleSave} disabled={saving || !name}>
              {saving ? "Creating…" : "Create Dashboard"}
            </button>
          )}
        </div>
      </ChartCard>
    </div>
  );
};

/** 139: columns_json arrives parsed or as a JSON string (DynamicViewRow note); returns names/types only. */
function normalizeDvColumns(v: unknown): { name: string; type: string }[] | null {
  let arr: unknown = v;
  if (typeof v === "string") {
    try { arr = JSON.parse(v); } catch { return null; }
  }
  if (!Array.isArray(arr)) return null;
  const out = arr
    .filter((c): c is { name: string; type: string } => !!c && typeof (c as { name?: unknown }).name === "string" && typeof (c as { type?: unknown }).type === "string")
    .map((c) => ({ name: c.name, type: c.type }));
  return out.length > 0 ? out : null;
}

const getVisualizationTypes = (canUseAi: boolean) =>
  getAllChartTypes()
    // 137 (AIGOV-V20-01): the AI Assistant is listed only for ai:use users on an AI-enabled server.
    .filter((ct) => canUseAi || ct.type !== AI_ASSISTANT_TYPE)
    // Hide non-functional / retired types (addable:false) from the add-visualization picker.
    // They stay registered so any pre-existing widget of that type still renders.
    .filter((ct) => ct.addable !== false)
    .map((ct) => ({ value: ct.type, label: ct.label, icon: ct.icon }));

const getWidgetLayout = (widget: WidgetDto, index: number): LayoutItem => ({
  i: String(widget.id),
  ...resolveRect(widget.config?.layout as Partial<GridRect> | undefined, index),
  minW: AI_MIN_W,
  minH: AI_MIN_H,
});

const DashboardOpen = ({
  dashboard,
  onBack,
  onDashboardUpdated,
  onGeneratedDiscarded
}: {
  dashboard: DashboardDto;
  onBack: () => void;
  onDashboardUpdated?: (dashboard: DashboardDto) => void;
  /** 142 D-05: the unkept generated dashboard was deleted server-side; the owner returns to the list. */
  onGeneratedDiscarded?: (id: number) => void;
}) => {
  const [genDiscardOpen, setGenDiscardOpen] = useState(false);
  const pending = dashboard.generated_pending === true;
  const hasPermission = useAuthStore((s) => s.hasPermission);
  const rawCanEdit         = hasPermission(PERMISSIONS.DASHBOARDS_EDIT);
  const canCreatePerm      = hasPermission(PERMISSIONS.DASHBOARDS_CREATE);
  const rawCanConfigure    = hasPermission(PERMISSIONS.WIDGETS_CONFIGURE);
  const rawCanDynamicViews = hasPermission(PERMISSIONS.DYNAMIC_VIEWS_MANAGE);
  const rawCanLayers       = hasPermission(PERMISSIONS.LAYERS_MANAGE);

  const tablesQuery = useApiQuery<TableDto[]>(() => listDashboardTables(dashboard.id), [dashboard.id]);
  const widgetsQuery = useApiQuery<WidgetDto[]>(() => listWidgets(dashboard.id), [dashboard.id]);
  const viewsQuery = useApiQuery<ViewDto[]>(() => listViews(dashboard.id), [dashboard.id]);

  const [associatedTables, setAssociatedTables] = useState<TableDto[]>([]);
  const [views, setViews] = useState<ViewDto[]>([]);
  const [widgets, setWidgets] = useState<WidgetDto[]>([]);
  const [showTableModal, setShowTableModal] = useState(false);
  const [showVizModal, setShowVizModal] = useState(false);
  // 137: fetch availability only when the picker is open and the user may use AI.
  const canUseAiPerm = hasPermission(PERMISSIONS.AI_USE);
  const aiConfigured = useAiConfigured(canUseAiPerm && showVizModal);
  const canUseAi = canUseAiPerm && aiConfigured === true;
  const [showLayersModal, setShowLayersModal] = useState(false);
  const [showDynamicViewsModal, setShowDynamicViewsModal] = useState(false);  // Phase 34 (DV-V16-08)
  const [showSettingsModal, setShowSettingsModal] = useState(false);  // Phase 110 (FSET-V120-01)
  const [configuringWidget, setConfiguringWidget] = useState<WidgetDto | null>(null);

  // Phase 110 (FSET-V120-01): save-on-change PATCH of filter_display_mode, then lift the
  // returned dashboard back up so the Phase-107 isPanelMode XOR switch re-renders LIVE
  // (no reload). Errors propagate so DashboardSettingsModal's catch can toast.
  const handleChangeDisplayMode = async (mode: "topbar" | "panel") => {
    // Belt-and-braces (134-RESEARCH Q4): buttons are gated by can*, but a stale closure or indirect
    // route must not persist while AI changes are unsaved.
    if (isAiEditLocked()) return;
    const updated = await updateDashboard(dashboard.id, { filter_display_mode: mode });
    onDashboardUpdated?.(updated);
  };

  const handleChangeViewerAi = async (mode: ViewerAiMode) => {
    if (isAiEditLocked()) return;
    const updated = await updateDashboard(dashboard.id, { viewer_ai: mode });
    onDashboardUpdated?.(updated);
  };

  // 152: publish the effective Viewer AI mode for THIS user before paint, so a restricted user never sees an ask
  // box flash. RAW edit permission (not the lock-ANDed canEdit), exactly as AiChangeBar decides canKeep.
  useLayoutEffect(() => {
    useViewerAiStore.getState().set({
      dashboardId: dashboard.id,
      mode: dashboard.viewer_ai ?? "session_only",
      restricted: isViewerAiRestricted({ canEdit: rawCanEdit, ownUnkept: pending, canCreate: canCreatePerm }),
    });
  }, [dashboard.id, dashboard.viewer_ai, rawCanEdit, pending, canCreatePerm]);
  // 152: leaving or switching dashboards drops the mode.
  useEffect(() => () => useViewerAiStore.getState().reset(), [dashboard.id]);

  // v1.16 Aurora single-bar layout: hoist this dashboard's title + toolbar into the
  // topbar strip via a portal, instead of a separate header row below the topbar.
  // Falls back to an inline header when the slot is absent (unit tests that render
  // DashboardOpen without the app shell), so the toolbar buttons stay queryable.
  const [topbarSlotEl, setTopbarSlotEl] = useState<HTMLElement | null>(null);
  useEffect(() => {
    setTopbarSlotEl(document.getElementById("topbar-left-slot"));
  }, []);

  // Phase 35 (DV-V16-13): orchestrator hook — mounted ONCE at DashboardOpen scope.
  // Owns the dashboard's dynamic-view list + the cascading materialize chain
  // (markPending → materializeDynamicView → setView/setError) driven by filterVersion +
  // filterCombinationStore (the dv source combination, materialized by
  // useCombinationOrchestrator below). A capped dv with no filter takes a local
  // no_filter fast-path, preventing N materialize calls on mount. `dynamicViews` is the SINGLE source of truth for the
  // dashboard's dv list, threaded through DashboardContext + WidgetConfigModal +
  // LayersModal. Phase 35 Plan 05: `retry` is now threaded through
  // DashboardContext so renderers' error-state Retry button can re-fire the
  // cascade for a specific dynamic-view id.
  // 139: session selectors sit above the chain — AI views fold into its single merge point.
  const sessionDerived = useAiSessionStore((s) => s.derived);
  const dvNonce = useAiSessionStore((s) => s.dvNonce);
  const dvGen = useAiSessionStore((s) => s.dvGen);
  const dvColumns = useAiSessionStore((s) => s.dvColumns);
  const sessionDvRows = useMemo(
    () => toSessionDvRows(sessionDerived.addedDynamicViews, { dashboardId: dashboard.id, nonce: dvNonce, gen: dvGen, columns: dvColumns, tables: associatedTables }),
    [sessionDerived.addedDynamicViews, dashboard.id, dvNonce, dvGen, dvColumns, associatedTables],
  );
  // 139: single merge point — saved minus session-removed, plus AI session views (negative ids).
  const { dynamicViews, savedDynamicViews, retry: retryDynamicView, setSavedDynamicViews } = useDynamicViewMaterializeChain(dashboard.id, widgets, sessionDvRows, sessionDerived.removedDynamicViewIds);

  // Phase 78 (TTLKEEP-V115-01): dashboard-level keep-alive — fires a lightweight READ touch
  // against each live materialized view (filter-views + dynamic-views) ~ttlKeepaliveLeadMinutes
  // before expiry, re-arming after each touch; tears down all timers/controllers on dashboard
  // switch / unmount (teardown is internal to the hook's empty-deps effect). READ-only — never
  // materializes (AggregatedWidgetRenderer stays sole materialize trigger).
  useViewKeepAlive(dashboard.id);

  // Phase 12: Layer store subscription
  // Phase 134: `savedLayers` feeds persisting/editing sites (LayersModal, auto-create);
  // `layers` is saved + AI session add/remove for every read-only site.
  const savedLayers = useDashboardLayersStore((s) => s.layers);
  const layers = useEffectiveLayers();
  const editLocked = useAiEditLock();
  // Phase 134 (D-15): reload / tab close warns while AI changes are unsaved. Symmetric add/remove
  // keyed on the dirty boolean keeps StrictMode (mount, cleanup, mount) at exactly one live
  // listener. Never reset() here: the unmount cleanup chain (134-05) is what discards.
  const aiDirty = useAiSessionStore(selectHasUnsavedAiChanges);
  // 150: a pending proposal also arms the warning (leave checks only; the edit lock stays on aiDirty).
  const aiPending = useAiSessionStore((s) => selectPendingProposal(s) !== null);
  const aiLeaveArmed = aiDirty || aiPending;
  useEffect(() => {
    if (!aiLeaveArmed) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (!hasUnsavedAiChanges() && !hasPendingProposal()) return;
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [aiLeaveArmed]);
  // Phase 134 D-07: ONE lock source AND-ed into the four gates; every toolbar button,
  // WidgetCard control, Reconfigure CTA and saved-item drag/resize reads these.
  const canEdit         = rawCanEdit && !editLocked;
  const canConfigure    = rawCanConfigure && !editLocked;
  const canDynamicViews = rawCanDynamicViews && !editLocked;
  const canLayers       = rawCanLayers && !editLocked;
  const sessionGeometry = useAiSessionStore((s) => s.geometry);
  const effectiveWidgets = useMemo(() => applySessionToWidgets(widgets, sessionDerived), [widgets, sessionDerived]);
  // Saved items keep their SAVED index for the fallback position (an AI removal must not shift
  // the others) and are `static` while AI changes are unsaved (D-13). AI items use session
  // geometry (user drag), then derived.layout (AI set_layout), then config.layout, then placement.
  // Phase 136 (D-07/D-08): AI overrides via derived.layout; new AI widgets gap-fill with per-type sizes (shared placeWidget).
  const layouts = useMemo(() => {
    const out: LayoutItem[] = widgets
      .map((w, i) => getWidgetLayout(w, i))
      .filter((it) => !sessionDerived.removedWidgetIds.has(Number(it.i)))
      .map((it) => {
        const o = sessionDerived.layout[Number(it.i)];
        const item = o ? { ...it, ...o } : it;
        return editLocked ? { ...item, static: true } : item;
      });
    for (const w of sessionDerived.addedWidgets) {
      const g = sessionGeometry[w.id] ?? sessionDerived.layout[w.id];
      const c = w.config?.layout as Partial<LayoutItem> | undefined;
      const full = c && [c.x, c.y, c.w, c.h].every((n) => typeof n === "number");
      const rect: GridRect = g ?? (full
        ? { x: c!.x!, y: c!.y!, w: c!.w!, h: c!.h! }
        : placeWidget(out, (AI_DEFAULT_SIZE as Record<string, { w: number; h: number }>)[w.type] ?? { w: 18, h: 24 }));
      out.push({ i: String(w.id), x: rect.x, y: rect.y, w: rect.w, h: rect.h, minW: AI_MIN_W, minH: AI_MIN_H });
    }
    return out;
  }, [widgets, sessionDerived, sessionGeometry, editLocked]);
  const setLayers = useDashboardLayersStore((s) => s.setLayers);

  const maxBarGroupBySeriesCap = useAuthStore((s) => s.maxBarGroupBySeriesCap);
  // 141 Keep: refetch the four lists, then swap them in one synchronous block (runKeep owns the order).
  const reloadLists = async (): Promise<KeepLists> => {
    const [w, l, t, dv] = await Promise.all([
      listWidgets(dashboard.id),
      listDashboardLayers(dashboard.id),
      listDashboardTables(dashboard.id),
      listDynamicViews(dashboard.id),
    ]);
    return { widgets: w, layers: l, tables: t, dynamicViews: dv.dynamic_views };
  };
  const applyLists = (x: KeepLists) => {
    setWidgets(x.widgets);
    setLayers(x.layers);
    setAssociatedTables(x.tables);
    setSavedDynamicViews(x.dynamicViews);
  };
  const runKeepNow = () =>
    runKeep({
      dashboardId: dashboard.id,
      buildPayload: (baselineVersion) => {
        const s = useAiSessionStore.getState();
        return buildKeepPayload({
          baselineVersion,
          derived: s.derived,
          savedWidgets: widgets,
          savedLayers,
          tempLayerVisibility: s.tempLayerVisibility,
          rects: rectsFromLayouts(layouts),
          overlay: { tables: associatedTables, maxBarGroupBySeriesCap },
        });
      },
      keep: (id, body) => keepAiChanges(id, body), // lazy: api/client spec mocks lack this export
      reloadLists,
      applyLists,
    });
  const onKeep = async () => {
    const o = await runKeepNow();
    // 142 D-05: the first Keep makes a generated dashboard ordinary; learn the cleared flag from the server.
    if (pending && (o.kind === "saved" || o.kind === "saved_no_refresh")) {
      try {
        const fresh = (await listDashboards()).find((d) => d.id === dashboard.id);
        if (fresh) onDashboardUpdated?.(fresh);
      } catch { /* the note stays until reload; harmless */ }
    }
    return o;
  };
  const onReloadLatest = () => runReloadLatest({ dashboardId: dashboard.id, reloadLists, applyLists });

  // Phase 90 (COMBO-V118-01 / COMBO-V118-03): dashboard-level combination-view orchestrator.
  // Fires one POST per UNIQUE resolved filter combination per filterVersion tick, ref-counts +
  // DROPs at 0, and enforces the per-table ceiling (env var via /api/me) with all-filters fallback.
  // DUAL-TRIGGER (Phase 90): runs ALONGSIDE AggregatedWidgetRenderer Effect 1 — combination views
  // carry a distinct _c<hash8> suffix and are not read by any renderer until Phase 91/92.
  // Phase 92 (READ-V118-02): orchestrator now enumerates BOTH widgets and table-bound layers.
  useCombinationOrchestrator(dashboard.id, effectiveWidgets, layers, dynamicViews);

  // Phase 58 Plan 02 (ENGINE-V111-02) / Phase 60 Plan 01 (RADIO-V111-03):
  // applyWidgetAction dispatch closure.
  // Constructs the same-dashboard ActionLookups from current in-scope state so
  // the dispatch function can detect dangling targets without importing React state.
  // dynamicViewIds derived from the current dynamicViews list.
  // controlId: the dispatching control's widget id (threaded for switch-replace semantics).
  const applyAction = useCallback(
    (action: Parameters<typeof applyWidgetAction>[0], controlId: number) =>
      applyWidgetAction(action, {
        widgets: effectiveWidgets,
        layers,
        dynamicViewIds: dynamicViews.map((dv) => dv.id),
      }, controlId),
    [effectiveWidgets, layers, dynamicViews]
  );

  // Phase 60.2 Plan 01 (RADIOMULTI-V111-01): plural dispatch closure for multi-target options.
  // Mirrors applyAction but calls applyWidgetActions (plural) so a RadioOption with N actions
  // assembles ONE combined contribution and writes setControlContribution exactly once.
  const applyActions = useCallback(
    (actions: Parameters<typeof applyWidgetActions>[0], controlId: number) =>
      applyWidgetActions(actions, {
        widgets: effectiveWidgets,
        layers,
        dynamicViewIds: dynamicViews.map((dv) => dv.id),
      }, controlId),
    [effectiveWidgets, layers, dynamicViews]
  );

  const [error, setError] = useState<string | null>(null);
  const { width, mounted, containerRef } = useContainerWidth();

  // Sync local state from query data; local state is used for mutations (add/remove/update)
  useEffect(() => { if (tablesQuery.data) setAssociatedTables(tablesQuery.data); }, [tablesQuery.data]);
  useEffect(() => { if (widgetsQuery.data) setWidgets(widgetsQuery.data); }, [widgetsQuery.data]);
  useEffect(() => { if (viewsQuery.data) setViews(viewsQuery.data); }, [viewsQuery.data]);

  // Phase 9 FILT-01 + Phase 15 LIFE-V13-04 lifecycle: on dashboard unmount or switch, fire-and-forget
  // DROPs for every active server-side filter view, then clear BOTH client stores.
  // Filters are transient per-dashboard — going A -> B -> A returns with empty filters.
  // entry.dashboardId is populated by Plan 15-02's FilterViewEntry schema extension —
  // cleanup loop reads it directly without needing the current dashboard.id (handles edge cases
  // where views from a previous dashboard somehow persist; defensive against state races).
  useEffect(() => {
    return () => {
      // LIFE-V13-04: snapshot active views BEFORE reset so the loop can read entry.dashboardId.
      const views = useFilterViewStore.getState().views;
      for (const tableIdStr of Object.keys(views)) {
        const tableId = Number(tableIdStr);
        const entry = views[tableId];
        // Fire-and-forget — errors swallowed (V13-P-12 lock; user is leaving the dashboard).
        dropFilterView({ dashboardId: entry.dashboardId, tableId }).catch(() => {});
      }
      useFilterViewStore.getState().reset();
      useFilterStore.getState().reset();
      // Phase 20 STORE-V14-03: third reset alongside the canonical two-store block.
      // Session-only store (STORE-V14-02) — no server-side DROP loop needed.
      useInfoSelectionStore.getState().reset();
      // Plan 23-02 (CARD-V14-02): fourth reset — last-info-click context store.
      // Pitfall 1 lock (Phase 23 research): stale dashboard-A click coords MUST NOT survive a
      // dashboard-switch. Session-only store; no DROP loop needed.
      useLastInfoClickContextStore.getState().reset();
      // Phase 27 STORE-V15-04: fifth reset — spatial filter store.
      // Session-only shapes; NO server-side DROP loop needed (mirrors infoSelectionStore +
      // lastInfoClickContextStore pattern). Dashboard-A shapes MUST NOT leak into dashboard-B.
      useSpatialFilterStore.getState().reset();
      // Phase 33 DV-V16-07 (6th store): snapshot materialized dynamic views BEFORE
      // reset so the loop can read entry IDs. Only `status === "materialized"` entries
      // have a live Kinetica view to drop. Fire-and-forget — never blocks dashboard switch.
      // Dashboard-A dynamic views MUST NOT leak into dashboard-B (mirrors v1.4 + v1.5
      // session-only stores cleanup invariant).
      const dynamicViews = useDynamicViewStore.getState().views;
      for (const idStr of Object.keys(dynamicViews)) {
        const dvId = Number(idStr);
        // 139: negative ids are AI views; the aiDv lifecycle sink drops them on reset (dropDynamicView would 404).
        if (dvId > 0 && dynamicViews[dvId]?.status === "materialized") {
          dropDynamicView(dvId).catch(() => {});
        }
      }
      useDynamicViewStore.getState().reset();
      // Phase 58 (ENGINE-V111): 7th store — session action overlay; transient-for-everyone,
      // must not leak across dashboard switch. Runtime config overlays applied by control
      // widgets (e.g. radio groups) are session-only and must clear on dashboard-switch.
      useWidgetActionStore.getState().reset();
      // Phase 75 Plan 03 (COLCFG-V115-03): 8th store — column display config cache; global
      // per-table config but reset to prevent stale entries accumulating across sessions.
      useColumnDisplayConfigStore.getState().reset();
      // Phase 99 (METRIC-V119-01/02): 10th store — custom-metrics cache; global per-table
      // config but reset to prevent stale entries accumulating across dashboard sessions
      // (mirrors columnDisplayConfigStore reset above).
      useCustomMetricsStore.getState().reset();
      // Phase 89 (COMBO-V118-02): 9th store — combination-view registry. Snapshot BEFORE reset so
      // the loop can read entry.dashboardId + entry.viewName. Dashboard-A combination views MUST NOT
      // leak into dashboard-B (mirrors filterViewStore DROP loop — V13-P-12 carry-forward).
      const combinationRegistry = useFilterCombinationStore.getState().registry;
      for (const entry of Object.values(combinationRegistry)) {
        if (entry.viewName) {
          dropCombinationView({ dashboardId: entry.dashboardId, viewName: entry.viewName }).catch(() => {});
        }
      }
      useFilterCombinationStore.getState().reset();
      // Phase 104 (MAPSYNC-V119-05): 11th store — transient viewport sync, session-only, no server DROP.
      useMapViewportSyncStore.getState().reset();
      // Phase 108 (FSCOPE-V120-02/03): 12th store — transient highlight/flash, session-only, no server DROP.
      useFilterHighlightStore.getState().reset();
      // Phase 111 (MAPVIEW-V121-01): 13th store — transient per-widget live map view.
      // Dashboard-A widget views MUST NOT leak into dashboard-B's config-panel readouts.
      useMapCurrentViewStore.getState().reset();
      // Phase 166: per-session H3 views (names carry the user + session); never reuse across sessions/dashboards.
      useH3LayerStore.getState().reset();
      // Phase 167: per-session boundary views, same rule.
      useBoundaryLayerStore.getState().reset();
      // Phase 134 (AISES-V20-07): 14th store — AI session layer; in-memory only, cleared on
      // leave/switch. Idempotent; reads nothing from closures (StrictMode-safe).
      // 137: abort a running ask first so its late result cannot land after reset (runner also checks epoch).
      cancelAsk();
      useAiSessionStore.getState().reset();
    };
  }, [dashboard.id]);

  // Phase 134 (DEV only): console harness for scripted AI turns. The `import.meta.env.DEV` gate
  // lets the bundler drop this import (and the harness module) from production builds.
  const aiBaselineRef = useRef<SessionBaseline | null>(null);
  aiBaselineRef.current = {
    dashboardId: dashboard.id,
    widgets,
    layers: savedLayers,
    // 139: SAVED views only, so the session fold is never fed its own output.
    dynamicViewIds: savedDynamicViews.map((dv) => dv.id),
    dynamicViewNames: Object.fromEntries(savedDynamicViews.map((dv) => [dv.id, dv.name])),
    dynamicViewSources: Object.fromEntries(savedDynamicViews.map((dv) => [dv.id, dv.source_table_id])),
    dynamicViewColumns: Object.fromEntries(savedDynamicViews.flatMap((dv) => { const c = normalizeDvColumns(dv.columns_json); return c ? [[dv.id, c] as const] : []; })),
    tables: associatedTables.map((t) => ({ id: t.id, schema: t.schema, name: t.name, columns: t.columns })),
    maxBarGroupBySeriesCap: useAuthStore.getState().maxBarGroupBySeriesCap,
  };
  // 150: dimmed previews of a pending proposal. Render-only; never in derived, geometry, the lock or the snapshot.
  const ghosts = useProposalGhosts(() => aiBaselineRef.current);
  const ghostIds = useMemo(() => new Set((ghosts?.widgets ?? []).map((g) => g.id)), [ghosts]);
  const gridWidgets = useMemo(
    () => (ghosts ? [...effectiveWidgets, ...ghosts.widgets.filter((g) => !effectiveWidgets.some((w) => w.id === g.id))] : effectiveWidgets),
    [effectiveWidgets, ghosts],
  );
  const gridLayouts = useMemo(() => {
    if (!ghosts) return layouts;
    const out: LayoutItem[] = [...layouts];
    for (const g of ghosts.widgets) {
      if (out.some((l) => l.i === String(g.id))) continue;
      const rect: GridRect = ghosts.rects[g.id] ?? placeWidget(out, (AI_DEFAULT_SIZE as Record<string, { w: number; h: number }>)[g.type] ?? { w: 18, h: 24 });
      out.push({ i: String(g.id), x: rect.x, y: rect.y, w: rect.w, h: rect.h, minW: AI_MIN_W, minH: AI_MIN_H, static: true });
    }
    return out;
  }, [layouts, ghosts]);
  const aiActions = useAiSessionActions(() => aiBaselineRef.current!);
  // 137: ONE AskContext for every AI widget. Latest values live in a ref so the object is stable
  // per dashboard; the snapshot is the EFFECTIVE dashboard (saved + session, incl. layout).
  const aiSnapRef = useRef({ effectiveWidgets, layouts, layers, dynamicViews, associatedTables });
  // 150: never the ghost lists - Apply re-checks against this snapshot
  aiSnapRef.current = { effectiveWidgets, layouts, layers, dynamicViews, associatedTables };
  const aiAskContext = useMemo<AskContext>(() => ({
    dashboardId: dashboard.id,
    getBaseline: () => aiBaselineRef.current!,
    getSnapshot: () => {
      const c = aiSnapRef.current;
      const byId: Record<number, AskRect> = {};
      for (const it of c.layouts) byId[Number(it.i)] = { x: it.x, y: it.y, w: it.w, h: it.h };
      return buildAskSnapshot({
        widgets: c.effectiveWidgets,
        layouts: byId,
        layers: c.layers,
        dynamicViews: c.dynamicViews.map((d) => {
          const cols = normalizeDvColumns(d.columns_json);
          return { id: d.id, name: d.name, baseTableId: d.source_table_id, ...(d.aggregated !== undefined ? { aggregated: d.aggregated } : {}), ...(cols ? { columns: cols } : {}) };
        }),
        filters: useFilterStore.getState(),
      });
    },
    get tables() { return aiSnapRef.current.associatedTables; },
  }), [dashboard.id]);
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    let uninstall: (() => void) | undefined;
    let cancelled = false;
    void import("../lib/aiSession/devHarness").then((m) => {
      if (!cancelled) uninstall = m.installAiDevHarness(aiActions, () => aiBaselineRef.current?.widgets ?? [], () => aiBaselineRef.current?.tables ?? []);
    });
    return () => {
      cancelled = true;
      uninstall?.();
    };
  }, [aiActions]);

  // MCP connector (143): ?mcp=<session> carries what Claude Desktop built. Once the tables and widgets are loaded (widget
  // SQL is derived from table columns), apply it as ONE unsaved AI turn: preview, the change bar and Keep as usual.
  // Ready once the fetched lists have been copied into state (the AI baseline reads that state, one effect later).
  // width > 0: the grid is measured, so Claude's text widgets can be sized to the real screen.
  const mcpReady = tablesQuery.data !== undefined && associatedTables === tablesQuery.data && widgetsQuery.data !== undefined && widgets === widgetsQuery.data && width > 0;
  useEffect(() => {
    const sessionId = new URLSearchParams(window.location.search).get("mcp");
    if (!mcpReady || !sessionId || mcpHandoffsTaken.has(sessionId)) return;
    mcpHandoffsTaken.add(sessionId); // module-level: StrictMode re-runs effects, and the server hands over once
    const params = new URLSearchParams(window.location.search);
    params.delete("mcp");
    const qs = params.toString();
    window.history.replaceState(window.history.state, "", `${window.location.pathname}${qs ? `?${qs}` : ""}${window.location.hash}`);
    void getMcpHandoff(sessionId, dashboard.id)
      .then((h) => {
        if (!h) {
          useToastStore.getState().showToast("Nothing to load from Claude Desktop (already loaded or expired).", "error");
          return;
        }
        // A new build: the server sized text for a typical laptop; resize it to this grid (full-width text minus card and
        // body padding). An edit keeps the saved layout, so nothing is moved.
        const ops = h.mode === "edit" ? h.ops : refitTextLayouts(h.ops, textCharsPerLine(width - MCP_TEXT_PADDING_PX));
        // The server only hands over a saved removal the user approved in chat (confirmed: true).
        if (removesSavedContent(ops)) useAiSessionStore.getState().approveRemoval();
        aiActions.applyTurn({ prompt: h.prompt, answer: h.answer, ops, chat: { status: "ok", applied: h.applied, followUps: [] } });
        if (typeof h.baselineVersion === "number") useAiSessionStore.getState().setKeepBaselineFloor(h.baselineVersion); // 145: a save by someone else while Claude worked must block Keep
      })
      .catch((e: unknown) => useToastStore.getState().showToast(e instanceof Error ? e.message : "Failed to load the Claude Desktop changes", "error"));
  }, [mcpReady, dashboard.id, aiActions, width]);

  // Phase 113 (DLINK-V121-07): leaving an open dashboard by ANY route must clear the
  // address bar. App.tsx:318 renders DashboardsPage conditionally, so a sidebar click to
  // Datasets/Settings/etc. fully unmounts this component while the URL still says
  // ?dashboard=<id> — copying the link at that moment shares the wrong screen.
  //
  // Deferred by one macrotask on purpose, for two reasons:
  //  (a) StrictMode. React 18 runs mount -> cleanup -> mount on the SAME hook state in dev
  //      (main.tsx:14; same hazard as PITFALL M-01 in MapChartRenderer). The spurious
  //      cleanup fires right after we pushed the URL; deferring lets the re-mount cancel it.
  //  (b) It lets the auth status settle before we read it, so a 401/logout teardown is
  //      reliably seen as unauthenticated.
  // NOT cleared on logout/401: Phase 115 may need the id to survive re-auth.
  const clearUrlTimer = useRef<number | null>(null);
  useEffect(() => {
    if (clearUrlTimer.current !== null) {
      clearTimeout(clearUrlTimer.current);   // StrictMode re-mount: cancel the spurious clear
      clearUrlTimer.current = null;
    }
    // Capture THIS instance's id. The deferred clear must be instance-scoped, not
    // "is some id present": if the user reopens a DIFFERENT dashboard B inside the
    // one-macrotask window, B has already pushed ?dashboard=<B.id> by the time our
    // timer fires, and a global check would wipe B's valid, freshly-pushed param.
    const openedId = dashboard.id;
    return () => {
      clearUrlTimer.current = window.setTimeout(() => {
        if (useAuthStore.getState().status !== "authenticated") return;   // 401/logout: leave it for Phase 115
        if (readDashboardIdFromSearch(window.location.search) !== openedId) return;  // not OUR param (already clean, or B's)
        clearDashboardUrl();
      }, 0);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mount/unmount-lifetime effect; dashboard.id is fixed for this instance
  }, []);

  // Phase 12: Load layers on dashboard open; reset on dashboard switch / unmount.
  // NOTE: filter bar visibility for layer-bound tables works because the LayersModal
  // table dropdown is sourced from associatedTables — see Plan 04 RESEARCH Open Q3.
  useEffect(() => {
    let cancelled = false;
    listDashboardLayers(dashboard.id)
      .then((data) => { if (!cancelled) setLayers(data); })
      .catch((err) => {
        if (!cancelled) setLayers([]);
        console.error("Failed to load dashboard layers", err);
      });
    return () => {
      cancelled = true;
      setLayers([]); // reset on dashboard switch / unmount
    };
  }, [dashboard.id, setLayers]);

  // Phase 10 DRILL-03: subscribe to filter store for the interactive filter bar.
  // PITFALL C-02 / S-02 lock: subscribe to the entire `filters` map AND `filterVersion`
  // so the bar re-renders on every mutation. DashboardOpen is the page-level component
  // (not a hot widget) so the cross-table re-render cost is acceptable here. Hot widgets
  // continue using the table-scoped selector at filters[tableId] (AggregatedWidgetRenderer).
  const allStoreFilters = useFilterStore((s) => s.filters);
  // Phase 63 (DVDRILL-V112-05): subscribe to the dv-scoped slice so the FilterBar
  // renders removable chips for dv drill-down filters. Whole-map subscribe is acceptable
  // here for the same reason as allStoreFilters — DashboardOpen is the page-level component,
  // not a hot widget; filterVersion (subscribed below) drives the re-render on mutation.
  const allDvFilters = useFilterStore((s) => s.dvFilters);
  const filterVersion = useFilterStore((s) => s.filterVersion);
  void filterVersion; // referenced for dep tracking; not directly used in JSX

  // Phase 30 (CHIP-V15-01/02): subscribe to spatial shapes + memoize per-table eligible targets.
  // shapes is read as the full array (NOT a primitive selector) because chip rendering iterates
  // shapes directly — re-render on shape mutation is exactly the intended trigger.
  const shapes = useSpatialFilterStore((s) => s.shapes);
  const targetsByTable = useMemo(
    () => aggregateSpatialTargetsByTable(effectiveWidgets),
    [effectiveWidgets],
  );
  // Compute the set of tableIds that have any shape mapped to them (via targetsByTable.has).
  // A shape's "target tableId" is the tableId of the SpatialTarget that aggregateSpatialTargetsByTable
  // associates with this shape — but since shapes are global and targets are per-table, the
  // mapping is: for each tableId in targetsByTable, all shapes apply (OR-composition).
  // So a tableId has chips iff (a) targetsByTable.has(tableId) AND (b) shapes.length > 0.
  const tableIdsWithSpatialChips = useMemo(() => {
    if (shapes.length === 0) return new Set<number>();
    return new Set<number>(Array.from(targetsByTable.keys()));
  }, [shapes, targetsByTable]);

  // Phase 107 Plan 02 (FPANEL-V120-01): XOR switch — panel mode renders the
  // right-side drawer INSTEAD of the top bar; topbar/unset renders the existing
  // top bar, byte-identical (the `isPanelMode` ternary below is the ONLY new
  // top-level conditional — Pitfall #8 lock).
  const isPanelMode = dashboard.filter_display_mode === "panel";

  // Phase 107 Plan 02: narrow-viewport auto-collapse default (matchMedia — CSS alone
  // cannot drive JS state). Guarded so absence/throw in any environment is a no-op.
  const isNarrowViewport = () => {
    try {
      return typeof window.matchMedia === "function" && window.matchMedia("(max-width: 900px)").matches;
    } catch {
      return false;
    }
  };

  // Phase 107 Plan 02 (FPANEL-V120-05): collapse state persists per-dashboard via
  // localStorage (client-only, mirrors App.tsx's SIDEBAR_COLLAPSED_KEY pattern).
  // A STORED preference always WINS over the narrow-viewport default (Open Question
  // #2 in Phase 107 research); the matchMedia check only supplies the INITIAL default
  // when no stored value exists yet for this dashboard.id.
  const collapsedKey = `kbi_filterPanelCollapsed_${dashboard.id}`;
  const [panelCollapsed, setPanelCollapsed] = useState<boolean>(() => {
    try {
      const stored = localStorage.getItem(collapsedKey);
      if (stored !== null) return stored === "true";
    } catch {
      /* ignore quota / private-mode errors */
    }
    return isNarrowViewport();
  });
  useEffect(() => {
    try {
      localStorage.setItem(collapsedKey, String(panelCollapsed));
    } catch {
      /* ignore quota / private-mode errors */
    }
  }, [collapsedKey, panelCollapsed]);

  // Phase 107 Plan 02 (FPANEL-V120-05): active-filter count — reused by both the
  // rail badge and the expanded panel's empty-state check. Sums the SAME three
  // input-store subscriptions the top bar already holds (Pitfall #1 lock — never
  // a new derived list).
  const activeFilterCount =
    Object.values(allStoreFilters).reduce((n, arr) => n + arr.length, 0) +
    Object.values(allDvFilters).reduce((n, arr) => n + arr.length, 0) +
    shapes.length;

  // Phase 108 Plan 02 (FSCOPE-V120-01/02/03): live reverse-map hook + per-chip
  // applies-to lookups (keyed by REFERENCE IDENTITY to the SAME filter/shape objects
  // the group builders below iterate — Phase 105 seeds entries keyed by those exact
  // refs) + on-canvas highlight/scroll/flash wiring. Computed unconditionally (same
  // cost class as the panel group builders below); inert in topbar mode since no
  // topbar chip ever calls onHighlight/onActivate.
  const { filterEntries, shapeEntries } = useReverseFilterMap({
    widgets: effectiveWidgets,
    layers,
    dynamicViews,
    associatedTables,
    targetsByTable,
  });
  const appliesByFilter = useMemo(
    () => new Map(filterEntries.map((e) => [e.filter, e.widgets])),
    [filterEntries],
  );
  const appliesByShape = useMemo(
    () => new Map(shapeEntries.map((e) => [e.shape, e.widgets])),
    [shapeEntries],
  );
  // Ref-map populated by each WidgetCard's registerRef prop; used to scrollIntoView
  // the topmost affected widget on chip/row activation.
  const cardRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const registerRef = useCallback((id: number, el: HTMLDivElement | null) => {
    if (el) cardRefs.current.set(id, el);
    else cardRefs.current.delete(id);
  }, []);
  const highlight = (ws: WidgetApplyEntry[]) =>
    useFilterHighlightStore.getState().setHighlighted(ws.map((w) => w.widgetId));
  const clearHl = () => useFilterHighlightStore.getState().clearHighlighted();
  const prefersReduced = () => {
    try {
      return window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ?? false;
    } catch {
      return false;
    }
  };
  const scrollToWidget = (id: number) => {
    const el = cardRefs.current.get(id);
    el?.scrollIntoView({ behavior: prefersReduced() ? "auto" : "smooth", block: "nearest" });
  };
  // "Topmost" = smallest layout y, tie-break smallest x (react-grid-layout absolute-positions,
  // so DOM order must NOT be used — see Phase 108 research Q4).
  const topmostId = (ws: WidgetApplyEntry[]): number | undefined => {
    let best: { id: number; y: number; x: number } | undefined;
    ws.forEach((entry) => {
      const item = layouts.find((l) => l.i === String(entry.widgetId));
      if (!item) return;
      const { x, y } = item;
      if (!best || y < best.y || (y === best.y && x < best.x)) best = { id: entry.widgetId, y, x };
    });
    return best?.id;
  };
  const activateAll = (ws: WidgetApplyEntry[]) => {
    const ids = ws.map((w) => w.widgetId);
    useFilterHighlightStore.getState().flash(ids);
    const top = topmostId(ws);
    if (top !== undefined) scrollToWidget(top);
  };
  const activateOne = (id: number) => {
    useFilterHighlightStore.getState().flash([id]);
    scrollToWidget(id);
  };

  // Phase 107 Plan 02 (FPANEL-V120-07): three explicit collections in the LOCKED
  // stable order tables -> dynamic views -> spatial (NOT a straight reuse of the
  // top bar's per-table interleaved loop — see Phase 107 research "grouping-shape
  // mismatch" pitfall). Only built/used when isPanelMode; harmless to compute
  // unconditionally (same cost class as the top-bar IIFE that already runs every render).
  const panelTableGroups: FilterPanelGroupData[] = Object.entries(allStoreFilters)
    .filter(([, filters]) => filters.length > 0)
    .map(([tableIdStr, filters]) => {
      const tableId = Number(tableIdStr);
      const view = views.find((v) => v.table_id === tableId);
      const srcTable = associatedTables.find((t) => t.id === tableId);
      const srcName = srcTable
        ? srcTable.schema ? `${srcTable.schema}.${srcTable.name}` : srcTable.name
        : view?.view_name ?? `table ${tableId}`;
      return {
        title: srcName,
        chips: filters.map((f) => ({
          text: buildChipText(f.column, f.value, f.dataType, f.operator),
          removeAriaLabel: `Remove filter ${f.column}`,
          onRemove: () => useFilterStore.getState().removeFilter(tableId, f.column),
          provenance: resolveProvenance(f.sourceWidgetId, effectiveWidgets),
          aiApplied: f.aiApplied,
          appliesTo: appliesByFilter.get(f) ?? [],
          onHighlight: () => highlight(appliesByFilter.get(f) ?? []),
          onClearHighlight: clearHl,
          onActivate: () => activateAll(appliesByFilter.get(f) ?? []),
          onActivateWidget: activateOne,
        })),
        onClearAll: () => useFilterStore.getState().clearFilters(tableId),
      };
    });

  const panelDvGroups: FilterPanelGroupData[] = Object.entries(allDvFilters)
    .filter(([, filters]) => filters.length > 0)
    .map(([dvIdStr, filters]) => {
      const dvId = Number(dvIdStr);
      const dvName = dynamicViews.find((dv) => dv.id === dvId)?.name ?? `dynamic view ${dvId}`;
      return {
        title: dvName,
        chips: filters.map((f) => ({
          text: buildChipText(f.column, f.value, f.dataType, f.operator),
          removeAriaLabel: `Remove filter ${f.column}`,
          onRemove: () => useFilterStore.getState().removeDvFilter(dvId, f.column),
          provenance: resolveProvenance(f.sourceWidgetId, effectiveWidgets),
          aiApplied: f.aiApplied,
          appliesTo: appliesByFilter.get(f) ?? [],
          onHighlight: () => highlight(appliesByFilter.get(f) ?? []),
          onClearHighlight: clearHl,
          onActivate: () => activateAll(appliesByFilter.get(f) ?? []),
          onActivateWidget: activateOne,
        })),
        onClearAll: () => useFilterStore.getState().clearDvFilters(dvId),
        aiTag: dvId < 0, // 139 D-20
      };
    });

  // Phase 107 Plan 02 (Open Question #3): ONE trailing spatial group, hidden
  // dashboard-wide when no eligible target exists anywhere (mirrors the top bar's
  // existing orphan-hiding semantics at the coarser dashboard grain — spatial
  // chips are never provenance-bearing, by data model, not by omission logic).
  const panelSpatialGroup: FilterPanelGroupData | undefined =
    shapes.length > 0 && targetsByTable.size > 0
      ? {
          title: "Spatial draws",
          chips: shapes.map((shape) => ({
            text: shapeChipText(shape),
            removeAriaLabel: `Remove spatial filter ${shape.label}`,
            onRemove: () => useSpatialFilterStore.getState().removeShape(shape.id),
            appliesTo: appliesByShape.get(shape) ?? [],
            onHighlight: () => highlight(appliesByShape.get(shape) ?? []),
            onClearHighlight: clearHl,
            onActivate: () => activateAll(appliesByShape.get(shape) ?? []),
            onActivateWidget: activateOne,
          })),
          onClearAll: () => {
            const idsToRemove = shapes.map((s) => s.id);
            for (const id of idsToRemove) {
              useSpatialFilterStore.getState().removeShape(id);
            }
          },
        }
      : undefined;

  const refreshViews = () => viewsQuery.refetch();

  const handleAddTable = (tableId: number) => {
    if (isAiEditLocked()) return;
    addDashboardTable(dashboard.id, tableId)
      .then((tables) => {
        setAssociatedTables(tables);
        // Auto-create a view placeholder for the new table
        const added = tables.find((t: TableDto) => t.id === tableId);
        if (added) {
          const fullName = added.schema ? `${added.schema}.${added.name}` : added.name;
          createView(dashboard.id, {
            table_id: tableId,
            view_name: fullName,
            filter_clause: "",
          }).then(() => refreshViews()).catch(() => {});
        }
      })
      .catch((err) => setError(err.message));
  };

  const handleRemoveTable = (tableId: number) => {
    if (isAiEditLocked()) return;
    removeDashboardTable(dashboard.id, tableId)
      .then(() => {
        setAssociatedTables((prev) => prev.filter((t) => t.id !== tableId));
        refreshViews();
      })
      .catch((err) => setError(err.message));
  };

  const handleAddVisualization = (type: string) => {
    if (isAiEditLocked()) return;
    if (type === AI_ASSISTANT_TYPE && !canUseAi) return;
    const chartDef = getChartType(type);
    const label = chartDef?.label ?? type;
    const defaults = chartDef?.defaultConfig ?? {};
    const nextY = widgets.length > 0
      ? Math.max(...widgets.map((w, i) => {
          const l = getWidgetLayout(w, i);
          return l.y + l.h;
        }))
      : 0;
    createWidget(dashboard.id, {
      title: label,
      type,
      config: { ...defaults, layout: { x: 0, y: nextY, ...(type === AI_ASSISTANT_TYPE ? AI_ASSISTANT_DEFAULT_SIZE : { w: 18, h: 24 }) } }
    })
      .then((widget) => {
        setWidgets((prev) => [...prev, widget]);
        setShowVizModal(false);
      })
      .catch((err) => setError(err.message));
  };

  // Duplicate a widget: create a NEW widget carrying a deep clone of the source's config
  // (deep — nested color palettes / groupByColumns / drill settings must not share refs with
  // the original in local state). Reuses the create endpoint (no server change) and drops the
  // copy below all existing widgets so it never overlaps its source.
  const handleDuplicateWidget = useCallback((source: WidgetDto) => {
    if (isAiEditLocked()) return;
    // 137 (AIGOV-V20-01): read at call time so the callback deps do not change.
    if (source.type === AI_ASSISTANT_TYPE && !useAuthStore.getState().hasPermission(PERMISSIONS.AI_USE)) {
      useToastStore.getState().showToast("You need the Use AI permission to add the AI assistant.", "error");
      return;
    }
    const nextY = widgets.length > 0
      ? Math.max(...widgets.map((w, i) => {
          const l = getWidgetLayout(w, i);
          return l.y + l.h;
        }))
      : 0;
    const config = structuredClone(source.config) as Record<string, unknown>;
    const srcLayout = (config.layout ?? {}) as Record<string, unknown>;
    config.layout = { ...srcLayout, x: 0, y: nextY };
    createWidget(dashboard.id, { title: `Copy of ${source.title}`, type: source.type, config })
      .then((widget) => {
        setWidgets((prev) => [...prev, widget]);
        useToastStore.getState().showToast("Widget duplicated");
      })
      .catch(() => {
        useToastStore.getState().showToast("Failed to duplicate widget — check your connection", "error");
      });
  // Phase 108 (FSCOPE-V120-02): wrapped in useCallback (was a plain function) so WidgetCard's
  // React.memo prop-stability holds — identity now only changes when widgets/dashboard.id do.
  }, [widgets, dashboard.id]);

  const handleSaveConfig = (widget: WidgetDto, payload: { title: string; config: Record<string, unknown> }) => {
    if (isAiEditLocked()) return;
    const layout = widget.config?.layout;
    const newConfig = { ...payload.config, layout };
    // Auto-save fires every onChange for custom-panel charts (e.g. map). Closing the
    // modal on every save makes the picker unusable — keep it open and let the user
    // dismiss explicitly via the modal's Close button (or Apply/Cancel inside the panel).
    // Standard form-field charts gate save behind their own Apply button, so closing
    // on save matches user intent there.
    const isCustomPanel = !!getChartType(widget.type)?.CustomConfigPanel;
    updateWidget(widget.id, { title: payload.title, config: newConfig })
      .then((updated) => {
        setWidgets((prev) => prev.map((w) => (w.id === updated.id ? updated : w)));
        if (isCustomPanel) {
          // Keep the modal's source-of-truth widget in sync with the persisted state.
          // Without this, every auto-save re-renders the modal with the stale widget
          // ref, which clobbers ChartConfigPanel's draft via its config-prop reset effect.
          setConfiguringWidget(updated);
        } else {
          setConfiguringWidget(null);
        }
      })
      .catch((err) => setError(err.message));
  };

  // Phase 168 (SVIEW-V25-02/03): a map saves its "Saved views" list from the map itself (no Configure
  // modal). Merges the patch into the LATEST saved config (ref: never a stale closure), persists it,
  // and keeps an open Configure modal on the same widget in sync. Refused while AI changes are unsaved
  // or for an AI session widget (negative id).
  const widgetsRef = useRef(widgets);
  widgetsRef.current = widgets;
  const saveWidgetConfig = useCallback(async (widgetId: number, patch: Record<string, unknown>) => {
    const w = widgetsRef.current.find((x) => x.id === widgetId);
    if (!w || widgetId < 0 || isAiEditLocked()) throw new Error("This widget can't be changed right now");
    try {
      const updated = await updateWidget(widgetId, { config: { ...w.config, ...patch } });
      setWidgets((prev) => prev.map((x) => (x.id === updated.id ? updated : x)));
      setConfiguringWidget((prev) => (prev && prev.id === updated.id ? updated : prev));
    } catch (err) {
      useToastStore.getState().showToast("Couldn't save the change — check your connection", "error");
      throw err;
    }
  }, []);

  const handleRemoveWidget = useCallback((widgetId: number) => {
    if (isAiEditLocked()) return;
    deleteWidget(widgetId)
      .then(() => setWidgets((prev) => prev.filter((w) => w.id !== widgetId)))
      .catch((err) => setError(err.message));
  // Phase 108 (FSCOPE-V120-02): useCallback for WidgetCard React.memo prop-stability.
  }, []);

  // Phase 108 (FSCOPE-V120-02): stable wrapper around the setConfiguringWidget setter for
  // WidgetCard's onConfigure prop — React.memo prop-stability.
  // Phase 134: a modal opened before the lock engaged would otherwise still save.
  useEffect(() => {
    if (!editLocked) return;
    setShowTableModal(false);
    setShowVizModal(false);
    setShowLayersModal(false);
    setShowDynamicViewsModal(false);
    setShowSettingsModal(false);
    setConfiguringWidget(null);
  }, [editLocked]);

  const handleConfigureWidget = useCallback((widget: WidgetDto) => {
    if (isAiEditLocked()) return;
    setConfiguringWidget(widget);
  }, []);

  const handleLayoutChange = (layout: Layout) => {
    // 141 UAT: after a list swap (Keep) RGL first reports its stale pre-swap layout. A callback whose ids are not
    // exactly the widgets on screen is stale; persisting it overwrote just-saved rects (and looped). Ignore it.
    const onScreen = new Set(gridLayouts.map((l) => l.i));
    if (layout.length !== onScreen.size || layout.some((item) => !onScreen.has(item.i))) return;
    // 142 UAT: below the 36-col breakpoints RGL reports its auto-generated, column-clamped fallback. It is a display
    // reflow of the stored 36-col layout, never a user edit: persisting it corrupted saved and AI-session geometry.
    if (GRID_COLS[activeGridBreakpoint(width, isPanelMode)] !== 36) return;
    // Phase 134: AI-widget rects (negative temp ids) go to session geometry, never the DB.
    for (const item of layout) {
      if (Number(item.i) < 0 && !ghostIds.has(Number(item.i))) {
        useAiSessionStore.getState().setGeometry(Number(item.i), { x: item.x, y: item.y, w: item.w, h: item.h });
      }
    }
    // D-13: never persist saved geometry or reflow while AI changes are unsaved. Read via
    // getState so a stale closure cannot bypass the lock.
    if (isAiEditLocked()) return;
    layout.forEach((item) => {
      if (Number(item.i) < 0) return;
      const widget = widgets.find((w) => String(w.id) === item.i);
      if (!widget) return;
      const prev = widget.config?.layout as Partial<LayoutItem> | undefined;
      if (prev?.x === item.x && prev?.y === item.y && prev?.w === item.w && prev?.h === item.h) return;
      updateWidget(widget.id, {
        config: { ...widget.config, layout: { x: item.x, y: item.y, w: item.w, h: item.h } }
      }).catch((err) => setError(err.message));
    });
    setWidgets((prev) =>
      prev.map((w) => {
        if (w.id < 0) return w;
        const item = layout.find((l) => l.i === String(w.id));
        if (!item) return w;
        return { ...w, config: { ...w.config, layout: { x: item.x, y: item.y, w: item.w, h: item.h } } };
      })
    );
  };

  // 151: a finished drag/resize of an AI item is a hand edit (Undo warns it will be lost). onLayoutChange also fires for
  // first placement and reflow, so it cannot tell; never persist anything here (handleLayoutChange owns geometry).
  const handleAiItemStop = (_layout: Layout, _old: LayoutItem | null, item: LayoutItem | null) => {
    const id = Number(item?.i);
    if (!item || !Number.isFinite(id) || id >= 0 || ghostIds.has(id)) return;
    useAiSessionStore.getState().markUserMoved([id]);
  };

  // ─── Phase 12: Layers debounced auto-save ──────────────────────────────
  // PITFALL (RESEARCH Pitfall 5): debounce reads from a ref so it sees the LATEST patch
  // at fire time, not the patch from when the timeout was scheduled.
  const pendingPatchRef = useRef<Map<number, Partial<DashboardLayerDto>>>(new Map());
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const flushPendingPatches = useCallback(async () => {
    const patches = pendingPatchRef.current;
    if (patches.size === 0) return;
    const snapshot = new Map(patches);
    pendingPatchRef.current.clear();
    for (const [layerId, patch] of snapshot) {
      try {
        await apiUpdateLayer(dashboard.id, layerId, patch);
      } catch (err) {
        useToastStore.getState().showToast("Failed to save layer — check your connection", "error");
        console.error("updateLayer failed", err);
      }
    }
  }, [dashboard.id]);

  const handleLayerPatch = useCallback((layerId: number, patch: Partial<DashboardLayerDto>) => {
    if (isAiEditLocked()) return;
    // 1. Optimistic store update (immediate UI feedback — no await)
    useDashboardLayersStore.getState().updateLayer(layerId, patch);
    // 2. Stash patch in ref (latest wins per layer)
    const prev = pendingPatchRef.current.get(layerId) ?? {};
    pendingPatchRef.current.set(layerId, { ...prev, ...patch });
    // 3. Reset 300ms debounce
    if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = setTimeout(() => { void flushPendingPatches(); }, 300);
  }, [flushPendingPatches]);

  const handleLayerCreate = useCallback(async () => {
    if (isAiEditLocked()) return;
    if (associatedTables.length === 0) {
      useToastStore.getState().showToast("Add a table to this dashboard first.", "info");
      return;
    }
    const defaultTableId = associatedTables[0].id;
    // Defaults live in lib/layerDefaults (single source shared with the AI heatmap builder).
    const defaultConfig = { ...DEFAULT_LAYER_CONFIG };
    try {
      const created = await createLayer(dashboard.id, { table_id: defaultTableId, config: defaultConfig });
      useDashboardLayersStore.getState().addLayer(created);
      useToastStore.getState().showToast("Layer added");
    } catch (err) {
      useToastStore.getState().showToast("Failed to save layer — check your connection", "error");
      console.error("createLayer failed", err);
    }
  }, [dashboard.id, associatedTables]);

  const handleLayerDelete = useCallback(async (layerId: number) => {
    if (isAiEditLocked()) return;
    try {
      await apiDeleteLayer(dashboard.id, layerId);
      useDashboardLayersStore.getState().removeLayer(layerId);
      useToastStore.getState().showToast("Layer deleted");
    } catch (err) {
      useToastStore.getState().showToast("Failed to save layer — check your connection", "error");
      console.error("deleteLayer failed", err);
    }
  }, [dashboard.id]);

  const handleLayerDuplicate = useCallback(async (layerId: number) => {
    if (isAiEditLocked()) return;
    const source = useDashboardLayersStore.getState().layers.find((l) => l.id === layerId);
    if (!source) return;
    try {
      const created = await createLayer(dashboard.id, { table_id: source.table_id, config: { ...source.config } });
      useDashboardLayersStore.getState().addLayer(created);
      useToastStore.getState().showToast("Layer added");
    } catch (err) {
      useToastStore.getState().showToast("Failed to save layer — check your connection", "error");
      console.error("duplicateLayer failed", err);
    }
  }, [dashboard.id]);

  const handleLayerReorder = useCallback(async (orderedIds: number[]) => {
    if (isAiEditLocked()) return;
    const current = useDashboardLayersStore.getState().layers;
    const reordered = orderedIds
      .map((id) => current.find((l) => l.id === id))
      .filter((l): l is DashboardLayerDto => !!l);
    useDashboardLayersStore.getState().reorderLayers(reordered);
    try {
      const final = await apiReorderLayers(dashboard.id, orderedIds);
      useDashboardLayersStore.getState().setLayers(final);
    } catch (err) {
      useToastStore.getState().showToast("Failed to save layer — check your connection", "error");
      console.error("reorderLayers failed", err);
    }
  }, [dashboard.id]);

  const handleLayersModalClose = useCallback(() => {
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    void flushPendingPatches();
    setShowLayersModal(false);
  }, [flushPendingPatches]);

  useEffect(() => {
    if (isAiEditLocked()) return;
    if (showLayersModal && savedLayers.length === 0 && associatedTables.length > 0) {
      void handleLayerCreate();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showLayersModal]);

  // Phase 56 (LISTUX-V110-02): 404 on any open-flow data fetch means access was revoked or
  // the dashboard is absent. Phase 55-02 returns EXACTLY { error: "Dashboard not found." } on
  // denied/absent dashboard open — useApiQuery maps a generic 404 Error → kind:"other",
  // message = server error body. Short-circuit before rendering a broken/empty grid.
  const noAccess = [tablesQuery.error, widgetsQuery.error, viewsQuery.error].some(
    (e) => e && e.kind === "other" && e.message === "Dashboard not found."
  );

  if (noAccess) {
    return (
      <div className="dashboard-list">
        <ChartCard
          title="No access"
          actions={<button className="ghost-sm" onClick={() => requestLeave(onBack)}>Back to dashboards</button>}
        >
          <div className="muted" style={{ padding: "40px 0", textAlign: "center" }}>
            You don't have access to this dashboard.
          </div>
        </ChartCard>
      </div>
    );
  }


  const dashboardHeader = (
    <>
      <div className="dashboard-open-title">{dashboard.name}</div>
      <div className="dashboard-toolbar">
        {rawCanEdit && (
          <button
            className="btn-primary btn-sm"
            disabled={editLocked}
            title={editLocked ? LOCK_TOOLTIP : undefined}
            onClick={() => setShowTableModal(true)}
          >
            Tables
          </button>
        )}
        {rawCanDynamicViews && (
          <button
            className="btn-primary btn-sm"
            disabled={editLocked}
            title={editLocked ? LOCK_TOOLTIP : undefined}
            onClick={() => setShowDynamicViewsModal(true)}
          >
            Dynamic Views
          </button>
        )}
        {rawCanLayers && (
          <button
            className="btn-primary btn-sm"
            disabled={editLocked}
            title={editLocked ? LOCK_TOOLTIP : undefined}
            onClick={() => setShowLayersModal(true)}
          >
            Map Layers
          </button>
        )}
        {rawCanEdit && (
          <button
            className="btn-primary btn-sm"
            disabled={editLocked}
            title={editLocked ? LOCK_TOOLTIP : undefined}
            onClick={() => setShowVizModal(true)}
          >
            Visualizations
          </button>
        )}
        {rawCanEdit && (
          <button
            className="btn-primary btn-sm"
            disabled={editLocked}
            title={editLocked ? LOCK_TOOLTIP : undefined}
            onClick={() => setShowSettingsModal(true)}
          >
            Settings
          </button>
        )}
        <button className="ghost-sm" onClick={() => requestLeave(onBack)}>Back</button>
      </div>
    </>
  );

  // Phase 107 Plan 02 (FPANEL-V120-01/02): the grid block, extracted UNCHANGED from its
  // pre-Phase-107 form. In topbar/unset mode `className` is `undefined` — the containerRef
  // div stays byte-identical to pre-Phase-107 DOM (no wrapper, no className); ONLY in panel
  // mode does it gain `.filter-panel-grid-wrap` (flex:1 1 auto — the in-flow flex sibling
  // that shrinks so ResponsiveGridLayout's useContainerWidth ResizeObserver auto-reflows).
  const gridBlock = (
    <DashboardContextProvider
      dashboardId={dashboard.id}
      widgets={effectiveWidgets}
      dynamicViews={dynamicViews}
      retryDynamicView={retryDynamicView}
      applyWidgetAction={applyAction}
      applyWidgetActions={applyActions}
      ai={aiAskContext}
      canConfigure={canConfigure}
      saveWidgetConfig={saveWidgetConfig}
    >
      <div
        ref={containerRef as React.RefObject<HTMLDivElement>}
        className={isPanelMode ? "filter-panel-grid-wrap" : undefined}
      >
      {gridWidgets.length > 0 && mounted && (
        <ResponsiveGridLayout
          className="dashboard-grid"
          width={width}
          // Phase 107 Plan 02 (107-02 bugfix): in panel mode the grid lives in the
          // narrowed `.filter-panel-grid-wrap` flex sibling, so the measured `width`
          // drops below the `lg` (1200) / `sm` (768) breakpoints. The layout is only
          // provided for `lg`, and `cols` narrows below `sm` (sm:18, xs:12, xxs:6), so
          // ResponsiveGridLayout auto-generates a correctBounds-clamped, vertically
          // compacted fallback — the "diagonal staircase" cascade. Worse, a post-mount
          // width change (collapse/expand the panel, window resize) fires onLayoutChange
          // with that fallback, which handleLayoutChange would PERSIST into each widget's
          // config.layout — permanently corrupting the stored coords.
          //
          // Pinning the active breakpoint to `lg` in panel mode makes RGL always use the
          // 36-col `lg` layout (the single source of truth) regardless of width: the
          // stored multi-column arrangement is preserved, just scaled to the narrower
          // container. It also stops width-driven breakpoint changes from firing
          // onLayoutChange (lastBreakpoint === newBreakpoint === 'lg'), so resizing the
          // panel can never persist a fallback. Topbar/unset mode passes `undefined`
          // (identical to omitting the prop) — byte-identical to pre-fix behavior.
          breakpoint={(isPanelMode ? "lg" : undefined) as "lg" | "md" | "sm" | "xs" | "xxs" | undefined}
          breakpoints={GRID_BREAKPOINTS}
          cols={GRID_COLS}
          rowHeight={5}
          margin={[8, 8]}
          containerPadding={[8, 8]}
          layouts={{ lg: gridLayouts }}
          onLayoutChange={(layout) => handleLayoutChange(layout)}
          onDragStop={handleAiItemStop}
          onResizeStop={handleAiItemStop}
          dragConfig={{ enabled: canEdit || sessionDerived.addedWidgets.length > 0, handle: ".widget-drag-handle" }}
          resizeConfig={{ enabled: canEdit || sessionDerived.addedWidgets.length > 0 }}
        >
          {gridWidgets.map((w) => (
            <WidgetCard
              key={String(w.id)}
              data-grid={gridLayouts.find((l) => l.i === String(w.id))}
              widget={w}
              layers={layers}
              associatedTables={associatedTables}
              targetsByTable={targetsByTable}
              canEdit={canEdit && !ghostIds.has(w.id)}
              canConfigure={canConfigure && !ghostIds.has(w.id)}
              proposed={ghostIds.has(w.id)}
              onConfigure={handleConfigureWidget}
              onDuplicate={handleDuplicateWidget}
              onRemove={handleRemoveWidget}
              registerRef={registerRef}
            />
          ))}
        </ResponsiveGridLayout>
      )}
      </div>
    </DashboardContextProvider>
  );

  return (
    <div className="dashboard-open">
      {topbarSlotEl
        ? createPortal(dashboardHeader, topbarSlotEl)
        : <div className="dashboard-open-header">{dashboardHeader}</div>}

      {/* 137 D-15: full-width Keep/Discard bar, outside the (possibly portalled) header. */}
      {pending && !aiDirty && <GeneratedPendingNote onDiscard={() => setGenDiscardOpen(true)} />}
      <AiChangeBar
        onDiscardGenerated={pending ? () => setGenDiscardOpen(true) : undefined}
        savedWidgets={widgets}
        savedLayers={savedLayers}
        savedDynamicViews={savedDynamicViews}
        onKeep={onKeep}
        onReloadLatest={onReloadLatest}
        ownUnkept={pending}
      />
      {genDiscardOpen && (
        <GeneratedDiscardDialog
          dashboardId={dashboard.id}
          onClose={() => setGenDiscardOpen(false)}
          onDiscarded={(id) => { setGenDiscardOpen(false); onGeneratedDiscarded?.(id); }}
        />
      )}

      {error && <div className="error">{error}</div>}
      {(tablesQuery.error || widgetsQuery.error || viewsQuery.error) && (() => {
        const qErr = tablesQuery.error ?? widgetsQuery.error ?? viewsQuery.error!;
        return qErr.kind === "permission"
          ? <div className="widget-permission-denied">Permission denied</div>
          : <div className="error">{qErr.message}</div>;
      })()}

      {/* Active filters bar (Phase 10 DRILL-03 — interactive). Hidden entirely when no
          table has either a non-empty static view.filter_clause OR active store filters.
          Phase 17-04: iterate the UNION of legacy `views[].table_id` (static WHERE-clause
          definitions persisted in SQLite) and store-filter tableIds (chips added via drill-down
          on tables that may not have a persisted view row in v1.3's FROM-swap world). Pre-17-04,
          chips for tableIds without a `views` row were silently dropped — the filter applied
          correctly but the user had no chip to dismiss. Display name resolved from
          associatedTables for tableIds without a view row.
          Phase 107 Plan 02 (FPANEL-V120-01): gated behind !isPanelMode — panel mode renders
          the right-side drawer INSTEAD (never both surfaces; topbar/unset stays byte-identical
          since this whole block is untouched when isPanelMode is false). */}
      {!isPanelMode && (() => {
        const hasAnyStaticClause = views.some((v) => !!v.filter_clause?.trim());
        const hasAnyStoreFilters = Object.values(allStoreFilters).some((arr) => arr.length > 0);
        const hasAnySpatialChips = tableIdsWithSpatialChips.size > 0;
        // Phase 63 (DVDRILL-V112-05): also show the bar when any dv has active drill filters.
        const hasAnyDvFilters = Object.values(allDvFilters).some((arr) => arr.length > 0);
        if (!hasAnyStaticClause && !hasAnyStoreFilters && !hasAnySpatialChips && !hasAnyDvFilters) return null;

        // Build a map keyed by tableId so each table renders exactly once even if it has both
        // a `views` row AND active store filters.
        const tableIdsWithFilters = new Set<number>();
        for (const v of views) {
          if (v.filter_clause?.trim()) tableIdsWithFilters.add(v.table_id);
        }
        for (const [tidStr, arr] of Object.entries(allStoreFilters)) {
          if (arr.length > 0) tableIdsWithFilters.add(Number(tidStr));
        }
        // Phase 30 (CHIP-V15-01): include tableIds that have an eligible target AND shapes drawn.
        for (const tid of tableIdsWithSpatialChips) {
          tableIdsWithFilters.add(tid);
        }

        return (
          <div className="filter-bar">
            {Array.from(tableIdsWithFilters).map((tableId) => {
              const view = views.find((v) => v.table_id === tableId);
              const srcTable = associatedTables.find((t) => t.id === tableId);
              const srcName = srcTable
                ? srcTable.schema ? `${srcTable.schema}.${srcTable.name}` : srcTable.name
                : view?.view_name ?? `table ${tableId}`;
              const storeFilters = allStoreFilters[tableId] ?? [];
              const hasStaticClause = !!view?.filter_clause?.trim();
              const hasStoreFilters = storeFilters.length > 0;
              const hasSpatialForThisTable = tableIdsWithSpatialChips.has(tableId);

              // Defensive: if a tableId leaked in with no filters of either kind, skip.
              // Phase 30 (CHIP-V15-01): defensive guard extended to include spatial chips.
              if (!hasStaticClause && !hasStoreFilters && !hasSpatialForThisTable) return null;

              return (
                <div key={tableId} className="filter-bar-item">
                  <span className="filter-bar-table">{srcName}</span>
                  {hasStaticClause && (
                    <span className="filter-bar-clause">WHERE {view!.filter_clause}</span>
                  )}
                  {(hasStoreFilters || hasSpatialForThisTable) && (
                    <div className="filter-bar-chips">
                      {/* Column chips (existing v1.2/v1.3 behavior — unchanged) */}
                      {storeFilters.map((f) => (
                        <FilterChip
                          key={`col-${f.column}`}
                          variant="topbar"
                          text={buildChipText(f.column, f.value, f.dataType, f.operator)}
                          removeAriaLabel={`Remove filter ${f.column}`}
                          onRemove={() => useFilterStore.getState().removeFilter(tableId, f.column)}
                          aiApplied={f.aiApplied}
                        />
                      ))}
                      {/* Phase 30 (CHIP-V15-01): spatial chips — one per shape, same row, same chip class. */}
                      {hasSpatialForThisTable && shapes.map((shape) => (
                        <FilterChip
                          key={`spatial-${shape.id}`}
                          variant="topbar"
                          text={shapeChipText(shape)}
                          removeAriaLabel={`Remove spatial filter ${shape.label}`}
                          onRemove={() => useSpatialFilterStore.getState().removeShape(shape.id)}
                        />
                      ))}
                    </div>
                  )}
                  {(hasStoreFilters || hasSpatialForThisTable) && (
                    <button
                      type="button"
                      className="filter-bar-clear"
                      onClick={() => {
                        // Phase 30 column branch: clear column filters for this table (existing behavior).
                        if (hasStoreFilters) {
                          useFilterStore.getState().clearFilters(tableId);
                        }
                        // Phase 30 (CHIP-V15-02) spatial branch: also remove every shape whose target
                        // tableId includes this row's tableId. Per the phase context `<decisions>` § "FilterBar
                        // chip placement": multi-target shapes are nuked GLOBALLY (their chips disappear
                        // from other rows too) — operator-locked. The semantic is "Clear all means this
                        // row is empty afterward".
                        //
                        // A shape is "targeting this tableId" when targetsByTable.has(tableId)
                        // returns true (in which case ALL shapes apply to this table via OR). So
                        // the condition for shape removal in this row's "Clear all" is simply:
                        // remove ALL shapes if hasSpatialForThisTable, else no-op.
                        //
                        // This is the GLOBAL nuke per the operator lock — equivalent to
                        // useSpatialFilterStore.getState().clearAll() — but written as an explicit
                        // removeShape loop for grep-stability AND because removeShape preserves
                        // shapeCounter for label continuity (clearAll resets shapeCounter to 0).
                        if (hasSpatialForThisTable) {
                          // Snapshot shape ids before mutation (avoid iterator invalidation).
                          const idsToRemove = shapes.map((s) => s.id);
                          for (const id of idsToRemove) {
                            useSpatialFilterStore.getState().removeShape(id);
                          }
                        }
                      }}
                    >
                      Clear all
                    </button>
                  )}
                </div>
              );
            })}
            {/* Phase 63 (DVDRILL-V112-05): dv-filter chip group — a SIBLING block to the
                table-keyed items above (NOT mixed into them, because a dvId and a tableId
                are both numbers and would collide). Keyed by dynamicViewId, labeled by the
                dynamic-view NAME (resolved from the in-scope `dynamicViews` list), removable
                via removeDvFilter / clearDvFilters. Reuses the EXISTING chip classes so the
                styling / theme tokens match the table + spatial chips (UI-consistency lock). */}
            {Object.entries(allDvFilters).map(([dvIdStr, dvFilters]) => {
              if (dvFilters.length === 0) return null;
              const dvId = Number(dvIdStr);
              const dvName =
                dynamicViews.find((dv) => dv.id === dvId)?.name ?? `dynamic view ${dvId}`;
              return (
                <div key={`dv-${dvId}`} className="filter-bar-item">
                  <span className="filter-bar-table">{dvName}</span>
                  {dvId < 0 && (
                    <span className="widget-filter-badge" title="Created by the AI assistant">AI</span>
                  )}
                  <div className="filter-bar-chips">
                    {dvFilters.map((f) => (
                      <FilterChip
                        key={`dv-${dvId}-${f.column}`}
                        variant="topbar"
                        text={buildChipText(f.column, f.value, f.dataType, f.operator)}
                        removeAriaLabel={`Remove filter ${f.column}`}
                        onRemove={() => useFilterStore.getState().removeDvFilter(dvId, f.column)}
                        aiApplied={f.aiApplied}
                      />
                    ))}
                  </div>
                  <button
                    type="button"
                    className="filter-bar-clear"
                    onClick={() => useFilterStore.getState().clearDvFilters(dvId)}
                  >
                    Clear all
                  </button>
                </div>
              );
            })}
          </div>
        );
      })()}

      {effectiveWidgets.length === 0 && (
        <div className="muted" style={{ padding: "40px 0", textAlign: "center" }}>
          No visualizations yet. Click "Visualizations" to add one.
        </div>
      )}

      {/* One wrapper in both modes: gridBlock must keep its place in the tree when the mode is switched live.
          useContainerWidth observes the node it saw on mount; remounting it left the grid at the old width. */}
      <div className={isPanelMode ? "filter-panel-layout" : undefined}>
        {gridBlock}
        {isPanelMode &&
          (panelCollapsed ? (
            <FilterPanelRail count={activeFilterCount} onExpand={() => setPanelCollapsed(false)} />
          ) : (
            <FilterPanel
              tableGroups={panelTableGroups}
              dvGroups={panelDvGroups}
              spatialGroup={panelSpatialGroup}
              count={activeFilterCount}
              onCollapse={() => setPanelCollapsed(true)}
              onClearAllFilters={clearAllFilters}
            />
          ))}
      </div>

      {showTableModal && (
        <TablePickerModal
          associatedTables={associatedTables}
          layers={savedLayers}
          widgets={widgets}
          onAdd={handleAddTable}
          onRemove={handleRemoveTable}
          onClose={() => setShowTableModal(false)}
        />
      )}

      {showVizModal && (
        <VisualizationPickerModal
          onSelect={handleAddVisualization}
          canUseAi={canUseAi}
          onClose={() => setShowVizModal(false)}
        />
      )}

      {configuringWidget && (
        <WidgetConfigModal
          widget={configuringWidget}
          widgets={widgets}
          tables={associatedTables}
          views={views}
          dynamicViews={dynamicViews}
          onSave={(chartConfig) => handleSaveConfig(configuringWidget, chartConfig)}
          onClose={() => setConfiguringWidget(null)}
        />
      )}

      {showLayersModal && (
        <LayersModal
          layers={savedLayers}
          associatedTables={associatedTables}
          dynamicViews={dynamicViews}
          widgets={widgets}
          onClose={handleLayersModalClose}
          onCreate={handleLayerCreate}
          onDelete={handleLayerDelete}
          onDuplicate={handleLayerDuplicate}
          onPatch={handleLayerPatch}
          onReorder={handleLayerReorder}
        />
      )}

      {/* Phase 34 (DV-V16-08): Dashboard-scoped Dynamic Views management modal.
          dashboardId + associatedTables are passed as PROPS (NOT via DashboardContext —
          RESEARCH correction #3 lock). */}
      {showDynamicViewsModal && (
        <DynamicViewsModal
          dashboardId={dashboard.id}
          associatedTables={associatedTables}
          widgets={widgets}
          onClose={() => setShowDynamicViewsModal(false)}
        />
      )}

      {showSettingsModal && (
        <DashboardSettingsModal
          mode={dashboard.filter_display_mode}
          onModeChange={handleChangeDisplayMode}
          viewerAi={dashboard.viewer_ai ?? "session_only"}
          onViewerAiChange={handleChangeViewerAi}
          onClose={() => setShowSettingsModal(false)}
        />
      )}
    </div>
  );
};

const LOCK_TOOLTIP = "Keep or discard the AI changes first";

const VisualizationPickerModal = ({
  onSelect,
  canUseAi,
  onClose
}: {
  onSelect: (type: string) => void;
  canUseAi: boolean;
  onClose: () => void;
}) => {
  const vizTypes = getVisualizationTypes(canUseAi);

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-content" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <span className="modal-title">Add Visualization</span>
          <button className="ghost-sm" onClick={onClose}>Close</button>
        </div>
        <div className="modal-body">
          <div className="viz-picker-grid">
            {vizTypes.map((v) => (
              <button
                key={v.value}
                className="viz-picker-item"
                onClick={() => onSelect(v.value)}
              >
                <span className="viz-picker-icon">{v.icon}</span>
                <span className="viz-picker-label">{v.label}</span>
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
};

const WidgetConfigModal = ({
  widget,
  widgets,
  tables,
  views,
  dynamicViews,
  onSave,
  onClose
}: {
  widget: WidgetDto;
  widgets: WidgetDto[];           // Phase 42 Plan 42-01: required prop
  tables: TableDto[];
  views: ViewDto[];
  /**
   * Phase 35 (DV-V16-12): dashboard's dynamic-view list, threaded down from
   * DashboardOpen via Plan 35-03's prop conduit. Forwarded to ChartConfigPanel
   * which renders the "Dynamic Views" optgroup in the Data Source picker.
   */
  dynamicViews?: import("../api/client").DynamicViewRow[];
  onSave: (payload: { title: string; config: Record<string, unknown> }) => void;
  onClose: () => void;
}) => {
  // Extract chart-specific config (everything except layout)
  const { layout: _layout, ...chartConfig } = (widget.config ?? {}) as Record<string, unknown>;

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-content modal-config" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <span className="modal-title">Configure: {widget.title}</span>
          <button className="ghost-sm" onClick={onClose}>Close</button>
        </div>
        <div className="modal-body">
          <ChartConfigPanel
            widgetType={widget.type}
            title={widget.title}
            config={chartConfig}
            tables={tables}
            views={views}
            dynamicViews={dynamicViews}
            widgets={widgets}      // Phase 42 Plan 42-01: forward to <Custom> slot
            widgetId={widget.id}   // Phase 93 Plan 93-01: self-exclusion in FilterSelectionPanel
            onSave={onSave}
            onCancel={onClose}
          />
        </div>
      </div>
    </div>
  );
};

// Quick 261116-mdt: snake_case table/schema names wrap after an underscore (<wbr>) rather than
// mid-word inside the fixed-width columns; overflow-wrap:anywhere stays as the last resort.
const breakAtUnderscores = (text: string) =>
  text.split("_").flatMap((part, i, all) => (i < all.length - 1 ? [part, "_", <wbr key={i} />] : [part]));

export const TablePickerModal = ({
  associatedTables,
  layers = [],
  widgets = [],
  onAdd,
  onRemove,
  onClose
}: {
  associatedTables: TableDto[];
  /** Dashboard map layers: removing a table they draw from warns and names them first. */
  layers?: readonly DashboardLayerDto[];
  /** Dashboard widgets: chart / table widgets bound to the table are named too. */
  widgets?: readonly WidgetDto[];
  onAdd: (tableId: number) => void;
  onRemove: (tableId: number) => void;
  onClose: () => void;
}) => {
  const [allTables, setAllTables] = useState<TableDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [confirmingId, setConfirmingId] = useState<number | null>(null);

  useEffect(() => {
    setLoading(true);
    listTables()
      .then(setAllTables)
      .catch((err) => setError(err.message))
      .finally(() => setLoading(false));
  }, []);

  const associatedIds = new Set(associatedTables.map((t) => t.id));
  const available = allTables.filter((t) => !associatedIds.has(t.id));

  const handleConfirmRemove = (tableId: number) => {
    onRemove(tableId);
    setConfirmingId(null);
  };

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-content" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <span className="modal-title">Manage Dashboard Tables</span>
          <button className="ghost-sm" onClick={onClose}>Close</button>
        </div>
        <div className="modal-body">
          {error && <div className="error">{error}</div>}

          <h3 className="modal-section-title">On this dashboard</h3>
          {associatedTables.length === 0 && (
            <div className="muted">No tables on this dashboard yet. Add one from the list below.</div>
          )}
          {associatedTables.length > 0 && (
            <div className="datasets-table">
              <div className="ds-header dash-tables-grid">
                <span>Name</span>
                <span>Schema</span>
                <span>Columns</span>
                <span>Actions</span>
              </div>
              {associatedTables.map((t) => {
                const warning = confirmingId === t.id ? tableRemovalWarning(layersUsingTable(layers, t), widgetsUsingTable(widgets, t)) : null;
                return (
                <Fragment key={t.id}>
                <div className="ds-row dash-tables-grid">
                  <span className="ds-name">{breakAtUnderscores(t.name)}</span>
                  <span className="ds-schema">{breakAtUnderscores(t.schema)}</span>
                  <span>{Object.keys(t.columns).length}</span>
                  <span>
                    {confirmingId === t.id ? (
                      <span className="confirm-actions">
                        {!warning && <span className="muted confirm-prompt">Remove?</span>}
                        <button className="btn-danger btn-sm" onClick={() => handleConfirmRemove(t.id)}>
                          {warning ? "Remove anyway" : "Yes"}
                        </button>
                        <button className="ghost-sm" onClick={() => setConfirmingId(null)}>
                          Cancel
                        </button>
                      </span>
                    ) : (
                      <button className="ghost-sm" onClick={() => setConfirmingId(t.id)}>
                        Remove
                      </button>
                    )}
                  </span>
                </div>
                {warning && (
                  <div className="dash-tables-warning" role="alert">
                    {warning}
                  </div>
                )}
                </Fragment>
                );
              })}
            </div>
          )}

          <h3 className="modal-section-title modal-section-title-spaced">Available to add</h3>
          {loading && <div className="muted">Loading tables…</div>}
          {!loading && available.length === 0 && (
            <div className="muted">No more tables available to add.</div>
          )}
          {!loading && available.length > 0 && (
            <div className="datasets-table">
              <div className="ds-header dash-tables-grid">
                <span>Name</span>
                <span>Schema</span>
                <span>Columns</span>
                <span>Actions</span>
              </div>
              {available.map((t) => (
                <div key={t.id} className="ds-row dash-tables-grid">
                  <span className="ds-name">{breakAtUnderscores(t.name)}</span>
                  <span className="ds-schema">{breakAtUnderscores(t.schema)}</span>
                  <span>{Object.keys(t.columns).length}</span>
                  <span>
                    <button className="btn-primary btn-sm" onClick={() => onAdd(t.id)}>
                      Add
                    </button>
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default DashboardsPage;
