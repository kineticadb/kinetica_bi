// 153: AI layer ops -> the designer's stored layer shapes. cb_config/track_config are TOP-LEVEL JSON strings (never layer.config.*). Colours come from theme names, the palette or the accent - never from the model.
import {
  AI_CB_DEFAULT_THEME,
  AI_CB_OTHER,
  type AiClassBreaks,
  type AiOp,
  type AiTrack,
} from "@kinetica-bi/shared";
import { paletteColorAarrggbb } from "./aiPalette";
import { getCbColorTheme, seriesThemeColors } from "./cbColorThemes";
import { coalesceCbConfig, isCbConfigConfigured, type CbBreak } from "./cbConfig";
import { joinAARRGGBB, rgbFromAARRGGBB } from "./colorHex";
import { DEFAULT_LAYER_CONFIG, makeAiHeatmapLayerConfig } from "./layerDefaults";
import { coalesceTrackConfig, TRACK_DEFAULTS, type TrackConfig } from "./trackConfig";

type AddLayerOp = Extract<AiOp, { op: "add_layer" }>;

export const AI_CB_OTHER_COLOR = "FF6B7280";
export const AI_ACCENT_FALLBACK_ARGB = "FF7F40ED";
export type AiLayerBuildCtx = { accentArgb: string };

// Same value as the designer's SHAPE_FILL_ALPHA (CbConfigForm.tsx, private there): fill ~80% opaque.
const SHAPE_FILL_ALPHA = "CC";

export function aiSessionLayerConfig(op: AddLayerOp): Record<string, unknown> {
  if (op.renderMode === "heatmap" && op.spatialMode !== "track") {
    return makeAiHeatmapLayerConfig({
      spatialMode: op.spatialMode as "latlon" | "wkt" | "wkb",
      latColumn: op.latColumn,
      lonColumn: op.lonColumn,
      wktColumn: op.wktColumn,
      wkbColumn: op.wkbColumn,
      name: op.name,
      style: op.style,
    });
  }
  const s = op.style ?? {};
  const isTrack = op.spatialMode === "track";
  const cfg: Record<string, unknown> = {
    ...DEFAULT_LAYER_CONFIG,
    name: op.name ?? (isTrack ? "AI tracks" : op.renderMode === "classbreak" ? "AI class breaks" : "AI points"),
    // the designer coerces heatmap -> raster under track mode
    renderMode: isTrack && op.renderMode === "heatmap" ? "raster" : op.renderMode,
    spatialMode: op.spatialMode,
    pointColor: (s.colour ? paletteColorAarrggbb(s.colour) : undefined) ?? DEFAULT_LAYER_CONFIG.pointColor,
    pointSize: s.pointSize ?? 5,
    pointShape: s.pointShape ?? "circle",
    POINTOPACITY: Math.round((s.opacity ?? 1) * 100),
    visible: true,
  };
  if (isTrack) {
    cfg.latColumn = "";
    cfg.lonColumn = "";
  } else if (op.spatialMode === "latlon") {
    cfg.latColumn = op.latColumn;
    cfg.lonColumn = op.lonColumn;
  } else if (op.spatialMode === "wkt") {
    cfg.wktColumn = op.wktColumn;
  } else {
    cfg.wkbColumn = op.wkbColumn;
  }
  return cfg;
}

type RowStyle = { pointSize?: number; pointShape?: string };

function rowAdvanced(color: string, style?: RowStyle): Partial<CbBreak> {
  return {
    color,
    label: "",
    pointSize: style?.pointSize ?? 5,
    pointShape: style?.pointShape ?? "circle",
    shapeLineWidth: 1,
    shapeLineColor: color,
    shapeFillColor: joinAARRGGBB(SHAPE_FILL_ALPHA, rgbFromAARRGGBB(color)),
  };
}

function themeFor(cb: AiClassBreaks, valsType: "numeric" | "categorical") {
  return (cb.theme && getCbColorTheme(cb.theme)) || getCbColorTheme(AI_CB_DEFAULT_THEME[valsType])!;
}

export function aiCbConfigJson(cb: AiClassBreaks | undefined, style?: RowStyle): string | null {
  if (!cb || !cb.column || !cb.valsType || !cb.breaks || cb.breaks.length < 2) return null;
  const valsType = cb.valsType;
  const colours = seriesThemeColors(themeFor(cb, valsType), cb.breaks.length);
  const rows: Record<string, unknown>[] = cb.breaks.map((b, i) =>
    "value" in b
      ? { value: b.value, ...rowAdvanced(colours[i], style) }
      : { value: 0, min: b.min, max: b.max, ...rowAdvanced(colours[i], style) },
  );
  rows.push(
    valsType === "numeric"
      ? { value: AI_CB_OTHER, min: 0, max: 0, ...rowAdvanced(AI_CB_OTHER_COLOR, style) }
      : { value: AI_CB_OTHER, ...rowAdvanced(AI_CB_OTHER_COLOR, style) },
  );
  return JSON.stringify({ attr: cb.column, valsType, breaks: rows, includeOtherBucket: true });
}

export function aiTrackConfigJson(
  track: AiTrack | undefined,
  colours: { head?: string; trail?: string },
  base?: TrackConfig,
): string {
  const b = base ?? ({} as Partial<TrackConfig>);
  const out: TrackConfig = {
    headShape: TRACK_DEFAULTS.headShape,
    markerColor: TRACK_DEFAULTS.markerColor,
    markerShape: TRACK_DEFAULTS.markerShape,
    markerSize: TRACK_DEFAULTS.markerSize,
    ...b,
    enabled: true,
    xCol: track?.xColumn ?? b.xCol,
    yCol: track?.yColumn ?? b.yCol,
    trackIdAttr: track?.idColumn ?? b.trackIdAttr,
    trackOrderAttr: track?.orderColumn ?? b.trackOrderAttr,
    headSize: track?.headSize ?? b.headSize ?? TRACK_DEFAULTS.headSize,
    trailSize: track?.lineWidth ?? b.trailSize ?? TRACK_DEFAULTS.trailSize,
    headColor: colours.head ?? b.headColor,
    trailColor: colours.trail ?? b.trailColor,
  };
  return JSON.stringify(out);
}

export function aiAddLayerTopLevel(
  op: AddLayerOp,
  ctx: AiLayerBuildCtx,
): { cb_config: string | null; track_config: string | null } {
  const c = (op.style?.colour ? paletteColorAarrggbb(op.style.colour) : undefined) ?? ctx.accentArgb;
  return {
    cb_config: op.renderMode === "classbreak" ? aiCbConfigJson(op.classBreaks, op.style) : null,
    track_config: op.spatialMode === "track" ? aiTrackConfigJson(op.track, { head: c, trail: c }) : null,
  };
}

const PASS_THROUGH = [
  "name", "visible", "colormap", "reverseColormap", "blurRadius", "opacity", "valueColumn",
  "renderMode", "spatialMode", "latColumn", "lonColumn", "wktColumn", "wkbColumn", "pointSize", "pointShape",
] as const;

export function aiLayerPatchOverlay(
  patch: Record<string, unknown>,
  current: { config: Record<string, unknown>; cb_config: string | null; track_config: string | null },
  ctx: AiLayerBuildCtx,
): Record<string, unknown> {
  const cfg = current.config;
  const out: Record<string, unknown> = {};
  for (const k of PASS_THROUGH) if (patch[k] !== undefined) out[k] = patch[k];

  const rm = (patch.renderMode ?? cfg.renderMode) as string | undefined;
  const sm = (patch.spatialMode ?? cfg.spatialMode) as string | undefined;
  const wasTrack = cfg.spatialMode === "track";
  const palette = typeof patch.colour === "string" ? paletteColorAarrggbb(patch.colour) : undefined;
  const track = patch.track as AiTrack | undefined;
  const cb = patch.classBreaks as AiClassBreaks | undefined;

  if (sm === "track") {
    if (!wasTrack) {
      out.latColumn = "";
      out.lonColumn = "";
      const c = palette ?? ctx.accentArgb;
      out.track_config = aiTrackConfigJson(track, { head: c, trail: c }, undefined);
    } else if (track || palette) {
      out.track_config = aiTrackConfigJson(
        track,
        palette ? { head: palette, trail: palette } : {},
        coalesceTrackConfig(current.track_config),
      );
    }
  } else if (palette) {
    out.pointColor = palette;
  }
  if (wasTrack && patch.spatialMode && patch.spatialMode !== "track") out.track_config = null;
  // 153-08: the designer's spatial-mode switch clears every column the new mode doesn't use; stale wkt/wkb must not survive into Keep
  if (patch.spatialMode !== undefined && patch.spatialMode !== cfg.spatialMode) {
    const used: Record<string, string[]> = { latlon: ["latColumn", "lonColumn"], wkt: ["wktColumn"], wkb: ["wkbColumn"], track: [] };
    for (const col of ["latColumn", "lonColumn", "wktColumn", "wkbColumn"]) {
      if (!(used[patch.spatialMode as string] ?? []).includes(col)) out[col] = "";
    }
  }

  const size = (patch.pointSize ?? cfg.pointSize) as number | undefined;
  const shape = (patch.pointShape ?? cfg.pointShape) as string | undefined;
  if (cb?.breaks) {
    const json = aiCbConfigJson(cb, { pointSize: size, pointShape: shape });
    if (json) out.cb_config = json;
  } else {
    const cur = coalesceCbConfig(current.cb_config);
    if (isCbConfigConfigured(cur)) {
      const recolour = !!cb?.theme;
      const resize = rm === "classbreak" && (patch.pointSize !== undefined || patch.pointShape !== undefined);
      if (recolour || resize) {
        const valueRows = cur.breaks.filter((r) => r.value !== AI_CB_OTHER).length;
        const colours = recolour ? seriesThemeColors(themeFor(cb!, cur.valsType), valueRows) : [];
        let vi = 0;
        const breaks = cur.breaks.map((r) => {
          const next: CbBreak = { ...r };
          if (recolour && r.value !== AI_CB_OTHER) {
            const color = colours[vi++];
            Object.assign(next, { color, shapeLineColor: color, shapeFillColor: joinAARRGGBB(SHAPE_FILL_ALPHA, rgbFromAARRGGBB(color)) });
          }
          if (resize) {
            if (patch.pointSize !== undefined) next.pointSize = patch.pointSize as number;
            if (patch.pointShape !== undefined) next.pointShape = patch.pointShape as string;
          }
          return next;
        });
        out.cb_config = JSON.stringify({ ...cur, breaks });
      }
    }
  }
  return out;
}
