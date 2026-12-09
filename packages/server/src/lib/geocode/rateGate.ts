// v2.4 Phase 162 (ADDR-V24-04): server-wide gate for public Nominatim (policy: at most 1 request/s per app).
// Upstream starts are at least minIntervalMs apart. The slot is reserved synchronously before any await,
// so parallel callers can never share one. A caller that would wait longer than maxWaitMs is refused
// (GeocodeError "busy") and reserves nothing.
import { GeocodeError } from "./errors";

export type RateGateOptions = {
  minIntervalMs?: number;
  maxWaitMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

export function createRateGate(o: RateGateOptions = {}): { run<T>(fn: () => Promise<T>): Promise<T> } {
  const minIntervalMs = o.minIntervalMs ?? 1100;
  const maxWaitMs = o.maxWaitMs ?? 3000;
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let nextFree = -Infinity;
  return {
    async run<T>(fn: () => Promise<T>): Promise<T> {
      const t = now();
      const start = Math.max(t, nextFree);
      if (start - t > maxWaitMs) throw new GeocodeError("busy");
      nextFree = start + minIntervalMs;
      if (start > t) await sleep(start - t);
      return fn();
    },
  };
}
