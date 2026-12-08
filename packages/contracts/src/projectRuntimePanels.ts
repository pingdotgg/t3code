import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import { EnvironmentAuthorizationError } from "./auth.ts";
import { IsoDateTime, ProjectId, ThreadId } from "./baseSchemas.ts";
import { ProjectRuntimeId } from "./projectRuntimes.ts";

export const RuntimePanelState = Schema.Literals([
  "running",
  "queued",
  "ok",
  "failed",
  "cancelled",
  "info",
]);
export type RuntimePanelState = typeof RuntimePanelState.Type;

export const RuntimePanelSummaryItem = Schema.Struct({
  label: Schema.String,
  value: Schema.Union([Schema.String, Schema.Number]),
  max: Schema.optionalKey(Schema.Number),
  unit: Schema.optionalKey(Schema.String),
  state: RuntimePanelState,
});
export type RuntimePanelSummaryItem = typeof RuntimePanelSummaryItem.Type;

export const RuntimePanelRow = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  detail: Schema.optionalKey(Schema.String),
  state: RuntimePanelState,
  startedAt: Schema.optionalKey(Schema.String),
  endedAt: Schema.optionalKey(Schema.String),
  estimateSeconds: Schema.optionalKey(Schema.Number),
  threadId: Schema.optionalKey(Schema.String),
  actions: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type RuntimePanelRow = typeof RuntimePanelRow.Type;

export const RuntimePanelSection = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  rows: Schema.Array(RuntimePanelRow),
});
export type RuntimePanelSection = typeof RuntimePanelSection.Type;

/** The normalized panel output, never the raw tool output. */
export const RuntimePanelResult = Schema.Struct({
  summary: Schema.Array(RuntimePanelSummaryItem),
  sections: Schema.Array(RuntimePanelSection),
});
export type RuntimePanelResult = typeof RuntimePanelResult.Type;

export const RuntimePanelSubscriptionInput = Schema.Struct({
  projectId: ProjectId,
  runtimeId: ProjectRuntimeId,
  panelId: Schema.String,
  threadId: Schema.optionalKey(ThreadId),
});
export type RuntimePanelSubscriptionInput = typeof RuntimePanelSubscriptionInput.Type;

/** What thread details shows for a panel: its rows counted by state, never the rows. */
export const RuntimePanelCounts = Schema.Struct({
  running: Schema.Number,
  queued: Schema.Number,
});
export type RuntimePanelCounts = typeof RuntimePanelCounts.Type;

/** Always the whole snapshot, never a diff. */
export const RuntimePanelUpdate = Schema.Struct({
  panelId: Schema.String,
  result: Schema.NullOr(RuntimePanelResult),
  resultAt: Schema.NullOr(IsoDateTime),
  error: Schema.NullOr(Schema.String),
  errorAt: Schema.NullOr(IsoDateTime),
});
export type RuntimePanelUpdate = typeof RuntimePanelUpdate.Type;

/** Carries no label and no args: the server takes both from settings and its cached result. */
export const RuntimePanelActionInput = Schema.Struct({
  projectId: ProjectId,
  runtimeId: ProjectRuntimeId,
  panelId: Schema.String,
  threadId: Schema.optionalKey(ThreadId),
  sectionId: Schema.String,
  rowId: Schema.String,
  actionId: Schema.String,
});
export type RuntimePanelActionInput = typeof RuntimePanelActionInput.Type;

export const RuntimePanelActionResult = Schema.Union([
  Schema.TaggedStruct("Succeeded", {}),
  Schema.TaggedStruct("Failed", {
    message: Schema.String,
    exitCode: Schema.NullOr(Schema.Number),
  }),
]);
export type RuntimePanelActionResult = typeof RuntimePanelActionResult.Type;

export class RuntimePanelError extends Schema.TaggedError<RuntimePanelError>()(
  "RuntimePanelError",
  {
    message: Schema.String,
    reason: Schema.Literals([
      "unknown-runtime",
      "runtime-mismatch",
      "unknown-panel",
      "unknown-action",
      "row-not-found",
    ]),
  },
) {}

export const RUNTIME_PANEL_WS_METHODS = {
  subscribeRuntimePanel: "subscribeRuntimePanel",
  subscribeRuntimePanelCounts: "subscribeRuntimePanelCounts",
  runtimePanelRunAction: "runtimePanel.runAction",
} as const;

const RuntimePanelRpcError = Schema.Union([RuntimePanelError, EnvironmentAuthorizationError]);

export const WsSubscribeRuntimePanelRpc = Rpc.make(RUNTIME_PANEL_WS_METHODS.subscribeRuntimePanel, {
  payload: RuntimePanelSubscriptionInput,
  success: RuntimePanelUpdate,
  error: RuntimePanelRpcError,
  stream: true,
});

export const WsSubscribeRuntimePanelCountsRpc = Rpc.make(
  RUNTIME_PANEL_WS_METHODS.subscribeRuntimePanelCounts,
  {
    payload: RuntimePanelSubscriptionInput,
    success: RuntimePanelCounts,
    error: RuntimePanelRpcError,
    stream: true,
  },
);

export const WsRuntimePanelRunActionRpc = Rpc.make(RUNTIME_PANEL_WS_METHODS.runtimePanelRunAction, {
  payload: RuntimePanelActionInput,
  success: RuntimePanelActionResult,
  error: RuntimePanelRpcError,
});
