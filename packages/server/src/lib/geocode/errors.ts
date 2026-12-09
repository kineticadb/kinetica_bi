// v2.4 Phase 162 (ADDR-V24-04/07): the one error type of the geocode path.
// Carries only a kind and an optional HTTP status: never the query, the upstream URL or the upstream body.

export type GeocodeErrorKind = "off" | "suggestNotAllowed" | "busy" | "provider" | "timeout";

export class GeocodeError extends Error {
  constructor(
    public kind: GeocodeErrorKind,
    public status?: number,
  ) {
    super(`geocode ${kind}${status !== undefined ? ` ${status}` : ""}`);
    this.name = "GeocodeError";
  }
}
