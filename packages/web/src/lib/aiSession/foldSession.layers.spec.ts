// 153-08: the session fold builds and edits every AI layer kind (point, class-break, track), stamps the legend.
import { describe, it, expect } from "vitest";
import { AI_PALETTE_NAMES } from "@kinetica-bi/shared";
import { evaluateTurn, foldSession } from "./foldSession";
import { AI_ACCENT_FALLBACK_ARGB } from "../aiLayerBuild";
import { paletteColorAarrggbb } from "../aiPalette";
import { baselineFixture, mapWidget, savedLayer, addWidgetOp } from "../../test/aiSessionHarness";
import type { SessionBaseline, TurnEntry } from "./types";

const ACCENT = "FF010203";
const CB = {
  column: "fare_amount",
  method: "quantile",
  count: 3,
  theme: "YlOrRd",
  valsType: "numeric",
  breaks: [{ min: 0, max: 10 }, { min: 10, max: 20 }, { min: 20, max: 30 }],
};
const TRACK = { xColumn: "lon", yColumn: "lat", idColumn: "vendor_id", orderColumn: "fare_amount" };

function baseline(): SessionBaseline {
  return baselineFixture({
    widgets: [
      mapWidget(117, { includedLayerIds: [23] }),
      mapWidget(118, { legendPanelEnabled: false, includedLayerIds: [23] }),
    ],
    layers: [
      savedLayer(23, { config: { renderMode: "raster", spatialMode: "latlon", latColumn: "lat", lonColumn: "lon", pointSize: 5, pointShape: "circle" } }),
      savedLayer(24, { config: { renderMode: "heatmap", spatialMode: "latlon", latColumn: "lat", lonColumn: "lon", colormap: "viridis" } }),
      savedLayer(25, { config: { renderMode: "raster", spatialMode: "wkt", wktColumn: "geom" } }),
    ],
  });
}
const b = baseline();
const layerOp = (tempId: number, widgetId: number, extra: Record<string, unknown>) => ({
  op: "add_layer", tempId, widgetId, tableId: 5, spatialMode: "latlon", latColumn: "lat", lonColumn: "lon", ...extra,
});
const rasterOp = (tempId = -1, widgetId = 117) => layerOp(tempId, widgetId, { renderMode: "raster", style: { colour: AI_PALETTE_NAMES[1] } });
const cbOp = (tempId = -1, widgetId = 117) => layerOp(tempId, widgetId, { renderMode: "classbreak", classBreaks: CB });
const trackOp = (tempId = -1, widgetId = 117, extra: Record<string, unknown> = {}) =>
  layerOp(tempId, widgetId, { renderMode: "raster", spatialMode: "track", latColumn: undefined, lonColumn: undefined, track: TRACK, ...extra });
const patchL = (id: number, configPatch: Record<string, unknown>) => ({ op: "patch", action: { target: { kind: "layer", id }, configPatch } });

function run(ops: unknown[], accentArgb: string | undefined = ACCENT, base = b): TurnEntry[] {
  return evaluateTurn(base, [], ops, accentArgb ? { accentArgb } : {});
}
function foldOps(ops: unknown[], base = b) {
  const es = run(ops, ACCENT, base);
  const bad = es.filter((e) => e.result.status !== "applied");
  if (bad.length) throw new Error("scripted op skipped: " + JSON.stringify(bad.map((e) => e.result)));
  return foldSession(base, es);
}
const cbJson = (s: unknown) => JSON.parse(s as string);

describe("foldSession AI layer kinds (153-08)", () => {
  it("FOLD153-1: a point layer is a raster layer with the palette colour and no top-level configs", () => {
    const d = foldOps([rasterOp()]);
    const l = d.addedLayers[0];
    expect(l.config).toMatchObject({ renderMode: "raster", pointColor: paletteColorAarrggbb(AI_PALETTE_NAMES[1]) });
    expect(l.cb_config).toBeNull();
    expect(l.track_config).toBeNull();
  });

  it("FOLD153-2: class breaks build cb_config and turn the legend on only when unset", () => {
    const d = foldOps([cbOp()]);
    const cb = cbJson(d.addedLayers[0].cb_config);
    expect(cb.attr).toBe("fare_amount");
    expect(cb.breaks).toHaveLength(4);
    expect(d.contribution.widget[117]?.legendPanelEnabled).toBe(true);
    expect(d.aiEditedWidgetIds.has(117)).toBe(false);

    const d2 = foldOps([cbOp(-1, 118)]);
    expect(d2.contribution.widget[118]?.legendPanelEnabled).toBeUndefined();

    const d3 = foldOps([addWidgetOp(-5, "map", "New map", {}), cbOp(-1, -5)]);
    const temp = d3.addedWidgets.find((w) => w.id === -5)!;
    expect(temp.config.legendPanelEnabled).toBe(true);
  });

  it("FOLD153-3: a track layer takes the captured accent, deterministically; class-break tracks get both configs and the legend", () => {
    const es = run([trackOp()]);
    const d = foldSession(b, es);
    const l = d.addedLayers[0];
    const tr = cbJson(l.track_config);
    expect(tr.headColor).toBe(ACCENT);
    expect(tr.trailColor).toBe(ACCENT);
    expect(l.config).toMatchObject({ spatialMode: "track", latColumn: "" });
    expect(foldSession(b, es)).toEqual(d);

    const noAccent = foldSession(b, run([trackOp()], ""));
    expect(cbJson(noAccent.addedLayers[0].track_config).headColor).toBe(AI_ACCENT_FALLBACK_ARGB);

    const d2 = foldOps([trackOp(-1, 117, { renderMode: "classbreak", classBreaks: CB })]);
    expect(cbJson(d2.addedLayers[0].cb_config).attr).toBe("fare_amount");
    expect(cbJson(d2.addedLayers[0].track_config).headColor).toBe(ACCENT);
    expect(d2.contribution.widget[117]?.legendPanelEnabled).toBe(true);
  });

  it("FOLD153-4: editing a saved layer to class breaks writes top-level cb_config and stamps the legend", () => {
    const d = foldOps([patchL(23, { renderMode: "classbreak", classBreaks: CB })]);
    const ov = d.contribution.layer[23] as { config: Record<string, unknown>; cb_config: string };
    expect(ov.config.renderMode).toBe("classbreak");
    expect(typeof ov.cb_config).toBe("string");
    expect(JSON.stringify(ov)).not.toContain('"classBreaks"');
    expect(d.contribution.widget[117]?.legendPanelEnabled).toBe(true);
    expect(d.contribution.widget[118]?.legendPanelEnabled).toBeUndefined();
    expect(d.aiEditedLayerIds.has(23)).toBe(true);
  });

  it("FOLD153-5: partial edits merge into the layer's current top-level config", () => {
    const track = foldOps([trackOp(), patchL(-1, { track: { lineWidth: 6 } })]).addedLayers[0];
    const tr = cbJson(track.track_config);
    expect(tr).toMatchObject({ trailSize: 6, xCol: "lon", yCol: "lat", headColor: ACCENT, trailColor: ACCENT });

    const pink = paletteColorAarrggbb(AI_PALETTE_NAMES[2])!;
    const recoloured = cbJson(foldOps([trackOp(), patchL(-1, { colour: AI_PALETTE_NAMES[2] })]).addedLayers[0].track_config);
    expect(recoloured).toMatchObject({ headColor: pink, trailColor: pink });

    const cb = foldOps([patchL(23, { renderMode: "classbreak", classBreaks: CB })]);
    const first = cbJson((cb.contribution.layer[23] as { cb_config: string }).cb_config);
    const turn1 = run([patchL(23, { renderMode: "classbreak", classBreaks: CB })]);
    const turn2 = evaluateTurn(b, turn1, [patchL(23, { classBreaks: { theme: "Set2" } })], { accentArgb: ACCENT });
    expect(turn2[0].result.status).toBe("applied");
    const second = cbJson((foldSession(b, [...turn1, ...turn2]).contribution.layer[23] as { cb_config: string }).cb_config);
    expect(second.breaks.map((r: { min?: number; max?: number }) => [r.min, r.max])).toEqual(first.breaks.map((r: { min?: number; max?: number }) => [r.min, r.max]));
    expect(second.breaks[0].color).not.toBe(first.breaks[0].color);

    const hm = foldOps([patchL(24, { colormap: "magma" })]);
    expect(hm.contribution.layer[24]).toEqual({ config: { colormap: "magma" } });
  });

  it("FOLD153-6: evaluation tracks the layer kind within a turn", () => {
    const [noBreaks] = run([layerOp(-1, 117, { renderMode: "classbreak", classBreaks: { column: "fare_amount", method: "quantile", count: 3 } })]);
    expect(noBreaks.result).toMatchObject({ status: "skipped", reason: "config_rejected", detail: "class breaks were not computed" });

    const [a, c] = run([patchL(23, { renderMode: "classbreak", classBreaks: CB }), patchL(23, { colormap: "plasma" })]);
    expect(a.result.status).toBe("applied");
    expect(c.result).toMatchObject({ status: "skipped", reason: "unsupported_target" });

    const [h] = run([patchL(23, { renderMode: "heatmap", colormap: "plasma" })]);
    expect(h.result.status).toBe("applied");

    const [t, p] = run([trackOp(), patchL(-1, { renderMode: "heatmap" })]);
    expect(t.result.status).toBe("applied");
    expect(p.result).toMatchObject({ status: "skipped", reason: "patch_rejected" });
  });

  it("FOLD153-7: an undone class-break add leaves no layer and no legend stamp", () => {
    const es = run([cbOp()]).map((e) => ({ ...e, undone: true as const }));
    const d = foldSession(b, es);
    expect(d.addedLayers).toHaveLength(0);
    expect(d.contribution.widget[117]?.legendPanelEnabled).toBeUndefined();
  });

  it("FOLD153-11: switching spatial mode drops stale wkt/wkb columns from the folded layer", () => {
    const toLatLon = foldOps([patchL(25, { spatialMode: "latlon", latColumn: "lat", lonColumn: "lon" })]);
    const cfg = (toLatLon.contribution.layer[25] as { config: Record<string, unknown> }).config;
    expect(cfg).toMatchObject({ spatialMode: "latlon", latColumn: "lat", lonColumn: "lon" });
    expect(cfg.wktColumn).toBeFalsy();
    expect(cfg.wkbColumn).toBeFalsy();

    const toTrack = foldOps([patchL(25, { spatialMode: "track", track: TRACK })]);
    const tcfg = (toTrack.contribution.layer[25] as { config: Record<string, unknown> }).config;
    expect(tcfg.wktColumn).toBeFalsy();
    expect(tcfg.wkbColumn).toBeFalsy();

    const temp = foldOps([layerOp(-1, 117, { renderMode: "raster", spatialMode: "wkt", latColumn: undefined, lonColumn: undefined, wktColumn: "geom" }), patchL(-1, { spatialMode: "latlon", latColumn: "lat", lonColumn: "lon" })]);
    expect(temp.addedLayers[0].config.wktColumn).toBeFalsy();
    expect(temp.addedLayers[0].config.latColumn).toBe("lat");
  });
});
