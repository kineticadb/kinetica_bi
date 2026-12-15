/**
 * Decode Kinetica's /api/sql answer ({ column_headers, column_1, column_2, …, column_datatypes })
 * into rows for the timeline.
 *
 * Kinetica returns `timestamp` columns (e.g. DATE_TRUNC buckets of a timestamp column) as epoch
 * milliseconds. Those cells become "YYYY-MM-DD HH:MM:SS" in UTC, the same shape a `datetime`
 * column returns, so the axis formats them and a drag commits a BETWEEN Kinetica understands.
 */
const pad = (n: number) => String(n).padStart(2, "0");

function epochMsToDatetime(ms: number): string {
  const d = new Date(ms);
  return (
    `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
    `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`
  );
}

export function decodeSqlResponse(payload: unknown): Record<string, unknown>[] {
  if (!payload || typeof payload !== "object") return [];
  const p = payload as Record<string, unknown>;
  const headers = p.column_headers as string[] | undefined;
  if (!Array.isArray(headers)) return [];
  const types = Array.isArray(p.column_datatypes) ? (p.column_datatypes as unknown[]) : [];
  const cols: unknown[][] = headers.map((_, i) => (p[`column_${i + 1}`] as unknown[]) ?? []);
  const isTs = headers.map((_, i) => String(types[i] ?? "").toLowerCase() === "timestamp");
  const len = cols[0]?.length ?? 0;
  const rows: Record<string, unknown>[] = [];
  for (let i = 0; i < len; i++) {
    const row: Record<string, unknown> = {};
    headers.forEach((h, j) => {
      const v = cols[j][i];
      row[h] = isTs[j] && typeof v === "number" && Number.isFinite(v) ? epochMsToDatetime(v) : v;
    });
    rows.push(row);
  }
  return rows;
}
