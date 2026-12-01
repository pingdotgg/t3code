import * as Schema from "effect/Schema";

import { ModelSelection } from "./modelSelection.ts";
import { OrchestrationV2DelegatedFrom } from "./orchestrationV2.ts";
import { ProviderInteractionMode, RuntimeMode } from "./providerPolicy.ts";
import { HostResourcesSnapshot } from "./resourceTelemetry.ts";

/**
 * What each T3 server publishes about itself to the shared host registry (gils-studio/home#290)
 * every heartbeat. Surviving hosts resume a lost host's working threads from it, and dashboards
 * read the cluster from it without asking any one machine.
 */
export const CLUSTER_REPORT_KIND = "t3" as const;
export const CLUSTER_REPORT_VERSION = 1 as const;

/**
 * Starts the id of the first message of a thread that a surviving host resumed for a lost one:
 * `<prefix><from environment id>:<from thread id>` (older resumes: `<prefix><from thread id>`).
 */
export const CLUSTER_RESUME_MESSAGE_PREFIX = "cluster-resume-message:";

const RESUME_ORIGIN = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(.+)$/i;

/** Where a resumed thread came from, read from its first message's id; null for other messages. */
export function parseClusterResumeMessageId(
  messageId: string,
): { readonly fromEnvironmentId: string | null; readonly fromThreadId: string } | null {
  if (!messageId.startsWith(CLUSTER_RESUME_MESSAGE_PREFIX)) return null;
  const rest = messageId.slice(CLUSTER_RESUME_MESSAGE_PREFIX.length);
  if (rest === "") return null;
  const origin = RESUME_ORIGIN.exec(rest);
  return origin
    ? { fromEnvironmentId: origin[1]!, fromThreadId: origin[2]! }
    : { fromEnvironmentId: null, fromThreadId: rest };
}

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
  /** The parent of a delegated task, so its resumed copy nests under the same parent. */
  delegatedFrom: Schema.optional(OrchestrationV2DelegatedFrom),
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
