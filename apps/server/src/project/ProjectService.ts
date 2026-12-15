import {
  CommandId,
  type OrchestrationProjectShell,
  PROJECT_TRACKED_FOLDERS_MAX,
  ProjectId,
  type Project,
  type ProjectCreatePayload,
  type ProjectTrackedFolder,
  type ProjectUpdatePayload,
  type ProjectSnapshot,
  type ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { normalizeRepositorySubdirectory } from "@t3tools/shared/cloneUrl";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import { isWslSharePath, normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { withCommandMetrics } from "../observability/Metrics.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import {
  decodeProjectCommandRejection,
  encodeProjectCommandRejection,
  planProjectCommand,
  type ProjectCommand,
} from "../orchestration-v2/ProjectCommands.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import { planThreadDeletion } from "../orchestration-v2/ThreadDeletion.ts";
import * as ServerSettings from "../serverSettings.ts";
import { deletedProjectOverridePatch } from "../provider/ProjectSettingsOverrideSweep.ts";
import { makeIsManagedWorktreePath } from "../worktreesDirectory.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectEnrichmentService from "./ProjectEnrichmentService.ts";
import { makeIsWorktreeContainer } from "./worktreeContainer.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import {
  discoverFolders,
  mergeProjectFolders,
  projectFolders,
  sameProjectFolders,
} from "../workspace/WorkspaceFolders.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";

export interface ProjectCreateInput extends ProjectCreatePayload {
  readonly commandId: CommandId;
  readonly projectId: ProjectId;
}

export interface ProjectUpdateInput extends ProjectUpdatePayload {
  readonly expectedMissingWorkspaceRoot?: string;
  /**
   * Moves the project only from this folder, checked under its lock: one moved elsewhere since
   * keeps its folder, and the update fails. One already at the new folder stays there.
   */
  readonly expectedWorkspaceRoot?: string;
  readonly commandId: CommandId;
  readonly projectId: ProjectId;
  /** Added to, and removed by path from, the list the project has when the update commits. */
  readonly trackFolders?: ReadonlyArray<ProjectTrackedFolder> | undefined;
  readonly untrackFolders?: ReadonlyArray<string> | undefined;
}

export interface ProjectBootstrapInput extends ProjectCreateInput {}

export interface ProjectDeleteInput {
  readonly commandId: CommandId;
  readonly projectId: ProjectId;
  readonly force?: boolean;
  /**
   * Deletes only while the project is still at this clone's checkout or the subdirectory it
   * was cloned for, checked under the project's lock: one moved since is no longer the clone's.
   */
  readonly onlyAtClone?: {
    readonly repositoryRoot: string;
    readonly subdirectory: string | null;
  };
}

export class ProjectNotFoundError extends Schema.TaggedError<ProjectNotFoundError>()(
  "ProjectNotFoundError",
  { projectId: ProjectId },
) {
  override get message(): string {
    return `Project ${this.projectId} was not found.`;
  }
}

export class ProjectConflictError extends Schema.TaggedError<ProjectConflictError>()(
  "ProjectConflictError",
  {
    projectId: ProjectId,
    workspaceRoot: Schema.String,
    conflictingProjectId: ProjectId,
  },
) {
  override get message(): string {
    return `Workspace ${this.workspaceRoot} already belongs to project ${this.conflictingProjectId}.`;
  }
}

export class ProjectNotEmptyError extends Schema.TaggedError<ProjectNotEmptyError>()(
  "ProjectNotEmptyError",
  { projectId: ProjectId },
) {
  override get message(): string {
    return `Project ${this.projectId} is not empty.`;
  }
}

/** A change the project's rules refuse, such as an invalid script ID: the caller's input is wrong, nothing failed. */
export class ProjectInvalidError extends Schema.TaggedError<ProjectInvalidError>()(
  "ProjectInvalidError",
  { projectId: ProjectId, detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

export class ProjectOperationError extends Schema.TaggedError<ProjectOperationError>()(
  "ProjectOperationError",
  {
    operation: Schema.Literals([
      "normalize-workspace",
      "read-project",
      "list-projects",
      "list-threads",
      "delete-thread",
      "dispatch-project-command",
    ]),
    projectId: Schema.optional(ProjectId),
    workspaceRoot: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Project operation '${this.operation}' failed${this.projectId === undefined ? "" : ` for ${this.projectId}`}.`;
  }
}

export type ProjectServiceError =
  | ProjectNotFoundError
  | ProjectConflictError
  | ProjectNotEmptyError
  | ProjectInvalidError
  | ProjectOperationError;

export class ProjectService extends Context.Service<
  ProjectService,
  {
    readonly create: (input: ProjectCreateInput) => Effect.Effect<Project, ProjectServiceError>;
    readonly bootstrap: (
      input: ProjectBootstrapInput,
    ) => Effect.Effect<
      { readonly project: Project; readonly created: boolean },
      ProjectServiceError
    >;
    readonly update: (input: ProjectUpdateInput) => Effect.Effect<Project, ProjectServiceError>;
    /**
     * Settles a freshly cloned project on its folder: `subdirectory` when the checkout has it
     * inside itself, the checkout itself otherwise. `strict` refuses a missing subdirectory.
     */
    readonly finishClone: (input: {
      readonly projectId: ProjectId;
      readonly workspaceRoot: string;
      readonly subdirectory: string | null;
      readonly strict?: boolean;
    }) => Effect.Effect<Project, ProjectServiceError>;

    readonly delete: (input: ProjectDeleteInput) => Effect.Effect<Project, ProjectServiceError>;
    readonly getById: (
      projectId: ProjectId,
      options?: { readonly includeDeleted?: boolean },
    ) => Effect.Effect<Option.Option<Project>, ProjectOperationError>;
    readonly getByWorkspaceRoot: (
      workspaceRoot: string,
      options?: { readonly includeDeleted?: boolean },
    ) => Effect.Effect<Option.Option<Project>, ProjectOperationError>;
    /**
     * Where to scan `cwd`'s workspace inventory. A thread's removed managed worktree scans its
     * project, which turn start recreates the worktree from; anything else, or a failure, is `cwd`.
     */
    readonly workspaceScanDirectory: (cwd: string) => Effect.Effect<string>;
    readonly snapshot: Effect.Effect<ProjectSnapshot, ProjectOperationError>;
    /**
     * A page of active projects in creation order, each with its repository
     * identity resolved, so a caller can match projects by repository.
     */
    readonly listPage: (input: {
      readonly cursor: number;
      readonly limit: number;
    }) => Effect.Effect<
      { readonly projects: ReadonlyArray<Project>; readonly nextCursor: number | null },
      ProjectOperationError
    >;
    readonly getShell: (
      projectId: ProjectId,
    ) => Effect.Effect<Option.Option<OrchestrationProjectShell>, ProjectOperationError>;
    readonly listShells: (options?: {
      readonly projectIds?: ReadonlyArray<ProjectId>;
    }) => Effect.Effect<ReadonlyArray<OrchestrationProjectShell>, ProjectOperationError>;
    /** Monotonic counter bumped whenever projects or their workspace/tracked folders change. */
    readonly topologyRevision: Effect.Effect<number>;
  }
>()("t3/project/ProjectService") {}

const FOLDER_SYNC_INTERVAL_MS = 30_000;

/** The folder `subdirectory` names in a checkout at `root`: null for the root or an unsafe path. */
function cloneSubdirectoryPath(path: Path.Path, root: string, subdirectory: string | null) {
  const normalized = subdirectory === null ? null : normalizeRepositorySubdirectory(subdirectory);
  if (normalized === null || normalized === "") return null;
  return path.join(root, ...normalized.split("/"));
}

/**
 * The directory `subdirectory` names inside the checkout at `root`, or null when it has none.
 * Resolved, so a symlink in the checkout cannot point outside it.
 */
export const checkoutSubdirectory = Effect.fn("ProjectService.checkoutSubdirectory")(function* (
  root: string,
  subdirectory: string | null,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = cloneSubdirectoryPath(path, root, subdirectory);
  if (folder === null) return null;
  const realRoot = yield* fileSystem.realPath(root).pipe(Effect.orElseSucceed(() => root));
  const inside = yield* fileSystem.realPath(folder).pipe(
    Effect.flatMap((real) =>
      real !== realRoot && isWithinRoot(path, real, realRoot)
        ? fileSystem.stat(real).pipe(Effect.map((stat) => stat.type === "Directory"))
        : Effect.succeed(false),
    ),
    Effect.orElseSucceed(() => false),
  );
  return inside ? folder : null;
});

export const make = Effect.gen(function* () {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const projectEnrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  const threadProjections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const legacyImporter = yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter;
  const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const random = yield* SecureRandom.SecureRandom;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const isManagedWorktreePath = yield* makeIsManagedWorktreePath;
  const isWorktreeContainer = yield* makeIsWorktreeContainer.pipe(
    Effect.provide(ProcessRunner.layer),
  );
  const scope = yield* Effect.scope;
  const projectLocks = yield* KeyedLock.make<ProjectId>();
  const workspaceLocks = yield* KeyedLock.make<string>();
  let topologyRevision = 0;

  const toProject = (
    row: ProjectStore.ProjectRow,
    enrichment: ProjectEnrichmentService.ProjectEnrichment | null,
  ): Project => ({
    id: row.projectId,
    title: row.title,
    workspaceRoot: row.workspaceRoot,
    repositoryIdentity: enrichment?.repositoryIdentity ?? null,
    faviconPath: row.faviconPath ?? enrichment?.faviconPath ?? null,
    defaultModelSelection: row.defaultModelSelection,
    defaultThreadEnvMode: row.defaultThreadEnvMode,
    autoPull: row.autoPull,
    projectIcon: row.projectIcon,
    scripts: row.scripts,
    trackedFolders: row.trackedFolders,
    pinnedAt: row.pinnedAt,
    archivedAt: row.archivedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    deletedAt: row.deletedAt,
  });

  // Clients read `trackedFolders` off the project, so the stored list is brought back in step
  // with the disk when a project is read, at most this often. Server work reads the disk itself.
  const folderSyncDue = new Map<ProjectId, number>();
  const scanningRoots = new Set<string>();
  // Listing forks one sync per project: unbounded, a large catalog starves every other request.
  const folderScans = yield* Semaphore.make(1);
  const syncFolders = Effect.fn("ProjectService.syncFolders")(function* (
    row: ProjectStore.ProjectRow,
  ) {
    const now = yield* Clock.currentTimeMillis;
    // A pending filesystem read can outlive the refresh interval and still hold a libuv worker.
    if ((folderSyncDue.get(row.projectId) ?? 0) > now || scanningRoots.has(row.workspaceRoot))
      return;
    scanningRoots.add(row.workspaceRoot);
    folderSyncDue.set(row.projectId, now + FOLDER_SYNC_INTERVAL_MS);
    const discovered = yield* discoverFolders(row.workspaceRoot).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      folderScans.withPermits(1),
      Effect.ensuring(Effect.sync(() => scanningRoots.delete(row.workspaceRoot))),
    );
    if (sameProjectFolders(mergeProjectFolders(discovered, row.trackedFolders), row.trackedFolders))
      return;
    const command = {
      type: "project.meta.update",
      commandId: CommandId.make(`project-folders:${row.projectId}:${now}`),
      projectId: row.projectId,
    } as const;
    // `row` was read before the scan: an update since then may have added or removed a folder.
    yield* commit(command, (current) => {
      if (current?.deletedAt !== null || current.workspaceRoot !== row.workspaceRoot)
        return Effect.succeed(null);
      const trackedFolders = mergeProjectFolders(discovered, current.trackedFolders);
      return Effect.succeed(
        sameProjectFolders(trackedFolders, current.trackedFolders)
          ? null
          : { ...command, trackedFolders },
      );
    });
  });

  const hydrate = Effect.fn("ProjectService.hydrate")(function* (row: ProjectStore.ProjectRow) {
    if (row.deletedAt === null) {
      yield* syncFolders(row).pipe(Effect.ignoreCause({ log: true }), Effect.forkIn(scope));
    }
    const enrichment =
      row.deletedAt === null
        ? yield* projectEnrichment.getAvailable(row.workspaceRoot)
        : yield* projectEnrichment.peek(row.workspaceRoot);
    return toProject(row, enrichment);
  });

  const readRow = (projectId: ProjectId, options?: { readonly includeDeleted?: boolean }) =>
    projects
      .get(projectId, options)
      .pipe(
        Effect.mapError(
          (cause) => new ProjectOperationError({ operation: "read-project", projectId, cause }),
        ),
      );

  const normalizeWorkspaceRoot = (input: {
    readonly projectId?: ProjectId;
    readonly workspaceRoot: string;
    readonly createIfMissing?: boolean;
  }) =>
    workspacePaths
      // Project roots are stored trimmed (TrimmedNonEmptyString), so lookups and creates must match.
      .normalizeWorkspaceRoot(input.workspaceRoot.trim(), {
        createIfMissing: input.createIfMissing ?? false,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ProjectOperationError({
              operation: "normalize-workspace",
              ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
              workspaceRoot: input.workspaceRoot,
              cause,
            }),
        ),
      );

  const rejectWorktreeContainer = Effect.fn("ProjectService.rejectWorktreeContainer")(function* (
    projectId: ProjectId,
    workspaceRoot: string,
  ) {
    if (!(yield* isWorktreeContainer(workspaceRoot))) return;
    return yield* new ProjectInvalidError({
      projectId,
      detail: `${workspaceRoot} holds a repository's worktrees but is not a checkout itself. Add one of its worktrees as the project instead.`,
    });
  });
  // A folder may be missing from disk: it shows as missing until it is restored or removed.
  const withDiscovered = (workspaceRoot: string, added: ReadonlyArray<ProjectTrackedFolder>) =>
    projectFolders({ workspaceRoot, trackedFolders: added }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

  const normalizeTrackedFolders = Effect.fn("ProjectService.normalizeTrackedFolders")(function* (
    projectId: ProjectId,
    workspaceRoot: string,
    folders: ReadonlyArray<ProjectTrackedFolder>,
    known: ReadonlyArray<ProjectTrackedFolder> = [],
  ) {
    const invalid = (detail: string) => Effect.fail(new ProjectInvalidError({ projectId, detail }));
    const realPath = (target: string) =>
      fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => target));
    // Compared by what a symlink points at, so an alias cannot pass for another folder.
    const realRoot = yield* realPath(workspaceRoot);
    const normalized: Array<ProjectTrackedFolder> = [];
    const seen = new Set<string>();
    // The server finds the repositories inside the project folder itself; callers add the rest.
    for (const folder of folders.filter((entry) => entry.discovered !== true)) {
      if (!path.isAbsolute(folder.path)) {
        return yield* invalid(`Tracked folder '${folder.path}' must be an absolute path.`);
      }
      const folderPath = path.resolve(folder.path);
      const real = yield* realPath(folderPath);
      if (isWithinRoot(path, workspaceRoot, folderPath) || isWithinRoot(path, realRoot, real)) {
        return yield* invalid(
          folderPath === workspaceRoot || real === realRoot
            ? "The project's own folder is always part of it; track other folders."
            : `Tracked folder '${folderPath}' contains the project's own folder.`,
        );
      }
      if (seen.has(real)) {
        return yield* invalid(`Tracked folder '${folderPath}' is listed twice.`);
      }
      seen.add(real);
      normalized.push({ path: folderPath, name: folder.name });
    }
    if (normalized.length > PROJECT_TRACKED_FOLDERS_MAX) {
      return yield* invalid(
        `A project tracks at most ${PROJECT_TRACKED_FOLDERS_MAX} added folders; ${normalized.length} were given.`,
      );
    }
    // Only a folder being added has to be there: one already tracked may have gone missing since.
    return yield* Effect.forEach(
      normalized.filter((folder) => !known.some((existing) => existing.path === folder.path)),
      (folder) =>
        fileSystem.stat(folder.path).pipe(
          Effect.map((info) => info.type === "Directory"),
          Effect.orElseSucceed(() => false),
          Effect.flatMap((isFolder) =>
            isFolder ? Effect.void : invalid(`'${folder.path}' is not a folder on this machine.`),
          ),
        ),
      { discard: true },
    ).pipe(Effect.andThen(withDiscovered(workspaceRoot, normalized)));
  });

  // Git for Windows can't trust an index written inside the distro and rereads every file across the
  // share, so git status can hit its timeout. Checked before normalizing, which already stats the share.
  const rejectWslSharePath = Effect.fn("ProjectService.rejectWslSharePath")(function* (
    projectId: ProjectId,
    workspaceRoot: string,
  ) {
    if (!isWslSharePath(workspaceRoot) || !(yield* HostProcess.isWindows)) return;
    return yield* new ProjectInvalidError({
      projectId,
      detail: `${workspaceRoot.trim()} is inside WSL. Add it to the WSL backend instead of the Windows one.`,
    });
  });

  const commit = Effect.fn("ProjectService.commit")(function* (
    initial: ProjectCommand,
    // Decides the command from the row as it is under the project's lock; null commits nothing.
    // It must keep the command's type and workspace root, which pick the locks.
    refine?: (
      current: ProjectStore.ProjectRow | undefined,
    ) => Effect.Effect<ProjectCommand | null, ProjectServiceError>,
    // Runs under the same lock just before the command first commits; a failure commits nothing,
    // so a retry runs it again, while a retry of a committed command skips it.
    beforeCommit?: Effect.Effect<void, ProjectOperationError>,
  ) {
    const { projectId } = initial;
    const dispatchError = (cause: unknown) =>
      new ProjectOperationError({ operation: "dispatch-project-command", projectId, cause });
    const workspaceRoot = initial.type === "project.delete" ? undefined : initial.workspaceRoot;
    const planAndCommit = Effect.gen(function* () {
      const project = Option.getOrUndefined(yield* readRow(projectId, { includeDeleted: true }));
      let command = initial;
      if (refine !== undefined) {
        const refined = yield* Effect.exit(refine(project));
        if (Exit.isFailure(refined)) return { refused: refined.cause };
        if (refined.value === null) return null;
        command = refined.value;
      }
      const workspaceOwner =
        workspaceRoot === undefined
          ? undefined
          : Option.getOrUndefined(
              yield* projects
                .findActiveByWorkspaceRoot(workspaceRoot)
                .pipe(Effect.mapError(dispatchError)),
            );
      const now = yield* DateTime.now;
      const eventId = yield* idAllocator.allocate
        .event({ commandId: command.commandId })
        .pipe(Effect.mapError(dispatchError));
      const planned = planProjectCommand({
        command,
        state: { project, workspaceOwner },
        eventId,
        now,
      });
      if (Result.isSuccess(planned)) {
        const { receipt } = yield* Effect.uninterruptible(
          Effect.gen(function* () {
            const committedCommand = yield* eventSink.commitProjectCommand({
              commandId: command.commandId,
              projectId,
              commandType: command.type,
              acceptedAt: now,
              event: planned.success,
              ...(beforeCommit === undefined ? {} : { beforeCommit }),
            });
            if (
              committedCommand.committed &&
              (planned.success.type === "project.created" ||
                planned.success.type === "project.deleted" ||
                planned.success.payload.workspaceRoot !== undefined ||
                planned.success.payload.trackedFolders !== undefined)
            ) {
              topologyRevision += 1;
            }
            return committedCommand;
          }),
        );
        return { receipt };
      }
      const receipt = yield* eventSink.commitRejectedProjectCommand({
        commandId: command.commandId,
        projectId,
        commandType: command.type,
        rejectedAt: now,
        error: encodeProjectCommandRejection(planned.failure),
      });
      return { receipt };
    });
    // Threads commit without the project's lock, so a deletion plans in its own write
    // transaction: no thread lands between its refine finding the project empty and the commit.
    const planned =
      initial.type === "project.delete"
        ? eventSink.withProviderBatch(planAndCommit)
        : planAndCommit;
    const outcome = yield* projectLocks
      .withLock(
        projectId,
        workspaceRoot === undefined
          ? planned
          : workspaceLocks.withLock(normalizeProjectPathForComparison(workspaceRoot), planned),
      )
      .pipe(Effect.mapError(dispatchError));
    if (outcome === null) return;
    if ("refused" in outcome) return yield* Effect.failCause(outcome.refused);
    const { receipt } = outcome;
    if (receipt.projectId !== projectId || receipt.commandType !== initial.type) {
      return yield* dispatchError(
        `Command ${initial.commandId} was already used by ${receipt.commandType} for ${receipt.projectId}.`,
      );
    }
    // Retries re-plan against their own effects; the first receipt determines the outcome.
    if (receipt.status === "accepted") return;
    const rejection = Option.getOrUndefined(decodeProjectCommandRejection(receipt.error));
    switch (rejection?._tag) {
      case "ProjectWorkspaceConflictError":
        return yield* new ProjectConflictError({
          projectId,
          workspaceRoot: rejection.workspaceRoot,
          conflictingProjectId: rejection.conflictingProjectId,
        });
      case "ProjectCommandMissingProjectError":
        return yield* new ProjectNotFoundError({ projectId });
      case "ProjectCommandInvariantError":
        return yield* new ProjectInvalidError({ projectId, detail: rejection.detail });
      default:
        return yield* dispatchError(
          rejection ?? receipt.error ?? "The command was previously rejected.",
        );
    }
  }, withCommandMetrics);

  const readCommitted = Effect.fn("ProjectService.readCommitted")(function* (projectId: ProjectId) {
    const row = yield* readRow(projectId, { includeDeleted: true });
    if (Option.isNone(row)) {
      return yield* new ProjectOperationError({
        operation: "read-project",
        projectId,
        cause: "The accepted project command did not produce a project row.",
      });
    }
    return yield* hydrate(row.value);
  });

  const getById: ProjectService["Service"]["getById"] = Effect.fn("ProjectService.getById")(
    function* (projectId, options) {
      const row = yield* readRow(projectId, options);
      return Option.isNone(row) ? Option.none() : Option.some(yield* hydrate(row.value));
    },
  );

  const workspaceScanDirectory = Effect.fn("ProjectService.workspaceScanDirectory")(
    function* (cwd: string) {
      if (yield* fileSystem.exists(cwd).pipe(Effect.orElseSucceed(() => true))) return cwd;
      if (!(yield* isManagedWorktreePath(cwd))) return cwd;
      const snapshot = yield* Effect.flatten(
        threadProjections.readShellSnapshot({ worktreePath: cwd }),
      );
      const thread = [...snapshot.threads, ...snapshot.archivedThreads].find(
        (candidate) => candidate.branch !== null,
      );
      if (thread === undefined) return cwd;
      return Option.getOrUndefined(yield* readRow(thread.projectId))?.workspaceRoot ?? cwd;
    },
    (effect, cwd) => Effect.orElseSucceed(effect, () => cwd),
  );

  const getByWorkspaceRoot: ProjectService["Service"]["getByWorkspaceRoot"] = Effect.fn(
    "ProjectService.getByWorkspaceRoot",
  )(function* (workspaceRoot, options) {
    const normalized = yield* normalizeWorkspaceRoot({ workspaceRoot });
    const row = yield* (
      options?.includeDeleted === true
        ? projects
            .list({ includeDeleted: true })
            .pipe(
              Effect.map((rows) =>
                Option.fromUndefinedOr(
                  rows.find((row) => row.workspaceRoot === normalized) ??
                    rows.find(
                      (row) =>
                        normalizeProjectPathForComparison(row.workspaceRoot) ===
                        normalizeProjectPathForComparison(normalized),
                    ),
                ),
              ),
            )
        : projects.findActiveByWorkspaceRoot(normalized)
    ).pipe(
      Effect.mapError((cause) => new ProjectOperationError({ operation: "list-projects", cause })),
    );
    return Option.isNone(row) ? Option.none() : Option.some(yield* hydrate(row.value));
  });

  // Once project settings are folded, project defaults resolve from Settings only, where the app's editor saves them.
  const saveProjectSettings = (
    projectId: ProjectId,
    input: Pick<
      ProjectUpdateInput,
      "scripts" | "defaultModelSelection" | "defaultThreadEnvMode" | "autoPull"
    >,
  ) =>
    input.scripts === undefined &&
    input.defaultModelSelection === undefined &&
    input.defaultThreadEnvMode === undefined &&
    input.autoPull === undefined
      ? Effect.void
      : serverSettings.getSettings.pipe(
          // A patch replaces the project's whole entry, so its other overrides are carried over.
          Effect.flatMap(({ projectSettingsOverrides }) => {
            const entry = {
              ...projectSettingsOverrides[projectId],
              ...(input.scripts === undefined ? {} : { defaultProjectScripts: input.scripts }),
              ...(input.defaultModelSelection == null
                ? {}
                : { defaultModelSelection: input.defaultModelSelection }),
              ...(input.defaultThreadEnvMode == null
                ? {}
                : { defaultThreadEnvMode: input.defaultThreadEnvMode }),
              ...(input.autoPull === undefined ? {} : { defaultAutoPull: input.autoPull }),
            };
            // A cleared project default inherits the machine's setting again.
            if (input.defaultModelSelection === null) delete entry.defaultModelSelection;
            if (input.defaultThreadEnvMode === null) delete entry.defaultThreadEnvMode;
            return serverSettings.updateSettings({
              projectSettingsOverrides: { [projectId]: entry },
            });
          }),
          Effect.asVoid,
          Effect.mapError(
            (cause) =>
              new ProjectOperationError({
                operation: "dispatch-project-command",
                projectId,
                cause,
              }),
          ),
        );

  const create: ProjectService["Service"]["create"] = Effect.fn("ProjectService.create")(
    function* (input) {
      yield* rejectWslSharePath(input.projectId, input.workspaceRoot);
      const workspaceRoot = yield* normalizeWorkspaceRoot({
        projectId: input.projectId,
        workspaceRoot: input.workspaceRoot,
        createIfMissing: input.createWorkspaceRootIfMissing ?? false,
      });
      yield* rejectWorktreeContainer(input.projectId, workspaceRoot);
      const trackedFolders = yield* normalizeTrackedFolders(
        input.projectId,
        workspaceRoot,
        input.trackedFolders ?? [],
      );
      yield* commit(
        {
          type: "project.create",
          commandId: input.commandId,
          projectId: input.projectId,
          title: input.title,
          workspaceRoot,
          ...(input.defaultModelSelection === undefined
            ? {}
            : { defaultModelSelection: input.defaultModelSelection }),
          ...(input.scripts === undefined ? {} : { scripts: input.scripts }),
          trackedFolders,
        },
        undefined,
        saveProjectSettings(input.projectId, {
          scripts: input.scripts,
          defaultModelSelection: input.defaultModelSelection,
        }),
      );
      yield* projectEnrichment.invalidate([workspaceRoot]);
      return yield* readCommitted(input.projectId);
    },
  );

  const update: ProjectService["Service"]["update"] = Effect.fn("ProjectService.update")(
    function* (input) {
      const existing = yield* readRow(input.projectId);
      if (Option.isNone(existing)) {
        return yield* new ProjectNotFoundError({ projectId: input.projectId });
      }
      const previousRoot = existing.value.workspaceRoot;
      if (input.workspaceRoot !== undefined && input.workspaceRoot !== previousRoot) {
        yield* rejectWslSharePath(input.projectId, input.workspaceRoot);
      }
      const workspaceRoot =
        input.workspaceRoot === undefined
          ? previousRoot
          : yield* normalizeWorkspaceRoot({
              projectId: input.projectId,
              workspaceRoot: input.workspaceRoot,
            });
      if (workspaceRoot !== previousRoot) {
        yield* rejectWorktreeContainer(input.projectId, workspaceRoot);
      }
      const command = {
        type: "project.meta.update",
        commandId: input.commandId,
        projectId: input.projectId,
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(workspaceRoot === previousRoot ? {} : { workspaceRoot }),
        ...(input.defaultModelSelection === undefined
          ? {}
          : { defaultModelSelection: input.defaultModelSelection }),
        ...(input.autoPull === undefined ? {} : { autoPull: input.autoPull }),
        ...(input.projectIcon === undefined ? {} : { projectIcon: input.projectIcon }),
        ...(input.faviconPath === undefined ? {} : { faviconPath: input.faviconPath }),
        ...(input.defaultThreadEnvMode === undefined
          ? {}
          : { defaultThreadEnvMode: input.defaultThreadEnvMode }),
        ...(input.scripts === undefined ? {} : { scripts: input.scripts }),
        ...(input.pinned === undefined ? {} : { pinned: input.pinned }),
        ...(input.archived === undefined ? {} : { archived: input.archived }),
      } as const;
      // Checked against the row under the lock: an update that ran meanwhile may have moved the
      // project's folder or changed what it tracks.
      yield* commit(
        command,
        Effect.fnUntraced(function* (current) {
          if (current === undefined || current.deletedAt !== null) return command;
          if (input.expectedMissingWorkspaceRoot !== undefined) {
            const root = yield* fileSystem.stat(current.workspaceRoot).pipe(
              Effect.map((stat) => (stat.type === "Directory" ? "present" : "missing")),
              Effect.catch((error) =>
                Effect.succeed(error.reason._tag === "NotFound" ? "missing" : "unreadable"),
              ),
            );
            if (root === "unreadable") {
              return yield* new ProjectInvalidError({
                projectId: input.projectId,
                detail: `Could not check the project directory: ${current.workspaceRoot}`,
              });
            }
            if (
              current.workspaceRoot !== input.expectedMissingWorkspaceRoot ||
              root === "present"
            ) {
              return yield* new ProjectInvalidError({
                projectId: input.projectId,
                detail: "The project directory is available. Reopen the thread and try again.",
              });
            }
          }
          const root = command.workspaceRoot ?? current.workspaceRoot;
          if (
            input.expectedWorkspaceRoot !== undefined &&
            ![input.expectedWorkspaceRoot, workspaceRoot].some(
              (folder) =>
                normalizeProjectPathForComparison(folder) ===
                normalizeProjectPathForComparison(current.workspaceRoot),
            )
          ) {
            return yield* new ProjectInvalidError({
              projectId: input.projectId,
              detail: `The project moved to ${current.workspaceRoot}, so it stays there.`,
            });
          }
          // Moving the project's folder re-checks the folders it keeps tracking.
          const untracked = new Set(
            (input.untrackFolders ?? []).map((entry) => path.resolve(entry)),
          );
          const tracking = input.trackFolders ?? [];
          if (
            input.trackedFolders === undefined &&
            untracked.size === 0 &&
            tracking.length === 0 &&
            root === current.workspaceRoot
          )
            return command;
          const listed: ReadonlyArray<ProjectTrackedFolder> =
            input.trackedFolders ?? current.trackedFolders;
          const kept = listed.filter(
            (folder) => folder.discovered !== true && !untracked.has(path.resolve(folder.path)),
          );
          const trackedFolders = yield* normalizeTrackedFolders(
            input.projectId,
            root,
            [
              ...kept,
              ...tracking.filter(
                (folder) =>
                  !kept.some((entry) => path.resolve(entry.path) === path.resolve(folder.path)),
              ),
            ],
            current.trackedFolders,
          );
          return { ...command, trackedFolders };
        }),
        saveProjectSettings(input.projectId, input),
      );
      if (workspaceRoot !== previousRoot || input.faviconPath !== undefined) {
        yield* projectEnrichment.invalidate([previousRoot, workspaceRoot]);
      }
      return yield* readCommitted(input.projectId);
    },
  );

  const finishClone: ProjectService["Service"]["finishClone"] = Effect.fn(
    "ProjectService.finishClone",
  )(function* (input) {
    const nested = yield* checkoutSubdirectory(input.workspaceRoot, input.subdirectory).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    if (input.strict === true && input.subdirectory !== null && nested === null) {
      return yield* new ProjectInvalidError({
        projectId: input.projectId,
        detail: `The cloned repository has no folder ${input.subdirectory}.`,
      });
    }
    const workspaceRoot = nested ?? input.workspaceRoot;
    yield* projectEnrichment.refreshRepositoryIdentity(workspaceRoot);
    const project = yield* update({
      // Fresh each time: a retry after a conflict cleared must not replay its rejection.
      commandId: CommandId.make(`project-clone-done:${input.projectId}:${yield* random.uuidV4()}`),
      projectId: input.projectId,
      workspaceRoot,
      // The project opened at the empty checkout; one the user moved since stays where they put it.
      expectedWorkspaceRoot: input.workspaceRoot,
    });
    // The folder was empty when the project was created, so the cached
    // enrichment says "no repository" and clients cannot group it yet.
    yield* projectEnrichment.invalidate([workspaceRoot]);
    yield* projectEnrichment.request(workspaceRoot);
    return project;
  });

  const bootstrap: ProjectService["Service"]["bootstrap"] = Effect.fn("ProjectService.bootstrap")(
    function* (input) {
      const existing = yield* getByWorkspaceRoot(input.workspaceRoot);
      if (Option.isSome(existing)) return { project: existing.value, created: false };
      return { project: yield* create(input), created: true };
    },
  );

  const deleteChildThread = Effect.fn("ProjectService.deleteChildThread")(function* (
    input: ProjectDeleteInput,
    threadId: ThreadId,
  ) {
    yield* legacyImporter.ensureTranscript(threadId);
    const projection = yield* threadProjections.getThreadRecords(
      threadId,
      ["runs", "attempts", "nodes", "runtimeRequests", "subagents", "providerSessions"],
      // The plan cancels only active runs' work, so finished runs' history stays unread.
      { recentCommandRuns: { keepRunIds: [] }, runtimeRequestStatuses: ["pending"] },
    );
    if (projection.thread.deletedAt !== null || projection.thread.projectId !== input.projectId) {
      return;
    }
    const command = {
      type: "thread.delete" as const,
      commandId: CommandId.make(`${input.commandId}:delete-thread:${threadId}`),
      threadId,
    };
    const now = yield* DateTime.now;
    const plan = yield* planThreadDeletion({
      command,
      projection,
      attachmentIds: yield* threadProjections.getThreadAttachmentIds(threadId),
      now,
      idAllocator,
    });
    const committed = yield* eventSink.commitCommand({
      commandId: command.commandId,
      commandType: command.type,
      threadId,
      acceptedAt: now,
      events: plan.events,
      effects: plan.effects,
    });
    if (
      committed.receipt.threadId !== command.threadId ||
      committed.receipt.commandType !== command.type
    ) {
      return yield* Effect.fail("The thread deletion command ID belongs to a different command.");
    }
    if (committed.receipt.status === "rejected") {
      return yield* Effect.fail(
        committed.receipt.error ?? "Thread deletion was previously rejected.",
      );
    }
  });

  const listProjectThreads = (projectId: ProjectId) =>
    threadProjections.getShellSnapshot({ projectId }).pipe(
      Effect.map((snapshot) => [...snapshot.threads, ...snapshot.archivedThreads]),
      Effect.mapError(
        (cause) => new ProjectOperationError({ operation: "list-threads", projectId, cause }),
      ),
    );

  const deleteChildThreads = Effect.fn("ProjectService.deleteChildThreads")(function* (
    input: ProjectDeleteInput,
  ) {
    const { projectId } = input;
    // Newest first: a source deleted while its fork lives keeps the pages that fork shows.
    const projectThreads = (yield* listProjectThreads(projectId)).sort(
      (a, b) => DateTime.toEpochMillis(b.createdAt) - DateTime.toEpochMillis(a.createdAt),
    );
    if (projectThreads.length > 0 && input.force !== true) {
      return yield* new ProjectNotEmptyError({ projectId });
    }
    // Delete children durably before the project so a failed cascade can be retried.
    yield* Effect.forEach(
      projectThreads,
      (thread) =>
        threadCommands
          .withDeletionLock(threadCommands.withLock(thread.id, deleteChildThread(input, thread.id)))
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProjectOperationError({ operation: "delete-thread", projectId, cause }),
            ),
          ),
      { concurrency: 1, discard: true },
    );
  });

  // Best-effort cleanup releases disabled instances kept alive by overrides; crashes have no replay to revisit deletion.
  const clearProjectSettingsOverrides = (projectId: ProjectId) =>
    serverSettings.getSettings.pipe(
      Effect.flatMap(({ projectSettingsOverrides }) =>
        serverSettings.updateSettings({
          projectSettingsOverrides: {
            [projectId]: deletedProjectOverridePatch(projectSettingsOverrides[projectId]),
          },
        }),
      ),
      Effect.asVoid,
      Effect.catchCause((cause) =>
        Effect.logWarning(
          `Failed to clear settings overrides for deleted project ${projectId}.`,
          cause,
        ),
      ),
    );

  const deleteProject: ProjectService["Service"]["delete"] = Effect.fn("ProjectService.delete")(
    function* (input) {
      const { projectId } = input;
      // Read deleted rows so retries replay receipts and other command ids fail as not found.
      const existing = yield* readRow(projectId, { includeDeleted: true });
      if (Option.isNone(existing)) {
        return yield* new ProjectNotFoundError({ projectId });
      }

      const isFirstDelete = existing.value.deletedAt === null;
      const clone = input.onlyAtClone;
      const cloneFolders =
        clone === undefined
          ? []
          : [
              clone.repositoryRoot,
              cloneSubdirectoryPath(path, clone.repositoryRoot, clone.subdirectory),
            ]
              .filter((folder) => folder !== null)
              .map(normalizeProjectPathForComparison);
      const movedFromClone = (workspaceRoot: string) =>
        clone !== undefined &&
        !cloneFolders.includes(normalizeProjectPathForComparison(workspaceRoot));
      const moved = new ProjectInvalidError({
        projectId,
        detail: "The project moved from its clone's folder, so it stays.",
      });
      if (isFirstDelete && movedFromClone(existing.value.workspaceRoot)) return yield* moved;
      const command = { type: "project.delete", commandId: input.commandId, projectId } as const;
      const cascadeAndCommit = (isFirstDelete ? deleteChildThreads(input) : Effect.void).pipe(
        Effect.andThen(
          commit(
            command,
            Effect.fnUntraced(function* (current) {
              if (current === undefined || current.deletedAt !== null) return command;
              if (movedFromClone(current.workspaceRoot)) return yield* moved;
              // Checked in the deletion's transaction: a thread created since the cascade stays.
              if ((yield* listProjectThreads(projectId)).length > 0) {
                return yield* new ProjectNotEmptyError({ projectId });
              }
              return command;
            }),
          ),
        ),
      );
      // A forced delete cascades again over threads created as it ran.
      yield* input.force === true
        ? cascadeAndCommit.pipe(
            Effect.retry({ while: (error) => error._tag === "ProjectNotEmptyError", times: 2 }),
          )
        : cascadeAndCommit;
      if (isFirstDelete) {
        yield* clearProjectSettingsOverrides(projectId);
      }
      yield* projectEnrichment.invalidate([existing.value.workspaceRoot]);
      return yield* readCommitted(projectId);
    },
  );

  const enrichShell = (shell: OrchestrationProjectShell) =>
    projectEnrichment.getAvailable(shell.workspaceRoot).pipe(
      Effect.map((enrichment) => ({
        ...shell,
        repositoryIdentity: enrichment.repositoryIdentity,
      })),
    );

  const getShell: ProjectService["Service"]["getShell"] = Effect.fn("ProjectService.getShell")(
    function* (projectId) {
      const shell = yield* projects
        .getShell(projectId)
        .pipe(
          Effect.mapError(
            (cause) => new ProjectOperationError({ operation: "read-project", projectId, cause }),
          ),
        );
      return Option.isNone(shell) ? shell : Option.some(yield* enrichShell(shell.value));
    },
  );

  const listShells: ProjectService["Service"]["listShells"] = Effect.fn(
    "ProjectService.listShells",
  )(function* (options) {
    const shells = yield* projects
      .listShells(options)
      .pipe(
        Effect.mapError(
          (cause) => new ProjectOperationError({ operation: "list-projects", cause }),
        ),
      );
    return yield* Effect.forEach(shells, enrichShell, { concurrency: 16 });
  });

  const listRows = projects
    .list()
    .pipe(
      Effect.mapError((cause) => new ProjectOperationError({ operation: "list-projects", cause })),
    );

  const snapshot = Effect.gen(function* () {
    const rows = yield* listRows;
    const hydrated = yield* Effect.forEach(rows, hydrate, { concurrency: 8 });
    return {
      projects: hydrated,
      updatedAt: DateTime.formatIso(yield* DateTime.now),
    } satisfies ProjectSnapshot;
  });

  const listPage: ProjectService["Service"]["listPage"] = Effect.fn("ProjectService.listPage")(
    function* ({ cursor, limit }) {
      const rows = (yield* listRows).filter((project) => project.deletedAt === null);
      const projects = yield* Effect.forEach(
        rows.slice(cursor, cursor + limit),
        (row) =>
          hydrate(row).pipe(
            Effect.filterOrElse(
              (project) => project.repositoryIdentity !== null,
              (project) =>
                projectEnrichment
                  .readRepositoryIdentity(project.workspaceRoot)
                  .pipe(Effect.map((repositoryIdentity) => ({ ...project, repositoryIdentity }))),
            ),
          ),
        { concurrency: 8 },
      );
      return { projects, nextCursor: cursor + limit < rows.length ? cursor + limit : null };
    },
  );

  return ProjectService.of({
    create,
    bootstrap,
    update,
    finishClone,
    delete: deleteProject,
    getById,
    getByWorkspaceRoot,
    workspaceScanDirectory,
    snapshot,
    listPage,
    getShell,
    listShells,
    topologyRevision: Effect.sync(() => topologyRevision),
  });
});

export const layer = Layer.effect(ProjectService, make).pipe(
  Layer.provide(ThreadCommandExecutor.layer),
);
