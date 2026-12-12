import { ProjectId, type ProjectTrackedFolder } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { type DataProjectFoldersApi } from "./DataProjectFoldersApi.ts";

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
