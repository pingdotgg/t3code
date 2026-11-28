import * as Schema from "effect/Schema";

import { ModelSelection } from "./modelSelection.ts";
import { ProviderInteractionMode, RuntimeMode } from "./providerPolicy.ts";
import { HostResourcesSnapshot } from "./resourceTelemetry.ts";

/**
 * What each T3 server publishes about itself to the shared host registry (gils-studio/home#290)
 * every heartbeat. Surviving hosts resume a lost host's working threads from it, and dashboards
 * read the cluster from it without asking any one machine.
 */
export const CLUSTER_REPORT_KIND = "t3" as const;
export const CLUSTER_REPORT_VERSION = 1 as const;

export const ClusterLoadSkipReason = Schema.Literals([
  "no-sample",
  "stale-sample",
  "excluded",
  "cpu-full",
  "memory-full",
]);
export type ClusterLoadSkipReason = typeof ClusterLoadSkipReason.Type;

export const ClusterThreadReport = Schema.Struct({
  threadId: Schema.String,
  title: Schema.String,
  projectTitle: Schema.String,
  /** Repository identity (`github.com/owner/repo`), which matches the project across machines. */
  repository: Schema.NullOr(Schema.String),
  working: Schema.Boolean,
  status: Schema.String,
  branch: Schema.NullOr(Schema.String),
  /** False when the thread runs in the project folder itself. */
  inWorktree: Schema.Boolean,
  pullRequestUrl: Schema.NullOr(Schema.String),
  modelSelection: Schema.NullOr(ModelSelection),
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  /** For working threads: the message that started the running turn, cut. */
  task: Schema.NullOr(Schema.String),
  /** For working threads: the latest visible message, cut. */
  latestMessage: Schema.NullOr(Schema.String),
  updatedAt: Schema.String,
});
export type ClusterThreadReport = typeof ClusterThreadReport.Type;

export const ClusterMove = Schema.Struct({
  kind: Schema.Literal("failover"),
  threadId: Schema.String,
  title: Schema.String,
  fromEnvironmentId: Schema.String,
  fromLabel: Schema.String,
  toEnvironmentId: Schema.String,
  toLabel: Schema.String,
  toThreadId: Schema.String,
  at: Schema.Number,
});
export type ClusterMove = typeof ClusterMove.Type;

export const ClusterPlacement = Schema.Struct({
  environmentId: Schema.String,
  label: Schema.String,
});

export const ClusterHostReport = Schema.Struct({
  kind: Schema.Literal(CLUSTER_REPORT_KIND),
  version: Schema.Number,
  environmentId: Schema.String,
  label: Schema.String,
  serverVersion: Schema.String,
  resources: Schema.NullOr(HostResourcesSnapshot),
  /** Load-balancing score at weight 1; null with `skip` saying why the host takes no new thread. */
  score: Schema.NullOr(Schema.Number),
  skip: Schema.NullOr(ClusterLoadSkipReason),
  /** Repository identities of this host's projects: where a lost thread can be resumed. */
  repositories: Schema.Array(Schema.String),
  threads: Schema.Array(ClusterThreadReport),
  /** Threads this host resumed from lost hosts, newest first. */
  moves: Schema.Array(ClusterMove),
  /** Where a new thread would land, as this host sees the cluster. */
  next: Schema.NullOr(ClusterPlacement),
});
export type ClusterHostReport = typeof ClusterHostReport.Type;

/** `t3 cluster status --json`: every T3 host the registry knows. */
export const ClusterStatus = Schema.Struct({
  now: Schema.Number,
  hosts: Schema.Array(
    Schema.Struct({
      host: Schema.String,
      alive: Schema.Boolean,
      lastSeen: Schema.Number,
      report: ClusterHostReport,
    }),
  ),
  next: Schema.NullOr(ClusterPlacement),
  moves: Schema.Array(ClusterMove),
});
export type ClusterStatus = typeof ClusterStatus.Type;
