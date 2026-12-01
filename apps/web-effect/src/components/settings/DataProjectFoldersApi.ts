import {
  ProjectId,
  WS_METHODS,
  type FilesystemBrowseResult,
  type ProjectTrackedFolder,
  type WorkspaceFolder,
  type WorkspaceScannedFolder,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type * as Environments from "../../services/Environments.ts";
import * as T3Rpc from "../../services/T3Rpc.ts";

export class ProjectFoldersRequestError extends Schema.TaggedError<ProjectFoldersRequestError>()(
  "ProjectFoldersRequestError",
  {
    operation: Schema.Literals(["listFolders", "scanFolders", "browseFolders"]),
    path: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Project folders operation '${this.operation}' failed${this.path === undefined ? "" : ` for ${this.path}`}`;
  }
}

type FoldersError = ProjectFoldersRequestError | Environments.ClientError;

/** The Projects page's tracked-folder reads: SettingsDataApi's half of apps/web's filesystem atoms. */
export interface DataProjectFoldersApi {
  /** A project's tracked folders as they are on disk now. */
  readonly listFolders: (
    projectId: ProjectId,
  ) => Effect.Effect<ReadonlyArray<WorkspaceFolder>, FoldersError>;
  /** Repositories under a folder and in its `.code-workspace` file. */
  readonly scanFolders: (
    workspaceRoot: string,
  ) => Effect.Effect<ReadonlyArray<WorkspaceScannedFolder>, FoldersError>;
  readonly browseFolders: (input: {
    readonly partialPath: string;
    readonly cwd: string;
  }) => Effect.Effect<FilesystemBrowseResult, FoldersError>;
}

export const make = Effect.map(T3Rpc.T3Rpc, (rpc): DataProjectFoldersApi => ({
  listFolders: Effect.fn("SettingsDataApi.listFolders")(function* (projectId: ProjectId) {
    const client = yield* rpc.client;
    const result = yield* client[WS_METHODS.workspaceListFolders]({
      projectId,
    }).pipe(
      Effect.mapError(
        (cause) => new ProjectFoldersRequestError({ operation: "listFolders", cause }),
      ),
    );
    return result.folders;
  }),
  scanFolders: Effect.fn("SettingsDataApi.scanFolders")(function* (workspaceRoot: string) {
    const client = yield* rpc.client;
    const result = yield* client[WS_METHODS.workspaceScanFolders]({ workspaceRoot }).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectFoldersRequestError({ operation: "scanFolders", path: workspaceRoot, cause }),
      ),
    );
    return result.folders;
  }),
  browseFolders: Effect.fn("SettingsDataApi.browseFolders")(function* (input) {
    const client = yield* rpc.client;
    return yield* client[WS_METHODS.filesystemBrowse](input).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectFoldersRequestError({ operation: "browseFolders", path: input.cwd, cause }),
      ),
    );
  }),
}));

/** Memory mode: every tracked folder is a repository on disk, and there is nothing to browse. */
export const makeMemory = (
  trackedFolders: (projectId: ProjectId) => Effect.Effect<ReadonlyArray<ProjectTrackedFolder>>,
): DataProjectFoldersApi => ({
  listFolders: (projectId) =>
    trackedFolders(projectId).pipe(
      Effect.map((folders) => folders.map((folder) => ({ ...folder, state: "git" as const }))),
    ),
  scanFolders: () => Effect.succeed([]),
  browseFolders: ({ partialPath }) => Effect.succeed({ parentPath: partialPath, entries: [] }),
});
