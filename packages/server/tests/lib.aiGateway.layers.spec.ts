// 153-04: the gateway checks every map layer kind (point / class-break / track) by column role.
import { describe, it, expect, vi } from "vitest";
import { AI_CB_STAMPED_REASON } from "@kinetica-bi/shared";
import { checkAiOp, checkAiCandidate, opRepairKey, type GatewayDeps } from "../src/lib/ai/gateway";
import { createShadow } from "../src/lib/ai/shadow";
import { MUTATE_TOOLS } from "../src/lib/ai/tools/mutate";
import type { ClassBreakPort, ClassBreakRequest, GatewayResult, LiveSchemaPort, MutateTool } from "../src/lib/ai/tools/types";

const patchTool = MUTATE_TOOLS.find((t) => t.name === "patch") as MutateTool;

const T5 = { id: 5, schema: "demo", name: "trips", columns: [
  { name: "vendor_id", type: "string" }, { name: "pickup_datetime", type: "timestamp" },
  { name: "pickup_longitude", type: "double" }, { name: "pickup_latitude", type: "double" },
  { name: "dropoff_longitude", type: "double" }, { name: "dropoff_latitude", type: "double" },
  { name: "fare_amount", type: "double" }, { name: "payment_type", type: "char16" }] };
const T6 = { id: 6, schema: "demo", name: "track", columns: [
  { name: "X", type: "double" }, { name: "Y", type: "double" }, { name: "TRACKID", type: "string" },
  { name: "TIMESTAMP", type: "long" }, { name: "vehicle_type", type: "string" }] };
const live = (): LiveSchemaPort => ({
  describe: vi.fn(async (id: number) => {
    const t = [T5, T6].find((x) => x.id === id);
    return t ? { ok: true as const, table: t } : { ok: false as const };
  }),
});

const DV5 = { id: -5, name: "Geo view", baseTableId: 5, aggregated: false,
  columns: [{ name: "vlat", type: "double" }, { name: "vlon", type: "double" }] };
type Snap = Parameters<typeof createShadow>[0];
const snap = (o: Partial<Snap> = {}): Snap => ({
  widgets: [{ id: 10, type: "map", title: "Trips map" }],
  layers: [
    { id: 71, widgetId: 10, tableId: 5, renderMode: "raster", spatialMode: "latlon" },
    { id: 72, widgetId: 10, tableId: 6, renderMode: "raster", spatialMode: "track" },
    { id: 70, widgetId: 10, tableId: 5, renderMode: "heatmap" },
  ],
  dynamicViews: [DV5], filters: [], ...o,
}) as Snap;

const SENT_NUM = [{ min: 13371337.25, max: 13371338.5 }, { min: 13371338.5, max: 13371339 }];
const SENT_CAT = [{ value: "SENTINEL_CAT_7Q" }, { value: "SENTINEL_CAT_8Q" }];
const mkPort = (override?: (r: ClassBreakRequest) => ReturnType<ClassBreakPort["compute"]>) => {
  const calls: ClassBreakRequest[] = [];
  const port: ClassBreakPort = {
    compute: async (req) => {
      calls.push(req);
      if (override) return override(req);
      return req.method === "top_values"
        ? { ok: true, valsType: "categorical", breaks: SENT_CAT }
        : { ok: true, valsType: "numeric", breaks: SENT_NUM };
    },
  };
  return { port, calls };
};
const mk = (o: Partial<GatewayDeps> = {}, s: Snap = snap()): GatewayDeps => ({
  username: "ann", dashboardId: 1, shadow: createShadow(s), liveSchema: live(),
  getPermissions: vi.fn(() => new Set(["dashboards:view", "ai:use"])), canViewDashboard: vi.fn(() => true),
  dashboardTableIds: () => [5, 6],
  dynamicViewInfo: () => undefined, ...o,
});

const seen: GatewayResult[] = [];
const cand = async (d: GatewayDeps, op: Record<string, unknown>): Promise<GatewayResult> => {
  const r = await checkAiCandidate(d, op);
  seen.push(r);
  return r;
};
const viaPatch = async (d: GatewayDeps, targetId: number, changes: Record<string, unknown>): Promise<GatewayResult> => {
  const r = await checkAiOp(d, patchTool, JSON.stringify({ targetKind: "layer", targetId, changes }));
  seen.push(r);
  return r;
};
const reasonsOf = (r: GatewayResult) => (r.ok ? [] : r.reasons);
const point = (o: Record<string, unknown> = {}) => ({
  op: "add_layer", tempId: -2, widgetId: 10, tableId: 5, renderMode: "raster", spatialMode: "latlon",
  latColumn: "pickup_latitude", lonColumn: "pickup_longitude", ...o,
});
const cb = (o: Record<string, unknown> = {}) => point({ renderMode: "classbreak", classBreaks: { column: "fare_amount" }, ...o });
const track = (o: Record<string, unknown> = {}) => ({
  op: "add_layer", tempId: -2, widgetId: 10, tableId: 6, renderMode: "raster", spatialMode: "track", ...o,
});

describe("gateway: map layer kinds (153-04)", () => {
  it("GWL-1: point add is accepted and the shadow records its kind", async () => {
    const d = mk();
    const r = await cand(d, point({ style: { colour: "amber" } }));
    expect(r).toMatchObject({ ok: true, label: 'Added point layer to map "Trips map"' });
    expect(d.shadow.layers.get(-2)).toMatchObject({ renderMode: "raster", spatialMode: "latlon" });
  });

  it("GWL-2: unknown column is refused by role, nothing reaches the shadow", async () => {
    const d = mk();
    const r = await cand(d, point({ lonColumn: "lng" }));
    expect(r).toEqual({
      ok: false, stage: "live_schema",
      reasons: ["Column 'lng' not found; needs a numeric longitude column. Candidates: pickup_longitude, dropoff_longitude"],
      refKey: "col:5:lng", slot: "new:-2", label: expect.any(String), repairKey: "add_layer:5:raster:latlon",
    });
    expect(d.shadow.layers.has(-2)).toBe(false);
    expect(d.shadow.usedTempIds.has(-2)).toBe(false);
  });

  it("GWL-3: wrong type is refused with candidates; two bad columns give two reasons", async () => {
    const r = await cand(mk(), point({ latColumn: "vendor_id" }));
    expect(reasonsOf(r)).toEqual(["Column 'vendor_id' is text; needs a numeric latitude column. Candidates: pickup_latitude, dropoff_latitude"]);
    const two = await cand(mk(), point({ latColumn: "vendor_id", lonColumn: "lng" }));
    expect(reasonsOf(two)).toHaveLength(2);
    expect(two).toMatchObject({ refKey: "col:5:vendor_id" });
  });

  it("GWL-4: track columns default from the table; an unfillable role is refused, not guessed", async () => {
    const r = await cand(mk(), track());
    expect(r.ok).toBe(true);
    if (r.ok && r.op.op === "add_layer") {
      expect(r.op.track).toEqual({ xColumn: "X", yColumn: "Y", idColumn: "TRACKID", orderColumn: "TIMESTAMP" });
      expect(r.label).toBe('Added track layer to map "Trips map" (x X, y Y, tracks by TRACKID, ordered by TIMESTAMP)');
    }
    const bad = await cand(mk(), track({ tableId: 5 }));
    expect(bad).toMatchObject({ ok: false, stage: "live_schema" });
    const rs = reasonsOf(bad);
    expect(rs.some((x) => x.startsWith("No track id column given and the table has no 'TRACKID' column; needs a track id column (text or number). Candidates: "))).toBe(true);
    expect(rs.some((x) => x.startsWith("No order column given") && x.includes("Candidates: pickup_datetime"))).toBe(true);
    const ok = await cand(mk(), track({ tableId: 5, track: { idColumn: "vendor_id", orderColumn: "pickup_datetime", xColumn: "pickup_longitude", yColumn: "pickup_latitude" } }));
    expect(ok.ok).toBe(true);
  });

  it("GWL-5: class breaks are server-computed once and stamped on the op", async () => {
    const { port, calls } = mkPort();
    const r = await cand(mk({ classBreaks: port }), cb());
    expect(calls).toEqual([{ tableId: 5, column: "fare_amount", method: "quantile", count: 5 }]);
    expect(r.ok).toBe(true);
    if (r.ok && r.op.op === "add_layer") {
      expect(r.op.classBreaks).toMatchObject({ column: "fare_amount", method: "quantile", count: 5, theme: "YlOrRd", valsType: "numeric", breaks: SENT_NUM });
      expect(r.label).toBe('Added class-break layer to map "Trips map" (colour by fare_amount: 5 quantile classes, theme YlOrRd)');
      expect(r.label).not.toContain("13371337");
      expect(r.label).not.toContain("SENTINEL");
    }
    const c2 = mkPort();
    const cat = await cand(mk({ classBreaks: c2.port }), cb({ classBreaks: { column: "payment_type" } }));
    expect(c2.calls[0]).toMatchObject({ method: "top_values" });
    if (cat.ok && cat.op.op === "add_layer") expect(cat.op.classBreaks).toMatchObject({ method: "top_values", valsType: "categorical", theme: "Dark2" });
    else throw new Error("categorical add refused");
    const c3 = mkPort();
    const tc = await cand(mk({ classBreaks: c3.port }), track({ renderMode: "classbreak", classBreaks: { column: "vehicle_type" } }));
    expect(tc.ok).toBe(true);
    if (tc.ok) {
      expect(tc.label).toContain("(x X, y Y, tracks by TRACKID, ordered by TIMESTAMP) (colour by vehicle_type: 5 top values, theme Dark2)");
    }
  });

  it("GWL-6: class-break failures stay value-free and skip the port when columns are bad", async () => {
    const tooFew = "column fare_amount has too few distinct values for classes; use another column or a point layer";
    const a = mkPort(async () => ({ ok: false, reason: tooFew }));
    const r = await cand(mk({ classBreaks: a.port }), cb());
    expect(r).toMatchObject({ ok: false, stage: "live_schema", reasons: [tooFew], refKey: "col:5:fare_amount" });
    const none = await cand(mk(), cb());
    expect(reasonsOf(none)).toEqual(["class breaks are not available here"]);
    const b = mkPort();
    const q = await cand(mk({ classBreaks: b.port }), cb({ classBreaks: { column: "payment_type", method: "quantile" } }));
    expect(reasonsOf(q)).toEqual(["Column 'payment_type' is text; quantile needs a numeric column. Use method top_values."]);
    const bad = await cand(mk({ classBreaks: b.port }), cb({ classBreaks: { column: "fare" } }));
    expect(reasonsOf(bad).join(" ")).toContain("needs a numeric or text column");
    expect(b.calls).toHaveLength(0);
  });

  it("GWL-7: the model can never supply break values; a stamped Apply re-check skips the port", async () => {
    const { port, calls } = mkPort();
    const d = mk({ classBreaks: port });
    const r = await viaPatch(d, 71, { renderMode: "classbreak", classBreaks: { column: "fare_amount", breaks: [{ min: 0, max: 1 }, { min: 1, max: 2 }] } });
    expect(r).toMatchObject({ ok: false, stage: "shape", reasons: [AI_CB_STAMPED_REASON] });
    const stamped = cb({ classBreaks: { column: "fare_amount", method: "quantile", count: 5, theme: "YlOrRd", valsType: "numeric", breaks: [{ min: 0, max: 1 }, { min: 1, max: 2 }] } });
    const ok = await cand(d, stamped);
    expect(ok.ok).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("GWL-8: class breaks need a table; view-bound columns come from the view only", async () => {
    const { port, calls } = mkPort();
    const r = await cand(mk({ classBreaks: port }), cb({ dynamicViewId: -5, tableId: undefined, latColumn: "vlat", lonColumn: "vlon", classBreaks: { column: "vlat" } }));
    expect(r).toMatchObject({ ok: false, stage: "allow_list", reasons: ["class breaks need a table; pass tableId instead of dynamicViewId"] });
    expect(calls).toHaveLength(0);
    const v = await cand(mk(), point({ dynamicViewId: -5, tableId: undefined, latColumn: "vlat", lonColumn: "lng" }));
    expect(reasonsOf(v)).toEqual(["Column 'lng' not found; needs a numeric longitude column. Candidates: vlon"]);
  });

  it("GWL-9: a patch is judged by the layer's kind after the patch", async () => {
    const { port, calls } = mkPort();
    const d = mk({ classBreaks: port });
    const r = await viaPatch(d, 71, { renderMode: "classbreak", classBreaks: { column: "fare_amount" } });
    expect(r).toMatchObject({ ok: true, label: "Changed layer 71 to a class-break layer (colour by fare_amount: 5 quantile classes, theme YlOrRd)" });
    expect(calls).toEqual([{ tableId: 5, column: "fare_amount", method: "quantile", count: 5 }]);
    const next = await viaPatch(d, 71, { colormap: "plasma" });
    expect(next).toMatchObject({ ok: false, stage: "allow_list", reasons: ["colormap doesn't apply to a class-break layer"] });
    expect((await viaPatch(d, 71, { renderMode: "heatmap", colormap: "plasma" })).ok).toBe(true);
  });

  it("GWL-10: track edits and switching to track", async () => {
    const d = mk();
    expect((await viaPatch(d, 72, { track: { lineWidth: 5 } })).ok).toBe(true);
    const h = await viaPatch(mk(), 72, { renderMode: "heatmap" });
    expect(h).toMatchObject({ ok: false, stage: "allow_list", reasons: ["a track layer can't be a heatmap; send spatialMode latlon, wkt or wkb with its columns"] });
    const s = await viaPatch(mk(), 71, { spatialMode: "track" });
    expect(s).toMatchObject({ ok: false, stage: "live_schema" });
    expect(reasonsOf(s).some((x) => x.startsWith("No track id column given and the table has no 'TRACKID' column"))).toBe(true);
    const bad = await viaPatch(mk(), 71, { spatialMode: "track", track: { idColumn: "lng" } });
    expect(reasonsOf(bad).some((x) => x.startsWith("Column 'lng' not found; needs a track id column (text or number)."))).toBe(true);
  });

  it("GWL-11: host wording follows the layer kind", async () => {
    const noMap = snap({ widgets: [{ id: 3, type: "bar", title: "Fares", tableId: 5 }], layers: [] });
    const r = await cand(mk({}, noMap), point({ widgetId: undefined }));
    expect(r).toMatchObject({ ok: false, stage: "reference", reasons: ["no map on this dashboard; add a map widget first (add_widget type map), then add the point layer to its tempId"] });
    const hm = await cand(mk({}, noMap), point({ widgetId: undefined, renderMode: "heatmap" }));
    expect(reasonsOf(hm)).toEqual(["no map on this dashboard; add a map widget first (add_widget type map), then add the heatmap layer to its tempId"]);
    const two = snap({ widgets: [{ id: 10, type: "map", title: "Map A" }, { id: 11, type: "map", title: "Map B" }], layers: [] });
    const ask = await cand(mk({}, two), point({ widgetId: undefined }));
    expect(ask).toMatchObject({ ok: false, stage: "clarification", clarification: { kind: "choose_map", question: "Which map should get the point layer?" } });
    const askHm = await cand(mk({}, two), point({ widgetId: undefined, renderMode: "heatmap" }));
    expect(askHm).toMatchObject({ clarification: { question: "Which map should get the heatmap?" } });
  });

  it("GWL-12: heatmap weight column is checked by role", async () => {
    const r = await viaPatch(mk(), 70, { valueColumn: "fares" });
    expect(r).toMatchObject({ ok: false, stage: "live_schema" });
    const m = reasonsOf(r)[0];
    expect(m.startsWith("Column 'fares' not found; needs a numeric weight column. Candidates: ")).toBe(true);
    expect(m).toContain("fare_amount");
  });

  it("GWL-13: opRepairKey keys adds only", () => {
    expect(opRepairKey(point() as never)).toBe("add_layer:5:raster:latlon");
    expect(opRepairKey({ op: "patch", action: { target: { kind: "layer", id: 71 }, configPatch: { visible: false } } })).toBeUndefined();
  });

  it("GWL-14: no computed value leaks into any label or reason", () => {
    expect(seen.length).toBeGreaterThan(10);
    for (const r of seen) {
      const j = JSON.stringify(r.ok ? { label: r.label } : { reasons: r.reasons, label: r.label });
      expect(j).not.toContain("13371337");
      expect(j).not.toContain("SENTINEL");
    }
  });
});
