// 153-08: the accent is captured when an answer is applied, so AI track colours are stable across re-folds.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { useAiSessionStore, setAiDvSink, setAiFilterSink } from "./aiSessionStore";
import { baselineFixture, addWidgetOp } from "../test/aiSessionHarness";

const st = () => useAiSessionStore.getState();
const base = baselineFixture();
const trackAdd = {
  op: "add_layer", tempId: -1, widgetId: 42, tableId: 5, renderMode: "raster", spatialMode: "track",
  track: { xColumn: "lon", yColumn: "lat", idColumn: "vendor_id", orderColumn: "fare_amount" },
};

beforeEach(() => {
  setAiDvSink(null);
  setAiFilterSink(null);
  st().reset();
});
afterEach(() => {
  document.documentElement.style.removeProperty("--accent");
});

describe("aiSessionStore accent capture (153-08)", () => {
  it("FOLD153-10: the accent at apply time is stored on the entry and survives a later accent change", () => {
    document.documentElement.style.setProperty("--accent", "#0a0b0c");
    const { turnId } = st().applyTurn({ prompt: "tracks", ops: [trackAdd] }, base);
    expect(st().turns[0].entries[0].accentArgb).toBe("FF0A0B0C");
    expect(JSON.parse(st().derived.addedLayers[0].track_config as string).headColor).toBe("FF0A0B0C");

    document.documentElement.style.setProperty("--accent", "#ff0000");
    st().applyTurn({ prompt: "more", ops: [addWidgetOp(-2)] }, base);
    st().setEntriesUndone([{ turnId: st().turns[1].id, entryIndex: 0 }], true, base);
    st().setEntriesUndone([{ turnId: st().turns[1].id, entryIndex: 0 }], false, base);
    expect(turnId).toBe(st().turns[0].id);
    expect(JSON.parse(st().derived.addedLayers[0].track_config as string).headColor).toBe("FF0A0B0C");
  });
});
