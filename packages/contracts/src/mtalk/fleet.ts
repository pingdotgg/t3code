import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "../baseSchemas.ts";

/** Fork-only read-only peer feed route for side-effect-free fleet index mirroring. */
export const MTALK_FLEET_FEED_ROUTE = "/api/mtalk/fleet/feed" as const;

export const MTALK_FLEET_WS_METHODS = {
  mtalkFleetSearch: "mtalk.fleet.search",
  mtalkFleetStatus: "mtalk.fleet.status",
  mtalkFleetUpdateConfig: "mtalk.fleet.updateConfig",
  mtalkFleetSyncNow: "mtalk.fleet.syncNow",
  mtalkFleetListRepos: "mtalk.fleet.listRepos",
  mtalkFleetUpsertRepo: "mtalk.fleet.upsertRepo",
  mtalkFleetImportReposJson: "mtalk.fleet.importReposJson",
  mtalkFleetEnsureRepo: "mtalk.fleet.ensureRepo",
} as const;

/**
 * Per-machine mirroring role:
 * - `mirror`: indexes local threads and pulls incremental deltas from all linked peers into `fleet-index.sqlite`.
 * - `spoke`: indexes local threads only and serves read-only `/api/mtalk/fleet/feed` to mirrors.
 */
export const FleetMirrorRole = Schema.Literals(["mirror", "spoke"]);
export type FleetMirrorRole = typeof FleetMirrorRole.Type;

export const FleetRepoOverride = Schema.Struct({
  repository: TrimmedNonEmptyString,
  dir: Schema.optionalKey(TrimmedNonEmptyString),
  path: Schema.optionalKey(TrimmedNonEmptyString),
  skip: Schema.optionalKey(Schema.Boolean),
});
export type FleetRepoOverride = typeof FleetRepoOverride.Type;

export const FleetConfig = Schema.Struct({
  mirrorRole: FleetMirrorRole,
  /** Maximum target size in bytes for `fleet-index.sqlite` before oldest peer items are pruned. */
  maxMirrorBytes: NonNegativeInt,
  /** Default parent folder when cloning Fleet Catalog repositories on this machine (e.g. `~/Documents`). */
  defaultCloneRoot: TrimmedNonEmptyString,
  /** Background peer pull cadence in seconds when `mirrorRole === "mirror"`. */
  syncIntervalSeconds: NonNegativeInt,
  repoOverrides: Schema.Array(FleetRepoOverride),
});
export type FleetConfig = typeof FleetConfig.Type;

export const FleetConfigPatch = Schema.Struct({
  mirrorRole: Schema.optionalKey(FleetMirrorRole),
  maxMirrorBytes: Schema.optionalKey(NonNegativeInt),
  defaultCloneRoot: Schema.optionalKey(TrimmedNonEmptyString),
  syncIntervalSeconds: Schema.optionalKey(NonNegativeInt),
  repoOverrides: Schema.optionalKey(Schema.Array(FleetRepoOverride)),
});
export type FleetConfigPatch = typeof FleetConfigPatch.Type;

export const FleetPeerStatus = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  reachable: Schema.Boolean,
  isLocal: Schema.Boolean,
  lastSyncedAt: Schema.NullOr(Schema.String),
  lastError: Schema.NullOr(Schema.String),
  threadCount: NonNegativeInt,
  itemCount: NonNegativeInt,
});
export type FleetPeerStatus = typeof FleetPeerStatus.Type;

export const FleetStatusResult = Schema.Struct({
  localEnvironmentId: EnvironmentId,
  localLabel: Schema.String,
  config: FleetConfig,
  dbBytes: NonNegativeInt,
  totalThreads: NonNegativeInt,
  totalItems: NonNegativeInt,
  totalRepos: NonNegativeInt,
  peers: Schema.Array(FleetPeerStatus),
});
export type FleetStatusResult = typeof FleetStatusResult.Type;

export const FleetSearchSource = Schema.Literals(["title", "user", "assistant", "tool"]);
export type FleetSearchSource = typeof FleetSearchSource.Type;

export const FleetSearchInput = Schema.Struct({
  query: Schema.String,
  limit: Schema.optionalKey(NonNegativeInt),
  environmentId: Schema.optionalKey(EnvironmentId),
  includeArchived: Schema.optionalKey(Schema.Boolean),
  includeLocal: Schema.optionalKey(Schema.Boolean),
});
export type FleetSearchInput = typeof FleetSearchInput.Type;

export const FleetSearchMatch = Schema.Struct({
  environmentId: EnvironmentId,
  machineLabel: Schema.String,
  threadId: ThreadId,
  projectId: ProjectId,
  projectTitle: Schema.String,
  repository: Schema.NullOr(Schema.String),
  title: Schema.String,
  branch: Schema.NullOr(Schema.String),
  source: FleetSearchSource,
  snippet: Schema.String,
  archived: Schema.Boolean,
  settled: Schema.Boolean,
  reachable: Schema.Boolean,
  lastSyncedAt: Schema.NullOr(Schema.String),
  updatedAt: Schema.String,
  messageCreatedAt: Schema.NullOr(Schema.String),
});
export type FleetSearchMatch = typeof FleetSearchMatch.Type;

export const FleetSearchResult = Schema.Struct({
  matches: Schema.Array(FleetSearchMatch),
  indexUpdatedAt: Schema.String,
});
export type FleetSearchResult = typeof FleetSearchResult.Type;

export const FleetRepoPresence = Schema.Struct({
  environmentId: EnvironmentId,
  machineLabel: Schema.String,
  projectId: ProjectId,
  workspaceRoot: Schema.String,
  reachable: Schema.Boolean,
});
export type FleetRepoPresence = typeof FleetRepoPresence.Type;

export const FleetRepoEntry = Schema.Struct({
  /** Canonical normalized repo identifier, e.g. `owner/repo`. */
  repository: TrimmedNonEmptyString,
  remoteUrl: Schema.NullOr(Schema.String),
  title: Schema.String,
  defaultBranch: Schema.NullOr(Schema.String),
  dir: Schema.NullOr(Schema.String),
  path: Schema.NullOr(Schema.String),
  skip: Schema.Boolean,
  presentOn: Schema.Array(FleetRepoPresence),
});
export type FleetRepoEntry = typeof FleetRepoEntry.Type;

export const FleetListReposResult = Schema.Struct({
  defaultCloneRoot: Schema.String,
  repos: Schema.Array(FleetRepoEntry),
});
export type FleetListReposResult = typeof FleetListReposResult.Type;

export const FleetUpsertRepoInput = Schema.Struct({
  repository: TrimmedNonEmptyString,
  remoteUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
  title: Schema.optionalKey(TrimmedNonEmptyString),
  defaultBranch: Schema.optionalKey(Schema.NullOr(Schema.String)),
  dir: Schema.optionalKey(Schema.NullOr(Schema.String)),
  path: Schema.optionalKey(Schema.NullOr(Schema.String)),
  skip: Schema.optionalKey(Schema.Boolean),
});
export type FleetUpsertRepoInput = typeof FleetUpsertRepoInput.Type;

export const FleetImportReposJsonInput = Schema.Struct({
  jsonText: Schema.String,
  /** Optional machine key inside `roots` to adopt as this machine's `defaultCloneRoot`. */
  machineKey: Schema.optionalKey(TrimmedNonEmptyString),
});
export type FleetImportReposJsonInput = typeof FleetImportReposJsonInput.Type;

export const FleetImportReposJsonResult = Schema.Struct({
  importedCount: NonNegativeInt,
  defaultCloneRoot: Schema.String,
});
export type FleetImportReposJsonResult = typeof FleetImportReposJsonResult.Type;

export const FleetEnsureRepoInput = Schema.Struct({
  /** Canonical `owner/repo` identifier from the Fleet Repo Catalog (or git URL). */
  repository: TrimmedNonEmptyString,
  remoteUrl: Schema.optionalKey(TrimmedNonEmptyString),
  destinationPath: Schema.optionalKey(TrimmedNonEmptyString),
  title: Schema.optionalKey(TrimmedNonEmptyString),
});
export type FleetEnsureRepoInput = typeof FleetEnsureRepoInput.Type;

export const FleetEnsureRepoResult = Schema.Struct({
  status: Schema.Literals(["already_present", "cloned"]),
  repository: Schema.String,
  projectId: ProjectId,
  workspaceRoot: Schema.String,
  title: Schema.String,
});
export type FleetEnsureRepoResult = typeof FleetEnsureRepoResult.Type;

export const FleetSyncNowResult = Schema.Struct({
  indexedLocalThreads: NonNegativeInt,
  indexedLocalItems: NonNegativeInt,
  syncedPeers: NonNegativeInt,
  failedPeers: NonNegativeInt,
});
export type FleetSyncNowResult = typeof FleetSyncNowResult.Type;

/** Wire schemas for `GET /api/mtalk/fleet/feed`. */
export const FleetFeedThread = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  projectTitle: Schema.String,
  repository: Schema.NullOr(Schema.String),
  title: Schema.String,
  branch: Schema.NullOr(Schema.String),
  archived: Schema.Boolean,
  settled: Schema.Boolean,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type FleetFeedThread = typeof FleetFeedThread.Type;

export const FleetFeedItem = Schema.Struct({
  itemId: Schema.String,
  threadId: ThreadId,
  source: FleetSearchSource,
  text: Schema.String,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type FleetFeedItem = typeof FleetFeedItem.Type;

export const FleetFeedRepo = Schema.Struct({
  repository: TrimmedNonEmptyString,
  remoteUrl: Schema.NullOr(Schema.String),
  title: Schema.String,
  defaultBranch: Schema.NullOr(Schema.String),
  dir: Schema.NullOr(Schema.String),
  path: Schema.NullOr(Schema.String),
  skip: Schema.Boolean,
  projectId: Schema.NullOr(ProjectId),
  workspaceRoot: Schema.NullOr(Schema.String),
});
export type FleetFeedRepo = typeof FleetFeedRepo.Type;

export const FleetFeedPayload = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  generatedAt: Schema.String,
  nextCursor: Schema.NullOr(Schema.String),
  threads: Schema.Array(FleetFeedThread),
  items: Schema.Array(FleetFeedItem),
  repos: Schema.Array(FleetFeedRepo),
});
export type FleetFeedPayload = typeof FleetFeedPayload.Type;

export class FleetError extends Schema.TaggedError<FleetError>()("FleetError", {
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {}
