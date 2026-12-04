import { describe, it, expect } from "vitest";
import { parseTableStorage } from "../src/lib/showTableStorage";

describe("parseTableStorage", () => {
  it("TSTOR-1: shard key columns, not replicated, row count", () => {
    const body = { table_names: ["demo.trips"], properties: [{ zone_id: ["data", "shard_key"], fare: ["data"] }], table_descriptions: [[]], sizes: [5000000] };
    expect(parseTableStorage(body, "demo.trips")).toEqual({ shardKeys: ["zone_id"], replicated: false, rowCount: 5000000 });
  });

  it("TSTOR-2: REPLICATED description (any case) means replicated", () => {
    for (const d of ["REPLICATED", "replicated"]) {
      const body = { table_names: ["demo.z"], properties: [{ id: ["data"] }], table_descriptions: [[d]], sizes: [10] };
      expect(parseTableStorage(body, "demo.z")).toEqual({ shardKeys: [], replicated: true, rowCount: 10 });
    }
  });

  it("TSTOR-3: picks the index matching the table name, not index 0", () => {
    const body = {
      table_names: ["demo.a", "demo.b"],
      properties: [{ x: ["shard_key"] }, { y: ["shard_key"] }],
      table_descriptions: [[], ["REPLICATED"]],
      sizes: [1, 2],
    };
    expect(parseTableStorage(body, "demo.b")).toEqual({ shardKeys: ["y"], replicated: true, rowCount: 2 });
  });

  it("TSTOR-4: primary_key stands in when no shard_key; shard_key wins when both", () => {
    const pk = { table_names: ["demo.t"], properties: [{ id: ["primary_key"], v: ["data"] }], sizes: [3] };
    expect(parseTableStorage(pk, "demo.t")?.shardKeys).toEqual(["id"]);
    const both = { table_names: ["demo.t"], properties: [{ id: ["primary_key"], z: ["shard_key"] }], sizes: [3] };
    expect(parseTableStorage(both, "demo.t")?.shardKeys).toEqual(["z"]);
  });

  it("TSTOR-5: -1, missing or non-number sizes give rowCount null", () => {
    const base = { table_names: ["demo.t"], properties: [{ a: ["data"] }] };
    expect(parseTableStorage({ ...base, sizes: [-1] }, "demo.t")?.rowCount).toBeNull();
    expect(parseTableStorage(base, "demo.t")?.rowCount).toBeNull();
    expect(parseTableStorage({ ...base, sizes: ["5"] }, "demo.t")?.rowCount).toBeNull();
  });

  it("TSTOR-6: fail-open null on malformed or missing-table bodies", () => {
    for (const b of [null, "x", {}, { properties: [] }, { table_names: [], properties: [] }, { properties: ["bad"] }]) {
      expect(parseTableStorage(b, "demo.t")).toBeNull();
    }
  });

  it("TSTOR-7: marker is case-insensitive, column names keep casing", () => {
    const body = { table_names: ["demo.t"], properties: [{ ZoneId: ["SHARD_KEY"] }], sizes: [1] };
    expect(parseTableStorage(body, "demo.t")?.shardKeys).toEqual(["ZoneId"]);
  });
});
