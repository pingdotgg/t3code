import { canCreateProjectInEnvironment } from "@t3tools/client-runtime/operations/projects";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import { type EnvironmentId, FilesystemBrowseError } from "@t3tools/contracts";
import {
  isHostPath,
  normalizeProjectPathForComparison,
  normalizeProjectPathForDispatch,
} from "@t3tools/shared/path";
import * as Schema from "effect/Schema";

import { newTaskFlowKey } from "../threads/new-task-flow-state";
import { isDraftThreadRoute, type NewTaskDraftRouteParams } from "../threads/thread-route-state";

const isFilesystemBrowseError = Schema.is(FilesystemBrowseError);

/** The typed directory is not on the host yet, as opposed to being unreadable. */
export function isMissingBrowsePathFailure(failure: unknown): boolean {
  return (
    isFilesystemBrowseError(failure) &&
    failure.failure === "read_directory_failed" &&
    failure.pathMissing === true
  );
}

/**
 * Whether adding the typed path creates its folder. Names compare without case unless
 * `caseSensitive`, so a default macOS or Windows volume, where `developer` opens `Developer`,
 * never promises a new folder, while Linux, where it does not, still does.
 */
export function willCreateBrowsedFolder(input: {
  readonly isPending: boolean;
  readonly failure: unknown;
  readonly entryNames: ReadonlyArray<string> | null;
  readonly filterQuery: string;
  readonly caseSensitive?: boolean;
}): boolean {
  if (input.isPending) return false;
  // `/work/..` and `/work/.` name folders that exist, never a new `..` or `.` entry.
  if (input.filterQuery === "." || input.filterQuery === "..") return false;
  if (isMissingBrowsePathFailure(input.failure)) return true;
  if (input.entryNames === null || input.filterQuery.length === 0) return false;
  const comparable = (name: string) =>
    input.caseSensitive === true ? name.normalize("NFC") : name.normalize("NFC").toLowerCase();
  const typedName = comparable(input.filterQuery);
  return !input.entryNames.some((name) => comparable(name) === typedName);
}

/**
 * Where a new project goes. `customParentPath` is set only when the browsed folder differs from
 * the host's default root, so the default flow never asks for the scopes a custom parent needs.
 */
export function resolveNewProjectLocation(input: {
  readonly defaultRoot: string;
  readonly browsedPath: string | null;
}): { readonly parentPath: string; readonly customParentPath: string | null } {
  const browsedPath =
    input.browsedPath === null ? "" : normalizeProjectPathForDispatch(input.browsedPath);
  if (
    browsedPath.length === 0 ||
    normalizeProjectPathForComparison(browsedPath) ===
      normalizeProjectPathForComparison(input.defaultRoot)
  ) {
    return { parentPath: input.defaultRoot, customParentPath: null };
  }
  return { parentPath: browsedPath, customParentPath: browsedPath };
}

/**
 * A new project has no project to be relative to, so a chosen parent must be a whole host path:
 * `~`, `~/...`, or absolute. A bare `dev` would reach the host as a relative path it rejects.
 */
export function isWholeHostLocationPath(path: string): boolean {
  const trimmed = path.trim();
  return trimmed === "~" || isHostPath(trimmed);
}

export function resolveAddProjectEnvironment<
  T extends {
    readonly environmentId: EnvironmentId;
    readonly connectionState: EnvironmentConnectionPhase;
  },
>(environmentOptions: ReadonlyArray<T>, requestedEnvironmentId: EnvironmentId | null): T | null {
  if (requestedEnvironmentId !== null) {
    return (
      environmentOptions.find(
        (environment) =>
          environment.environmentId === requestedEnvironmentId &&
          canCreateProjectInEnvironment(environment.connectionState),
      ) ?? null
    );
  }

  return (
    environmentOptions.find((environment) =>
      canCreateProjectInEnvironment(environment.connectionState),
    ) ?? null
  );
}

interface StackRoute {
  readonly key: string;
  readonly name: string;
  readonly params?: object;
}

const firstParam = (value: string | string[] | undefined) =>
  Array.isArray(value) ? value[0] : value;

/**
 * The draft whose project chooser opened Add project, so the added project is picked for it as
 * choosing one in the chooser is. Null when Add project opened from anywhere else.
 */
export function chooserDraftKey(
  routes: ReadonlyArray<StackRoute>,
  readFlowDraftKey: (flowKey: string) => string | null,
): string | null {
  const chooserIndex = routes.findLastIndex((route) => !route.name.startsWith("AddProject"));
  const chooser = routes[chooserIndex];
  if (chooser?.name !== "NewTaskProject") return null;
  const savedDraftId = firstParam((chooser.params as { draftId?: string | string[] })?.draftId);
  if (savedDraftId !== undefined) return savedDraftId;
  const draftRoute = routes[chooserIndex - 1];
  if (draftRoute === undefined || !isDraftThreadRoute(draftRoute)) return null;
  const flowKey = newTaskFlowKey(draftRoute);
  const draft = (draftRoute.params as { draft: NewTaskDraftRouteParams }).draft;
  return (flowKey && readFlowDraftKey(flowKey)) ?? firstParam(draft.draftId) ?? null;
}
