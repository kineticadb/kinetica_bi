import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// 156 D4 (owning phase 155): in a narrow AI tile (Generate's default AI column) Send + Find insights took the
// whole ask row and squeezed the textarea to ~30 px. jsdom has no layout, so these pin the structural
// precondition; the look itself is an operator check (narrow tile, light and dark).
const css = readFileSync(join(__dirname, "AiWidget.css"), "utf8");
const rule = (selector: string): string => {
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = css.match(new RegExp(`(?:^|\\n)${esc}\\s*\\{([^}]*)\\}`));
  return m ? m[1] : "";
};

describe("AI ask row in a narrow tile (156 D4)", () => {
  it("AIW156-1: the ask row wraps, so the buttons drop below the textarea instead of squeezing it", () => {
    expect(rule(".ai-chat-input")).toMatch(/flex-wrap:\s*wrap/);
  });

  it("AIW156-2: the textarea keeps a usable minimum width before the row wraps", () => {
    const m = rule(".ai-chat-textarea").match(/flex:\s*1\s+1\s+(\d+(?:\.\d+)?)rem/);
    expect(m).not.toBeNull();
    expect(Number(m![1])).toBeGreaterThanOrEqual(8);
  });

  it("AIW156-3: ask-row buttons never wrap their own label (\"Find insights\" on two lines)", () => {
    expect(rule(".ai-chat-input > button")).toMatch(/white-space:\s*nowrap/);
  });

  it("AIW156-5: every ask box keeps its placeholder on one line with an ellipsis (not only the small tile)", () => {
    expect(rule(".ai-chat-textarea::placeholder")).toMatch(/white-space:\s*nowrap/);
    expect(rule(".ai-chat-textarea::placeholder")).toMatch(/text-overflow:\s*ellipsis/);
  });

  it("AIW156-4: the small tile's one-line bar does not wrap", () => {
    expect(rule(".ai-tile-bar .ai-chat-input")).toMatch(/flex-wrap:\s*nowrap/);
  });
});
