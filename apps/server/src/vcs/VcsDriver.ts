import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

import type {
  VcsError,
  VcsInitInput,
  VcsListRemotesResult,
  VcsListWorkspaceFilesResult,
  VcsRepositoryIdentity,
} from "@t3tools/contracts";
import { CheckpointRef } from "@t3tools/contracts";
import type { VcsCheckpointRecoveryFidelity } from "./checkpointRecoveryFidelity.ts";
import * as VcsProcess from "./VcsProcess.ts";

export interface VcsCaptureCheckpointInput {
  readonly cwd: string;
  readonly checkpointRef: CheckpointRef;
  /** The checkpoint this one follows, so a turn that switched branches starts where it landed. */
  readonly previousCheckpointRef?: CheckpointRef;
  /** Folders below `cwd` (relative, `/`-separated) that other checkpoints own, such as nested clones. */
  readonly excludePaths?: ReadonlyArray<string>;
  /** Propagate submodule enumeration and nested capture failures instead of skipping them. */
  readonly strictSubmodules?: boolean;
  /** Fail closed if any file or index tree cannot be captured completely (no --ignore-errors). */
  readonly requireCompleteSnapshot?: boolean;
  /** Additional checkpoint refs whose gitlinks should be included when enumerating strict submodules. */
  readonly submoduleContextRefs?: ReadonlyArray<CheckpointRef>;
  /** Optional ref where the original Git index tree is also captured (recursively in submodules). */
  readonly indexCheckpointRef?: CheckpointRef;
  /** Called only when the original index tree was captured cleanly across root and populated submodules. */
  readonly onConfirmedIndexCaptured?: () => void;
  /** Optional fidelity store to capture raw `.git/index` bytes, worktree bytes, and POSIX modes across root and submodules. */
  readonly recoveryFidelity?: VcsCheckpointRecoveryFidelity;
  /** Called only when full fidelity snapshots were captured across root and populated submodules. */
  readonly onConfirmedFidelityCaptured?: () => void;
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
  /** A commit `resolveCleanHead` returned for this folder. */
  readonly head: string;
  /**
   * When the folder was seen clean, in epoch seconds, if that was earlier than now. Commits made
   * after a checkpoint count as the turn's own work, so a late snapshot must not postdate them.
   */
  readonly seenAt?: number;
}

export interface VcsRestoreCheckpointInput {
  readonly cwd: string;
  readonly checkpointRef: CheckpointRef;
  readonly fallbackToHead?: boolean;
  /** Folders below `cwd` the restore leaves as they are, as in a capture. */
  readonly excludePaths?: ReadonlyArray<string>;
  /** Called only when a typed failure occurred before any workspace file could change. */
  readonly onConfirmedWorkspaceUnchanged?: () => void;
  /** Propagate missing submodule refs, enumeration failures, and nested restore failures. */
  readonly strictSubmodules?: boolean;
  /** Additional checkpoint refs whose gitlinks should be included when enumerating strict submodules. */
  readonly submoduleContextRefs?: ReadonlyArray<CheckpointRef>;
  /** Preserve pre-existing ignored untracked files across `.gitignore` changes during `git clean`. */
  readonly preserveIgnoredFiles?: boolean;
  /** Optional ref holding the original Git index tree to restore instead of resetting to HEAD. */
  readonly indexCheckpointRef?: CheckpointRef;
  /** Called only when pre-existing ignored files were confirmed protected across all touched repositories. */
  readonly onConfirmedIgnoredFilesPreserved?: () => void;
  /** Called only when `indexCheckpointRef` was restored across root and populated submodules. */
  readonly onConfirmedIndexRestored?: () => void;
  /** Optional fidelity store captured before forward restore; applied and verified during compensation. */
  readonly recoveryFidelity?: VcsCheckpointRecoveryFidelity;
  /** Called only when raw index, worktree bytes, POSIX modes, symlinks, and HEAD were verified identical across root and submodules. */
  readonly onConfirmedFidelityRestored?: () => void;
}

export const CHECKPOINT_DIFF_MAX_OUTPUT_BYTES = 10_000_000;

export interface VcsDiffCheckpointsInput {
  readonly cwd: string;
  readonly fromCheckpointRef: CheckpointRef;
  readonly toCheckpointRef: CheckpointRef;
  readonly fallbackFromToHead?: boolean;
  readonly ignoreWhitespace: boolean;
  readonly format?: "patch" | "numstat";
  /** Maximum bytes collected from the diff command. */
  readonly maxOutputBytes?: number;
  /** An empty list yields an empty diff. */
  readonly filePaths?: ReadonlyArray<string>;
  /** Folders below `cwd` left out of the diff, as in a capture. */
  readonly excludePaths?: ReadonlyArray<string>;
  /** The refs' range as their capture returned it; the refs are then not read. */
  readonly range?: VcsCheckpointRange;
}

export interface VcsListAuthoredPathsInput {
  readonly cwd: string;
  readonly fromCheckpointRef: CheckpointRef;
  readonly toCheckpointRef: CheckpointRef;
  /** The refs' range as their capture returned it; the refs are then not read. */
  readonly range?: VcsCheckpointRange;
}

export interface VcsDeleteCheckpointRefsInput {
  readonly cwd: string;
  readonly checkpointRefs: ReadonlyArray<CheckpointRef>;
  /** Additional checkpoint refs whose gitlinks should be included when cleaning submodule refs. */
  readonly submoduleContextRefs?: ReadonlyArray<CheckpointRef>;
  /** Optional fidelity store holding validated submodule gitdirs so deinitialized submodules are also cleaned. */
  readonly recoveryFidelity?: VcsCheckpointRecoveryFidelity;
}

export interface VcsVerifyRecoveryFidelityInput {
  readonly cwd: string;
  readonly recoveryFidelity: VcsCheckpointRecoveryFidelity;
  readonly excludePaths?: ReadonlyArray<string>;
  readonly strictSubmodules?: boolean;
  readonly submoduleContextRefs?: ReadonlyArray<CheckpointRef>;
}

export interface VcsCheckpointOps {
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
  readonly hasCheckpointRef: (
    input: Pick<
      VcsRestoreCheckpointInput,
      | "cwd"
      | "checkpointRef"
      | "excludePaths"
      | "strictSubmodules"
      | "submoduleContextRefs"
      | "preserveIgnoredFiles"
    >,
  ) => Effect.Effect<boolean, VcsError>;
  /**
   * Names `fromCheckpointRef`'s commit `toCheckpointRef` too, keeping an existing one. False, copying
   * nothing, when the source is absent or the folder holds populated submodules (their own refs).
   */
  readonly copyCheckpointRef: (
    input: Omit<VcsListAuthoredPathsInput, "range">,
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
  readonly restoreCheckpoint: (
    input: VcsRestoreCheckpointInput,
  ) => Effect.Effect<boolean, VcsError>;
  readonly diffCheckpoints: (input: VcsDiffCheckpointsInput) => Effect.Effect<string, VcsError>;
  readonly listAuthoredPaths: (
    input: VcsListAuthoredPathsInput,
  ) => Effect.Effect<ReadonlySet<string> | null, VcsError>;
  readonly deleteCheckpointRefs: (
    input: VcsDeleteCheckpointRefsInput,
  ) => Effect.Effect<void, VcsError>;
  readonly verifyRecoveryFidelity: (
    input: VcsVerifyRecoveryFidelityInput,
  ) => Effect.Effect<boolean, VcsError>;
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
