// 137: all user-facing copy for the AI widget/bar lives here so UI and specs share exact text.
import { VIEWER_AI_OFF_MESSAGE, AI_INSIGHTS_NEEDS_QUERY_MESSAGE, AI_INSIGHTS_AF_NOTE, type AskQueryEntry } from "@kinetica-bi/shared";

export const AI_CHAT_COPY = {
  viewerAiOff: VIEWER_AI_OFF_MESSAGE, // 152: "AI is off for this dashboard."
  askPlaceholderAnswersFilters: "Ask a question or filter the dashboard", // 152
  emptyHint: "Ask about this dashboard's data",
  noAccess: "You don't have access to the AI assistant",
  notConfigured: "The AI assistant isn't set up on this server.",
  unavailable: "The AI assistant is not available here.",
  cancelled: "Cancelled, nothing changed",
  revert: "Revert dashboard to this state",
  keepConfirmTitle: "Save AI changes?",
  keepSave: "Save",
  keepCancel: "Cancel",
  filtersNotSaved: "Filters are not saved.",
  keepSaving: "Saving…",
  keepEditorsOnly: "Only editors can save AI changes",
  keepSaved: "Changes saved.",
  keepNothing: "Nothing to save at this point",
  keepBusy: "Wait for the AI to finish first",
  keepBlockedConflict: "Someone else changed this dashboard. Discard to load the latest.",
  keepCommittedNoRefresh: "Saved, but couldn't refresh the dashboard. Reload the page.",
  conflictTitle: "This dashboard changed",
  conflictStay: "Stay",
  conflictReload: "Discard and reload the latest",
  leaveBody: "Leaving will discard the changes the AI made to this dashboard. Keep them first if you want to save them.",
  leaveBodyNeutral: "Leaving will discard the changes the AI made to this dashboard.",
  viewTogglesNotSaved: "View on/off changes are not saved.",
  discardTitle: "Discard all AI changes?",
  discardBody: "This removes every change the AI made and clears the conversation.",
  lockedSuffix: "Editing is locked until they are kept or discarded.",
  lockedSuffixViewer: "They are cleared when you reload or discard them.",
  askPlaceholder: "Ask a question about this dashboard",
  retry: "Retry",
  noChanges: "No changes were made to the dashboard.",
} as const;

// 155: Find insights copy (button, cards, Add chart turns).
export const INSIGHT_COPY = {
  button: "Find insights",
  needsQuery: AI_INSIGHTS_NEEDS_QUERY_MESSAGE,
  loading: "Checking whether the AI can read data...",
  afNote: AI_INSIGHTS_AF_NOTE,
  addChart: "Add chart",
  adding: "Adding…",
  added: "Added",
  noChart: "No chart available",
  expired: "These findings expired. Run Find insights again.",
  addFailed: "Couldn't add the chart. Try again.",
  preparingChart: "Preparing a chart…",
  filtersNotApplied: (cols: readonly string[]) => `Findings cover all rows; your filters on ${cols.join(", ")} are not applied.`,
  addPrompt: (headline: string) => `Add chart: ${headline}`,
  addAnswer: (chart: string) => `Added: ${chart}`,
  notAdded: (reasons: readonly string[]) => `Couldn't add this chart: ${reasons.join("; ")}`,
} as const;
const ASK_MAX = 2000;
export function insightQuestion(draft: string): string {
  const focus = draft.trim();
  return focus ? `Find insights about ${focus}`.slice(0, ASK_MAX) : INSIGHT_COPY.button;
}

/** 142 UAT: the app's own record of what a turn changed, shown outside the model's bubble so model text cannot pass
 *  for it. Labels come from the server's accepted list, shown only when the browser actually applied something. */
const CHANGES_SHOWN = 6;
const CLAIMS_CHANGE = /\b(added|applied|filtered|created|removed|renamed|changed|updated|moved|replaced)\b/i;

export type TurnChanges = { kind: "applied"; labels: string[] } | { kind: "none" } | null;

export function turnChanges(t: { answer: string; entries: readonly { result: { status: string } }[]; chat?: { applied?: string[]; clarifications?: unknown[]; skipped?: unknown[] } }): TurnChanges {
  const changed = t.entries.some((e) => e.result.status === "applied");
  const labels = t.chat?.applied ?? [];
  if (changed && labels.length > 0) {
    const shown = labels.slice(0, CHANGES_SHOWN);
    const more = labels.length - shown.length;
    return { kind: "applied", labels: more > 0 ? [...shown, `and ${more} more`] : shown };
  }
  const waiting = (t.chat?.clarifications ?? []).length > 0 || (t.chat?.skipped ?? []).length > 0;
  return !changed && !waiting && CLAIMS_CHANGE.test(t.answer) ? { kind: "none" } : null;
}

export function keepConfirmBody(c: { added: number; edited: number; removed: number }): string {
  return `${c.added} added · ${c.edited} edited · ${c.removed} removed. ${AI_CHAT_COPY.filtersNotSaved}`;
}

export const TOOL_PROGRESS: Record<string, string> = {
  report_findings: "Writing up findings…",
  add_widget: "Adding a chart…",
  edit_widget: "Updating a chart…",
  rename_widget: "Renaming a widget…",
  change_widget_type: "Changing a chart type…",
  set_layout: "Arranging the layout…",
  add_heatmap_layer: "Adding a heatmap layer…",
  edit_heatmap_layer: "Updating a heatmap layer…",
  // 153
  add_point_layer: "Adding a point layer…",
  add_class_break_layer: "Adding a class-break layer…",
  add_track_layer: "Adding a track layer…",
  edit_point_layer: "Updating a point layer…",
  edit_class_break_layer: "Updating a class-break layer…",
  edit_track_layer: "Updating a track layer…",
  make_heatmap_layer: "Making a heatmap layer…",
  set_layer_visibility: "Changing layer visibility…",
  patch: "Updating a widget…",
  remove_widget: "Removing a widget…",
  remove_layer: "Removing a layer…",
  remove_dynamic_view: "Removing a dynamic view…",
  get_dashboard: "Reading the dashboard…",
  list_tables: "Looking at the tables…",
  describe_table: "Reading the table columns…",
  apply_filter: "Applying a filter…",
  clear_filter: "Clearing filters…",
};

export const TOOL_NOUN: Record<string, string> = {
  add_widget: "add a chart",
  edit_widget: "change a chart",
  rename_widget: "rename a widget",
  change_widget_type: "change a chart type",
  set_layout: "move or resize widgets",
  add_heatmap_layer: "add a heatmap layer",
  edit_heatmap_layer: "change a heatmap layer",
  // 153
  add_point_layer: "add a point layer",
  add_class_break_layer: "add a class-break layer",
  add_track_layer: "add a track layer",
  edit_point_layer: "change a point layer",
  edit_class_break_layer: "change a class-break layer",
  edit_track_layer: "change a track layer",
  make_heatmap_layer: "make a heatmap layer",
  set_layer_visibility: "change layer visibility",
  patch: "change a widget",
  remove_widget: "remove a widget",
  remove_layer: "remove a layer",
  remove_dynamic_view: "remove a dynamic view",
  apply_filter: "apply a filter",
  clear_filter: "clear a filter",
};

// Structural types: shared AskStreamEvent / AskSkipped are assignable to these.
export type ProgressEv =
  | { event: "status"; data: { phase: string; label: string; seconds?: number } }
  | { event: "step"; data: { n: number; tool: string; label: string } }
  | { event: string; data: unknown };
export type SkippedLike = { label: string; stage: string; reasons: string[] };

export function friendlyProgressLabel(ev: ProgressEv): string | null {
  if (ev.event === "step") {
    const d = ev.data as { tool?: string; label?: string };
    if (d.tool && TOOL_PROGRESS[d.tool]) return TOOL_PROGRESS[d.tool];
    return d.label ?? null;
  }
  if (ev.event === "status") {
    const d = ev.data as { phase?: string; label?: string; seconds?: number };
    if (d.phase === "waiting_provider") return `Waiting for the AI provider, retrying in ${d.seconds ?? 0}s…`;
    if (d.phase === "thinking") return "Thinking…";
    return d.label ?? null;
  }
  return null;
}

export function formatElapsed(ms: number): string {
  if (ms < 10_000) return "";
  return ` · ${Math.floor(ms / 1000)}s`;
}

export function describeSkipped(s: SkippedLike): string | null {
  if (s.stage === "clarification") return null;
  const what = /^[a-z_]+$/.test(s.label) ? (TOOL_NOUN[s.label] ?? "make a change") : s.label;
  const reason = s.reasons[0];
  return reason ? `Couldn't do: ${what} (${reason.slice(0, 160)})` : `Couldn't do: ${what}`;
}

/** 140 D-11: toggle label under an answer that ran queries. */
export function formatQueriesToggle(n: number): string {
  return n === 1 ? "Ran 1 query" : `Ran ${n} queries`;
}

/** 140 D-11: plain-text outcome of one query (no result grid). */
export function describeQueryEntry(q: AskQueryEntry): string {
  switch (q.outcome) {
    case "ok": {
      const n = q.rowCount ?? 0;
      return `${n} ${n === 1 ? "row" : "rows"}`;
    }
    case "refused":
      return `refused: ${q.reason ?? "not allowed"}`;
    case "timed_out":
      return "timed out";
    case "cancelled":
      return "cancelled";
    default:
      return q.reason ? `failed: ${q.reason}` : "failed";
  }
}

export const AI_UNDO_COPY = {
  undo: "Undo",
  redo: "Redo",
  undoneTag: "Undone",
  undoAll: "Undo all",
  cancel: "Cancel",
  dependsOn: (names: readonly string[], total: number) => `These depend on it: ${names.join(", ")}. Undo all ${total}?`,
  editsLost: "Undoing it means your edits to it will be lost.",
  confirmOne: "Undo this change?",
  redoRefused: (why: string) => `Can't be redone now: ${why}`,
  historyReason: "undone by the user",
  answerRef: (n: number) => `answer ${n}`,
} as const;
