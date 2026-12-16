/**
 * Phase 171 fix: MapChartRenderer with REAL OpenLayers (map, vector layer, style function, hit
 * detection). jsdom has no canvas, so test/fakeCanvas2d supplies a software 2D context that is
 * good enough for OL's per-pixel hit test. Only the network client and the OL stylesheet are mocked.
 *
 * Covers the Edit shapes selection path end to end: shape in the store -> Effect 7 feature ->
 * vector layer style -> map.forEachFeatureAtPixel -> selected shape (handles + width strip),
 * including a corridor drawn with real pointer clicks + a double-click finish (171 live report:
 * "an applied corridor cannot be selected in Edit shapes"; not reproduced under jsdom — kept as a
 * regression guard for the selection path with real OL hit detection).
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { render, screen, act } from "@testing-library/react";
import type { WidgetDto, TableDto } from "../../api/client";
import { installFakeCanvas2d } from "../../test/fakeCanvas2d";

const { maps, nearestCalls } = vi.hoisted(() => ({ maps: [] as any[], nearestCalls: [] as any[] }));

vi.mock("ol/Map", async (importOriginal) => {
  const Real = ((await importOriginal()) as { default: any }).default;
  class RecordingMap extends Real {
    constructor(opts: unknown) {
      super(opts);
      maps.push(this);
    }
  }
  return { default: RecordingMap };
});
vi.mock("ol/ol.css", () => ({}));
vi.mock("../../api/client", async (importOriginal) => {
  const real = (await importOriginal()) as Record<string, unknown>;
  const never = () => new Promise(() => {});
  return {
    ...real,
    infoQuery: never,
    layerExtent: never,
    // Phase 172: record the nearest request, answer one row.
    mapNearest: (req: unknown) => {
      nearestCalls.push(req);
      return Promise.resolve({ rows: [{ distanceM: 12.3, lon: -73.9, lat: 40.72, fields: { id: 1 } }], columns: ["id"] });
    },
    materializeH3: never,
    lookupH3Cell: never,
    materializeBoundary: never,
    lookupBoundaryFeature: never,
  };
});

import MapChartRenderer from "./MapChartRenderer";
import MapBrowserEvent from "ol/MapBrowserEvent";
import { fromLonLat } from "ol/proj";
import { useSpatialFilterStore } from "../../store/spatialFilterStore";
import { buildCorridorShape } from "../../lib/corridorShape";
import Draw, { DrawEvent } from "ol/interaction/Draw";
import Feature from "ol/Feature";
import LineString from "ol/geom/LineString";
import { fireEvent, within } from "@testing-library/react";
import { useDashboardLayersStore } from "../../store/dashboardLayersStore";
import type { DashboardLayerDto } from "../../api/client";

const widget: WidgetDto = {
  id: 10,
  dashboard_id: 1,
  title: "Map",
  type: "map",
  position: 0,
  config: {
    basemap: "osm",
    spatialTargets: [{ tableId: 10, spatialMode: "latlon", lonCol: "lon", latCol: "lat" }],
    defaultView: { center: fromLonLat([-73.94, 40.72]) as [number, number], zoom: 11 },
  },
  created_at: "2026-05-05T00:00:00Z",
  updated_at: "2026-05-05T00:00:00Z",
} as WidgetDto;
const tables: TableDto[] = [
  { id: 10, name: "t10", schema: "public", columns: { lat: "double", lon: "double" }, created_at: "", updated_at: "" } as TableDto,
];

let uninstall: () => void;
beforeAll(() => {
  uninstall = installFakeCanvas2d();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  // OL's fill path checks `instanceof CanvasPattern`; jsdom has no such class.
  vi.stubGlobal("CanvasPattern", class {});
  vi.stubGlobal("CanvasGradient", class {});
  // Edit handles (CircleStyle) ask for an ImageBitmap; never resolving is fine for hit tests.
  vi.stubGlobal("createImageBitmap", () => new Promise(() => {}));
});
afterAll(() => {
  uninstall();
  vi.unstubAllGlobals();
});

describe("MapChartRenderer with real OpenLayers — Edit shapes selection (171 fix)", () => {
  beforeEach(() => {
    maps.length = 0;
    useSpatialFilterStore.getState().clearAll();
  });

  const map = () => maps[maps.length - 1];
  const selected = (c: Element) => c.querySelector("[data-testid='selected-shape-id']")?.getAttribute("data-selected-shape-id") ?? "";

  async function setup() {
    const r = await act(async () => render(<MapChartRenderer widget={widget} tables={tables} />));
    await act(async () => {
      map().setSize([440, 330]);
      map().renderSync();
    });
    await act(async () => {
      r.container.querySelector(".widget-map-canvas")!.dispatchEvent(new CustomEvent("setdrawmode", { detail: "edit" }));
    });
    return r;
  }

  /** A real click: pointerdown + pointerup on the map viewport, then OL's 250 ms singleclick delay. */
  async function pointerClickAt(lonlat: [number, number]) {
    const vp: HTMLElement = map().getViewport();
    // jsdom lays nothing out: give the viewport the map's box so OL's event pixel = client xy.
    vp.getBoundingClientRect = () => ({ left: 0, top: 0, right: 440, bottom: 330, width: 440, height: 330, x: 0, y: 0, toJSON() {} }) as DOMRect;
    await act(async () => {
      map().renderSync();
      const px = map().getPixelFromCoordinate(fromLonLat(lonlat));
      const init = { clientX: px[0], clientY: px[1], button: 0, buttons: 1, pointerId: 1, pointerType: "mouse", isPrimary: true, bubbles: true };
      vp.dispatchEvent(new PointerEvent("pointerdown", init));
      vp.dispatchEvent(new PointerEvent("pointerup", { ...init, buttons: 0 }));
      await new Promise((r) => setTimeout(r, 400));
    });
  }

  /** Raw pointer click on the viewport (no wait); optional move first. */
  function rawClick(px: number[]) {
    const vp: HTMLElement = map().getViewport();
    vp.getBoundingClientRect = () => ({ left: 0, top: 0, right: 440, bottom: 330, width: 440, height: 330, x: 0, y: 0, toJSON() {} }) as DOMRect;
    const init = { clientX: px[0], clientY: px[1], button: 0, pointerId: 1, pointerType: "mouse", isPrimary: true, bubbles: true };
    vp.dispatchEvent(new PointerEvent("pointermove", { ...init, buttons: 0 }));
    vp.dispatchEvent(new PointerEvent("pointerdown", { ...init, buttons: 1 }));
    vp.dispatchEvent(new PointerEvent("pointerup", { ...init, buttons: 0 }));
  }

  async function clickAt(lonlat: [number, number]) {
    await act(async () => {
      map().renderSync();
      const px = map().getPixelFromCoordinate(fromLonLat(lonlat));
      const ev = new MapBrowserEvent("singleclick", map(), new PointerEvent("pointerup", { clientX: px[0], clientY: px[1] }));
      ev.pixel = px;
      ev.coordinate = map().getCoordinateFromPixel(px);
      map().dispatchEvent(ev);
    });
  }

  it("REAL-SEL-1 (control): a bbox is selected by a click inside it", async () => {
    const { container } = await setup();
    await act(async () => {
      useSpatialFilterStore.getState().addShape({
        type: "bbox",
        wkt: "POLYGON((-73.90 40.70,-73.85 40.70,-73.85 40.74,-73.90 40.74,-73.90 40.70))",
        measurement: "4 km × 4 km",
      });
    });
    const id = useSpatialFilterStore.getState().shapes[0].id;
    await pointerClickAt([-73.875, 40.72]);
    expect(selected(container)).toBe(id);
  });

  it("REAL-SEL-2: an applied corridor is selected by a click on its line / inside its buffer, and shows its Width strip", async () => {
    const { container } = await setup();
    const line: [number, number][] = [[-74.0, 40.69], [-73.96, 40.70], [-73.93, 40.72], [-73.91, 40.75]];
    const k = buildCorridorShape({ coords: line, widthM: 300, unit: "m" })!;
    await act(async () => {
      useSpatialFilterStore.getState().addShape({ ...k, drawnOnWidgetId: 10 });
    });
    const id = useSpatialFilterStore.getState().shapes[0].id;
    await clickAt([-73.98, 40.695]); // centre-line midpoint of the first leg
    expect(selected(container)).toBe(id);
    expect(screen.queryByRole("group", { name: "Width of the selected corridor" })).not.toBeNull();
  });

  it("REAL-SEL-3: a corridor drawn with the Draw corridor tool (line -> Width -> Apply) is selectable in Edit shapes", async () => {
    const { container } = await setup();
    const canvas = container.querySelector(".widget-map-canvas")!;
    await act(async () => { canvas.dispatchEvent(new CustomEvent("setdrawmode", { detail: "info" })); });
    await act(async () => { canvas.dispatchEvent(new CustomEvent("setdrawmode", { detail: "corridor" })); });
    const draw = map().getInteractions().getArray().find((i: unknown) => i instanceof Draw) as Draw;
    expect(draw).toBeDefined();
    const line: [number, number][] = [[-74.0, 40.69], [-73.96, 40.70], [-73.93, 40.72], [-73.91, 40.75]];
    await act(async () => {
      draw.dispatchEvent(new DrawEvent("drawend", new Feature(new LineString(line.map((p) => fromLonLat(p))))));
    });
    const strip = screen.getByRole("group", { name: "Corridor width" });
    await act(async () => { fireEvent.change(within(strip).getByLabelText("Width"), { target: { value: "300" } }); });
    await act(async () => { fireEvent.click(within(strip).getByRole("button", { name: "Apply" })); });
    const shapes = useSpatialFilterStore.getState().shapes;
    expect(shapes).toHaveLength(1);
    expect(shapes[0].type).toBe("corridor");
    // Spatial filter (re-arms the corridor tool) then Edit shapes, as a user does.
    await act(async () => { canvas.dispatchEvent(new CustomEvent("setdrawmode", { detail: "corridor" })); });
    await act(async () => { canvas.dispatchEvent(new CustomEvent("setdrawmode", { detail: "edit" })); });
    await pointerClickAt([-73.98, 40.695]);
    expect(selected(container)).toBe(shapes[0].id);
    expect(screen.queryByRole("group", { name: "Width of the selected corridor" })).not.toBeNull();
  });

  it("REAL-SEL-4: drawn with real clicks + double-click finish, Width typed + Enter, then selectable in Edit shapes", async () => {
    const { container } = await setup();
    const canvas = container.querySelector(".widget-map-canvas")!;
    await act(async () => { canvas.dispatchEvent(new CustomEvent("setdrawmode", { detail: "info" })); });
    await act(async () => { canvas.dispatchEvent(new CustomEvent("setdrawmode", { detail: "corridor" })); });
    const line: [number, number][] = [[-74.0, 40.69], [-73.96, 40.70], [-73.93, 40.72], [-73.91, 40.75]];
    const pxs = line.map((p) => map().getPixelFromCoordinate(fromLonLat(p)));
    for (const px of pxs.slice(0, 3)) {
      await act(async () => { rawClick(px); await new Promise((r) => setTimeout(r, 400)); });
    }
    await act(async () => {
      rawClick(pxs[3]);
      rawClick(pxs[3]);
      await new Promise((r) => setTimeout(r, 400));
    });
    const strip = screen.getByRole("group", { name: "Corridor width" });
    const input = within(strip).getByLabelText("Width");
    await act(async () => { fireEvent.change(input, { target: { value: "300" } }); });
    await act(async () => { fireEvent.keyDown(input, { key: "Enter" }); });
    const shapes = useSpatialFilterStore.getState().shapes;
    expect(shapes).toHaveLength(1);
    expect(shapes[0].corridor?.coords.length).toBe(4);
    await act(async () => { canvas.dispatchEvent(new CustomEvent("setdrawmode", { detail: "corridor" })); });
    await act(async () => { canvas.dispatchEvent(new CustomEvent("setdrawmode", { detail: "edit" })); });
    await act(async () => { await new Promise((r) => setTimeout(r, 600)); });
    await pointerClickAt([-73.98, 40.695]);
    expect(selected(container)).toBe(shapes[0].id);
  });

  it("REAL-DBL-1: the double-click that finishes a corridor does not zoom the map", async () => {
    const { container } = await setup();
    const canvas = container.querySelector(".widget-map-canvas")!;
    await act(async () => { canvas.dispatchEvent(new CustomEvent("setdrawmode", { detail: "corridor" })); });
    const line: [number, number][] = [[-74.0, 40.69], [-73.96, 40.70], [-73.93, 40.72]];
    const pxs = line.map((p) => map().getPixelFromCoordinate(fromLonLat(p)));
    const zoomBefore = map().getView().getZoom();
    const centreBefore = map().getView().getCenter();
    for (const px of pxs.slice(0, 2)) {
      await act(async () => { rawClick(px); await new Promise((r) => setTimeout(r, 400)); });
    }
    await act(async () => {
      rawClick(pxs[2]);
      rawClick(pxs[2]);
      await new Promise((r) => setTimeout(r, 600));
    });
    expect(screen.getByRole("group", { name: "Corridor width" })).toBeTruthy();
    expect(map().getView().getZoom()).toBe(zoomBefore);
    expect(map().getView().getCenter()).toEqual(centreBefore);
  });

  it("REAL-NN-1 (172): in Nearest mode a real pointer click on the map asks for the nearest records at that lon/lat", async () => {
    const layer = {
      id: 5,
      dashboard_id: 1,
      table_id: 10,
      layer_type: "KineticaWms",
      position: 0,
      config: { spatialMode: "latlon", lonColumn: "lon", latColumn: "lat", renderMode: "raster", visible: true },
      info_enabled: 1,
      info_columns: null,
      info_template: null,
      dynamic_view_id: null,
      cb_config: null,
      track_config: null,
      created_at: "",
      updated_at: "",
    } as unknown as DashboardLayerDto;
    const prev = useDashboardLayersStore.getState().layers;
    useDashboardLayersStore.setState({ layers: [layer] });
    nearestCalls.length = 0;
    try {
      const { container } = await setup();
      const canvas = container.querySelector(".widget-map-canvas")!;
      await act(async () => { canvas.dispatchEvent(new CustomEvent("setdrawmode", { detail: "nearest" })); });
      expect(screen.getByRole("group", { name: "Nearest records" })).toBeTruthy();
      const zoomBefore = map().getView().getZoom();
      await pointerClickAt([-73.9, 40.72]);
      expect(nearestCalls).toHaveLength(1);
      expect(nearestCalls[0]).toMatchObject({ layerId: 5, tableId: 10, spatialMode: "latlon", limit: 10 });
      expect(nearestCalls[0].lon).toBeCloseTo(-73.9, 4);
      expect(nearestCalls[0].lat).toBeCloseTo(40.72, 4);
      // The click picks a point; it does not zoom the map.
      expect(map().getView().getZoom()).toBe(zoomBefore);
      await act(async () => { await Promise.resolve(); });
      expect(within(screen.getByRole("group", { name: "Nearest records" })).getByRole("button", { name: "Go to record 1" }).textContent).toContain("12 m");
    } finally {
      useDashboardLayersStore.setState({ layers: prev });
    }
  });
});
