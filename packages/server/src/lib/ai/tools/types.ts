// Phase 135: tool + gateway contracts. Tool results reach the model only as classified OutboundParts.
import type { z } from "zod/v4";
import type { AiClarification, AiCbMethod, AiOp } from "@kinetica-bi/shared";
import type { AiDataAccess } from "../../aiConfig";
import type { OutboundPart } from "../outbound";
import type { QueryPort } from "../queryRunner";
import type { TableStorage } from "../../showTableStorage";

export type GatewayStage = "shape" | "allow_list" | "permission" | "reference" | "live_schema" | "layout" | "clarification" | "cap";
/** Failure extras (ids/names only, never values): `refKey` = the bad reference (`col:<tableId>:<name>`, `table:<id>`,
 *  `ref:<kind>:<id>`); `slot` = what the op targets (`new:<tempId>`, `widget:<id>`, `layer:<id>`, `layout`);
 *  `label` = describeIntent of a parsed op (for the skipped change log); `clarification` = a question instead of an op;
 *  `repairKey` = an add the model may retry under a new tempId (add_layer:<tableId>:<renderMode>:<spatialMode>); an accepted op
 *  with the same key clears the earlier failure (agentLoop). */
export type GatewayResult =
  | { ok: true; op: AiOp; label: string }
  | { ok: false; stage: GatewayStage; reasons: string[]; refKey?: string; slot?: string; label?: string; clarification?: AiClarification; repairKey?: string };

/** 153: server-computed class breaks. `reason` on failure MUST be fixed value-free text (AI_CB_UNAVAILABLE_REASON / aiCbTooFewReason). */
export type ClassBreakRequest = { tableId: number; column: string; method: AiCbMethod; count: number };
export type ClassBreakResult =
  | { ok: true; valsType: "numeric" | "categorical"; breaks: ({ min: number; max: number } | { value: string })[] }
  | { ok: false; reason: string };
export interface ClassBreakPort {
  compute(req: ClassBreakRequest): Promise<ClassBreakResult>;
}

export type LiveColumn = { name: string; type?: string };
export type LiveTableInfo = { id: number; schema: string; name: string; description?: string; columns: LiveColumn[] };
export interface LiveSchemaPort {
  /** Probe AS THE USER. {ok:false} for unregistered, inaccessible, or any upstream failure - identical (never leak existence). Only SessionEndedError propagates. */
  describe(tableId: number): Promise<{ ok: true; table: LiveTableInfo } | { ok: false }>;
  /** 154: shard key / replicated / row count for the join planner, AS THE USER. Optional: only the in-app generate path calls it; MCP never does. null on any failure (fail-open); only SessionEndedError propagates. */
  storage?(tableId: number): Promise<TableStorage | null>;
}

export type DashboardView = {
  // projected snapshot: schema/config class only, never values
  dashboardId: number;
  title?: string;
  widgets: {
    id: number;
    type: string;
    title: string;
    tableId?: number;
    dynamicViewId?: number;
    layout?: { x: number; y: number; w: number; h: number };
    binding?: Record<string, string | string[]>;
  }[];
  layers: { id: number; widgetId: number; title?: string; tableId?: number; renderMode?: string; visible?: boolean }[];
  dynamicViews: { id: number; name: string; baseTableId?: number; aggregated?: boolean; columns?: { name: string; type: string }[] }[];
  filters: { source: { kind: string; id: number }; column: string; op: string }[];
};

/** 155: one finding as the model reports it (report_findings). widgetTempId links it to an add_widget of the same answer. */
export type InsightFindingInput = { headline: string; explanation: string; chart: string; widgetTempId?: number };
export type InsightReport = { findings: InsightFindingInput[]; reason?: string };

export type ToolContext = {
  username: string;
  dashboardId: number;
  dataAccess: AiDataAccess;
  dashboardView: () => DashboardView;
  dashboardTableIds: () => number[];
  registeredTables: () => { id: number; schema: string; name: string; description?: string }[];
  liveSchema: LiveSchemaPort;
  query?: QueryPort; // 140: present only in query data-access mode
  signal?: AbortSignal; // 140: the loop's combined abort (route cancel + answer deadline)
  findings?: { set(report: InsightReport): void }; // 155: present only on insight runs
};

export type ReadTool = {
  kind: "read";
  name: string;
  description: string;
  args: z.ZodObject<z.ZodRawShape>;
  run(args: unknown, ctx: ToolContext): Promise<{ parts: OutboundPart[]; isError?: boolean }>;
};
export type MutateTool = {
  kind: "mutate";
  name: string;
  description: string;
  args: z.ZodObject<z.ZodRawShape>;
  toOp(args: unknown): unknown; // raw AiOp candidate; the gateway runs parseAiOp
};
export type AiTool = ReadTool | MutateTool;
