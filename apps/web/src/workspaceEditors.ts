import { useAtomValue } from "@effect/atom-react";
import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  WORKSPACE_EDITORS,
  findWorkspaceEditor,
  opensStandaloneFile,
  opensWorkspaceFile,
  type EditorId,
} from "@t3tools/contracts/editor";
import type { ExecutionEnvironmentPlatformOs } from "@t3tools/contracts/environment";
import {
  FILESYSTEM_METADATA_BATCH_LIMIT,
  type FilesystemGetMetadataResult,
} from "@t3tools/contracts/filesystem";
import { joinPath } from "@t3tools/shared/fileLinks";
import { isWindowsAbsolutePath } from "@t3tools/shared/path";

import { filesystemEnvironment } from "./state/filesystem";
import { useEnvironmentQueryData, useEnvironmentQueryRefresh } from "./state/query";
import { serverEnvironment } from "./state/server";
import { useEnvironmentScope } from "./state/session";
import { useAtomQueryRunner } from "./state/use-atom-query-runner";

export type EditorTarget = { readonly path: string; readonly isFile: boolean };

type EditorsForTargetInput = {
  readonly availableEditors: ReadonlyArray<EditorId>;
  readonly target: EditorTarget | null;
};

type WorkspaceMarker = { readonly editor: EditorId; readonly path: string };

const enclosingDirectories = ({ path, isFile }: EditorTarget): ReadonlyArray<string> => {
  const isWindows = isWindowsAbsolutePath(path);
  const [, root = "", rest = ""] =
    (isWindows
      ? /^([a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+[\\/]?)(.*)$/is
      : /^(\/|~\/)(.*)$/s
    ).exec(path) ?? [];
  if (root === "") return [];
  const segments = rest.split(isWindows ? /[\\/]/ : "/").filter((segment) => segment !== "");
  if (segments.some((segment) => segment === "." || segment === "..")) return [];
  const separator = isWindows ? "\\" : "/";
  const directories = isFile ? segments.slice(0, -1) : segments;
  return Array.from({ length: directories.length + 1 }, (_, depth) =>
    joinPath(root, directories.slice(0, directories.length - depth).join(separator), separator),
  );
};

export const workspaceMarkers = ({
  availableEditors,
  target,
}: EditorsForTargetInput): ReadonlyArray<WorkspaceMarker> => {
  if (target === null) return [];
  const separator = isWindowsAbsolutePath(target.path) ? "\\" : "/";
  return WORKSPACE_EDITORS.filter(
    (editor) =>
      availableEditors.includes(editor.id) &&
      (!target.isFile || opensWorkspaceFile(editor, target.path)),
  )
    .flatMap((editor) =>
      enclosingDirectories(target).map((directory) => ({
        editor: editor.id,
        path: joinPath(directory, editor.marker, separator),
      })),
    )
    .slice(0, FILESYSTEM_METADATA_BATCH_LIMIT);
};

export const editorsForTarget = (
  input: EditorsForTargetInput & {
    readonly platform: ExecutionEnvironmentPlatformOs | undefined;
    readonly markerEntries: FilesystemGetMetadataResult["entries"];
  },
): ReadonlyArray<EditorId> => {
  const { availableEditors, target, platform, markerEntries } = input;
  const enclosed = new Set(
    workspaceMarkers(input).flatMap(({ editor }, index) =>
      markerEntries[index]?.kind === "directory" ? [editor] : [],
    ),
  );
  return availableEditors.filter((id) => {
    const editor = findWorkspaceEditor(id);
    if (editor === undefined || enclosed.has(id)) return true;
    return target !== null && target.isFile && opensStandaloneFile(editor, target.path, platform);
  });
};

const NO_MARKER_ENTRIES: FilesystemGetMetadataResult["entries"] = [];

const markerQuery = (
  input: EditorsForTargetInput & {
    readonly environmentId: EnvironmentId | null;
    readonly canRead: boolean;
  },
) => {
  if (input.environmentId === null || !input.canRead) return null;
  const paths = workspaceMarkers(input).map(({ path }) => path);
  return paths.length === 0 ? null : { environmentId: input.environmentId, input: { paths } };
};

const useServerPlatform = (environmentId: EnvironmentId | null) =>
  useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.platform.os,
  );

export function useEditorsForTarget(
  environmentId: EnvironmentId | null,
  availableEditors: ReadonlyArray<EditorId>,
  target: EditorTarget | null,
): { readonly editors: ReadonlyArray<EditorId>; readonly refresh: () => void } {
  const canRead = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const platform = useServerPlatform(environmentId);
  const query = markerQuery({ environmentId, availableEditors, target, canRead });
  const atom = query === null ? null : filesystemEnvironment.getMetadata(query);
  const markers = useEnvironmentQueryData(atom);
  const { refresh } = useEnvironmentQueryRefresh(atom);
  return {
    editors: editorsForTarget({
      availableEditors,
      target,
      platform,
      markerEntries: markers?.entries ?? NO_MARKER_ENTRIES,
    }),
    refresh,
  };
}

export type EditorsForTargetLookup = (
  input: EditorsForTargetInput & { readonly timeoutMs?: number },
) => Promise<ReadonlyArray<EditorId>>;

export function useEditorsForTargetLookup(
  environmentId: EnvironmentId | null,
): EditorsForTargetLookup {
  const canRead = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const platform = useServerPlatform(environmentId);
  const getMetadata = useAtomQueryRunner(filesystemEnvironment.getMetadata, {
    reportFailure: false,
    refresh: true,
  });
  return async ({ availableEditors, target, timeoutMs }) => {
    const resolveEditors = (markerEntries: FilesystemGetMetadataResult["entries"]) =>
      editorsForTarget({ availableEditors, target, platform, markerEntries });
    const query = markerQuery({ environmentId, availableEditors, target, canRead });
    if (query === null) return resolveEditors(NO_MARKER_ENTRIES);
    const lookup = getMetadata(query).then((result) =>
      resolveEditors(result._tag === "Success" ? result.value.entries : NO_MARKER_ENTRIES),
    );
    if (timeoutMs === undefined) return lookup;
    const timeout = new Promise<ReadonlyArray<EditorId>>((resolve) =>
      setTimeout(() => resolve(resolveEditors(NO_MARKER_ENTRIES)), timeoutMs),
    );
    return Promise.race([lookup, timeout]);
  };
}
