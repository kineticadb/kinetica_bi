/**
 * Phase 90 (COMBO-V118-01 / COMBO-V118-03): Dashboard-level combination-view orchestrator.
 *
 * This is the SOLE owner of combination-view materializations for the dashboard.
 * On each `filterVersion` tick it enumerates in-scope (table-bound, trigger-type) widgets,
 * resolves each widget's filter set via `resolveFilterSet`, hashes via `stableComboHash`,
 * builds the unique desired registry, diffs it against `filterCombinationStore.registry`,
 * fires exactly ONE POST per NEW unique combination (via `materializeFilter` with
 * `combinationKey`), ref-counts via acquire/release, DROPs combos that drop to refCount 0,
 * and enforces the per-table ceiling (from auth store, set by /api/me from the
 * MAX_COMBINATION_VIEWS_PER_TABLE env var) with fallback to the all-filters view + one
 * "info" toast per table per tick.
 *
 * Phase 94 (FSCOPE-V118-03): also enumerates dv-bound widgets + layers, hashes with
 * stableComboHash("dv", dvId, resolved) (COLUMN-ONLY — no spatial 4th arg; server rejects
 * spatial on dv path with 400). The orchestrator is the SOLE materialize trigger for the
 * dv combination path; WidgetRenderer Effect 1 dv-branch is REMOVED (Phase 94).
 *
 * combinationVersion INVARIANT: `combinationVersion` from filterCombinationStore is NEVER
 * in this hook's Effect dep array. `setEntry` bumps `combinationVersion` — if it were a dep,
 * every successful materialize would re-fire the orchestrator, causing an infinite loop.
 * The Effect deps are EXACTLY:
 *   [filterVersion, spatialFilterVersion, dynamicViewVersion, dashboardId,
 *    widgetsKey, layersKey, dvWidgetsKey, dvLayersKey, dvSourcesKey, ceiling].
 *
 * dynamicViewVersion SAFETY: bumps ONLY on dv materialize events (markPending/setView/
 * setError/clearView — inside useDynamicViewMaterializeChain). NEVER called by the
 * orchestrator or filterCombinationStore.setEntry → no feedback loop. Safe dep.
 *
 * quick-261009-jg6: also materializes + ref-counts each dynamic view's SOURCE combination
 * (all column filters + spatial draws on dv.source_table_id, `dvSourceComboHash`; spatial only when
 * the table has an eligible map spatialTarget, else column-only) under vizKey `dv:<dvId>`.
 * useDynamicViewMaterializeChain only READS that registry entry and sends the hash to the
 * server; this hook stays the sole materializeFilter caller. dvSourcesKey joins the deps.
 * If that materialize fails, the dv status is set to `error` (not left pending) and the hash
 * is not re-fired until the next filterVersion bump (setError bumps dynamicViewVersion, a dep).
 *
 * Mount site: `DashboardsPage.tsx` `DashboardOpen`, immediately after `useViewKeepAlive`.
 * Single instance per open dashboard.
 *
 * Requirements: COMBO-V118-01 (one view per unique combination; dedup + ref-count DROP)
 *               COMBO-V118-03 (ceiling enforcement + fallback + warning)
 *               FSCOPE-V118-03 (dv-bound widgets + layers — Phase 94)
 */

import { useEffect, useMemo, useRef } from "react";

import { useFilterStore } from "../store/filterStore";
import { useFilterCombinationStore, MAX_COMBINATION_VIEWS_PER_TABLE } from "../store/filterCombinationStore";
import { useAuthStore } from "../store/auth";
import { useToastStore } from "../store/toast";
import { resolveFilterSet } from "../lib/resolveFilterSet";
import { resolveSpatialShapes } from "../lib/resolveSpatialShapes";
import { stableComboHash, NOFILTER_SENTINEL } from "../lib/stableComboHash";
import { aggregateSpatialTargetsByTable } from "../lib/spatialTargets";
import { useSpatialFilterStore } from "../store/spatialFilterStore";
import { useDynamicViewStore } from "../store/dynamicViewStore";
import { materializeFilter, dropCombinationView, toSpatialFilter } from "../api/client";
import { isH3Layer, excludeOwnH3Shapes } from "../lib/h3Layer";
import { isBoundaryLayer, excludeOwnBoundaryShapes, boundaryHasPoints, boundaryPointsVizKey } from "../lib/boundaryLayer";
import type { MapWidgetConfig } from "../lib/wmsUrlBuilder";
import type { WidgetDto, DashboardLayerDto, DynamicViewRow } from "../api/client";
import { dvSourceComboHash, resolveDvSourceSpatial } from "../lib/dvSourceCombo";
import type { FilterSelectionConfig } from "../types/filterSelection";
import type { Shape } from "../store/spatialFilterStore";
import type { SpatialTarget } from "../lib/spatialTargets";
import { coalesceCalendarFilterSelection } from "../lib/coalesceCalendarFilterSelection";
import { excludeOwnTimelineBand, isPlayerControlsOn } from "../lib/timelinePlayer";

// ---------------------------------------------------------------------------
// Non-trigger widget types — AUTHORITATIVE source (Phase 93.5-02 removed the prior
// map-only hook; this set is the sole canonical definition).
// Do NOT import to avoid circular-dep risk. Extend with "radiogroup"
// and "records" which are never routed through AggregatedWidgetRenderer:
//   - "radiogroup" — WidgetRenderer dispatch never routes to AWR.
//     ("calendar" was removed from this set in Phase 109.2 — see below.)
//   - "records" — RecordsTableRenderer is its OWN renderer; reads filterViewStore
//     (not combo store) and runs its own legacy spatial materialize trigger. Adding
//     records here stops the orchestrator from minting an orphan combo view that
//     no renderer consumes. Records remains a self-contained legacy island.
//     NOTE: "table" is intentionally NOT in this set — widget.type "table"
//     (TableRenderer) is rendered INSIDE AggregatedWidgetRenderer and correctly
//     reads the combo store.
// ---------------------------------------------------------------------------
const NON_TRIGGER_TYPES = new Set([
  "map",
  "info-card",
  "legend",
  "datafilter",
  "radiogroup",
  "ai", // 137: AI Assistant widget runs no SQL
  // "timeline" / "numericline" / "calendar" REMOVED (Phase 109.2 — FSCOPE-V120-05): these three
  // widgets are combo-store CONSUMERS (they read vizToHash — see TimelineRenderer.tsx,
  // NumericLineRenderer.tsx, CalendarRenderer.tsx post-109.2 read path) and need a scoped
  // vizToHash binding from their own filterSelection, same as bar/pie/table. This is UNRELATED
  // to FILTER_PRODUCING_TYPES (filterSourceTypes.ts), which already lists these 3 as filter
  // SOURCES — the two sets are orthogonal; bar/pie/table have been both simultaneously since
  // Phase 93 with zero conflict.
  // Phase 96-01 GAP 2: "records" removed — RecordsTableRenderer is now a pure combo-store
  // consumer; useCombinationOrchestrator is the sole materialize trigger for records widgets too.
]);

const isTriggerType = (t: string) => !NON_TRIGGER_TYPES.has(t);

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

/**
 * Dashboard-level orchestrator: materializes one Kinetica view per UNIQUE resolved
 * filter combination, ref-counts them, and enforces the per-table ceiling.
 *
 * @param dashboardId - The currently-open dashboard id.
 * @param widgets     - All widgets on the dashboard (synced from DashboardOpen state).
 * @param layers      - All layers on the dashboard (Phase 92 — table-bound layers enumerated alongside widgets).
 */
export function useCombinationOrchestrator(
  dashboardId: number,
  widgets: WidgetDto[],
  layers: DashboardLayerDto[],   // NEW — Phase 92 (READ-V118-02)
  dynamicViews: DynamicViewRow[] = [],   // quick-261009-jg6 — dv source combinations
): void {
  // 139: latest rows for the D-23 aiNonce/aiGen lookup (read at dispatch time, never a dep).
  const dynamicViewsRef = useRef(dynamicViews);
  dynamicViewsRef.current = dynamicViews;

  // --- 1. Primitive subscriptions (S-02 compliant — primitives only) ---
  const filterVersion = useFilterStore((s) => s.filterVersion);
  // spatialFilterVersion bumps ONLY on draw/remove/clear (NOT on setEntry) → safe, no loop
  // (same reasoning as filterVersion; combinationVersion remains EXCLUDED).
  const spatialFilterVersion = useSpatialFilterStore((s) => s.spatialFilterVersion);
  // Phase 94 (FSCOPE-V118-03): dynamicViewVersion bumps ONLY on dv materialize events
  // (markPending/setView/setError/clearView in useDynamicViewMaterializeChain). NEVER
  // called by the orchestrator or filterCombinationStore.setEntry → no feedback loop.
  // Needed so the orchestrator re-fires when a dv materializes AFTER the last filterVersion
  // bump (the dv-materializes-after-last-filter edge case). Safe dep.
  const dynamicViewVersion = useDynamicViewStore((s) => s.dynamicViewVersion);
  // Read ceiling from auth store (set by /api/me from MAX_COMBINATION_VIEWS_PER_TABLE env var).
  // Falls back to the web-side constant if the field is not yet set.
  const ceiling =
    useAuthStore((s) => s.maxCombinationViewsPerTable) ?? MAX_COMBINATION_VIEWS_PER_TABLE;

  // --- 2. Stable primitive key for widgets (Pitfall 5 — don't use widgets[] directly) ---
  const widgetsKey = useMemo(
    () =>
      widgets
        .filter(
          (w) =>
            isTriggerType(w.type) &&
            (w.config.tableId as number | undefined) !== undefined,
        )
        // Phase 174: a timeline's Player controls flag changes its resolved set → part of the key.
        .map((w) => `${w.id}:${w.config.tableId}${w.type === "timeline" && isPlayerControlsOn(w.config) ? ":player" : ""}`)
        .sort()
        .join(","),
    [widgets],
  );

  // --- 2b. Stable primitive key for table-bound layers (Phase 92 — S-02 compliant) ---
  const layersKey = useMemo(
    () =>
      layers
        .filter((l) => l.dynamic_view_id === null || l.dynamic_view_id === undefined)
        .map((l) => {
          // Phase 167: a boundaries layer's points table / mode is part of the key, so configuring it
          // (or switching render mode) re-runs the orchestrator and binds / releases bp:<layerId>.
          const lc = l.config as Partial<MapWidgetConfig>;
          const bnd = isBoundaryLayer(lc) ? `:b${boundaryHasPoints(lc.boundary) ? lc.boundary!.points!.tableId : "o"}` : "";
          return `${l.id}:${l.table_id}${bnd}`;
        })
        .sort()
        .join(","),
    [layers],
  );

  // --- 2c. Phase 94: Stable primitive keys for dv-bound trigger widgets + layers ---
  // (S-02 compliant — joined primitive strings, NOT widget/layer arrays)
  const dvWidgetsKey = useMemo(
    () =>
      widgets
        .filter((w) => isTriggerType(w.type) && typeof w.config.dynamicViewId === "number")
        // Polish: a dv-bound timeline's Player controls flag changes its resolved set → part of the key.
        .map((w) => `dv:${w.config.dynamicViewId as number}:${w.id}${w.type === "timeline" && isPlayerControlsOn(w.config) ? ":player" : ""}`)
        .sort()
        .join(","),
    [widgets],
  );

  const dvLayersKey = useMemo(
    () =>
      layers
        .filter((l) => l.dynamic_view_id !== null && l.dynamic_view_id !== undefined)
        .map((l) => `dv:${l.dynamic_view_id!}:${l.id}`)
        .sort()
        .join(","),
    [layers],
  );

  // --- 2d. quick-261009-jg6: stable primitive key for the dashboard's dynamic views (id:sourceTable) ---
  const dvSourcesKey = useMemo(
    // 139 gap C: an AI view's generation is part of the key (undo/redo = new gen, new Kinetica view name) so the
    // effect re-runs and stale `dv:-N` entries are replaced. Positive-id saved views keep the exact old key.
    () => dynamicViews.map((dv) => (dv.id < 0 && dv.ai ? `${dv.id}:${dv.source_table_id}:g${dv.ai.gen}` : `${dv.id}:${dv.source_table_id}`)).sort().join(","),
    [dynamicViews],
  );

  // Hashes whose materialize failed since the last filterVersion change. Not re-fired until the
  // filter changes — otherwise the setError -> dynamicViewVersion bump -> re-tick -> re-POST loop.
  const failedHashesRef = useRef<Set<string>>(new Set());
  // 139 gap C: last-seen generation per AI view id, to detect undo/redo between ticks.
  const aiGenSeenRef = useRef<Map<number, number>>(new Map());
  const lastTickFilterVersionRef = useRef<number | null>(null);

  // --- 3. AbortController-per-hash Map (cross-hash isolation; survives re-renders) ---
  const controllersRef = useRef<Map<string, AbortController>>(new Map());

  // --- 4. Unmount cleanup: abort all in-flight materialize calls ---
  useEffect(
    () => () => {
      controllersRef.current.forEach((c) => c.abort());
      controllersRef.current.clear();
    },
    [],
  );

  // --- 5. Main orchestration effect ---
  // CRITICAL deps = [filterVersion, spatialFilterVersion, dynamicViewVersion, dashboardId,
  //                  widgetsKey, layersKey, dvWidgetsKey, dvLayersKey, dvSourcesKey, ceiling].
  // combinationVersion is intentionally EXCLUDED — it bumps on every setEntry and
  // would cause this effect to re-fire after each materialize, creating an infinite loop.
  // spatialFilterVersion bumps ONLY on draw/remove/clear (NOT on setEntry) → safe, no loop.
  // dynamicViewVersion bumps ONLY on dv materialize events → safe, no loop (Phase 94).
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => {
    const timer = setTimeout(async () => {
      // ----------------------------------------------------------------
      // STEP A — Enumerate trigger widgets, resolve filter sets, hash
      // Read live state via getState() — NOT subscriptions (S-02).
      // ----------------------------------------------------------------
      const filterState = useFilterStore.getState();
      if (lastTickFilterVersionRef.current !== filterState.filterVersion) {
        failedHashesRef.current.clear();
        lastTickFilterVersionRef.current = filterState.filterVersion;
      }
      // 139 gap C: an AI view whose generation changed (undo/redo) has a new Kinetica view, so every combination
      // entry built on its old generation is stale. Clear them (and unbind the vizs) BEFORE hashing so STEP D
      // re-requests with the new aiGen and STEP E re-acquires. Saved (positive) views never enter this branch.
      for (const dv of dynamicViewsRef.current) {
        if (dv.id >= 0 || !dv.ai) continue;
        const seen = aiGenSeenRef.current.get(dv.id);
        aiGenSeenRef.current.set(dv.id, dv.ai.gen);
        if (seen === undefined || seen === dv.ai.gen) continue;
        const st = useFilterCombinationStore.getState();
        for (const [hash, entry] of Object.entries(st.registry)) {
          if (entry.sourceType !== "dv" || entry.sourceId !== dv.id) continue;
          controllersRef.current.get(hash)?.abort();
          controllersRef.current.delete(hash);
          failedHashesRef.current.delete(hash);
          const oldViewName = entry.viewName;
          useFilterCombinationStore.getState().clearEntry(hash);
          if (oldViewName) dropCombinationView({ dashboardId, viewName: oldViewName }).catch(() => {});
          for (const [vizKey, h] of Object.entries(useFilterCombinationStore.getState().vizToHash)) {
            if (h === hash) useFilterCombinationStore.getState().setVizHash(vizKey, undefined);
          }
        }
      }
      // Shapes read imperatively — avoids stale closure + re-render storm.
      const shapes = useSpatialFilterStore.getState().shapes;
      // Build per-table spatial targets once (pure, synchronous).
      const targetsByTable = aggregateSpatialTargetsByTable(widgets);
      // Phase 96-01 GAP 3: read dvFilterScopeDisabled imperatively (S-02 pattern).
      // When true, treat ALL dv-bound vizs as accept-all (ignore saved filterSelection / filter_scope).
      const dvScopeDisabled = useAuthStore.getState().dvFilterScopeDisabled;

      // Map<tableId, Map<hash, { resolved: ActiveFilter[]; widgetIds: number[]; acceptedShapes: Shape[]; spatialTarget?: SpatialTarget }>>
      type HashEntry = { resolved: ReturnType<typeof resolveFilterSet>; widgetIds: number[]; acceptedShapes: Shape[]; spatialTarget?: SpatialTarget };
      const byTable = new Map<number, Map<string, HashEntry>>();

      // vizKey ("w:<widgetId>") → hash | undefined (undefined = NOFILTER)
      const vizKeyToHash = new Map<string, string | undefined>();

      for (const w of widgets) {
        if (!isTriggerType(w.type)) continue;
        const tableId = w.config.tableId as number | undefined;
        if (tableId === undefined) continue; // dv-bound = Phase 94 scope
        // 139 UAT: dv-bound widgets also carry their base tableId (dual-write), so skip them here like dv-bound
        // layers below. Otherwise, while the view rebuilds, the widget binds to the TABLE's filter view and queries it.
        if (typeof w.config.dynamicViewId === "number") continue;

        const cfg = w.type === "calendar" ? coalesceCalendarFilterSelection(w.config) : (w.config.filterSelection as FilterSelectionConfig | undefined);
        // Phase 174: a timeline with Player controls ON is not narrowed by its own band (keeps its full range).
        const allFilters = excludeOwnTimelineBand(w, (filterState.filters[tableId] ?? []) as ReturnType<typeof resolveFilterSet>);
        const resolved = resolveFilterSet(cfg, allFilters);
        const acceptedShapes = resolveSpatialShapes(cfg, shapes);
        const spatialTarget = targetsByTable.get(tableId);
        // Pitfall 1 guard: only fold spatial into hash when an eligible target exists AND
        // accepted shapes are non-empty. Without an eligible target, the hash must stay
        // column-only so all vizs on that table share the same (column-only) dedup hash.
        const shapesForHash = (spatialTarget && acceptedShapes.length > 0) ? acceptedShapes : [];
        const hash = stableComboHash("table", tableId, resolved, shapesForHash);

        if (hash.endsWith(`:${NOFILTER_SENTINEL}`)) {
          vizKeyToHash.set(`w:${w.id}`, undefined);
          continue;
        }

        let hm = byTable.get(tableId);
        if (!hm) {
          hm = new Map<string, HashEntry>();
          byTable.set(tableId, hm);
        }
        let e = hm.get(hash);
        if (!e) {
          e = { resolved, widgetIds: [], acceptedShapes: shapesForHash, spatialTarget };
          hm.set(hash, e);
        }
        e.widgetIds.push(w.id);
        vizKeyToHash.set(`w:${w.id}`, hash);
      }

      // Phase 92 (READ-V118-02): enumerate table-bound map layers alongside widgets.
      // dv-bound layers (dynamic_view_id !== null) are handled in the dv loop below.
      // widgetIds in HashEntry now also stores layer ids (internal; not renamed to avoid churn).
      for (const layer of layers) {
        if (layer.dynamic_view_id !== null && layer.dynamic_view_id !== undefined) continue;
        const tableId = layer.table_id;
        // filter_scope is a TOP-LEVEL field (threaded like track_config). Undefined until Phase 93
        // config UI + persistence lands → resolveFilterSet(undefined, ...) = accept-all = byte-identical to v1.17.
        const cfg = layer.filter_scope ?? undefined;
        const allFilters = (filterState.filters[tableId] ?? []) as ReturnType<typeof resolveFilterSet>;
        const resolved = resolveFilterSet(cfg, allFilters);
        // Phase 166: an H3 hexagon layer keeps drawing every hexagon — its OWN picked cells never filter it
        // (every other widget / layer still filters on them).
        // Phase 167: same for a boundaries layer and its own picked polygons.
        const layerCfg = layer.config as Partial<MapWidgetConfig>;
        const layerShapes = isH3Layer(layerCfg)
          ? excludeOwnH3Shapes(shapes, layer.id)
          : isBoundaryLayer(layerCfg)
            ? excludeOwnBoundaryShapes(shapes, layer.id)
            : shapes;
        const acceptedShapes = resolveSpatialShapes(cfg, layerShapes);
        const spatialTarget = targetsByTable.get(tableId);
        // Pitfall 1 guard: only fold spatial when eligible target exists AND shapes accepted.
        const shapesForHash = (spatialTarget && acceptedShapes.length > 0) ? acceptedShapes : [];
        const hash = stableComboHash("table", tableId, resolved, shapesForHash);

        // Phase 167: a boundaries layer that colours its polygons by a POINTS table reads that table's
        // combination for this layer (its filter scope over the points table's filters, every shape except
        // its own picks), bound under vizKey bp:<layerId>. useBoundaryLayerViews reads it as the source of
        // /api/boundary/materialize. Enumerated like a layer on the points table (dedup / ref-count / ceiling).
        const bnd = isBoundaryLayer(layerCfg) ? layerCfg.boundary : undefined;
        if (bnd && boundaryHasPoints(bnd)) {
          const pTableId = bnd.points!.tableId;
          const pResolved = resolveFilterSet(cfg, (filterState.filters[pTableId] ?? []) as ReturnType<typeof resolveFilterSet>);
          const pShapes = resolveSpatialShapes(cfg, layerShapes);
          const pTarget = targetsByTable.get(pTableId);
          const pShapesForHash = (pTarget && pShapes.length > 0) ? pShapes : [];
          const pHash = stableComboHash("table", pTableId, pResolved, pShapesForHash);
          const bpKey = boundaryPointsVizKey(layer.id);
          if (pHash.endsWith(`:${NOFILTER_SENTINEL}`)) {
            vizKeyToHash.set(bpKey, undefined);
          } else {
            let pm = byTable.get(pTableId);
            if (!pm) { pm = new Map<string, HashEntry>(); byTable.set(pTableId, pm); }
            let pe = pm.get(pHash);
            if (!pe) { pe = { resolved: pResolved, widgetIds: [], acceptedShapes: pShapesForHash, spatialTarget: pTarget }; pm.set(pHash, pe); }
            pe.widgetIds.push(layer.id);
            vizKeyToHash.set(bpKey, pHash);
          }
        }

        if (hash.endsWith(`:${NOFILTER_SENTINEL}`)) {
          vizKeyToHash.set(`l:${layer.id}`, undefined);
          continue;
        }
        let hm = byTable.get(tableId);
        if (!hm) { hm = new Map<string, HashEntry>(); byTable.set(tableId, hm); }
        let e = hm.get(hash);
        if (!e) { e = { resolved, widgetIds: [], acceptedShapes: shapesForHash, spatialTarget }; hm.set(hash, e); }
        e.widgetIds.push(layer.id);   // widgetIds holds widget AND layer ids (internal; not renamed)
        vizKeyToHash.set(`l:${layer.id}`, hash);
      }

      // ----------------------------------------------------------------
      // Phase 94 (FSCOPE-V118-03): enumerate dv-bound trigger widgets + layers.
      // dv path is COLUMN-ONLY — resolveSpatialShapes / aggregateSpatialTargetsByTable
      // are NOT called for dv vizs (server rejects spatial on dv path with 400).
      // No ceiling for dv path — naturally bounded by dvFilters length which is capped
      // by FILTER_CAP_PER_TABLE; see 94-RESEARCH §STEP B.
      // ----------------------------------------------------------------
      // DvHashEntry: no spatial fields (dv is column-only)
      type DvHashEntry = { resolved: ReturnType<typeof resolveFilterSet>; vizIds: string[] };
      const byDv = new Map<number, Map<string, DvHashEntry>>();

      // --- dv-bound trigger widgets ---
      for (const w of widgets) {
        if (!isTriggerType(w.type)) continue;
        const dvId = w.config.dynamicViewId as number | undefined;
        if (dvId === undefined) continue; // table-bound handled above

        // Gate: dv must be fully materialized before we can query off it.
        // Pitfall 5 — imperative getState() inside setTimeout (same as shapes read).
        if (useDynamicViewStore.getState().views[dvId]?.status !== "materialized") continue;

        // Phase 96-01 GAP 3: when dvScopeDisabled, treat as accept-all (cfg=undefined → resolveFilterSet returns all dvFilters).
        const cfg = dvScopeDisabled ? undefined : (w.type === "calendar" ? coalesceCalendarFilterSelection(w.config) : (w.config.filterSelection as FilterSelectionConfig | undefined));
        // dvFilters keyed by dvId — imperative read (Pitfall 4 — never subscribe to dvFilters array)
        // Polish: a timeline with Player controls ON is not narrowed by its own band (mirrors the table loop).
        const dvFilters = excludeOwnTimelineBand(w, (filterState.dvFilters[dvId] ?? []) as ReturnType<typeof resolveFilterSet>);
        const resolved = resolveFilterSet(cfg, dvFilters);
        // NO 4th shapes arg — dv + spatial is server-rejected 400 (94-RESEARCH §"dv + Spatial Deferred Boundary")
        const hash = stableComboHash("dv", dvId, resolved);

        if (hash.endsWith(`:${NOFILTER_SENTINEL}`)) {
          // Case C: no dv filters → no combo entry; fall back to raw dv view
          vizKeyToHash.set(`w:${w.id}`, undefined);
          continue;
        }

        let hm = byDv.get(dvId);
        if (!hm) { hm = new Map<string, DvHashEntry>(); byDv.set(dvId, hm); }
        let e = hm.get(hash);
        if (!e) { e = { resolved, vizIds: [] }; hm.set(hash, e); }
        e.vizIds.push(`w:${w.id}`);
        vizKeyToHash.set(`w:${w.id}`, hash);
      }

      // --- dv-bound layers ---
      for (const layer of layers) {
        const dvId = layer.dynamic_view_id;
        if (dvId === null || dvId === undefined) continue; // table-bound handled above

        // Gate: dv must be fully materialized
        if (useDynamicViewStore.getState().views[dvId]?.status !== "materialized") continue;

        // Phase 96-01 GAP 3: when dvScopeDisabled, treat layer as accept-all (cfg=undefined).
        const cfg = dvScopeDisabled ? undefined : (layer.filter_scope ?? undefined);
        const dvFilters = (filterState.dvFilters[dvId] ?? []) as ReturnType<typeof resolveFilterSet>;
        const resolved = resolveFilterSet(cfg, dvFilters);
        // NO spatial — dv path is column-only
        const hash = stableComboHash("dv", dvId, resolved);

        if (hash.endsWith(`:${NOFILTER_SENTINEL}`)) {
          vizKeyToHash.set(`l:${layer.id}`, undefined);
          continue;
        }

        let hm = byDv.get(dvId);
        if (!hm) { hm = new Map<string, DvHashEntry>(); byDv.set(dvId, hm); }
        let e = hm.get(hash);
        if (!e) { e = { resolved, vizIds: [] }; hm.set(hash, e); }
        e.vizIds.push(`l:${layer.id}`);
        vizKeyToHash.set(`l:${layer.id}`, hash);
      }

      // --- quick-261009-jg6: each dv's SOURCE combination (all column filters on its source table) ---
      // Bound under vizKey `dv:<id>` and NOT added to byTable: the hash equals the per-table
      // ceiling-fallback hash by construction, so the ceiling can never orphan it.
      // Spatial draws on the source table are folded in (a dv accepts all draws), but only when the
      // table has an eligible spatial target — otherwise column-only (same Pitfall-1 rule as widgets).
      const dvSourceEntries: Array<{ hash: string; tableId: number; resolved: ReturnType<typeof resolveFilterSet>; acceptedShapes: Shape[]; spatialTarget?: SpatialTarget }> = [];
      const dvIdsByHash = new Map<string, number[]>();
      for (const dv of dynamicViews) {
        const dvTableFilters = (filterState.filters[dv.source_table_id] ?? []) as ReturnType<typeof resolveFilterSet>;
        const dvSpatial = resolveDvSourceSpatial(dv.source_table_id, widgets, shapes);
        const hash = dvSourceComboHash(dv.source_table_id, dvTableFilters, dvSpatial.shapes);
        vizKeyToHash.set(`dv:${dv.id}`, hash);
        if (hash !== undefined) {
          dvSourceEntries.push({ hash, tableId: dv.source_table_id, resolved: dvTableFilters.slice(), acceptedShapes: dvSpatial.shapes, spatialTarget: dvSpatial.target });
          dvIdsByHash.set(hash, [...(dvIdsByHash.get(hash) ?? []), dv.id]);
        }
      }

      // ----------------------------------------------------------------
      // STEP B — Ceiling enforcement per table (COMBO-V118-03)
      // ----------------------------------------------------------------
      const storeSnapshot = useFilterCombinationStore.getState();

      for (const [tableId, hashMap] of byTable) {
        if (hashMap.size <= ceiling) continue;

        // Sort hashes by existing refCount DESC (shared views first),
        // tie-break by lowest widgetId for determinism.
        const sorted = [...hashMap.entries()].sort(([hA, eA], [hB, eB]) => {
          const rcA = storeSnapshot.registry[hA]?.refCount ?? 0;
          const rcB = storeSnapshot.registry[hB]?.refCount ?? 0;
          if (rcB !== rcA) return rcB - rcA;
          // tie-break: lowest widgetId
          const minA = Math.min(...eA.widgetIds);
          const minB = Math.min(...eB.widgetIds);
          return minA - minB;
        });

        // Keep top (ceiling - 1) hashes; reserve one slot for the fallback
        const keep = new Set(
          sorted.slice(0, ceiling - 1).map(([h]) => h),
        );

        // Fallback = all-filters view for this table
        const allFilters = filterState.filters[tableId] ?? [];
        const fallbackHash = stableComboHash("table", tableId, allFilters);
        const fallbackIsNoFilter = fallbackHash.endsWith(`:${NOFILTER_SENTINEL}`);

        // Collect the set of hashes that remain valid (kept + fallback)
        const removedHashes: string[] = [];

        // Remap over-ceiling widgets
        for (const [hash, entry] of sorted.slice(ceiling - 1)) {
          if (keep.has(hash)) continue; // within the kept set, skip
          // This hash is over-ceiling: remap each of its widgets to the fallback
          for (const wid of entry.widgetIds) {
            const vizKey = `w:${wid}`;
            if (fallbackIsNoFilter) {
              vizKeyToHash.set(vizKey, undefined);
            } else {
              vizKeyToHash.set(vizKey, fallbackHash);
            }
          }
          removedHashes.push(hash);
          hashMap.delete(hash);
        }

        // Phase 96-01 GAP 1 — ORPHAN FIX: after remap, clear any removed hash that is still
        // sitting in the registry as materializing:true with no active controller and no viz
        // still bound to it. Without this, those entries never resolve → permanent spinner.
        for (const removedHash of removedHashes) {
          const regEntry = useFilterCombinationStore.getState().registry[removedHash];
          if (!regEntry) continue;
          if (!regEntry.materializing) continue;
          // No controller = no in-flight POST → stale placeholder; clear it.
          if (controllersRef.current.has(removedHash)) continue;
          // Confirm no viz is still bound to this hash (belt-and-suspenders)
          const stillBound = [...vizKeyToHash.values()].some((h) => h === removedHash);
          if (stillBound) continue;
          useFilterCombinationStore.getState().clearEntry(removedHash);
        }

        // Add fallback hash to hashMap if not NOFILTER and not already present.
        // Fallback (ceiling) is always column-only — acceptedShapes:[] spatialTarget:undefined.
        // This is intentional: the fallback drops per-viz customization including spatial.
        if (!fallbackIsNoFilter) {
          const existing = hashMap.get(fallbackHash);
          if (!existing) {
            // Phase 96-01 GAP 1 — FALLBACK PLACEHOLDER FIX: if the fallback hash already has
            // a stale materializing:true placeholder from a prior tick (with no controller),
            // clear it now so STEP D fires a fresh POST rather than skipping it.
            const fallbackReg = useFilterCombinationStore.getState().registry[fallbackHash];
            if (fallbackReg?.materializing && !controllersRef.current.has(fallbackHash)) {
              useFilterCombinationStore.getState().clearEntry(fallbackHash);
            }

            // Gather all widgetIds that were remapped to this fallback
            const remappedWidgetIds: number[] = [];
            for (const [vizKey, h] of vizKeyToHash) {
              if (h === fallbackHash && vizKey.startsWith("w:")) {
                const wid = parseInt(vizKey.slice(2), 10);
                // Only include if it's part of this table's widgets
                const w = widgets.find((x) => x.id === wid);
                if (w && (w.config.tableId as number | undefined) === tableId) {
                  remappedWidgetIds.push(wid);
                }
              }
            }
            hashMap.set(fallbackHash, { resolved: allFilters, widgetIds: remappedWidgetIds, acceptedShapes: [], spatialTarget: undefined });
          } else {
            // Add any remapped widgetIds to existing fallback entry
            for (const [vizKey, h] of vizKeyToHash) {
              if (h === fallbackHash && vizKey.startsWith("w:")) {
                const wid = parseInt(vizKey.slice(2), 10);
                if (!existing.widgetIds.includes(wid)) {
                  existing.widgetIds.push(wid);
                }
              }
            }
          }
        }

        // Fire ONE toast per table that hit the ceiling
        useToastStore.getState().showToast(
          `Filter combinations for this table exceed the limit (${ceiling}). Some widgets use the full filter view.`,
          "info",
        );
      }

      // ----------------------------------------------------------------
      // STEP C — Build desired hash set (post-ceiling)
      // ----------------------------------------------------------------
      // Phase 94: DesiredEntry extended with optional dvId + sourceType discriminator.
      // table entries: sourceType "table", dvId undefined.
      // dv entries: sourceType "dv", tableId undefined (acceptedShapes/spatialTarget empty).
      type DesiredEntry = {
        tableId?: number;
        dvId?: number;
        sourceType: "table" | "dv";
        resolved: ReturnType<typeof resolveFilterSet>;
        acceptedShapes: Shape[];
        spatialTarget?: SpatialTarget;
      };
      const desired = new Map<string, DesiredEntry>();

      // Table-bound entries (post-ceiling)
      for (const [tableId, hashMap] of byTable) {
        for (const [hash, entry] of hashMap) {
          if (!hash.endsWith(`:${NOFILTER_SENTINEL}`)) {
            desired.set(hash, { tableId, sourceType: "table", resolved: entry.resolved, acceptedShapes: entry.acceptedShapes, spatialTarget: entry.spatialTarget });
          }
        }
      }

      // quick-261009-jg6: dv source combinations (dedupes with any identical table entry)
      for (const { hash, tableId, resolved, acceptedShapes, spatialTarget } of dvSourceEntries) {
        if (!desired.has(hash)) {
          desired.set(hash, { tableId, sourceType: "table", resolved, acceptedShapes, spatialTarget });
        }
      }

      // Phase 94: dv-bound entries (no ceiling — see comment at STEP A dv loop)
      for (const [dvId, hashMap] of byDv) {
        for (const [hash, entry] of hashMap) {
          if (!hash.endsWith(`:${NOFILTER_SENTINEL}`)) {
            desired.set(hash, { dvId, sourceType: "dv", resolved: entry.resolved, acceptedShapes: [], spatialTarget: undefined });
          }
        }
      }

      // ----------------------------------------------------------------
      // STEP D — Diff vs current registry + dispatch
      // ----------------------------------------------------------------
      const storeActions = useFilterCombinationStore.getState();

      for (const [hash, desiredEntry] of desired) {
        const { sourceType, tableId, dvId, resolved, acceptedShapes, spatialTarget } = desiredEntry;

        // Guard: never process NOFILTER (belt-and-suspenders)
        if (hash.endsWith(`:${NOFILTER_SENTINEL}`)) continue;

        // quick-261009-jg6: a prior materialize of this hash failed under the same filters — don't loop.
        if (failedHashesRef.current.has(hash)) continue;

        // Check if already in registry (re-check live state right before markMaterializing)
        const liveEntry = useFilterCombinationStore.getState().registry[hash];

        if (liveEntry) {
          // REUSE: entry exists (materialized or in-flight). Ref-counting is handled by
          // STEP E's per-vizKey change detection — do not double-acquire here.
          continue;
        }

        // NEW: fire POST — but first check for in-flight dedup
        const liveCheck = useFilterCombinationStore.getState().registry[hash];
        if (liveCheck?.materializing) {
          // A prior tick is already in flight — skip
          continue;
        }

        if (sourceType === "table") {
          // ── Table path ────────────────────────────────────────────────
          // Call markMaterializing SYNCHRONOUSLY before any await (Pitfall 6 dedup guard).
          storeActions.markMaterializing(hash, dashboardId, "table", tableId!);

          // Set up AbortController for this hash (abort any prior in-flight)
          controllersRef.current.get(hash)?.abort();
          const ctrl = new AbortController();
          controllersRef.current.set(hash, ctrl);

          // Build spatial args — only when accepted shapes are non-empty AND an eligible target exists.
          // Phase 158: toSpatialFilter carries a radius shape's circle (exact ST_DWITHIN server-side).
          const spatialArgs = (acceptedShapes.length > 0 && spatialTarget)
            ? {
                spatialFilters: acceptedShapes.map(toSpatialFilter),
                spatialTarget,
              }
            : {};

          // Fire the POST (non-blocking — we don't await here; each call resolves independently)
          materializeFilter(
            { dashboardId, tableId: tableId!, filters: resolved, combinationKey: hash, ...spatialArgs },
            ctrl.signal,
          )
            .then((res) => {
              if (ctrl.signal.aborted) return;
              useFilterCombinationStore.getState().setEntry(hash, {
                viewName: res.viewName,
                expiresAt: res.expiresAt,
                materializing: false,
                materializeVersion: 0,
                refCount: useFilterCombinationStore.getState().registry[hash]?.refCount ?? 0,
                dashboardId,
                sourceType: "table",
                sourceId: tableId!,
              });
            })
            .catch((err) => {
              if ((err as Error)?.name === "AbortError") return;
              if (ctrl.signal.aborted) return;
              // Clear the placeholder so a retry can re-fire
              useFilterCombinationStore.getState().clearEntry(hash);
              // quick-261009-jg6: dvs reading this combination must not sit in `pending` forever —
              // surface the existing `error` status. failedHashesRef stops the re-tick loop.
              const failedDvIds = dvIdsByHash.get(hash);
              if (failedDvIds && failedDvIds.length > 0) {
                failedHashesRef.current.add(hash);
                const msg = (err as Error)?.message ?? "Filter view materialize failed";
                for (const failedDvId of failedDvIds) {
                  useDynamicViewStore.getState().setError(failedDvId, msg);
                }
              }
            });
        } else {
          // ── Phase 94: dv path ──────────────────────────────────────────
          // NO spatial args — dv path is column-only (server enforces 400 on spatial + dvId).
          // 139 D-23: an AI view (negative id) is built server-side from its own nonce/gen; without its session
          // row we cannot name it, so leave the entry alone (no request, nothing marked).
          let aiArgs: { aiNonce?: string; aiGen?: number } = {};
          if (dvId! < 0) {
            const aiRow = dynamicViewsRef.current.find((d) => d.id === dvId);
            if (!aiRow?.ai) continue;
            aiArgs = { aiNonce: aiRow.ai.nonce, aiGen: aiRow.ai.gen };
          }
          // Pitfall 6: markMaterializing SYNCHRONOUSLY before any await.
          storeActions.markMaterializing(hash, dashboardId, "dv", dvId!);

          controllersRef.current.get(hash)?.abort();
          const ctrl = new AbortController();
          controllersRef.current.set(hash, ctrl);

          materializeFilter(
            { dashboardId, dynamicViewId: dvId!, filters: resolved, combinationKey: hash, ...aiArgs },
            ctrl.signal,
          )
            .then((res) => {
              if (ctrl.signal.aborted) return;
              useFilterCombinationStore.getState().setEntry(hash, {
                viewName: res.viewName,
                expiresAt: res.expiresAt,
                materializing: false,
                materializeVersion: 0,
                refCount: useFilterCombinationStore.getState().registry[hash]?.refCount ?? 0,
                dashboardId,
                sourceType: "dv",
                sourceId: dvId!,
              });
            })
            .catch((err) => {
              if ((err as Error)?.name === "AbortError") return;
              if (ctrl.signal.aborted) return;
              useFilterCombinationStore.getState().clearEntry(hash);
            });
        }
      }

      // ----------------------------------------------------------------
      // STEP E — Sync vizToHash + ref-counts
      // The authoritative bind step: update each viz's hash binding and
      // adjust ref-counts for hash changes. Also handle widgets that left
      // the dashboard (not present in this tick's widget set).
      // ----------------------------------------------------------------
      const prevVizToHash = useFilterCombinationStore.getState().vizToHash;

      // Build set of vizKeys present in this tick's widget + layer set
      const currentVizKeys = new Set<string>();
      for (const w of widgets) {
        currentVizKeys.add(`w:${w.id}`);
      }
      // quick-261009-jg6: dv source bindings
      for (const dv of dynamicViews) {
        currentVizKeys.add(`dv:${dv.id}`);
      }
      // Phase 94: include ALL layers (table-bound AND dv-bound) so dv-bound `l:<id>` keys are
      // tracked for release-on-removal. Previously dv-bound layers were skipped here.
      for (const layer of layers) {
        currentVizKeys.add(`l:${layer.id}`);
        // Phase 167: a boundaries layer's points-source binding.
        if (layer.dynamic_view_id == null) {
          const lc = layer.config as Partial<MapWidgetConfig>;
          if (isBoundaryLayer(lc) && boundaryHasPoints(lc.boundary)) currentVizKeys.add(boundaryPointsVizKey(layer.id));
        }
      }

      // Handle widgets/layers that LEFT the dashboard (in store but not in this tick's set)
      for (const vizKey of Object.keys(prevVizToHash)) {
        if (!vizKey.startsWith("w:") && !vizKey.startsWith("l:") && !vizKey.startsWith("dv:") && !vizKey.startsWith("bp:")) continue;
        if (currentVizKeys.has(vizKey)) continue;
        // Widget removed from dashboard
        const oldHash = prevVizToHash[vizKey];
        if (oldHash && !oldHash.endsWith(`:${NOFILTER_SENTINEL}`)) {
          // Capture viewName BEFORE release (entry may be gone after DROP-at-0)
          const oldEntry = useFilterCombinationStore.getState().registry[oldHash];
          const oldViewName = oldEntry?.viewName;
          useFilterCombinationStore.getState().release(oldHash);
          // Check if DROP-at-0 occurred
          if (!useFilterCombinationStore.getState().registry[oldHash]) {
            if (oldViewName) {
              dropCombinationView({ dashboardId, viewName: oldViewName }).catch(() => {});
            }
          }
        }
        useFilterCombinationStore.getState().setVizHash(vizKey, undefined);
      }

      // Process each widget's new hash binding
      for (const [vizKey, newHash] of vizKeyToHash) {
        const oldHash = prevVizToHash[vizKey];

        if (oldHash === newHash) {
          // No change — nothing to do
          continue;
        }

        // Hash changed: release old, acquire new
        if (oldHash && !oldHash.endsWith(`:${NOFILTER_SENTINEL}`)) {
          // Capture viewName BEFORE release (entry may be gone after DROP-at-0)
          const oldEntry = useFilterCombinationStore.getState().registry[oldHash];
          const oldViewName = oldEntry?.viewName;
          useFilterCombinationStore.getState().release(oldHash);
          // Check if DROP-at-0 occurred (Pitfall 3)
          if (!useFilterCombinationStore.getState().registry[oldHash]) {
            if (oldViewName) {
              dropCombinationView({ dashboardId, viewName: oldViewName }).catch(() => {});
            }
          }
        }

        if (newHash && !newHash.endsWith(`:${NOFILTER_SENTINEL}`)) {
          useFilterCombinationStore.getState().acquire(newHash);
        }

        useFilterCombinationStore.getState().setVizHash(vizKey, newHash);
      }

      // Handle vizKeys that were previously set but are no longer in vizKeyToHash
      // (e.g., widget became dv-bound or non-trigger this tick, or layer became dv-bound)
      for (const vizKey of Object.keys(prevVizToHash)) {
        if (!vizKey.startsWith("w:") && !vizKey.startsWith("l:") && !vizKey.startsWith("dv:") && !vizKey.startsWith("bp:")) continue;
        if (!currentVizKeys.has(vizKey)) continue; // already handled above
        if (vizKeyToHash.has(vizKey)) continue;    // handled in the loop above

        // Widget is still on dashboard but no longer mapped (e.g. became non-trigger)
        const oldHash = prevVizToHash[vizKey];
        if (oldHash && !oldHash.endsWith(`:${NOFILTER_SENTINEL}`)) {
          const oldEntry = useFilterCombinationStore.getState().registry[oldHash];
          const oldViewName = oldEntry?.viewName;
          useFilterCombinationStore.getState().release(oldHash);
          if (!useFilterCombinationStore.getState().registry[oldHash]) {
            if (oldViewName) {
              dropCombinationView({ dashboardId, viewName: oldViewName }).catch(() => {});
            }
          }
        }
        useFilterCombinationStore.getState().setVizHash(vizKey, undefined);
      }

      // Phase 174 (TPLAY-V26-04): this tick's materializations are all marked — publish the version.
      useFilterCombinationStore.getState().markOrchestrated(filterState.filterVersion);
    }, 300);

    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filterVersion, spatialFilterVersion, dynamicViewVersion, dashboardId, widgetsKey, layersKey, dvWidgetsKey, dvLayersKey, dvSourcesKey, ceiling]);
}
