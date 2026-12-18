import {
  AuthSettingsWriteScope,
  CommandId,
  isListedThreadLineage,
  ProjectScript,
  repositoryGroupingKeyOf,
  type ProjectFoldersInspectInput,
  type ProjectFoldersImportInput,
  type ProjectFolderCandidate,
  type ProjectFolderImportResult,
  type OrchestrationProjectShell,
  PROJECT_TRACKED_FOLDERS_MAX,
  ProjectId,
  type Project,
  type ProjectCreatePayload,
  type ProjectTrackedFolder,
  type ProjectUpdatePayload,
  type ProjectWorkspaceConfig,
  type ProjectWorkspaceConfigInput,
  type ProjectSnapshot,
  type ThreadId,
  type WorkspaceRootId,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { routineSpan } from "@t3tools/shared/observability";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import { isWindowsAbsolutePath } from "@t3tools/shared/path";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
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
  readonly commitDirectoryRepair?: (
    command: EventSink.ProjectCommandWrite,
  ) => Effect.Effect<EventSink.ProjectCommandWriteResult, ProjectServiceError>;
  readonly commandId: CommandId;
  readonly projectId: ProjectId;
  /** Added to, and removed by path from, the list the project has when the update commits. */
  readonly trackFolders?: ReadonlyArray<ProjectTrackedFolder> | undefined;
  readonly untrackFolders?: ReadonlyArray<string> | undefined;
}

const sameSetupScript = Schema.toEquivalence(Schema.UndefinedOr(ProjectScript));

function workspaceSetupScriptsChanged(
  previous: ProjectWorkspaceConfig | undefined,
  next: ProjectWorkspaceConfigInput | undefined,
  legacySetupScript?: ProjectScript,
): boolean {
  if (next === undefined) return false;
  if (previous === undefined) {
    return (
      next.roots.some((root) => root.setupScript !== undefined) ||
      (legacySetupScript !== undefined &&
        !next.roots.some((root) => sameSetupScript(root.setupScript, legacySetupScript)))
    );
  }
  const previousScripts = new Map<WorkspaceRootId, ProjectScript | undefined>(
    previous.roots.map((root) => [root.id, root.setupScript]),
  );
  const nextIds = new Set(next.roots.map((root) => root.id));
  for (const root of next.roots) {
    const before = previousScripts.get(root.id);
    if (!previousScripts.has(root.id)) {
      if (root.setupScript !== undefined) return true;
      continue;
    }
    if (!sameSetupScript(before, root.setupScript)) return true;
  }
  for (const [id, script] of previousScripts) {
    if (!nextIds.has(id) && script !== undefined) return true;
  }
  return false;
}

/** Caller scopes when a client updates a project; omitted by internal callers. */
export class ProjectMutationCallerScopes extends Context.Reference<ReadonlySet<string> | null>(
  "t3/project/ProjectService/ProjectMutationCallerScopes",
  { defaultValue: () => null },
) {}

export class ProjectSetupScriptAuthorizationError extends Schema.TaggedError<
  ProjectSetupScriptAuthorizationError,
  { readonly brand: unique symbol }
>()("ProjectSetupScriptAuthorizationError", { projectId: ProjectId }) {
  override get message(): string {
    return `Changing repository worktree setup scripts requires ${AuthSettingsWriteScope}.`;
  }
}

const isProjectSetupScriptAuthorizationError = Schema.is(ProjectSetupScriptAuthorizationError);

export interface ProjectBootstrapInput extends ProjectCreateInput {}

export interface ProjectDeleteInput {
  readonly commandId: CommandId;
  readonly projectId: ProjectId;
  readonly force?: boolean;
  readonly expectedThreadIds?: ReadonlyArray<ThreadId>;
  readonly snapshotSequence?: number;
}

export class ProjectNotFoundError extends Schema.TaggedError<
  ProjectNotFoundError,
  { readonly brand: unique symbol }
>()("ProjectNotFoundError", { projectId: ProjectId }) {
  override get message(): string {
    return `Project ${this.projectId} was not found.`;
  }
}

export class ProjectConflictError extends Schema.TaggedError<
  ProjectConflictError,
  { readonly brand: unique symbol }
>()("ProjectConflictError", {
  projectId: ProjectId,
  workspaceRoot: Schema.String,
  conflictingProjectId: ProjectId,
}) {
  override get message(): string {
    return `Workspace ${this.workspaceRoot} already belongs to project ${this.conflictingProjectId}.`;
  }
}

export class ProjectNotEmptyError extends Schema.TaggedError<
  ProjectNotEmptyError,
  { readonly brand: unique symbol }
>()("ProjectNotEmptyError", { projectId: ProjectId }) {
  override get message(): string {
    return `Project ${this.projectId} is not empty.`;
  }
}

export class ProjectInvalidError extends Schema.TaggedError<
  ProjectInvalidError,
  { readonly brand: unique symbol }
>()("ProjectInvalidError", { projectId: ProjectId, detail: Schema.String }) {
  override get message(): string {
    return this.detail;
  }
}

export class ProjectWorkspaceRootChangeBlockedError extends Schema.TaggedError<
  ProjectWorkspaceRootChangeBlockedError,
  { readonly brand: unique symbol }
>()("ProjectWorkspaceRootChangeBlockedError", { projectId: ProjectId }) {
  override get message(): string {
    return "Cannot change the primary repository directory while this project has legacy tasks without a pinned directory (including archived tasks). Create a new project to use a different directory.";
  }
}

export class ProjectOperationError extends Schema.TaggedError<
  ProjectOperationError,
  { readonly brand: unique symbol }
>()("ProjectOperationError", {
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
}) {
  override get message(): string {
    return `Project operation '${this.operation}' failed${this.projectId === undefined ? "" : ` for ${this.projectId}`}.`;
  }
}

export type ProjectServiceError =
  | ProjectNotFoundError
  | ProjectConflictError
  | ProjectNotEmptyError
  | ProjectInvalidError
  | ProjectWorkspaceRootChangeBlockedError
  | ProjectSetupScriptAuthorizationError
  | ProjectOperationError;

export class ProjectService extends Context.Service<
  ProjectService,
  {
    readonly create: (input: ProjectCreateInput) => Effect.Effect<Project, ProjectServiceError>;
    readonly inspectFolders: (
      input: ProjectFoldersInspectInput,
    ) => Effect.Effect<ReadonlyArray<ProjectFolderCandidate>, ProjectOperationError>;
    readonly importFolders: (
      input: ProjectFoldersImportInput,
    ) => Effect.Effect<ReadonlyArray<ProjectFolderImportResult>, ProjectOperationError>;
    readonly bootstrap: (
      input: ProjectBootstrapInput,
    ) => Effect.Effect<
      { readonly project: Project; readonly created: boolean },
      ProjectServiceError
    >;
    readonly update: (input: ProjectUpdateInput) => Effect.Effect<Project, ProjectServiceError>;
    /**
     * Settles a freshly cloned project on its folder: `subdirectory` when the checkout has it,
     * the checkout itself otherwise.
     */
    readonly finishClone: (input: {
      readonly projectId: ProjectId;
      readonly workspaceRoot: string;
      readonly subdirectory: string | null;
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
      workspaceRoot?: string,
      repositoryLookup?: "resolve" | "refresh" | "peek",
    ) => Effect.Effect<Option.Option<OrchestrationProjectShell>, ProjectOperationError>;
    readonly listShells: (options?: {
      readonly projectIds?: ReadonlyArray<ProjectId>;
      readonly enrichment?: "available" | "peek";
    }) => Effect.Effect<ReadonlyArray<OrchestrationProjectShell>, ProjectOperationError>;
    /** Monotonic counter bumped whenever projects or their workspace/tracked folders change. */
    readonly topologyRevision: Effect.Effect<number>;
  }
>()("t3/project/ProjectService") {}

const FOLDER_SYNC_INTERVAL_MS = 30_000;
// Each listing forks one sync per project: bound both its concurrency and its total runtime so a
// hung filesystem cannot pin a scan permit or block later project reads.
const FOLDER_SCAN_CONCURRENCY = 4;
const FOLDER_SYNC_TIMEOUT = Duration.seconds(10);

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
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const isManagedWorktreePath = yield* makeIsManagedWorktreePath;
  const isWorktreeContainer = yield* makeIsWorktreeContainer.pipe(
    Effect.provide(ProcessRunner.layer),
  );
  const scope = yield* Effect.scope;
  const projectLocks = yield* KeyedLock.make<ProjectId>();
  const workspaceLocks = yield* KeyedLock.make<string>();
  const importLocks = yield* KeyedLock.make<string>();
  let topologyRevision = 0;

  // Keep stored paths stable; real paths are only the identity used for duplicate checks and locks.
  const physicalRoot = Effect.fn("ProjectService.physicalRoot")((root: string) =>
    fileSystem.realPath(root).pipe(Effect.orElseSucceed(() => root)),
  );
  const findWorkspaceOwner = Effect.fn("ProjectService.findWorkspaceOwner")(function* (
    root: string,
    allowAmbiguous = false,
  ) {
    const direct = yield* projects.findActiveByWorkspaceRoot(root, {
      onAmbiguous: allowAmbiguous ? "first" : "error",
    });
    if (Option.isSome(direct)) return direct;
    const physical = yield* physicalRoot(root);
    const rows = yield* projects.list();
    const roots = yield* Effect.forEach(rows, (row) => physicalRoot(row.workspaceRoot), {
      concurrency: 8,
    });
    const matches = rows.filter((_, index) => roots[index] === physical);
    if (matches.length > 1 && !allowAmbiguous)
      return yield* new ProjectStore.ProjectStoreV2Error({
        operation: "resolve-ambiguous-workspace",
        cause: "Multiple projects use this directory. Select a project by ID.",
      });
    return Option.fromUndefinedOr(matches[0]);
  });

  const toProject = ProjectStore.projectFromRow;

  // Clients read `trackedFolders` off the project, so the stored list is brought back in step
  // with the disk when a project is read, at most this often. Server work reads the disk itself.
  const folderSyncDue = new Map<ProjectId, number>();
  const scanningRoots = new Set<string>();
  const isFolderSyncDue = (row: ProjectStore.ProjectRow, now: number) =>
    (folderSyncDue.get(row.projectId) ?? 0) <= now && !scanningRoots.has(row.workspaceRoot);
  // Listing forks one sync per project: unbounded, a large catalog starves every other request.
  const folderScans = yield* Semaphore.make(FOLDER_SCAN_CONCURRENCY);
  const syncFolders = Effect.fn("ProjectService.syncFolders", { attributes: routineSpan })(
    function* (row: ProjectStore.ProjectRow) {
      const now = yield* Clock.currentTimeMillis;
      // A pending filesystem read can outlive the refresh interval and still hold a libuv worker.
      if (!isFolderSyncDue(row, now)) return;
      scanningRoots.add(row.workspaceRoot);
      folderSyncDue.set(row.projectId, now + FOLDER_SYNC_INTERVAL_MS);
      const outcome = yield* Effect.gen(function* () {
        const discovered = yield* discoverFolders(row.workspaceRoot).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          folderScans.withPermits(1),
        );
        if (
          sameProjectFolders(
            mergeProjectFolders(discovered, row.trackedFolders),
            row.trackedFolders,
          )
        )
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
      }).pipe(
        Effect.timeoutOption(FOLDER_SYNC_TIMEOUT),
        Effect.exit,
        Effect.ensuring(Effect.sync(() => scanningRoots.delete(row.workspaceRoot))),
      );
      if (Exit.isFailure(outcome)) {
        if (Cause.hasInterruptsOnly(outcome.cause)) {
          return yield* Effect.failCause(outcome.cause);
        }
        yield* Effect.logWarning(
          "Project folder sync failed; continuing with known folders.",
          {
            projectId: row.projectId,
            workspaceRoot: row.workspaceRoot,
          },
          outcome.cause,
        );
        return;
      }
      if (Option.isNone(outcome.value)) {
        yield* Effect.logWarning("Project folder sync timed out; continuing with known folders.", {
          projectId: row.projectId,
          workspaceRoot: row.workspaceRoot,
          timeout: Duration.format(FOLDER_SYNC_TIMEOUT),
        });
      }
    },
  );

  const hydrate = Effect.fn("ProjectService.hydrate", { attributes: routineSpan })(function* (
    row: ProjectStore.ProjectRow,
  ) {
    if (row.deletedAt === null) {
      const now = yield* Clock.currentTimeMillis;
      if (isFolderSyncDue(row, now)) {
        yield* syncFolders(row).pipe(Effect.ignoreCause({ log: true }), Effect.forkIn(scope));
      }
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

  // Reject foreign absolute paths before POSIX resolution interprets them as a local relative path.
  const rejectWindowsWorkspacePath = Effect.fn("ProjectService.rejectWindowsWorkspacePath")(
    function* (projectId: ProjectId, workspaceRoot: string) {
      if (!isWindowsAbsolutePath(workspaceRoot.trim())) return;
      return yield* new ProjectInvalidError({
        projectId,
        detail: `Windows-style workspace path '${workspaceRoot.trim()}' is not supported on this server. Use a path on the selected Linux or macOS host.`,
      });
    },
  );

  const normalizeWorkspaceConfig = Effect.fn("ProjectService.normalizeWorkspaceConfig")(function* (
    projectId: ProjectId,
    config: ProjectWorkspaceConfigInput,
    previousRoots?: ReadonlySet<string>,
  ) {
    for (const { sourcePath } of config.roots) {
      if (!previousRoots?.has(sourcePath)) yield* rejectWindowsWorkspacePath(projectId, sourcePath);
    }
    const roots = yield* Effect.forEach(config.roots, (root) =>
      normalizeWorkspaceRoot({ projectId, workspaceRoot: root.sourcePath }).pipe(
        Effect.map((sourcePath) => ({ ...root, sourcePath })),
      ),
    );
    return { ...config, roots };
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
    commitDirectoryRepair?: ProjectUpdateInput["commitDirectoryRepair"],
  ) {
    const { projectId } = initial;
    const callerScopes = yield* ProjectMutationCallerScopes;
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
      if (
        command.type === "project.meta.update" &&
        project !== undefined &&
        callerScopes !== null &&
        !callerScopes.has(AuthSettingsWriteScope) &&
        workspaceSetupScriptsChanged(
          project.workspaceConfig,
          command.workspaceConfig,
          project.scripts.find((script) => script.runOnWorktreeCreate),
        )
      ) {
        return yield* new ProjectSetupScriptAuthorizationError({ projectId });
      }
      const workspaceOwner =
        workspaceRoot === undefined
          ? undefined
          : Option.getOrUndefined(
              yield* findWorkspaceOwner(workspaceRoot, true).pipe(Effect.mapError(dispatchError)),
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
            const committedCommand = yield* (
              commitDirectoryRepair ?? eventSink.commitProjectCommand
            )({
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
    const outcome = yield* projectLocks
      .withLock(
        projectId,
        workspaceRoot === undefined
          ? planAndCommit
          : workspaceLocks.withLock(yield* physicalRoot(workspaceRoot), planAndCommit),
      )
      .pipe(
        Effect.mapError((cause) =>
          isProjectSetupScriptAuthorizationError(cause) || cause._tag === "ProjectInvalidError"
            ? cause
            : dispatchError(cause),
        ),
      );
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

  const getById: ProjectService["Service"]["getById"] = Effect.fn("ProjectService.getById", {
    attributes: routineSpan,
  })(function* (projectId, options) {
    const row = yield* readRow(projectId, options);
    return Option.isNone(row) ? Option.none() : Option.some(yield* hydrate(row.value));
  });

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
        ? projects.list({ includeDeleted: true }).pipe(
            Effect.flatMap((rows) => {
              const matches = rows.filter((row) => row.workspaceRoot === normalized);
              return matches.length > 1
                ? Effect.fail(
                    new ProjectStore.ProjectStoreV2Error({
                      operation: "resolve-ambiguous-workspace",
                      cause: "Multiple projects use this directory. Select a project by ID.",
                    }),
                  )
                : Effect.succeed(Option.fromUndefinedOr(matches[0]));
            }),
          )
        : findWorkspaceOwner(normalized)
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
      const workspaceConfig =
        input.workspaceConfig === undefined
          ? undefined
          : yield* normalizeWorkspaceConfig(input.projectId, input.workspaceConfig);
      const requestedRoot =
        workspaceConfig?.roots.find((root) => root.id === workspaceConfig.primaryRootId)
          ?.sourcePath ?? input.workspaceRoot;
      yield* rejectWindowsWorkspacePath(input.projectId, requestedRoot);
      const workspaceRoot = yield* normalizeWorkspaceRoot({
        projectId: input.projectId,
        workspaceRoot: requestedRoot,
        createIfMissing: input.createWorkspaceRootIfMissing ?? false,
      });
      yield* rejectWorktreeContainer(input.projectId, workspaceRoot);
      for (const root of workspaceConfig?.roots ?? []) {
        if (root.sourcePath !== workspaceRoot) {
          yield* rejectWorktreeContainer(input.projectId, root.sourcePath);
        }
      }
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
          ...(workspaceConfig === undefined ? {} : { workspaceConfig }),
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
      const callerScopes = yield* ProjectMutationCallerScopes;
      if (
        callerScopes !== null &&
        !callerScopes.has(AuthSettingsWriteScope) &&
        workspaceSetupScriptsChanged(
          existing.value.workspaceConfig,
          input.workspaceConfig,
          existing.value.scripts.find((script) => script.runOnWorktreeCreate),
        )
      ) {
        return yield* new ProjectSetupScriptAuthorizationError({ projectId: input.projectId });
      }
      const previousRoot = existing.value.workspaceRoot;
      const previousRoots = new Set([
        previousRoot,
        ...(existing.value.workspaceConfig?.roots.map((root) => root.sourcePath) ?? []),
      ]);
      const requestedSourcePath =
        input.workspaceConfig?.roots.find(
          (root) => root.id === input.workspaceConfig?.primaryRootId,
        )?.sourcePath ?? input.workspaceRoot;
      if (requestedSourcePath !== undefined && requestedSourcePath !== previousRoot) {
        yield* rejectWindowsWorkspacePath(input.projectId, requestedSourcePath);
      }
      const workspaceConfig =
        input.workspaceConfig === undefined
          ? undefined
          : yield* normalizeWorkspaceConfig(input.projectId, input.workspaceConfig, previousRoots);
      const requestedRoot =
        workspaceConfig?.roots.find((root) => root.id === workspaceConfig.primaryRootId)
          ?.sourcePath ?? input.workspaceRoot;
      const workspaceRoot =
        requestedRoot === undefined
          ? previousRoot
          : yield* normalizeWorkspaceRoot({
              projectId: input.projectId,
              workspaceRoot: requestedRoot,
            });
      if (workspaceRoot !== previousRoot) {
        const shell = yield* threadProjections.getShellSnapshot().pipe(
          Effect.mapError(
            (cause) =>
              new ProjectOperationError({
                operation: "list-threads",
                projectId: input.projectId,
                cause,
              }),
          ),
        );
        if (
          input.expectedMissingWorkspaceRoot === undefined &&
          [...shell.threads, ...shell.archivedThreads].some(
            (thread) =>
              thread.projectId === input.projectId &&
              thread.deletedAt === null &&
              thread.worktreePath === null &&
              thread.projectWorkspaceRoot === undefined,
          )
        )
          return yield* new ProjectWorkspaceRootChangeBlockedError({
            projectId: input.projectId,
          });
        yield* rejectWorktreeContainer(input.projectId, workspaceRoot);
      }
      if (workspaceConfig !== undefined) {
        for (const root of workspaceConfig.roots) {
          if (!previousRoots.has(root.sourcePath) && root.sourcePath !== workspaceRoot) {
            yield* rejectWorktreeContainer(input.projectId, root.sourcePath);
          }
        }
      }
      const command = {
        type: "project.meta.update",
        commandId: input.commandId,
        projectId: input.projectId,
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(workspaceRoot === previousRoot && workspaceConfig === undefined
          ? {}
          : { workspaceRoot }),
        ...(workspaceConfig === undefined ? {} : { workspaceConfig }),
        ...(input.expectedWorkspaceVersion === undefined
          ? {}
          : { expectedWorkspaceVersion: input.expectedWorkspaceVersion }),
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
        input.commitDirectoryRepair,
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
    const nested =
      input.subdirectory === null ? null : path.join(input.workspaceRoot, input.subdirectory);
    const inside =
      nested !== null &&
      isWithinRoot(path, nested, input.workspaceRoot) &&
      (yield* fileSystem.stat(nested).pipe(
        Effect.map((stat) => stat.type === "Directory"),
        Effect.orElseSucceed(() => false),
      ));
    const workspaceRoot = inside ? nested : input.workspaceRoot;
    yield* projectEnrichment
      .refreshRepositoryIdentity(workspaceRoot)
      .pipe(Effect.ignoreCause({ log: true }));
    const project = yield* update({
      commandId: CommandId.make(`project-clone-done:${input.projectId}`),
      projectId: input.projectId,
      workspaceRoot,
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
      [
        "runs",
        "attempts",
        "nodes",
        "providerTurns",
        "runtimeRequests",
        "subagents",
        "providerSessions",
      ],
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

  const deleteChildThreads = Effect.fn("ProjectService.deleteChildThreads")(function* (
    input: ProjectDeleteInput,
  ) {
    const { projectId } = input;
    const snapshot = yield* threadProjections
      .getShellSnapshot({ projectId })
      .pipe(
        Effect.mapError(
          (cause) => new ProjectOperationError({ operation: "list-threads", projectId, cause }),
        ),
      );
    // Newest first: a source deleted while its fork lives keeps the pages that fork shows.
    const projectThreads = [...snapshot.threads, ...snapshot.archivedThreads].sort(
      (a, b) => DateTime.toEpochMillis(b.createdAt) - DateTime.toEpochMillis(a.createdAt),
    );
    if (projectThreads.length > 0 && input.force !== true) {
      return yield* new ProjectNotEmptyError({ projectId });
    }
    // A thread the client did not list was either counted unloaded at its snapshot or changed since.
    // Subagent and side-chat threads are left out: clients neither hold nor count them.
    if (input.expectedThreadIds !== undefined && input.snapshotSequence !== undefined) {
      const expected = new Set(input.expectedThreadIds);
      for (const thread of snapshot.threads) {
        if (expected.has(thread.id) || !isListedThreadLineage(thread.lineage)) continue;
        const sequence = yield* eventSink
          .latestSequence({ threadId: thread.id })
          .pipe(
            Effect.mapError(
              (cause) => new ProjectOperationError({ operation: "list-threads", projectId, cause }),
            ),
          );
        if (sequence > input.snapshotSequence) {
          return yield* new ProjectInvalidError({
            projectId,
            detail:
              "The project has new threads since removal was confirmed. Review them and try again.",
          });
        }
      }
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
      if (isFirstDelete) {
        yield* deleteChildThreads(input);
      }
      yield* commit({ type: "project.delete", commandId: input.commandId, projectId });
      if (isFirstDelete) {
        yield* clearProjectSettingsOverrides(projectId);
      }
      yield* projectEnrichment.invalidate([existing.value.workspaceRoot]);
      return yield* readCommitted(projectId);
    },
  );

  const enrichShell = (
    shell: OrchestrationProjectShell,
    mode: "available" | "peek" = "available",
  ) =>
    (mode === "peek"
      ? projectEnrichment.peek(shell.workspaceRoot)
      : projectEnrichment.getAvailable(shell.workspaceRoot, { includeFavicon: false })
    ).pipe(
      Effect.map((enrichment) => ({
        ...shell,
        repositoryIdentity: enrichment.repositoryIdentity,
      })),
    );

  const getShell: ProjectService["Service"]["getShell"] = Effect.fn("ProjectService.getShell", {
    attributes: routineSpan,
  })(function* (projectId, workspaceRoot, repositoryLookup) {
    const shell = yield* projects
      .getShell(projectId)
      .pipe(
        Effect.mapError(
          (cause) => new ProjectOperationError({ operation: "read-project", projectId, cause }),
        ),
      );
    if (Option.isNone(shell)) return shell;
    const root = workspaceRoot ?? shell.value.workspaceRoot;
    if ((!repositoryLookup || repositoryLookup === "peek") && root === shell.value.workspaceRoot) {
      return Option.some(
        yield* enrichShell(shell.value, repositoryLookup === "peek" ? "peek" : "available"),
      );
    }
    const readIdentity = projectEnrichment.readRepositoryIdentity(root);
    const repositoryIdentity = yield* (
      repositoryLookup === "refresh"
        ? projectEnrichment.refreshRepositoryIdentity(root).pipe(Effect.andThen(readIdentity))
        : repositoryLookup === "resolve"
          ? readIdentity
          : readIdentity.pipe(Effect.catch((error) => Effect.succeed(error.remote)))
    ).pipe(
      Effect.mapError(
        (cause) => new ProjectOperationError({ operation: "read-project", projectId, cause }),
      ),
    );
    return Option.some({ ...shell.value, workspaceRoot: root, repositoryIdentity });
  });

  const listShells: ProjectService["Service"]["listShells"] = Effect.fn(
    "ProjectService.listShells",
  )(function* (options) {
    const shells = yield* projects
      .listShells(
        options?.projectIds === undefined ? undefined : { projectIds: options.projectIds },
      )
      .pipe(
        Effect.mapError(
          (cause) => new ProjectOperationError({ operation: "list-projects", cause }),
        ),
      );
    const mode = options?.enrichment ?? "available";
    return yield* Effect.forEach(shells, (shell) => enrichShell(shell, mode), {
      concurrency: 16,
    });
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
          // A catalog lookup needs repository identities. Refreshing every project's folders
          // here competes with turn startup for the same filesystem workers.
          projectEnrichment.getAvailable(row.workspaceRoot).pipe(
            Effect.map((enrichment) => toProject(row, enrichment)),
            Effect.filterOrElse(
              (project) => project.repositoryIdentity !== null,
              (project) =>
                projectEnrichment.readRepositoryIdentity(project.workspaceRoot).pipe(
                  Effect.catch((error) => Effect.succeed(error.remote)),
                  Effect.map((repositoryIdentity) => ({ ...project, repositoryIdentity })),
                ),
            ),
          ),
        { concurrency: 8 },
      );
      return { projects, nextCursor: cursor + limit < rows.length ? cursor + limit : null };
    },
  );

  const inspectFolders: ProjectService["Service"]["inspectFolders"] = Effect.fn(
    "ProjectService.inspectFolders",
  )(function* (input) {
    const rows = yield* projects
      .list()
      .pipe(
        Effect.mapError(
          (cause) => new ProjectOperationError({ operation: "list-projects", cause }),
        ),
      );
    const known = yield* Effect.forEach(
      rows,
      (row) =>
        Effect.all({
          root: physicalRoot(row.workspaceRoot),
          identity: projectEnrichment
            .readRepositoryIdentity(row.workspaceRoot, "remoteOnly")
            .pipe(Effect.orElseSucceed(() => null)),
          id: Effect.succeed(row.projectId),
        }),
      { concurrency: 4 },
    );
    return yield* Effect.forEach(
      input.paths,
      Effect.fn("ProjectService.inspectFolder")(
        function* (folderPath): Effect.fn.Return<ProjectFolderCandidate> {
          const base = {
            path: folderPath,
            title: path.basename(folderPath),
            workspaceRoot: null,
            repositoryKey: null,
            existingProjectId: null,
            matchingRepositoryProjectId: null,
            error: null,
          };
          const normalized = yield* workspacePaths
            .normalizeWorkspaceRoot(folderPath)
            .pipe(Effect.result);
          if (Result.isFailure(normalized)) return { ...base, error: normalized.failure.message };
          const root = yield* physicalRoot(normalized.success);
          const existing = known.find((entry) => entry.root === root);
          const identity = yield* projectEnrichment
            .readRepositoryIdentity(normalized.success, "remoteOnly")
            .pipe(Effect.orElseSucceed(() => null));
          const key = identity ? repositoryGroupingKeyOf(identity) : null;
          const sameRepository = key
            ? known.find(
                (entry) => entry.identity && repositoryGroupingKeyOf(entry.identity) === key,
              )
            : undefined;
          return {
            ...base,
            title: path.basename(normalized.success),
            workspaceRoot: root,
            repositoryKey: key,
            existingProjectId: existing?.id ?? null,
            matchingRepositoryProjectId: sameRepository?.id ?? null,
          };
        },
      ),
      { concurrency: 4 },
    );
  });

  const importFolders: ProjectService["Service"]["importFolders"] = Effect.fn(
    "ProjectService.importFolders",
  )((input) =>
    importLocks.withLock(
      "folders",
      Effect.gen(function* () {
        const candidates = yield* inspectFolders({
          paths: input.folders.map((folder) => folder.path),
        });
        const importedRoots = new Map<string, ProjectId>();
        const importedRepositories = new Map<string, ProjectId>();
        const results: ProjectFolderImportResult[] = [];
        for (const [index, candidate] of candidates.entries()) {
          const base = { path: candidate.path, projectId: null, error: null };
          if (candidate.error || !candidate.workspaceRoot) {
            results.push({ ...base, status: "failed", error: candidate.error });
            continue;
          }
          const existingId =
            candidate.existingProjectId ?? importedRoots.get(candidate.workspaceRoot);
          if (existingId) {
            results.push({ ...base, status: "existing", projectId: existingId });
            continue;
          }
          const sameRepositoryId =
            candidate.matchingRepositoryProjectId ??
            (candidate.repositoryKey
              ? importedRepositories.get(candidate.repositoryKey)
              : undefined);
          if (sameRepositoryId && !input.folders[index]!.allowSameRepository) {
            results.push({ ...base, status: "repository", projectId: sameRepositoryId });
            continue;
          }
          const created = yield* Effect.gen(function* () {
            const projectId = yield* idAllocator.allocate.project({ fixtureName: "folder-import" });
            const commandId = yield* idAllocator.allocate.command({
              fixtureName: "folder-import",
              commandName: "create",
            });
            return yield* create({
              projectId,
              commandId,
              title: candidate.title,
              workspaceRoot: candidate.workspaceRoot!,
            });
          }).pipe(Effect.result);
          if (Result.isFailure(created)) {
            const error = created.failure;
            results.push(
              error._tag === "ProjectConflictError"
                ? { ...base, status: "existing", projectId: error.conflictingProjectId }
                : { ...base, status: "failed", error: error.message },
            );
            continue;
          }
          importedRoots.set(candidate.workspaceRoot, created.success.id);
          if (candidate.repositoryKey)
            importedRepositories.set(candidate.repositoryKey, created.success.id);
          results.push({ ...base, status: "created", projectId: created.success.id });
        }
        return results;
      }),
    ),
  );

  return ProjectService.of({
    inspectFolders,
    importFolders,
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
