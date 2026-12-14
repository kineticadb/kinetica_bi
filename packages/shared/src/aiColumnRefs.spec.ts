import { describe, it, expect } from "vitest";
import { AI_COLUMN_BINDING_KEYS, aiWidgetColumnRefs, aiLayerColumnRefs, planDvDependents } from "./aiColumnRefs";

describe("aiColumnRefs (139)", () => {
  it("REFS-1 widget refs dedupe in first-appearance order", () => {
    expect(
      aiWidgetColumnRefs({
        metric: "fare", metricColumn: "fare", groupByColumn: "vendor", groupByColumns: ["vendor", "zone"],
        columns: ["a", "b"], sortField: "a", aggregation: "sum", color: "blue",
      }),
    ).toEqual(["fare", "vendor", "zone", "a", "b"]);
  });
  it("REFS-2 comma-joined columns string", () => {
    expect(aiWidgetColumnRefs({ columns: "a, b ,c,," })).toEqual(["a", "b", "c"]);
  });
  it("REFS-3 layer refs", () => {
    expect(aiLayerColumnRefs({ latColumn: "lat", lonColumn: "lon", valueColumn: "fare", renderMode: "heatmap" })).toEqual(["lat", "lon", "fare"]);
    expect(aiLayerColumnRefs({ wktColumn: "g", wkbColumn: "h" })).toEqual(["g", "h"]);
  });
  it("REFS-4 planner repoints vs drops", () => {
    const plan = planDvDependents({
      baseColumns: ["vendor", "fare", "lat", "lon"],
      widgets: [
        { id: 42, type: "bar", refs: ["vendor", "fare"] },
        { id: 43, type: "bar", refs: ["trips"] },
        { id: 44, type: "calendar", refs: ["vendor"] },
        { id: -7, type: "records", refs: [] },
      ],
      layers: [{ id: 70, refs: ["lat", "lon"] }, { id: -9, refs: ["lat", "pickup_hour"] }],
    });
    expect(plan).toEqual({
      repoint: { widgetIds: [42, -7], layerIds: [70] },
      drop: { widgetIds: [43, 44], layerIds: [-9] },
    });
  });
  it("REFS-5 no dependents", () => {
    expect(planDvDependents({ widgets: [], layers: [], baseColumns: ["a"] })).toEqual({
      repoint: { widgetIds: [], layerIds: [] },
      drop: { widgetIds: [], layerIds: [] },
    });
  });
  it("REFS-TL-1 timeline refs: model-facing timeColumn and renderer timeCol + metrics columns", () => {
    expect(aiWidgetColumnRefs({ metric: "fare", aggregation: "sum", timeColumn: "pickup_datetime" })).toEqual(["fare", "pickup_datetime"]);
    expect(
      aiWidgetColumnRefs({ timeCol: "pickup_datetime", metrics: [{ column: "fare", aggregation: "SUM" }, { column: "tip", aggregation: "AVG" }, { column: "" }, 7] }),
    ).toEqual(["pickup_datetime", "fare", "tip"]);
  });
  it("REFS-TMM-1 Data Table extraMetrics columns count as refs (custom-metric entries carry none)", () => {
    expect(
      aiWidgetColumnRefs({
        metricColumn: "outages", groupByColumns: ["site"],
        extraMetrics: [{ column: "mttr", aggregation: "AVG" }, { metricId: 4 }, { column: "" }, "x", { column: "outages", aggregation: "MAX" }],
      }),
    ).toEqual(["outages", "site", "mttr"]);
  });
  it("REFS-6 binding key drift guard", () => {
    expect([...AI_COLUMN_BINDING_KEYS]).toEqual(["metric", "metricColumn", "groupByColumn", "groupByColumns"]);
  });
});

describe("aiLayerColumnRefs top-level cb/track (153)", () => {
  it("REFS153-1 class-break attr from cb_config (string or object), malformed ignored, no values", () => {
    const cb = { attr: "fare_amount", valsType: "numeric", breaks: [{ min: 13371337.25, max: 99999 }] };
    const cfg = { renderMode: "classbreak", latColumn: "lat", lonColumn: "lon" };
    expect(aiLayerColumnRefs(cfg, { cb_config: JSON.stringify(cb) })).toEqual(["lat", "lon", "fare_amount"]);
    expect(aiLayerColumnRefs(cfg, { cb_config: cb })).toEqual(["lat", "lon", "fare_amount"]);
    expect(aiLayerColumnRefs(cfg, { cb_config: "{not json" })).toEqual(["lat", "lon"]);
  });
  it("REFS153-2 track columns from track_config; one-arg calls unchanged", () => {
    const tr = { enabled: true, xCol: "X", yCol: "Y", trackIdAttr: "TRACKID", trackOrderAttr: "TIMESTAMP" };
    expect(aiLayerColumnRefs({ spatialMode: "track", latColumn: "", lonColumn: "" }, { track_config: JSON.stringify(tr) })).toEqual(["X", "Y", "TRACKID", "TIMESTAMP"]);
    expect(aiLayerColumnRefs({ latColumn: "lat", lonColumn: "lon" })).toEqual(["lat", "lon"]);
  });
});

describe("aiLayerColumnRefs nested h3 / boundary columns", () => {
  it("REFS-H3B-1 H3 value column and boundary key / label count; the points table's columns do not (another table)", () => {
    expect(aiLayerColumnRefs({ latColumn: "lat", lonColumn: "lon", renderMode: "h3", h3: { agg: "avg", valueColumn: "fare" } })).toEqual(["lat", "lon", "fare"]);
    expect(
      aiLayerColumnRefs({
        wktColumn: "WKT", renderMode: "boundary",
        boundary: { keyColumn: "GEOID", labelColumn: "NAME", points: { tableId: 1, lonColumn: "plon", latColumn: "plat", agg: "sum", valueColumn: "fare" } },
      }),
    ).toEqual(["WKT", "GEOID", "NAME"]);
    expect(aiLayerColumnRefs({ h3: "junk", boundary: ["x"] })).toEqual([]);
  });
});
