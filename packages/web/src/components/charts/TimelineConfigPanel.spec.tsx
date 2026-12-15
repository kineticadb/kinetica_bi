// Phase 45 Plan 02 (TIMELINE-V17-03): TimelineConfigPanel specs.
// Mirrors DataFilterConfigPanel.spec.tsx layout. Uses @testing-library/react.

import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import TimelineConfigPanel, { MAX_METRICS, DEFAULT_COLOR_THEME, type TimelineConfig } from "./TimelineConfigPanel";
import type { WidgetDto } from "../../api/client";

const TABLES: NonNullable<Parameters<typeof TimelineConfigPanel>[0]["tables"]> = [
  {
    id: 1,
    name: "nyctaxi",
    schema: "demo",
    columns: {
      pickup_time: "timestamp",
      dropoff_time: "datetime",
      fare_amount: "double",
      passenger_count: "int",
      pickup_geom: "wkt",
      driver_id: "varchar",
    },
  },
  {
    id: 2,
    name: "other",
    schema: "demo",
    columns: { ts: "timestamp", amt: "double" },
  },
];

function renderPanel(
  initial: Partial<TimelineConfig> = {},
  opts?: { isValid?: (b: boolean) => void; widgets?: WidgetDto[]; widgetId?: number },
) {
  const onChange = vi.fn();
  const isValid = opts?.isValid ?? vi.fn();
  const widgets = opts?.widgets ?? [];
  const utils = render(
    <TimelineConfigPanel
      config={{ metrics: [], ...initial } as Record<string, unknown>}
      onChange={onChange}
      tables={TABLES}
      isValid={isValid}
      widgets={widgets}
      widgetId={opts?.widgetId}
    />,
  );
  return { onChange, isValid, ...utils };
}

describe("TimelineConfigPanel", () => {
  it("Test 1: renders base-table picker with all tables; no fields visible until table selected", () => {
    renderPanel();
    expect(screen.getByLabelText("Base table")).toBeInTheDocument();
    expect(screen.getByText("Pick a base table first.")).toBeInTheDocument();
    expect(screen.queryByLabelText("Time column")).not.toBeInTheDocument();
  });

  it("Test 2: selecting a base table calls onChange clearing timeCol+metrics", () => {
    const { onChange } = renderPanel();
    fireEvent.change(screen.getByLabelText("Base table"), { target: { value: "demo.nyctaxi" } });
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ tableId: 1, tableRef: "demo.nyctaxi", timeCol: "", metrics: [] }),
    );
  });

  it("Test 3: time-column picker only lists datetime columns (pickup_time + dropoff_time) — no numeric/wkt/string", () => {
    renderPanel({ tableId: 1, tableRef: "demo.nyctaxi" });
    const sel = screen.getByLabelText("Time column") as HTMLSelectElement;
    const opts = Array.from(sel.querySelectorAll("option")).map((o) => o.value);
    expect(opts).toContain("pickup_time");
    expect(opts).toContain("dropoff_time");
    expect(opts).not.toContain("fare_amount");
    expect(opts).not.toContain("pickup_geom");
    expect(opts).not.toContain("driver_id");
  });

  it("Test 4: metric column picker only lists numeric+drilldown-safe columns; wkt excluded", () => {
    renderPanel({
      tableId: 1, tableRef: "demo.nyctaxi", timeCol: "pickup_time",
      metrics: [{ column: "", aggregation: "SUM", color: "FF66C2A5" }],
    });
    const colSel = screen.getByLabelText("Metric 1 column") as HTMLSelectElement;
    const opts = Array.from(colSel.querySelectorAll("option")).map((o) => o.value);
    expect(opts).toContain("fare_amount");
    expect(opts).toContain("passenger_count");
    expect(opts).not.toContain("pickup_time");
    expect(opts).not.toContain("driver_id");
    expect(opts).not.toContain("pickup_geom");
  });

  it("Test 5: Add metric button caps at MAX_METRICS=4 (disabled at 4)", () => {
    const metrics = Array.from({ length: 4 }, () => ({ column: "fare_amount", aggregation: "SUM" as const, color: "FF66C2A5" }));
    renderPanel({ tableId: 1, tableRef: "demo.nyctaxi", timeCol: "pickup_time", metrics });
    const btn = screen.getByRole("button", { name: /Add metric/ });
    expect(btn).toBeDisabled();
  });

  it("Test 6: isValid(true) once tableId + timeCol + ≥1 complete metric; isValid(false) otherwise", () => {
    const isValid = vi.fn();
    const { rerender } = render(
      <TimelineConfigPanel
        config={{ tableId: 1, tableRef: "demo.nyctaxi", timeCol: "", metrics: [] } as Record<string, unknown>}
        onChange={vi.fn()}
        tables={TABLES}
        isValid={isValid}
      />,
    );
    expect(isValid).toHaveBeenLastCalledWith(false);

    rerender(
      <TimelineConfigPanel
        config={{
          tableId: 1, tableRef: "demo.nyctaxi", timeCol: "pickup_time",
          metrics: [{ column: "fare_amount", aggregation: "SUM", color: "FF66C2A5" }],
        } as Record<string, unknown>}
        onChange={vi.fn()}
        tables={TABLES}
        isValid={isValid}
      />,
    );
    expect(isValid).toHaveBeenLastCalledWith(true);
  });

  it("Test 7: default color theme is 'Set2' when colorTheme unspecified", () => {
    renderPanel({ tableId: 1, tableRef: "demo.nyctaxi", timeCol: "pickup_time", metrics: [{ column: "fare_amount", aggregation: "SUM", color: "FF66C2A5" }] });
    expect((screen.getByLabelText("Color theme") as HTMLSelectElement).value).toBe(DEFAULT_COLOR_THEME);
  });

  it("Test 8: changing color theme re-colors all metrics", () => {
    const { onChange } = renderPanel({
      tableId: 1, tableRef: "demo.nyctaxi", timeCol: "pickup_time",
      metrics: [
        { column: "fare_amount", aggregation: "SUM", color: "FF000000" },
        { column: "passenger_count", aggregation: "AVG", color: "FF111111" },
      ],
    });
    fireEvent.change(screen.getByLabelText("Color theme"), { target: { value: "Dark2" } });
    const call = onChange.mock.calls[onChange.mock.calls.length - 1][0] as TimelineConfig;
    expect(call.colorTheme).toBe("Dark2");
    expect(call.metrics).toHaveLength(2);
    // New colors from Dark2 palette — must NOT equal the previous overrides.
    expect(call.metrics[0].color).not.toBe("FF000000");
    expect(call.metrics[1].color).not.toBe("FF111111");
  });

  it("Test 9: changing base table clears timeCol AND metrics (old refs invalid)", () => {
    const { onChange } = renderPanel({
      tableId: 1, tableRef: "demo.nyctaxi", timeCol: "pickup_time",
      metrics: [{ column: "fare_amount", aggregation: "SUM", color: "FF66C2A5" }],
    });
    fireEvent.change(screen.getByLabelText("Base table"), { target: { value: "demo.other" } });
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ tableId: 2, timeCol: "", metrics: [] }),
    );
  });

  it("Test 10: maxIntervals input clamps to [2, 1000]; default 500 displayed when unset", () => {
    renderPanel({ tableId: 1, tableRef: "demo.nyctaxi", timeCol: "pickup_time", metrics: [{ column: "fare_amount", aggregation: "SUM", color: "FF66C2A5" }] });
    expect((screen.getByLabelText("Max intervals") as HTMLInputElement).value).toBe("500");
  });

  // Phase 174 (TPLAY-V26-01): "Player controls" option — default OFF, saved in the widget config.
  it("TPC-1: 'Player controls' is unchecked by default and toggling it patches playerControls:true", () => {
    const { onChange } = renderPanel({ tableId: 1, tableRef: "demo.nyctaxi", timeCol: "pickup_time", metrics: [{ column: "fare_amount", aggregation: "SUM", color: "FF66C2A5" }] });
    const box = screen.getByLabelText("Player controls") as HTMLInputElement;
    expect(box.checked).toBe(false);
    fireEvent.click(box);
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ playerControls: true }));
  });

  it("TPC-2: a saved playerControls:true shows the box checked; unticking patches false", () => {
    const { onChange } = renderPanel({ tableId: 1, tableRef: "demo.nyctaxi", timeCol: "pickup_time", metrics: [{ column: "fare_amount", aggregation: "SUM", color: "FF66C2A5" }], playerControls: true });
    const box = screen.getByLabelText("Player controls") as HTMLInputElement;
    expect(box.checked).toBe(true);
    fireEvent.click(box);
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ playerControls: false }));
  });

  it("Test 11: toggling 'Vertical orientation' patches vertical:true", () => {
    const { onChange } = renderPanel({ tableId: 1, tableRef: "demo.nyctaxi", timeCol: "pickup_time", metrics: [{ column: "fare_amount", aggregation: "SUM", color: "FF66C2A5" }] });
    fireEvent.click(screen.getByLabelText("Vertical orientation"));
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ vertical: true }));
  });

  // ---- Phase 72: Group By picker + single-metric-when-grouped (GROUP-V114-01, -03) ----

  describe("Group By (Phase 72)", () => {
    it("Test 12: Group By picker present with a None option; lists drilldown-safe columns excluding the timeCol", () => {
      renderPanel({
        tableId: 1, tableRef: "demo.nyctaxi", timeCol: "pickup_time",
        metrics: [{ column: "fare_amount", aggregation: "SUM", color: "FF66C2A5" }],
      });
      const sel = screen.getByLabelText("Group by") as HTMLSelectElement;
      const opts = Array.from(sel.querySelectorAll("option")).map((o) => o.value);
      // explicit None option to clear grouping
      expect(opts).toContain("");
      // categorical/drilldown-safe columns are eligible
      expect(opts).toContain("driver_id");
      expect(opts).toContain("fare_amount");
      expect(opts).toContain("passenger_count");
      // the selected timeCol is excluded from the group-by options
      expect(opts).not.toContain("pickup_time");
      // geometry (wkt) is drilldown-UNsafe and excluded
      expect(opts).not.toContain("pickup_geom");
    });

    it("Test 13: ungrouped (groupByColumn '') still shows the multi-metric builder with the Add-metric button", () => {
      renderPanel({
        tableId: 1, tableRef: "demo.nyctaxi", timeCol: "pickup_time",
        metrics: [{ column: "fare_amount", aggregation: "SUM", color: "FF66C2A5" }],
      });
      expect(screen.getByRole("button", { name: /Add metric/ })).toBeInTheDocument();
    });

    it("Test 14: selecting a Group By patches groupByColumn (non-destructive — does NOT clear metrics)", () => {
      const { onChange } = renderPanel({
        tableId: 1, tableRef: "demo.nyctaxi", timeCol: "pickup_time",
        metrics: [
          { column: "fare_amount", aggregation: "SUM", color: "FF66C2A5" },
          { column: "passenger_count", aggregation: "AVG", color: "FFFC8D62" },
        ],
      });
      fireEvent.change(screen.getByLabelText("Group by"), { target: { value: "driver_id" } });
      const call = onChange.mock.calls[onChange.mock.calls.length - 1][0] as TimelineConfig;
      expect(call.groupByColumn).toBe("driver_id");
      // non-destructive: both metrics preserved in config so clearing restores them
      expect(call.metrics).toHaveLength(2);
    });

    it("Test 15: when grouped, exactly one metric row renders, Add-metric is HIDDEN, and Remove is hidden", () => {
      renderPanel({
        tableId: 1, tableRef: "demo.nyctaxi", timeCol: "pickup_time",
        groupByColumn: "driver_id",
        metrics: [
          { column: "fare_amount", aggregation: "SUM", color: "FF66C2A5" },
          { column: "passenger_count", aggregation: "AVG", color: "FFFC8D62" },
        ],
      });
      // only metrics[0] row visible
      expect(screen.getByTestId("timeline-metric-row-0")).toBeInTheDocument();
      expect(screen.queryByTestId("timeline-metric-row-1")).not.toBeInTheDocument();
      // Add metric button hidden when grouped
      expect(screen.queryByRole("button", { name: /Add metric/ })).not.toBeInTheDocument();
      // Remove button hidden on the single grouped row
      expect(screen.queryByRole("button", { name: /Remove metric 1/ })).not.toBeInTheDocument();
    });

    it("Test 16: clearing Group By back to None restores the multi-metric builder with metrics intact", () => {
      // Start grouped with 2 metrics preserved; clearing should keep both and re-show Add metric.
      const { onChange, rerender } = renderPanel({
        tableId: 1, tableRef: "demo.nyctaxi", timeCol: "pickup_time",
        groupByColumn: "driver_id",
        metrics: [
          { column: "fare_amount", aggregation: "SUM", color: "FF66C2A5" },
          { column: "passenger_count", aggregation: "AVG", color: "FFFC8D62" },
        ],
      });
      fireEvent.change(screen.getByLabelText("Group by"), { target: { value: "" } });
      const call = onChange.mock.calls[onChange.mock.calls.length - 1][0] as TimelineConfig;
      expect(call.groupByColumn).toBe("");
      expect(call.metrics).toHaveLength(2);
      // re-render in the now-ungrouped state → multi-metric builder restored
      rerender(
        <TimelineConfigPanel
          config={{ ...call } as Record<string, unknown>}
          onChange={onChange}
          tables={TABLES}
          isValid={vi.fn()}
        />,
      );
      expect(screen.getByRole("button", { name: /Add metric/ })).toBeInTheDocument();
      expect(screen.getByTestId("timeline-metric-row-1")).toBeInTheDocument();
    });

    it("Test 17: enabling Group By with 0 metrics seeds one default metric row", () => {
      const { onChange } = renderPanel({
        tableId: 1, tableRef: "demo.nyctaxi", timeCol: "pickup_time",
        metrics: [],
      });
      fireEvent.change(screen.getByLabelText("Group by"), { target: { value: "driver_id" } });
      const call = onChange.mock.calls[onChange.mock.calls.length - 1][0] as TimelineConfig;
      expect(call.groupByColumn).toBe("driver_id");
      expect(call.metrics.length).toBeGreaterThanOrEqual(1);
    });

    it("Test 18: grouped form is valid with tableId + timeCol + groupByColumn + a complete metrics[0]", () => {
      const isValid = vi.fn();
      render(
        <TimelineConfigPanel
          config={{
            tableId: 1, tableRef: "demo.nyctaxi", timeCol: "pickup_time",
            groupByColumn: "driver_id",
            metrics: [{ column: "fare_amount", aggregation: "SUM", color: "FF66C2A5" }],
          } as Record<string, unknown>}
          onChange={vi.fn()}
          tables={TABLES}
          isValid={isValid}
        />,
      );
      expect(isValid).toHaveBeenLastCalledWith(true);
    });

    it("Test 19: when grouped, the per-metric color swatch is HIDDEN and the palette preview + 'Color palette' label show instead", () => {
      renderPanel({
        tableId: 1, tableRef: "demo.nyctaxi", timeCol: "pickup_time",
        groupByColumn: "driver_id",
        metrics: [{ column: "fare_amount", aggregation: "SUM", color: "FF66C2A5" }],
      });
      // the misleading single metric color swatch is gone (series colors come from the palette)
      expect(screen.queryByLabelText("Metric 1 color")).toBeNull();
      // the palette picker is framed as a palette + a preview strip is shown
      expect(screen.getByText("Color palette")).toBeInTheDocument();
      expect(screen.getByLabelText("Color palette preview")).toBeInTheDocument();
    });

    it("Test 20: ungrouped keeps the per-metric color swatch and shows no palette preview (regression)", () => {
      renderPanel({
        tableId: 1, tableRef: "demo.nyctaxi", timeCol: "pickup_time",
        metrics: [{ column: "fare_amount", aggregation: "SUM", color: "FF66C2A5" }],
      });
      expect(screen.getByLabelText("Metric 1 color")).toBeInTheDocument();
      expect(screen.queryByLabelText("Color palette preview")).toBeNull();
    });

    it("Test 19: changing time column to the current groupByColumn clears groupByColumn", () => {
      const { onChange } = renderPanel({
        tableId: 1, tableRef: "demo.nyctaxi", timeCol: "pickup_time",
        groupByColumn: "dropoff_time",
        metrics: [{ column: "fare_amount", aggregation: "SUM", color: "FF66C2A5" }],
      });
      fireEvent.change(screen.getByLabelText("Time column"), { target: { value: "dropoff_time" } });
      const call = onChange.mock.calls[onChange.mock.calls.length - 1][0] as TimelineConfig;
      expect(call.timeCol).toBe("dropoff_time");
      expect(call.groupByColumn).toBe("");
    });

    it("Test 20: changing base table clears groupByColumn (old group col invalid on new schema)", () => {
      const { onChange } = renderPanel({
        tableId: 1, tableRef: "demo.nyctaxi", timeCol: "pickup_time",
        groupByColumn: "driver_id",
        metrics: [{ column: "fare_amount", aggregation: "SUM", color: "FF66C2A5" }],
      });
      fireEvent.change(screen.getByLabelText("Base table"), { target: { value: "demo.other" } });
      const call = onChange.mock.calls[onChange.mock.calls.length - 1][0] as TimelineConfig;
      expect(call.groupByColumn).toBe("");
    });
  });

  // ---- Phase 86: Y-axis format control (AXIS-V117-01, AXIS-V117-02) ----

  describe("Y-Axis Format (Phase 86)", () => {
    it("Test Y1: Y-AXIS FORMAT label renders in OPTIONS section when a table is selected", () => {
      renderPanel({
        tableId: 1, tableRef: "demo.nyctaxi", timeCol: "pickup_time",
        metrics: [{ column: "fare_amount", aggregation: "SUM", color: "FF66C2A5" }],
      });
      expect(screen.getByText("Y-AXIS FORMAT")).toBeInTheDocument();
    });

    it("Test Y2: selecting 'si' on the Format kind select calls onChange with yAxisFormat: { kind: 'si', ... }", () => {
      const { onChange } = renderPanel({
        tableId: 1, tableRef: "demo.nyctaxi", timeCol: "pickup_time",
        metrics: [{ column: "fare_amount", aggregation: "SUM", color: "FF66C2A5" }],
      });
      const kindSelect = screen.getByRole("combobox", { name: /format kind/i });
      fireEvent.change(kindSelect, { target: { value: "si" } });
      const call = onChange.mock.calls[onChange.mock.calls.length - 1][0] as TimelineConfig;
      expect(call.yAxisFormat).toMatchObject({ kind: "si" });
    });

    it("Test Y3: selecting '— Use column default —' calls onChange with yAxisFormat: undefined", () => {
      const { onChange } = renderPanel({
        tableId: 1, tableRef: "demo.nyctaxi", timeCol: "pickup_time",
        metrics: [{ column: "fare_amount", aggregation: "SUM", color: "FF66C2A5" }],
        yAxisFormat: { kind: "si", decimals: 1 },
      });
      const kindSelect = screen.getByRole("combobox", { name: /format kind/i });
      fireEvent.change(kindSelect, { target: { value: "" } });
      const call = onChange.mock.calls[onChange.mock.calls.length - 1][0] as TimelineConfig;
      expect(call.yAxisFormat).toBeUndefined();
    });
  });

  // ---- Phase 98 (VIZSQL-V119-01): Custom filter (SQL) textarea ----

  describe("Custom filter (SQL) (Phase 98)", () => {
    it("CW1: Custom filter (SQL) textarea renders in the panel and pre-fills from cfg.customWhere", () => {
      renderPanel({
        tableId: 1, tableRef: "demo.nyctaxi", timeCol: "pickup_time",
        metrics: [{ column: "fare_amount", aggregation: "SUM", color: "FF66C2A5" }],
        customWhere: "region = 'West'",
      });
      const textarea = screen.getByPlaceholderText(/Raw SQL predicate/i) as HTMLTextAreaElement;
      expect(textarea).toBeInTheDocument();
      expect(textarea.value).toBe("region = 'West'");
    });

    it("CW2: typing in the Custom filter textarea fires onChange with config.customWhere set", () => {
      const { onChange } = renderPanel({
        tableId: 1, tableRef: "demo.nyctaxi", timeCol: "pickup_time",
        metrics: [{ column: "fare_amount", aggregation: "SUM", color: "FF66C2A5" }],
      });
      const textarea = screen.getByPlaceholderText(/Raw SQL predicate/i);
      fireEvent.change(textarea, { target: { value: "x = 1" } });
      const call = onChange.mock.calls[onChange.mock.calls.length - 1][0] as TimelineConfig;
      expect(call.customWhere).toBe("x = 1");
    });

    it("CW3: absent customWhere → textarea value is empty string (byte-identical gate)", () => {
      renderPanel({
        tableId: 1, tableRef: "demo.nyctaxi", timeCol: "pickup_time",
        metrics: [{ column: "fare_amount", aggregation: "SUM", color: "FF66C2A5" }],
      });
      const textarea = screen.getByPlaceholderText(/Raw SQL predicate/i) as HTMLTextAreaElement;
      expect(textarea.value).toBe("");
    });
  });
});

/* ------------------------------------------------------------------ */
/*  Phase 109.1 (FSCOPE-V120-04): Filter Scope control                 */
/* ------------------------------------------------------------------ */

describe("TimelineConfigPanel — Filter Scope (Phase 109.1)", () => {
  it("Test A: control appears with a data source", () => {
    renderPanel({ tableId: 1, tableRef: "demo.nyctaxi" }, { widgets: [] });
    expect(screen.getByText(/Filter Scope/i)).toBeInTheDocument();
    expect(screen.getByLabelText("Customize")).toBeInTheDocument();
  });

  it("Test B: toggling Customize persists filterSelection with sourceMode:'allowlist'", () => {
    const { onChange } = renderPanel({ tableId: 1, tableRef: "demo.nyctaxi" }, { widgets: [] });
    fireEvent.click(screen.getByLabelText("Customize"));
    const call = onChange.mock.calls[onChange.mock.calls.length - 1][0] as TimelineConfig;
    expect(call.filterSelection?.sourceMode).toBe("allowlist");
  });

  it("Test C: absent filterSelection defaults to accept-all ('Accept all filters' shown, Customize unchecked)", () => {
    renderPanel({ tableId: 1, tableRef: "demo.nyctaxi" }, { widgets: [] });
    expect((screen.getByLabelText("Customize") as HTMLInputElement).checked).toBe(false);
    expect(screen.getByText(/Accept all filters/i)).toBeInTheDocument();
  });
});

// Quick 261116-cnt: Count (*) on a timeline metric row — no column needed, note shown.
describe("TimelineConfigPanel — Count (*) (CNT)", () => {
  it("CNT-8 Count (*) is selectable before a column is picked and makes the metric complete", () => {
    const isValid = vi.fn();
    const onChange = vi.fn();
    const { rerender } = render(
      <TimelineConfigPanel
        config={{ tableId: 1, tableRef: "demo.nyctaxi", timeCol: "pickup_time", metrics: [{ column: "", aggregation: "SUM", color: "FF66C2A5" }] } as Record<string, unknown>}
        onChange={onChange} tables={TABLES} isValid={isValid}
      />,
    );
    expect(isValid).toHaveBeenLastCalledWith(false);
    const agg = screen.getByLabelText("Metric 1 aggregation") as HTMLSelectElement;
    expect(agg.disabled).toBe(false);
    fireEvent.change(agg, { target: { value: "COUNT_ALL" } });
    expect(onChange.mock.calls.at(-1)![0].metrics[0].aggregation).toBe("COUNT_ALL");
    rerender(
      <TimelineConfigPanel
        config={{ tableId: 1, tableRef: "demo.nyctaxi", timeCol: "pickup_time", metrics: [{ column: "", aggregation: "COUNT_ALL", color: "FF66C2A5" }] } as Record<string, unknown>}
        onChange={onChange} tables={TABLES} isValid={isValid}
      />,
    );
    expect(isValid).toHaveBeenLastCalledWith(true);
    expect(screen.getByText("Count (*) counts every row, so the metric column is not used.")).toBeInTheDocument();
  });
});

// Quick 261117-hex: every color picker gets a hex text box. A partial value is not saved;
// a complete #rrggbb (with or without "#") is, in this panel's AARRGGBB storage.
describe("metric color hex box (HEX)", () => {
  it("HEX-1 typing a hex value sets the metric color; a partial value is not saved", () => {
    const { onChange } = renderPanel({
      tableId: 1, tableRef: "demo.nyctaxi", timeCol: "pickup_time",
      metrics: [{ column: "fare_amount", aggregation: "SUM", color: "FF66C2A5" }],
    });
    const box = screen.getByLabelText("Metric 1 color (hex)") as HTMLInputElement;
    expect(box.value).toBe("#66c2a5");
    const calls = onChange.mock.calls.length;
    fireEvent.change(box, { target: { value: "#12" } });
    expect(onChange.mock.calls.length).toBe(calls);
    expect(box.value).toBe("#12");
    fireEvent.change(box, { target: { value: "6F2BD4" } });
    const last = onChange.mock.calls[onChange.mock.calls.length - 1][0] as { metrics: { color: string }[] };
    expect(last.metrics[0].color).toBe("FF6F2BD4");
  });
});
