/**
 * Unlink warning (todo 2026-12-09): map layers that draw from a table. Removing the table from the
 * dashboard keeps those layers but they silently stop drawing, so the Remove confirm names them first.
 * Dynamic-view layers are skipped: they draw from their view, not the linked table.
 */
import type { DashboardLayerDto, TableDto } from "../api/client";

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

/** "Used by 2 map layers: A, B. They will stop drawing." — null when no layer uses the table. */
export function tableRemovalWarning(names: readonly string[]): string | null {
  if (names.length === 0) return null;
  const one = names.length === 1;
  return `Used by ${names.length} map ${one ? "layer" : "layers"}: ${names.join(", ")}. ${one ? "It" : "They"} will stop drawing.`;
}
