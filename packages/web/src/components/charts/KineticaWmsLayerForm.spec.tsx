/**
 * Phase 12: KineticaWmsLayerForm spec — 7 behaviour tests.
 *
 * Tests cover:
 *   1. Renders SPATIAL_MODE_LABELS strings
 *   2. Renders RENDER_MODE_LABELS strings
 *   3. Spatial mode radio click calls onChange with cleared stale columns
 *   4. renderMode="classbreak" shows cbColumn dropdown + cbBreakType radios + classbreak rows container
 *   5. isValid(false) when classbreaks.length < 2; isValid(true) when >= 2
 *   6. Pure-controlled — no auto-fire of onChange when columns change
 *   7. ZERO table-picker controls (table picker lives in LayersModal, not here)
 */

import { render, screen, fireEvent } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import KineticaWmsLayerForm from "./KineticaWmsLayerForm";

/* ------------------------------------------------------------------ */
/*  Module mocks                                                        */
/* ------------------------------------------------------------------ */

// Mutable so individual tests can simulate a real GetCapabilities response
// (which, on the deployed Kinetica, omits classbreak/contour from renderModes).
// Default null → allowedRenderModes falls back to ALL_RENDER_MODES.
let mockCapabilities: unknown = null;

vi.mock("../../store/wmsCapabilities", () => ({
  useWmsCapabilitiesStore: vi.fn((selector: (s: any) => any) =>
    selector({ capabilities: mockCapabilities })
  ),
}));

vi.mock("../../store/toast", () => ({
  useToastStore: {
    getState: vi.fn(() => ({ showToast: vi.fn() })),
  },
}));

vi.mock("../../lib/cardinalityProbe", () => ({
  probeCardinality: vi.fn().mockResolvedValue(5),
}));

/* ------------------------------------------------------------------ */
/*  Fixtures                                                            */
/* ------------------------------------------------------------------ */

const baseConfig: Record<string, unknown> = {
  spatialMode: "latlon",
  renderMode: "raster",
  pointSize: 5,
  pointColor: "3B82F6",
  pointOpacity: 100,
};

const baseColumns = [
  { name: "lat", type: "double" },
  { name: "lon", type: "double" },
  { name: "geom", type: "wkt" },
  { name: "vendor_id", type: "varchar" },
];

/* ------------------------------------------------------------------ */
/*  Tests                                                               */
/* ------------------------------------------------------------------ */

describe("KineticaWmsLayerForm", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCapabilities = null;
  });

  it("renders spatial mode labels", () => {
    render(
      <KineticaWmsLayerForm
        config={baseConfig}
        onChange={vi.fn()}
        columns={baseColumns}
      />
    );
    expect(screen.getByText("Latitude / Longitude pair")).toBeInTheDocument();
    expect(screen.getByText("WKT geometry column")).toBeInTheDocument();
    expect(screen.getByText("Kinetica geometry column")).toBeInTheDocument();
  });

  it("renders render mode labels", () => {
    render(
      <KineticaWmsLayerForm
        config={baseConfig}
        onChange={vi.fn()}
        columns={baseColumns}
      />
    );
    expect(screen.getByText("Raster (point markers)")).toBeInTheDocument();
    expect(screen.getByText("Heatmap (density)")).toBeInTheDocument();
    expect(screen.getByText("Classbreak (categorical)")).toBeInTheDocument();
    // Phase 39 (CB-V17-01): contour hidden from picker
    expect(screen.queryByText("Contour (lines)")).not.toBeInTheDocument();
  });

  it("renders exactly 3 render-mode radio options (Raster, Heatmap, Class Break)", () => {
    render(
      <KineticaWmsLayerForm
        config={baseConfig}
        onChange={vi.fn()}
        columns={baseColumns}
      />
    );
    // Pick radios by accessible name (RENDER_MODE_LABELS strings)
    expect(screen.getByLabelText("Raster (point markers)")).toBeInTheDocument();
    expect(screen.getByLabelText("Heatmap (density)")).toBeInTheDocument();
    expect(screen.getByLabelText("Classbreak (categorical)")).toBeInTheDocument();
    // Contour radio MUST NOT be in the picker
    expect(screen.queryByLabelText("Contour (lines)")).not.toBeInTheDocument();
  });

  it("shows Class Break even when GetCapabilities renderModes omits classbreak (UAT regression)", () => {
    // Deployed Kinetica's GetCapabilities XML advertises only raster + heatmap;
    // classbreak renders via STYLES=cb_raster (Phase 37 spike) but is NOT in the
    // capabilities list. The picker must NOT gate classbreak on renderModes.
    mockCapabilities = {
      renderModes: ["raster", "heatmap"],
      colormaps: [],
      spatialModes: ["latlon", "wkt", "wkb"],
      srs: ["EPSG:3857"],
      source: "probe",
    };
    render(
      <KineticaWmsLayerForm
        config={baseConfig}
        onChange={vi.fn()}
        columns={baseColumns}
      />
    );
    // raster + heatmap advertised → present
    expect(screen.getByLabelText("Raster (point markers)")).toBeInTheDocument();
    expect(screen.getByLabelText("Heatmap (density)")).toBeInTheDocument();
    // classbreak NOT advertised but MUST still be selectable
    expect(screen.getByLabelText("Classbreak (categorical)")).toBeInTheDocument();
    // contour still hidden regardless of capabilities
    expect(screen.queryByLabelText("Contour (lines)")).not.toBeInTheDocument();
  });

  it("selecting a different spatial mode calls onChange with new spatialMode and clears stale columns", () => {
    const onChange = vi.fn();
    render(
      <KineticaWmsLayerForm
        config={{ ...baseConfig, latColumn: "lat", lonColumn: "lon" }}
        onChange={onChange}
        columns={baseColumns}
      />
    );

    // Click the WKT radio
    const wktRadio = screen.getByLabelText("WKT geometry column");
    fireEvent.click(wktRadio);

    expect(onChange).toHaveBeenCalledTimes(1);
    const call = onChange.mock.calls[0][0] as Record<string, unknown>;
    // New spatial mode should be wkt
    expect(call.spatialMode).toBe("wkt");
    // Stale lat/lon columns should be cleared
    expect(call.latColumn).toBe("");
    expect(call.lonColumn).toBe("");
    // autoSuggestActive should be false (manual override)
    expect(call.__autoSuggestActive).toBe(false);
  });

  it("renderMode='classbreak' renders CbConfigForm skeleton with CLASS BREAK PARAMS header", () => {
    const classbreakConfig: Record<string, unknown> = {
      ...baseConfig,
      renderMode: "classbreak",
    };
    render(
      <KineticaWmsLayerForm
        config={classbreakConfig}
        onChange={vi.fn()}
        columns={baseColumns}
      />
    );
    // New CbConfigForm skeleton renders header (Plan 39-02 fleshes out body)
    expect(screen.getByText("CLASS BREAK PARAMS")).toBeInTheDocument();
  });

  it("passing new columns does NOT trigger any auto-fired onChange (purely controlled)", () => {
    const onChange = vi.fn();

    // Initial render with set spatial mode
    const { rerender } = render(
      <KineticaWmsLayerForm
        config={{ ...baseConfig, spatialMode: "latlon", latColumn: "lat", lonColumn: "lon" }}
        onChange={onChange}
        columns={baseColumns}
      />
    );

    // Clear any calls from initial render
    onChange.mockClear();

    // Re-render with different columns (simulating table swap)
    const newColumns = [
      { name: "latitude", type: "float" },
      { name: "longitude", type: "float" },
    ];

    rerender(
      <KineticaWmsLayerForm
        config={{ ...baseConfig, spatialMode: "latlon", latColumn: "lat", lonColumn: "lon" }}
        onChange={onChange}
        columns={newColumns}
      />
    );

    // The form is purely controlled — it must NOT auto-fire onChange on column prop change
    // Auto-suggest is the caller's responsibility (LayersModal / MapConfigPanel)
    expect(onChange).not.toHaveBeenCalled();
  });

  // Phase 71 (SHAPE-V114-01): migrated from the pre-existing combined raster test.
  // Under spatialMode="latlon" (the baseConfig default), the layer-level SHAPE* fields
  // (shape fill/line color + alpha, shape line width) are HIDDEN — points use POINT*
  // styling, not shape style. Point shape + Antialiasing stay visible for latlon.
  it("renderMode='raster' latlon: shows Point shape + Antialiasing, hides SHAPE* controls", () => {
    const onChange = vi.fn();
    render(
      <KineticaWmsLayerForm
        config={baseConfig}
        onChange={onChange}
        columns={baseColumns}
      />
    );

    // Point shape dropdown — has all 12 options (visible for latlon)
    const pointShapeSelect = screen.getByLabelText("Point shape") as HTMLSelectElement;
    expect(pointShapeSelect).toBeInTheDocument();
    expect(pointShapeSelect.options).toHaveLength(12);
    expect(
      Array.from(pointShapeSelect.options).map((o) => o.value),
    ).toEqual([
      "none",
      "circle",
      "dash",
      "diamond",
      "dot",
      "hollowcircle",
      "hollowdiamond",
      "hollowsquare",
      "hollowsquarewithplus",
      "pipe",
      "plus",
      "square",
    ]);

    // Selecting a new point shape calls onChange with pointShape patch
    fireEvent.change(pointShapeSelect, { target: { value: "diamond" } });
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ pointShape: "diamond" }),
    );
    onChange.mockClear();

    // SHAPE* controls are HIDDEN under latlon
    expect(screen.queryByLabelText("Shape fill color (RGB)")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Shape fill alpha")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Shape line color (RGB)")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Shape line alpha")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Shape line width")).not.toBeInTheDocument();

    // Point color / size / opacity controls stay visible for latlon
    expect(screen.getByLabelText("Point color (RGB)")).toBeInTheDocument();
    expect(screen.getByLabelText("Point color alpha")).toBeInTheDocument();

    // Antialiasing toggle stays visible for latlon (points use antialiasing)
    const antialias = screen.getByLabelText("Antialiasing") as HTMLInputElement;
    expect(antialias).toBeInTheDocument();
    expect(antialias.type).toBe("checkbox");
    fireEvent.click(antialias);
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ antialiasing: true }),
    );
  });

  // Phase 71 (SHAPE-V114-01): the SHAPE* control assertions migrated from the old
  // combined test now run under spatialMode="wkt" — proving SHAPE* still shows + emits
  // for polygon/line layers (no regression).
  it("renderMode='raster' wkt: shows Shape fill/line color, Shape line alpha, and Shape line width", () => {
    const onChange = vi.fn();
    render(
      <KineticaWmsLayerForm
        config={{ ...baseConfig, spatialMode: "wkt" }}
        onChange={onChange}
        columns={baseColumns}
      />
    );

    // Shape fill color picker — moving the RGB color picker keeps the current alpha (defaults
    // to FF when config is empty) and joins to an 8-char AARRGGBB. So #abcdef → FFABCDEF.
    const shapeFill = screen.getByLabelText("Shape fill color (RGB)") as HTMLInputElement;
    expect(shapeFill).toBeInTheDocument();
    fireEvent.input(shapeFill, { target: { value: "#abcdef" } });
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ shapeFillColor: "FFABCDEF" }),
    );
    onChange.mockClear();

    // Shape fill / line alpha controls are present under wkt
    expect(screen.getByLabelText("Shape fill alpha")).toBeInTheDocument();
    expect(screen.getByLabelText("Shape line alpha")).toBeInTheDocument();

    // Shape line color picker — same AARRGGBB behaviour (alpha preserved, RGB updated)
    const shapeLine = screen.getByLabelText("Shape line color (RGB)") as HTMLInputElement;
    expect(shapeLine).toBeInTheDocument();
    fireEvent.input(shapeLine, { target: { value: "#112233" } });
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ shapeLineColor: "FF112233" }),
    );
    onChange.mockClear();

    // Shape line width — range 0-20, change emits Number
    const lineWidth = screen.getByLabelText("Shape line width") as HTMLInputElement;
    expect(lineWidth).toBeInTheDocument();
    expect(lineWidth.min).toBe("0");
    expect(lineWidth.max).toBe("20");
    fireEvent.change(lineWidth, { target: { value: "12" } });
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ shapeLineWidth: 12 }),
    );
  });

  // Phase 71 (SHAPE-V114-02): parent wiring — KineticaWmsLayerForm passes
  // hideShapeParams={spatialMode === "latlon"} to CbConfigForm. In classbreak mode,
  // expanding a break row shows the SHAPE* trio for wkt but hides it for latlon.
  const cbBreaksConfig = (spatialMode: string): Record<string, unknown> => ({
    ...baseConfig,
    spatialMode,
    renderMode: "classbreak",
    cb_config: JSON.stringify({
      attr: "fare",
      valsType: "numeric",
      breaks: [
        { value: 10, color: "FF3B82F6", label: "", pointSize: 5, pointShape: "circle", shapeLineWidth: 1, shapeLineColor: "FF000000", shapeFillColor: "FFFFFFFF" },
      ],
    }),
  });

  it("classbreak latlon: expanding a break row hides the per-break SHAPE* trio", () => {
    render(
      <KineticaWmsLayerForm
        config={cbBreaksConfig("latlon")}
        onChange={vi.fn()}
        columns={baseColumns}
      />
    );
    fireEvent.click(screen.getByLabelText("Toggle advanced for row 1"));
    expect(screen.getByLabelText("Point size for break 1")).toBeInTheDocument();
    expect(screen.getByLabelText("Point shape for break 1")).toBeInTheDocument();
    expect(screen.queryByLabelText("Shape line width for break 1")).toBeNull();
    expect(screen.queryByLabelText("Shape line color (AARRGGBB hex) for break 1")).toBeNull();
    expect(screen.queryByLabelText("Shape fill color (AARRGGBB hex) for break 1")).toBeNull();
  });

  it("classbreak wkt: expanding a break row shows the per-break SHAPE* trio", () => {
    render(
      <KineticaWmsLayerForm
        config={cbBreaksConfig("wkt")}
        onChange={vi.fn()}
        columns={baseColumns}
      />
    );
    fireEvent.click(screen.getByLabelText("Toggle advanced for row 1"));
    expect(screen.getByLabelText("Shape line width for break 1")).toBeInTheDocument();
    expect(screen.getByLabelText("Shape line color (AARRGGBB hex) for break 1")).toBeInTheDocument();
    expect(screen.getByLabelText("Shape fill color (AARRGGBB hex) for break 1")).toBeInTheDocument();
  });

  it("does NOT render a table picker (table picker lives in LayersModal)", () => {
    render(
      <KineticaWmsLayerForm
        config={baseConfig}
        onChange={vi.fn()}
        columns={baseColumns}
      />
    );

    // No label/select with text matching "Table" (case-insensitive)
    expect(screen.queryByLabelText(/^Table$/i)).toBeNull();
    expect(screen.queryByText(/^Data source$/i)).toBeNull();

    // Confirm there is no <select> with an accessible label containing "Table"
    const allSelects = document.querySelectorAll("select");
    allSelects.forEach((select) => {
      const ariaLabel = select.getAttribute("aria-label") || "";
      const id = select.id;
      // Look for associated label
      const label = id ? document.querySelector(`label[for="${id}"]`) : null;
      const labelText = label?.textContent ?? "";
      expect(ariaLabel.toLowerCase()).not.toContain("table");
      expect(labelText.toLowerCase()).not.toMatch(/^table$/);
    });
  });
});

/* ------------------------------------------------------------------ */
/*  Phase 22 INFO POPUP section tests                                  */
/* ------------------------------------------------------------------ */

// Mock CodeMirror so jsdom doesn't choke on its DOM manipulation
vi.mock("@uiw/react-codemirror", () => ({
  default: ({
    value,
    onChange,
    editable,
    readOnly,
  }: {
    value: string;
    onChange?: (val: string) => void;
    editable?: boolean;
    readOnly?: boolean;
  }) => (
    <textarea
      role="textbox"
      value={value}
      aria-disabled={readOnly || !editable ? true : undefined}
      className={readOnly || !editable ? "cm-editor disabled" : "cm-editor"}
      readOnly={readOnly || !editable}
      onChange={(e) => onChange?.(e.target.value)}
    />
  ),
  // Named export consumed for the editor's dark theme (theme={oneDark}).
  oneDark: [],
}));

vi.mock("@codemirror/lang-html", () => ({
  html: () => ({}),
}));

describe("KineticaWmsLayerForm — Phase 22 INFO POPUP section", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const sortedColumns = [
    { name: "lat", type: "double" },
    { name: "lon", type: "double" },
    { name: "vendor_id", type: "varchar" },
  ];

  const unsortedColumns = [
    { name: "vendor_id", type: "varchar" },
    { name: "lat", type: "double" },
    { name: "lon", type: "double" },
  ];

  // L1: render-order — INFO POPUP section appears at the very bottom
  it("L1: renders INFO POPUP section header at the very bottom (after RASTER PARAMS or whichever render-mode block is active)", () => {
    render(
      <KineticaWmsLayerForm
        config={baseConfig}
        onChange={vi.fn()}
        columns={sortedColumns}
        infoEnabled={1}
        infoColumns={null}
        infoTemplate={null}
      />
    );
    expect(screen.getByText("INFO POPUP")).toBeInTheDocument();
    const labels = Array.from(document.querySelectorAll(".config-group-label")).map(
      (e) => e.textContent
    );
    // v1.18 Phase 93 (FSCOPE-V118-02): Filter Scope is now the LAST config-group section
    // (after INFO POPUP). INFO POPUP is second-to-last.
    expect(labels[labels.length - 1]).toBe("Filter Scope");
    expect(labels[labels.length - 2]).toBe("INFO POPUP");
  });

  // L2: default-toggle-on — infoEnabled=1 means toggle is checked
  it("L2: with infoEnabled=1 prop, the Enable info popup toggle is checked", () => {
    render(
      <KineticaWmsLayerForm
        config={baseConfig}
        onChange={vi.fn()}
        columns={sortedColumns}
        infoEnabled={1}
        infoColumns={null}
        infoTemplate={null}
      />
    );
    const toggle = screen.getByLabelText("Enable info popup") as HTMLInputElement;
    expect(toggle.checked).toBe(true);
  });

  // L3: toggle-disables-subfields — when infoEnabled=0, chips and editor are disabled
  it("L3: with infoEnabled=0, the ChipCombobox chips and the CodeMirror editor are disabled", () => {
    render(
      <KineticaWmsLayerForm
        config={baseConfig}
        onChange={vi.fn()}
        columns={sortedColumns}
        infoEnabled={0}
        infoColumns={null}
        infoTemplate={null}
      />
    );
    const chips = document.querySelectorAll(".info-popup-config-chip");
    expect(chips.length).toBeGreaterThan(0);
    chips.forEach((chip) => {
      expect((chip as HTMLButtonElement).disabled).toBe(true);
    });
    // CodeMirror wrapper has disabled indicator (via our mock: textarea is readOnly).
    // Use CSS class to target the CodeMirror mock textarea specifically.
    const editorWrapper = document.querySelector(".info-popup-config-editor");
    expect(editorWrapper).not.toBeNull();
    expect(editorWrapper!.getAttribute("aria-disabled")).toBe("true");
    // The textarea inside the disabled wrapper is also readOnly
    const editorTextarea = editorWrapper!.querySelector("textarea") as HTMLTextAreaElement;
    expect(editorTextarea.readOnly).toBe(true);
  });

  // L4: chip-alphabetical-order — columns sorted alphabetically regardless of prop order
  it("L4: ChipCombobox renders columns in alphabetical order regardless of columns prop order", () => {
    render(
      <KineticaWmsLayerForm
        config={baseConfig}
        onChange={vi.fn()}
        columns={unsortedColumns}
        infoEnabled={1}
        infoColumns={null}
        infoTemplate={null}
      />
    );
    const chips = Array.from(document.querySelectorAll(".info-popup-config-chip"));
    expect(chips.length).toBe(3);
    expect(chips[0].textContent).toBe("lat");
    expect(chips[1].textContent).toBe("lon");
    expect(chips[2].textContent).toBe("vendor_id");
  });

  // L5: default-all-selected sentinel — when infoColumns=null, every chip selected
  it("L5: when infoColumns prop is null, every chip renders as selected", () => {
    render(
      <KineticaWmsLayerForm
        config={baseConfig}
        onChange={vi.fn()}
        columns={sortedColumns}
        infoEnabled={1}
        infoColumns={null}
        infoTemplate={null}
      />
    );
    const chips = document.querySelectorAll(".info-popup-config-chip");
    expect(chips.length).toBe(3);
    chips.forEach((chip) => {
      expect(chip.className).toContain("selected");
      expect(chip.getAttribute("aria-pressed")).toBe("true");
    });
  });

  // L6: deselect-fires-onChangeInfoConfig with explicit array
  it("L6: removing one chip while infoColumns=null fires onChangeInfoConfig with explicit JSON array", () => {
    const onChangeInfoConfig = vi.fn() as unknown as (patch: {
      info_enabled?: number;
      info_columns?: string | null;
      info_template?: string | null;
    }) => void;
    render(
      <KineticaWmsLayerForm
        config={baseConfig}
        onChange={vi.fn()}
        columns={sortedColumns}
        infoEnabled={1}
        infoColumns={null}
        infoTemplate={null}
        onChangeInfoConfig={onChangeInfoConfig}
      />
    );
    const chips = Array.from(document.querySelectorAll(".info-popup-config-chip"));
    const lonChip = chips.find((c) => c.textContent === "lon")!;
    fireEvent.click(lonChip);
    expect(onChangeInfoConfig).toHaveBeenCalledTimes(1);
    expect(onChangeInfoConfig).toHaveBeenCalledWith({
      info_columns: '["lat","vendor_id"]',
    });
  });

  // L7: re-select-all compresses to null
  it("L7: re-selecting the last missing chip when infoColumns lists all-but-one fires onChangeInfoConfig with null", () => {
    const onChangeInfoConfig = vi.fn() as unknown as (patch: {
      info_enabled?: number;
      info_columns?: string | null;
      info_template?: string | null;
    }) => void;
    render(
      <KineticaWmsLayerForm
        config={baseConfig}
        onChange={vi.fn()}
        columns={sortedColumns}
        infoEnabled={1}
        infoColumns='["lat","vendor_id"]'
        infoTemplate={null}
        onChangeInfoConfig={onChangeInfoConfig}
      />
    );
    // lon chip is currently unselected; clicking it re-selects all 3 → compress to null
    const chips = Array.from(document.querySelectorAll(".info-popup-config-chip"));
    const lonChip = chips.find((c) => c.textContent === "lon")!;
    fireEvent.click(lonChip);
    expect(onChangeInfoConfig).toHaveBeenCalledTimes(1);
    expect(onChangeInfoConfig).toHaveBeenCalledWith({ info_columns: null });
  });

  // L8: template-editor-onChange
  it("L8: typing in the CodeMirror editor fires onChangeInfoConfig with { info_template: <new value> }", () => {
    const onChangeInfoConfig = vi.fn() as unknown as (patch: {
      info_enabled?: number;
      info_columns?: string | null;
      info_template?: string | null;
    }) => void;
    render(
      <KineticaWmsLayerForm
        config={baseConfig}
        onChange={vi.fn()}
        columns={sortedColumns}
        infoEnabled={1}
        infoColumns={null}
        infoTemplate={null}
        onChangeInfoConfig={onChangeInfoConfig}
      />
    );
    // Use the info-popup-config-editor wrapper to scope to the CodeMirror mock textarea
    const editorWrapper = document.querySelector(".info-popup-config-editor");
    expect(editorWrapper).not.toBeNull();
    const editor = editorWrapper!.querySelector("textarea")!;
    fireEvent.change(editor, { target: { value: "<div>{lat}</div>" } });
    expect(onChangeInfoConfig).toHaveBeenCalledWith({
      info_template: "<div>{lat}</div>",
    });
  });

  // L9: notes-visible — syntax note and security warning always visible
  it("L9: renders the literal syntax note and security warning below the editor", () => {
    render(
      <KineticaWmsLayerForm
        config={baseConfig}
        onChange={vi.fn()}
        columns={sortedColumns}
        infoEnabled={1}
        infoColumns={null}
        infoTemplate={null}
      />
    );
    expect(
      screen.getByText("Use {column_name} to insert values.")
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "HTML is rendered as-is — do not paste templates from untrusted sources."
      )
    ).toBeInTheDocument();
  });

  // L10: missing-table-disables-section
  it("L10: when tableMissing=true, the section renders with the locked message and every interactive element is disabled", () => {
    render(
      <KineticaWmsLayerForm
        config={baseConfig}
        onChange={vi.fn()}
        columns={[]}
        infoEnabled={1}
        infoColumns={null}
        infoTemplate={null}
        tableMissing={true}
      />
    );
    expect(
      screen.getByText("Bind a table to configure info popup")
    ).toBeInTheDocument();
    const toggle = screen.getByLabelText("Enable info popup") as HTMLInputElement;
    expect(toggle.disabled).toBe(true);
  });

  // L11: insert-column-picker
  it("L11: renders an Insert column dropdown; selecting a column fires onChangeInfoConfig with token appended", () => {
    const onChangeInfoConfig = vi.fn() as unknown as (patch: {
      info_enabled?: number;
      info_columns?: string | null;
      info_template?: string | null;
    }) => void;
    render(
      <KineticaWmsLayerForm
        config={baseConfig}
        onChange={vi.fn()}
        columns={sortedColumns}
        infoEnabled={1}
        infoColumns='["lat","lon"]'
        infoTemplate="<div></div>"
        onChangeInfoConfig={onChangeInfoConfig}
      />
    );
    const insertSelect = screen.getByLabelText("Insert column") as HTMLSelectElement;
    fireEvent.change(insertSelect, { target: { value: "lat" } });
    expect(onChangeInfoConfig).toHaveBeenCalledWith({
      info_template: "<div></div>{lat}",
    });
  });

  // L12: toggle-fires-onChangeInfoConfig
  it("L12: clicking Enable info popup when infoEnabled=1 fires onChangeInfoConfig with { info_enabled: 0 }", () => {
    const onChangeInfoConfig = vi.fn() as unknown as (patch: {
      info_enabled?: number;
      info_columns?: string | null;
      info_template?: string | null;
    }) => void;
    render(
      <KineticaWmsLayerForm
        config={baseConfig}
        onChange={vi.fn()}
        columns={sortedColumns}
        infoEnabled={1}
        infoColumns={null}
        infoTemplate={null}
        onChangeInfoConfig={onChangeInfoConfig}
      />
    );
    const toggle = screen.getByLabelText("Enable info popup");
    fireEvent.click(toggle);
    expect(onChangeInfoConfig).toHaveBeenCalledWith({ info_enabled: 0 });
  });
});

/* ------------------------------------------------------------------ */
/*  Phase 35 Data Source picker (DV-V16-13)                            */
/* ------------------------------------------------------------------ */

describe("Phase 35 Data Source picker (DV-V16-13)", () => {
  // Layer factory — mirrors LayersModal.spec.tsx mkLayer shape but inline here.
  const mkLayer = (overrides: Partial<{
    id: number;
    table_id: number;
    dynamic_view_id: number | null;
  }> = {}) => ({
    id: 1,
    dashboard_id: 1,
    table_id: 10,
    layer_type: "KineticaWms" as const,
    position: 0,
    config: { renderMode: "raster", spatialMode: "latlon" },
    info_enabled: 1,
    info_columns: null,
    info_template: null,
    dynamic_view_id: null,
    cb_config: null,
    track_config: null,
    created_at: "2026-05-15T00:00:00Z",
    updated_at: "2026-05-15T00:00:00Z",
    ...overrides,
  });

  const mockTables = [
    { id: 10, schema: "demo", name: "taxi_trips", description: "", columns: {} as Record<string, string>, created_at: "x", updated_at: "x" },
    { id: 11, schema: "demo", name: "other", description: "", columns: {} as Record<string, string>, created_at: "x", updated_at: "x" },
  ];

  const mockDynamicViews = [
    {
      id: 7,
      dashboard_id: 1,
      source_table_id: 10,
      name: "Top vendors",
      template_sql: "SELECT * FROM {view}",
      max_records: 10000,
      columns_json: null,
      created_at: "x",
      updated_at: "x",
    },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("renders the Dynamic Views optgroup when dynamicViews is non-empty", () => {
    const onDataSourceChange = vi.fn();
    render(
      <KineticaWmsLayerForm
        config={baseConfig}
        onChange={vi.fn()}
        columns={baseColumns}
        layer={mkLayer()}
        associatedTables={mockTables as any}
        dynamicViews={mockDynamicViews as any}
        onDataSourceChange={onDataSourceChange}
      />
    );
    // The Dynamic Views optgroup label is "Dynamic Views" — implicit role="group".
    const select = screen.getByLabelText("Layer data source") as HTMLSelectElement;
    const optgroups = select.querySelectorAll("optgroup");
    const labels = Array.from(optgroups).map((g) => g.getAttribute("label"));
    expect(labels).toContain("Tables");
    expect(labels).toContain("Dynamic Views");
  });

  it("hides the Dynamic Views optgroup when dynamicViews is empty", () => {
    render(
      <KineticaWmsLayerForm
        config={baseConfig}
        onChange={vi.fn()}
        columns={baseColumns}
        layer={mkLayer()}
        associatedTables={mockTables as any}
        dynamicViews={[]}
        onDataSourceChange={vi.fn()}
      />
    );
    const select = screen.getByLabelText("Layer data source") as HTMLSelectElement;
    const optgroups = select.querySelectorAll("optgroup");
    const labels = Array.from(optgroups).map((g) => g.getAttribute("label"));
    expect(labels).toContain("Tables");
    expect(labels).not.toContain("Dynamic Views");
  });

  it("picking a dynamic-view calls onDataSourceChange with { dynamic_view_id, table_id = sourceTableId }", () => {
    const onDataSourceChange = vi.fn();
    render(
      <KineticaWmsLayerForm
        config={baseConfig}
        onChange={vi.fn()}
        columns={baseColumns}
        layer={mkLayer({ table_id: 10, dynamic_view_id: null })}
        associatedTables={mockTables as any}
        dynamicViews={mockDynamicViews as any}
        onDataSourceChange={onDataSourceChange}
      />
    );
    fireEvent.change(screen.getByLabelText("Layer data source"), {
      target: { value: "dv:7" },
    });
    // Research finding #4 lock: keep table_id = dv.source_table_id (NOT NULL preserved).
    expect(onDataSourceChange).toHaveBeenCalledWith({
      dynamic_view_id: 7,
      table_id: 10, // = mockDynamicViews[0].source_table_id
    });
  });

  it("picking a plain table after dv was bound calls onDataSourceChange with explicit null dynamic_view_id (Plan 35-01 'key' in attrs discriminant)", () => {
    const onDataSourceChange = vi.fn();
    render(
      <KineticaWmsLayerForm
        config={baseConfig}
        onChange={vi.fn()}
        columns={baseColumns}
        // Layer starts dv-bound: dynamic_view_id=7, table_id=10 (= source_table_id).
        layer={mkLayer({ table_id: 10, dynamic_view_id: 7 })}
        associatedTables={mockTables as any}
        dynamicViews={mockDynamicViews as any}
        onDataSourceChange={onDataSourceChange}
      />
    );
    // Pick a different plain table (id 11) — should clear the dv binding.
    fireEvent.change(screen.getByLabelText("Layer data source"), {
      target: { value: "11" },
    });
    expect(onDataSourceChange).toHaveBeenCalledWith({
      dynamic_view_id: null,
      table_id: 11,
    });
  });

  it("dv-bound layer shows dv option as currently selected (value=dv:<id>)", () => {
    render(
      <KineticaWmsLayerForm
        config={baseConfig}
        onChange={vi.fn()}
        columns={baseColumns}
        layer={mkLayer({ table_id: 10, dynamic_view_id: 7 })}
        associatedTables={mockTables as any}
        dynamicViews={mockDynamicViews as any}
        onDataSourceChange={vi.fn()}
      />
    );
    const select = screen.getByLabelText("Layer data source") as HTMLSelectElement;
    expect(select.value).toBe("dv:7");
  });

  it("orphan layer (dv_id refers to dv missing from prop list) falls back to table_id-bound option as currently selected", () => {
    render(
      <KineticaWmsLayerForm
        config={baseConfig}
        onChange={vi.fn()}
        columns={baseColumns}
        // Layer says dv_id=99 but dynamicViews only has dv 7 — defensive fallback to table.
        layer={mkLayer({ table_id: 10, dynamic_view_id: 99 })}
        associatedTables={mockTables as any}
        dynamicViews={mockDynamicViews as any}
        onDataSourceChange={vi.fn()}
      />
    );
    const select = screen.getByLabelText("Layer data source") as HTMLSelectElement;
    // Operator can re-pick; meanwhile the select stays controlled at the table id.
    expect(select.value).toBe("10");
  });

  describe("Colormap select — full Kinetica catalog (post-VERIFY)", () => {
    // Operator request: surface ALL Kinetica colormaps grouped per the docs
    // (Perceptually-Uniform / Sequential I / Sequential II / Diverging /
    // Qualitative / Misc). Capability filtering still applies when the server
    // declares a subset; the catalog below is the maximum surface area.
    const heatmapConfig = {
      ...baseConfig,
      spatialMode: "latlon" as const,
      latColumn: "lat",
      lonColumn: "lon",
      renderMode: "heatmap" as const,
    };

    it("renders the colormap select with 6 grouped <optgroup> categories", () => {
      render(
        <KineticaWmsLayerForm
          config={heatmapConfig}
          onChange={vi.fn()}
          columns={baseColumns}
        />,
      );
      const select = screen.getByLabelText("Colormap") as HTMLSelectElement;
      const optgroups = Array.from(select.querySelectorAll("optgroup")).map(
        (g) => g.getAttribute("label"),
      );
      expect(optgroups).toEqual([
        "Perceptually-Uniform",
        "Sequential I",
        "Sequential II",
        "Diverging",
        "Qualitative",
        "Misc",
      ]);
    });

    it("includes representative entries from every group", () => {
      render(
        <KineticaWmsLayerForm
          config={heatmapConfig}
          onChange={vi.fn()}
          columns={baseColumns}
        />,
      );
      const select = screen.getByLabelText("Colormap") as HTMLSelectElement;
      const values = Array.from(select.querySelectorAll("option")).map(
        (o) => (o as HTMLOptionElement).value,
      );
      // Perceptually-Uniform
      expect(values).toContain("viridis");
      expect(values).toContain("magma");
      // Sequential I
      expect(values).toContain("Blues");
      expect(values).toContain("YlOrRd");
      // Sequential II
      expect(values).toContain("afmhot");
      expect(values).toContain("winter");
      // Diverging
      expect(values).toContain("BrBG");
      expect(values).toContain("Spectral");
      // Qualitative
      expect(values).toContain("Accent");
      expect(values).toContain("Set3");
      // Misc
      expect(values).toContain("cubehelix");
      expect(values).toContain("prism");
      // Total catalog size sanity check (75 entries per the Kinetica docs).
      expect(values.length).toBeGreaterThan(60);
    });

    it("legacy-value preservation: persisted colormap outside the catalog is shown under 'Current' optgroup", () => {
      render(
        <KineticaWmsLayerForm
          config={{ ...heatmapConfig, colormap: "custom_server_palette" }}
          onChange={vi.fn()}
          columns={baseColumns}
        />,
      );
      const select = screen.getByLabelText("Colormap") as HTMLSelectElement;
      expect(select.value).toBe("custom_server_palette");
      const currentGroup = select.querySelector('optgroup[label="Current"]');
      expect(currentGroup).not.toBeNull();
      expect(currentGroup!.textContent).toContain("custom_server_palette");
    });

    it("emits onChange with the picked value when operator changes selection", () => {
      const onChange = vi.fn();
      render(
        <KineticaWmsLayerForm
          config={heatmapConfig}
          onChange={onChange}
          columns={baseColumns}
        />,
      );
      const select = screen.getByLabelText("Colormap") as HTMLSelectElement;
      fireEvent.change(select, { target: { value: "Spectral" } });
      expect(onChange).toHaveBeenCalledWith(
        expect.objectContaining({ colormap: "Spectral" }),
      );
    });

    it("Reverse colormap toggle: unchecking emits reverseColormap: false (NOT undefined — JSON.stringify would drop undefined and stale TRUE would persist on the wire)", () => {
      const onChange = vi.fn();
      render(
        <KineticaWmsLayerForm
          config={{ ...heatmapConfig, reverseColormap: true }}
          onChange={onChange}
          columns={baseColumns}
        />,
      );
      const checkbox = screen.getByLabelText("Reverse colormap") as HTMLInputElement;
      // Operator unchecks the box.
      fireEvent.click(checkbox);
      expect(onChange).toHaveBeenCalledWith(
        expect.objectContaining({ reverseColormap: false }),
      );
      // The emitted patch object MUST contain `reverseColormap: false` (not undefined).
      // Verifying the literal type catches the JSON.stringify-drops-undefined regression.
      const emitted = onChange.mock.calls[0][0] as Record<string, unknown>;
      expect(emitted).toHaveProperty("reverseColormap", false);
    });

    it("Reverse colormap toggle: checking emits reverseColormap: true", () => {
      const onChange = vi.fn();
      render(
        <KineticaWmsLayerForm
          config={heatmapConfig}
          onChange={onChange}
          columns={baseColumns}
        />,
      );
      const checkbox = screen.getByLabelText("Reverse colormap") as HTMLInputElement;
      fireEvent.click(checkbox);
      expect(onChange).toHaveBeenCalledWith(
        expect.objectContaining({ reverseColormap: true }),
      );
    });
  });

  it("does NOT render the Data Source picker when no `layer` prop is supplied (legacy back-compat)", () => {
    // MapConfigPanel and any future caller that embeds the form WITHOUT a layer DTO must
    // still mount cleanly — picker is a no-op when layer is undefined.
    render(
      <KineticaWmsLayerForm
        config={baseConfig}
        onChange={vi.fn()}
        columns={baseColumns}
      />
    );
    expect(screen.queryByLabelText("Layer data source")).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/*  Phase 52 TRACKMODE-V19-01/02 — track mode picker + four pickers    */
/* ------------------------------------------------------------------ */

describe("Phase 52 TRACKMODE-V19-01/02 — track mode picker and column pickers", () => {
  // Track-shaped table with all four required columns (TRACKID, x, y, TIMESTAMP)
  // plus extra columns to verify filtering logic
  const trackColumns = [
    { name: "TRACKID", type: "INT" },
    { name: "x", type: "DOUBLE" },
    { name: "y", type: "DOUBLE" },
    { name: "TIMESTAMP", type: "TIMESTAMP" },
    { name: "vendor_id", type: "VARCHAR" },
    { name: "speed", type: "FLOAT" },
  ];

  const trackConfig = {
    spatialMode: "track" as const,
    renderMode: "raster",
    track_config: JSON.stringify({
      enabled: true,
      xCol: "x",
      yCol: "y",
      trackIdAttr: "TRACKID",
      trackOrderAttr: "TIMESTAMP",
    }),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockCapabilities = null;
  });

  it("Track radio is present even when capabilities lists only latlon/wkt/wkb", () => {
    mockCapabilities = {
      renderModes: ["raster", "heatmap"],
      colormaps: [],
      spatialModes: ["latlon", "wkt", "wkb"],
      srs: ["EPSG:3857"],
      source: "probe",
    };
    render(
      <KineticaWmsLayerForm
        config={{ spatialMode: "latlon", renderMode: "raster" }}
        onChange={vi.fn()}
        columns={trackColumns}
      />,
    );
    // Track radio MUST appear even though capabilities omits it
    expect(screen.getByLabelText("Track (x/y point sequence)")).toBeInTheDocument();
  });

  it("selecting Track reveals four column pickers", () => {
    render(
      <KineticaWmsLayerForm
        config={trackConfig}
        onChange={vi.fn()}
        columns={trackColumns}
      />,
    );
    expect(screen.getByLabelText("Track X column")).toBeInTheDocument();
    expect(screen.getByLabelText("Track Y column")).toBeInTheDocument();
    expect(screen.getByLabelText("Track ID column")).toBeInTheDocument();
    expect(screen.getByLabelText("Track ordering column")).toBeInTheDocument();
  });

  it("Track ID picker pre-selects TRACKID and ordering pre-selects TIMESTAMP from track_config", () => {
    render(
      <KineticaWmsLayerForm
        config={trackConfig}
        onChange={vi.fn()}
        columns={trackColumns}
      />,
    );
    const trackIdSelect = screen.getByLabelText("Track ID column") as HTMLSelectElement;
    expect(trackIdSelect.value).toBe("TRACKID");

    const orderSelect = screen.getByLabelText("Track ordering column") as HTMLSelectElement;
    expect(orderSelect.value).toBe("TIMESTAMP");
  });

  it("x/y option lists contain only numeric columns; ordering excludes pure-string columns; track ID includes string ID columns", () => {
    render(
      <KineticaWmsLayerForm
        config={trackConfig}
        onChange={vi.fn()}
        columns={trackColumns}
      />,
    );

    const xSelect = screen.getByLabelText("Track X column") as HTMLSelectElement;
    const xOptions = Array.from(xSelect.options)
      .filter((o) => o.value !== "")
      .map((o) => o.value);
    // Only numeric: x (DOUBLE), y (DOUBLE), speed (FLOAT) — excludes TRACKID (INT? yes, INT is numeric)
    // INT is in NUMERIC_TYPES so TRACKID, x, y, speed all qualify as numeric
    expect(xOptions).toContain("x");
    expect(xOptions).toContain("y");
    expect(xOptions).toContain("speed");
    // VARCHAR (vendor_id) is NOT numeric
    expect(xOptions).not.toContain("vendor_id");
    // TIMESTAMP is NOT numeric
    expect(xOptions).not.toContain("TIMESTAMP");

    const orderSelect = screen.getByLabelText("Track ordering column") as HTMLSelectElement;
    const orderOptions = Array.from(orderSelect.options)
      .filter((o) => o.value !== "")
      .map((o) => o.value);
    // Ordering = datetime + numeric — includes TIMESTAMP and numeric cols; excludes VARCHAR
    expect(orderOptions).toContain("TIMESTAMP");
    expect(orderOptions).toContain("x");
    expect(orderOptions).not.toContain("vendor_id");

    const idSelect = screen.getByLabelText("Track ID column") as HTMLSelectElement;
    const idOptions = Array.from(idSelect.options)
      .filter((o) => o.value !== "")
      .map((o) => o.value);
    // Track ID: all non-geometry — includes string vendor_id and numeric/timestamp cols
    expect(idOptions).toContain("TRACKID");
    expect(idOptions).toContain("vendor_id");
    expect(idOptions).toContain("x");
  });

  it("isValid is called with false when a track picker is empty and true when all four are set", () => {
    const isValid = vi.fn();
    // Start with an incomplete track_config (no xCol)
    const incompleteConfig = {
      spatialMode: "track" as const,
      renderMode: "raster",
      track_config: JSON.stringify({
        enabled: true,
        yCol: "y",
        trackIdAttr: "TRACKID",
        trackOrderAttr: "TIMESTAMP",
      }),
    };
    render(
      <KineticaWmsLayerForm
        config={incompleteConfig}
        onChange={vi.fn()}
        columns={trackColumns}
        isValid={isValid}
      />,
    );
    // isValid should have been called with false (xCol missing)
    expect(isValid).toHaveBeenCalledWith(false);

    // Now render with all four set
    const completeConfig = {
      spatialMode: "track" as const,
      renderMode: "raster",
      track_config: JSON.stringify({
        enabled: true,
        xCol: "x",
        yCol: "y",
        trackIdAttr: "TRACKID",
        trackOrderAttr: "TIMESTAMP",
      }),
    };
    isValid.mockClear();
    render(
      <KineticaWmsLayerForm
        config={completeConfig}
        onChange={vi.fn()}
        columns={trackColumns}
        isValid={isValid}
      />,
    );
    // isValid should have been called with true (all four set)
    expect(isValid).toHaveBeenCalledWith(true);
  });
});

/* ------------------------------------------------------------------ */
/*  Phase 53 Task 1: Track render-mode narrowing (RENDER-V19-01)       */
/* ------------------------------------------------------------------ */

describe("Track render-mode narrowing (RENDER-V19-01)", () => {
  const trackColumns = [
    { name: "x", type: "DOUBLE" },
    { name: "y", type: "DOUBLE" },
    { name: "TRACKID", type: "INT" },
    { name: "TIMESTAMP", type: "TIMESTAMP" },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    mockCapabilities = null;
  });

  it("Track mode: only Raster and Classbreak radios present; Heatmap absent", () => {
    render(
      <KineticaWmsLayerForm
        config={{ spatialMode: "track", renderMode: "raster" }}
        onChange={vi.fn()}
        columns={trackColumns}
      />,
    );
    expect(screen.getByLabelText("Raster (point markers)")).toBeInTheDocument();
    expect(screen.getByLabelText("Classbreak (categorical)")).toBeInTheDocument();
    expect(screen.queryByLabelText("Heatmap (density)")).toBeNull();
  });

  it("Track mode with persisted heatmap renderMode: onChange fires with renderMode=raster; Raster radio checked; no toast", () => {
    const onChange = vi.fn();
    // The top-level vi.mock for useToastStore sets getState to a vi.fn() returning { showToast: vi.fn() }.
    // vi.clearAllMocks() in beforeEach resets the spy. We can assert showToast was NOT called
    // by checking the call count on getState (which indirectly tracks invocations).
    // Simpler: assert the Raster radio is checked and onChange emitted raster — toast absence
    // is guaranteed structurally (the plan explicitly forbids importing useToastStore for coercion).

    render(
      <KineticaWmsLayerForm
        config={{ spatialMode: "track", renderMode: "heatmap" }}
        onChange={onChange}
        columns={trackColumns}
      />,
    );

    // onChange should be called with renderMode: "raster" (silent coercion)
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ renderMode: "raster" }),
    );
    // Raster radio should appear checked (effectiveRenderMode)
    const rasterRadio = screen.getByLabelText("Raster (point markers)") as HTMLInputElement;
    expect(rasterRadio.checked).toBe(true);
    // Assert no toast element visible (structural guarantee — coercion is silent)
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("Control case: latlon mode still shows Heatmap radio (no regression)", () => {
    render(
      <KineticaWmsLayerForm
        config={{ spatialMode: "latlon", renderMode: "raster" }}
        onChange={vi.fn()}
        columns={trackColumns}
      />,
    );
    expect(screen.getByLabelText("Heatmap (density)")).toBeInTheDocument();
  });
});

/* ------------------------------------------------------------------ */
/*  Phase 53 Task 2: Track style + raster param hiding                  */
/*  (RENDER-V19-02, COLOR-V19-01)                                      */
/* ------------------------------------------------------------------ */

describe("Track style + raster param hiding (RENDER-V19-02, COLOR-V19-01)", () => {
  const trackColumns = [
    { name: "x", type: "DOUBLE" },
    { name: "y", type: "DOUBLE" },
    { name: "TRACKID", type: "INT" },
    { name: "TIMESTAMP", type: "TIMESTAMP" },
  ];

  const trackRasterConfig = {
    spatialMode: "track",
    renderMode: "raster",
    track_config: JSON.stringify({
      enabled: true,
      xCol: "x",
      yCol: "y",
      trackIdAttr: "TRACKID",
      trackOrderAttr: "TIMESTAMP",
    }),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockCapabilities = null;
  });

  it("Track+Raster: TRACK STYLE section visible; RASTER PARAMS hidden", () => {
    render(
      <KineticaWmsLayerForm
        config={trackRasterConfig}
        onChange={vi.fn()}
        columns={trackColumns}
      />,
    );
    expect(screen.getByText("TRACK STYLE")).toBeInTheDocument();
    expect(screen.queryByText("RASTER PARAMS")).toBeNull();
    expect(screen.queryByLabelText("Point color (RGB)")).toBeNull();
    expect(screen.queryByLabelText("Point shape")).toBeNull();
  });

  it("Track+Raster: TRACK STYLE contains color inputs for head and track line (GAP-54-03 relabel)", () => {
    render(
      <KineticaWmsLayerForm
        config={trackRasterConfig}
        onChange={vi.fn()}
        columns={trackColumns}
      />,
    );
    const headColorInput = screen.getByLabelText("Track head color (RGB)") as HTMLInputElement;
    expect(headColorInput).toBeInTheDocument();
    expect(headColorInput.type).toBe("color");

    // GAP-54-03: "Trail color" → "Track line color" — aria-label updated accordingly
    const lineColorInput = screen.getByLabelText("Track line color (RGB)") as HTMLInputElement;
    expect(lineColorInput).toBeInTheDocument();
    expect(lineColorInput.type).toBe("color");

    const headShapeSelect = screen.getByLabelText("Track head shape") as HTMLSelectElement;
    expect(headShapeSelect).toBeInTheDocument();
    expect(headShapeSelect.tagName.toLowerCase()).toBe("select");
    // POINT_SHAPES has 12 options
    expect(headShapeSelect.options.length).toBe(12);
  });

  it("Editing head color hex text calls onChange with track_config JSON preserving enabled:true and all cols", () => {
    const onChange = vi.fn();
    render(
      <KineticaWmsLayerForm
        config={trackRasterConfig}
        onChange={onChange}
        columns={trackColumns}
      />,
    );
    const hexInput = screen.getByLabelText("Track head color (AARRGGBB hex)") as HTMLInputElement;
    fireEvent.change(hexInput, { target: { value: "FF00FF00" } });
    expect(onChange).toHaveBeenCalled();
    const lastCall = onChange.mock.calls[onChange.mock.calls.length - 1][0] as Record<string, unknown>;
    const tc = JSON.parse(lastCall.track_config as string);
    expect(tc.headColor).toBe("FF00FF00");
    expect(tc.enabled).toBe(true);
    expect(tc.xCol).toBe("x");
    expect(tc.yCol).toBe("y");
  });

  it("Control: latlon+raster shows RASTER PARAMS; no TRACK STYLE", () => {
    render(
      <KineticaWmsLayerForm
        config={{ spatialMode: "latlon", renderMode: "raster" }}
        onChange={vi.fn()}
        columns={trackColumns}
      />,
    );
    expect(screen.getByText("RASTER PARAMS")).toBeInTheDocument();
    expect(screen.queryByText("TRACK STYLE")).toBeNull();
  });

  it("Track+Classbreak: CB builder AND TRACK STYLE both present", () => {
    render(
      <KineticaWmsLayerForm
        config={{ spatialMode: "track", renderMode: "classbreak" }}
        onChange={vi.fn()}
        columns={trackColumns}
      />,
    );
    expect(screen.getByText("CLASS BREAK PARAMS")).toBeInTheDocument();
    expect(screen.getByText("TRACK STYLE")).toBeInTheDocument();
  });
});

/*  GAP-54-03 / TRACKFIX-V19-02 — Track line color + width controls (relabelling)  */
/*                                                                                    */
/*  These tests assert the renamed controls surface the right accessible labels and  */
/*  that changing them writes trailColor/trailSize into track_config JSON (the same  */
/*  fields that wmsUrlBuilder.ts emits as TRACKLINECOLORS/TRACKLINEWIDTHS).          */
describe("GAP-54-03 TRACKFIX-V19-02 — Track line color and width controls (relabelled)", () => {
  const trackColumns = [
    { name: "x", type: "DOUBLE" },
    { name: "y", type: "DOUBLE" },
    { name: "TRACKID", type: "INT" },
    { name: "TIMESTAMP", type: "TIMESTAMP" },
  ];

  const trackRasterConfig = {
    spatialMode: "track" as const,
    renderMode: "raster",
    track_config: JSON.stringify({
      enabled: true,
      xCol: "x",
      yCol: "y",
      trackIdAttr: "TRACKID",
      trackOrderAttr: "TIMESTAMP",
      trailColor: "FF0000FF",
      trailSize: 3,
    }),
  };

  it("TRACK STYLE shows a 'Track line color' label (not 'Trail color')", () => {
    render(
      <KineticaWmsLayerForm
        config={trackRasterConfig}
        onChange={vi.fn()}
        columns={trackColumns}
      />,
    );
    // The visible label text must say "Track line color"
    expect(screen.getByText("Track line color")).toBeInTheDocument();
    // "Trail color" must NOT appear anywhere
    expect(screen.queryByText("Trail color")).toBeNull();
  });

  it("TRACK STYLE shows a 'Track line width' label (not 'Line width')", () => {
    render(
      <KineticaWmsLayerForm
        config={trackRasterConfig}
        onChange={vi.fn()}
        columns={trackColumns}
      />,
    );
    // The visible label text must say "Track line width"
    expect(screen.getByText("Track line width")).toBeInTheDocument();
    // "Line width" must NOT appear as a standalone label
    expect(screen.queryByText("Line width")).toBeNull();
  });

  it("Track line color control is accessible via 'Track line color (RGB)' aria-label", () => {
    render(
      <KineticaWmsLayerForm
        config={trackRasterConfig}
        onChange={vi.fn()}
        columns={trackColumns}
      />,
    );
    const colorSwatch = screen.getByLabelText("Track line color (RGB)") as HTMLInputElement;
    expect(colorSwatch.type).toBe("color");
    // The picker should reflect the RGB portion of FF0000FF (blue in AARRGGBB = 0000FF hex)
    expect(colorSwatch.value).toBe("#0000ff");
  });

  it("Track line color (AARRGGBB hex) input accessible and shows persisted value", () => {
    render(
      <KineticaWmsLayerForm
        config={trackRasterConfig}
        onChange={vi.fn()}
        columns={trackColumns}
      />,
    );
    const hexInput = screen.getByLabelText("Track line color (AARRGGBB hex)") as HTMLInputElement;
    expect(hexInput).toBeInTheDocument();
    expect(hexInput.value).toBe("FF0000FF");
  });

  it("Track line color alpha range accessible via 'Track line color alpha' aria-label", () => {
    render(
      <KineticaWmsLayerForm
        config={trackRasterConfig}
        onChange={vi.fn()}
        columns={trackColumns}
      />,
    );
    const alphaRange = screen.getByLabelText("Track line color alpha") as HTMLInputElement;
    expect(alphaRange.type).toBe("range");
    expect(alphaRange.min).toBe("0");
    expect(alphaRange.max).toBe("100");
  });

  it("Changing track line color hex fires onChange with trailColor written into track_config", () => {
    const onChange = vi.fn();
    render(
      <KineticaWmsLayerForm
        config={trackRasterConfig}
        onChange={onChange}
        columns={trackColumns}
      />,
    );
    const hexInput = screen.getByLabelText("Track line color (AARRGGBB hex)") as HTMLInputElement;
    fireEvent.change(hexInput, { target: { value: "FF112233" } });
    expect(onChange).toHaveBeenCalled();
    const lastCall = onChange.mock.calls[onChange.mock.calls.length - 1][0] as Record<string, unknown>;
    const tc = JSON.parse(lastCall.track_config as string);
    // trailColor is the field that becomes TRACKLINECOLORS in wmsUrlBuilder.ts
    expect(tc.trailColor).toBe("FF112233");
    expect(tc.enabled).toBe(true);
  });

  it("Changing track line width range fires onChange with trailSize written into track_config", () => {
    const onChange = vi.fn();
    render(
      <KineticaWmsLayerForm
        config={trackRasterConfig}
        onChange={onChange}
        columns={trackColumns}
      />,
    );
    const widthRange = screen.getByLabelText("Track line width") as HTMLInputElement;
    expect(widthRange.min).toBe("0");
    expect(widthRange.max).toBe("20");
    fireEvent.change(widthRange, { target: { value: "7" } });
    expect(onChange).toHaveBeenCalled();
    const lastCall = onChange.mock.calls[onChange.mock.calls.length - 1][0] as Record<string, unknown>;
    const tc = JSON.parse(lastCall.track_config as string);
    // trailSize is the field that becomes TRACKLINEWIDTHS in wmsUrlBuilder.ts
    expect(tc.trailSize).toBe(7);
    expect(tc.enabled).toBe(true);
  });

  it("Track line width present in Track+Classbreak mode; Track line color hidden (TRACKFIX-V19-06)", () => {
    // Under classbreak, per-break colors drive TRACKLINECOLORS — the single-color control is redundant and hidden.
    // Track line width (uniform expand(N)) stays visible as a valid styling control.
    render(
      <KineticaWmsLayerForm
        config={{ spatialMode: "track" as const, renderMode: "classbreak" }}
        onChange={vi.fn()}
        columns={trackColumns}
      />,
    );
    // Track line color (RGB swatch and alpha slider) must be ABSENT under classbreak
    expect(screen.queryByLabelText("Track line color (RGB)")).toBeNull();
    expect(screen.queryByLabelText("Track line color alpha")).toBeNull();
    // Track line width must remain VISIBLE (uniform control, valid under CB)
    expect(screen.getByLabelText("Track line width")).toBeInTheDocument();
  });
});

/*  TRACKFIX-V19-05 — Track marker controls (markerColor / markerShape / markerSize)  */
describe("TRACKFIX-V19-05 — Track marker controls", () => {
  const trackColumns = [
    { name: "x", type: "DOUBLE" },
    { name: "y", type: "DOUBLE" },
    { name: "TRACKID", type: "INT" },
    { name: "TIMESTAMP", type: "TIMESTAMP" },
  ];

  const trackRasterConfig = {
    spatialMode: "track" as const,
    renderMode: "raster",
    track_config: JSON.stringify({
      enabled: true,
      xCol: "x",
      yCol: "y",
      trackIdAttr: "TRACKID",
      trackOrderAttr: "TIMESTAMP",
      markerColor: "FF0000FF",
      markerShape: "none",
      markerSize: 2,
    }),
  };

  it("TRACK STYLE renders a 'Track marker color (RGB)' color swatch input", () => {
    render(
      <KineticaWmsLayerForm
        config={trackRasterConfig}
        onChange={vi.fn()}
        columns={trackColumns}
      />,
    );
    const swatch = screen.getByLabelText("Track marker color (RGB)") as HTMLInputElement;
    expect(swatch).toBeInTheDocument();
    expect(swatch.type).toBe("color");
  });

  it("TRACK STYLE renders a 'Track marker color (AARRGGBB hex)' text input", () => {
    render(
      <KineticaWmsLayerForm
        config={trackRasterConfig}
        onChange={vi.fn()}
        columns={trackColumns}
      />,
    );
    const hexInput = screen.getByLabelText("Track marker color (AARRGGBB hex)") as HTMLInputElement;
    expect(hexInput).toBeInTheDocument();
    expect(hexInput.value).toBe("FF0000FF");
  });

  it("TRACK STYLE renders a 'Track marker color alpha' range input", () => {
    render(
      <KineticaWmsLayerForm
        config={trackRasterConfig}
        onChange={vi.fn()}
        columns={trackColumns}
      />,
    );
    const alphaRange = screen.getByLabelText("Track marker color alpha") as HTMLInputElement;
    expect(alphaRange).toBeInTheDocument();
    expect(alphaRange.type).toBe("range");
    expect(alphaRange.min).toBe("0");
    expect(alphaRange.max).toBe("100");
  });

  it("TRACK STYLE renders a 'Track marker shape' select with 12 options (POINT_SHAPES incl none)", () => {
    render(
      <KineticaWmsLayerForm
        config={trackRasterConfig}
        onChange={vi.fn()}
        columns={trackColumns}
      />,
    );
    const shapeSelect = screen.getByLabelText("Track marker shape") as HTMLSelectElement;
    expect(shapeSelect).toBeInTheDocument();
    expect(shapeSelect.tagName.toLowerCase()).toBe("select");
    expect(shapeSelect.options.length).toBe(12);
  });

  it("TRACK STYLE renders a 'Track marker size' range input", () => {
    render(
      <KineticaWmsLayerForm
        config={trackRasterConfig}
        onChange={vi.fn()}
        columns={trackColumns}
      />,
    );
    const sizeRange = screen.getByLabelText("Track marker size") as HTMLInputElement;
    expect(sizeRange).toBeInTheDocument();
    expect(sizeRange.type).toBe("range");
    expect(sizeRange.min).toBe("0");
    expect(sizeRange.max).toBe("20");
  });

  it("Editing marker color hex calls onChange with markerColor written into track_config preserving other fields", () => {
    const onChange = vi.fn();
    render(
      <KineticaWmsLayerForm
        config={trackRasterConfig}
        onChange={onChange}
        columns={trackColumns}
      />,
    );
    const hexInput = screen.getByLabelText("Track marker color (AARRGGBB hex)") as HTMLInputElement;
    fireEvent.change(hexInput, { target: { value: "FF112233" } });
    expect(onChange).toHaveBeenCalled();
    const lastCall = onChange.mock.calls[onChange.mock.calls.length - 1][0] as Record<string, unknown>;
    const tc = JSON.parse(lastCall.track_config as string);
    expect(tc.markerColor).toBe("FF112233");
    expect(tc.enabled).toBe(true);
    expect(tc.xCol).toBe("x");
    expect(tc.yCol).toBe("y");
  });

  it("Marker controls NOT present in latlon+raster (control: only appears under track spatialMode)", () => {
    render(
      <KineticaWmsLayerForm
        config={{ spatialMode: "latlon", renderMode: "raster" }}
        onChange={vi.fn()}
        columns={trackColumns}
      />,
    );
    expect(screen.queryByLabelText("Track marker color (RGB)")).toBeNull();
    expect(screen.queryByLabelText("Track marker shape")).toBeNull();
    expect(screen.queryByLabelText("Track marker size")).toBeNull();
  });

  it("TRACK STYLE shows all 8 controls: head color/shape/size, line color/width, marker color/shape/size", () => {
    render(
      <KineticaWmsLayerForm
        config={trackRasterConfig}
        onChange={vi.fn()}
        columns={trackColumns}
      />,
    );
    // Head controls
    expect(screen.getByLabelText("Track head color (RGB)")).toBeInTheDocument();
    expect(screen.getByLabelText("Track head shape")).toBeInTheDocument();
    expect(screen.getByLabelText("Track head size")).toBeInTheDocument();
    // Line controls
    expect(screen.getByLabelText("Track line color (RGB)")).toBeInTheDocument();
    expect(screen.getByLabelText("Track line width")).toBeInTheDocument();
    // Marker controls
    expect(screen.getByLabelText("Track marker color (RGB)")).toBeInTheDocument();
    expect(screen.getByLabelText("Track marker shape")).toBeInTheDocument();
    expect(screen.getByLabelText("Track marker size")).toBeInTheDocument();
  });
});

/*  TRACKFIX-V19-06 — TRACK STYLE color gating under classbreak                         */
/*                                                                                        */
/*  Under Track + Class Break, the 3 TRACK STYLE single-color controls are hidden        */
/*  (head color, track line color, track marker color + their alpha sliders).             */
/*  Shape/size/width controls and the full CB builder remain visible.                     */
describe("Track + Class Break — TRACK STYLE color gating (TRACKFIX-V19-06)", () => {
  const trackColumns = [
    { name: "x", type: "DOUBLE" },
    { name: "y", type: "DOUBLE" },
    { name: "TRACKID", type: "INT" },
    { name: "TIMESTAMP", type: "TIMESTAMP" },
  ];

  const cbJson = JSON.stringify({
    attr: "x",
    valsType: "numeric",
    breaks: [
      { value: 1, min: 0, max: 10, color: "FFFF0000" },
      { value: 2, min: 10, max: 25, color: "FF00FF00" },
      { value: 3, min: 25, max: 50, color: "FF0000FF" },
    ],
  });

  const trackCbConfig = {
    spatialMode: "track" as const,
    renderMode: "classbreak" as const,
    track_config: JSON.stringify({
      enabled: true, xCol: "x", yCol: "y", trackIdAttr: "TRACKID", trackOrderAttr: "TIMESTAMP",
      headColor: "FFFFFFFF", trailColor: "FF00FF00", markerColor: "FF0000FF",
      headSize: 10, trailSize: 3, headShape: "circle",
    }),
    cb_config: cbJson,
  };

  it("under Track+Classbreak: Head color, Track line color, Track marker color controls are ABSENT", () => {
    render(
      <KineticaWmsLayerForm
        config={trackCbConfig}
        onChange={vi.fn()}
        columns={trackColumns}
      />,
    );
    // Single-color TRACK STYLE color controls must be hidden
    expect(screen.queryByLabelText("Track head color (RGB)")).toBeNull();
    expect(screen.queryByLabelText("Track head color (AARRGGBB hex)")).toBeNull();
    expect(screen.queryByLabelText("Track head color alpha")).toBeNull();
    expect(screen.queryByLabelText("Track line color (RGB)")).toBeNull();
    expect(screen.queryByLabelText("Track line color (AARRGGBB hex)")).toBeNull();
    expect(screen.queryByLabelText("Track line color alpha")).toBeNull();
    expect(screen.queryByLabelText("Track marker color (RGB)")).toBeNull();
    expect(screen.queryByLabelText("Track marker color (AARRGGBB hex)")).toBeNull();
    expect(screen.queryByLabelText("Track marker color alpha")).toBeNull();
  });

  it("under Track+Classbreak: Head shape, Head size, Track line width, Marker shape, Marker size are PRESENT", () => {
    render(
      <KineticaWmsLayerForm
        config={trackCbConfig}
        onChange={vi.fn()}
        columns={trackColumns}
      />,
    );
    // Non-color uniform controls must remain visible
    expect(screen.getByLabelText("Track head shape")).toBeInTheDocument();
    expect(screen.getByLabelText("Track head size")).toBeInTheDocument();
    expect(screen.getByLabelText("Track line width")).toBeInTheDocument();
    expect(screen.getByLabelText("Track marker shape")).toBeInTheDocument();
    expect(screen.getByLabelText("Track marker size")).toBeInTheDocument();
  });

  it("under Track+Classbreak: full CB builder present (CB column, Auto-suggest, N slider)", () => {
    render(
      <KineticaWmsLayerForm
        config={trackCbConfig}
        onChange={vi.fn()}
        columns={trackColumns}
      />,
    );
    // CB header and column picker must be present
    expect(screen.getByText("CLASS BREAK PARAMS")).toBeInTheDocument();
    expect(screen.getByLabelText("CB column")).toBeInTheDocument();
    // Auto-suggest button and N slider present (CB builder fully surfaced)
    expect(screen.getByText("Auto-suggest breaks")).toBeInTheDocument();
  });

  it("under Track+Raster: all 3 color controls ARE present (raster path unchanged)", () => {
    render(
      <KineticaWmsLayerForm
        config={{
          spatialMode: "track" as const,
          renderMode: "raster" as const,
          track_config: JSON.stringify({
            enabled: true, xCol: "x", yCol: "y", trackIdAttr: "TRACKID", trackOrderAttr: "TIMESTAMP",
            headColor: "FFFFFFFF", trailColor: "FF00FF00", markerColor: "FF0000FF",
            headSize: 10, trailSize: 3,
          }),
          cb_config: null,
        }}
        onChange={vi.fn()}
        columns={trackColumns}
      />,
    );
    // Under raster, all single-color TRACK STYLE controls are visible
    expect(screen.getByLabelText("Track head color (RGB)")).toBeInTheDocument();
    expect(screen.getByLabelText("Track line color (RGB)")).toBeInTheDocument();
    expect(screen.getByLabelText("Track marker color (RGB)")).toBeInTheDocument();
  });

  it("uses a unique radio-group name per instance — multiple forms don't collide into one group", () => {
    // Two forms on screen at once (the Radio Dashboard Control multi-option editor case).
    // Pre-fix: both shared name="map-render-mode" → the browser groups them globally and only
    // the LAST instance's checked render-mode radio shows selected. useId() makes them independent.
    render(
      <>
        <KineticaWmsLayerForm config={{ renderMode: "heatmap" }} onChange={vi.fn()} columns={[]} />
        <KineticaWmsLayerForm config={{ renderMode: "raster" }} onChange={vi.fn()} columns={[]} />
      </>,
    );

    const rasterRadios = screen.getAllByLabelText("Raster (point markers)") as HTMLInputElement[];
    expect(rasterRadios).toHaveLength(2);
    // The two instances must NOT share a radio-group name.
    expect(rasterRadios[0].name).not.toBe(rasterRadios[1].name);

    // Each instance reflects its OWN render mode (not just the last one).
    const heatmapRadios = screen.getAllByLabelText("Heatmap (density)") as HTMLInputElement[];
    expect(heatmapRadios[0].checked).toBe(true); // instance 0 = heatmap
    expect(rasterRadios[1].checked).toBe(true); // instance 1 = raster
  });

  describe("Phase 136 heatmap Value column", () => {
    const vcCols = [
      { name: "fare_amount", type: "double" },
      { name: "vendor", type: "string" },
    ];
    const hmCfg = {
      ...baseConfig,
      spatialMode: "latlon" as const,
      latColumn: "lat",
      lonColumn: "lon",
      renderMode: "heatmap" as const,
    };
    it("VALATTR-6: numeric-only select; set and clear", () => {
      const onChange = vi.fn();
      const { rerender } = render(<KineticaWmsLayerForm config={hmCfg} onChange={onChange} columns={vcCols} />);
      const select = screen.getByLabelText("Value column") as HTMLSelectElement;
      expect(Array.from(select.options).map((o) => o.textContent)).toEqual(["(none - count points)", "fare_amount"]);
      fireEvent.change(select, { target: { value: "fare_amount" } });
      expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ valueColumn: "fare_amount" }));
      onChange.mockClear();
      rerender(<KineticaWmsLayerForm config={{ ...hmCfg, valueColumn: "fare_amount" }} onChange={onChange} columns={vcCols} />);
      fireEvent.change(screen.getByLabelText("Value column"), { target: { value: "" } });
      expect(onChange).toHaveBeenCalledTimes(1);
      expect(onChange.mock.calls[0][0]).not.toHaveProperty("valueColumn");
    });
    it("VALATTR-7: raster mode has no Value column select", () => {
      render(<KineticaWmsLayerForm config={{ ...hmCfg, renderMode: "raster" }} onChange={vi.fn()} columns={vcCols} />);
      expect(screen.queryByLabelText("Value column")).not.toBeInTheDocument();
    });
  });
});

describe("Phase 166 H3F: Hexagons (H3) render mode", () => {
  const cols = [
    { name: "lat", type: "double" },
    { name: "lon", type: "double" },
    { name: "fare", type: "double" },
    { name: "vendor_id", type: "varchar" },
  ];

  it("H3F-1: offered for latlon layers only", () => {
    const { unmount } = render(<KineticaWmsLayerForm config={{ spatialMode: "latlon", renderMode: "raster" }} onChange={vi.fn()} columns={cols} />);
    expect(screen.getByLabelText("Hexagons (H3)")).toBeInTheDocument();
    unmount();
    render(<KineticaWmsLayerForm config={{ spatialMode: "wkt", renderMode: "raster" }} onChange={vi.fn()} columns={cols} />);
    expect(screen.queryByLabelText("Hexagons (H3)")).not.toBeInTheDocument();
  });

  it("H3F-2: choosing it sets renderMode h3 with Count + Auto size defaults", () => {
    const onChange = vi.fn();
    render(<KineticaWmsLayerForm config={{ spatialMode: "latlon", renderMode: "raster" }} onChange={onChange} columns={cols} />);
    fireEvent.click(screen.getByLabelText("Hexagons (H3)"));
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ renderMode: "h3", h3: { agg: "count", resolution: "auto" } }),
    );
  });

  it("H3F-3: Count hides the column picker; Sum shows numeric columns only; size offers Auto + fixed sizes", () => {
    const { unmount } = render(
      <KineticaWmsLayerForm config={{ spatialMode: "latlon", renderMode: "h3", h3: { agg: "count", resolution: "auto" } }} onChange={vi.fn()} columns={cols} />,
    );
    expect(screen.getByText("HEXAGON PARAMS")).toBeInTheDocument();
    expect(screen.queryByLabelText("Hexagon value column")).not.toBeInTheDocument();
    const size = screen.getByLabelText("Hexagon size") as HTMLSelectElement;
    expect(Array.from(size.options).map((o) => o.textContent)).toContain("Auto (by zoom)");
    expect(Array.from(size.options).map((o) => o.textContent)).toContain("Resolution 7 (~1.2 km edge)");
    expect(screen.queryByText("CLASS BREAK PARAMS")).not.toBeInTheDocument();
    unmount();

    const onChange = vi.fn();
    render(
      <KineticaWmsLayerForm config={{ spatialMode: "latlon", renderMode: "h3", h3: { agg: "sum", resolution: 7 } }} onChange={onChange} columns={cols} />,
    );
    const col = screen.getByLabelText("Hexagon value column") as HTMLSelectElement;
    expect(Array.from(col.options).map((o) => o.value)).toEqual(["", "lat", "lon", "fare"]);
    fireEvent.change(col, { target: { value: "fare" } });
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ h3: { agg: "sum", resolution: 7, valueColumn: "fare" } }));
    fireEvent.change(screen.getByLabelText("Hexagon size"), { target: { value: "auto" } });
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ h3: { agg: "sum", resolution: "auto" } }));
  });

  it("H3F-4: a dynamic-view layer shows the option disabled with a hint", () => {
    const layer = {
      id: 1, dashboard_id: 1, table_id: 1, layer_type: "KineticaWms", position: 0, config: {},
      info_enabled: 1, info_columns: null, info_template: null, dynamic_view_id: 5,
      cb_config: null, track_config: null, created_at: "", updated_at: "",
    } as never;
    render(<KineticaWmsLayerForm config={{ spatialMode: "latlon", renderMode: "raster" }} onChange={vi.fn()} columns={cols} layer={layer} />);
    expect(screen.getByLabelText("Hexagons (H3)")).toBeDisabled();
    expect(screen.getByText("Hexagons need a table source (not a dynamic view).")).toBeInTheDocument();
  });

  it("H3F-5: Sum without a column marks the form invalid", () => {
    const isValid = vi.fn();
    render(
      <KineticaWmsLayerForm config={{ spatialMode: "latlon", renderMode: "h3", h3: { agg: "sum", resolution: "auto" } }} onChange={vi.fn()} columns={cols} isValid={isValid} />,
    );
    expect(isValid).toHaveBeenLastCalledWith(false);
  });
});

describe("Phase 167 BNDF: Boundaries (choropleth) render mode", () => {
  const polyCols = [
    { name: "WKT", type: "geometry" },
    { name: "GEOID", type: "char2" },
    { name: "NAME", type: "char32" },
  ];
  const tables = [
    { id: 9, name: "us_states", schema: "ki_home", columns: { WKT: "geometry", GEOID: "char2", NAME: "char32" }, created_at: "", updated_at: "" },
    { id: 2, name: "nyctaxi", schema: "demo", columns: { pickup_latitude: "double", pickup_longitude: "double", fare: "double", vendor: "string" }, created_at: "", updated_at: "" },
  ];
  const layer = {
    id: 4, dashboard_id: 1, table_id: 9, layer_type: "KineticaWms", position: 0, config: {},
    info_enabled: 1, info_columns: null, info_template: null, dynamic_view_id: null,
    cb_config: null, track_config: null, created_at: "", updated_at: "",
  } as never;

  it("BNDF-1: offered for wkt layers only", () => {
    const { unmount } = render(<KineticaWmsLayerForm config={{ spatialMode: "wkt", wktColumn: "WKT", renderMode: "raster" }} onChange={vi.fn()} columns={polyCols} />);
    expect(screen.getByLabelText("Boundaries (choropleth)")).toBeInTheDocument();
    unmount();
    render(<KineticaWmsLayerForm config={{ spatialMode: "latlon", renderMode: "raster" }} onChange={vi.fn()} columns={polyCols} />);
    expect(screen.queryByLabelText("Boundaries (choropleth)")).not.toBeInTheDocument();
  });

  it("BNDF-2: choosing it seeds an auto-picked key column, outlines only", () => {
    const onChange = vi.fn();
    render(<KineticaWmsLayerForm config={{ spatialMode: "wkt", wktColumn: "WKT", renderMode: "raster" }} onChange={onChange} columns={polyCols} />);
    fireEvent.click(screen.getByLabelText("Boundaries (choropleth)"));
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ renderMode: "boundary", boundary: { keyColumn: "GEOID" } }));
  });

  it("BNDF-3: points table list = dashboard tables with a lat/lon pair; choosing one prefills lat/lon + Count", () => {
    const onChange = vi.fn();
    render(
      <KineticaWmsLayerForm
        config={{ spatialMode: "wkt", wktColumn: "WKT", renderMode: "boundary", boundary: { keyColumn: "GEOID" } }}
        onChange={onChange}
        columns={polyCols}
        layer={layer}
        associatedTables={tables as never}
      />,
    );
    expect(screen.getByText("BOUNDARY PARAMS")).toBeInTheDocument();
    const src = screen.getByLabelText("Colour by points from") as HTMLSelectElement;
    expect(Array.from(src.options).map((o) => o.textContent)).toEqual(["None — outlines only", "demo.nyctaxi"]);
    fireEvent.change(src, { target: { value: "2" } });
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        boundary: {
          keyColumn: "GEOID",
          points: { tableId: 2, latColumn: "pickup_latitude", lonColumn: "pickup_longitude", agg: "count" },
        },
      }),
    );
  });

  it("BNDF-4: Sum needs a numeric column of the points table (form invalid until chosen)", () => {
    const isValid = vi.fn();
    const onChange = vi.fn();
    render(
      <KineticaWmsLayerForm
        config={{
          spatialMode: "wkt",
          wktColumn: "WKT",
          renderMode: "boundary",
          boundary: { keyColumn: "GEOID", points: { tableId: 2, latColumn: "pickup_latitude", lonColumn: "pickup_longitude", agg: "sum" } },
        }}
        onChange={onChange}
        columns={polyCols}
        layer={layer}
        associatedTables={tables as never}
        isValid={isValid}
      />,
    );
    expect(isValid).toHaveBeenLastCalledWith(false);
    const col = screen.getByLabelText("Boundary value column") as HTMLSelectElement;
    expect(Array.from(col.options).map((o) => o.value)).toEqual(["", "pickup_latitude", "pickup_longitude", "fare"]);
    fireEvent.change(col, { target: { value: "fare" } });
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        boundary: expect.objectContaining({ points: expect.objectContaining({ agg: "sum", valueColumn: "fare" }) }),
      }),
    );
  });
});
