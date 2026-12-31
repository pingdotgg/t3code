import { type ProjectId, type ThreadId, trimAsciiWhitespace } from "@t3tools/contracts/baseSchemas";
import {
  type GitCommandError,
  type VcsCreateWorktreeInput,
  type VcsCreateWorktreeResult,
} from "@t3tools/contracts/git";
import {
  managedPolicyDeniedMessage,
  managedRuntimeModeDenial,
} from "@t3tools/contracts/managedPolicy";
import {
  linkOriginIsFenced,
  type OrchestrationV2LinkOrigin,
} from "@t3tools/contracts/orchestrationV2";
import type { ProjectTrackedFolder } from "@t3tools/contracts/project";
import {
  isRuntimeModeAbove,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@t3tools/contracts/providerPolicy";
import { T3_PROJECT_FILE_NAME } from "@t3tools/contracts/t3ProjectFile";
import {
  TASK_FOLDER_DEFAULT_REPOSITORIES_MAX,
  TaskFolderError,
  type TaskFolder,
  type TaskFolderRepository,
  type WorkspaceLayoutCommandsResult,
  type WorktreeLayoutCommandKind,
} from "@t3tools/contracts/workspaceFolders";
import { isNetworkPath, isSameOrInsideProjectPath, isWslSharePath } from "@t3tools/shared/path";
import { decodeJsonResult } from "@t3tools/shared/schemaJson";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  flattenTemporaryWorktreeBranchName,
  isTemporaryWorktreeBranch,
  resolveBranchNameSuffix,
} from "@t3tools/shared/git";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { windowsSystem32Path } from "@t3tools/shared/windowsSystem";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Hex from "effect/encoding/Hex";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import {
  removeEmptyDirectory,
  type RemoveEmptyDirectoryError,
} from "../vcs/removeEmptyDirectory.ts";
import { resolveWorktreesDirectory } from "../worktreesDirectory.ts";
import { isWithinRoot } from "./KnownWorkspaces.ts";
import * as LayoutCommandApprovals from "./LayoutCommandApprovals.ts";
import * as TaskFolderStore from "./TaskFolderStore.ts";
import { projectFolders, parseGitmodulesPaths } from "./WorkspaceFolders.ts";
import { withWorkspaceLease } from "./workspaceLease.ts";

// Each worktree is a checkout: enough at once to finish four repositories together, few enough
// to leave Git's server-wide process slots to running threads.
const REPOSITORY_CONCURRENCY = 4;
const LAYOUT_COMMAND_TIMEOUT_MS = 600_000;

/** What a new task folder will hold, decided before anything is created. */
export interface TaskFolderPlan {
  readonly projectId: ProjectId;
  readonly projectRoot: string;
  readonly projectIsRepository: boolean;
  readonly anchor: string;
  /** The tracked Git folders that get a worktree. */
  readonly repositories: ReadonlyArray<ProjectTrackedFolder>;
  /**
   * The paths in `repositories` that were found inside the project, not added or chosen by
   * anyone. One that cannot get a worktree is left out of the folder instead of failing it.
   */
  readonly optionalRepositories?: ReadonlyArray<string>;
  /** Every tracked Git folder. None is linked into a plain project folder: a link is the original. */
  readonly trackedRepositories: ReadonlyArray<string>;
  /** The project's own `worktreeLayout.create` makes the checkouts, whichever were selected. */
  readonly laysOutFolder: boolean;
}

/**
 * Refuses a plan for a plain project folder that leaves out every tracked repository, so an
 * agent's worktree does not start as a folder with none of them. A project that is a repository
 * always gets its own worktree, and one with a layout command makes its own checkouts.
 */
export const requireSomeRepository = (
  plan: TaskFolderPlan | null,
): Effect.Effect<void, TaskFolderError> => {
  if (
    plan === null ||
    plan.projectIsRepository ||
    plan.laysOutFolder ||
    plan.repositories.length > 0 ||
    plan.trackedRepositories.length === 0
  )
    return Effect.void;
  const tracked = plan.trackedRepositories.length;
  return Effect.fail(
    new TaskFolderError({
      operation: "plan",
      detail:
        tracked > TASK_FOLDER_DEFAULT_REPOSITORIES_MAX
          ? `The project tracks ${tracked} repositories, more than the ${TASK_FOLDER_DEFAULT_REPOSITORIES_MAX} a worktree gets by default, so the worktree would hold none of them.`
          : "None of the project's repositories can get a worktree, so the worktree would hold none of them.",
    }),
  );
};

/** What a thread shows for the optional repositories its task folder went without, if any. */
export const leftOutRepositoriesDetail = (
  skipped: ReadonlyArray<{ readonly detail: string }>,
): string | undefined =>
  skipped.length === 0
    ? undefined
    : `${skipped.map((repository) => repository.detail.replace(/\.+$/, "")).join("; ")}. Continued without ${skipped.length === 1 ? "it" : "them"}.`;

interface TaskFolderRemoval {
  readonly removed: ReadonlyArray<string>;
  readonly kept: ReadonlyArray<{
    readonly path: string;
    readonly reason: string;
    readonly failed?: boolean;
  }>;
}

/** One checkout of a task folder, as removal sees it. */
interface TaskFolderCheckout {
  readonly worktreePath: string;
  /** The checkout this is a worktree of. */
  readonly repositoryPath: string;
}

export class TaskFolders extends Context.Service<
  TaskFolders,
  {
    /**
     * Null when the project tracks no Git folder: its worktree is then a single checkout, made as
     * it always was. Omitted `repositories` selects every tracked Git folder up to
     * `TASK_FOLDER_DEFAULT_REPOSITORIES_MAX`, and none beyond that unless `uncapped`.
     */
    readonly plan: (input: {
      readonly projectId: ProjectId;
      readonly repositories?: ReadonlyArray<{ readonly path: string }> | undefined;
      /** For a launch nobody chooses repositories for: the default takes them all, however many. */
      readonly uncapped?: boolean | undefined;
      /**
       * `repositories` were picked for an agent that could not name them, so a discovered one
       * among them is skipped when it fails, as in a default selection.
       */
      readonly discoveredOptional?: boolean | undefined;
    }) => Effect.Effect<TaskFolderPlan | null, TaskFolderError>;
    /**
     * Creates the folder and every worktree on one branch name, which is `branch` unless a
     * selected repository already has it. A failure removes what this call created.
     */
    readonly create: (input: {
      readonly plan: TaskFolderPlan;
      readonly branch: string;
      /** Where the project folder's branch starts; unused when it is not a repository. */
      readonly projectStart: { readonly refName: string; readonly baseRefName: string };
      /**
       * The branch the thread starts from. A repository that has it starts there; one that does
       * not starts from its own default branch.
       */
      readonly baseBranch?: string | undefined;
      readonly startFromOrigin: boolean;
      /**
       * Whether the project's own layout command may run for whoever asks. A project that
       * declares one gets no worktree without it: the default layout is not what it asked for.
       */
      readonly projectCommands: ProjectCommandsNow;
      readonly projectProgress?: GitVcsDriver.CreateWorktreeProgress;
      /** As soon as the folder is recorded, so a cancelled caller knows what to remove. */
      readonly onClaimed?: (taskFolder: TaskFolder, branch: string) => Effect.Effect<void>;
      readonly onRepository?: (progress: {
        readonly name: string;
        readonly done: number;
        readonly total: number;
      }) => Effect.Effect<void>;
    }) => Effect.Effect<
      {
        readonly taskFolder: TaskFolder;
        readonly branch: string;
        /** The project's own command made the checkouts, from whatever start it chose. */
        readonly laidOutByProject: boolean;
        readonly linkedProjectPath?: string | undefined;
        /** Only branches this creation made are eligible for rollback. */
        readonly createdBranchIn: GitVcsDriver.CreatedBranches;
        /** A repository's worktree starts from the commit just fetched from its remote. */
        readonly repositoriesStartedFromOrigin: boolean;
        /** Optional repositories of the plan that could not get a worktree, and why. */
        readonly skippedRepositories: ReadonlyArray<{
          readonly name: string;
          readonly path: string;
          readonly detail: string;
        }>;
      },
      TaskFolderError
    >;
    /**
     * The worktree an existing thread asks for in its project folder: a task folder with the
     * default repositories when the project there tracks Git folders. Null otherwise, and for a
     * request that names its path or checks out an existing branch, which stay a single worktree.
     */
    readonly createForProjectFolder: (
      input: VcsCreateWorktreeInput,
      options: { readonly projectCommands: ProjectCommandsNow },
    ) => Effect.Effect<VcsCreateWorktreeResult | null, TaskFolderError>;
    /**
     * Gives a tracked Git folder its worktree in a thread's task folder, on the thread's branch.
     * `startFromOrigin` defaults to the project's setting for new worktrees.
     */
    readonly addRepository: (input: {
      readonly threadId: ThreadId;
      readonly repositoryPath: string;
      readonly startFromOrigin?: boolean | undefined;
    }) => Effect.Effect<TaskFolder, TaskFolderError>;
    /** The task folder that is, or contains, `target`. */
    readonly find: (target: string) => Effect.Effect<TaskFolder | null, TaskFolderError>;
    /**
     * Removes nested checkouts before their parents. Teardown inspection must leave files in
     * place for the layout command. `forget` shrinks the record to what was kept. Otherwise
     * the full record stays so the folder can be restored when its thread resumes. Checkouts
     * that are not on `resumeBranch`, that thread's branch, then come back on what they held.
     */
    readonly remove: (input: {
      readonly root: string;
      readonly force: boolean;
      readonly forget: boolean;
      readonly resumeBranch?: string | null | undefined;
      /** Anything but permitted leaves the project's teardown command out. */
      readonly projectCommands: ProjectCommandsNow;
      readonly deleteBranch?: string | undefined;
      readonly deleteBranchIn?: GitVcsDriver.CreatedBranches | undefined;
      readonly checkUnused?: Effect.Effect<string | null, TaskFolderError>;
      /** The thread's branch. A checkout a link leads to outside the folder is removed only on it. */
      readonly branch?: string | undefined;
      readonly projectOwner?:
        | {
            readonly threadIds: ReadonlySet<ThreadId>;
            readonly branch: string;
            readonly path: string;
          }
        | undefined;
      readonly inspect?: (
        checkout: TaskFolderCheckout,
        phase: "teardown" | "remove",
      ) => Effect.Effect<{
        readonly keep: string | null;
        readonly force: boolean;
        readonly allowUntracked?: boolean;
      }>;
    }) => Effect.Effect<TaskFolderRemoval, TaskFolderError>;
    /**
     * Removes the worktree at `path` for good, or the whole task folder when `path` is its root
     * or project folder. Protects registered projects and any task folder or standalone
     * worktree still in use by a thread.
     */
    readonly removeWorktree: (input: {
      readonly cwd: string;
      readonly path: string;
      readonly force: boolean;
      readonly projectCommands: ProjectCommandsNow;
    }) => Effect.Effect<void, TaskFolderError | GitCommandError>;
    /**
     * Threads using the worktree at `worktreePath`, archived ones included: at it or in a folder
     * inside it, as written or once symbolic links are resolved.
     */
    readonly worktreeThreadIds: (
      worktreePath: string,
    ) => Effect.Effect<ReadonlyArray<ThreadId>, TaskFolderError>;
    readonly checkUnused: (root: string, owner?: ThreadId) => Effect.Effect<string | null>;
    /** Renames the branch in every checkout to one name free in all of them. */
    readonly renameBranch: (input: {
      readonly root: string;
      readonly oldBranch: string;
      readonly newBranch: string;
    }) => Effect.Effect<{ readonly branch: string }, TaskFolderError>;
    /**
     * Puts back whatever is missing; `recreate` checks a branch out again at a path. When the
     * project's layout command may not run, every missing checkout comes back plain.
     */
    readonly restore: <E>(input: {
      readonly taskFolder: TaskFolder;
      readonly projectCommands: ProjectCommandsNow;
      /** The thread's branch, for a project that lays its folder out with its own command. */
      readonly branch: string;
      readonly recreate: (checkout: TaskFolderCheckout) => Effect.Effect<void, E>;
    }) => Effect.Effect<void, TaskFolderError | TaskFolderCheckoutBlockedError | E>;
    /** The project's layout commands as its `t3.json` holds them now, and whether each is approved. */
    readonly layoutCommands: (
      projectId: ProjectId,
    ) => Effect.Effect<WorkspaceLayoutCommandsResult, TaskFolderError>;
  }
>()("t3/workspace/TaskFolders") {}

const decodeGitEvent = decodeJsonResult(
  Schema.Struct({
    event: Schema.String,
    sid: Schema.String,
    argv: Schema.optional(Schema.Array(Schema.String)),
    worktree: Schema.optional(Schema.String),
    code: Schema.optional(Schema.Number),
  }),
);

// Git's worktree add -b runs "git branch [--quiet] <name> <start>". Only that command's
// successful exit proves creation. A layout can also check out a concurrently created branch.
function layoutBranchRepositories(trace: string, branch: string) {
  const pending = new Map<string, string | null>();
  const created = new Set<string>();
  for (const line of trace.split("\n")) {
    const record = decodeGitEvent(line);
    if (Result.isFailure(record)) continue;
    const { event, sid, argv, worktree, code } = record.success;
    const start = argv?.at(-1);
    if (
      event === "start" &&
      argv !== undefined &&
      argv[1] === "branch" &&
      (argv.length === 4 || (argv.length === 5 && argv[2] === "--quiet")) &&
      argv.at(-2) === branch &&
      start !== undefined &&
      !start.startsWith("-")
    ) {
      pending.set(sid, null);
    } else if (event === "def_repo" && pending.has(sid) && typeof worktree === "string") {
      pending.set(sid, worktree);
    } else if (event === "exit" && code === 0) {
      const cwd = pending.get(sid);
      if (cwd) created.add(cwd);
    }
  }
  return created;
}

const isTaskFolderError = Schema.is(TaskFolderError);

/** A checkout that is not the thread's worktree sits where one of its worktrees belongs. */
export class TaskFolderCheckoutBlockedError extends Schema.TaggedError<TaskFolderCheckoutBlockedError>()(
  "TaskFolderCheckoutBlockedError",
  {
    worktreePath: Schema.String,
    /** The folder as the user knows it: relative to the thread's folder, empty for that folder itself. */
    folder: Schema.String,
  },
) {
  override get message(): string {
    const folder = this.folder === "" ? "The thread's folder" : `The ${this.folder} folder`;
    return `${folder} holds a separate checkout instead of the thread's worktree. Move it away and try again.`;
  }
}

/**
 * A caller's answer for who asked. Whether a person approved the command's text and whether
 * policy allows it are not the caller's to answer: this service checks both at every run.
 */
export type ProjectCommands = "permitted" | "request-not-permitted" | "agent-below-full-access";

/**
 * The answer as a caller hands it over: settled when it cannot change while the request lasts,
 * or one to ask again each time a command's turn comes, as for a thread whose modes can change.
 */
export type ProjectCommandsNow = ProjectCommands | Effect.Effect<ProjectCommands>;

/**
 * A layout command is the project owner's own code. A link paired below full access grants T3's
 * tools only (see `mcp/linkOrigin.ts`), so work it started never runs one.
 */
export const projectCommandsForLink = (
  origin: OrchestrationV2LinkOrigin | undefined,
): ProjectCommands =>
  origin === undefined || !linkOriginIsFenced(origin) ? "permitted" : "request-not-permitted";

/**
 * For a worktree an agent asked for. Below Full access the agent's own commands wait for a
 * person, so the project's do not run for it either, approved or not. `maxRuntimeMode` is the
 * administrator's limit: a thread recorded above it starts no work in that mode, so it is not in
 * Full access here whatever it records.
 */
export const projectCommandsForAgent = (
  origin: OrchestrationV2LinkOrigin | undefined,
  modes: {
    readonly runtimeMode: RuntimeMode;
    readonly interactionMode: ProviderInteractionMode;
  },
  maxRuntimeMode: RuntimeMode | undefined,
): ProjectCommands => {
  const link = projectCommandsForLink(origin);
  if (link !== "permitted") return link;
  return modes.runtimeMode === "full-access" &&
    !isRuntimeModeAbove(modes.runtimeMode, maxRuntimeMode) &&
    modes.interactionMode === "default"
    ? "permitted"
    : "agent-below-full-access";
};

/** Only `layoutCommand` makes one, so nothing runs that was not checked there. */
const cleared: unique symbol = Symbol("t3/workspace/TaskFolders/cleared");
interface ClearedLayoutCommand {
  readonly [cleared]: true;
  readonly text: string;
  /** The same check again, for the moment the command's turn comes. */
  readonly recheck: Effect.Effect<
    { readonly command: ClearedLayoutCommand } | { readonly refusal: string } | null
  >;
}

const layoutRefusedDetail = (refusal: string) =>
  `This project lays out its worktrees with its own command (worktreeLayout in ${T3_PROJECT_FILE_NAME}), ${refusal}`;

// POSIX accepts repeated leading slashes on local paths. Never probe Windows shares.
export const isNetworkWorktreePath = (path: Path.Path, value: string) =>
  isNetworkPath(value) && (path.sep === "\\" || !value.startsWith("//") || isWslSharePath(value));

/** No folder is behind the path. Any other failure leaves open which folder it is. */
export const leadsNowhere = (error: PlatformError.PlatformError) =>
  error.reason._tag === "NotFound" || error.reason._tag === "BadResource";

const unreadPath = (error: PlatformError.PlatformError) =>
  (error.reason._tag === "BadArgument" ? undefined : error.reason.pathOrDescriptor) ?? "a folder";

/**
 * realPath keeps the letters it was given, so on a case-insensitive volume one folder has many
 * names. The disk tells them apart, whatever the platform: the first name seen stands for all.
 */
export const makeFolderNames = (fs: FileSystem.FileSystem, path: Path.Path, isWindows: boolean) => {
  const byIdentity = new Map<string, string>();
  const byPath = new Map<string, string>();
  const withoutInode = new Set<string>();
  // Untraced: cleanup asks for every thread's path.
  const nameOf: (real: string) => Effect.Effect<string, PlatformError.PlatformError> =
    Effect.fnUntraced(function* (real) {
      const parent = path.dirname(real);
      // Windows paths are compared without case, and some of its drives give no usable inode.
      if (isWindows || parent === real) return real;
      const known = byPath.get(real);
      if (known !== undefined) return known;
      const parentName = yield* nameOf(parent);
      const base = path.basename(real);
      const inode = yield* fs.stat(real).pipe(
        Effect.map((info) => {
          const usable = info.ino.pipe(
            // Drives without inodes give every folder one of these.
            Option.filter((ino) => ino !== 0n && ino !== 0xffff_ffff_ffff_ffffn),
          );
          if (Option.isNone(usable)) withoutInode.add(real);
          return Option.map(usable, (ino) => `${info.dev}:${ino}`);
        }),
        Effect.catchIf(leadsNowhere, () => Effect.succeed(Option.none<string>())),
      );
      // Such a drive may ignore case, so two spellings count as one folder there.
      const spelled = path.join(
        parentName,
        withoutInode.has(real) || withoutInode.has(parent) ? base.toLowerCase() : base,
      );
      if (Option.isNone(inode)) return spelled;
      const name = byIdentity.get(inode.value) ?? spelled;
      byIdentity.set(inode.value, name);
      byPath.set(real, name);
      return name;
    });
  return nameOf;
};

// An alias can lead into the task folder before a second link leads back out of it.
// The final destination alone misses the link that removal takes away.
export const usesWorktreePath = Effect.fnUntraced(function* <E>(
  path: Path.Path,
  root: string,
  target: string,
  canonical: (value: string) => Effect.Effect<string, E>,
) {
  if (isSameOrInsideProjectPath(root, target)) return true;
  // Touching a network path from Windows signs in to its host.
  if (isNetworkWorktreePath(path, root) || isNetworkWorktreePath(path, target)) return false;
  if (isWithinRoot(path, target, root)) return true;
  const realRoot = yield* canonical(root);
  const fs = yield* FileSystem.FileSystem;
  const paths = new Set([target]);
  for (const current of paths) {
    const resolved = yield* canonical(current);
    if (isWithinRoot(path, current, realRoot) || isWithinRoot(path, resolved, realRoot))
      return true;
    const parent = path.dirname(current);
    paths.add(parent);
    if (resolved === path.resolve(current)) continue;
    // realpath skips intermediate links, including one the task folder owns.
    const link = yield* fs.readLink(current).pipe(Effect.orElseSucceed(() => null));
    if (link !== null && !isNetworkWorktreePath(path, link))
      paths.add(path.resolve(yield* canonical(parent), link));
  }
  return false;
});

const makeCanonical = (fs: FileSystem.FileSystem, path: Path.Path, isWindows: boolean) => {
  const paths = new Map<string, string>();
  const nameOf = makeFolderNames(fs, path, isWindows);
  return Effect.fnUntraced(function* (target: string) {
    const cached = paths.get(target);
    if (cached !== undefined) return cached;
    const real = yield* fs.realPath(target).pipe(
      Effect.flatMap(nameOf),
      Effect.catchIf(leadsNowhere, () => Effect.succeed(path.resolve(target))),
    );
    paths.set(target, real);
    return real;
  });
};

export const findWorktreeThreadIds = Effect.fn("TaskFolders.findWorktreeThreadIds")(function* (
  bindings: ReadonlyArray<{ readonly threadId: ThreadId; readonly worktreePath: string }>,
  worktreePath: string,
  /** Filled with the threads that only count because a path cannot be read, and that path. */
  unreadable?: Map<ThreadId, string | number>,
) {
  const path = yield* Path.Path;
  const canonical = makeCanonical(yield* FileSystem.FileSystem, path, yield* HostProcess.isWindows);
  const matches = yield* Effect.filter(bindings, (binding) =>
    usesWorktreePath(path, worktreePath, binding.worktreePath, canonical).pipe(
      // A folder that cannot be read may be this one.
      Effect.catch((error) => {
        unreadable?.set(binding.threadId, unreadPath(error));
        return Effect.succeed(true);
      }),
    ),
  );
  return matches.map((binding) => binding.threadId);
});

const failureDetail = (cause: unknown) =>
  typeof cause === "object" &&
  cause !== null &&
  "detail" in cause &&
  typeof cause.detail === "string"
    ? cause.detail
    : cause instanceof Error
      ? cause.message
      : String(cause);

/** The deepest folder that holds every one of `folders`, or null when they share none. */
const commonAncestor = (path: Path.Path, folders: ReadonlyArray<string>) => {
  let ancestor = folders[0]!;
  for (const folder of folders.slice(1)) {
    while (!isWithinRoot(path, folder, ancestor)) {
      const parent = path.dirname(ancestor);
      // Two Windows drives meet nowhere, and a drive root is its own parent.
      if (parent === ancestor) return null;
      ancestor = parent;
    }
  }
  return ancestor;
};

/**
 * The folder a task folder mirrors: the deepest one holding the project and every tracked
 * repository that shares a root with it. The rest are `unreachable` and cannot be laid out.
 */
const layoutAnchor = (
  path: Path.Path,
  projectRoot: string,
  repositories: ReadonlyArray<string>,
) => {
  let anchor = projectRoot;
  const unreachable: string[] = [];
  for (const repository of repositories) {
    const shared = commonAncestor(path, [anchor, repository]);
    if (shared === null) unreachable.push(repository);
    else anchor = shared;
  }
  return { anchor, unreachable };
};

const normalizeBaseBranch = (baseBranch: string | undefined): string | undefined => {
  if (baseBranch === undefined) return undefined;
  const trimmed = trimAsciiWhitespace(baseBranch);
  return trimmed === "" || trimmed === "HEAD" ? undefined : trimmed;
};

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const git = yield* GitWorkflowService.GitWorkflowService;
  const gitDriver = yield* GitVcsDriver.GitVcsDriver;
  const store = yield* TaskFolderStore.TaskFolderStore;
  const processes = yield* VcsProcess.VcsProcess;
  const hostEnvironment = yield* HostProcess.Environment;
  const hostPlatform = yield* HostProcess.Platform;
  const onWindows = yield* HostProcess.isWindows;
  const removalScope = yield* Effect.scope;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const approvals = yield* LayoutCommandApprovals.LayoutCommandApprovals;
  const managedPolicy = yield* ManagedPolicy.ManagedPolicy;
  const layoutCommandsOffBy = ManagedPolicy.deniedBy(managedPolicy, "worktreeLayoutCommands");
  // Set when the administrator's limit leaves no thread in Full access: "Example Corp limits…".
  const fullAccessOff = managedRuntimeModeDenial(managedPolicy.summary, "full-access");

  const exists = (target: string) =>
    fileSystem.exists(target).pipe(Effect.orElseSucceed(() => false));
  // Git needs a gitfile or a `.git` directory with HEAD; tools can leave just `.git/info/exclude`.
  const isRepository = Effect.fnUntraced(function* (folder: string) {
    const entry = path.join(folder, ".git");
    const info = yield* fileSystem.stat(entry).pipe(Effect.option);
    if (Option.isNone(info)) return false;
    return info.value.type !== "Directory" || (yield* exists(path.join(entry, "HEAD")));
  });
  const occupied = Effect.fnUntraced(function* (target: string) {
    if (!(yield* exists(target))) return false;
    const isDirectory = (yield* fileSystem.stat(target).pipe(Effect.option)).pipe(
      Option.exists((info) => info.type === "Directory"),
    );
    if (!isDirectory) return true;
    return (
      (yield* fileSystem.readDirectory(target).pipe(Effect.orElseSucceed(() => [""]))).length > 0
    );
  });
  const trackedFolders = (project: {
    readonly workspaceRoot: string;
    readonly trackedFolders: ReadonlyArray<ProjectTrackedFolder>;
  }) =>
    projectFolders(project).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
  // The repository that pins a submodule owns its checkout: Git, a hook or a setup script puts it
  // in that repository's worktree, so it never gets one of its own here.
  const isSubmodule = Effect.fnUntraced(function* (folder: string) {
    for (
      let owner = path.dirname(folder);
      owner !== path.dirname(owner);
      owner = path.dirname(owner)
    ) {
      if (!(yield* isRepository(owner))) continue;
      const declared = yield* fileSystem
        .readFileString(path.join(owner, ".gitmodules"))
        .pipe(Effect.orElseSucceed(() => ""));
      return parseGitmodulesPaths(declared).includes(
        path.relative(owner, folder).split(path.sep).join("/"),
      );
    }
    return false;
  });
  const fail =
    (operation: TaskFolderError["operation"], prefix: string) =>
    (cause: unknown): TaskFolderError =>
      new TaskFolderError({ operation, detail: `${prefix}: ${failureDetail(cause)}`, cause });

  // A project that lays its own thread folder out says so in its `t3.json`.
  const projectFile = (projectRoot: string) =>
    fileSystem.readFileString(path.join(projectRoot, T3_PROJECT_FILE_NAME)).pipe(
      Effect.map(parseT3ProjectFile),
      Effect.orElseSucceed(() => null),
    );
  const worktreeLayout = (projectRoot: string) =>
    projectFile(projectRoot).pipe(Effect.map((config) => config?.worktreeLayout ?? null));
  /**
   * The project's command for `kind` as its file holds it now: cleared to run, or the reason it
   * stays unrun, worded to end a sentence about the command. Null when the project declares none.
   * The text checked is the text run, so a file that changes in between changes nothing.
   * Untraced: every caller is a traced operation, and its span covers these reads.
   */
  const layoutCommand: (
    project: { readonly projectId: ProjectId; readonly projectRoot: string },
    kind: WorktreeLayoutCommandKind,
    projectCommands: ProjectCommandsNow,
  ) => ClearedLayoutCommand["recheck"] = Effect.fnUntraced(
    function* (project, kind, projectCommands) {
      const text = (yield* worktreeLayout(project.projectRoot))?.[kind];
      if (text === undefined) return null;
      const refuse = (refusal: string) => ({ refusal }) as const;
      const asked = typeof projectCommands === "string" ? projectCommands : yield* projectCommands;
      if (asked === "request-not-permitted")
        return refuse("which this request is not permitted to run.");
      if (asked === "agent-below-full-access")
        return refuse(
          `which an agent can only have run from a thread in Full access. ${
            fullAccessOff === undefined
              ? "Switch the calling thread to Full access, or start the worktree thread yourself."
              : `${fullAccessOff} Start the worktree thread yourself.`
          }`,
        );
      if (layoutCommandsOffBy !== undefined)
        return refuse(
          `and ${managedPolicyDeniedMessage(layoutCommandsOffBy, "project worktree layout commands")}`,
        );
      const approved = yield* (
        approvals
          .isApproved({ projectId: project.projectId, kind, command: text })
          // An approval that cannot be read is not one.
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning(cause.detail, { cause }).pipe(Effect.as(false)),
            ),
          )
      );
      if (!approved)
        return refuse(
          "which nobody has approved as it is written now. Review and approve it in the web or desktop app, under Worktree layout in the project's settings or when starting a worktree thread there.",
        );
      const command: ClearedLayoutCommand = {
        [cleared]: true,
        text,
        recheck: Effect.suspend(() => layoutCommand(project, kind, projectCommands)),
      };
      return { command } as const;
    },
  );
  // One at a time per project: the commands share the project folder, and its workspace files.
  const layoutLocks = yield* KeyedLock.make<string>();
  const runLayoutCommand = (
    operation: TaskFolderError["operation"],
    command: ClearedLayoutCommand,
    taskFolder: Pick<TaskFolder, "root" | "projectRoot" | "projectPath">,
    branch: string,
    baseBranch: string | undefined,
    repositories: ReadonlyArray<string>,
    /**
     * What the caller does once the command's turn has come, before the check below. It answers
     * with what to note when the command is cleared to start, or null when the command is no
     * longer wanted: it is then left unrun.
     */
    inItsTurn: Effect.Effect<(() => void) | null, TaskFolderError> = Effect.succeed(() => {}),
    tracePath?: string,
  ) =>
    layoutLocks.withLock(
      taskFolder.projectRoot,
      Effect.gen(function* () {
        const noteStart = yield* inItsTurn;
        if (noteStart === null) return null;
        // The wait for a turn can be long: who asked, the file and the approval are read again
        // once it comes, and only the text that passes then is run. Nothing else comes between
        // this check and the command's start, so no other work can outlast what it read.
        const now = yield* command.recheck;
        if (now === null || !("command" in now) || now.command.text !== command.text) {
          return yield* new TaskFolderError({
            operation,
            detail: layoutRefusedDetail(
              now !== null && "refusal" in now
                ? now.refusal
                : "which changed while this request waited for its turn. Try again.",
            ),
          });
        }
        noteStart();
        return yield* processes
          .run({
            operation: "TaskFolders.worktreeLayout",
            command: onWindows ? windowsSystem32Path(hostEnvironment, "cmd.exe") : "sh",
            args: [now.command.text],
            shell: true,
            cwd: taskFolder.projectRoot,
            env: {
              ...hostEnvironment,
              // A `GIT_DIR` the server inherited would point the command's Git at another repository.
              ...VcsProcess.unsetInheritedRepositoryEnv(hostEnvironment, hostPlatform),
              ...(tracePath === undefined ? {} : { GIT_TRACE2_EVENT: tracePath }),
              T3_PROJECT_ROOT: taskFolder.projectRoot,
              T3_WORKTREE_ROOT: taskFolder.root,
              T3_WORKTREE_PROJECT_PATH: taskFolder.projectPath,
              T3_WORKTREE_BRANCH: branch,
              T3_WORKTREE_BASE: baseBranch ?? "",
              T3_WORKTREE_REPOSITORIES: repositories.join("\n"),
            },
            timeoutMs: LAYOUT_COMMAND_TIMEOUT_MS,
          })
          .pipe(Effect.mapError(fail(operation, "The project's worktree layout command failed")));
      }),
    );

  const real = (target: string) =>
    fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => target));
  // For comparing only: macOS opens either Unicode form of a name, and Git on macOS writes NFC
  // (core.precomposeunicode) while the project path can arrive as NFD. realpath keeps both forms.
  // Elsewhere the two forms name different folders.
  const unicodeForm = (target: string) =>
    hostPlatform === "darwin" ? target.normalize("NFC") : target;
  const comparable = (target: string) => real(target).pipe(Effect.map(unicodeForm));

  /** Where a folder's `.git` file points, or null when `.git` is a directory or absent. */
  const gitDirPointer = Effect.fnUntraced(function* (folder: string) {
    const pointer = yield* fileSystem
      .readFileString(path.join(folder, ".git"))
      .pipe(Effect.orElseSucceed(() => ""));
    const prefix = "gitdir: ";
    const gitDir = pointer.startsWith(prefix)
      ? pointer.slice(prefix.length).replace(/[\r\n]+$/u, "")
      : "";
    return gitDir === "" ? null : path.resolve(yield* real(folder), gitDir);
  });
  // A repository that is itself a linked worktree registers worktrees under the Git dir it shares.
  const commonGitDir = Effect.fnUntraced(function* (repositoryPath: string) {
    const gitDir = yield* gitDirPointer(repositoryPath);
    if (gitDir === null) return path.join(repositoryPath, ".git");
    const common = (yield* fileSystem
      .readFileString(path.join(gitDir, "commondir"))
      .pipe(Effect.orElseSucceed(() => ""))).trim();
    return common === "" ? gitDir : path.resolve(gitDir, common);
  });

  // What a layout command leaves must be a checkout this service can later remove, restore and
  // rename: a worktree linked to the repository, on the thread's branch. Null when it is.
  /** The checkout's own Git directory when it is a worktree linked to its repository. */
  const linkedGitDir = Effect.fnUntraced(function* (checkout: TaskFolderCheckout) {
    const resolved = yield* gitDirPointer(checkout.worktreePath);
    if (resolved === null) return null;
    const realResolved = yield* real(resolved);
    if (
      !isWithinRoot(
        path,
        unicodeForm(realResolved),
        path.join(yield* comparable(yield* commonGitDir(checkout.repositoryPath)), "worktrees"),
      )
    )
      return null;
    // Git registers one path per worktree: a copy of the checkout elsewhere points here too.
    const registered = (yield* fileSystem
      .readFileString(path.join(resolved, "gitdir"))
      .pipe(Effect.orElseSucceed(() => ""))).trim();
    return registered !== "" &&
      (yield* comparable(path.dirname(path.resolve(realResolved, registered)))) ===
        (yield* comparable(checkout.worktreePath))
      ? resolved
      : null;
  });
  const unadoptable = Effect.fnUntraced(function* (checkout: TaskFolderCheckout, branch: string) {
    const resolved = yield* linkedGitDir(checkout);
    if (resolved === null)
      return `${checkout.worktreePath} is not a Git worktree of ${checkout.repositoryPath}`;
    // Asked of Git: a reftable repository's HEAD file names no branch.
    const head = yield* git
      .currentBranch(checkout.worktreePath)
      .pipe(Effect.orElseSucceed(() => null));
    return head === branch ? null : `${checkout.worktreePath} is not on the branch ${branch}`;
  });

  const mapped = (taskFolder: Pick<TaskFolder, "root" | "anchor">, source: string) =>
    path.join(taskFolder.root, path.relative(taskFolder.anchor, source));
  const depth = (target: string) => path.resolve(target).split(path.sep).length;

  const readProject = Effect.fn("TaskFolders.readProject")(function* (
    operation: TaskFolderError["operation"],
    projectId: ProjectId,
  ) {
    const row = yield* projects
      .get(projectId)
      .pipe(Effect.mapError(fail(operation, "Could not read the project")));
    if (Option.isNone(row)) {
      return yield* new TaskFolderError({
        operation,
        detail: `Project ${projectId} was not found.`,
      });
    }
    return row.value;
  });

  // Windows ignores letter case, and `path.relative` follows the platform's rule.
  const sameFolder = (left: string, right: string) => path.relative(left, right) === "";

  const plan: TaskFolders["Service"]["plan"] = Effect.fn("TaskFolders.plan")(function* (input) {
    const project = yield* readProject("plan", input.projectId);
    const projectRoot = path.resolve(project.workspaceRoot);
    const classified = yield* Effect.forEach(
      yield* trackedFolders(project),
      (folder) => {
        const folderPath = path.resolve(folder.path);
        return Effect.all([isRepository(folderPath), isSubmodule(folderPath)]).pipe(
          Effect.map(([git, submodule]) => ({
            name: folder.name,
            path: folderPath,
            git,
            submodule,
            discovered: folder.discovered === true,
          })),
        );
      },
      { concurrency: 8 },
    );
    const tracked = classified.filter(
      (folder) => folder.git && !folder.submodule && folder.path !== projectRoot,
    );
    const layout = yield* worktreeLayout(projectRoot);
    // A project that lays its own thread folder out gets one even with nothing else to check out.
    // An explicit choice still goes through the checks below, so it is refused, not dropped.
    if (tracked.length === 0 && (input.repositories ?? []).length === 0 && layout === null)
      return null;
    // A repository on another Windows drive has no place in the folder; only choosing it fails.
    const { anchor, unreachable } = layoutAnchor(
      path,
      projectRoot,
      tracked.map((folder) => folder.path),
    );
    const reachable = tracked.filter((folder) => !unreachable.includes(folder.path));
    // A repository with no commit yet has nothing to branch from, so it is left out.
    const withCommits = (folders: ReadonlyArray<ProjectTrackedFolder>) =>
      Effect.filter(
        folders,
        (folder) =>
          git
            .hasCommit({ cwd: folder.path, refName: "HEAD" })
            .pipe(Effect.orElseSucceed(() => true)),
        { concurrency: REPOSITORY_CONCURRENCY },
      );
    let repositories: ReadonlyArray<ProjectTrackedFolder>;
    // A repository a person named must get its worktree; only ones nobody chose are optional.
    let optionalRepositories: ReadonlyArray<string> = [];
    if (input.repositories === undefined) {
      // Counted after the unborn ones go, as the clients' checklist counts them.
      const eligible = yield* withCommits(reachable);
      repositories =
        input.uncapped === true || eligible.length <= TASK_FOLDER_DEFAULT_REPOSITORIES_MAX
          ? eligible
          : [];
      // Nobody can add a folder inside the project (ProjectService refuses one), so every
      // repository the scan reports there is one nobody chose.
      optionalRepositories = reachable
        .filter(
          (folder) =>
            folder.discovered && repositories.some((chosen) => chosen.path === folder.path),
        )
        .map((folder) => folder.path);
    } else {
      const selected = new Map<string, ProjectTrackedFolder>();
      for (const requested of input.repositories) {
        const requestedPath = path.resolve(requested.path);
        const folder = classified.find((candidate) => sameFolder(candidate.path, requestedPath));
        // A submodule comes with its repository's worktree; clients cannot tell one apart.
        if (folder?.submodule === true) continue;
        if (folder === undefined || !folder.git || folder.path === projectRoot) {
          return yield* new TaskFolderError({
            operation: "plan",
            detail:
              folder === undefined
                ? `"${requested.path}" is not a tracked folder of project "${project.title}".`
                : `"${requested.path}" is not a Git repository, so it cannot get a worktree.`,
          });
        }
        if (unreachable.includes(folder.path)) {
          return yield* new TaskFolderError({
            operation: "plan",
            detail: `"${folder.path}" shares no common root with the project folder ${projectRoot}, so the two cannot be laid out in one worktree folder.`,
          });
        }
        selected.set(folder.path, folder);
      }
      repositories = yield* withCommits([...selected.values()]);
      if (input.discoveredOptional === true)
        optionalRepositories = repositories
          .filter((folder) => folder.discovered)
          .map((folder) => folder.path);
    }
    return {
      projectId: project.projectId,
      projectRoot,
      projectIsRepository: yield* isRepository(projectRoot),
      anchor,
      repositories: repositories.map(({ name, path: folderPath }) => ({ name, path: folderPath })),
      optionalRepositories,
      trackedRepositories: reachable.map((folder) => folder.path),
      laysOutFolder: layout?.create !== undefined,
    };
  });

  const branchNames = (cwds: ReadonlyArray<string>) =>
    Effect.forEach(cwds, (cwd) => git.listLocalBranchNames(cwd), {
      concurrency: REPOSITORY_CONCURRENCY,
    });
  // Git stores branches as files, so a name also collides with one it nests under or contains.
  const collides = (existing: string, candidate: string) =>
    existing === candidate ||
    existing.startsWith(`${candidate}/`) ||
    candidate.startsWith(`${existing}/`);

  // Loose refs are files, so on a case-insensitive filesystem names differing only in case collide.
  const nestsUnderAny = (branch: string, names: ReadonlyArray<ReadonlyArray<string>>) => {
    const key = branch.toLowerCase();
    return names.some((list) =>
      list.some((existing) => key.startsWith(`${existing.toLowerCase()}/`)),
    );
  };

  const freeBranchName = (branch: string, names: ReadonlyArray<ReadonlyArray<string>>) => {
    // A branch named like a parent path blocks every suffix beneath it, so flatten to a sibling.
    const desired = nestsUnderAny(branch, names) ? branch.replaceAll("/", "-") : branch;
    const base = desired.toLowerCase();
    const taken = new Set(names.flat().map((name) => name.toLowerCase()));
    // Keep the requested spelling; only the numbered suffix comes from the lowercase search.
    return desired + resolveBranchNameSuffix(taken, base).slice(base.length);
  };

  /**
   * Where a repository's branch starts: `baseBranch` when the repository has it, else its
   * default branch. The remote commit of either when starting from origin.
   */
  const repositoryStart = Effect.fn("TaskFolders.repositoryStart")(function* (
    cwd: string,
    startFromOrigin: boolean,
    baseBranch?: string,
  ) {
    const startAt = Effect.fnUntraced(function* (branchName: string | null | undefined) {
      // Clients send `HEAD` when no base was chosen; as a name it would match `origin/HEAD`.
      if (!branchName || branchName === "HEAD") return null;
      const localRef = `refs/heads/${branchName}`;
      const local = yield* git.hasCommit({ cwd, refName: localRef });
      if (
        !local &&
        !(yield* git.remoteBranchExists({ cwd, remoteName: "origin", refName: branchName }))
      ) {
        return null;
      }

      // A local branch named origin/topic can have an entirely different upstream.
      if (startFromOrigin && (local || (yield* git.remoteExists({ cwd, remoteName: "origin" })))) {
        const fetched = yield* git.fetchWorktreeBaseCommit({
          cwd,
          refName: branchName,
          ...(local ? {} : { remote: { remoteName: "origin", branchName } }),
        });
        if (fetched) {
          return {
            refName: fetched.commitSha,
            baseRefName: `refs/remotes/${fetched.remoteRefName}`,
          };
        }
      }
      const refName = local ? localRef : `refs/remotes/origin/${branchName}`;
      return { refName, baseRefName: refName };
    });
    const wanted = baseBranch?.replace(/^(?:refs\/heads\/|refs\/remotes\/origin\/|origin\/)/, "");
    const selected = yield* startAt(wanted);
    if (selected) return selected;
    const defaultBranch =
      (yield* gitDriver.resolveDefaultBranchName(cwd, "origin")) ?? (yield* git.currentBranch(cwd));
    return (yield* startAt(defaultBranch)) ?? { refName: "HEAD", baseRefName: "HEAD" };
  });

  /**
   * Stands in for a folder that is not a repository: every entry links to the original, so
   * nothing is copied, except the folders that lead to a tracked repository, which are real so a
   * worktree can sit in them.
   */
  const linkFolder: (
    source: string,
    target: string,
    trackedRepositories: ReadonlyArray<string>,
  ) => Effect.Effect<void, PlatformError.PlatformError> = Effect.fnUntraced(
    function* (source, target, trackedRepositories) {
      yield* fileSystem.makeDirectory(target, { recursive: true });
      for (const name of yield* fileSystem.readDirectory(source)) {
        const entry = path.join(source, name);
        const link = path.join(target, name);
        if (name === ".git" || trackedRepositories.includes(entry)) continue;
        if (yield* exists(link)) continue;
        if (trackedRepositories.some((repository) => isWithinRoot(path, repository, entry))) {
          yield* linkFolder(entry, link, trackedRepositories);
        } else {
          yield* fileSystem.symlink(entry, link);
        }
      }
    },
  );

  /**
   * Makes room for a worktree at `relative` inside a linked folder: a link on the way becomes a
   * real folder linking its other entries. Anything there that this service did not link stays.
   */
  const openLinkedPath = Effect.fnUntraced(function* (
    source: string,
    target: string,
    relative: string,
  ) {
    const destination = path.join(source, relative);
    const segments = relative.split(path.sep);
    for (const [index, segment] of segments.entries()) {
      source = path.join(source, segment);
      target = path.join(target, segment);
      const last = index === segments.length - 1;
      const link = yield* fileSystem.readLink(target).pipe(Effect.option);
      if (Option.isSome(link)) {
        if (path.resolve(path.dirname(target), link.value) !== source) return false;
        yield* fileSystem.remove(target);
        if (!last) yield* linkFolder(source, target, [destination]);
      } else if (!last) {
        yield* fileSystem.makeDirectory(target, { recursive: true });
      }
    }
    return true;
  });

  /** Unlinks links and removes the folders that leaves empty; files and checkouts stay. */
  const removeLinks: (
    target: string,
  ) => Effect.Effect<boolean, PlatformError.PlatformError | RemoveEmptyDirectoryError> =
    Effect.fnUntraced(function* (target) {
      if (Option.isSome(yield* fileSystem.readLink(target).pipe(Effect.option))) {
        yield* fileSystem.remove(target);
        return true;
      }
      if (!(yield* exists(target))) return true;
      if ((yield* fileSystem.stat(target)).type !== "Directory") return false;
      if (yield* isRepository(target)) return false;
      let empty = true;
      for (const { name, type } of yield* fileSystem.readDirectoryEntries(target)) {
        if (type === "File" || !(yield* removeLinks(path.join(target, name)))) empty = false;
      }
      return empty && (yield* removeEmptyDirectory(target));
    });

  /** Whether `removeLinks` would leave nothing: only links and folders of links are inside. */
  const holdsOnlyLinks: (target: string) => Effect.Effect<boolean, PlatformError.PlatformError> =
    Effect.fnUntraced(function* (target) {
      if (Option.isSome(yield* fileSystem.readLink(target).pipe(Effect.option))) return true;
      if (!(yield* exists(target))) return true;
      if ((yield* fileSystem.stat(target)).type !== "Directory") return false;
      if (yield* isRepository(target)) return false;
      for (const { name, type } of yield* fileSystem.readDirectoryEntries(target)) {
        if (type === "File" || !(yield* holdsOnlyLinks(path.join(target, name)))) return false;
      }
      return true;
    });

  const allocateRoot = Effect.fn("TaskFolders.allocateRoot")(function* (
    taskPlan: TaskFolderPlan,
    branch: string,
  ) {
    const parent = resolveWorktreesDirectory(
      (yield* settings.getSettings.pipe(Effect.orElseSucceed(() => ({ worktreesDirectory: "" }))))
        .worktreesDirectory,
      config.worktreesDir,
      path,
      yield* HostProcess.HomeDirectory,
    );
    if (parent === null) {
      return yield* new TaskFolderError({
        operation: "create",
        detail:
          "The worktree location must be an absolute folder on this machine, not a drive root. Change it in Settings → Worktrees.",
      });
    }
    const hash = yield* digest.digest(
      Digest.sha256,
      new TextEncoder().encode(`${taskPlan.projectId}\0${taskPlan.anchor}\0${branch}`),
    );
    // UTF-8 bytes bound UTF-16 length too, leaving room for files on Windows.
    let prefix = "";
    for (const character of branch.replace(/\//g, "-")) {
      if (Buffer.byteLength(prefix + character) > 23) break;
      prefix += character;
    }
    const base = path.join(
      parent,
      path.basename(taskPlan.anchor) || "workspace",
      `${prefix}-${Hex.encode(hash).slice(0, 16)}`,
    );
    const allocateFailed = fail("create", "Could not create the worktree folder");
    yield* fileSystem
      .makeDirectory(path.dirname(base), { recursive: true })
      .pipe(Effect.mapError(allocateFailed));
    // Made here, not just found free: two creations on one branch must not share a folder.
    for (let suffix = 1; ; suffix++) {
      const root = suffix === 1 ? base : `${base}-${suffix}`;
      const claimed = yield* fileSystem.makeDirectory(root).pipe(
        Effect.as(true),
        Effect.catchIf(
          (cause) => cause.reason._tag === "AlreadyExists",
          () => Effect.succeed(false),
        ),
        Effect.mapError(allocateFailed),
      );
      if (claimed) return root;
    }
  });

  // Only the root's parents are resolved: a root replaced by a link owns nothing behind it.
  const isInside = Effect.fnUntraced(function* (root: string, target: string) {
    const ownRoot = path.join(yield* real(path.dirname(root)), path.basename(root));
    return isWithinRoot(path, yield* real(target), ownRoot);
  });

  const removeCheckout = Effect.fnUntraced(function* (
    checkout: TaskFolderCheckout,
    force: boolean,
    deleteBranch: string | undefined,
    createdBranches: GitVcsDriver.CreatedBranches | undefined,
    allowUntracked = false,
    checkUnused?: GitVcsDriver.CreateWorktreeOptions["checkUnused"],
  ) {
    yield* git.removeWorktree({
      cwd: checkout.repositoryPath,
      path: checkout.worktreePath,
      force,
      allowUntracked,
      checkUnused,
    });
    if (deleteBranch !== undefined && createdBranches !== undefined) {
      yield* git
        .deleteLocalBranch({ cwd: checkout.repositoryPath, refName: deleteBranch, createdBranches })
        .pipe(Effect.ignoreCause({ log: true }));
    }
  });

  // A launch can retry an incomplete rollback. It must respect the same teardown and branch
  // ownership decisions until the folder is forgotten.
  const failedCreations = new Map<
    string,
    { readonly layoutStarted: boolean; readonly branchMadeIn: GitVcsDriver.CreatedBranches }
  >();

  const removeLocked = Effect.fn("TaskFolders.remove")(function* (
    taskFolder: TaskFolder,
    input: Omit<Parameters<TaskFolders["Service"]["remove"]>[0], "root">,
  ) {
    const failed = failedCreations.get(taskFolder.root);
    const laidOut = failed?.layoutStarted ?? true;
    const deleteBranchIn = failed?.branchMadeIn ?? input.deleteBranchIn;
    const removed: string[] = [];
    const kept: Array<TaskFolderRemoval["kept"][number]> = [];
    let remaining = taskFolder.repositories;
    const inspect = (checkout: TaskFolderCheckout, phase: "teardown" | "remove") =>
      input.inspect?.(checkout, phase) ??
      Effect.succeed({ keep: null, force: input.force, allowUntracked: false });
    // A project's own layout command rebuilds every checkout on the thread's branch.
    const resumeBranch =
      input.resumeBranch !== undefined &&
      (yield* worktreeLayout(taskFolder.projectRoot))?.create === undefined
        ? input.resumeBranch
        : undefined;
    // The command is best effort, but a failed check while waiting for its turn must stick.
    let blocked: string | TaskFolderError | null = null;
    const checkUnused = Effect.gen(function* () {
      if (input.checkUnused)
        blocked ??= yield* input.checkUnused.pipe(Effect.catch((error) => Effect.succeed(error)));
      return blocked;
    });
    const checkouts: ReadonlyArray<TaskFolderCheckout> = [
      ...taskFolder.repositories,
      ...(taskFolder.projectIsWorktree
        ? [{ worktreePath: taskFolder.projectPath, repositoryPath: taskFolder.projectRoot }]
        : []),
    ];
    const threadBranch =
      input.branch ??
      input.projectOwner?.branch ??
      input.deleteBranch ??
      (yield* store.threadBranch(taskFolder.projectPath).pipe(Effect.orElseSucceed(() => null)));
    const checkResolved = Effect.fnUntraced(function* (resolved: string, repositoryPath: string) {
      const owner = input.projectOwner;
      if (!owner || path.relative(owner.path, resolved) !== "") {
        const refusal = (yield* isInside(taskFolder.root, resolved))
          ? null
          : threadBranch !== null
            ? yield* unadoptable({ repositoryPath, worktreePath: resolved }, threadBranch)
            : // Without force, Git keeps a checkout that has changes.
              input.force
              ? `${resolved} is outside the task folder`
              : null;
        return refusal ?? (yield* checkDestination(taskFolder.root, resolved));
      }
      // A layout link may already point at another checkout when the sweep starts.
      const refusal = yield* unadoptable(
        { repositoryPath: taskFolder.projectRoot, worktreePath: resolved },
        owner.branch,
      );
      return refusal ?? (yield* checkBindings(resolved, owner.threadIds));
    });
    // The project's own teardown goes first; what it leaves is removed below as usual. Only when
    // every checkout may go: the command cannot be told which ones to keep.
    const layout = laidOut
      ? yield* layoutCommand(taskFolder, "remove", input.projectCommands)
      : null;
    if (layout !== null && "refusal" in layout) {
      yield* Effect.logInfo("The project's worktree layout remove command was left out", {
        root: taskFolder.root,
        reason: layout.refusal,
      });
    } else if (layout !== null) {
      const allGo = Effect.gen(function* () {
        if ((yield* checkUnused) !== null) return false;
        for (const checkout of checkouts) {
          if (!(yield* exists(checkout.worktreePath))) continue;
          if ((yield* inspect(checkout, "teardown")).keep !== null) return false;
        }
        for (const checkout of checkouts) {
          if (!(yield* exists(checkout.worktreePath))) continue;
          blocked = yield* checkResolved(
            yield* real(checkout.worktreePath),
            checkout.repositoryPath,
          );
          if (blocked !== null) return false;
        }
        return (yield* checkUnused) === null;
      });
      if (yield* allGo) {
        yield* runLayoutCommand(
          "remove",
          layout.command,
          taskFolder,
          input.deleteBranch ?? "",
          undefined,
          taskFolder.repositories.map((repository) => repository.repositoryPath),
          // The wait for a turn can be long: a checkout that gained work during it is looked at
          // again, and the command stays unrun when one is now kept.
          Effect.map(allGo, (go) => (go ? () => {} : null)),
        ).pipe(Effect.ignoreCause({ log: true }));
      }
    }
    // Teardown can take minutes. A thread may have joined before Git gets its turn.
    const reason = yield* checkUnused;
    if (typeof reason === "string")
      return { removed, kept: [{ path: taskFolder.projectPath, reason }] };
    if (reason !== null) return yield* reason;
    const removalBlock = Effect.fnUntraced(function* (
      path: string,
      check: Effect.Effect<string | null> = Effect.succeed(null),
    ) {
      const block = (yield* checkUnused) ?? (yield* check);
      if (block === null) return null;
      blocked = block;
      const entry = isTaskFolderError(block)
        ? { path, reason: block.detail, failed: true }
        : { path, reason: block };
      kept.push(entry);
      return entry.reason;
    });
    const removeOne = Effect.fnUntraced(function* (checkout: TaskFolderCheckout) {
      if (!(yield* exists(checkout.worktreePath))) {
        // Before layout, a missing checkout is one Git never made. A prune then could delete a
        // concurrent `git worktree add`'s folder before Git locks it.
        if (laidOut) {
          if ((yield* removalBlock(checkout.worktreePath)) !== null) return false;
          yield* git
            .pruneWorktrees({ cwd: checkout.repositoryPath, path: checkout.worktreePath })
            .pipe(Effect.ignoreCause({ log: true }));
        }
        return true;
      }
      const { keep, force, allowUntracked } = yield* inspect(checkout, "remove");
      if (keep !== null) {
        kept.push({ path: checkout.worktreePath, reason: keep });
        return false;
      }
      if ((yield* removalBlock(checkout.worktreePath)) !== null) return false;
      const removal = removeCheckout(
        checkout,
        force,
        input.deleteBranch,
        deleteBranchIn,
        allowUntracked,
        (resolved) =>
          removalBlock(checkout.worktreePath, checkResolved(resolved, checkout.repositoryPath)),
      );
      return yield* (
        resumeBranch === undefined
          ? removal
          : git.removeKeepingHead({ path: checkout.worktreePath, branch: resumeBranch }, removal)
      ).pipe(
        Effect.as(true),
        Effect.tap(() => Effect.sync(() => removed.push(checkout.worktreePath))),
        Effect.catch((cause) =>
          Effect.sync(() => {
            if (blocked === null)
              kept.push({ path: checkout.worktreePath, reason: failureDetail(cause) });
            return false;
          }),
        ),
      );
    });
    const holders = [
      ...taskFolder.repositories.map((repository) => repository.worktreePath),
      ...(taskFolder.projectIsWorktree ? [taskFolder.projectPath] : []),
    ];
    const holds = (holder: string, target: string) =>
      holder !== target && isWithinRoot(path, target, holder);
    const forgetWithin = Effect.fnUntraced(function* (worktreePath: string) {
      remaining = remaining.filter(
        (entry) => !isWithinRoot(path, entry.worktreePath, worktreePath),
      );
      // After each one, so a crash leaves a record that matches the disk.
      if (input.forget) yield* store.put({ ...taskFolder, repositories: remaining });
    });
    // Children first: a worktree nested in another must go before the one that holds it.
    for (const repository of taskFolder.repositories.toSorted(
      (left, right) => depth(right.worktreePath) - depth(left.worktreePath),
    )) {
      const holdsKept = kept.some((entry) =>
        isWithinRoot(path, entry.path, repository.worktreePath),
      );
      if (holdsKept) {
        kept.push({ path: repository.worktreePath, reason: "holds a repository that was kept" });
        continue;
      }
      if (!(yield* removeOne(repository))) {
        if (blocked !== null) return { removed, kept };
        continue;
      }
      // A checkout held by another stays recorded until that one goes: the holder's next check
      // reads the missing gitlink as this folder's own, not as an uncommitted change.
      if (holders.some((holder) => holds(holder, repository.worktreePath))) continue;
      yield* forgetWithin(repository.worktreePath);
    }
    const projectPath = taskFolder.projectPath;
    const projectHoldsKept = kept.some((entry) => isWithinRoot(path, entry.path, projectPath));
    let projectGone = false;
    if (taskFolder.projectIsWorktree) {
      if (projectHoldsKept) {
        if (yield* exists(projectPath))
          kept.push({ path: projectPath, reason: "holds a repository that was kept" });
      } else {
        projectGone = yield* removeOne({
          worktreePath: projectPath,
          repositoryPath: taskFolder.projectRoot,
        });
        if (projectGone && remaining.length > 0) yield* forgetWithin(projectPath);
      }
    } else if (
      projectPath !== taskFolder.root &&
      !(yield* isInside(taskFolder.root, path.dirname(projectPath)))
    ) {
      // A linked parent leads to files the thread does not own. Only the link goes, with the root.
      projectGone = true;
    } else if (!projectHoldsKept) {
      // A folder that stays keeps its links: restoring relinks only a folder that is gone.
      if (yield* holdsOnlyLinks(projectPath).pipe(Effect.orElseSucceed(() => false))) {
        if ((yield* removalBlock(projectPath)) !== null) return { removed, kept };
        projectGone = yield* removeLinks(projectPath).pipe(Effect.orElseSucceed(() => false));
      }
      if (!projectGone && input.force && input.inspect === undefined) {
        // Forced: what is left are files the thread wrote beside the links.
        if ((yield* removalBlock(projectPath)) !== null) return { removed, kept };
        projectGone = yield* fileSystem.remove(projectPath, { recursive: true, force: true }).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
      }
      if (projectGone) removed.push(projectPath);
      else kept.push({ path: projectPath, reason: "has files that exist only in this folder" });
    }
    if (kept.length === 0) {
      if (taskFolder.root !== projectPath && (yield* removalBlock(taskFolder.root)) !== null)
        return { removed, kept };
      let rootGone = yield* removeLinks(taskFolder.root).pipe(Effect.orElseSucceed(() => false));
      if (!rootGone && input.force && input.inspect === undefined) {
        if ((yield* removalBlock(taskFolder.root)) !== null) return { removed, kept };
        rootGone = yield* fileSystem.remove(taskFolder.root, { recursive: true, force: true }).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
      }
      if (!rootGone) {
        kept.push({ path: taskFolder.root, reason: "has files that exist only in this folder" });
      } else if (input.forget) {
        yield* store.remove(taskFolder.root);
        failedCreations.delete(taskFolder.root);
      }
    }
    return { removed, kept } satisfies TaskFolderRemoval;
  });

  const requireTaskFolder = Effect.fnUntraced(function* (
    operation: TaskFolderError["operation"],
    target: string,
  ) {
    const taskFolder = yield* store.findContaining(target);
    if (taskFolder === null) {
      return yield* new TaskFolderError({
        operation,
        detail: `"${target}" is not inside a task folder.`,
      });
    }
    return taskFolder;
  });
  // The same lease storage cleanup and file rewind take: the thread's worktree path.
  const locked = <A, E>(taskFolder: Pick<TaskFolder, "projectPath">, effect: Effect.Effect<A, E>) =>
    withWorkspaceLease(path.resolve(taskFolder.projectPath), effect);

  const createRepositoryWorktree = Effect.fnUntraced(function* (
    taskFolder: TaskFolder,
    repository: ProjectTrackedFolder,
    branch: string,
    startFromOrigin: boolean,
    baseBranch: string | undefined,
    branchMadeIn: GitVcsDriver.CreatedBranches,
    onClaimed: (repository: TaskFolderRepository) => Effect.Effect<void>,
  ) {
    const worktreePath = mapped(taskFolder, repository.path);
    const created = {
      repositoryPath: repository.path,
      worktreePath,
      name: repository.name,
    } satisfies TaskFolderRepository;
    // The project's own checkout (a post-checkout hook, say) already provided this repository.
    // A link counts even to an empty folder: Git would write the worktree through it.
    if (
      Option.isSome(yield* fileSystem.readLink(worktreePath).pipe(Effect.option)) ||
      (yield* occupied(worktreePath))
    )
      return null;
    yield* fileSystem.makeDirectory(path.dirname(worktreePath), { recursive: true });
    const start = yield* repositoryStart(repository.path, startFromOrigin, baseBranch);
    const checkUnused = checkoutGuard(taskFolder.root);
    yield* git
      .createWorktree(
        {
          cwd: repository.path,
          refName: start.refName,
          newRefName: branch,
          baseRefName: start.baseRefName,
          path: worktreePath,
        },
        {
          checkUnused,
          createdBranches: branchMadeIn,
          progress: { onWorktreeClaimed: () => onClaimed(created) },
        },
      )
      .pipe(
        // Git keeps a worktree whose post-checkout hook failed. Remove that one by its path: the
        // rollback no longer prunes, since a prune can break a concurrent `git worktree add`.
        Effect.onError(() => {
          if (!branchMadeIn.has(repository.path)) return Effect.void;
          return occupied(worktreePath).pipe(
            Effect.flatMap((left) =>
              left
                ? removeCheckout(created, true, branch, branchMadeIn, false, checkUnused).pipe(
                    Effect.onError(() => onClaimed(created)),
                  )
                : Effect.void,
            ),
            Effect.ignoreCause({ log: true }),
          );
        }),
      );
    return {
      repository: created,
      fromOrigin: start.refName !== start.baseRefName,
    };
  });

  const create: TaskFolders["Service"]["create"] = Effect.fn("TaskFolders.create")(
    function* (input) {
      const taskPlan = input.plan;
      const listFailed = fail("create", "Could not list branches");
      const optional = new Set(taskPlan.optionalRepositories ?? []);
      const leftOut: Array<{ name: string; path: string; detail: string }> = [];
      let firstUnlisted: TaskFolderError | undefined;
      const listings = yield* Effect.forEach(
        taskPlan.repositories,
        (repository) => {
          const listing = git
            .listLocalBranchNames(repository.path)
            .pipe(Effect.mapError(fail("create", `Could not list branches in ${repository.name}`)));
          // A folder holding only a bare repository and its worktrees passes for one until Git runs.
          // A layout command checks out every repository itself, so it can leave none out.
          return optional.has(repository.path) && !taskPlan.laysOutFolder
            ? Effect.result(listing)
            : Effect.map(listing, Result.succeed);
        },
        { concurrency: REPOSITORY_CONCURRENCY },
      );
      const repositories: ProjectTrackedFolder[] = [];
      const names: ReadonlyArray<string>[] = [];
      for (const [index, listing] of listings.entries()) {
        const repository = taskPlan.repositories[index]!;
        if (Result.isSuccess(listing)) {
          repositories.push(repository);
          names.push(listing.success);
          continue;
        }
        const detail = failureDetail(listing.failure);
        leftOut.push({ name: repository.name, path: repository.path, detail });
        firstUnlisted ??= listing.failure;
      }
      if (!taskPlan.projectIsRepository && repositories.length === 0 && firstUnlisted !== undefined)
        return yield* firstUnlisted;
      for (const { path: repository, detail } of leftOut) {
        yield* Effect.logWarning("Left a found repository out of a task folder", {
          repository,
          detail,
        });
      }
      const projectNames = taskPlan.projectIsRepository
        ? yield* git.listLocalBranchNames(taskPlan.projectRoot).pipe(Effect.mapError(listFailed))
        : [];
      // A temporary name nests under its prefix, which a repository may hold as a branch.
      const requested =
        isTemporaryWorktreeBranch(input.branch) &&
        nestsUnderAny(input.branch, [...names, projectNames])
          ? flattenTemporaryWorktreeBranchName(input.branch)
          : input.branch;
      // A name the project folder already has is Git's to refuse, as for a single worktree.
      const branch = projectNames.some((existing) => collides(existing, requested))
        ? requested
        : freeBranchName(requested, [...names, projectNames]);
      const root = yield* allocateRoot(taskPlan, branch);
      // A failed store removal can leave rollback state behind after the directory is gone.
      failedCreations.delete(root);
      const baseBranch = normalizeBaseBranch(input.baseBranch);
      const empty: TaskFolder = {
        root,
        projectId: taskPlan.projectId,
        projectRoot: taskPlan.projectRoot,
        anchor: taskPlan.anchor,
        projectPath: path.join(root, path.relative(taskPlan.anchor, taskPlan.projectRoot)),
        projectIsWorktree: taskPlan.projectIsRepository,
        repositories: [],
        ...(baseBranch !== undefined ? { baseBranch } : {}),
      };
      const created: TaskFolderRepository[] = [];
      let repositoriesStartedFromOrigin = false;
      const current = (): TaskFolder => ({ ...empty, repositories: [...created] });
      const checkedOutFrom = [
        ...(taskPlan.projectIsRepository ? [taskPlan.projectRoot] : []),
        ...taskPlan.trackedRepositories,
      ];
      let layoutStarted = false;
      const branchMadeIn: GitVcsDriver.CreatedBranches = new Map();
      return yield* Effect.gen(function* () {
        yield* fileSystem.makeDirectory(root, { recursive: true });
        // Recorded before any checkout, so an interrupted creation is still found and removed.
        yield* store.put(empty);
        if (input.onClaimed !== undefined) yield* input.onClaimed(empty, branch);
        const layout = yield* layoutCommand(taskPlan, "create", input.projectCommands);
        if (layout !== null && "refusal" in layout) {
          return yield* new TaskFolderError({
            operation: "create",
            detail: layoutRefusedDetail(layout.refusal),
          });
        }
        if (layout !== null) {
          const tracePath = yield* fileSystem
            .makeTempFileScoped({ prefix: "t3code-layout-" })
            .pipe(Effect.orElseSucceed(() => undefined));
          const ran = yield* Effect.exit(
            runLayoutCommand(
              "create",
              layout.command,
              empty,
              branch,
              baseBranch,
              taskPlan.repositories.map((repository) => repository.path),
              Effect.succeed(() => {
                layoutStarted = true;
              }),
              tracePath,
            ),
          );
          const trace =
            tracePath === undefined
              ? ""
              : yield* fileSystem.readFileString(tracePath).pipe(Effect.orElseSucceed(() => ""));
          const made = [...layoutBranchRepositories(trace, branch)];
          // Whatever the command checked out where a repository belongs is the thread's. Adopted
          // even when the command failed, so the rollback removes it instead of leaking it.
          const refused: string[] = [];
          let linkedProjectPath: string | undefined;
          for (const repositoryPath of checkedOutFrom) {
            const checkout = { repositoryPath, worktreePath: mapped(empty, repositoryPath) };
            if (!(yield* isRepository(checkout.worktreePath))) continue;
            const reason = yield* unadoptable(checkout, branch);
            if (reason !== null) {
              refused.push(reason);
              continue;
            }
            // Git writes `C:/repo` where Windows resolves `C:\repo`.
            const repository = yield* real(repositoryPath);
            if (made.some((folder) => sameFolder(folder, repository))) {
              const { stdout } = yield* gitDriver.execute({
                operation: "TaskFolders.create.createdBranch",
                cwd: repositoryPath,
                args: ["rev-list", "--walk-reflogs", `refs/heads/${branch}`, "--"],
              });
              // The command may have committed since, so the oldest entry is where it began.
              branchMadeIn.set(repositoryPath, stdout.trim().split("\n").at(-1)!);
            }
            if (repositoryPath === taskPlan.projectRoot) {
              const resolved = yield* real(checkout.worktreePath);
              if (!isWithinRoot(path, resolved, yield* real(root))) linkedProjectPath = resolved;
            } else {
              created.push({ ...checkout, name: path.basename(repositoryPath) });
            }
          }
          if (Exit.isFailure(ran)) return yield* Effect.failCause(ran.cause);
          if (!(yield* exists(empty.projectPath))) {
            return yield* new TaskFolderError({
              operation: "create",
              detail: `The project's worktree layout command left no folder at ${empty.projectPath}.`,
            });
          }
          if (refused.length > 0) {
            return yield* new TaskFolderError({
              operation: "create",
              detail: `The project's worktree layout command must make each checkout with git worktree add on the thread's branch: ${refused.join("; ")}.`,
            });
          }
          const taskFolder: TaskFolder = {
            ...current(),
            projectIsWorktree:
              taskPlan.projectIsRepository && (yield* isRepository(empty.projectPath)),
          };
          yield* store.put(taskFolder);
          return {
            taskFolder,
            branch,
            laidOutByProject: true,
            linkedProjectPath,
            createdBranchIn: branchMadeIn,
            repositoriesStartedFromOrigin: false,
            skippedRepositories: [],
          };
        }
        if (taskPlan.projectIsRepository) {
          yield* fileSystem.makeDirectory(path.dirname(empty.projectPath), { recursive: true });
          yield* git.createWorktree(
            {
              cwd: taskPlan.projectRoot,
              refName: input.projectStart.refName,
              newRefName: branch,
              baseRefName: input.projectStart.baseRefName,
              path: empty.projectPath,
            },
            {
              checkUnused: checkoutGuard(root),
              createdBranches: branchMadeIn,
              ...(input.projectProgress ? { progress: input.projectProgress } : {}),
            },
          );
        } else {
          yield* linkFolder(taskPlan.projectRoot, empty.projectPath, taskPlan.trackedRepositories);
        }
        let finished = 0;
        // Whatever the project put at a skipped path also stands for the repositories inside it.
        const skipped: string[] = [];
        let firstLeftOutCause: Cause.Cause<TaskFolderError> | undefined;
        // A repository inside another waits for the one that holds it.
        const levels = Map.groupBy(
          repositories,
          (repository) =>
            repositories.filter(
              (other) =>
                other.path !== repository.path && isWithinRoot(path, repository.path, other.path),
            ).length,
        );
        for (const level of [...levels.keys()].toSorted((left, right) => left - right)) {
          const levelRepositories = levels.get(level)!;
          // A checkout is recorded as Git claims it, so a cancel during its submodule clone still
          // rolls it back; one cancelled before the claim is removed by createWorktree.
          const exits = yield* Effect.forEach(
            levelRepositories,
            (repository) =>
              (skipped.some((outer) => isWithinRoot(path, repository.path, outer))
                ? Effect.succeed(null)
                : createRepositoryWorktree(
                    empty,
                    repository,
                    branch,
                    input.startFromOrigin,
                    baseBranch,
                    branchMadeIn,
                    (worktree) =>
                      Effect.sync(() => {
                        if (!created.includes(worktree)) created.push(worktree);
                      }),
                  )
              ).pipe(
                // A failed checkout removes its own folder; one that went is no longer the thread's.
                Effect.onError(() =>
                  occupied(mapped(empty, repository.path)).pipe(
                    Effect.map((left) => {
                      if (!left) {
                        const index = created.findIndex(
                          (worktree) => worktree.repositoryPath === repository.path,
                        );
                        if (index !== -1) created.splice(index, 1);
                      }
                    }),
                    Effect.ignoreCause({ log: true }),
                  ),
                ),
                Effect.tap((worktree) =>
                  Effect.suspend(() => {
                    finished += 1;
                    if (worktree === null) skipped.push(repository.path);
                    else repositoriesStartedFromOrigin ||= worktree.fromOrigin;
                    return (
                      input.onRepository?.({
                        name: repository.name,
                        done: finished,
                        total: repositories.length,
                      }) ?? Effect.void
                    );
                  }),
                ),
                Effect.mapError(fail("create", `Could not create the ${repository.name} worktree`)),
                Effect.exit,
              ),
            { concurrency: REPOSITORY_CONCURRENCY },
          );
          // A found repository that failed on its own, and left no checkout behind, is left out;
          // anything else fails the folder, whose rollback then removes what is recorded.
          const leavable = yield* Effect.forEach(exits, (exit, index) =>
            Exit.isFailure(exit) &&
            optional.has(levelRepositories[index]!.path) &&
            exit.cause.reasons.length > 0 &&
            exit.cause.reasons.every((reason) => Cause.isFailReason(reason))
              ? occupied(mapped(empty, levelRepositories[index]!.path)).pipe(
                  Effect.map((left) => !left),
                )
              : Effect.succeed(false),
          );
          const failed = exits.find((exit, index) => Exit.isFailure(exit) && !leavable[index]);
          if (failed !== undefined && Exit.isFailure(failed))
            return yield* Effect.failCause(failed.cause);
          for (const [index, exit] of exits.entries()) {
            if (!Exit.isFailure(exit)) continue;
            const repository = levelRepositories[index]!;
            const detail = failureDetail(Cause.squash(exit.cause));
            branchMadeIn.delete(repository.path);
            leftOut.push({ name: repository.name, path: repository.path, detail });
            firstLeftOutCause ??= exit.cause;
            yield* Effect.logWarning("Left a found repository out of a task folder", {
              root,
              repository: repository.path,
              detail,
            });
          }
        }
        // A plain folder holds nothing of its own, so one left with no repository is no worktree.
        if (
          !taskPlan.projectIsRepository &&
          created.length === 0 &&
          firstLeftOutCause !== undefined
        ) {
          return yield* Effect.failCause(firstLeftOutCause);
        }
        const taskFolder = current();
        yield* store.put(taskFolder);
        return {
          taskFolder,
          branch,
          laidOutByProject: false,
          createdBranchIn: branchMadeIn,
          repositoriesStartedFromOrigin,
          skippedRepositories: leftOut,
        };
      }).pipe(
        Effect.scoped,
        Effect.onError(() =>
          // Recorded first: a checkout the rollback cannot remove must still be known afterwards.
          Effect.sync(() => failedCreations.set(root, { layoutStarted, branchMadeIn })).pipe(
            Effect.andThen(store.put(current())),
            Effect.ignoreCause({ log: true }),
            Effect.andThen(
              removeLocked(current(), {
                force: true,
                forget: true,
                checkUnused: checkBindings(root),
                deleteBranch: branch,
                projectCommands: input.projectCommands,
              }),
            ),
            // A checkout the layout command made and this service refused was deleted as files.
            // Only then: a prune can delete a concurrent `git worktree add`'s folder before Git
            // locks it, failing the creation that won the branch.
            Effect.tap(({ kept }) =>
              layoutStarted && kept.length === 0
                ? Effect.forEach(
                    checkedOutFrom,
                    (cwd) =>
                      git
                        .pruneWorktrees({ cwd, path: mapped(empty, cwd) })
                        .pipe(Effect.ignoreCause({ log: true })),
                    { concurrency: REPOSITORY_CONCURRENCY, discard: true },
                  )
                : Effect.void,
            ),
            // Only now that no checkout is registered on it; most went with their checkout.
            Effect.andThen(({ kept }) =>
              kept.length > 0
                ? Effect.logWarning("A failed task folder was not fully removed", { root, kept })
                : Effect.forEach(
                    [...branchMadeIn.keys()],
                    (cwd) =>
                      git
                        .deleteLocalBranch({ cwd, refName: branch, createdBranches: branchMadeIn })
                        .pipe(Effect.ignore),
                    { concurrency: REPOSITORY_CONCURRENCY, discard: true },
                  ),
            ),
            Effect.ignoreCause({ log: true }),
          ),
        ),
        Effect.mapError((cause) =>
          isTaskFolderError(cause)
            ? cause
            : fail("create", "Could not create the worktrees")(cause),
        ),
      );
    },
  );

  /** The project's setting for where new worktrees start. */
  const startsFromOrigin = (operation: TaskFolderError["operation"], projectId: ProjectId) =>
    settings.getSettings.pipe(
      Effect.mapError(fail(operation, "Could not read settings")),
      Effect.map(
        (current) =>
          resolveProjectSettings(current, projectId).settings.newWorktreesStartFromOrigin,
      ),
    );

  const createForProjectFolder: TaskFolders["Service"]["createForProjectFolder"] = Effect.fn(
    "TaskFolders.createForProjectFolder",
  )(function* (input, { projectCommands }) {
    if (input.path !== null || input.newRefName === undefined) return null;
    const project = yield* projects
      .findActiveByWorkspaceRoot(input.cwd)
      .pipe(Effect.mapError(fail("plan", "Could not read the project")));
    if (Option.isNone(project)) return null;
    const { projectId } = project.value;
    const taskPlan = yield* plan({ projectId });
    if (taskPlan === null) return null;
    const { taskFolder, branch } = yield* create({
      // Its result has no room for a warning, so no repository may be left out unannounced.
      plan: { ...taskPlan, optionalRepositories: [] },
      branch: input.newRefName,
      projectStart: { refName: input.refName, baseRefName: input.baseRefName ?? input.refName },
      baseBranch: input.baseRefName ?? input.refName,
      startFromOrigin: yield* startsFromOrigin("create", projectId),
      projectCommands,
    });
    return { worktree: { path: taskFolder.projectPath, refName: branch } };
  });

  const addRepository: TaskFolders["Service"]["addRepository"] = Effect.fn(
    "TaskFolders.addRepository",
  )(function* (input) {
    const refuse = (detail: string) => new TaskFolderError({ operation: "add-repository", detail });
    const thread = yield* projections
      .getThreadShell(input.threadId)
      .pipe(Effect.mapError(fail("add-repository", "Could not read the thread")));
    if (
      thread === null ||
      thread.deletedAt !== null ||
      thread.worktreePath === null ||
      thread.branch === null
    )
      return yield* refuse("This thread does not work in a worktree.");
    const startFromOrigin =
      input.startFromOrigin ?? (yield* startsFromOrigin("add-repository", thread.projectId));
    const found = yield* requireTaskFolder("add-repository", thread.worktreePath);
    return yield* locked(
      found,
      Effect.gen(function* () {
        // Read again under the lease: the thread may have been deleted or moved while waiting.
        const currentThread = yield* projections
          .getThreadShell(input.threadId)
          .pipe(Effect.mapError(fail("add-repository", "Could not read the thread")));
        if (
          currentThread === null ||
          currentThread.deletedAt !== null ||
          currentThread.worktreePath === null ||
          currentThread.branch === null
        )
          return yield* refuse("This thread does not work in a worktree.");
        // Read again under the lease: another add may have landed.
        const taskFolder = yield* requireTaskFolder("add-repository", found.root);
        const currentFolder = yield* store.findContaining(currentThread.worktreePath);
        if (currentFolder === null || currentFolder.root !== taskFolder.root)
          return yield* refuse("This thread does not work in a worktree.");
        // The thread's record lags a rename of its branch, so a checkout says which one it is.
        const checkedOut = taskFolder.projectIsWorktree
          ? taskFolder.projectPath
          : taskFolder.repositories[0]?.worktreePath;
        const branch =
          (checkedOut === undefined
            ? null
            : yield* git.currentBranch(checkedOut).pipe(Effect.orElseSucceed(() => null))) ??
          currentThread.branch;
        const project = yield* readProject("add-repository", taskFolder.projectId);
        const requestedPath = path.resolve(input.repositoryPath);
        const folder = (yield* trackedFolders(project)).find((candidate) =>
          sameFolder(path.resolve(candidate.path), requestedPath),
        );
        if (folder === undefined)
          return yield* refuse(`"${input.repositoryPath}" is not a tracked folder of the project.`);
        const repositoryPath = path.resolve(folder.path);
        if (!(yield* isRepository(repositoryPath)))
          return yield* refuse(`"${input.repositoryPath}" is not a Git repository.`);
        if (yield* isSubmodule(repositoryPath))
          return yield* refuse(`${folder.name} is a submodule, so it comes with its repository.`);
        if (
          taskFolder.repositories.some((entry) => sameFolder(entry.repositoryPath, repositoryPath))
        )
          return yield* refuse(`${folder.name} already has a worktree in this thread.`);
        if (!isWithinRoot(path, repositoryPath, taskFolder.anchor))
          return yield* refuse(
            `${folder.name} lies outside the folders this thread's worktree was laid out for. Start a new worktree thread to include it.`,
          );
        const worktreePath = mapped(taskFolder, repositoryPath);
        const insideLinkedProject =
          !taskFolder.projectIsWorktree &&
          isWithinRoot(path, repositoryPath, taskFolder.projectRoot) &&
          repositoryPath !== taskFolder.projectRoot;
        // The link can be the path itself or a folder above it.
        const linkedTo = insideLinkedProject
          ? yield* fileSystem.realPath(worktreePath).pipe(Effect.orElseSucceed(() => null))
          : null;
        const wasLinked =
          linkedTo !== null &&
          linkedTo ===
            (yield* fileSystem.realPath(repositoryPath).pipe(Effect.orElseSucceed(() => null)));
        const opened = insideLinkedProject
          ? yield* openLinkedPath(
              taskFolder.projectRoot,
              taskFolder.projectPath,
              path.relative(taskFolder.projectRoot, repositoryPath),
            ).pipe(Effect.mapError(fail("add-repository", "Could not prepare the folder")))
          : true;
        if (!opened || (yield* occupied(worktreePath)))
          return yield* refuse(`${worktreePath} already holds files, so no worktree can go there.`);
        // The link the worktree took the place of comes back when the worktree does not stay.
        const relink = wasLinked
          ? // Git may or may not have left an empty folder where the link was.
            removeEmptyDirectory(worktreePath).pipe(
              Effect.ignore,
              Effect.andThen(fileSystem.symlink(repositoryPath, worktreePath)),
              Effect.ignoreCause({ log: true }),
            )
          : Effect.void;
        const existing = (yield* git
          .listLocalBranchNames(repositoryPath)
          .pipe(Effect.mapError(fail("add-repository", "Could not list branches")))).includes(
          branch,
        );
        const checkout = { repositoryPath, worktreePath, name: folder.name };
        const updated = { ...taskFolder, repositories: [...taskFolder.repositories, checkout] };
        const checkUnused = checkoutGuard(taskFolder.root, input.threadId);
        const createdBranches: GitVcsDriver.CreatedBranches = new Map();
        const createCheckout = (request: VcsCreateWorktreeInput) =>
          git.createWorktree(request, { checkUnused, createdBranches });
        const rollback = removeCheckout(
          checkout,
          true,
          branch,
          createdBranches,
          false,
          checkUnused,
        ).pipe(
          // A later removal needs the record to unregister a kept checkout.
          Effect.onError(() =>
            unadoptable(checkout, branch).pipe(
              Effect.flatMap((reason) => (reason === null ? store.put(updated) : Effect.void)),
              Effect.ignoreCause({ log: true }),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          yield* fileSystem.makeDirectory(path.dirname(worktreePath), { recursive: true });
          if (existing) {
            // The thread's branch is already there, so it is checked out, not started again.
            yield* createCheckout({
              cwd: repositoryPath,
              refName: branch,
              path: worktreePath,
            });
          } else {
            const start = yield* repositoryStart(
              repositoryPath,
              startFromOrigin,
              taskFolder.baseBranch,
            );
            yield* createCheckout({
              cwd: repositoryPath,
              refName: start.refName,
              newRefName: branch,
              baseRefName: start.baseRefName,
              path: worktreePath,
            });
          }
        }).pipe(
          Effect.mapError(fail("add-repository", `Could not create the ${folder.name} worktree`)),
          Effect.andThen(store.put(updated)),
          // Git leaves a checkout behind when its post-checkout hook fails.
          Effect.onError(() =>
            occupied(worktreePath).pipe(
              Effect.flatMap((left) => (left ? rollback : Effect.void)),
              Effect.andThen(relink),
              Effect.ignoreCause({ log: true }),
            ),
          ),
        );
        return updated;
      }),
    );
  });

  const remove: TaskFolders["Service"]["remove"] = Effect.fnUntraced(function* (input) {
    const taskFolder = yield* store.findContaining(input.root);
    if (taskFolder === null || taskFolder.root !== input.root) return { removed: [], kept: [] };
    return yield* removeLocked(taskFolder, input);
  });

  const worktreeThreadIds = Effect.fn("TaskFolders.worktreeThreadIds")(function* (
    worktreePath: string,
    unreadable?: Map<ThreadId, string | number>,
  ) {
    const bindings = yield* projections
      .getThreadWorktreePaths({ includeArchived: true })
      .pipe(Effect.mapError(fail("read", "Could not list the threads' worktrees")));
    return yield* findWorktreeThreadIds(bindings, worktreePath, unreadable).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
  });

  const checkBindings = Effect.fn("TaskFolders.checkUnused")(
    function* (root: string, owner?: ThreadId | ReadonlySet<ThreadId>) {
      const unreadable = new Map<ThreadId, string | number>();
      const ids = yield* worktreeThreadIds(root, unreadable);
      const others = ids.filter((id) =>
        typeof owner === "object" ? !owner.has(id) : id !== owner,
      );
      if (others.length === 0 && (typeof owner !== "object" || ids.length === owner.size))
        return null;
      const unread = unreadable.get(others[0]!);
      return unread !== undefined && others.every((id) => unreadable.has(id))
        ? `Could not check whether a thread uses the worktree: ${unread} cannot be read.`
        : "The worktree is still used by a thread.";
    },
    Effect.orElseSucceed(() => "Could not check whether the task folder is in use."),
  );

  // Git follows layout links, including parents replaced by a teardown command.
  const checkDestination = Effect.fnUntraced(function* (
    root: string,
    resolved: string,
    owner?: ThreadId,
  ) {
    if (isWithinRoot(path, resolved, root) || isWithinRoot(path, resolved, yield* real(root)))
      return null;
    return yield* checkBindings(resolved, owner);
  });
  const checkoutGuard = (root: string, owner?: ThreadId) =>
    Effect.fnUntraced(function* (resolved: string) {
      return (
        (yield* checkBindings(root, owner)) ?? (yield* checkDestination(root, resolved, owner))
      );
    });

  const removeWorktreeLocked = Effect.fnUntraced(function* (
    input: Parameters<TaskFolders["Service"]["removeWorktree"]>[0],
    target: string,
    initialFound: TaskFolder | null,
  ) {
    // Read again under the lease: another add or remove may have changed the folder.
    const found = initialFound === null ? null : yield* store.findContaining(target);
    const taskFolder =
      found !== null && (target === found.root || target === found.projectPath) ? found : null;
    if (initialFound !== null && found === null && !(yield* exists(target))) return;
    const usedByProject = Effect.gen(function* () {
      const canonical = makeCanonical(fileSystem, path, onWindows);
      // Touching a WSL share from Windows goes through WSL, so those paths stay as written.
      const resolved = (value: string) =>
        isWslSharePath(value) ? Effect.succeed(value) : canonical(value);
      const removedPaths =
        taskFolder === null
          ? [target]
          : [taskFolder.root, ...taskFolder.repositories.map((entry) => entry.worktreePath)];
      for (const project of yield* projects.listShells()) {
        const projectPath = path.resolve(project.workspaceRoot);
        for (const removedPath of removedPaths) {
          if (
            isSameOrInsideProjectPath(yield* resolved(removedPath), yield* resolved(projectPath)) ||
            (yield* usesWorktreePath(path, removedPath, projectPath, canonical))
          )
            return `The worktree is still used by the project "${project.title}".`;
        }
      }
      return null;
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.catch((error) =>
        Effect.succeed(
          `Could not check which projects use the worktree${error._tag === "PlatformError" ? `: ${unreadPath(error)} cannot be read` : ""}.`,
        ),
      ),
    );
    const projectReason = yield* usedByProject;
    if (projectReason !== null)
      return yield* new TaskFolderError({ operation: "remove", detail: projectReason });
    // Teardown can take minutes, so a project may have been added since.
    const orProject = Effect.flatMap((reason: string | null) =>
      reason === null ? usedByProject : Effect.succeed(reason),
    );
    // A thread at the task folder root can use any checkout underneath it.
    const checkUnused = checkBindings(found?.root ?? target).pipe(orProject);
    if (taskFolder === null) {
      const reason =
        found !== null && !(yield* isInside(found.root, target))
          ? `${target} leads outside its task folder.`
          : yield* checkUnused;
      if (reason !== null)
        return yield* new TaskFolderError({ operation: "remove", detail: reason });
      return yield* git.removeWorktree({
        cwd: input.cwd,
        path: input.path,
        force: input.force,
        checkUnused: (resolved) => checkoutGuard(found?.root ?? target)(resolved).pipe(orProject),
      });
    }
    const { kept } = yield* removeLocked(taskFolder, {
      checkUnused,
      force: input.force,
      forget: true,
      projectCommands: input.projectCommands,
    });
    if (kept.length > 0) {
      return yield* new TaskFolderError({
        operation: "remove",
        detail: `Kept ${kept.map((entry) => `${entry.path} (${entry.reason})`).join(", ")}.`,
      });
    }
  });

  const removeWorktree: TaskFolders["Service"]["removeWorktree"] = Effect.fn(
    "TaskFolders.removeWorktree",
  )(function* (input) {
    const target = path.resolve(input.cwd, input.path);
    const found = yield* store.findContaining(target);
    // A client that disconnects interrupts its request. The removal goes on with its lease, and
    // only a stopping server cuts it short.
    const removal = yield* (
      found === null
        ? withWorkspaceLease(target, removeWorktreeLocked(input, target, null))
        : locked(found, removeWorktreeLocked(input, target, found))
    ).pipe(Effect.forkIn(removalScope));
    return yield* Fiber.join(removal);
  });

  // One rename at a time per repository: parallel launches can pick the same branch name.
  const branchRenameLocks = yield* KeyedLock.make<string>();
  const withBranchRenameLocks = <A, E>(
    repositories: ReadonlyArray<string>,
    effect: Effect.Effect<A, E>,
  ) =>
    Effect.forEach(
      repositories,
      (repository) =>
        commonGitDir(repository).pipe(
          Effect.flatMap(comparable),
          Effect.map((key) => (onWindows ? key.toLowerCase() : key)),
        ),
      { concurrency: REPOSITORY_CONCURRENCY },
    ).pipe(
      Effect.flatMap((keys) =>
        [...new Set(keys)]
          .toSorted()
          .reduceRight((next, key) => branchRenameLocks.withLock(key, next), effect),
      ),
    );

  const renameBranchLocked = Effect.fnUntraced(function* (
    input: Parameters<TaskFolders["Service"]["renameBranch"]>[0],
    found: TaskFolder,
  ) {
    const taskFolder = yield* requireTaskFolder("create", found.root);
    const checkouts: ReadonlyArray<TaskFolderCheckout> = [
      ...(taskFolder.projectIsWorktree
        ? [{ repositoryPath: taskFolder.projectRoot, worktreePath: taskFolder.projectPath }]
        : []),
      ...taskFolder.repositories,
    ];
    if (checkouts.length === 0 || input.oldBranch === input.newBranch)
      return { branch: input.oldBranch };
    const cwds = checkouts.map((checkout) => checkout.worktreePath);
    return yield* withBranchRenameLocks(
      checkouts.map((checkout) => checkout.repositoryPath),
      Effect.gen(function* () {
        const branch = freeBranchName(
          input.newBranch,
          (yield* branchNames(cwds)).map((list) =>
            list.filter((existing) => existing !== input.oldBranch),
          ),
        );
        const renamed: string[] = [];
        yield* Effect.forEach(
          cwds,
          (cwd) =>
            git
              .renameBranch({ cwd, oldBranch: input.oldBranch, newBranch: branch, exactName: true })
              .pipe(Effect.tap(() => Effect.sync(() => renamed.push(cwd)))),
          { discard: true },
        ).pipe(
          // One name everywhere or the old one everywhere.
          Effect.onError(() =>
            Effect.forEach(
              renamed,
              (cwd) =>
                git
                  .renameBranch({
                    cwd,
                    oldBranch: branch,
                    newBranch: input.oldBranch,
                    exactName: true,
                  })
                  .pipe(Effect.ignoreCause({ log: true })),
              { discard: true },
            ),
          ),
        );
        return { branch };
      }).pipe(Effect.mapError(fail("create", "Could not rename the branch"))),
    );
  });

  const renameBranch: TaskFolders["Service"]["renameBranch"] = Effect.fn(
    "TaskFolders.renameBranch",
  )(function* (input) {
    const found = yield* requireTaskFolder("create", input.root);
    return yield* locked(found, renameBranchLocked(input, found));
  });

  const restore: TaskFolders["Service"]["restore"] = Effect.fn("TaskFolders.restore")(function* ({
    taskFolder,
    branch,
    projectCommands,
    recreate,
  }) {
    const restoreFailed = fail("create", "Could not restore the worktrees");
    const unlinked = yield* Effect.filter(taskFolder.repositories, (repository) =>
      linkedGitDir(repository).pipe(Effect.map((gitDir) => gitDir === null)),
    );
    // A found repository can be deleted from the project, or a package manager can replace its
    // worktree with a clone. The thread resumes without it, unless the project tracks it by hand.
    const dead = yield* Effect.filter(
      unlinked,
      Effect.fnUntraced(function* (repository) {
        if (
          !isWithinRoot(path, repository.repositoryPath, taskFolder.projectRoot) ||
          !isWithinRoot(path, repository.worktreePath, taskFolder.projectPath)
        )
          return false;
        const sourceExists = yield* fileSystem
          .exists(path.join(repository.repositoryPath, ".git"))
          .pipe(Effect.orElseSucceed(() => true));
        // With the whole project gone, as on an unplugged drive, nothing says this one was deleted.
        if (!sourceExists)
          return yield* taskFolder.projectIsWorktree
            ? isRepository(taskFolder.projectRoot)
            : exists(taskFolder.projectRoot);
        const cloned = yield* fileSystem.lstat(path.join(repository.worktreePath, ".git")).pipe(
          Effect.map((stat) => stat.type === "Directory"),
          Effect.orElseSucceed(() => false),
        );
        return cloned && (yield* isRepository(repository.worktreePath));
      }),
    );
    let repositories = taskFolder.repositories;
    if (dead.length > 0) {
      const project = yield* readProject("create", taskFolder.projectId);
      const explicit = new Set(
        project.trackedFolders
          .filter((folder) => !folder.discovered)
          .map((folder) => path.resolve(folder.path)),
      );
      const stale = dead.filter(
        (repository) => !explicit.has(path.resolve(repository.repositoryPath)),
      );
      if (stale.length > 0) {
        repositories = repositories.filter((repository) => !stale.includes(repository));
        yield* store.put({ ...taskFolder, repositories });
      }
    }
    // A project that lays its own folder out rebuilds it; whatever is still missing after that
    // comes back as a plain checkout below.
    const present = yield* Effect.forEach(
      [taskFolder.projectPath, ...repositories.map((entry) => entry.worktreePath)],
      exists,
    );
    const layout = present.includes(false)
      ? yield* layoutCommand(taskFolder, "create", projectCommands)
      : null;
    if (layout !== null && "refusal" in layout) {
      yield* Effect.logInfo("Restoring plain checkouts in place of the project's worktree layout", {
        root: taskFolder.root,
        reason: layout.refusal,
      });
    } else if (layout !== null) {
      yield* fileSystem
        .makeDirectory(taskFolder.root, { recursive: true })
        .pipe(Effect.mapError(restoreFailed));
      yield* runLayoutCommand(
        "create",
        layout.command,
        taskFolder,
        branch,
        undefined,
        repositories.map((repository) => repository.repositoryPath),
      ).pipe(Effect.ignoreCause({ log: true }));
    }
    const recreateMissing = Effect.fnUntraced(function* (checkout: TaskFolderCheckout) {
      if (yield* isRepository(checkout.worktreePath)) {
        // Another checkout in its place is not the thread's: resuming there would work on it.
        if ((yield* linkedGitDir(checkout)) !== null) return;
        return yield* new TaskFolderCheckoutBlockedError({
          worktreePath: checkout.worktreePath,
          folder: isWithinRoot(path, checkout.worktreePath, taskFolder.projectPath)
            ? path.relative(taskFolder.projectPath, checkout.worktreePath)
            : checkout.worktreePath,
        });
      }
      // A parent it cannot make fails `recreate` too, which reports the checkout it was for.
      yield* fileSystem
        .makeDirectory(path.dirname(checkout.worktreePath), { recursive: true })
        .pipe(Effect.ignore);
      yield* recreate(checkout);
    });
    if (taskFolder.projectIsWorktree) {
      yield* recreateMissing({
        worktreePath: taskFolder.projectPath,
        repositoryPath: taskFolder.projectRoot,
      });
    } else if (!(yield* exists(taskFolder.projectPath))) {
      const project = yield* readProject("create", taskFolder.projectId);
      const tracked = yield* Effect.filter(
        (yield* trackedFolders(project)).map((folder) => path.resolve(folder.path)),
        isRepository,
      );
      // A recorded repository the project no longer tracks still gets its worktree, never a link.
      yield* linkFolder(taskFolder.projectRoot, taskFolder.projectPath, [
        ...tracked,
        ...repositories.map((repository) => repository.repositoryPath),
      ]).pipe(Effect.mapError(restoreFailed));
    }
    // Only a layout command can have changed the worktrees found linked above.
    const unchecked =
      layout === null
        ? repositories.filter((repository) => unlinked.includes(repository))
        : repositories;
    for (const repository of unchecked.toSorted(
      (left, right) => depth(left.worktreePath) - depth(right.worktreePath),
    )) {
      yield* recreateMissing(repository);
    }
  });

  const layoutCommands: TaskFolders["Service"]["layoutCommands"] = Effect.fn(
    "TaskFolders.layoutCommands",
  )(function* (projectId) {
    const project = yield* readProject("read", projectId);
    const layout = yield* worktreeLayout(path.resolve(project.workspaceRoot));
    const declared = (["create", "remove"] as const).flatMap((kind) => {
      const command = layout?.[kind];
      return command === undefined ? [] : [{ kind, command }];
    });
    return {
      commands: yield* Effect.forEach(declared, ({ kind, command }) =>
        approvals
          .isApproved({ projectId, kind, command })
          .pipe(Effect.map((approved) => ({ kind, command, approved }))),
      ),
    };
  });

  return TaskFolders.of({
    plan,
    create,
    createForProjectFolder,
    addRepository,
    find: store.findContaining,
    remove,
    removeWorktree,
    worktreeThreadIds,
    checkUnused: checkBindings,
    renameBranch,
    restore,
    layoutCommands,
  });
});

export const layer = Layer.effect(TaskFolders, make);
