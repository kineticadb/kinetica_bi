// v2.4 Phase 162 (ADDR-V24-04/07): the one hardened HTTP call to a geocoder.
// Never log the query, the upstream URL or the upstream body (ADDR-V24-07).
// Fixed timeout, no redirects followed, response body capped, generic User-Agent (app name only:
// no version, no contact address, no operator or host name).
import { GeocodeError } from "./errors";

export const GEOCODER_USER_AGENT = "KineticaBI (address search)";
export const UPSTREAM_TIMEOUT_MS = 5000;
export const UPSTREAM_MAX_BYTES = 1_000_000;

const isTimeout = (e: unknown): boolean =>
  !!e && typeof e === "object" && ((e as { name?: unknown }).name === "TimeoutError" || (e as { name?: unknown }).name === "AbortError");

async function readCapped(res: Response): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > UPSTREAM_MAX_BYTES) {
      await reader.cancel().catch(() => {});
      throw new GeocodeError("provider");
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    all.set(c, off);
    off += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

export async function fetchJsonCapped(url: URL, fetchImpl: typeof fetch): Promise<unknown> {
  try {
    const res = await fetchImpl(url, {
      headers: { "User-Agent": GEOCODER_USER_AGENT, Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new GeocodeError("provider", res.status);
    }
    const text = await readCapped(res);
    try {
      return JSON.parse(text);
    } catch {
      throw new GeocodeError("provider");
    }
  } catch (e) {
    if (e instanceof GeocodeError) throw e;
    // Never wrap or forward the original error: its message may carry the URL.
    if (isTimeout(e)) throw new GeocodeError("timeout");
    throw new GeocodeError("provider");
  }
}
