import * as Schema from "effect/Schema";

import { ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";

/** One task from a provider's own records. Times are epoch milliseconds. */
export const ProviderTaskAnalyticsTask = Schema.Struct({
  id: TrimmedNonEmptyString,
  /** The T3 thread that runs the task, when one does. */
  threadId: Schema.optionalKey(ThreadId),
  title: Schema.String,
  workspace: Schema.String,
  mode: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
  /** `t3` when the task's first prompt came from T3 Code, `provider` when from the agent's own client. */
  origin: Schema.Literals(["t3", "provider"]),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
  /** In the report's `costUnit`. */
  cost: Schema.Number,
  contextTokens: Schema.Number,
  contextWindow: Schema.NullOr(Schema.Number),
  turns: Schema.Number,
  replies: Schema.Number,
  toolCalls: Schema.Number,
  toolMs: Schema.Number,
  failed: Schema.Boolean,
});
export type ProviderTaskAnalyticsTask = typeof ProviderTaskAnalyticsTask.Type;

/** Spend in one clock hour, by the hour's start. */
export const ProviderTaskAnalyticsSpend = Schema.Struct({
  hour: Schema.Number,
  cost: Schema.Number,
  replies: Schema.Number,
});
export type ProviderTaskAnalyticsSpend = typeof ProviderTaskAnalyticsSpend.Type;

export const ProviderTaskAnalyticsTool = Schema.Struct({
  name: Schema.String,
  calls: Schema.Number,
  failures: Schema.Number,
  ms: Schema.Number,
});
export type ProviderTaskAnalyticsTool = typeof ProviderTaskAnalyticsTool.Type;

/** What a provider instance knows about its own tasks, for the ones it can report on. */
export const ProviderTaskAnalyticsReport = Schema.Struct({
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  displayName: Schema.String,
  /** What `cost` counts, such as "Bobcoins". */
  costUnit: Schema.String,
  generatedAt: Schema.Number,
  /** Older tasks left out of the report. */
  omittedTasks: Schema.Number,
  tasks: Schema.Array(ProviderTaskAnalyticsTask),
  spend: Schema.Array(ProviderTaskAnalyticsSpend),
  tools: Schema.Array(ProviderTaskAnalyticsTool),
  /** Set when the instance could not be read; the lists are then empty. */
  unavailable: Schema.optionalKey(Schema.String),
});
export type ProviderTaskAnalyticsReport = typeof ProviderTaskAnalyticsReport.Type;

export const ProviderTaskAnalytics = Schema.Struct({
  reports: Schema.Array(ProviderTaskAnalyticsReport),
});
export type ProviderTaskAnalytics = typeof ProviderTaskAnalytics.Type;
