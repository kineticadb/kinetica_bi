/**
 * lib.geocodeGate.spec.ts — Phase 162 Plan 02 (ADDR-V24-04)
 *
 * The public-Nominatim rate gate (>= 1100 ms between upstream starts, slot reserved
 * synchronously, > 3 s wait refused as busy) and the TTL LRU cache. Injected clock,
 * no vi fake timers.
 */
import { describe, it, expect } from "vitest";
import { createRateGate } from "../src/lib/geocode/rateGate";
import { createTtlLru } from "../src/lib/geocode/ttlLru";
import { GeocodeError } from "../src/lib/geocode/geocodeService";

const T0 = 1_000_000;

/** A fake clock whose sleeps resolve only when drained, in wake-time order (like real timers). */
function scheduledClock() {
  const clock = { t: T0 };
  const slept: number[] = [];
  const pending: Array<{ at: number; resolve: () => void }> = [];
  const now = () => clock.t;
  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      slept.push(ms);
      pending.push({ at: clock.t + ms, resolve });
    });
  const drain = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
    while (pending.length) {
      pending.sort((a, b) => a.at - b.at);
      const next = pending.shift()!;
      clock.t = Math.max(clock.t, next.at);
      next.resolve();
      for (let i = 0; i < 10; i++) await Promise.resolve();
    }
  };
  return { clock, slept, now, sleep, drain };
}

describe("public Nominatim rate gate", () => {
  it("GEOGATE-1: three calls fired in the same tick start 1100 ms apart", async () => {
    const c = scheduledClock();
    const gate = createRateGate({ minIntervalMs: 1100, maxWaitMs: 3000, now: c.now, sleep: c.sleep });
    const starts: number[] = [];
    const ps = [1, 2, 3].map((i) => gate.run(async () => { starts.push(c.clock.t); return i; }));
    await c.drain();
    expect(await Promise.all(ps)).toEqual([1, 2, 3]);
    expect(starts).toEqual([T0, T0 + 1100, T0 + 2200]);
    expect(c.slept).toEqual([1100, 2200]);
  });

  it("GEOGATE-2: a call that would wait more than maxWaitMs is refused as busy and reserves no slot", async () => {
    const clock = { t: T0 };
    const slept: number[] = [];
    const gate = createRateGate({
      minIntervalMs: 1100,
      maxWaitMs: 3000,
      now: () => clock.t,
      sleep: async (ms) => { slept.push(ms); },
    });
    const ok = [gate.run(async () => 1), gate.run(async () => 2), gate.run(async () => 3)];
    const fourth = gate.run(async () => 4);
    await expect(fourth).rejects.toBeInstanceOf(GeocodeError);
    await expect(fourth).rejects.toMatchObject({ kind: "busy" });
    expect(await Promise.all(ok)).toEqual([1, 2, 3]);
    expect(slept).toEqual([1100, 2200]);
    clock.t = T0 + 2000;
    await gate.run(async () => 5);
    // Starts at T0 + 3300 (the slot after the third call), not T0 + 4400.
    expect(slept[slept.length - 1]).toBe(1300);
  });

  it("GEOGATE-3: a call after a long idle starts immediately", async () => {
    const clock = { t: T0 };
    const slept: number[] = [];
    const gate = createRateGate({ now: () => clock.t, sleep: async (ms) => { slept.push(ms); } });
    await gate.run(async () => 1);
    clock.t += 60_000;
    const starts: number[] = [];
    await gate.run(async () => { starts.push(clock.t); });
    expect(starts).toEqual([T0 + 60_000]);
    expect(slept).toEqual([]);
  });

  it("GEOGATE-4: createTtlLru evicts the least recently used entry and expires old entries", () => {
    const clock = { t: T0 };
    const lru = createTtlLru<string>({ max: 2, ttlMs: 1000, now: () => clock.t });
    lru.set("a", "A");
    lru.set("b", "B");
    expect(lru.get("a")).toBe("A");
    lru.set("c", "C");
    expect(lru.get("b")).toBeUndefined();
    expect(lru.get("a")).toBe("A");
    expect(lru.get("c")).toBe("C");
    expect(lru.size()).toBe(2);
    clock.t += 1001;
    expect(lru.get("a")).toBeUndefined();
    expect(lru.get("c")).toBeUndefined();
  });
});
