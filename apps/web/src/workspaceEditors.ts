import {
  AuthFilesystemReadScope,
  WORKSPACE_EDITORS,
  isWorkspaceEditor,
  type EditorId,
  type EnvironmentId,
  type FilesystemGetMetadataResult,
} from "@t3tools/contracts";
import { joinPath } from "@t3tools/shared/fileLinks";
import { isWindowsAbsolutePath } from "@t3tools/shared/path";

import { filesystemEnvironment } from "./state/filesystem";
import { useEnvironmentQueryData } from "./state/query";
import { useEnvironmentScope } from "./state/session";

export const workspaceMarkerPaths = (workspaceRoot: string): ReadonlyArray<string> =>
  WORKSPACE_EDITORS.map(({ marker }) =>
    joinPath(workspaceRoot, marker, isWindowsAbsolutePath(workspaceRoot) ? "\\" : "/"),
  );

export const editorsForWorkspace = (
  availableEditors: ReadonlyArray<EditorId>,
  markers: FilesystemGetMetadataResult["entries"],
): ReadonlyArray<EditorId> => {
  const marked = new Set<EditorId>(
    WORKSPACE_EDITORS.flatMap(({ id }, index) =>
      markers[index]?.kind === "directory" ? [id] : [],
    ),
  );
  return availableEditors.filter((id) => !isWorkspaceEditor(id) || marked.has(id));
};

const NO_MARKERS: FilesystemGetMetadataResult["entries"] = [];

export function useEditorsForWorkspace(
  environmentId: EnvironmentId | null,
  availableEditors: ReadonlyArray<EditorId>,
  workspaceRoot: string | null | undefined,
): ReadonlyArray<EditorId> {
  const canRead = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const markers = useEnvironmentQueryData(
    environmentId !== null && workspaceRoot && canRead && availableEditors.some(isWorkspaceEditor)
      ? filesystemEnvironment.getMetadata({
          environmentId,
          input: { paths: workspaceMarkerPaths(workspaceRoot) },
        })
      : null,
  );
  return editorsForWorkspace(availableEditors, markers?.entries ?? NO_MARKERS);
}
