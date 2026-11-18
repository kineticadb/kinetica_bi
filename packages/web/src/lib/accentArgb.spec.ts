import { afterEach, describe, expect, it } from "vitest";
import { readAccentArgb } from "./accentArgb";

afterEach(() => {
  document.documentElement.style.removeProperty("--accent");
});

describe("readAccentArgb", () => {
  it("ACC153-1: reads hex, rgb() and drops alpha from 8-digit hex", () => {
    document.documentElement.style.setProperty("--accent", "#12ab34");
    expect(readAccentArgb()).toBe("FF12AB34");
    document.documentElement.style.setProperty("--accent", "rgb(1, 2, 3)");
    expect(readAccentArgb()).toBe("FF010203");
    document.documentElement.style.setProperty("--accent", "#12ab3480");
    expect(readAccentArgb()).toBe("FF12AB34");
  });

  it("ACC153-2: empty or invalid falls back; a passed root is read", () => {
    expect(readAccentArgb()).toBe("FF7F40ED");
    document.documentElement.style.setProperty("--accent", "not-a-colour");
    expect(readAccentArgb()).toBe("FF7F40ED");
    const el = document.createElement("div");
    el.style.setProperty("--accent", "#010203");
    document.body.appendChild(el);
    expect(readAccentArgb(el)).toBe("FF010203");
    el.remove();
  });
});
