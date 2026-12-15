import { describe, it, expect } from "vitest";
import { buildTimelineSql, groupedTimelineLimit } from "./buildTimelineSql";
import { INTERVAL_LADDER } from "./timelineBin";
import type { TimelineInterval, TimelineMetric } from "./timelineBin";
import { MAX_SERIES } from "./groupedSeries";

describe("buildTimelineSql", () => {
  // Helpers: look up real ladder entries (tests exercise the real ladder per plan spec)
  const hourEntry = INTERVAL_LADDER.find((i) => i.key === "hour")! as TimelineInterval;
  const thirtyMinEntry = INTERVAL_LADDER.find((i) => i.key === "30min")! as TimelineInterval;
  const dayEntry = INTERVAL_LADDER.find((i) => i.key === "day")! as TimelineInterval;
  const minuteEntry = INTERVAL_LADDER.find((i) => i.key === "minute")! as TimelineInterval;

  const baseMetric: TimelineMetric = {
    column: "fare_amount",
    aggregation: "SUM",
    color: "FF66C2A5",
  };

  // Test 1: Full DATE_TRUNC path — SUM + hour interval
  it("emits DATE_TRUNC bucket + SUM + GROUP BY bucket + ORDER BY + LIMIT", () => {
    const sql = buildTimelineSql({
      schema: "demo",
      table: "nyctaxi",
      timeCol: "pickup_time",
      metric: baseMetric,
      interval: hourEntry,
      maxIntervals: 200,
    });
    expect(sql).toBe(
      "SELECT DATE_TRUNC('hour', pickup_time) AS bucket, SUM(fare_amount) AS value FROM demo.nyctaxi WHERE pickup_time IS NOT NULL GROUP BY bucket ORDER BY bucket ASC LIMIT 200"
    );
  });

  // Test 2: COUNT_DISTINCT emits COUNT(DISTINCT col) not COUNT_DISTINCT(col)
  it("COUNT_DISTINCT aggregation emits COUNT(DISTINCT col) AS value", () => {
    const sql = buildTimelineSql({
      schema: "demo",
      table: "nyctaxi",
      timeCol: "pickup_time",
      metric: { column: "vendor_id", aggregation: "COUNT_DISTINCT", color: "FF4E79A7" },
      interval: hourEntry,
      maxIntervals: 200,
    });
    expect(sql).toContain("COUNT(DISTINCT vendor_id) AS value");
    // Must NOT use incorrect COUNT_DISTINCT syntax
    expect(sql).not.toContain("COUNT_DISTINCT(vendor_id)");
  });

  // Test 3a: COUNT with a real column name emits COUNT(col)
  it("COUNT aggregation with real column emits COUNT(col) AS value", () => {
    const sql = buildTimelineSql({
      schema: "demo",
      table: "nyctaxi",
      timeCol: "pickup_time",
      metric: { column: "trip_id", aggregation: "COUNT", color: "FF59A14F" },
      interval: dayEntry,
      maxIntervals: 100,
    });
    expect(sql).toContain("COUNT(trip_id) AS value");
  });

  // Test 3b: COUNT with "*" column emits COUNT(*) AS value
  it("COUNT aggregation with column='*' emits COUNT(*) AS value", () => {
    const sql = buildTimelineSql({
      schema: "demo",
      table: "nyctaxi",
      timeCol: "pickup_time",
      metric: { column: "*", aggregation: "COUNT", color: "FF59A14F" },
      interval: dayEntry,
      maxIntervals: 100,
    });
    expect(sql).toContain("COUNT(*) AS value");
  });

  // Test 4: FLOOR-epoch bucket for 30min interval
  it("30min interval emits TO_TIMESTAMP(FLOOR(EXTRACT(EPOCH FROM ...)) bucket", () => {
    const sql = buildTimelineSql({
      schema: "demo",
      table: "nyctaxi",
      timeCol: "pickup_time",
      metric: baseMetric,
      interval: thirtyMinEntry,
      maxIntervals: 200,
    });
    expect(sql).toBe(
      "SELECT TO_TIMESTAMP(FLOOR(EXTRACT(EPOCH FROM pickup_time) / 1800) * 1800) AS bucket, SUM(fare_amount) AS value FROM demo.nyctaxi WHERE pickup_time IS NOT NULL GROUP BY bucket ORDER BY bucket ASC LIMIT 200"
    );
  });

  // Test 5: Empty schema (DV-bound) → unprefixed FROM
  it("empty schema emits unprefixed FROM (DV-bound)", () => {
    const sql = buildTimelineSql({
      schema: "",
      table: "_kbi_dv_v1234",
      timeCol: "ts",
      metric: baseMetric,
      interval: hourEntry,
      maxIntervals: 200,
    });
    expect(sql).toContain("FROM _kbi_dv_v1234 ");
    expect(sql).not.toContain("FROM ._kbi_dv_v1234");
    expect(sql).not.toContain("FROM ."); // no leading-dot schema prefix
  });

  // Test 6: WHERE always includes timeCol IS NOT NULL
  it("WHERE clause always includes timeCol IS NOT NULL", () => {
    const sql = buildTimelineSql({
      schema: "demo",
      table: "nyctaxi",
      timeCol: "pickup_time",
      metric: baseMetric,
      interval: dayEntry,
      maxIntervals: 100,
    });
    expect(sql).toContain("WHERE pickup_time IS NOT NULL");
  });

  // Test 7: ORDER BY bucket ASC + LIMIT clause present in all output
  it("ORDER BY bucket ASC and LIMIT maxIntervals always present", () => {
    const sql = buildTimelineSql({
      schema: "demo",
      table: "trips",
      timeCol: "event_time",
      metric: { column: "distance", aggregation: "AVG", color: "FFED665D" },
      interval: minuteEntry,
      maxIntervals: 50,
    });
    expect(sql).toContain("ORDER BY bucket ASC");
    expect(sql).toContain("LIMIT 50");
  });

  // Test 8: GROUP BY uses the literal alias "bucket" (not the full DATE_TRUNC expression)
  it("GROUP BY uses alias 'bucket', not the full DATE_TRUNC expression", () => {
    const sql = buildTimelineSql({
      schema: "demo",
      table: "events",
      timeCol: "ts",
      metric: { column: "revenue", aggregation: "MAX", color: "FF76B7B2" },
      interval: dayEntry,
      maxIntervals: 200,
    });
    // Should use the alias, not repeat the full expression
    expect(sql).toContain("GROUP BY bucket");
    // Verify it's not repeating the DATE_TRUNC in GROUP BY
    expect(sql).not.toContain("GROUP BY DATE_TRUNC");
  });
});

describe("buildTimelineSql — grouped (Phase 72)", () => {
  const hourEntry = INTERVAL_LADDER.find((i) => i.key === "hour")! as TimelineInterval;
  const baseMetric: TimelineMetric = {
    column: "fare_amount",
    aggregation: "SUM",
    color: "FF66C2A5",
  };

  // Backward-compat: no group-by arg → byte-identical to the Test 1 baseline literal.
  it("no group-by arg → byte-identical to baseline", () => {
    const sql = buildTimelineSql({
      schema: "demo",
      table: "nyctaxi",
      timeCol: "pickup_time",
      metric: baseMetric,
      interval: hourEntry,
      maxIntervals: 200,
    });
    expect(sql).toBe(
      "SELECT DATE_TRUNC('hour', pickup_time) AS bucket, SUM(fare_amount) AS value FROM demo.nyctaxi WHERE pickup_time IS NOT NULL GROUP BY bucket ORDER BY bucket ASC LIMIT 200"
    );
  });

  it("groupByColumn emits series + GROUP BY bucket, series + IS NOT NULL", () => {
    const sql = buildTimelineSql({
      schema: "demo",
      table: "nyctaxi",
      timeCol: "pickup_time",
      metric: baseMetric,
      interval: hourEntry,
      maxIntervals: 200,
      groupByColumn: "vendor",
    });
    expect(sql).toContain("vendor AS series");
    expect(sql).toContain("GROUP BY bucket, series");
    expect(sql).toContain("AND vendor IS NOT NULL");
  });

  it("grouped LIMIT scales by MAX_SERIES", () => {
    const sql = buildTimelineSql({
      schema: "demo",
      table: "nyctaxi",
      timeCol: "pickup_time",
      metric: baseMetric,
      interval: hourEntry,
      maxIntervals: 200,
      groupByColumn: "vendor",
    });
    expect(sql).toContain(`LIMIT ${200 * MAX_SERIES}`);
  });

  it("seriesIn emits IN-filter with quoting and LIMIT scaled by list length", () => {
    const sql = buildTimelineSql({
      schema: "demo",
      table: "nyctaxi",
      timeCol: "pickup_time",
      metric: baseMetric,
      interval: hourEntry,
      maxIntervals: 200,
      groupByColumn: "vendor",
      seriesIn: ["A", "O'Brien"],
    });
    expect(sql).toContain("vendor IN ('A', 'O''Brien')");
    expect(sql).toContain(`LIMIT ${200 * 2}`);
  });
});

describe("buildTimelineSql — custom metrics branch (Phase 100-02)", () => {
  const hourEntry = INTERVAL_LADDER.find((i) => i.key === "hour")! as TimelineInterval;
  const baseMetric: TimelineMetric = {
    column: "fare_amount",
    aggregation: "SUM",
    color: "FF66C2A5",
  };

  // Byte-identical regression lock: absent metricId → EXACT same string as Test 1.
  it("absent metricId on metric → byte-identical to baseline (regression lock, criterion 4)", () => {
    const sql = buildTimelineSql({
      schema: "demo",
      table: "nyctaxi",
      timeCol: "pickup_time",
      metric: baseMetric, // no metricId
      interval: hourEntry,
      maxIntervals: 200,
      tableId: 42,
    });
    expect(sql).toBe(
      "SELECT DATE_TRUNC('hour', pickup_time) AS bucket, SUM(fare_amount) AS value FROM demo.nyctaxi WHERE pickup_time IS NOT NULL GROUP BY bucket ORDER BY bucket ASC LIMIT 200"
    );
  });

  it("custom metricId on metric + store seeded → ungrouped emits raw expression (no AGG wrapper)", async () => {
    const { useCustomMetricsStore } = await import("../store/customMetricsStore");
    useCustomMetricsStore.getState().setConfig(42, [
      {
        id: 7,
        table_id: 42,
        label: "ROAS",
        expression: "SUM(revenue)/SUM(cost)",
        format_spec: null,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ]);
    const sql = buildTimelineSql({
      schema: "demo",
      table: "nyctaxi",
      timeCol: "pickup_time",
      metric: { ...baseMetric, metricId: 7 },
      interval: hourEntry,
      maxIntervals: 200,
      tableId: 42,
    });
    expect(sql).toContain("SUM(revenue)/SUM(cost) AS value");
    expect(sql).not.toContain("SUM(SUM(");
    expect(sql).not.toContain("SUM()");
    expect(sql).not.toContain("SUM(fare_amount) AS value");
    useCustomMetricsStore.getState().reset();
  });

  it("custom metricId on metric + store seeded → grouped emits raw expression (no AGG wrapper)", async () => {
    const { useCustomMetricsStore } = await import("../store/customMetricsStore");
    useCustomMetricsStore.getState().setConfig(42, [
      {
        id: 7,
        table_id: 42,
        label: "ROAS",
        expression: "SUM(revenue)/SUM(cost)",
        format_spec: null,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ]);
    const sql = buildTimelineSql({
      schema: "demo",
      table: "nyctaxi",
      timeCol: "pickup_time",
      metric: { ...baseMetric, metricId: 7 },
      interval: hourEntry,
      maxIntervals: 200,
      groupByColumn: "vendor",
      tableId: 42,
    });
    expect(sql).toContain("SUM(revenue)/SUM(cost) AS value");
    expect(sql).not.toContain("SUM(SUM(");
    expect(sql).not.toContain("SUM(fare_amount) AS value");
    useCustomMetricsStore.getState().reset();
  });
});

describe("buildTimelineSql — customWhere (Phase 98-01)", () => {
  const hourEntry = INTERVAL_LADDER.find((i) => i.key === "hour")! as TimelineInterval;
  const baseMetric: TimelineMetric = {
    column: "fare_amount",
    aggregation: "SUM",
    color: "FF66C2A5",
  };

  // Byte-identical regression lock: omitting customWhere must yield EXACT same string as Test 1.
  it("absent customWhere → byte-identical to baseline (regression lock)", () => {
    const sql = buildTimelineSql({
      schema: "demo",
      table: "nyctaxi",
      timeCol: "pickup_time",
      metric: baseMetric,
      interval: hourEntry,
      maxIntervals: 200,
    });
    expect(sql).toBe(
      "SELECT DATE_TRUNC('hour', pickup_time) AS bucket, SUM(fare_amount) AS value FROM demo.nyctaxi WHERE pickup_time IS NOT NULL GROUP BY bucket ORDER BY bucket ASC LIMIT 200"
    );
  });

  it("ungrouped + non-empty customWhere → AND (...) appended after IS NOT NULL, before GROUP BY", () => {
    const sql = buildTimelineSql({
      schema: "demo",
      table: "nyctaxi",
      timeCol: "pickup_time",
      metric: baseMetric,
      interval: hourEntry,
      maxIntervals: 200,
      customWhere: "status = 'active'",
    });
    expect(sql).toBe(
      "SELECT DATE_TRUNC('hour', pickup_time) AS bucket, SUM(fare_amount) AS value FROM demo.nyctaxi WHERE pickup_time IS NOT NULL AND (status = 'active') GROUP BY bucket ORDER BY bucket ASC LIMIT 200"
    );
  });

  it("grouped + non-empty customWhere → AND (...) appended LAST before GROUP BY", () => {
    const sql = buildTimelineSql({
      schema: "demo",
      table: "nyctaxi",
      timeCol: "pickup_time",
      metric: baseMetric,
      interval: hourEntry,
      maxIntervals: 200,
      groupByColumn: "vendor",
      customWhere: "status = 'active'",
    });
    expect(sql).toContain("AND vendor IS NOT NULL AND (status = 'active') GROUP BY bucket, series");
  });
});

describe("buildTimelineSql — overflowProbe (Phase 127 D-16)", () => {
  const m: TimelineMetric = { column: "fare", aggregation: "SUM", color: "FF66C2A5" } as TimelineMetric;
  const iv = INTERVAL_LADDER[0] as TimelineInterval;
  const base = { schema: "demo", table: "t", timeCol: "ts", metric: m, interval: iv, maxIntervals: 100 };

  it("RLD16-tl-limit: groupedTimelineLimit scales by seriesIn or MAX_SERIES", () => {
    expect(groupedTimelineLimit({ maxIntervals: 100, seriesIn: ["a", "b"] })).toBe(200);
    expect(groupedTimelineLimit({ maxIntervals: 100 })).toBe(100 * MAX_SERIES);
  });

  it("RLD16-tl-probe: grouped overflowProbe adds one row; absent flag unchanged", () => {
    const g = { ...base, groupByColumn: "v", seriesIn: ["a", "b"] };
    expect(buildTimelineSql({ ...g, overflowProbe: true })).toMatch(/LIMIT 201$/);
    expect(buildTimelineSql(g)).toMatch(/LIMIT 200$/);
  });

  it("RLD16-tl-ungrouped-locked: ungrouped output ignores overflowProbe", () => {
    expect(buildTimelineSql({ ...base, overflowProbe: true })).toBe(buildTimelineSql(base));
  });
});

describe("buildTimelineSql — zoom time range (TPLAY-V26-07)", () => {
  const m: TimelineMetric = { column: "fare", aggregation: "SUM", color: "FF66C2A5" } as TimelineMetric;
  const iv = INTERVAL_LADDER.find((i) => i.key === "day")! as TimelineInterval;
  const base = { schema: "demo", table: "t", timeCol: "ts", metric: m, interval: iv, maxIntervals: 100 };
  const R = { start: "2024-01-01 00:00:00", endExclusive: "2024-04-01 00:00:00" };
  const PRED = " AND (ts >= '2024-01-01 00:00:00' AND ts < '2024-04-01 00:00:00')";

  it("TZ-S1: ungrouped — range predicate follows IS NOT NULL, before customWhere", () => {
    expect(buildTimelineSql({ ...base, timeRange: R, customWhere: "x = 1" })).toContain(
      `WHERE ts IS NOT NULL${PRED} AND (x = 1) GROUP BY bucket`,
    );
  });

  it("TZ-S2: grouped — range predicate combines with the IN allow-list and customWhere", () => {
    const sql = buildTimelineSql({ ...base, groupByColumn: "v", seriesIn: ["a"], timeRange: R, customWhere: "x = 1" });
    expect(sql).toContain(`WHERE ts IS NOT NULL AND v IS NOT NULL AND v IN ('a')${PRED} AND (x = 1) GROUP BY bucket, series`);
  });

  it("TZ-S3: no range → byte-identical to before", () => {
    expect(buildTimelineSql({ ...base, timeRange: undefined })).toBe(buildTimelineSql(base));
  });
});
