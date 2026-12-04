import * as Schema from "effect/Schema";

import { EnvironmentId, NonNegativeInt, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";

/** Files larger than this stay on their own machine; status lists how many. */
export const PROJECT_FILE_SYNC_MAX_FILE_BYTES = 16 * 1024 * 1024;

/** A workspace-relative path with `/` separators, outside `.git`. */
export const ProjectFileSyncPath = TrimmedNonEmptyString.check(Schema.isMaxLength(4096));
export type ProjectFileSyncPath = typeof ProjectFileSyncPath.Type;

/** SHA-256, "skipped" for excluded files, or null when absent. */
export const ProjectFileSyncHash = Schema.NullOr(TrimmedNonEmptyString);
export type ProjectFileSyncHash = typeof ProjectFileSyncHash.Type;

/** Where a side's change feed is: a cursor from another epoch means a full listing. */
export const ProjectFileSyncCursor = Schema.Struct({
  epoch: TrimmedNonEmptyString,
  seq: NonNegativeInt,
});
export type ProjectFileSyncCursor = typeof ProjectFileSyncCursor.Type;

export const ProjectFileSyncEntry = Schema.Struct({
  path: ProjectFileSyncPath,
  hash: ProjectFileSyncHash,
  mtimeMs: Schema.Number,
});
export type ProjectFileSyncEntry = typeof ProjectFileSyncEntry.Type;

export const ProjectFileSyncChanges = Schema.Struct({
  cursor: ProjectFileSyncCursor,
  /** Every present file, replacing what the caller knew. Otherwise only changes. */
  full: Schema.Boolean,
  entries: Schema.Array(ProjectFileSyncEntry),
  /** Files over the size limit, which do not sync. */
  skipped: NonNegativeInt,
});
export type ProjectFileSyncChanges = typeof ProjectFileSyncChanges.Type;

export const ProjectFileSyncContent = Schema.Struct({
  path: ProjectFileSyncPath,
  /** Base64 bytes; null when the file is absent. */
  contentBase64: Schema.NullOr(Schema.String.check(Schema.isMaxLength(24 * 1024 * 1024))),
  hash: ProjectFileSyncHash,
});
export type ProjectFileSyncContent = typeof ProjectFileSyncContent.Type;

/** Writes `contentBase64` (null deletes) only while the file still hashes to `expectedHash`. */
export const ProjectFileSyncWrite = Schema.Struct({
  path: ProjectFileSyncPath,
  contentBase64: Schema.NullOr(Schema.String.check(Schema.isMaxLength(24 * 1024 * 1024))),
  expectedHash: ProjectFileSyncHash,
});
export type ProjectFileSyncWrite = typeof ProjectFileSyncWrite.Type;

export const ProjectFileSyncWriteResult = Schema.Struct({
  path: ProjectFileSyncPath,
  /** False when the file changed since it was read; it is left as it is. */
  applied: Schema.Boolean,
  hash: ProjectFileSyncHash,
});
export type ProjectFileSyncWriteResult = typeof ProjectFileSyncWriteResult.Type;

/** What a linked environment asks of this one's copy of a project. */
export const ProjectFileSyncPeerInput = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("changes"),
    projectId: ProjectId,
    workspaceRoot: TrimmedNonEmptyString,
    cursor: Schema.NullOr(ProjectFileSyncCursor),
  }),
  Schema.Struct({
    op: Schema.Literal("read"),
    projectId: ProjectId,
    workspaceRoot: TrimmedNonEmptyString,
    paths: Schema.Array(ProjectFileSyncPath).check(Schema.isMaxLength(1)),
  }),
  Schema.Struct({
    op: Schema.Literal("write"),
    projectId: ProjectId,
    workspaceRoot: TrimmedNonEmptyString,
    files: Schema.Array(ProjectFileSyncWrite).check(Schema.isMaxLength(1)),
  }),
]);
export type ProjectFileSyncPeerInput = typeof ProjectFileSyncPeerInput.Type;

export const ProjectFileSyncPeerResult = Schema.Union([
  Schema.Struct({ op: Schema.Literal("changes"), changes: ProjectFileSyncChanges }),
  Schema.Struct({ op: Schema.Literal("read"), files: Schema.Array(ProjectFileSyncContent) }),
  Schema.Struct({ op: Schema.Literal("write"), results: Schema.Array(ProjectFileSyncWriteResult) }),
]);
export type ProjectFileSyncPeerResult = typeof ProjectFileSyncPeerResult.Type;

export const ProjectFileSyncState = Schema.Literals(["starting", "synced", "syncing", "error"]);
export type ProjectFileSyncState = typeof ProjectFileSyncState.Type;

export const ProjectFileSyncConflict = Schema.Struct({
  path: ProjectFileSyncPath,
  /** The copy that holds the version that lost. */
  copyPath: ProjectFileSyncPath,
  at: Schema.DateTimeUtc,
});
export type ProjectFileSyncConflict = typeof ProjectFileSyncConflict.Type;

export const ProjectFileSyncStatus = Schema.Struct({
  projectId: ProjectId,
  environmentId: EnvironmentId,
  /** The linked machine's name as this one knows it. */
  environmentLabel: Schema.String,
  state: ProjectFileSyncState,
  /** Why sync is stopped, in words for the user. */
  message: Schema.NullOr(Schema.String),
  lastSyncedAt: Schema.NullOr(Schema.DateTimeUtc),
  /** Files over the size limit on either machine. */
  skipped: NonNegativeInt,
  /** Recent conflicts, newest first. */
  conflicts: Schema.Array(ProjectFileSyncConflict),
});
export type ProjectFileSyncStatus = typeof ProjectFileSyncStatus.Type;

export const ProjectFileSyncStatusEvent = Schema.Struct({
  statuses: Schema.Array(ProjectFileSyncStatus),
});
export type ProjectFileSyncStatusEvent = typeof ProjectFileSyncStatusEvent.Type;
