/**
 * Unlink warning (todo 2026-12-09): map layers and widgets that read a table. Removing the table from
 * the dashboard keeps them but they silently stop working, so the Remove confirm names them first.
 * Dynamic-view layers / widgets are skipped: they read their view, not the linked table.
 */
import type { DashboardLayerDto, TableDto, WidgetDto } from "../api/client";

/** Display names (same rule as the Layers list: config.name, else "<schema.table> — <mode>"). */
export function layersUsingTable(layers: readonly DashboardLayerDto[], table: TableDto): string[] {
  const source = table.schema ? `${table.schema}.${table.name}` : table.name;
  return layers
    .filter((l) => l.dynamic_view_id == null && l.table_id === table.id)
    .map((l) => {
      const cfg = l.config as { name?: string; renderMode?: string };
      const custom = typeof cfg.name === "string" ? cfg.name.trim() : "";
      return custom || `${source} — ${cfg.renderMode ?? "raster"}`;
    });
}

/** Widget titles ("Untitled <type>" when blank) bound to the table via config.tableId. Maps draw through their layers. */
export function widgetsUsingTable(widgets: readonly WidgetDto[], table: TableDto): string[] {
  return widgets
    .filter((w) => w.type !== "map" && w.config?.dynamicViewId == null && w.config?.tableId === table.id)
    .map((w) => (typeof w.title === "string" ? w.title.trim() : "") || `Untitled ${w.type}`);
}

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * "Used by 2 map layers: A, B. They will stop drawing." / "Used by 1 widget: T. It will stop showing data." /
 * "Used by 1 widget (T) and 2 map layers (A, B). They will stop showing data." — null when nothing uses the table.
 */
export function tableRemovalWarning(layerNames: readonly string[], widgetNames: readonly string[] = []): string | null {
  const nl = layerNames.length;
  const nw = widgetNames.length;
  if (nl === 0 && nw === 0) return null;
  if (nw === 0) return `Used by ${count(nl, "map layer")}: ${layerNames.join(", ")}. ${nl === 1 ? "It" : "They"} will stop drawing.`;
  if (nl === 0) return `Used by ${count(nw, "widget")}: ${widgetNames.join(", ")}. ${nw === 1 ? "It" : "They"} will stop showing data.`;
  return `Used by ${count(nw, "widget")} (${widgetNames.join(", ")}) and ${count(nl, "map layer")} (${layerNames.join(", ")}). They will stop showing data.`;
}
