/** Phase 173 (MEXP-V26-02/03): map export — filename, scale bar, legend entries, layout. */
import { describe, it, expect } from "vitest";
import {
  mapExportFileName,
  exportDateText,
  niceScaleBar,
  legendExportEntries,
  mapExportLayout,
  MAP_EXPORT_SCALE,
  type LegendExportEntry,
} from "./mapExport";
import type { DashboardLayerDto } from "../api/client";
import type { ResolvedLegendLayer } from "./resolveLegendLayers";

const D = new Date(2026, 11, 5, 9, 30); // 5 Dec 2026, local

function layer(id: number, config: Record<string, unknown>, cb: unknown = null): DashboardLayerDto {
  return {
    id,
    dashboard_id: 1,
    table_id: 1,
    layer_type: "KineticaWms",
    position: id,
    config,
    info_enabled: 1,
    info_columns: null,
    info_template: null,
    dynamic_view_id: null,
    cb_config: cb === null ? null : JSON.stringify(cb),
    track_config: null,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  } as DashboardLayerDto;
}

describe("MEXP filename", () => {
  it("MEXP-F1 title + local date + extension", () => {
    expect(mapExportFileName("Taxi pickups", "png", D)).toBe("Taxi pickups-2026-12-05.png");
    expect(mapExportFileName("Taxi pickups", "pdf", D)).toBe("Taxi pickups-2026-12-05.pdf");
  });
  it("MEXP-F2 blank title -> map", () => {
    expect(mapExportFileName("   ", "png", D)).toBe("map-2026-12-05.png");
    expect(mapExportFileName("", "pdf", D)).toBe("map-2026-12-05.pdf");
  });
  it("MEXP-F3 characters that break filenames are removed; whitespace collapses; leading/trailing dots go", () => {
    expect(mapExportFileName('a/b\\c:d*e?f"g<h>i|j', "png", D)).toBe("a b c d e f g h i j-2026-12-05.png");
    expect(mapExportFileName("..hidden\tname\n..", "png", D)).toBe("hidden name-2026-12-05.png");
    expect(mapExportFileName("///", "png", D)).toBe("map-2026-12-05.png");
  });
  it("MEXP-F4 very long titles are cut to 100 characters", () => {
    const name = mapExportFileName("x".repeat(300), "png", D);
    expect(name).toBe(`${"x".repeat(100)}-2026-12-05.png`);
  });
  it("MEXP-F5 export date text", () => {
    expect(exportDateText(D)).toBe("2026-12-05");
  });
});

describe("MEXP scale bar", () => {
  it("MEXP-S1 picks the largest 1/2/5 x 10^n length that fits", () => {
    // 10 m per px, 150 px max -> 1500 m max -> 1 km (100 px)
    expect(niceScaleBar(10, 150)).toEqual({ meters: 1000, px: 100, label: "1 km" });
    // 3 m per px -> 450 m max -> 200 m
    expect(niceScaleBar(3, 150)).toEqual({ meters: 200, px: 200 / 3, label: "200 m" });
    // 40 m per px -> 6000 m -> 5 km
    expect(niceScaleBar(40, 150)).toEqual({ meters: 5000, px: 125, label: "5 km" });
  });
  it("MEXP-S2 sub-metre lengths read in cm", () => {
    const s = niceScaleBar(0.004, 150)!; // 0.6 m max -> 0.5 m
    expect(s.meters).toBeCloseTo(0.5);
    expect(s.label).toBe("50 cm");
  });
  it("MEXP-S3 invalid resolution -> null", () => {
    expect(niceScaleBar(0, 150)).toBeNull();
    expect(niceScaleBar(Number.NaN, 150)).toBeNull();
    expect(niceScaleBar(10, 0)).toBeNull();
  });
});

describe("MEXP legend entries", () => {
  const cb = {
    attr: "fare",
    valsType: "numeric",
    breaks: [
      { value: 0, min: 0, max: 10, color: "FFFF0000" },
      { value: 0, min: 10, color: "8000FF00", label: "High" },
    ],
  };
  const resolved: ResolvedLegendLayer[] = [
    { layer: layer(1, { name: "Pickups", renderMode: "classbreak" }, cb), visible: true },
    { layer: layer(2, { name: "Hidden one" }), visible: false },
    { layer: layer(3, { renderMode: "heatmap" }), visible: true },
    { layer: layer(4, { name: "Hexes", renderMode: "h3" }, cb), visible: true, h3Label: "Count" },
    { layer: layer(5, { name: "Not drawing" }), visible: true, zoomActive: false },
    { layer: { ...layer(6, { name: "Pending dv" }), dynamic_view_id: 9 }, visible: true, dvStatus: "pending" },
    { layer: layer(7, { name: "Empty cb", renderMode: "classbreak" }), visible: true },
  ];

  it("MEXP-L1 only layers the map is drawing, with the in-map legend's names, chips and rows", () => {
    const out = legendExportEntries(resolved);
    expect(out.map((e) => e.name)).toEqual(["Pickups", "Layer 3", "Hexes", "Empty cb"]);
    expect(out[0]).toEqual<LegendExportEntry>({
      name: "Pickups",
      rows: [
        { color: "rgba(255,0,0,1.00)", text: "0 – 10" },
        { color: "rgba(0,255,0,0.50)", text: "High" },
      ],
    });
    expect(out[1]).toEqual({ name: "Layer 3", rows: [] });
    expect(out[2].chip).toBe("Hexagons · Count");
    expect(out[2].rows).toHaveLength(2);
    expect(out[3]).toEqual({ name: "Empty cb", rows: [], note: "No breaks configured" });
  });
});

describe("MEXP layout", () => {
  const legend: LegendExportEntry[] = [
    { name: "A", rows: [{ color: "red", text: "x" }, { color: "blue", text: "y" }] },
    { name: "B", chip: "Hexagons · Count", rows: [] },
  ];

  it("MEXP-Y1 the image is drawn at 2x", () => {
    expect(MAP_EXPORT_SCALE).toBe(2);
  });

  it("MEXP-Y2 title band above the map, legend panel to its right, footer at the bottom", () => {
    const l = mapExportLayout({ mapW: 800, mapH: 600, title: "Hello", legend });
    expect(l.title).toEqual({ x: 0, y: 0, w: l.width, h: 44 });
    expect(l.map).toEqual({ x: 0, y: 44, w: 800, h: 600 });
    expect(l.legend).toEqual({ x: 800, y: 44, w: 220, h: 600 });
    expect(l.footer).toEqual({ x: 0, y: 644, w: 1020, h: 28 });
    expect(l.width).toBe(1020);
    expect(l.height).toBe(672);
  });

  it("MEXP-Y3 blank title -> no band; no legend -> map is full width", () => {
    const l = mapExportLayout({ mapW: 800, mapH: 600, title: "  ", legend: null });
    expect(l.title).toBeNull();
    expect(l.legend).toBeNull();
    expect(l.map).toEqual({ x: 0, y: 0, w: 800, h: 600 });
    expect(l.footer).toEqual({ x: 0, y: 600, w: 800, h: 28 });
    expect(l.height).toBe(628);
    // An empty legend list is the same as none.
    expect(mapExportLayout({ mapW: 800, mapH: 600, title: "", legend: [] }).legend).toBeNull();
  });

  it("MEXP-Y4 a legend taller than the map makes the image taller (nothing is cut off)", () => {
    const many: LegendExportEntry[] = [{ name: "Big", rows: Array.from({ length: 60 }, (_, i) => ({ color: "red", text: String(i) })) }];
    const l = mapExportLayout({ mapW: 400, mapH: 300, title: "", legend: many });
    expect(l.legend!.h).toBeGreaterThan(300);
    expect(l.footer.y).toBe(l.legend!.h);
    expect(l.map.h).toBe(300);
  });
});
