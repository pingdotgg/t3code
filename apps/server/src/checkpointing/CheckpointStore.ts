import { type CheckpointRef } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { CheckpointStoreError } from "./Errors.ts";
import type { VcsCheckpointRecoveryFidelity } from "../vcs/checkpointRecoveryFidelity.ts";
import type {
  VcsCheckpointOps,
  VcsCheckpointRange,
  VcsVerifyRecoveryFidelityInput,
} from "../vcs/VcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";

export interface CaptureCheckpointInput {
  readonly cwd: string;
  readonly checkpointRef: CheckpointRef;
  /** The checkpoint this one follows, so a turn that switched branches starts where it landed. */
  readonly previousCheckpointRef?: CheckpointRef;
  /** Folders below `cwd` (relative, `/`-separated) that have their own checkpoints. */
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

export type CheckpointRange = VcsCheckpointRange;

export interface CaptureHeadCheckpointInput {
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

export interface RestoreCheckpointInput {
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

export interface DiffCheckpointsInput {
  readonly cwd: string;
  readonly fromCheckpointRef: CheckpointRef;
  readonly toCheckpointRef: CheckpointRef;
  readonly fallbackFromToHead?: boolean;
  readonly ignoreWhitespace: boolean;
  readonly format?: "patch" | "numstat";
  /** Maximum bytes collected from the diff command. */
  readonly maxOutputBytes?: number;
  /** Limits the diff to these exact paths. An empty list yields an empty diff. */
  readonly filePaths?: ReadonlyArray<string>;
  /** Folders below `cwd` left out of the diff, as in a capture. */
  readonly excludePaths?: ReadonlyArray<string>;
  /** The refs' range as their capture returned it; the refs are then not read. */
  readonly range?: VcsCheckpointRange;
}

export interface ListAuthoredPathsInput {
  readonly cwd: string;
  readonly fromCheckpointRef: CheckpointRef;
  readonly toCheckpointRef: CheckpointRef;
  /** The refs' range as their capture returned it; the refs are then not read. */
  readonly range?: VcsCheckpointRange;
}

export interface DeleteCheckpointRefsInput {
  readonly cwd: string;
  readonly checkpointRefs: ReadonlyArray<CheckpointRef>;
  /** Additional checkpoint refs whose gitlinks should be included when cleaning submodule refs. */
  readonly submoduleContextRefs?: ReadonlyArray<CheckpointRef>;
  /** Optional fidelity store holding validated submodule gitdirs so deinitialized submodules are also cleaned. */
  readonly recoveryFidelity?: VcsCheckpointRecoveryFidelity;
}

export class CheckpointStore extends Context.Service<
  CheckpointStore,
  {
    readonly isGitRepository: (cwd: string) => Effect.Effect<boolean, CheckpointStoreError>;

    /** The range from `previousCheckpointRef`, or null when there is none to compare with. */
    readonly captureCheckpoint: (
      input: CaptureCheckpointInput,
    ) => Effect.Effect<VcsCheckpointRange | null, CheckpointStoreError>;

    /**
     * HEAD's commit when the folder matches it exactly: nothing staged, modified or untracked.
     * Null otherwise. One status, where a capture stages the whole worktree.
     */
    readonly resolveCleanHead: (cwd: string) => Effect.Effect<string | null, CheckpointStoreError>;

    /** Snapshots a folder that was clean at `head` from that commit, without reading its files. */
    readonly captureHeadCheckpoint: (
      input: CaptureHeadCheckpointInput,
    ) => Effect.Effect<void, CheckpointStoreError>;

    readonly hasCheckpointRef: (
      input: Pick<
        RestoreCheckpointInput,
        | "cwd"
        | "checkpointRef"
        | "excludePaths"
        | "strictSubmodules"
        | "submoduleContextRefs"
        | "preserveIgnoredFiles"
      >,
    ) => Effect.Effect<boolean, CheckpointStoreError>;

    readonly copyCheckpointRef: VcsCheckpointOps["copyCheckpointRef"];

    readonly copyCheckpointRefIfUnchanged: VcsCheckpointOps["copyCheckpointRefIfUnchanged"];

    readonly restoreCheckpoint: (
      input: RestoreCheckpointInput,
    ) => Effect.Effect<boolean, CheckpointStoreError>;

    readonly diffCheckpoints: (
      input: DiffCheckpointsInput,
    ) => Effect.Effect<string, CheckpointStoreError>;

    /** Null means HEAD is unchanged or unrecorded; all changed paths then belong to the turn. */
    readonly listAuthoredPaths: (
      input: ListAuthoredPathsInput,
    ) => Effect.Effect<ReadonlySet<string> | null, CheckpointStoreError>;

    readonly deleteCheckpointRefs: (
      input: DeleteCheckpointRefsInput,
    ) => Effect.Effect<void, CheckpointStoreError>;

    readonly verifyRecoveryFidelity: (
      input: VcsVerifyRecoveryFidelityInput,
    ) => Effect.Effect<boolean, CheckpointStoreError>;
  }
>()("t3/checkpointing/CheckpointStore") {}

/** @public */
export const make = Effect.gen(function* () {
  const vcsRegistry = yield* VcsDriverRegistry.VcsDriverRegistry;

  const resolveCheckpoints = Effect.fn("CheckpointStore.resolveCheckpoints")(function* (
    cwd: string,
  ) {
    const handle = yield* vcsRegistry.resolve({ cwd });
    return handle.driver.checkpoints satisfies VcsCheckpointOps;
  });

  // The registry reads an unreadable repository as none; ask Git again so that fails here.
  const isGitRepository: CheckpointStore["Service"]["isGitRepository"] = Effect.fn(
    "CheckpointStore.isGitRepository",
  )(function* (cwd) {
    if ((yield* vcsRegistry.detect({ cwd, requestedKind: "git" })) !== null) return true;
    const git = yield* vcsRegistry.get("git");
    return (yield* git.detectRepository(cwd)) !== null;
  });

  const captureCheckpoint: CheckpointStore["Service"]["captureCheckpoint"] = Effect.fn(
    "captureCheckpoint",
  )(function* (input) {
    const checkpoints = yield* resolveCheckpoints(input.cwd);
    return yield* checkpoints.captureCheckpoint(input);
  });

  const resolveCleanHead: CheckpointStore["Service"]["resolveCleanHead"] = Effect.fn(
    "CheckpointStore.resolveCleanHead",
  )(function* (cwd) {
    const checkpoints = yield* resolveCheckpoints(cwd);
    return yield* checkpoints.resolveCleanHead(cwd);
  });

  const captureHeadCheckpoint: CheckpointStore["Service"]["captureHeadCheckpoint"] = Effect.fn(
    "CheckpointStore.captureHeadCheckpoint",
  )(function* (input) {
    const checkpoints = yield* resolveCheckpoints(input.cwd);
    return yield* checkpoints.captureHeadCheckpoint(input);
  });

  const hasCheckpointRef: CheckpointStore["Service"]["hasCheckpointRef"] = Effect.fn(
    "hasCheckpointRef",
  )(function* (input) {
    const checkpoints = yield* resolveCheckpoints(input.cwd);
    return yield* checkpoints.hasCheckpointRef(input);
  });

  const copyCheckpointRef: CheckpointStore["Service"]["copyCheckpointRef"] = Effect.fn(
    "CheckpointStore.copyCheckpointRef",
  )(function* (input) {
    const checkpoints = yield* resolveCheckpoints(input.cwd);
    return yield* checkpoints.copyCheckpointRef(input);
  });

  const copyCheckpointRefIfUnchanged: CheckpointStore["Service"]["copyCheckpointRefIfUnchanged"] =
    Effect.fn("CheckpointStore.copyCheckpointRefIfUnchanged")(function* (input) {
      const checkpoints = yield* resolveCheckpoints(input.cwd);
      return yield* checkpoints.copyCheckpointRefIfUnchanged(input);
    });

  const restoreCheckpoint: CheckpointStore["Service"]["restoreCheckpoint"] = Effect.fn(
    "restoreCheckpoint",
  )(function* (input) {
    const checkpoints = yield* resolveCheckpoints(input.cwd).pipe(
      Effect.tapError(() => Effect.sync(() => input.onConfirmedWorkspaceUnchanged?.())),
    );
    return yield* checkpoints.restoreCheckpoint(input);
  });

  const diffCheckpoints: CheckpointStore["Service"]["diffCheckpoints"] = Effect.fn(
    "diffCheckpoints",
  )(function* (input) {
    const checkpoints = yield* resolveCheckpoints(input.cwd);
    return yield* checkpoints.diffCheckpoints(input);
  });

  const listAuthoredPaths: CheckpointStore["Service"]["listAuthoredPaths"] = Effect.fn(
    "listAuthoredPaths",
  )(function* (input) {
    const checkpoints = yield* resolveCheckpoints(input.cwd);
    return yield* checkpoints.listAuthoredPaths(input);
  });

  const deleteCheckpointRefs: CheckpointStore["Service"]["deleteCheckpointRefs"] = Effect.fn(
    "deleteCheckpointRefs",
  )(function* (input) {
    const checkpoints = yield* resolveCheckpoints(input.cwd);
    return yield* checkpoints.deleteCheckpointRefs(input);
  });

  const verifyRecoveryFidelity: CheckpointStore["Service"]["verifyRecoveryFidelity"] = Effect.fn(
    "verifyRecoveryFidelity",
  )(function* (input) {
    const checkpoints = yield* resolveCheckpoints(input.cwd);
    return yield* checkpoints.verifyRecoveryFidelity(input);
  });

  return CheckpointStore.of({
    isGitRepository,
    captureCheckpoint,
    resolveCleanHead,
    captureHeadCheckpoint,
    hasCheckpointRef,
    copyCheckpointRef,
    copyCheckpointRefIfUnchanged,
    restoreCheckpoint,
    diffCheckpoints,
    listAuthoredPaths,
    deleteCheckpointRefs,
    verifyRecoveryFidelity,
  });
});

export const layer = Layer.effect(CheckpointStore, make);
