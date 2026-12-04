import { describe, expect, it } from "vitest";
import { AI_CB_DEFAULT_THEME, AI_CB_THEMES, AI_POINT_SHAPES, type AiOp } from "@kinetica-bi/shared";
import {
  aiAddLayerTopLevel,
  aiCbConfigJson,
  aiLayerPatchOverlay,
  aiSessionLayerConfig,
} from "./aiLayerBuild";
import { paletteColorAarrggbb } from "./aiPalette";
import { getCbColorTheme, seriesThemeColors } from "./cbColorThemes";
import { coalesceCbConfig, isCbConfigConfigured } from "./cbConfig";
import { coalesceTrackConfig } from "./trackConfig";
import { makeAiHeatmapLayerConfig } from "./layerDefaults";
import { POINT_SHAPES } from "./wmsUrlBuilder";

type AddLayerOp = Extract<AiOp, { op: "add_layer" }>;
const base = { op: "add_layer", tempId: -2, widgetId: -1, tableId: 5 } as const;
const numericCb = {
  column: "fare_amount",
  valsType: "numeric",
  theme: "YlOrRd",
  breaks: [{ min: 0, max: 10 }, { min: 10, max: 20 }, { min: 20, max: 31 }],
} as const;
const trackOp = (extra: Partial<AddLayerOp> = {}): AddLayerOp => ({
  ...base,
  renderMode: "raster",
  spatialMode: "track",
  track: { xColumn: "X", yColumn: "Y", idColumn: "TRACKID", orderColumn: "TIMESTAMP" },
  ...extra,
}) as AddLayerOp;
const ctx = { accentArgb: "FF112233" };

describe("aiLayerBuild", () => {
  it("ALBLD-1: raster config and unchanged heatmap config", () => {
    const op = {
      ...base, renderMode: "raster", spatialMode: "latlon", latColumn: "lat", lonColumn: "lon",
      style: { colour: "amber", pointSize: 8, opacity: 0.5 },
    } as AddLayerOp;
    const cfg = aiSessionLayerConfig(op);
    expect(cfg.renderMode).toBe("raster");
    expect(cfg.latColumn).toBe("lat");
    expect(cfg.pointColor).toBe(paletteColorAarrggbb("amber"));
    expect(cfg.pointSize).toBe(8);
    expect(cfg.pointShape).toBe("circle");
    expect(cfg.POINTOPACITY).toBe(50);
    expect(cfg.name).toBe("AI points");
    const hm = { ...base, renderMode: "heatmap", spatialMode: "latlon", latColumn: "a", lonColumn: "b", style: { colormap: "plasma" } } as AddLayerOp;
    expect(aiSessionLayerConfig(hm)).toEqual(
      makeAiHeatmapLayerConfig({ spatialMode: "latlon", latColumn: "a", lonColumn: "b", style: { colormap: "plasma" } }),
    );
  });

  it("ALBLD-2: class-break JSON", () => {
    const json = aiCbConfigJson(numericCb as never)!;
    const p = JSON.parse(json);
    expect(p.attr).toBe("fare_amount");
    expect(p.includeOtherBucket).toBe(true);
    expect(p.breaks).toHaveLength(4);
    expect(p.breaks.slice(0, 3).map((r: { color: string }) => r.color)).toEqual(
      seriesThemeColors(getCbColorTheme("YlOrRd")!, 3),
    );
    expect(p.breaks[3]).toMatchObject({ value: "<other>", min: 0, max: 0, color: "FF6B7280" });
    for (const r of p.breaks) {
      expect(r.pointSize).toBe(5);
      expect(r.pointShape).toBe("circle");
      expect(r.shapeLineWidth).toBe(1);
      expect(r.shapeFillColor.startsWith("CC")).toBe(true);
    }
    expect(isCbConfigConfigured(coalesceCbConfig(json))).toBe(true);
    const cat = JSON.parse(aiCbConfigJson({ column: "c", valsType: "categorical", breaks: [{ value: "a" }, { value: "b" }] } as never)!);
    expect(cat.breaks.slice(0, 2).map((r: { color: string }) => r.color)).toEqual(
      seriesThemeColors(getCbColorTheme(AI_CB_DEFAULT_THEME.categorical)!, 2),
    );
    expect(cat.breaks[2].value).toBe("<other>");
    expect(aiCbConfigJson({ column: "c", valsType: "numeric" } as never)).toBeNull();
    expect(aiCbConfigJson({ column: "c", valsType: "numeric", breaks: [{ min: 0, max: 1 }] } as never)).toBeNull();
    expect(aiCbConfigJson({ column: "c", breaks: [{ min: 0, max: 1 }, { min: 1, max: 2 }] } as never)).toBeNull();
  });

  it("ALBLD-3: track JSON and top level", () => {
    const top = aiAddLayerTopLevel(trackOp(), ctx);
    expect(top.cb_config).toBeNull();
    expect(JSON.parse(top.track_config!)).toMatchObject({
      enabled: true, xCol: "X", yCol: "Y", trackIdAttr: "TRACKID", trackOrderAttr: "TIMESTAMP",
      headColor: "FF112233", trailColor: "FF112233", headSize: 10, trailSize: 3,
    });
    const teal = paletteColorAarrggbb("teal");
    const t2 = JSON.parse(aiAddLayerTopLevel(trackOp({ style: { colour: "teal" } } as never), ctx).track_config!);
    expect(t2.headColor).toBe(teal);
    expect(t2.trailColor).toBe(teal);
    const both = aiAddLayerTopLevel(trackOp({ renderMode: "classbreak", classBreaks: numericCb } as never), ctx);
    expect(both.cb_config).not.toBeNull();
    expect(both.track_config).not.toBeNull();
    const cfg = aiSessionLayerConfig(trackOp());
    expect(cfg).toMatchObject({ spatialMode: "track", latColumn: "", lonColumn: "", name: "AI tracks" });
  });

  const rasterCur = { config: { renderMode: "raster", spatialMode: "latlon", pointSize: 5, pointShape: "circle" }, cb_config: null, track_config: null };

  it("ALBLD-4: patch overlay kinds", () => {
    const o = aiLayerPatchOverlay({ renderMode: "classbreak", classBreaks: numericCb }, rasterCur, ctx);
    expect(o.renderMode).toBe("classbreak");
    expect(typeof o.cb_config).toBe("string");
    expect(o).not.toHaveProperty("classBreaks");
    const hmCur = { config: { renderMode: "heatmap", spatialMode: "latlon" }, cb_config: null, track_config: null };
    const patch = { renderMode: "heatmap", colormap: "plasma", opacity: 0.4 };
    expect(aiLayerPatchOverlay(patch, hmCur, ctx)).toEqual(patch);
  });

  it("ALBLD-5: patch overlay track", () => {
    const track = { xColumn: "X", yColumn: "Y", idColumn: "TRACKID", orderColumn: "TIMESTAMP" };
    const o = aiLayerPatchOverlay({ spatialMode: "track", track }, rasterCur, { accentArgb: "FF445566" });
    expect(o.latColumn).toBe("");
    expect(o.lonColumn).toBe("");
    const tc = JSON.parse(o.track_config as string);
    expect(tc.headColor).toBe("FF445566");
    expect(tc.trailColor).toBe("FF445566");
    const curTrack = {
      config: { renderMode: "raster", spatialMode: "track" },
      cb_config: null,
      track_config: JSON.stringify({ enabled: true, xCol: "X", yCol: "Y", trackIdAttr: "I", trackOrderAttr: "T", headColor: "FFAABBCC", trailColor: "FFAABBCC", trailSize: 3 }),
    };
    const o2 = coalesceTrackConfig(aiLayerPatchOverlay({ track: { lineWidth: 6 } }, curTrack, ctx).track_config as string);
    expect(o2).toMatchObject({ headColor: "FFAABBCC", trailColor: "FFAABBCC", xCol: "X", trailSize: 6 });
    const o3 = aiLayerPatchOverlay({ colour: "pink" }, curTrack, ctx);
    const t3 = JSON.parse(o3.track_config as string);
    expect(t3.headColor).toBe(paletteColorAarrggbb("pink"));
    expect(t3.trailColor).toBe(paletteColorAarrggbb("pink"));
    expect(o3).not.toHaveProperty("pointColor");
    const o4 = aiLayerPatchOverlay({ spatialMode: "latlon", latColumn: "a", lonColumn: "b" }, curTrack, ctx);
    expect(o4.track_config).toBeNull();
  });

  it("ALBLD-6: theme-only and size edits", () => {
    const cb = aiCbConfigJson(numericCb as never)!;
    const cur = { config: { renderMode: "classbreak", spatialMode: "latlon", pointSize: 5, pointShape: "circle" }, cb_config: cb, track_config: null };
    const o = aiLayerPatchOverlay({ classBreaks: { theme: "Set2" } }, cur, ctx);
    const rows = JSON.parse(o.cb_config as string).breaks;
    expect(rows.slice(0, 3).map((r: { color: string }) => r.color)).toEqual(seriesThemeColors(getCbColorTheme("Set2")!, 3));
    expect(rows[3].color).toBe("FF6B7280");
    expect(rows[1]).toMatchObject({ min: 10, max: 20 });
    const o2 = aiLayerPatchOverlay({ pointSize: 9 }, cur, ctx);
    expect(o2.pointSize).toBe(9);
    for (const r of JSON.parse(o2.cb_config as string).breaks) expect(r.pointSize).toBe(9);
  });

  it("ALBLD-7: drift", () => {
    for (const id of AI_CB_THEMES) expect(getCbColorTheme(id), id).toBeDefined();
    for (const s of AI_POINT_SHAPES) expect(POINT_SHAPES).toContain(s);
    for (const id of Object.values(AI_CB_DEFAULT_THEME)) expect(getCbColorTheme(id)).toBeDefined();
  });

  it("ALBLD-8: no hash colour from the model", () => {
    const o = aiLayerPatchOverlay({ colour: "amber", pointSize: 7, classBreaks: numericCb, renderMode: "classbreak" }, rasterCur, ctx);
    expect(JSON.stringify(o)).not.toContain("#");
    const cfg = aiSessionLayerConfig({ ...base, renderMode: "raster", spatialMode: "latlon", latColumn: "a", lonColumn: "b", style: { colour: "amber" } } as AddLayerOp);
    expect(JSON.stringify(cfg)).not.toContain("#");
  });
});
