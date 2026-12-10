// v2.4 Phase 162 (ADDR-V24-04): small in-memory LRU with a time-to-live (public Nominatim result cache).
// Map insertion order is the recency order: a hit re-inserts the key at the end.

export function createTtlLru<V>(o: { max: number; ttlMs: number; now?: () => number }): {
  get(k: string): V | undefined;
  set(k: string, v: V): void;
  size(): number;
} {
  const now = o.now ?? Date.now;
  const m = new Map<string, { v: V; at: number }>();
  return {
    get(k) {
      const e = m.get(k);
      if (!e) return undefined;
      m.delete(k);
      if (now() - e.at > o.ttlMs) return undefined;
      m.set(k, e);
      return e.v;
    },
    set(k, v) {
      m.delete(k);
      m.set(k, { v, at: now() });
      while (m.size > o.max) {
        const oldest = m.keys().next().value as string;
        m.delete(oldest);
      }
    },
    size: () => m.size,
  };
}
