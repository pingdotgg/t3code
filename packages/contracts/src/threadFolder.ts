import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  ForwardCompatibleArray,
  IsoDateTime,
  ProjectId,
  ThreadFolderId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ProjectIconOverride, ReceivedProjectIcon } from "./project.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

export const MAX_THREAD_FOLDERS = 200;
export const MAX_THREAD_FOLDER_MOVE_THREADS = 100;

export const ThreadFolderName = TrimmedNonEmptyString.check(Schema.isMaxLength(80));

const MAX_THREAD_FOLDER_WORKSPACE_ROOT_LENGTH = 4096;

/**
 * An absolute directory on the folder's environment. "New thread here" starts a thread in the
 * project whose workspace root is this directory, then files it into the folder.
 */
export const ThreadFolderWorkspaceRoot = TrimmedNonEmptyString.check(
  Schema.isMaxLength(MAX_THREAD_FOLDER_WORKSPACE_ROOT_LENGTH),
);

export const MAX_THREAD_FOLDER_RULE_PATTERN_LENGTH = 200;

const ThreadFolderRulePattern = TrimmedNonEmptyString.check(
  Schema.isMaxLength(MAX_THREAD_FOLDER_RULE_PATTERN_LENGTH),
);
const ThreadFolderRuleList = <S extends Schema.Top>(item: S) =>
  Schema.Array(item).check(Schema.isMinLength(1), Schema.isMaxLength(20));

/**
 * Which new threads a folder files automatically. `smart`, `branches`, and `worktrees` each add
 * threads: a thread whose work fits the folder name, or that is on any listed branch or worktree.
 * Every other field present must also match. Patterns are case-insensitive; `*` matches any run.
 */
export const ThreadFolderRule = Schema.Struct({
  smart: Schema.optional(Schema.Boolean),
  projectIds: Schema.optional(ThreadFolderRuleList(ProjectId)),
  branches: Schema.optional(ThreadFolderRuleList(ThreadFolderRulePattern)),
  /** Matches the full worktree path or its last segment. */
  worktrees: Schema.optional(ThreadFolderRuleList(ThreadFolderRulePattern)),
  /** Matches when the title contains any of these. */
  titleKeywords: Schema.optional(ThreadFolderRuleList(ThreadFolderRulePattern)),
  /** true: the thread has a linked or branch pull request; false: it has none. */
  pullRequest: Schema.optional(Schema.Boolean),
  providerInstanceIds: Schema.optional(ThreadFolderRuleList(ProviderInstanceId)),
});
export type ThreadFolderRule = typeof ThreadFolderRule.Type;

export const ThreadFolder = Schema.Struct({
  id: ThreadFolderId,
  name: ThreadFolderName,
  icon: Schema.NullOr(ReceivedProjectIcon),
  // Deleted threads drop out; clients still skip ids they have not loaded.
  threadIds: Schema.Array(ThreadId),
  rule: Schema.NullOr(ThreadFolderRule),
  /** Whether threads created after `ruleSetAt` that match `rule` are filed here. */
  autoFile: Schema.Boolean,
  ruleSetAt: Schema.NullOr(IsoDateTime),
  /** A pinned folder stays on top, above unpinned ones, whatever its threads are doing. */
  pinnedAt: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  /** The directory new threads from this folder work in, or null when the folder has none. */
  workspaceRoot: Schema.NullOr(ThreadFolderWorkspaceRoot).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /** The folder this one sits in, or null at the top level. Folders nest two levels at most. */
  parentFolderId: Schema.NullOr(ThreadFolderId).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type ThreadFolder = typeof ThreadFolder.Type;

/** "Parent / Child" for a subfolder, so two subfolders with the same name differ. */
export function threadFolderPath(
  folders: ReadonlyArray<Pick<ThreadFolder, "id" | "name">>,
  folder: Pick<ThreadFolder, "name" | "parentFolderId">,
): string {
  const parent =
    folder.parentFolderId === null
      ? undefined
      : folders.find((candidate) => candidate.id === folder.parentFolderId);
  return parent === undefined ? folder.name : `${parent.name} / ${folder.name}`;
}

export const ThreadFolderListInput = Schema.Struct({});
export type ThreadFolderListInput = typeof ThreadFolderListInput.Type;

export const ThreadFolderListResult = Schema.Struct({
  folders: ForwardCompatibleArray(ThreadFolder),
});
export type ThreadFolderListResult = typeof ThreadFolderListResult.Type;

const ThreadFolderMoveThreadIds = Schema.Array(ThreadId).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(MAX_THREAD_FOLDER_MOVE_THREADS),
);

export const ThreadFolderMutation = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("folder.create"),
    folderId: ThreadFolderId,
    name: ThreadFolderName,
    icon: Schema.optional(Schema.NullOr(ProjectIconOverride)),
    threadIds: Schema.optional(ThreadFolderMoveThreadIds),
    rule: Schema.optional(Schema.NullOr(ThreadFolderRule)),
    autoFile: Schema.optional(Schema.Boolean),
    workspaceRoot: Schema.optional(Schema.NullOr(ThreadFolderWorkspaceRoot)),
    /** Creates a subfolder inside this top-level folder. */
    parentFolderId: Schema.optional(Schema.NullOr(ThreadFolderId)),
  }),
  Schema.Struct({
    type: Schema.Literal("folder.update"),
    folderId: ThreadFolderId,
    name: Schema.optional(ThreadFolderName),
    icon: Schema.optional(Schema.NullOr(ProjectIconOverride)),
    rule: Schema.optional(Schema.NullOr(ThreadFolderRule)),
    autoFile: Schema.optional(Schema.Boolean),
    pinned: Schema.optional(Schema.Boolean),
    // null unbinds the folder from its directory.
    workspaceRoot: Schema.optional(Schema.NullOr(ThreadFolderWorkspaceRoot)),
  }),
  Schema.Struct({
    // Orders a folder among its siblings, the folders with the same parent.
    type: Schema.Literal("folder.reorder"),
    folderId: ThreadFolderId,
    // null moves the folder to the end.
    beforeFolderId: Schema.NullOr(ThreadFolderId),
  }),
  Schema.Struct({
    // Puts a folder inside a top-level folder, or back at the top level with null.
    type: Schema.Literal("folder.nest"),
    folderId: ThreadFolderId,
    parentFolderId: Schema.NullOr(ThreadFolderId),
  }),
  Schema.Struct({
    // Moves every unfiled thread related to the folder into it: its rule, or else its name.
    type: Schema.Literal("folder.applyRule"),
    folderId: ThreadFolderId,
  }),
  Schema.Struct({
    // Threads leave the folder; its subfolders move to the top level with their threads.
    type: Schema.Literal("folder.delete"),
    folderId: ThreadFolderId,
  }),
  Schema.Struct({
    type: Schema.Literal("folder.move"),
    threadIds: ThreadFolderMoveThreadIds,
    // null takes the threads out of their folder.
    folderId: Schema.NullOr(ThreadFolderId),
  }),
]);
export type ThreadFolderMutation = typeof ThreadFolderMutation.Type;

export const ThreadFolderMutationResult = Schema.Struct({
  folders: ForwardCompatibleArray(ThreadFolder),
});
export type ThreadFolderMutationResult = typeof ThreadFolderMutationResult.Type;

export class ThreadFolderError extends Schema.TaggedError<ThreadFolderError>()(
  "ThreadFolderError",
  {
    message: Schema.String,
    folderId: Schema.optional(ThreadFolderId),
    cause: Schema.optional(Schema.Defect()),
  },
) {}
