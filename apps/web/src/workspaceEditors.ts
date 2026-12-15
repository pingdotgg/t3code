import {
  AuthFilesystemReadScope,
  WORKSPACE_EDITORS,
  isWorkspaceEditor,
  type EditorId,
  type EnvironmentId,
  type FilesystemGetMetadataResult,
  type WorkspaceEditor,
} from "@t3tools/contracts";
import { joinPath } from "@t3tools/shared/fileLinks";
import {
  fileBasename,
  isWindowsAbsolutePath,
  normalizeProjectPathForComparison,
} from "@t3tools/shared/path";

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

// Workspace editors open their workspace root or a supported file, never a subfolder.
type WorkspaceEditorTarget =
  | { readonly kind: "workspace" }
  | { readonly kind: "directory" }
  | { readonly kind: "file"; readonly path: string };

export const workspaceEditorTarget = (input: {
  readonly path: string;
  readonly workspaceRoot: string | null | undefined;
  readonly isFile: boolean;
}): WorkspaceEditorTarget => {
  if (input.isFile) return { kind: "file", path: input.path };
  const isRoot =
    !!input.workspaceRoot &&
    normalizeProjectPathForComparison(input.path) ===
      normalizeProjectPathForComparison(input.workspaceRoot);
  return isRoot ? { kind: "workspace" } : { kind: "directory" };
};

const fileExtension = (path: string): string => {
  const name = fileBasename(path);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
};

const opensTarget = (editor: WorkspaceEditor, target: WorkspaceEditorTarget): boolean => {
  switch (target.kind) {
    case "workspace":
      return true;
    case "directory":
      return false;
    case "file":
      return editor.fileExtensions?.includes(fileExtension(target.path)) ?? true;
  }
};

export const editorsForTarget = (
  editors: ReadonlyArray<EditorId>,
  target: WorkspaceEditorTarget,
): ReadonlyArray<EditorId> =>
  editors.filter((id) => {
    const editor = WORKSPACE_EDITORS.find((candidate) => candidate.id === id);
    return editor === undefined || opensTarget(editor, target);
  });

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
