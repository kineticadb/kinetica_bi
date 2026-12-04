import { describe, it, expect } from "vitest";
import {
  aiColumnFitsRole, aiLayerColumnCandidates, aiLayerColumnProblem, aiTrackDefaults,
} from "./aiLayerColumns";

const TAXI = [
  { name: "vendor_id", type: "string" }, { name: "pickup_datetime", type: "timestamp" },
  { name: "pickup_longitude", type: "double" }, { name: "pickup_latitude", type: "double" },
  { name: "dropoff_longitude", type: "double" }, { name: "dropoff_latitude", type: "double" },
  { name: "fare_amount", type: "double" }, { name: "payment_type", type: "char16" },
  { name: "geom", type: "geometry" },
];
const TRACK = [
  { name: "X", type: "double" }, { name: "Y", type: "double" },
  { name: "TRACKID", type: "string" }, { name: "TIMESTAMP", type: "long" },
];

describe("aiLayerColumns", () => {
  it("LCOL-1: not-found reason matches the locked CONTEXT example", () => {
    expect(aiLayerColumnProblem({ role: "lon", name: "lng", found: false, candidates: aiLayerColumnCandidates("lon", TAXI, "lng") }))
      .toBe("Column 'lng' not found; needs a numeric longitude column. Candidates: pickup_longitude, dropoff_longitude");
  });
  it("LCOL-2: wrong type reason; char16 reads as text", () => {
    expect(aiLayerColumnProblem({ role: "lon", name: "vendor_id", found: true, actualType: "string", candidates: aiLayerColumnCandidates("lon", TAXI, "vendor_id") }))
      .toBe("Column 'vendor_id' is text; needs a numeric longitude column. Candidates: pickup_longitude, dropoff_longitude");
    expect(aiLayerColumnProblem({ role: "lon", name: "payment_type", found: true, actualType: "char16", candidates: [] }))
      .toContain("is text;");
  });
  it("LCOL-3: no candidates omits the Candidates clause", () => {
    const s = aiLayerColumnProblem({ role: "wkb", name: "a", found: false, candidates: [] });
    expect(s.endsWith("needs a geometry (WKB) column.")).toBe(true);
    expect(s).not.toContain("Candidates");
  });
  it("LCOL-4: cap at 5, fallback to table order, wanted excluded", () => {
    const m = Array.from({ length: 9 }, (_, i) => ({ name: `m${i + 1}`, type: "double" }));
    expect(aiLayerColumnCandidates("weight", m, "zz")).toEqual(["m1", "m2", "m3", "m4", "m5"]);
    const l = Array.from({ length: 7 }, (_, i) => ({ name: `lon_${i + 1}`, type: "double" }));
    expect(aiLayerColumnCandidates("lon", l)).toHaveLength(5);
    expect(aiLayerColumnCandidates("lon", l, "lon_1")).not.toContain("lon_1");
  });
  it("LCOL-5: role rules", () => {
    const yes: [any, string][] = [["wkt", "string"], ["wkt", "geometry"], ["wkb", "geometry"], ["trackOrder", "long"],
      ["trackOrder", "timestamp"], ["trackId", "string"], ["trackId", "long"], ["cbAttr", "char16"], ["cbAttr", "double"]];
    for (const [r, t] of yes) expect(aiColumnFitsRole(r, t), `${r}/${t}`).toBe(true);
    const no: [any, string][] = [["wkb", "string"], ["lat", "string"], ["trackId", "geometry"], ["cbAttr", "geometry"], ["trackOrder", "string"]];
    for (const [r, t] of no) expect(aiColumnFitsRole(r, t), `${r}/${t}`).toBe(false);
    for (const r of ["lat", "lon", "wkt", "wkb", "trackX", "trackY", "trackId", "trackOrder", "cbAttr", "weight"] as const)
      expect(aiColumnFitsRole(r, undefined)).toBeUndefined();
  });
  it("LCOL-6: order candidates list temporal first", () => {
    expect(aiLayerColumnCandidates("trackOrder", TAXI)[0]).toBe("pickup_datetime");
  });
  it("LCOL-7: track defaults keep table casing", () => {
    expect(aiTrackDefaults(TRACK)).toEqual({ xColumn: "X", yColumn: "Y", idColumn: "TRACKID", orderColumn: "TIMESTAMP" });
    expect(aiTrackDefaults([{ name: "x" }, { name: "y" }, { name: "trackid" }, { name: "timestamp" }]))
      .toEqual({ xColumn: "x", yColumn: "y", idColumn: "trackid", orderColumn: "timestamp" });
    expect(aiTrackDefaults(TAXI)).toEqual({});
  });
  it("LCOL-8: missing track default", () => {
    expect(aiLayerColumnProblem({ role: "trackId", found: false, candidates: ["vendor_id"] }))
      .toBe("No track id column given and the table has no 'TRACKID' column; needs a track id column (text or number). Candidates: vendor_id");
  });
});
