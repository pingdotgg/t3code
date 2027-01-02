import { ThreadId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FilesystemGetMetadataInput } from "@t3tools/contracts/filesystem";
import type { OrchestrationV2LinkOrigin } from "@t3tools/contracts/orchestrationV2";
import type { Project } from "@t3tools/contracts/project";
import type { TerminalCwdNotFoundError } from "@t3tools/contracts/terminal";
import { isNetworkPath } from "@t3tools/shared/path";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { linkedAdminDir, REMOVAL_MARK, undoStoppedRemoval } from "../vcs/worktreeRemoval.ts";
import { scratchFolderRoot } from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { makeIsManagedWorktreePath } from "../worktreesDirectory.ts";
import { isWithinRoot } from "./KnownWorkspaces.ts";
import * as WorkspaceFileSystem from "./WorkspaceFileSystem.ts";
import { withWorkspaceLease } from "./workspaceLease.ts";
import * as TaskFolders from "./TaskFolders.ts";
import { TerminalCwdRecovery } from "../terminal/Manager.ts";

export class WorktreeRecreateError extends Schema.TaggedError<WorktreeRecreateError>()(
  "WorktreeRecreateError",
  {
    worktreePath: Schema.String,
    /** Null when only the commit Git held for this folder could come back. */
    branch: Schema.NullOr(Schema.String),
    /** Has to be moved away before the next try: a failed restore's copy, files or a link. */
    keptFolder: Schema.optional(Schema.String),
    hasFiles: Schema.optional(Schema.Boolean),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const branch = this.branch === null ? "" : ` for branch '${this.branch}'`;
    const failed = `Could not recreate the worktree${branch} at ${this.worktreePath}.`;
    if (this.keptFolder === undefined) return failed;
    // Windows cannot move a folder a program works in, only what is in it.
    const inside = this.hasFiles === true ? ", or everything in it," : "";
    return `${failed} Move ${this.keptFolder}${inside} somewhere else, then send a message to try again.`;
  }
}

class WorktreeRecreateNoBaseError extends Schema.TaggedError<WorktreeRecreateNoBaseError>()(
  "WorktreeRecreateNoBaseError",
  { worktreePath: Schema.String, branch: Schema.String },
) {
  override get message(): string {
    return `Could not recreate branch '${this.branch}' at ${this.worktreePath}: the project workspace has no commit to start it from.`;
  }
}

// `git worktree remove` skips pnpm junctions on Windows, leaving these behind without a checkout.
const LEFTOVER_WORKTREE_ENTRIES = new Set(["node_modules", ".next"]);

const isUuid = Schema.is(Schema.String.check(Schema.isUUID(4)));

// A stopped turn can interrupt recovery after `git worktree add` and before the submodules are in.
// Kept in the worktree's Git admin folder: it outlasts a restart and leaves with the worktree.
const PENDING_SUBMODULES_MARK = "t3-submodules-pending";

export interface RecreatedWorktree {
  readonly project: Project;
  readonly worktreePath: string;
}

interface WorktreeThread {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly linkOrigin?: OrchestrationV2LinkOrigin | undefined;
}

// Only folders holding nothing but leftovers are cleared, never user files.
const isLeftoverWorktreeFolder = (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  worktreePath: string,
) =>
  fileSystem.exists(path.join(worktreePath, ".git")).pipe(
    Effect.flatMap((hasGit) =>
      hasGit
        ? Effect.succeed(false)
        : fileSystem.readDirectory(worktreePath).pipe(
            Effect.flatMap((entries) =>
              Effect.forEach(entries, (entry) =>
                LEFTOVER_WORKTREE_ENTRIES.has(entry)
                  ? fileSystem
                      .stat(path.join(worktreePath, entry))
                      .pipe(Effect.map((info) => info.type === "Directory"))
                  : Effect.succeed(false),
              ),
            ),
            Effect.map((leftovers) => leftovers.every(Boolean)),
          ),
    ),
    Effect.orElseSucceed(() => false),
  );

const isRemovedWorktree = (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  worktreePath: string,
) =>
  fileSystem.exists(worktreePath).pipe(
    Effect.orElseSucceed(() => true),
    Effect.flatMap((exists) =>
      exists ? isLeftoverWorktreeFolder(fileSystem, path, worktreePath) : Effect.succeed(true),
    ),
  );

// A checkout that is gone or holds only leftovers, which restoring would check out again.
export const makeFindRemovedWorktree = Effect.fn("makeFindRemovedWorktree")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
  const projects = yield* ProjectService.ProjectService;
  const isManagedWorktreePath = yield* makeIsManagedWorktreePath;
  const isRemoved = (worktreePath: string) => isRemovedWorktree(fileSystem, path, worktreePath);
  return Effect.fn("findRemovedWorktree")(function* (
    thread: Pick<WorktreeThread, "projectId" | "worktreePath" | "branch">,
  ) {
    const { worktreePath } = thread;
    if (worktreePath === null) return Option.none<string>();
    const taskFolder = yield* taskFolders.find(worktreePath).pipe(Effect.orElseSucceed(() => null));
    if (taskFolder === null) {
      if (!(yield* isRemoved(worktreePath)) || !(yield* isManagedWorktreePath(worktreePath)))
        return Option.none<string>();
      if (thread.branch !== null) return Option.some(worktreePath);
      return yield* projects.getById(thread.projectId).pipe(
        Effect.flatMap(Effect.fromOption),
        Effect.flatMap(({ workspaceRoot: cwd }) =>
          gitWorkflow.holdsDeletedWorktreeHead({ cwd, path: worktreePath }),
        ),
        Effect.map((held) => (held ? Option.some(worktreePath) : Option.none<string>())),
        Effect.orElseSucceed(() => Option.none<string>()),
      );
    }
    if (thread.branch === null) return Option.none<string>();
    // A project folder that is not a checkout itself may hold nothing but its repositories' links.
    if (
      !taskFolder.projectIsWorktree &&
      !(yield* fileSystem.exists(taskFolder.projectPath).pipe(Effect.orElseSucceed(() => true)))
    ) {
      return Option.some(taskFolder.projectPath);
    }
    return yield* Effect.findFirst(
      [
        ...(taskFolder.projectIsWorktree ? [taskFolder.projectPath] : []),
        ...taskFolder.repositories.map((entry) => entry.worktreePath),
      ],
      isRemoved,
    );
  });
});

/**
 * Checks a removed worktree out again on what storage cleanup recorded it had, which is not always
 * the thread's branch. Returns the record, which the caller forgets once it keeps the checkout, or
 * null when there is none.
 */
export const addSavedCheckout = Effect.fn("restoreMissingWorktree.addSavedCheckout")(function* (
  gitWorkflow: GitWorkflowService.GitWorkflowService["Service"],
  input: { readonly cwd: string; readonly worktreePath: string; readonly branch: string },
  createWorktreeOptions: GitVcsDriver.CreateWorktreeOptions,
) {
  const { cwd, worktreePath } = input;
  const saved = yield* gitWorkflow.findSavedWorktreeHead({ cwd, path: worktreePath });
  if (saved === null) return null;
  const { refName, savedRef } = saved;
  // Git detaches HEAD for a ref outside refs/heads.
  yield* gitWorkflow
    .createWorktree({ cwd, refName, path: worktreePath }, createWorktreeOptions)
    .pipe(
      Effect.mapError(
        (cause) =>
          new WorktreeRecreateError({
            worktreePath,
            branch: refName === savedRef ? input.branch : refName,
            cause,
          }),
      ),
    );
  return saved;
});

export const makeRestoreMissingWorktree = Effect.fn("makeRestoreMissingWorktree")(function* (
  markSetupPending: (worktreePath: string) => Effect.Effect<void>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
  const projects = yield* ProjectService.ProjectService;
  const isManagedWorktreePath = yield* makeIsManagedWorktreePath;
  const serverConfig = yield* ServerConfig.ServerConfig;

  // Storage cleanup prunes idle No project folders, which have no branch to restore from.
  // An empty folder, only directly inside the No project's own root, lets the thread run again.
  const recreateScratchFolder = Effect.fn("restoreMissingWorktree.recreateScratchFolder")(
    function* (thread: WorktreeThread, folder: string) {
      if (path.resolve(folder) !== folder || (yield* fileSystem.exists(folder))) return;
      const project = Option.getOrUndefined(yield* projects.getById(thread.projectId));
      if (project === undefined || path.dirname(folder) !== path.resolve(project.workspaceRoot))
        return;
      const root = scratchFolderRoot(serverConfig.baseDir, path);
      const realRoot = yield* fileSystem.realPath(root).pipe(Effect.orElseSucceed(() => root));
      if (path.dirname(folder) !== root && path.dirname(folder) !== realRoot) return;
      yield* Effect.logWarning("recreating missing scratch folder", {
        threadId: thread.id,
        folder,
      });
      yield* fileSystem.makeDirectory(folder, { recursive: true });
    },
    // Turn start reports a folder that is still missing.
    Effect.orElseSucceed(() => undefined),
  );

  const isLeftoverFolder = (worktreePath: string) =>
    isLeftoverWorktreeFolder(fileSystem, path, worktreePath);
  // `git worktree add` refuses a non-empty target but accepts an empty one. Keep the folder
  // itself: Windows cannot remove a folder that is still a terminal's or provider's cwd.
  const clearLeftovers = (worktreePath: string) =>
    fileSystem
      .readDirectory(worktreePath)
      .pipe(
        Effect.flatMap((entries) =>
          Effect.forEach(
            entries,
            (entry) => fileSystem.remove(path.join(worktreePath, entry), { recursive: true }),
            { discard: true },
          ),
        ),
      );
  // A failed hook can leave a usable checkout. Record its pending setup even if the turn stops.
  const markRetainedCheckout = (worktreePath: string) =>
    fileSystem.exists(path.join(worktreePath, ".git")).pipe(
      Effect.orElseSucceed(() => false),
      Effect.flatMap((checkedOut) => (checkedOut ? markSetupPending(worktreePath) : Effect.void)),
      Effect.uninterruptible,
    );
  const taskFolders = yield* TaskFolders.TaskFolders;
  const recordPendingSubmodules = Effect.fn("restoreMissingWorktree.recordPendingSubmodules")(
    function* (worktreePath: string) {
      const adminDir = Option.getOrNull(yield* linkedAdminDir(worktreePath));
      if (adminDir === null) return null;
      const mark = path.join(adminDir, PENDING_SUBMODULES_MARK);
      yield* fileSystem.writeFileString(mark, "");
      return mark;
    },
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
  );
  // Every turn start asks, so one listing of the small admin folder answers for both marks.
  const findInterrupted = Effect.fn("restoreMissingWorktree.findInterrupted")(
    function* (worktreePath: string) {
      const adminDir = Option.getOrNull(yield* linkedAdminDir(worktreePath));
      if (adminDir === null) return null;
      const names = yield* fileSystem.readDirectory(adminDir);
      return {
        adminDir,
        removal: names.includes(REMOVAL_MARK),
        submodules: names.includes(PENDING_SUBMODULES_MARK),
      };
    },
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
    Effect.orElseSucceed(() => null),
  );
  const finishInterrupted = Effect.fn("restoreMissingWorktree.finishInterrupted")(
    function* (checkout: { readonly cwd: string; readonly worktreePath: string }) {
      const interrupted = yield* findInterrupted(checkout.worktreePath);
      if (interrupted?.removal)
        yield* undoStoppedRemoval(checkout.worktreePath, interrupted.adminDir).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        );
      if (!interrupted?.submodules) return;
      const mark = path.join(interrupted.adminDir, PENDING_SUBMODULES_MARK);
      yield* Effect.logWarning("finishing an interrupted worktree checkout", checkout);
      yield* gitWorkflow.updateWorktreeSubmodules(checkout);
      yield* fileSystem.remove(mark, { force: true });
    },
  );

  const resolveRecreateBase = Effect.fn("restoreMissingWorktree.resolveRecreateBase")(function* (
    cwd: string,
    remoteName: string | null,
  ) {
    // Recovery can follow an external checkout, before the status cache expires.
    yield* gitWorkflow.invalidateLocalStatus(cwd);
    const { refName: currentBranch } = yield* gitWorkflow.localStatus({ cwd });
    if (currentBranch !== null) {
      const refName = `refs/heads/${currentBranch}`;
      if (yield* gitWorkflow.hasCommit({ cwd, refName })) {
        return { refName, baseRefName: refName };
      }
    }
    const remoteHead = `refs/remotes/${remoteName}/HEAD`;
    if (remoteName !== null && (yield* gitWorkflow.hasCommit({ cwd, refName: remoteHead }))) {
      const { commitSha } = yield* gitWorkflow.resolveRemoteTrackingCommit({
        cwd,
        refName: "HEAD",
        fallbackRemoteName: remoteName,
      });
      // Start from the commit so the thread branch does not track the default branch.
      return { refName: commitSha, baseRefName: remoteHead };
    }
    if (yield* gitWorkflow.hasCommit({ cwd, refName: "HEAD" })) {
      return { refName: "HEAD", baseRefName: undefined };
    }
    return null;
  });

  const addCheckout = Effect.fn("restoreMissingWorktree.addCheckout")(function* (
    input: { readonly cwd: string; readonly worktreePath: string; readonly branch: string },
    createWorktreeOptions: GitVcsDriver.CreateWorktreeOptions,
  ) {
    const { cwd, worktreePath, branch } = input;
    yield* gitWorkflow.pruneWorktrees({ cwd, path: worktreePath, branch });
    const saved = yield* addSavedCheckout(gitWorkflow, input, createWorktreeOptions);
    if (saved !== null) {
      yield* gitWorkflow.forgetWorktreeHead({ cwd, saved }).pipe(Effect.ignore({ log: true }));
      return;
    }
    const localBranchNames = yield* gitWorkflow.listLocalBranchNames(cwd);
    if (localBranchNames.includes(branch)) {
      yield* gitWorkflow.createWorktree(
        { cwd, refName: branch, path: worktreePath },
        createWorktreeOptions,
      );
      return;
    }
    const remoteName = yield* gitWorkflow
      .resolvePrimaryRemoteName(cwd)
      .pipe(Effect.orElseSucceed(() => null));
    // Push keeps the tracking ref current, so recovery reads it without fetching.
    const pushedRef = yield* gitWorkflow.resolvePublishedBranchRef(cwd, branch);
    if (pushedRef !== null) {
      yield* gitWorkflow.createWorktree(
        { cwd, refName: pushedRef, newRefName: branch, path: worktreePath },
        createWorktreeOptions,
      );
      return;
    }
    const base = yield* resolveRecreateBase(cwd, remoteName);
    if (base === null) {
      return yield* new WorktreeRecreateNoBaseError({ worktreePath, branch });
    }
    yield* gitWorkflow.createWorktree(
      {
        cwd,
        refName: base.refName,
        newRefName: branch,
        ...(base.baseRefName === undefined ? {} : { baseRefName: base.baseRefName }),
        path: worktreePath,
      },
      createWorktreeOptions,
    );
  });
  const recreateMissingWorktree = Effect.fn("restoreMissingWorktree.recreate")(function* (
    input: Parameters<typeof addCheckout>[0],
  ) {
    let mark: string | null = null;
    yield* addCheckout(input, {
      progress: {
        onWorktreeClaimed: (worktreePath) =>
          recordPendingSubmodules(worktreePath).pipe(
            Effect.map((pending) => {
              mark = pending;
            }),
            Effect.ignore({ log: true }),
          ),
      },
    }).pipe(
      // A failed or stopped post-checkout hook can leave the worktree before the claim callback.
      Effect.onError(() =>
        mark !== null
          ? Effect.void
          : recordPendingSubmodules(input.worktreePath).pipe(Effect.ignore({ log: true })),
      ),
    );
    if (mark !== null) yield* fileSystem.remove(mark, { force: true });
  });

  return Effect.fn("restoreMissingWorktree")(function* (thread: WorktreeThread) {
    const { worktreePath, branch } = thread;
    if (worktreePath === null) return;
    if (branch === null) yield* recreateScratchFolder(thread, worktreePath);
    // A task folder can miss one repository's worktree while the thread's own folder is there.
    const taskFolder = yield* taskFolders.find(worktreePath).pipe(Effect.orElseSucceed(() => null));
    if (taskFolder !== null) {
      if (branch === null) return;
      // An empty plain project folder lost only its repositories, so it counts only when gone.
      const folderRemoved = taskFolder.projectIsWorktree
        ? isRemovedWorktree(fileSystem, path, worktreePath)
        : fileSystem.exists(worktreePath).pipe(
            Effect.map((exists) => !exists),
            Effect.orElseSucceed(() => true),
          );
      // Setup ran in the thread's own folder, so only that folder coming back needs it again.
      const removed = yield* folderRemoved;
      yield* taskFolders
        .restore({
          taskFolder,
          branch,
          projectCommands: TaskFolders.projectCommandsForLink(thread.linkOrigin),
          recreate: (checkout) =>
            Effect.logWarning("recreating missing worktree", {
              threadId: thread.id,
              worktreePath: checkout.worktreePath,
              branch,
            }).pipe(
              Effect.andThen(isLeftoverFolder(checkout.worktreePath)),
              Effect.flatMap((leftover) =>
                leftover ? clearLeftovers(checkout.worktreePath) : Effect.void,
              ),
              Effect.andThen(
                recreateMissingWorktree({
                  cwd: checkout.repositoryPath,
                  worktreePath: checkout.worktreePath,
                  branch,
                }),
              ),
              Effect.mapError((cause) =>
                cause._tag === "WorktreeRecreateNoBaseError" ||
                cause._tag === "WorktreeRecreateError"
                  ? cause
                  : new WorktreeRecreateError({
                      worktreePath: checkout.worktreePath,
                      branch,
                      cause,
                    }),
              ),
            ),
        })
        .pipe(
          Effect.andThen(
            Effect.forEach(
              [
                ...(taskFolder.projectIsWorktree
                  ? [{ cwd: taskFolder.projectRoot, worktreePath: taskFolder.projectPath }]
                  : []),
                ...taskFolder.repositories.map((repository) => ({
                  cwd: repository.repositoryPath,
                  worktreePath: repository.worktreePath,
                })),
              ],
              finishInterrupted,
              { discard: true },
            ),
          ),
          Effect.tapError(() => (removed ? markRetainedCheckout(worktreePath) : Effect.void)),
          Effect.mapError((cause) =>
            cause._tag === "WorktreeRecreateError" ||
            cause._tag === "WorktreeRecreateNoBaseError" ||
            cause._tag === "TaskFolderCheckoutBlockedError"
              ? cause
              : new WorktreeRecreateError({ worktreePath, branch, cause }),
          ),
        );
      if (!removed || (yield* folderRemoved)) return;
      const project = yield* projects.getById(thread.projectId).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
      return project === undefined ? undefined : { project, worktreePath };
    }
    // Windows says a broken link exists.
    const exists = yield* (
      branch === null
        ? fileSystem.realPath(worktreePath).pipe(
            Effect.as(true),
            Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
          )
        : fileSystem.exists(worktreePath)
    ).pipe(Effect.orElseSucceed(() => true));
    const leftover = exists && (yield* isLeftoverFolder(worktreePath));
    const interrupted = exists && !leftover ? yield* findInterrupted(worktreePath) : null;
    if (interrupted?.removal) {
      yield* undoStoppedRemoval(worktreePath, interrupted.adminDir).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.mapError((cause) => new WorktreeRecreateError({ worktreePath, branch, cause })),
      );
    }
    const pending = branch !== null && interrupted?.submodules === true;
    const hasGit = fileSystem.exists(path.join(worktreePath, ".git"));
    const noCheckout =
      exists && !leftover && !(yield* hasGit.pipe(Effect.orElseSucceed(() => true)));
    if (
      (exists && !leftover && !pending && !noCheckout) ||
      !(yield* isManagedWorktreePath(worktreePath))
    )
      return;
    const project = yield* projects.getById(thread.projectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    if (project === undefined) return;
    const target = { cwd: project.workspaceRoot, path: worktreePath };
    if (noCheckout) {
      // Files took the folder's place while it was restored: the saved commit is still there.
      const saved = yield* gitWorkflow
        .findSavedWorktreeHead(target)
        .pipe(Effect.orElseSucceed(() => null));
      if (saved === null) return;
      const cause = "The folder has files but no checkout.";
      return yield* new WorktreeRecreateError({
        worktreePath,
        branch,
        keptFolder: worktreePath,
        hasFiles: true,
        cause,
      });
    }
    if (branch === null) {
      const parent = path.dirname(worktreePath);
      const stagedPrefix = worktreePath + GitVcsDriver.STAGED_RESTORE;
      const findKeptCopy = fileSystem.readDirectory(parent).pipe(
        Effect.map((names) => names.map((name) => path.join(parent, name))),
        Effect.map((all) =>
          all.find(
            (folder) =>
              folder.startsWith(stagedPrefix) && isUuid(folder.slice(stagedPrefix.length)),
          ),
        ),
        Effect.orElseSucceed(() => undefined),
      );
      const restore = findKeptCopy.pipe(
        Effect.filterOrFail((kept) => kept === undefined),
        Effect.andThen(gitWorkflow.restoreDeletedWorktree(target)),
      );
      const restored = yield* gitWorkflow.holdsDeletedWorktreeHead(target).pipe(
        Effect.flatMap((held) => (held ? restore : Effect.succeed(false))),
        Effect.tapError(() => markRetainedCheckout(worktreePath)),
        Effect.catch(
          Effect.fnUntraced(function* (cause) {
            const keptFolder =
              cause._tag === "PlatformError" && cause.reason._tag === "AlreadyExists"
                ? String(cause.reason.pathOrDescriptor)
                : yield* findKeptCopy;
            return yield* new WorktreeRecreateError({ worktreePath, branch, keptFolder, cause });
          }),
        ),
      );
      // With nothing held, turn start reports the missing folder.
      if (!restored) return;
    } else if (pending) {
      yield* finishInterrupted({ cwd: project.workspaceRoot, worktreePath }).pipe(
        Effect.mapError((cause) => new WorktreeRecreateError({ worktreePath, branch, cause })),
      );
    } else {
      yield* Effect.logWarning("recreating missing worktree", {
        threadId: thread.id,
        worktreePath,
        branch,
      });
      yield* (leftover ? clearLeftovers(worktreePath) : Effect.void).pipe(
        Effect.andThen(
          recreateMissingWorktree({ cwd: project.workspaceRoot, worktreePath, branch }),
        ),
        Effect.tapError(() => markRetainedCheckout(worktreePath)),
        Effect.mapError((cause) =>
          cause._tag === "WorktreeRecreateNoBaseError" || cause._tag === "WorktreeRecreateError"
            ? cause
            : new WorktreeRecreateError({ worktreePath, branch, cause }),
        ),
      );
    }
    return { project, worktreePath };
  });
});

type RestoreError =
  | WorktreeRecreateError
  | WorktreeRecreateNoBaseError
  | TaskFolders.TaskFolderCheckoutBlockedError;

export class ThreadWorktreeRestore extends Context.Service<
  ThreadWorktreeRestore,
  {
    readonly restore: (thread: WorktreeThread) => Effect.Effect<void, RestoreError>;
    /** `restore` for a caller already holding the worktree's workspace lease. */
    readonly restoreLeased: (thread: WorktreeThread) => Effect.Effect<void, RestoreError>;
    /** Records that a recreated checkout still needs its setup. */
    readonly markSetupPending: (worktreePath: string) => Effect.Effect<void>;
    /** A checkout this service recreated whose setup has not succeeded yet. */
    readonly pendingSetup: (
      thread: Pick<WorktreeThread, "projectId" | "worktreePath">,
    ) => Effect.Effect<RecreatedWorktree | undefined>;
    readonly setupDone: (worktreePath: string) => Effect.Effect<void, PlatformError.PlatformError>;
    /**
     * Runs `setup` only while no other setup for the checkout runs and it is still pending, so
     * threads sharing it run it once. `recreated` runs it even when the marker write failed.
     */
    readonly runSetupOnce: <A, E, R>(
      worktreePath: string,
      setup: Effect.Effect<A, E, R>,
      options: { readonly recreated: boolean },
    ) => Effect.Effect<A | undefined, E, R>;
  }
>()("t3/workspace/restoreMissingWorktree/ThreadWorktreeRestore") {}

// Turn start restores under the same lease, so concurrent restores see each other's worktree.
export const layerThreadWorktreeRestore = Layer.effect(
  ThreadWorktreeRestore,
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const projects = yield* ProjectService.ProjectService;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    // Sends and terminals restore before dispatch, so turn start finds the checkout present and
    // runs setup from this marker. It lives on disk, is keyed by checkout and is cleared only
    // once setup succeeds, so a failed, stopped or restarted setup runs again on the next turn.
    const pendingSetupDir = path.join(stateDir, "pending-worktree-setup");
    const digest = yield* Digest.Digest;
    const pendingSetupMarker = Effect.fn("ThreadWorktreeRestore.pendingSetupMarker")(
      (worktreePath: string) =>
        digest
          .digest(Digest.sha256, new TextEncoder().encode(path.resolve(worktreePath)))
          .pipe(Effect.map((hash) => path.join(pendingSetupDir, Hex.encode(hash)))),
    );
    // The marker stays until setup succeeds, so this keeps a second thread sharing the checkout
    // from starting the same setup while the first one runs.
    const setupRunning = new Set<string>();
    const setupPendingInMemory = new Set<string>();
    const hasPendingSetup = (worktreePath: string) =>
      setupPendingInMemory.has(path.resolve(worktreePath))
        ? Effect.succeed(true)
        : pendingSetupMarker(worktreePath).pipe(
            Effect.flatMap((marker) => fileSystem.exists(marker)),
            Effect.orElseSucceed(() => false),
          );
    const markSetupPending = Effect.fn("ThreadWorktreeRestore.markSetupPending")(function* (
      worktreePath: string,
    ) {
      yield* fileSystem.makeDirectory(pendingSetupDir, { recursive: true }).pipe(
        Effect.andThen(pendingSetupMarker(worktreePath)),
        Effect.flatMap((marker) => fileSystem.writeFileString(marker, "")),
        Effect.catch((cause) => {
          setupPendingInMemory.add(path.resolve(worktreePath));
          return Effect.logWarning("failed to record pending worktree setup", {
            worktreePath,
            cause,
          });
        }),
      );
    });
    const restore = yield* makeRestoreMissingWorktree(markSetupPending);
    const restoreLeased = Effect.fn("ThreadWorktreeRestore.restoreLeased")(
      function* (thread: WorktreeThread) {
        const result = yield* restore(thread);
        if (result !== undefined) yield* markSetupPending(result.worktreePath);
      },
      // A cancelled request must not leave a recreated checkout without its pending setup.
      Effect.uninterruptible,
    );
    return {
      restore: Effect.fn("ThreadWorktreeRestore.restore")((thread: WorktreeThread) =>
        thread.worktreePath === null
          ? restoreLeased(thread)
          : withWorkspaceLease(path.resolve(thread.worktreePath), restoreLeased(thread)),
      ),
      restoreLeased,
      markSetupPending,
      pendingSetup: Effect.fn("ThreadWorktreeRestore.pendingSetup")(function* ({
        projectId,
        worktreePath,
      }: Pick<WorktreeThread, "projectId" | "worktreePath">) {
        if (worktreePath === null || setupRunning.has(path.resolve(worktreePath))) return undefined;
        if (!(yield* hasPendingSetup(worktreePath))) return undefined;
        // A failed lookup leaves the marker, so setup runs on the next turn.
        const project = yield* projects.getById(projectId).pipe(
          Effect.map(Option.getOrUndefined),
          Effect.orElseSucceed(() => undefined),
        );
        return project === undefined ? undefined : { project, worktreePath };
      }),
      // A marker left behind would rerun setup on the retried start, so this fails instead.
      setupDone: Effect.fn("ThreadWorktreeRestore.setupDone")(function* (worktreePath: string) {
        const marker = yield* pendingSetupMarker(worktreePath);
        yield* fileSystem.remove(marker, { force: true }).pipe(
          // A regular file in place of the setup directory means the marker cannot exist.
          Effect.catchIf(
            (error) =>
              error.cause instanceof Error &&
              "code" in error.cause &&
              error.cause.code === "ENOTDIR",
            () => Effect.void,
          ),
        );
        setupPendingInMemory.delete(path.resolve(worktreePath));
      }),
      runSetupOnce: Effect.fn("ThreadWorktreeRestore.runSetupOnce")(function* <A, E, R>(
        worktreePath: string,
        setup: Effect.Effect<A, E, R>,
        { recreated }: { readonly recreated: boolean },
      ) {
        const key = path.resolve(worktreePath);
        return yield* Effect.acquireUseRelease(
          Effect.sync(() => !setupRunning.has(key) && setupRunning.add(key).has(key)),
          // Another thread may have read the marker before this one's setup finished.
          (claimed): Effect.Effect<A | undefined, E, R> =>
            !claimed
              ? Effect.undefined
              : recreated
                ? setup
                : Effect.flatMap(hasPendingSetup(worktreePath), (pending) =>
                    pending ? setup : Effect.undefined,
                  ),
          (claimed) => Effect.sync(() => claimed && setupRunning.delete(key)),
        );
      }),
    };
  }),
);

/** File metadata that also tells the thread asking about its missing folder what a message would do. */
export const makeGetWorkspaceMetadata = Effect.fn(
  "restoreMissingWorktree.makeGetWorkspaceMetadata",
)(function* <LookupError>(
  getThreadShell: (threadId: ThreadId) => Effect.Effect<WorktreeThread | null, LookupError>,
) {
  const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
  const findRemovedWorktree = yield* makeFindRemovedWorktree();
  return Effect.fn("restoreMissingWorktree.getWorkspaceMetadata")(function* (
    input: FilesystemGetMetadataInput,
  ) {
    const result = yield* workspaceFileSystem.getMetadata(input);
    const { threadId, paths } = input;
    if (threadId === undefined || paths.length !== 1 || result.entries[0] !== null) return result;
    const thread = yield* getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
    // Metadata never reads from a network host, so neither does this.
    if (thread === null || thread.worktreePath !== paths[0] || isNetworkPath(thread.worktreePath))
      return result;
    const removed = yield* findRemovedWorktree(thread);
    return Option.isSome(removed) ? { ...result, restorable: true } : result;
  });
});

// Worktree setup uses terminals, so recovery must stay outside TerminalManager.
export const makePrepareTerminalLaunch = Effect.fn(
  "restoreMissingWorktree.makePrepareTerminalLaunch",
)(function* <LookupError>(
  getThreadShell: (threadId: ThreadId) => Effect.Effect<WorktreeThread | null, LookupError>,
) {
  const path = yield* Path.Path;
  const worktreeRestore = yield* ThreadWorktreeRestore;
  return Effect.fn("restoreMissingWorktree.prepareTerminalLaunch")(function* <
    Input extends {
      readonly threadId: string;
      readonly cwd?: string | undefined;
      readonly worktreePath?: string | null | undefined;
    },
  >(input: Input) {
    const thread = yield* getThreadShell(ThreadId.make(input.threadId)).pipe(
      Effect.orElseSucceed(() => null),
    );
    const worktreePath = thread?.worktreePath ?? null;
    if (
      thread === null ||
      worktreePath === null ||
      !isWithinRoot(path, path.resolve(input.cwd ?? worktreePath), worktreePath)
    ) {
      return { input, recover: TerminalCwdRecovery.defaultValue() };
    }
    const recover = (error: TerminalCwdNotFoundError) =>
      worktreeRestore.restoreLeased(thread).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("failed to recreate missing worktree", {
            threadId: thread.id,
            worktreePath,
            cause,
          }).pipe(Effect.andThen(Effect.fail(error))),
        ),
      );
    // The lease must cover the worktree root, even when the terminal opens in a subdirectory.
    return { input: { ...input, worktreePath }, recover };
  });
});
