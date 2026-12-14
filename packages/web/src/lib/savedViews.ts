/**
 * Phase 168 (SVIEW-V25-02/03): saved map views — named centre + zoom bookmarks stored in the map
 * widget's config (`savedViews`), shared with everyone who opens the dashboard.
 *
 * `center` is in the map's projection (EPSG:3857), the same as `defaultView` — it is only ever
 * written from OpenLayers' own getCenter()/getZoom().
 */
export type SavedView = { id: string; name: string; center: [number, number]; zoom: number };

export const MAX_SAVED_VIEWS = 20;
export const MAX_VIEW_NAME = 60;

const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

function isSavedView(v: unknown): v is SavedView {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.id === "string" &&
    o.id !== "" &&
    typeof o.name === "string" &&
    o.name.trim() !== "" &&
    Array.isArray(o.center) &&
    o.center.length === 2 &&
    finite(o.center[0]) &&
    finite(o.center[1]) &&
    finite(o.zoom)
  );
}

/** The map's saved views; malformed entries are skipped. */
export function getSavedViews(config: { savedViews?: unknown }): SavedView[] {
  return Array.isArray(config.savedViews) ? config.savedViews.filter(isSavedView) : [];
}

/** Trimmed, single-spaced, at most MAX_VIEW_NAME characters; null when blank. */
export function cleanViewName(raw: string): string | null {
  const s = raw.trim().replace(/\s+/g, " ").slice(0, MAX_VIEW_NAME).trim();
  return s === "" ? null : s;
}

/** "View N": the first N from count + 1 that no view already uses. */
export function nextViewName(views: readonly SavedView[]): string {
  const taken = new Set(views.map((v) => v.name));
  let n = views.length + 1;
  while (taken.has(`View ${n}`)) n++;
  return `View ${n}`;
}

/** A new id that is unique enough for a per-map list. */
export function newViewId(): string {
  return `v${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/** Appends a view; null when the name is blank or the map already has MAX_SAVED_VIEWS. */
export function addView(
  views: readonly SavedView[],
  view: { id: string; name: string; center: [number, number]; zoom: number },
): SavedView[] | null {
  const name = cleanViewName(view.name);
  if (!name || views.length >= MAX_SAVED_VIEWS) return null;
  return [...views, { id: view.id, name, center: [view.center[0], view.center[1]], zoom: Math.round(view.zoom * 100) / 100 }];
}

export function renameView(views: readonly SavedView[], id: string, rawName: string): SavedView[] | null {
  const name = cleanViewName(rawName);
  if (!name) return null;
  return views.map((v) => (v.id === id ? { ...v, name } : v));
}

export function deleteView(views: readonly SavedView[], id: string): SavedView[] {
  return views.filter((v) => v.id !== id);
}
