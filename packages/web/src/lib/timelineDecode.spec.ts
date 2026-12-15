/**
 * UAT 2026-12-15: Kinetica returns `timestamp` columns (DATE_TRUNC buckets on a timestamp column)
 * as epoch milliseconds, so the timeline showed raw numbers on its axis and a drag committed
 * "between undefined NaN". Buckets must come out as "YYYY-MM-DD HH:MM:SS" (UTC), like datetime.
 */
import { describe, it, expect } from "vitest";
import { decodeSqlResponse } from "./timelineDecode";

describe("decodeSqlResponse", () => {
  it("TSD-1: timestamp-typed numbers become 'YYYY-MM-DD HH:MM:SS' UTC; other columns untouched", () => {
    const rows = decodeSqlResponse({
      column_headers: ["bucket", "value"],
      column_datatypes: ["timestamp", "long"],
      column_1: [1230768000000, 1246406400000],
      column_2: [31273, 15341],
    });
    expect(rows).toEqual([
      { bucket: "2009-01-01 00:00:00", value: 31273 },
      { bucket: "2009-07-01 00:00:00", value: 15341 },
    ]);
  });

  it("TSD-2: datetime strings, nulls and responses without datatypes pass through unchanged", () => {
    expect(
      decodeSqlResponse({
        column_headers: ["bucket", "value"],
        column_datatypes: ["datetime", "long"],
        column_1: ["2024-01-01 00:00:00", null],
        column_2: [1, 2],
      }),
    ).toEqual([
      { bucket: "2024-01-01 00:00:00", value: 1 },
      { bucket: null, value: 2 },
    ]);
    expect(decodeSqlResponse({ column_headers: ["bucket"], column_1: [5] })).toEqual([{ bucket: 5 }]);
    expect(decodeSqlResponse({ column_headers: ["b"], column_datatypes: ["timestamp"], column_1: [null] })).toEqual([{ b: null }]);
  });

  it("TSD-3: empty / malformed payloads give no rows", () => {
    expect(decodeSqlResponse(null)).toEqual([]);
    expect(decodeSqlResponse({})).toEqual([]);
  });
});

describe("TimelineRenderer uses the shared decoder", () => {
  it("TSD-4: no local decodeSqlResponse left in TimelineRenderer; it imports lib/timelineDecode", async () => {
    const { readFileSync } = await import("fs");
    const { resolve } = await import("path");
    const src = readFileSync(resolve(__dirname, "../components/charts/TimelineRenderer.tsx"), "utf-8");
    expect(src).not.toMatch(/function decodeSqlResponse/);
    expect(src).toMatch(/from "\.\.\/\.\.\/lib\/timelineDecode"/);
  });
});
