// 153: the theme accent as AARRGGBB for AI track colours; read once per turn so re-folds are deterministic.
import { colord } from "colord";
import { AI_ACCENT_FALLBACK_ARGB } from "./aiLayerBuild";

export function readAccentArgb(root?: HTMLElement): string {
  const el = root ?? document.documentElement;
  // applyBrandTokens sets --accent inline, which is what the computed value reflects in a browser;
  // reading the inline value first also holds where a stylesheet default shadows it (jsdom).
  const raw = (el.style.getPropertyValue("--accent") || getComputedStyle(el).getPropertyValue("--accent")).trim();
  if (!raw) return AI_ACCENT_FALLBACK_ARGB;
  const c = colord(raw);
  if (!c.isValid()) return AI_ACCENT_FALLBACK_ARGB;
  return "FF" + c.toHex().replace(/^#/, "").slice(0, 6).toUpperCase();
}
