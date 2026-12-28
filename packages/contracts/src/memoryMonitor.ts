import * as Schema from "effect/Schema";

import {
  NonNegativeInt,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { HostPressureLevel, MemoryRunKind } from "./resourceTelemetry.ts";
import { MemoryMonitorMode } from "./settings.ts";

export const MemoryTrendDirection = Schema.Literals(["falling", "stable", "rising"]);
export type MemoryTrendDirection = typeof MemoryTrendDirection.Type;

export const MemoryHostTrend = Schema.Struct({
  /** Change in available memory over `windowSeconds`; negative means free memory is shrinking. */
  availableBytesPerMinute: Schema.NullOr(Schema.Int),
  /** Change in swap used over `windowSeconds`; positive means swap is growing. */
  swapUsedBytesPerMinute: Schema.NullOr(Schema.Int),
  direction: MemoryTrendDirection,
  windowSeconds: NonNegativeInt,
});
export type MemoryHostTrend = typeof MemoryHostTrend.Type;

export const MemoryHostSummary = Schema.Struct({
  totalBytes: NonNegativeInt,
  availableBytes: NonNegativeInt,
  usedBytes: NonNegativeInt,
  swapTotalBytes: Schema.NullOr(NonNegativeInt),
  swapUsedBytes: Schema.NullOr(NonNegativeInt),
  pressure: HostPressureLevel,
  trend: MemoryHostTrend,
});
export type MemoryHostSummary = typeof MemoryHostSummary.Type;

export const MemoryProcessNode = Schema.Struct({
  pid: PositiveInt,
  ppid: NonNegativeInt,
  /** Program and subcommand only, never raw arguments or environment values. */
  label: TrimmedNonEmptyString,
  memoryBytes: NonNegativeInt,
});
export type MemoryProcessNode = typeof MemoryProcessNode.Type;

export const MemoryInspectRun = Schema.Struct({
  runId: TrimmedNonEmptyString,
  threadId: Schema.NullOr(ThreadId),
  kind: MemoryRunKind,
  label: TrimmedNonEmptyString,
  memoryBytes: NonNegativeInt,
  growthBytesPerMinute: Schema.NullOr(Schema.Int),
  startedAt: NonNegativeInt,
  /** False for the agent process itself and helper servers (LSP, MCP), which are never stopped automatically. */
  stoppable: Schema.Boolean,
  processCount: PositiveInt,
  /** Present when `detail` is `"full"`: top processes in this run's tree, largest first. */
  processes: Schema.optionalKey(Schema.Array(MemoryProcessNode)),
});
export type MemoryInspectRun = typeof MemoryInspectRun.Type;

export const MemoryInspectThread = Schema.Struct({
  threadId: Schema.NullOr(ThreadId),
  title: Schema.NullOr(TrimmedNonEmptyString),
  agent: TrimmedNonEmptyString,
  memoryBytes: NonNegativeInt,
  growthBytesPerMinute: Schema.NullOr(Schema.Int),
  since: Schema.NullOr(NonNegativeInt),
  warned: Schema.Boolean,
  lastAction: Schema.optionalKey(TrimmedNonEmptyString),
  runs: Schema.Array(MemoryInspectRun),
});
export type MemoryInspectThread = typeof MemoryInspectThread.Type;

export const MemoryInspectHostResult = Schema.Struct({
  sampledAt: NonNegativeInt,
  mode: MemoryMonitorMode,
  host: MemoryHostSummary,
  threads: Schema.Array(MemoryInspectThread),
  topCommands: Schema.Array(MemoryInspectRun),
  truncated: Schema.Boolean,
  recommendations: Schema.Array(TrimmedNonEmptyString),
});
export type MemoryInspectHostResult = typeof MemoryInspectHostResult.Type;

export const MemoryStopRunMcpResult = Schema.Struct({
  stopped: Schema.Boolean,
  runId: TrimmedNonEmptyString,
  threadId: ThreadId,
  label: Schema.optionalKey(TrimmedNonEmptyString),
  freedBytesEstimate: Schema.optionalKey(NonNegativeInt),
  deduplicated: Schema.optionalKey(Schema.Boolean),
  message: TrimmedNonEmptyString,
});
export type MemoryStopRunMcpResult = typeof MemoryStopRunMcpResult.Type;
