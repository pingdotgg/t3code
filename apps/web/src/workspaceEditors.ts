import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  WORKSPACE_EDITORS,
  isWorkspaceEditor,
  type EditorId,
  type WorkspaceEditor,
} from "@t3tools/contracts/editor";
import type { FilesystemGetMetadataResult } from "@t3tools/contracts/filesystem";
import { joinPath } from "@t3tools/shared/fileLinks";
import {
  fileBasename,
  isSameOrInsideProjectPath,
  isWindowsAbsolutePath,
  normalizeProjectPathForComparison,
} from "@t3tools/shared/path";

import { filesystemEnvironment } from "./state/filesystem";
import { useEnvironmentQueryData, useEnvironmentQueryRefresh } from "./state/query";
import { useEnvironmentScope } from "./state/session";
import { useAtomQueryRunner } from "./state/use-atom-query-runner";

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

// Workspace editors open their workspace root or a supported file inside it, nothing else.
type WorkspaceEditorTarget =
  | { readonly kind: "workspace" }
  | { readonly kind: "other" }
  | { readonly kind: "file"; readonly path: string };

export const workspaceEditorTarget = (input: {
  readonly path: string;
  readonly workspaceRoot: string | null | undefined;
  readonly isFile: boolean;
}): WorkspaceEditorTarget => {
  if (!input.workspaceRoot) return { kind: "other" };
  if (input.isFile) {
    // A `.` or `..` segment can step outside the root while the text still starts with it.
    const hasDotSegment = input.path.split(/[\\/]/).some((part) => part === "." || part === "..");
    return !hasDotSegment && isSameOrInsideProjectPath(input.workspaceRoot, input.path)
      ? { kind: "file", path: input.path }
      : { kind: "other" };
  }
  const isRoot =
    normalizeProjectPathForComparison(input.path) ===
    normalizeProjectPathForComparison(input.workspaceRoot);
  return isRoot ? { kind: "workspace" } : { kind: "other" };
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
    case "other":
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

const markerQuery = (input: {
  readonly environmentId: EnvironmentId | null;
  readonly availableEditors: ReadonlyArray<EditorId>;
  readonly workspaceRoot: string | null | undefined;
  readonly canRead: boolean;
}) =>
  input.environmentId !== null &&
  input.workspaceRoot &&
  input.canRead &&
  input.availableEditors.some(isWorkspaceEditor)
    ? {
        environmentId: input.environmentId,
        input: { paths: workspaceMarkerPaths(input.workspaceRoot) },
      }
    : null;

export function useEditorsForWorkspace(
  environmentId: EnvironmentId | null,
  availableEditors: ReadonlyArray<EditorId>,
  workspaceRoot: string | null | undefined,
): { readonly editors: ReadonlyArray<EditorId>; readonly refresh: () => void } {
  const canRead = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const query = markerQuery({ environmentId, availableEditors, workspaceRoot, canRead });
  const atom = query === null ? null : filesystemEnvironment.getMetadata(query);
  const markers = useEnvironmentQueryData(atom);
  const { refresh } = useEnvironmentQueryRefresh(atom);
  return {
    editors: editorsForWorkspace(availableEditors, markers?.entries ?? NO_MARKERS),
    refresh,
  };
}

// Reads the markers on every call, since a vault folder can appear or go while a menu stays mounted.
export function useWorkspaceEditorsLookup(
  environmentId: EnvironmentId | null,
): (
  availableEditors: ReadonlyArray<EditorId>,
  workspaceRoot: string | undefined,
) => Promise<ReadonlyArray<EditorId>> {
  const canRead = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const getMetadata = useAtomQueryRunner(filesystemEnvironment.getMetadata, {
    reportFailure: false,
    refresh: true,
  });
  return async (availableEditors, workspaceRoot) => {
    const query = markerQuery({ environmentId, availableEditors, workspaceRoot, canRead });
    if (query === null) return editorsForWorkspace(availableEditors, NO_MARKERS);
    const result = await getMetadata(query);
    return editorsForWorkspace(
      availableEditors,
      result._tag === "Success" ? result.value.entries : NO_MARKERS,
    );
  };
}
