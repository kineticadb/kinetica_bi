// 154: storage facts (shard key columns, replicated flag, row count) from a decoded /show/table body.
// Pure and fail-open (null on any unexpected shape, never throws); mirrors showTableTypes.ts.
// The real response shape is confirmed by the live probe (154-02 Task 3).

export type TableStorage = { shardKeys: string[]; replicated: boolean; rowCount: number | null };

export function parseTableStorage(body: unknown, tableName: string): TableStorage | null {
  try {
    if (!body || typeof body !== "object") return null;
    const resp = body as { table_names?: unknown; properties?: unknown; table_descriptions?: unknown; sizes?: unknown };
    const props = resp.properties;
    if (!Array.isArray(props) || props.length === 0) return null;

    let idx = 0;
    if (Array.isArray(resp.table_names)) {
      if (resp.table_names.length === 0) return null;
      const found = resp.table_names.findIndex((n) => n === tableName);
      if (found >= 0) idx = found;
    }

    const colProps = props[idx];
    if (!colProps || typeof colProps !== "object" || Array.isArray(colProps)) return null;

    const withMarker = (marker: string): string[] => {
      const out: string[] = [];
      for (const [col, list] of Object.entries(colProps as Record<string, unknown>)) {
        if (Array.isArray(list) && list.some((p) => String(p).toLowerCase() === marker)) out.push(col);
      }
      return out;
    };
    let shardKeys = withMarker("shard_key");
    if (shardKeys.length === 0) shardKeys = withMarker("primary_key");

    const desc = Array.isArray(resp.table_descriptions) ? resp.table_descriptions[idx] : undefined;
    const replicated = Array.isArray(desc) && desc.some((d) => typeof d === "string" && d.toUpperCase() === "REPLICATED");

    const size = Array.isArray(resp.sizes) ? resp.sizes[idx] : undefined;
    const rowCount = typeof size === "number" && Number.isFinite(size) && size >= 0 ? size : null;

    return { shardKeys, replicated, rowCount };
  } catch {
    return null;
  }
}
