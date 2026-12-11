// Phase 165: does a records widget offer GeoJSON export? Same shared rule the server uses to write it.
// No target here: the server only receives a spatialTarget alongside spatial filters, so offering
// GeoJSON from the target-free rule guarantees the server resolves a source too.
import { geoJsonSource, type GeoJsonSource } from "@kinetica-bi/shared";
import type { TableDto } from "../api/client";

export function recordsGeoJsonSource(config: Record<string, unknown>, tables: readonly TableDto[]): GeoJsonSource | null {
  if (typeof config.dynamicViewId === "number") return null; // dv-bound: server exports the dv, no registered schema
  const tableId = config.tableId;
  if (typeof tableId !== "number") return null;
  const table = tables.find((t) => t.id === tableId);
  return table ? geoJsonSource(table.columns ?? {}) : null;
}
