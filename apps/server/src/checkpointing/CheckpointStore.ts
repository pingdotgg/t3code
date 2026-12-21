import { VcsUnsupportedOperationError, type CheckpointRef } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import type { CheckpointStoreError } from "./Errors.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import {
  SCOPED_RESTORE_STALE_DETAIL,
  type VcsCaptureCheckpointInput,
  type VcsCheckpointOps,
  type VcsCheckpointRange,
  type VcsPreviewScopedCheckpointRestoreInput,
  type VcsPreviewScopedCheckpointRestoreResult,
  type VcsRestoreScopedCheckpointInput,
  type VcsScopedCheckpointRestoreAction,
  type VcsScopedCheckpointRestoreFile,
  type VcsScopedCheckpointRestorePath,
  type VcsVerifyScopedCheckpointRestoreInput,
  type VcsVerifyScopedCheckpointRestoreResult,
} from "../vcs/VcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";

export { SCOPED_RESTORE_STALE_DETAIL };

export type CaptureCheckpointInput = VcsCaptureCheckpointInput;

export type CheckpointRange = VcsCheckpointRange;

export type ScopedCheckpointRestoreAction = VcsScopedCheckpointRestoreAction;

export type ScopedCheckpointRestoreFile = VcsScopedCheckpointRestoreFile;

export type PreviewScopedCheckpointRestoreInput = VcsPreviewScopedCheckpointRestoreInput;

export type PreviewScopedCheckpointRestoreResult = VcsPreviewScopedCheckpointRestoreResult;

export type ScopedCheckpointRestorePath = VcsScopedCheckpointRestorePath;

export type VerifyScopedCheckpointRestoreInput = VcsVerifyScopedCheckpointRestoreInput;

export type VerifyScopedCheckpointRestoreResult = VcsVerifyScopedCheckpointRestoreResult;

export type RestoreScopedCheckpointInput = VcsRestoreScopedCheckpointInput;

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
}

export class CheckpointStore extends Context.Service<
  CheckpointStore,
  {
    readonly isGitRepository: (cwd: string) => Effect.Effect<boolean, CheckpointStoreError>;

    readonly prepareProjectCheckpoint: (
      cwd: string,
    ) => Effect.Effect<void, never, ProjectStore.ProjectStoreV2>;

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
      input: Omit<RestoreCheckpointInput, "fallbackToHead">,
    ) => Effect.Effect<boolean, CheckpointStoreError>;

    readonly copyCheckpointRef: VcsCheckpointOps["copyCheckpointRef"];

    readonly copyCheckpointRefIfUnchanged: VcsCheckpointOps["copyCheckpointRefIfUnchanged"];

    readonly restoreCheckpoint: (
      input: RestoreCheckpointInput,
    ) => Effect.Effect<boolean, CheckpointStoreError>;

    readonly previewScopedCheckpointRestore: (
      input: PreviewScopedCheckpointRestoreInput,
    ) => Effect.Effect<PreviewScopedCheckpointRestoreResult | null, CheckpointStoreError>;

    readonly verifyScopedCheckpointRestore: (
      input: VerifyScopedCheckpointRestoreInput,
    ) => Effect.Effect<VerifyScopedCheckpointRestoreResult, CheckpointStoreError>;

    readonly restoreScopedCheckpoint: (
      input: RestoreScopedCheckpointInput,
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
  }
>()("t3/checkpointing/CheckpointStore") {}

/** @public */
export const make = Effect.gen(function* () {
  const vcsRegistry = yield* VcsDriverRegistry.VcsDriverRegistry;
  const preparationPermit = yield* Semaphore.make(1);

  const prepareProjectCheckpoint = Effect.fn("CheckpointStore.prepareProjectCheckpoint")(
    function* (cwd: string) {
      // Hydrating a project can discover folders and persist changes for an unsent draft.
      const projects = yield* ProjectStore.ProjectStoreV2;
      const project = yield* projects.findActiveByWorkspaceRoot(cwd);
      if (Option.isNone(project)) return;
      const root = project.value.workspaceRoot;
      const handle = yield* vcsRegistry.detect({ cwd: root });
      yield* handle?.driver.checkpoints.prepareCheckpoint?.(root) ?? Effect.void;
    },
    (effect) =>
      effect.pipe(
        Effect.provideService(VcsProcess.CheckpointPreparation, true),
        Effect.timeout("3 seconds"),
        preparationPermit.withPermitsIfAvailable(1),
        Effect.ignore,
      ),
  );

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
    const checkpoints = yield* resolveCheckpoints(input.cwd);
    return yield* checkpoints.restoreCheckpoint(input);
  });

  const resolveScopedCheckpoints = Effect.fn("CheckpointStore.resolveScopedCheckpoints")(function* (
    cwd: string,
    operation: string,
  ) {
    const handle = yield* vcsRegistry.resolve({ cwd });
    const checkpoints = handle.driver.checkpoints;
    if (
      !checkpoints.previewScopedCheckpointRestore ||
      !checkpoints.verifyScopedCheckpointRestore ||
      !checkpoints.restoreScopedCheckpoint
    ) {
      return yield* new VcsUnsupportedOperationError({
        operation,
        kind: handle.kind,
        detail: `Scoped checkpoint restore is not supported for ${handle.kind} repositories.`,
      });
    }
    return {
      previewScopedCheckpointRestore: checkpoints.previewScopedCheckpointRestore,
      verifyScopedCheckpointRestore: checkpoints.verifyScopedCheckpointRestore,
      restoreScopedCheckpoint: checkpoints.restoreScopedCheckpoint,
    };
  });

  const previewScopedCheckpointRestore: CheckpointStore["Service"]["previewScopedCheckpointRestore"] =
    Effect.fn("CheckpointStore.previewScopedCheckpointRestore")(function* (input) {
      const checkpoints = yield* resolveScopedCheckpoints(
        input.cwd,
        "CheckpointStore.previewScopedCheckpointRestore",
      );
      return yield* checkpoints.previewScopedCheckpointRestore(input);
    });

  const verifyScopedCheckpointRestore: CheckpointStore["Service"]["verifyScopedCheckpointRestore"] =
    Effect.fn("CheckpointStore.verifyScopedCheckpointRestore")(function* (input) {
      const checkpoints = yield* resolveScopedCheckpoints(
        input.cwd,
        "CheckpointStore.verifyScopedCheckpointRestore",
      );
      return yield* checkpoints.verifyScopedCheckpointRestore(input);
    });

  const restoreScopedCheckpoint: CheckpointStore["Service"]["restoreScopedCheckpoint"] = Effect.fn(
    "CheckpointStore.restoreScopedCheckpoint",
  )(function* (input) {
    const checkpoints = yield* resolveScopedCheckpoints(
      input.cwd,
      "CheckpointStore.restoreScopedCheckpoint",
    );
    return yield* checkpoints.restoreScopedCheckpoint(input);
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

  return CheckpointStore.of({
    isGitRepository,
    prepareProjectCheckpoint,
    captureCheckpoint,
    resolveCleanHead,
    captureHeadCheckpoint,
    hasCheckpointRef,
    copyCheckpointRef,
    copyCheckpointRefIfUnchanged,
    restoreCheckpoint,
    previewScopedCheckpointRestore,
    verifyScopedCheckpointRestore,
    restoreScopedCheckpoint,
    diffCheckpoints,
    listAuthoredPaths,
    deleteCheckpointRefs,
  });
});

export const layer = Layer.effect(CheckpointStore, make);
