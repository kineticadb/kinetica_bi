/**
 * Draw-tool tooltip text, shared by MapDrawToolbar and the map's address-search
 * "Radius filter here" action (Phase 162; moved out of MapDrawToolbar.tsx so the renderer
 * spec, which mocks MapDrawToolbar, still gets the real wording).
 */

/** "<Tool> filter on t1, t2", or the no-tables warning naming the tool. */
export function buildDrawTooltip(tool: string, names: string[]): string {
  return names.length === 0
    ? `${tool} filter: no tables configured; add targets in widget config.`
    : `${tool} filter on ${names.join(", ")}`;
}
