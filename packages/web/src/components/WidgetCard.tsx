import React, { useEffect, useRef, useState } from "react";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { faXmark, faGear, faClone } from "@fortawesome/free-solid-svg-icons";
import type { TableDto, WidgetDto, DashboardLayerDto } from "../api/client";
import { useFilterHighlightStore } from "../store/filterHighlightStore";
import { useAiSessionStore, selectShowsAiEditedPill } from "../store/aiSessionStore";
import { AI_HIGHLIGHT_MS } from "../lib/aiSession/constants";
import WidgetRenderer from "./charts/WidgetRenderer";
import { FilteringBadge } from "./FilteringBadge";
import { MapFilteringBadge } from "./MapFilteringBadge";
import { WidgetFilterBadge } from "./WidgetFilterBadge";
import { ownBandExcludedSourceId } from "../lib/timelinePlayer";
import type { FilterSelectionConfig } from "../types/filterSelection";
import { coalesceCalendarFilterSelection } from "../lib/coalesceCalendarFilterSelection";

/**
 * Phase 108 (FSCOPE-V120-02/03): extracted from the inline `.widget-card` JSX previously in
 * DashboardsPage.tsx's `widgets.map` body. Inner content (header, badges, actions, body/
 * WidgetRenderer) moves VERBATIM to keep chart/map rendering byte-identical.
 *
 * Subscribes to `filterHighlightStore` with SCOPED BOOLEAN selectors
 * (`s => s.highlightedIds.has(widget.id)`) so ONLY cards whose highlight/flash state
 * actually flips re-render — avoids the re-render storm (research HIGH-risk item).
 * Wrapped in `React.memo` so a sibling card's re-render never touches this one, provided
 * the parent passes stable callback props.
 *
 * Flash-timer cleanup is deterministic: the effect below clears the PRIOR timer before
 * arming a new one and returns a cleanup that always clears on unmount (research HIGH-risk
 * item — dangling timers firing setState after unmount).
 *
 * react-grid-layout INTEGRATION NOTE: RGL's <ResponsiveGridLayout> clones each mapped child
 * with `ref`/`className`/`style` (grid positioning) and further wraps it with react-resizable
 * (adds resize-handle elements as `children`) and react-draggable (adds
 * onMouseDown/onMouseUp/onTouchEnd). WidgetCard MUST forward all of these onto its root DOM
 * node — via `React.forwardRef` + a `...rest` spread + rendering `{children}` — or the grid
 * silently loses positioning/drag/resize (the `.react-grid-item` class never applies).
 */

const FLASH_MS = 1000;

type WidgetCardOwnProps = {
  widget: WidgetDto;
  layers: DashboardLayerDto[]; // for the mapTableIds IIFE
  associatedTables: TableDto[]; // WidgetRenderer `tables`
  targetsByTable: Map<number, unknown>; // spatialCapable check
  canEdit: boolean;
  canConfigure: boolean;
  onConfigure: (w: WidgetDto) => void;
  onDuplicate: (w: WidgetDto) => void;
  onRemove: (id: number) => void;
  /** 150: dimmed ghost preview of a proposed (not applied) chart. */
  proposed?: boolean;
  // Phase 108-02 will pass this to register a ref-map entry for scroll-to-widget; optional
  // and unused here so this plan's extraction stays inert-when-empty.
  registerRef?: (id: number, el: HTMLDivElement | null) => void;
  // 141 UAT: read by react-grid-layout off the child element when the child has no layout item yet (so a new
  // child gets its real rect instead of a synthesized 1x1). Consumed here, never rendered to the DOM.
  "data-grid"?: { x: number; y: number; w: number; h: number; minW?: number; minH?: number; static?: boolean };
};

// Extend with the standard div attributes RGL/react-resizable/react-draggable inject
// (ref is handled separately via forwardRef, not part of this prop type).
type WidgetCardProps = WidgetCardOwnProps & Omit<React.HTMLAttributes<HTMLDivElement>, "onClick">;

function mergeRefs<T>(...refs: Array<React.Ref<T> | undefined>): React.RefCallback<T> {
  return (node: T) => {
    for (const ref of refs) {
      if (!ref) continue;
      if (typeof ref === "function") ref(node);
      else (ref as React.MutableRefObject<T | null>).current = node;
    }
  };
}

function WidgetCardImpl(
  {
    widget: w,
    layers,
    associatedTables,
    targetsByTable,
    canEdit,
    canConfigure,
    onConfigure,
    onDuplicate,
    onRemove,
    proposed,
    registerRef,
    "data-grid": _dataGrid,
    className,
    style,
    children,
    ...rest
  }: WidgetCardProps,
  forwardedRef: React.Ref<HTMLDivElement>
) {
  // Phase 16: for map widgets, derive the included layer tableIds so MapFilteringBadge
  // subscribes to ANY-of-N materializing semantics matching the MapChartRenderer's
  // includedLayers set. Mirrors the includedLayers useMemo at MapChartRenderer.tsx:159-171.
  const mapTableIds: number[] = (() => {
    if (w.type !== "map") return [];
    const cfg = (w.config ?? {}) as Record<string, unknown>;
    const ids = cfg.includedLayerIds as number[] | undefined;
    const filtered =
      ids === undefined || ids.length === 0 ? layers : layers.filter((l) => ids.includes(l.id));
    const visible = filtered.filter((l) => (l.config as { visible?: boolean }).visible !== false);
    return visible.map((l) => l.table_id);
  })();

  const cardRef = useRef<HTMLDivElement>(null);
  const isHighlighted = useFilterHighlightStore((s) => s.highlightedIds.has(w.id));
  const isFlashing = useFilterHighlightStore((s) => s.flashingIds.has(w.id));
  const flashNonce = useFilterHighlightStore((s) => s.flashNonce);
  const [flashOn, setFlashOn] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!isFlashing) {
      setFlashOn(false);
      return;
    }
    setFlashOn(false);
    // Force reflow so the keyframe restarts even on an identical class (nonce-driven re-fire).
    void cardRef.current?.offsetWidth;
    setFlashOn(true);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setFlashOn(false), FLASH_MS);
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [isFlashing, flashNonce]);

  useEffect(() => {
    registerRef?.(w.id, cardRef.current);
    return () => registerRef?.(w.id, null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [registerRef, w.id]);

  const aiEdited = useAiSessionStore((s) => selectShowsAiEditedPill(s, w.id));

  // 137 D-18: nonce-keyed accent outline for widgets changed by the latest AI answer (fades ~3 s).
  const aiNonce = useAiSessionStore((s) => (s.highlight.ids.includes(w.id) ? s.highlight.nonce : 0));
  const [aiChanged, setAiChanged] = useState(false);
  const aiTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (aiNonce === 0) {
      setAiChanged(false);
      return;
    }
    setAiChanged(false);
    void cardRef.current?.offsetWidth;
    setAiChanged(true);
    if (aiTimerRef.current) clearTimeout(aiTimerRef.current);
    aiTimerRef.current = setTimeout(() => setAiChanged(false), AI_HIGHLIGHT_MS);
    return () => {
      if (aiTimerRef.current) clearTimeout(aiTimerRef.current);
    };
  }, [aiNonce]);

  return (
    <div
      {...rest}
      ref={mergeRefs(cardRef, forwardedRef)}
      style={style}
      className={`widget-card${className ? ` ${className}` : ""}${isHighlighted ? " widget-card--highlighted" : ""}${flashOn ? " widget-card--flashing" : ""}${aiChanged ? " widget-card--ai-changed" : ""}${proposed ? " widget-card--proposed" : ""}`}
    >
      <div className="widget-header">
        <span className="widget-drag-handle widget-title">{w.title}</span>
        {/* Phase 136 D-05: minimal flag display; Phase 137 owns the final highlight/badge visuals. */}
        {proposed ? <span className="widget-filter-badge">Proposed</span> : w.id < 0 ? <span className="widget-filter-badge">AI added</span> : aiEdited ? <span className="widget-filter-badge">AI edited</span> : null}
        {w.type === "map" ? (
          <MapFilteringBadge tableIds={mapTableIds} />
        ) : (
          <>
            <FilteringBadge tableId={(w.config as Record<string, unknown> | undefined)?.tableId as number | undefined} />
            <WidgetFilterBadge
              widgetId={w.id}
              excludeSourceWidgetId={ownBandExcludedSourceId(w)}
              cfg={
                w.type === "calendar"
                  ? coalesceCalendarFilterSelection((w.config as Record<string, unknown> | undefined) ?? {})
                  : ((w.config as Record<string, unknown> | undefined)?.filterSelection as FilterSelectionConfig | undefined)
              }
              tableId={(w.config as Record<string, unknown> | undefined)?.tableId as number | undefined}
              dynamicViewId={(w.config as Record<string, unknown> | undefined)?.dynamicViewId as number | undefined}
              spatialCapable={(() => {
                const tid = (w.config as Record<string, unknown> | undefined)?.tableId as number | undefined;
                return tid !== undefined && targetsByTable.has(tid);
              })()}
            />
          </>
        )}
        <div className="widget-actions">
          {canConfigure && (
            <button className="widget-configure" onClick={() => onConfigure(w)} title="Configure">
              <FontAwesomeIcon icon={faGear} />
            </button>
          )}
          {canEdit && (
            <button
              className="widget-configure widget-duplicate"
              onClick={() => onDuplicate(w)}
              title="Duplicate"
              aria-label="Duplicate widget"
            >
              <FontAwesomeIcon icon={faClone} />
            </button>
          )}
          {canEdit && (
            <button className="widget-remove" onClick={() => onRemove(w.id)} title="Remove">
              <FontAwesomeIcon icon={faXmark} />
            </button>
          )}
        </div>
      </div>
      <div className="widget-body">
        <WidgetRenderer
          widget={w}
          tables={associatedTables}
          onConfigureWidget={canConfigure ? (target) => onConfigure(target) : undefined}
        />
      </div>
      {children}
    </div>
  );
}

const WidgetCardWithRef = React.forwardRef(WidgetCardImpl);

export const WidgetCard = React.memo(WidgetCardWithRef);
