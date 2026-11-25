// 137: whether the server has AI configured. Module-cached; never starts an ask (Pitfall 1).
// 155: the same cached config also carries the data access mode (schema/query).
import { useEffect, useState } from "react";
import { getAiConfig, type AiDataAccess } from "../../api/client";

type Cfg = { enabled: boolean; dataAccess?: AiDataAccess };
let cached: Promise<Cfg> | null = null;

function load(): Promise<Cfg> {
  cached ??= Promise.resolve()
    .then(() => getAiConfig())
    .catch((): Cfg => ({ enabled: false }));
  return cached;
}

function useCfg<T>(enabled: boolean, pick: (c: Cfg) => T): T | null {
  const [value, setValue] = useState<T | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    void load().then((c) => {
      if (live) setValue(pick(c));
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled]);
  return enabled ? value : null;
}

export function useAiConfigured(enabled = true): boolean | null {
  return useCfg(enabled, (c) => c.enabled);
}

export function useAiDataAccess(enabled = true): AiDataAccess | null {
  return useCfg<AiDataAccess | null>(enabled, (c) => (c.enabled ? (c.dataAccess ?? null) : null));
}

export function __resetAiConfigCacheForTest(): void {
  cached = null;
}
