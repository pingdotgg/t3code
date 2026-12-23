import type { CheckpointRef, ThreadId } from "@t3tools/contracts/baseSchemas";
import { VcsRepositoryDetectionError } from "@t3tools/contracts/vcs";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import type { CheckpointStoreError } from "./Errors.ts";
import { makeGuestGitCheckpoints } from "./GuestGitCheckpoints.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import type {
  VcsCaptureCheckpointInput,
  VcsCheckpointOps,
  VcsCheckpointRange,
} from "../vcs/VcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as ManagedGuestWorkspace from "../workspace/ManagedGuestWorkspace.ts";
import * as WorkspaceHostAccess from "../workspace/WorkspaceHostAccess.ts";

interface CheckpointLocation {
  readonly cwd: string;
  readonly threadId?: ThreadId;
}

export type CaptureCheckpointInput = VcsCaptureCheckpointInput & {
  readonly threadId?: ThreadId;
};

export type CheckpointRange = VcsCheckpointRange;

export interface CaptureHeadCheckpointInput extends CheckpointLocation {
  readonly checkpointRef: CheckpointRef;
  /** A commit `resolveCleanHead` returned for this folder. */
  readonly head: string;
  /**
   * When the folder was seen clean, in epoch seconds, if that was earlier than now. Commits made
   * after a checkpoint count as the turn's own work, so a late snapshot must not postdate them.
   */
  readonly seenAt?: number;
}

export interface RestoreCheckpointInput extends CheckpointLocation {
  readonly checkpointRef: CheckpointRef;
  readonly fallbackToHead?: boolean;
  /** Folders below `cwd` the restore leaves as they are, as in a capture. */
  readonly excludePaths?: ReadonlyArray<string>;
}

export interface DiffCheckpointsInput extends CheckpointLocation {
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

export interface ListAuthoredPathsInput extends CheckpointLocation {
  readonly fromCheckpointRef: CheckpointRef;
  readonly toCheckpointRef: CheckpointRef;
  /** The refs' range as their capture returned it; the refs are then not read. */
  readonly range?: VcsCheckpointRange;
}

export interface DeleteCheckpointRefsInput extends CheckpointLocation {
  readonly checkpointRefs: ReadonlyArray<CheckpointRef>;
}

export class CheckpointStore extends Context.Service<
  CheckpointStore,
  {
    readonly isGitRepository: (
      cwd: string,
      threadId?: ThreadId,
    ) => Effect.Effect<boolean, CheckpointStoreError>;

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
    readonly resolveCleanHead: (
      cwd: string,
      threadId?: ThreadId,
    ) => Effect.Effect<string | null, CheckpointStoreError>;

    /** Snapshots a folder that was clean at `head` from that commit, without reading its files. */
    readonly captureHeadCheckpoint: (
      input: CaptureHeadCheckpointInput,
    ) => Effect.Effect<void, CheckpointStoreError>;

    readonly hasCheckpointRef: (
      input: Omit<RestoreCheckpointInput, "fallbackToHead">,
    ) => Effect.Effect<boolean, CheckpointStoreError>;

    readonly copyCheckpointRef: (
      input: Omit<ListAuthoredPathsInput, "range">,
    ) => Effect.Effect<boolean, CheckpointStoreError>;

    readonly copyCheckpointRefIfUnchanged: (
      input: Omit<ListAuthoredPathsInput, "range"> & {
        readonly excludePaths?: ReadonlyArray<string>;
      },
    ) => Effect.Effect<boolean, CheckpointStoreError>;

    readonly restoreCheckpoint: (
      input: RestoreCheckpointInput,
    ) => Effect.Effect<boolean, CheckpointStoreError>;

    readonly saveIndex: (
      cwd: string,
      threadId?: ThreadId,
    ) => ReturnType<VcsCheckpointOps["saveIndex"]>;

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
  const isGuestWorkspace = yield* WorkspaceHostAccess.WorkspaceHostAccess;

  const guests = Option.getOrUndefined(
    yield* Effect.serviceOption(ManagedGuestWorkspace.ManagedGuestWorkspace),
  );

  const resolveTarget = Effect.fn("CheckpointStore.resolveTarget")(function* (
    cwd: string,
    threadId: ThreadId | undefined,
  ) {
    const unavailable = (cause: unknown) =>
      new VcsRepositoryDetectionError({
        operation: "CheckpointStore.resolveTarget",
        cwd,
        detail: "Could not authorize checkpoints for this workspace.",
        cause,
      });
    const restricted = yield* isGuestWorkspace(cwd, "subtree").pipe(Effect.mapError(unavailable));
    if (!restricted) return null;
    if (threadId === undefined || guests === undefined) {
      return yield* unavailable(
        new WorkspaceHostAccess.WorkspaceHostAccessError({
          reason: "guest-workspace",
        }),
      );
    }
    const workspace = yield* guests.resolve({ threadId, cwd }).pipe(Effect.mapError(unavailable));
    if (workspace === null) {
      return yield* unavailable(
        new ManagedGuestWorkspace.ManagedGuestWorkspaceError({
          stage: "custody",
        }),
      );
    }
    return makeGuestGitCheckpoints(workspace, cwd);
  });

  const preparationPermit = yield* Semaphore.make(1);

  const prepareProjectCheckpoint = Effect.fn("CheckpointStore.prepareProjectCheckpoint")(
    function* (cwd: string) {
      // A sandboxed workspace's files belong to its guest; the host must not hydrate them.
      if (yield* isGuestWorkspace(cwd, "subtree").pipe(Effect.orElseSucceed(() => true))) return;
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
    threadId: ThreadId | undefined,
  ) {
    const guest = yield* resolveTarget(cwd, threadId);
    if (guest !== null) return guest.checkpoints;
    const handle = yield* vcsRegistry.resolve({ cwd });
    return handle.driver.checkpoints satisfies VcsCheckpointOps;
  });

  // The registry reads an unreadable repository as none; ask Git again so that fails here.
  const isGitRepository: CheckpointStore["Service"]["isGitRepository"] = Effect.fn(
    "CheckpointStore.isGitRepository",
  )(function* (cwd, threadId) {
    if (
      threadId === undefined &&
      (yield* isGuestWorkspace(cwd, "subtree").pipe(Effect.orElseSucceed(() => true)))
    ) {
      return false;
    }
    const guest = yield* resolveTarget(cwd, threadId);
    if (guest !== null) return yield* guest.isGitRepository();
    if ((yield* vcsRegistry.detect({ cwd, requestedKind: "git" })) !== null) return true;
    const git = yield* vcsRegistry.get("git");
    return (yield* git.detectRepository(cwd)) !== null;
  });

  const captureCheckpoint: CheckpointStore["Service"]["captureCheckpoint"] = Effect.fn(
    "captureCheckpoint",
  )(function* (input) {
    const checkpoints = yield* resolveCheckpoints(input.cwd, input.threadId);
    return yield* checkpoints.captureCheckpoint(input);
  });

  const resolveCleanHead: CheckpointStore["Service"]["resolveCleanHead"] = Effect.fn(
    "CheckpointStore.resolveCleanHead",
  )(function* (cwd, threadId) {
    const checkpoints = yield* resolveCheckpoints(cwd, threadId);
    return yield* checkpoints.resolveCleanHead(cwd);
  });

  const captureHeadCheckpoint: CheckpointStore["Service"]["captureHeadCheckpoint"] = Effect.fn(
    "CheckpointStore.captureHeadCheckpoint",
  )(function* (input) {
    const checkpoints = yield* resolveCheckpoints(input.cwd, input.threadId);
    return yield* checkpoints.captureHeadCheckpoint(input);
  });

  const hasCheckpointRef: CheckpointStore["Service"]["hasCheckpointRef"] = Effect.fn(
    "hasCheckpointRef",
  )(function* (input) {
    const checkpoints = yield* resolveCheckpoints(input.cwd, input.threadId);
    return yield* checkpoints.hasCheckpointRef(input);
  });

  const copyCheckpointRef: CheckpointStore["Service"]["copyCheckpointRef"] = Effect.fn(
    "CheckpointStore.copyCheckpointRef",
  )(function* (input) {
    const checkpoints = yield* resolveCheckpoints(input.cwd, input.threadId);
    return yield* checkpoints.copyCheckpointRef(input);
  });

  const copyCheckpointRefIfUnchanged: CheckpointStore["Service"]["copyCheckpointRefIfUnchanged"] =
    Effect.fn("CheckpointStore.copyCheckpointRefIfUnchanged")(function* (input) {
      const checkpoints = yield* resolveCheckpoints(input.cwd, input.threadId);
      return yield* checkpoints.copyCheckpointRefIfUnchanged(input);
    });

  const restoreCheckpoint: CheckpointStore["Service"]["restoreCheckpoint"] = Effect.fn(
    "restoreCheckpoint",
  )(function* (input) {
    const checkpoints = yield* resolveCheckpoints(input.cwd, input.threadId);
    return yield* checkpoints.restoreCheckpoint(input);
  });

  const saveIndex: CheckpointStore["Service"]["saveIndex"] = Effect.fn("CheckpointStore.saveIndex")(
    function* (cwd, threadId) {
      const checkpoints = yield* resolveCheckpoints(cwd, threadId);
      return yield* checkpoints.saveIndex(cwd);
    },
    Effect.orElseSucceed(() => Effect.void),
  );

  const diffCheckpoints: CheckpointStore["Service"]["diffCheckpoints"] = Effect.fn(
    "diffCheckpoints",
  )(function* (input) {
    const checkpoints = yield* resolveCheckpoints(input.cwd, input.threadId);
    return yield* checkpoints.diffCheckpoints(input);
  });

  const listAuthoredPaths: CheckpointStore["Service"]["listAuthoredPaths"] = Effect.fn(
    "listAuthoredPaths",
  )(function* (input) {
    const checkpoints = yield* resolveCheckpoints(input.cwd, input.threadId);
    return yield* checkpoints.listAuthoredPaths(input);
  });

  const deleteCheckpointRefs: CheckpointStore["Service"]["deleteCheckpointRefs"] = Effect.fn(
    "deleteCheckpointRefs",
  )(function* (input) {
    const checkpoints = yield* resolveCheckpoints(input.cwd, input.threadId);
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
    saveIndex,
    diffCheckpoints,
    listAuthoredPaths,
    deleteCheckpointRefs,
  });
});

export const layer = Layer.effect(CheckpointStore, make);
