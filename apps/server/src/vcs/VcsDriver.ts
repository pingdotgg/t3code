import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

import { CheckpointRef, type RunId } from "@t3tools/contracts/baseSchemas";
import type { VcsInitInput } from "@t3tools/contracts/git";
import type {
  VcsError,
  VcsListRemotesResult,
  VcsListWorkspaceFilesResult,
  VcsRepositoryIdentity,
} from "@t3tools/contracts/vcs";
import * as VcsProcess from "./VcsProcess.ts";

export const CHECKPOINT_REFS_PREFIX = "refs/t3/orchestration-v2/checkpoints";
export const turnStartRef = (to: CheckpointRef) => CheckpointRef.make(`${to}-start`);
export const CHECKPOINT_WORKTREE_MISMATCH =
  "This checkpoint could not be matched to the current worktree. Rewind the conversation without restoring files instead.";

export interface VcsCaptureCheckpointInput {
  readonly cwd: string;
  readonly checkpointRef: CheckpointRef;
  readonly runId?: RunId | null;
  /** The checkpoint this one follows, so a turn that switched branches starts where it landed. */
  readonly previousCheckpointRef?: CheckpointRef;
  /** The folder changed, so a previous checkpoint that does not name its worktree is not its start. */
  readonly moved?: boolean;
  /** Folders below `cwd` (relative, `/`-separated) that other checkpoints own, such as nested clones. */
  readonly excludePaths?: ReadonlyArray<string>;
  /** A slow first add can prepare blobs for a future snapshot without publishing a checkpoint. */
  readonly onStagingTimeout?: (prepare: Effect.Effect<void, VcsError>) => void;
  /** Saves the folder whatever it adds, for a snapshot that must not be lost. */
  readonly anySize?: true;
}

/**
 * A turn's range as its capture found it, so summarizing it need not ask Git again. Commits, not
 * refs: a later capture cannot move them.
 */
export interface VcsCheckpointRange {
  /** Where the turn started: the previous checkpoint, or its turn start after a branch switch. */
  readonly from: string;
  /** The checkpoint just captured. */
  readonly to: string;
  /** `from`'s commit time, in epoch seconds. */
  readonly fromCapturedAt: string;
  /** The HEAD `from` and `to` recorded as first parent; empty for none. */
  readonly startHead: string;
  readonly endHead: string;
  /** `to` holds the same files as `from`, so the turn changed nothing. */
  readonly unchanged: boolean;
}

export interface VcsCaptureHeadCheckpointInput {
  readonly cwd: string;
  readonly checkpointRef: CheckpointRef;
  readonly runId?: RunId | null;
  /** A commit `resolveCleanHead` returned for this folder. */
  readonly head: string;
  /**
   * When the folder was seen clean, in epoch seconds, if that was earlier than now. Commits made
   * after a checkpoint count as the turn's own work, so a late snapshot must not postdate them.
   */
  readonly seenAt?: number;
}

export interface VcsPrepareRestoreInput {
  readonly cwd: string;
  readonly checkpointRef: CheckpointRef;
  /** Folders below `cwd` the restore leaves as they are, as in a capture. */
  readonly excludePaths?: ReadonlyArray<string>;
}

/** Opaque pre-restore workspace probe produced by `prepareRestore` and consumed by `restoreCheckpoint`. */
export interface VcsPreparedRestore {
  readonly _brand: "VcsPreparedRestore";
}

export interface VcsRestoreCheckpointInput {
  readonly cwd: string;
  readonly checkpointRef: CheckpointRef;
  readonly fallbackToHead?: boolean;
  /** Folders below `cwd` the restore leaves as they are, as in a capture. */
  readonly excludePaths?: ReadonlyArray<string>;
  /** Checkpoint ref just captured from the workspace under the same lock, for diff-based restore. */
  readonly currentCheckpointRef?: CheckpointRef;
  /** Read-only workspace probe collected under the same lock by `prepareRestore`. */
  readonly prepared?: VcsPreparedRestore;
}

export const CHECKPOINT_DIFF_MAX_OUTPUT_BYTES = 10_000_000;

export interface VcsDiffCheckpointsInput extends VcsListAuthoredPathsInput {
  readonly fallbackFromToHead?: boolean;
  readonly ignoreWhitespace: boolean;
  readonly format?: "patch" | "numstat";
  /** Maximum bytes collected from the diff command. */
  readonly maxOutputBytes?: number;
  /** An empty list yields an empty diff. */
  readonly filePaths?: ReadonlyArray<string>;
  /** Folders below `cwd` left out of the diff, as in a capture. */
  readonly excludePaths?: ReadonlyArray<string>;
}

export interface VcsListAuthoredPathsInput {
  readonly cwd: string;
  readonly fromCheckpointRef: CheckpointRef;
  readonly toCheckpointRef: CheckpointRef;
  /** A single turn may have its own baseline after a move. */
  readonly turnStartRef?: CheckpointRef;
  /** The refs' range as their capture returned it; the refs are then not read. */
  readonly range?: VcsCheckpointRange;
}

export interface VcsDeleteCheckpointRefsInput {
  readonly cwd: string;
  readonly checkpointRefs: ReadonlyArray<CheckpointRef>;
}

export interface VcsCheckpointOps {
  readonly prepareCheckpoint?: (cwd: string) => Effect.Effect<void>;
  /** The range from `previousCheckpointRef`, or null when there is none to compare with. */
  readonly captureCheckpoint: (
    input: VcsCaptureCheckpointInput,
  ) => Effect.Effect<VcsCheckpointRange | null, VcsError>;
  /**
   * HEAD's commit when the folder matches it exactly: nothing staged, modified or untracked.
   * Null otherwise. One status, where a capture stages the whole worktree.
   */
  readonly resolveCleanHead: (cwd: string) => Effect.Effect<string | null, VcsError>;
  /** Snapshots a folder that was clean at `head` from that commit, without reading its files. */
  readonly captureHeadCheckpoint: (
    input: VcsCaptureHeadCheckpointInput,
  ) => Effect.Effect<void, VcsError>;
  /**
   * Names some checkpoint saved next to `checkpointRef` `markRef` too. Only the name means anything,
   * so this stores nothing and works before a first commit. Does nothing when none is saved.
   */
  readonly markCheckpointScope: (input: {
    readonly cwd: string;
    readonly checkpointRef: CheckpointRef;
    readonly markRef: CheckpointRef;
  }) => Effect.Effect<void, VcsError>;
  readonly hasCheckpointRef: (
    input: Omit<VcsRestoreCheckpointInput, "fallbackToHead"> & {
      /**
       * Worktrees share refs. Fails with `CHECKPOINT_WORKTREE_MISMATCH` when another one wrote it.
       * Older checkpoints don't name theirs. "assumed" accepts them, "named" refuses them, and
       * "unless-elsewhere" refuses one that only another worktree's reflog can account for.
       */
      readonly sameWorktree?: "assumed" | "named" | "unless-elsewhere";
      /** With `sameWorktree`: also fails when the ref no longer holds this run's snapshot. */
      readonly runId?: RunId | null;
    },
  ) => Effect.Effect<boolean, VcsError>;
  /** The folder's checkpoint refs whose full name starts with `prefix`, with their commit times. */
  readonly listCheckpointRefs: (input: {
    readonly cwd: string;
    readonly prefix: string;
  }) => Effect.Effect<
    ReadonlyArray<{ readonly checkpointRef: CheckpointRef; readonly committedAtSeconds: number }>,
    VcsError
  >;
  /**
   * Names `fromCheckpointRef`'s commit `toCheckpointRef` too, keeping an existing one. False, copying
   * nothing, when the source is absent or the folder holds populated submodules (their own refs).
   */
  readonly copyCheckpointRef: (
    input: Omit<VcsListAuthoredPathsInput, "range"> & Pick<VcsCaptureCheckpointInput, "moved">,
  ) => Effect.Effect<boolean, VcsError>;
  /**
   * Names `fromCheckpointRef`'s commit `toCheckpointRef` too when a capture of the folder would
   * record the files that commit holds, for the price of one status instead of staging them all.
   * False, copying nothing, when a file, HEAD or a submodule changed, or when that cannot be told
   * without a capture.
   */
  readonly copyCheckpointRefIfUnchanged: (
    input: Omit<VcsListAuthoredPathsInput, "range"> & {
      /** Folders below `cwd` left out, as in a capture. */
      readonly excludePaths?: ReadonlyArray<string>;
    },
  ) => Effect.Effect<boolean, VcsError>;
  readonly prepareRestore?: (
    input: VcsPrepareRestoreInput,
  ) => Effect.Effect<VcsPreparedRestore | undefined>;
  /** True when another process holds the folder's Git index lock. */
  readonly isIndexLocked?: (cwd: string) => Effect.Effect<boolean>;
  readonly restoreCheckpoint: (
    input: VcsRestoreCheckpointInput,
  ) => Effect.Effect<boolean, VcsError>;
  /**
   * Copies the index of the folder's repository and its populated submodules until the scope closes.
   * The returned effect puts the copies back; an index it cannot copy or put back is left alone.
   */
  readonly saveIndex: (cwd: string) => Effect.Effect<Effect.Effect<void>, never, Scope.Scope>;
  readonly diffCheckpoints: (input: VcsDiffCheckpointsInput) => Effect.Effect<string, VcsError>;
  readonly listAuthoredPaths: (
    input: VcsListAuthoredPathsInput,
  ) => Effect.Effect<ReadonlySet<string> | null, VcsError>;
  readonly deleteCheckpointRefs: (
    input: VcsDeleteCheckpointRefsInput,
  ) => Effect.Effect<void, VcsError>;
}

export class VcsDriver extends Context.Service<
  VcsDriver,
  {
    readonly execute: (
      input: Omit<VcsProcess.VcsProcessInput, "command">,
    ) => Effect.Effect<VcsProcess.VcsProcessOutput, VcsError>;
    readonly checkpoints: VcsCheckpointOps;
    readonly detectRepository: (
      cwd: string,
    ) => Effect.Effect<VcsRepositoryIdentity | null, VcsError>;
    readonly isInsideWorkTree: (cwd: string) => Effect.Effect<boolean, VcsError>;
    readonly listWorkspaceFiles: (
      cwd: string,
    ) => Effect.Effect<VcsListWorkspaceFilesResult, VcsError>;
    readonly listRemotes: (cwd: string) => Effect.Effect<VcsListRemotesResult, VcsError>;
    readonly filterIgnoredPaths: (
      cwd: string,
      relativePaths: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<string>, VcsError>;
    readonly initRepository: (input: VcsInitInput) => Effect.Effect<void, VcsError>;
  }
>()("t3/vcs/VcsDriver") {}
