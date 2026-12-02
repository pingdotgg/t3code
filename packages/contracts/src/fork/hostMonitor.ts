import { Rpc } from "effect/rpc";
import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "../auth.ts";
import { NonNegativeInt, PositiveInt } from "../baseSchemas.ts";

export const HOST_MONITOR_WS_METHODS = {
  getSnapshot: "fork.hostMonitor.getSnapshot",
} as const;

/** `live` is the latest sample; the others are exponential averages with 30 s and 5 min half-lives. */
export const HostMonitorMode = Schema.Literals(["live", "ewma30s", "ewma5m"]);
export type HostMonitorMode = typeof HostMonitorMode.Type;

export const HostMonitorMetricTriplet = Schema.Struct({
  live: Schema.NullOr(Schema.Number),
  ewma30s: Schema.NullOr(Schema.Number),
  ewma5m: Schema.NullOr(Schema.Number),
});
export type HostMonitorMetricTriplet = typeof HostMonitorMetricTriplet.Type;

/** `utilization` is a fraction from 0 to 1. */
export const HostMonitorCore = Schema.Struct({
  id: NonNegativeInt,
  utilization: HostMonitorMetricTriplet,
});
export type HostMonitorCore = typeof HostMonitorCore.Type;

export const HostMonitorMount = Schema.Struct({
  mountPoint: Schema.String,
  device: Schema.String,
  totalBytes: NonNegativeInt,
  freeBytes: NonNegativeInt,
  usedBytes: NonNegativeInt,
});
export type HostMonitorMount = typeof HostMonitorMount.Type;

export const HostMonitorHistoryPoint = Schema.Struct({
  sampledAt: NonNegativeInt,
  cpu: HostMonitorMetricTriplet,
  memoryUsedFraction: HostMonitorMetricTriplet,
  diskReadBytesPerSec: HostMonitorMetricTriplet,
  diskWriteBytesPerSec: HostMonitorMetricTriplet,
});
export type HostMonitorHistoryPoint = typeof HostMonitorHistoryPoint.Type;

/** `cpuPercent` counts one full core as 100. `startTimeTicks` tells a reused pid apart. */
export const HostMonitorProcess = Schema.Struct({
  pid: PositiveInt,
  ppid: NonNegativeInt,
  startTimeTicks: Schema.String,
  uid: Schema.NullOr(NonNegativeInt),
  user: Schema.NullOr(Schema.String),
  name: Schema.String,
  command: Schema.String,
  uptimeSeconds: Schema.NullOr(NonNegativeInt),
  isT3Process: Schema.Boolean,
  cpuPercent: HostMonitorMetricTriplet,
  rssBytes: HostMonitorMetricTriplet,
});
export type HostMonitorProcess = typeof HostMonitorProcess.Type;

export const HostMonitorSnapshot = Schema.Struct({
  version: NonNegativeInt,
  sampledAt: NonNegativeInt,
  sampleIntervalMs: PositiveInt,
  hostname: Schema.String,
  platform: Schema.String,
  cpuCount: NonNegativeInt,
  cpuTotal: HostMonitorMetricTriplet,
  cpuCores: Schema.Array(HostMonitorCore),
  memoryTotalBytes: NonNegativeInt,
  memoryUsedBytes: HostMonitorMetricTriplet,
  memoryAvailableBytes: Schema.NullOr(NonNegativeInt),
  memoryActiveBytes: Schema.NullOr(NonNegativeInt),
  memoryCacheBytes: Schema.NullOr(NonNegativeInt),
  mounts: Schema.Array(HostMonitorMount),
  diskReadBytesPerSec: HostMonitorMetricTriplet,
  diskWriteBytesPerSec: HostMonitorMetricTriplet,
  history: Schema.Array(HostMonitorHistoryPoint),
  processes: Schema.Array(HostMonitorProcess),
});
export type HostMonitorSnapshot = typeof HostMonitorSnapshot.Type;

export const GetHostMonitorSnapshotInput = Schema.Struct({
  sinceVersion: Schema.optionalKey(NonNegativeInt),
});
export type GetHostMonitorSnapshotInput = typeof GetHostMonitorSnapshotInput.Type;

export const GetHostMonitorSnapshotResult = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("warmingUp") }),
  Schema.Struct({ kind: Schema.Literal("unavailable"), reason: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("unchanged"), version: NonNegativeInt }),
  Schema.Struct({ kind: Schema.Literal("snapshot"), snapshot: HostMonitorSnapshot }),
]);
export type GetHostMonitorSnapshotResult = typeof GetHostMonitorSnapshotResult.Type;

export const WsHostMonitorGetSnapshotRpc = Rpc.make(HOST_MONITOR_WS_METHODS.getSnapshot, {
  payload: GetHostMonitorSnapshotInput,
  success: GetHostMonitorSnapshotResult,
  error: EnvironmentAuthorizationError,
});
