import type { EnvironmentId } from "@t3tools/contracts";
import type { PathOwnership } from "@t3tools/shared/pathOwnership";

import type { RemoteOpenMode } from "../../remoteOpen";

export function shouldShowOpenInPicker(input: {
  readonly activeProjectName: string | undefined;
  readonly activeThreadEnvironmentId: EnvironmentId;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly hostEnvironmentId: string | null;
  readonly remoteOpenMode: RemoteOpenMode;
}): boolean {
  if (!input.activeProjectName) return false;
  if (
    input.activeThreadEnvironmentId === input.primaryEnvironmentId ||
    input.activeThreadEnvironmentId === input.hostEnvironmentId
  ) {
    return true;
  }
  return input.remoteOpenMode !== "local-exec";
}

/**
 * Where "Open in" acts on a thread's folder: this computer when the folder has a copy here,
 * otherwise the thread's machine. A path on another machine has nowhere to open (`path: null`).
 */
export function resolveOpenInTarget(input: {
  readonly environmentId: EnvironmentId;
  readonly path: string | null;
  readonly resolve: ((path: string) => PathOwnership<EnvironmentId>) | null;
}): { readonly environmentId: EnvironmentId; readonly path: string | null } {
  const ownership =
    input.path === null || input.resolve === null ? null : input.resolve(input.path);
  if (ownership?.kind === "env") {
    return { environmentId: ownership.environmentId, path: ownership.path };
  }
  return { environmentId: input.environmentId, path: ownership === null ? input.path : null };
}

export type FileManagerAction = "open" | "reveal" | "unavailable";

/**
 * The file manager opens folders and shows files in their folder. A path whose read has not
 * settled may be either, and a file needs the server's reveal support, so both wait.
 */
export function fileManagerActionForPath(input: {
  readonly isFolder: boolean;
  readonly isSettled: boolean;
  readonly canReveal: boolean;
}): FileManagerAction {
  if (input.isFolder) return "open";
  return input.isSettled && input.canReveal ? "reveal" : "unavailable";
}
