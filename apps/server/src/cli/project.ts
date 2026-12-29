import { AuthStandardClientScopes } from "@t3tools/contracts/auth";
import { CommandId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  EnvironmentHttpCommonError,
  EnvironmentRequestInvalidError,
} from "@t3tools/contracts/environmentHttp";
import {
  PROJECT_TRACKED_FOLDERS_MAX,
  type ProjectMutation,
  type ProjectSnapshot,
} from "@t3tools/contracts/project";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { normalizeFileMetadataPath } from "@t3tools/shared/path";
import * as Console from "effect/Console";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";

import * as ServerConfig from "../config.ts";
import { graphemePrefix } from "@t3tools/shared/graphemes";
import { projectMutationOperation } from "../project/ProjectMutation.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { type CliAuthLocationFlags, projectLocationFlags, resolveCliAuthConfig } from "./config.ts";
import * as RunningServer from "./runningServer.ts";
import {
  jsonFlag,
  listAllProjects,
  printJson,
  reportThreadErrors,
  withThreadTools,
} from "./thread.ts";

type ProjectMutationTarget = {
  readonly id: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
};

type ProjectCliDispatchCommand = ProjectMutation;

const isEnvironmentHttpCommonError = Schema.is(EnvironmentHttpCommonError);
const isEnvironmentRequestInvalidError = Schema.is(EnvironmentRequestInvalidError);

export class ProjectCommandIdGenerationError extends Schema.TaggedError<ProjectCommandIdGenerationError>()(
  "ProjectCommandIdGenerationError",
  {
    operation: Schema.Literal("generateProjectCommandId"),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Failed to generate a project command identifier.";
  }
}

export class ProjectLiveServerDeclaredResponseError extends Schema.TaggedError<ProjectLiveServerDeclaredResponseError>()(
  "ProjectLiveServerDeclaredResponseError",
  {
    operation: Schema.Literal("callLiveServer"),
    code: Schema.String,
    traceId: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Server request failed (${this.code}, trace ${this.traceId}).`;
  }
}

export class ProjectLiveServerRefusedError extends Schema.TaggedError<ProjectLiveServerRefusedError>()(
  "ProjectLiveServerRefusedError",
  {
    detail: Schema.String,
    traceId: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return this.detail;
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class ProjectLiveServerUndeclaredStatusError extends Schema.TaggedError<ProjectLiveServerUndeclaredStatusError>()(
  "ProjectLiveServerUndeclaredStatusError",
  {
    operation: Schema.Literal("callLiveServer"),
    status: Schema.Int,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Server request failed with undeclared status ${this.status}.`;
  }
}

export class ProjectTitleEmptyError extends Schema.TaggedError<ProjectTitleEmptyError>()(
  "ProjectTitleEmptyError",
  {
    operation: Schema.Literal("validateProjectTitle"),
    title: Schema.String,
  },
) {
  override get message(): string {
    return "Project title cannot be empty.";
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class ProjectIdentifierEmptyError extends Schema.TaggedError<ProjectIdentifierEmptyError>()(
  "ProjectIdentifierEmptyError",
  {
    operation: Schema.Literal("resolveProjectTarget"),
    identifier: Schema.String,
  },
) {
  override get message(): string {
    return "Project identifier cannot be empty.";
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class ProjectNotFoundError extends Schema.TaggedError<ProjectNotFoundError>()(
  "ProjectNotFoundError",
  {
    operation: Schema.Literal("resolveProjectTarget"),
    identifier: Schema.String,
    normalizedWorkspaceRoot: Schema.optional(Schema.String),
    activeProjectCount: Schema.Number,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `No active project found for '${this.identifier}'.`;
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class ProjectAmbiguousError extends Schema.TaggedError<ProjectAmbiguousError>()(
  "ProjectAmbiguousError",
  {
    operation: Schema.Literal("resolveProjectTarget"),
    identifier: Schema.String,
    workspaceRoots: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    return `'${this.identifier}' matches several projects (${this.workspaceRoots.join(", ")}). Use a project id or one of those paths.`;
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class ProjectAlreadyExistsError extends Schema.TaggedError<ProjectAlreadyExistsError>()(
  "ProjectAlreadyExistsError",
  {
    operation: Schema.Literal("addProject"),
    projectId: ProjectId,
    workspaceRoot: Schema.String,
  },
) {
  override get message(): string {
    return `An active project already exists for '${this.workspaceRoot}'.`;
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class ProjectTooManyTrackedFoldersError extends Schema.TaggedError<ProjectTooManyTrackedFoldersError>()(
  "ProjectTooManyTrackedFoldersError",
  {
    operation: Schema.Literal("addProject"),
    count: Schema.Number,
    max: Schema.Number,
  },
) {
  override get message(): string {
    return `--track names ${this.count} folders, but a project tracks at most ${this.max}.`;
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class ProjectTrackedFolderEmptyError extends Schema.TaggedError<ProjectTrackedFolderEmptyError>()(
  "ProjectTrackedFolderEmptyError",
  { operation: Schema.Literal("addProject") },
) {
  override get message(): string {
    return "--track folder path cannot be empty.";
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class ProjectNotEmptyError extends Schema.TaggedError<ProjectNotEmptyError>()(
  "ProjectNotEmptyError",
  {
    operation: Schema.Literal("removeProject"),
    projectId: ProjectId,
    title: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Project ${this.projectId} (${this.title}) is not empty. Pass --force to remove it and its threads.`;
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class ProjectPathEmptyError extends Schema.TaggedError<ProjectPathEmptyError>()(
  "ProjectPathEmptyError",
  { operation: Schema.Literal("addProject") },
) {
  override get message(): string {
    return "Project path cannot be empty.";
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class ProjectPathTrailingWhitespaceError extends Schema.TaggedError<ProjectPathTrailingWhitespaceError>()(
  "ProjectPathTrailingWhitespaceError",
  { operation: Schema.Literal("addProject") },
) {
  override get message(): string {
    return "Project paths cannot end in whitespace. Rename the folder before adding it.";
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export const ProjectCommandError = Schema.Union([
  ProjectCommandIdGenerationError,
  ProjectLiveServerDeclaredResponseError,
  ProjectLiveServerRefusedError,
  ProjectLiveServerUndeclaredStatusError,
  ProjectTitleEmptyError,
  ProjectIdentifierEmptyError,
  ProjectNotFoundError,
  ProjectAmbiguousError,
  ProjectAlreadyExistsError,
  ProjectTooManyTrackedFoldersError,
  ProjectTrackedFolderEmptyError,
  ProjectNotEmptyError,
  ProjectPathEmptyError,
  ProjectPathTrailingWhitespaceError,
]);
export type ProjectCommandError = typeof ProjectCommandError.Type;

/** Names a server's error answer; unanswered requests pass through for `changeState`. */
function projectCommandErrorFromServerAnswer<E>(cause: E) {
  if (isEnvironmentRequestInvalidError(cause) && cause.detail !== undefined) {
    return new ProjectLiveServerRefusedError({
      detail: cause.detail,
      traceId: cause.traceId,
      cause,
    });
  }
  if (isEnvironmentHttpCommonError(cause)) {
    return new ProjectLiveServerDeclaredResponseError({
      operation: "callLiveServer",
      code: cause.code,
      traceId: cause.traceId,
      cause,
    });
  }
  if (HttpClientError.isHttpClientError(cause) && cause.response !== undefined) {
    return new ProjectLiveServerUndeclaredStatusError({
      operation: "callLiveServer",
      status: cause.response.status,
      cause,
    });
  }
  return cause;
}

const projectCommandUuid = SecureRandom.SecureRandom.pipe(
  Effect.flatMap((random) => random.uuidV4()),
  Effect.mapError(
    (cause) =>
      new ProjectCommandIdGenerationError({
        operation: "generateProjectCommandId",
        cause,
      }),
  ),
);

const normalizeWorkspaceRootForProjectCommand = Effect.fn(
  "normalizeWorkspaceRootForProjectCommand",
)(function* (workspaceRoot: string) {
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  let input = workspaceRoot;
  if (input !== input.trimStart()) {
    const path = yield* Path.Path;
    const home = yield* HostProcess.HomeDirectory;
    if (path.parse(expandHomePath(input.trim(), home)).root !== "") {
      input = input.trimStart();
    }
  }
  // Windows drops trailing ASCII spaces, but a non-breaking space can name a different folder.
  if (yield* HostProcess.isWindows) {
    input = input.replace(/[ \t\n\v\f\r]+$/, "");
  }
  return yield* workspacePaths.normalizeWorkspaceRoot(input);
});

// An exact match wins; otherwise Windows paths match in any letter case, as the server does.
const findByWorkspaceRoot = <P extends { readonly workspaceRoot: string }>(
  projects: ReadonlyArray<P>,
  workspaceRoot: string,
) =>
  projects.find((project) => project.workspaceRoot === workspaceRoot) ??
  projects.find(
    (project) =>
      normalizeFileMetadataPath(project.workspaceRoot) === normalizeFileMetadataPath(workspaceRoot),
  );

const resolveProjectTitle = Effect.fn("resolveProjectTitle")(function* (
  workspaceRoot: string,
  explicitTitle?: string,
) {
  if (explicitTitle !== undefined) {
    const trimmed = explicitTitle.trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
    return yield* new ProjectTitleEmptyError({
      operation: "validateProjectTitle",
      title: explicitTitle,
    });
  }

  const path = yield* Path.Path;
  const basename = path.basename(workspaceRoot).trim();
  return basename.length > 0 ? basename : "project";
});

const findActiveProjectTarget = Effect.fn("findActiveProjectTarget")(function* (input: {
  readonly snapshot: ProjectSnapshot;
  readonly identifier: string;
}) {
  const trimmedIdentifier = input.identifier.trim();
  if (trimmedIdentifier.length === 0) {
    return yield* new ProjectIdentifierEmptyError({
      operation: "resolveProjectTarget",
      identifier: input.identifier,
    });
  }

  const activeProjects = input.snapshot.projects.filter((project) => project.deletedAt === null);
  const exactIdMatch = activeProjects.find((project) => project.id === trimmedIdentifier);
  if (exactIdMatch) {
    return {
      id: exactIdMatch.id,
      title: exactIdMatch.title,
      workspaceRoot: exactIdMatch.workspaceRoot,
    } satisfies ProjectMutationTarget;
  }

  const normalizedWorkspaceRootResult = yield* Effect.result(
    normalizeWorkspaceRootForProjectCommand(input.identifier),
  );
  // A stored workspace path still identifies its project after the directory is gone, so a
  // relative or trailing-slash path resolves the same way it would while the directory exists.
  const normalizedWorkspaceRoot =
    normalizedWorkspaceRootResult._tag === "Success"
      ? normalizedWorkspaceRootResult.success
      : normalizedWorkspaceRootResult.failure.normalizedWorkspaceRoot;

  // Stored roots are trimmed and the Windows comparison trims too, so a root ending in
  // whitespace (also from resolving `.`) would match its sibling; only the real path can tell.
  const exactWorkspaceMatch =
    normalizedWorkspaceRoot === normalizedWorkspaceRoot.trimEnd()
      ? findByWorkspaceRoot(activeProjects, normalizedWorkspaceRoot)
      : undefined;

  // Stored roots keep the path the project was added with, which may pass through a
  // symlink (macOS /tmp), while a shell inside it reports the real folder for `.`.
  const fileSystem = yield* FileSystem.FileSystem;
  const realPath = (value: string) =>
    fileSystem.realPath(value).pipe(Effect.orElseSucceed(() => value));
  let resolved = exactWorkspaceMatch;
  if (resolved === undefined) {
    const target = yield* realPath(normalizedWorkspaceRoot);
    const matches = yield* Effect.filter(activeProjects, (project) =>
      realPath(project.workspaceRoot).pipe(Effect.map((root) => root === target)),
    );
    if (matches.length > 1) {
      return yield* new ProjectAmbiguousError({
        operation: "resolveProjectTarget",
        identifier: trimmedIdentifier,
        workspaceRoots: matches.map((project) => project.workspaceRoot),
      });
    }
    resolved = matches[0];
  }
  if (!resolved) {
    // An unreadable path may still belong to a project, so report why it could not be checked.
    if (
      normalizedWorkspaceRootResult._tag === "Failure" &&
      normalizedWorkspaceRootResult.failure._tag === "WorkspaceRootStatFailedError"
    ) {
      return yield* normalizedWorkspaceRootResult.failure;
    }
    return yield* new ProjectNotFoundError({
      operation: "resolveProjectTarget",
      identifier: input.identifier,
      activeProjectCount: activeProjects.length,
      normalizedWorkspaceRoot,
      ...(normalizedWorkspaceRootResult._tag === "Failure"
        ? { cause: normalizedWorkspaceRootResult.failure }
        : {}),
    });
  }

  return {
    id: resolved.id,
    title: resolved.title,
    workspaceRoot: resolved.workspaceRoot,
  } satisfies ProjectMutationTarget;
});

const runProjectMutation = Effect.fn("runProjectMutation")(function* (
  flags: CliAuthLocationFlags,
  run: (input: {
    readonly snapshot: ProjectSnapshot;
    readonly dispatch: (
      command: ProjectCliDispatchCommand,
    ) => Effect.Effect<void, Error, FileSystem.FileSystem | HttpClient.HttpClient | Path.Path>;
  }) => Effect.Effect<
    string,
    Error,
    | SecureRandom.SecureRandom
    | FileSystem.FileSystem
    | HttpClient.HttpClient
    | Path.Path
    | WorkspacePaths.WorkspacePaths
  >,
) {
  const logLevel = yield* GlobalFlag.LogLevel;
  const config = yield* resolveCliAuthConfig(flags, logLevel);
  const minimumLogLevel = config.logLevel;

  return yield* Effect.gen(function* () {
    const output = yield* RunningServer.changeState({
      scopes: AuthStandardClientScopes,
      viaServer: Effect.fn("project.viaServer")(function* (client) {
        return yield* run({
          snapshot: yield* client.projects.snapshot({ headers: {} }),
          dispatch: (command) =>
            client.projects.mutate({ headers: {}, payload: command } as Parameters<
              typeof client.projects.mutate
            >[0]),
        });
      }, Effect.mapError(projectCommandErrorFromServerAnswer)),
      locally: Effect.promise(() => import("./projectOffline.ts")).pipe(
        Effect.flatMap(({ layerProjectOffline, projectService }) =>
          Effect.gen(function* () {
            const projects = yield* projectService;
            return yield* run({
              snapshot: yield* projects.snapshot,
              dispatch: (command) =>
                projectMutationOperation(projects, command).pipe(Effect.asVoid),
            });
          }).pipe(
            Effect.provide(
              layerProjectOffline.pipe(
                Layer.provide(ServerConfig.layer(config)),
                Layer.provide(Layer.succeed(References.MinimumLogLevel, minimumLogLevel)),
              ),
            ),
          ),
        ),
      ),
    });
    yield* Console.log(output);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(EnvironmentAuth.layerRuntime, WorkspacePaths.layer).pipe(
        Layer.provideMerge(ServerConfig.layer(config)),
        Layer.provide(Layer.succeed(References.MinimumLogLevel, minimumLogLevel)),
      ),
    ),
  );
});

const projectAddCommand = Command.make("add", {
  ...projectLocationFlags,
  workspaceRoot: Argument.String("path").pipe(
    Argument.withDescription("Workspace root to add as a project."),
  ),
  title: Flag.String("title").pipe(Flag.withDescription("Optional project title."), Flag.optional),
  track: Flag.String("track").pipe(
    Flag.withDescription(
      "A folder outside the path that the project also works in. Repositories inside the path are found on their own. Repeat for more.",
    ),
    Flag.atLeast(0),
  ),
}).pipe(
  Command.withDescription("Add a project."),
  Command.withHandler((flags) => {
    // path.resolve("") is the current folder, which the user did not name.
    if (flags.workspaceRoot.trim().length === 0) {
      return Effect.fail(new ProjectPathEmptyError({ operation: "addProject" }));
    }
    if (flags.track.some((folder) => folder.trim().length === 0)) {
      return Effect.fail(new ProjectTrackedFolderEmptyError({ operation: "addProject" }));
    }
    return runProjectMutation(
      flags,
      Effect.fn("projectAddMutation")(function* ({
        snapshot,
        dispatch,
      }: {
        readonly snapshot: ProjectSnapshot;
        readonly dispatch: (
          command: ProjectCliDispatchCommand,
        ) => Effect.Effect<void, Error, FileSystem.FileSystem | HttpClient.HttpClient | Path.Path>;
      }) {
        const workspaceRoot = yield* normalizeWorkspaceRootForProjectCommand(flags.workspaceRoot);
        // Stored project roots are trimmed, so saving this path could register its sibling.
        if (workspaceRoot !== workspaceRoot.trimEnd()) {
          return yield* new ProjectPathTrailingWhitespaceError({ operation: "addProject" });
        }
        const existingProject = findByWorkspaceRoot(
          snapshot.projects.filter((project) => project.deletedAt === null),
          workspaceRoot,
        );
        const path = yield* Path.Path;
        const home = yield* HostProcess.HomeDirectory;
        const sameFolder = (left: string, right: string) => path.relative(left, right) === "";
        const named = flags.track
          .map((folder) => {
            const resolved = path.resolve(expandHomePath(folder, home));
            const name = (path.basename(resolved) || resolved).trim() || "folder";
            return {
              path: resolved,
              name: graphemePrefix(name, 128).trim(),
            };
          })
          .filter(
            (folder, index, all) =>
              all.findIndex((other) => sameFolder(other.path, folder.path)) === index,
          );
        // Re-adding an archived project's folder restores it, matching the clients.
        if (existingProject?.archivedAt != null) {
          const title = Option.isSome(flags.title)
            ? yield* resolveProjectTitle(workspaceRoot, flags.title.value)
            : undefined;
          // An update replaces the whole list of added folders.
          const kept = (existingProject.trackedFolders ?? [])
            .filter((folder) => folder.discovered !== true)
            .map((folder) => ({ path: folder.path, name: folder.name }));
          const added = named.filter(
            (folder) => !kept.some((existing) => sameFolder(existing.path, folder.path)),
          );
          if (kept.length + added.length > PROJECT_TRACKED_FOLDERS_MAX) {
            return yield* new ProjectTooManyTrackedFoldersError({
              operation: "addProject",
              count: kept.length + added.length,
              max: PROJECT_TRACKED_FOLDERS_MAX,
            });
          }
          yield* dispatch({
            type: "project.update",
            commandId: CommandId.make(yield* projectCommandUuid),
            projectId: existingProject.id,
            archived: false,
            ...(title === undefined ? {} : { title }),
            ...(added.length === 0 ? {} : { trackedFolders: [...kept, ...added] }),
          });
          const unarchived = `Unarchived project ${existingProject.id} (${title ?? existingProject.title}) at ${workspaceRoot}.`;
          return added.length === 0
            ? unarchived
            : `${unarchived} It now also covers ${added.length} more ${added.length === 1 ? "folder" : "folders"}.`;
        }
        if (existingProject) {
          return yield* new ProjectAlreadyExistsError({
            operation: "addProject",
            projectId: existingProject.id,
            workspaceRoot,
          });
        }

        const title = yield* resolveProjectTitle(workspaceRoot, Option.getOrUndefined(flags.title));
        // Found here, not by a running server: this command runs on the server's machine.
        const { discoverFolders, mergeProjectFolders } = yield* Effect.promise(
          () => import("../workspace/WorkspaceFolders.ts"),
        );
        const found = yield* discoverFolders(workspaceRoot);
        if (named.length > PROJECT_TRACKED_FOLDERS_MAX) {
          return yield* new ProjectTooManyTrackedFoldersError({
            operation: "addProject",
            count: named.length,
            max: PROJECT_TRACKED_FOLDERS_MAX,
          });
        }
        const trackedFolders = mergeProjectFolders(found, named);
        const projectId = ProjectId.make(yield* projectCommandUuid);
        yield* dispatch({
          type: "project.create",
          commandId: CommandId.make(yield* projectCommandUuid),
          projectId,
          title,
          workspaceRoot,
          ...(trackedFolders.length === 0 ? {} : { trackedFolders }),
        });
        const added = `Added project ${projectId} (${title}) at ${workspaceRoot}.`;
        if (trackedFolders.length > 0) {
          return `${added} It also covers ${trackedFolders.length} other ${trackedFolders.length === 1 ? "folder" : "folders"}.`;
        }
        return added;
      }),
    );
  }),
);

const projectRemoveCommand = Command.make("remove", {
  ...projectLocationFlags,
  project: Argument.String("project").pipe(
    Argument.withDescription("Project id or workspace root to remove."),
  ),
  force: Flag.Boolean("force").pipe(
    Flag.withDescription("Delete the project and all of its threads."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription("Remove a project."),
  Command.withHandler((flags) =>
    runProjectMutation(
      flags,
      Effect.fn("projectRemoveMutation")(function* ({
        snapshot,
        dispatch,
      }: {
        readonly snapshot: ProjectSnapshot;
        readonly dispatch: (
          command: ProjectCliDispatchCommand,
        ) => Effect.Effect<void, Error, FileSystem.FileSystem | HttpClient.HttpClient | Path.Path>;
      }) {
        const project = yield* findActiveProjectTarget({
          snapshot,
          identifier: flags.project,
        });
        yield* dispatch({
          type: "project.delete",
          commandId: CommandId.make(yield* projectCommandUuid),
          projectId: project.id,
          force: flags.force,
        }).pipe(
          Effect.catchIf(
            (cause) =>
              Predicate.isTagged(cause, "ProjectNotEmptyError") ||
              (isEnvironmentRequestInvalidError(cause) && cause.reason === "project_not_empty"),
            (cause) =>
              Effect.fail(
                new ProjectNotEmptyError({
                  operation: "removeProject",
                  projectId: project.id,
                  title: project.title,
                  cause,
                }),
              ),
          ),
        );
        return `Removed project ${project.id} (${project.title}).`;
      }),
    ),
  ),
);

const projectRenameCommand = Command.make("rename", {
  ...projectLocationFlags,
  project: Argument.String("project").pipe(
    Argument.withDescription("Project id or workspace root to rename."),
  ),
  title: Argument.String("title").pipe(Argument.withDescription("New project title.")),
}).pipe(
  Command.withDescription("Rename a project."),
  Command.withHandler((flags) =>
    runProjectMutation(
      flags,
      Effect.fn("projectRenameMutation")(function* ({
        snapshot,
        dispatch,
      }: {
        readonly snapshot: ProjectSnapshot;
        readonly dispatch: (
          command: ProjectCliDispatchCommand,
        ) => Effect.Effect<void, Error, FileSystem.FileSystem | HttpClient.HttpClient | Path.Path>;
      }) {
        const project = yield* findActiveProjectTarget({
          snapshot,
          identifier: flags.project,
        });
        const nextTitle = yield* resolveProjectTitle(project.workspaceRoot, flags.title);
        if (nextTitle === project.title) {
          return `Project ${project.id} is already named ${nextTitle}.`;
        }

        yield* dispatch({
          type: "project.update",
          commandId: CommandId.make(yield* projectCommandUuid),
          projectId: project.id,
          title: nextTitle,
        });
        return `Renamed project ${project.id} to ${nextTitle}.`;
      }),
    ),
  ),
);

const projectListCommand = Command.make("list", {
  ...projectLocationFlags,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "List projects on the running server with their ids and workspace paths.",
  ),
  Command.withHandler((flags) =>
    withThreadTools(
      { ...flags, readOnly: true, clientLabel: "t3 project list" },
      Effect.fn("cli.project.list")(function* (tools) {
        const projects = yield* listAllProjects(tools);
        if (flags.json) return yield* printJson(projects);
        for (const project of projects) {
          yield* Console.log(
            `${project.id}  ${project.title}${project.archivedAt ? " (archived)" : ""}  ${project.workspaceRoot}`,
          );
        }
      }),
    ).pipe(reportThreadErrors),
  ),
);

export const projectCommand = Command.make("project").pipe(
  Command.withDescription("List and manage projects."),
  Command.withSubcommands([
    projectListCommand,
    projectAddCommand,
    projectRemoveCommand,
    projectRenameCommand,
  ]),
);
