import {
  buildProjectGroups,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  EnvironmentId,
  ThreadId,
  type OrchestrationV2DelegatedFrom,
  type OrchestrationV2ThreadShell,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import type { HistoryState, useNavigate } from "@tanstack/react-router";

import { getClientSettings } from "../../hooks/useSettings";
import { deriveProviderEntriesByEnvironment } from "../../providerInstances";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readPrimaryEnvironmentId } from "../../state/environments";
import { environmentPresentations } from "../../state/presentation";
import { environmentProjects } from "../../state/projects";
import {
  resolveCoordinatorHubRouteForThread,
  type CoordinatorHubProjectGroup,
  type CoordinatorHubRouteMatch,
} from "./coordinatorHub.logic";
import { useCoordinatorHubStore } from "./coordinatorHubStore";

export type CoordinatorHubPaneParam = "board" | "diff" | "thread" | "library" | "context" | "file";
export type CoordinatorHubTopReturnPaneParam = "board" | "library";
export type CoordinatorHubReturnPaneParam = CoordinatorHubTopReturnPaneParam | "thread";

export interface CoordinatorDrillInHistoryMarker {
  readonly projectKey: string;
  readonly modeKey: string;
}

declare module "@tanstack/react-router" {
  interface HistoryState {
    coordinatorDrillIn?: CoordinatorDrillInHistoryMarker;
  }
}

export interface CoordinatorHubSearch {
  readonly pane?: CoordinatorHubPaneParam | undefined;
  readonly workerEnv?: string | undefined;
  readonly workerId?: string | undefined;
  readonly filePath?: string | undefined;
  readonly fileEnv?: string | undefined;
  readonly fileThread?: string | undefined;
  readonly fileTitle?: string | undefined;
  readonly returnPane?: CoordinatorHubReturnPaneParam | undefined;
  readonly threadReturnPane?: CoordinatorHubTopReturnPaneParam | undefined;
}

export type CoordinatorRightPaneMode =
  | { readonly kind: "board" }
  | {
      readonly kind: "diff";
      readonly workerRef: ScopedThreadRef;
      readonly returnPane?: "thread" | undefined;
      readonly threadReturnPane?: CoordinatorHubTopReturnPaneParam | undefined;
    }
  | {
      readonly kind: "thread";
      readonly workerRef: ScopedThreadRef;
      readonly returnPane?: CoordinatorHubTopReturnPaneParam | undefined;
    }
  | { readonly kind: "library" }
  | { readonly kind: "context" }
  | {
      readonly kind: "file";
      readonly environmentId: EnvironmentId;
      readonly threadId?: ThreadId | undefined;
      readonly filePath: string;
      readonly title: string;
      readonly returnPane: CoordinatorHubTopReturnPaneParam;
    };

export type CoordinatorDrillInMode =
  | Extract<CoordinatorRightPaneMode, { readonly kind: "thread" | "file" }>
  | (Extract<CoordinatorRightPaneMode, { readonly kind: "diff" }> & {
      readonly returnPane: "thread";
    });

const VALID_PANES = new Set<CoordinatorHubPaneParam>([
  "board",
  "diff",
  "thread",
  "library",
  "context",
  "file",
]);

function nonEmptySearchString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function coordinatorFileBaseName(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/").replace(/\/+$/, "");
  const index = normalized.lastIndexOf("/");
  return index >= 0 ? normalized.slice(index + 1) || filePath : normalized || filePath;
}

export function validateCoordinatorHubSearch(raw: Record<string, unknown>): CoordinatorHubSearch {
  const rawPane = nonEmptySearchString(raw.pane);
  const pane =
    rawPane !== undefined && VALID_PANES.has(rawPane as CoordinatorHubPaneParam)
      ? (rawPane as CoordinatorHubPaneParam)
      : undefined;
  const workerEnv = nonEmptySearchString(raw.workerEnv);
  const workerId = nonEmptySearchString(raw.workerId);
  const filePath = nonEmptySearchString(raw.filePath);
  const fileEnv = nonEmptySearchString(raw.fileEnv);
  const fileThread = nonEmptySearchString(raw.fileThread);
  const fileTitle = nonEmptySearchString(raw.fileTitle);
  const rawReturnPane = nonEmptySearchString(raw.returnPane);
  const returnPane =
    rawReturnPane === "board" || rawReturnPane === "library" || rawReturnPane === "thread"
      ? rawReturnPane
      : undefined;
  const rawThreadReturnPane = nonEmptySearchString(raw.threadReturnPane);
  const threadReturnPane =
    rawThreadReturnPane === "board" || rawThreadReturnPane === "library"
      ? rawThreadReturnPane
      : undefined;

  return {
    ...(pane !== undefined ? { pane } : {}),
    ...(workerEnv !== undefined ? { workerEnv } : {}),
    ...(workerId !== undefined ? { workerId } : {}),
    ...(filePath !== undefined ? { filePath } : {}),
    ...(fileEnv !== undefined ? { fileEnv } : {}),
    ...(fileThread !== undefined ? { fileThread } : {}),
    ...(fileTitle !== undefined ? { fileTitle } : {}),
    ...(returnPane !== undefined ? { returnPane } : {}),
    ...(threadReturnPane !== undefined ? { threadReturnPane } : {}),
  };
}

export function parseCoordinatorRightPaneMode(
  search: CoordinatorHubSearch,
): CoordinatorRightPaneMode {
  if (search.pane === "library") return { kind: "library" };
  if (search.pane === "context") return { kind: "context" };
  if (search.pane === "diff" && search.workerEnv && search.workerId) {
    return {
      kind: "diff",
      workerRef: scopeThreadRef(
        EnvironmentId.make(search.workerEnv),
        ThreadId.make(search.workerId),
      ),
      ...(search.returnPane === "thread"
        ? {
            returnPane: "thread" as const,
            ...(search.threadReturnPane === "library"
              ? { threadReturnPane: "library" as const }
              : {}),
          }
        : {}),
    };
  }
  if (search.pane === "thread" && search.workerEnv && search.workerId) {
    return {
      kind: "thread",
      workerRef: scopeThreadRef(
        EnvironmentId.make(search.workerEnv),
        ThreadId.make(search.workerId),
      ),
      ...(search.returnPane === "library" ? { returnPane: "library" as const } : {}),
    };
  }
  if (search.pane === "file" && search.fileEnv && search.filePath) {
    const fileReturnPane: CoordinatorHubTopReturnPaneParam =
      search.returnPane === "board" || search.returnPane === "library"
        ? search.returnPane
        : "library";
    return {
      kind: "file",
      environmentId: EnvironmentId.make(search.fileEnv),
      ...(search.fileThread !== undefined ? { threadId: ThreadId.make(search.fileThread) } : {}),
      filePath: search.filePath,
      title: search.fileTitle ?? coordinatorFileBaseName(search.filePath),
      returnPane: fileReturnPane,
    };
  }
  return { kind: "board" };
}

export function serializeCoordinatorRightPaneMode(
  mode: CoordinatorRightPaneMode,
): CoordinatorHubSearch {
  switch (mode.kind) {
    case "board":
      return {};
    case "library":
      return { pane: "library" };
    case "context":
      return { pane: "context" };
    case "diff":
      return {
        pane: "diff",
        workerEnv: mode.workerRef.environmentId,
        workerId: mode.workerRef.threadId,
        ...(mode.returnPane === "thread"
          ? {
              returnPane: "thread" as const,
              ...(mode.threadReturnPane === "library"
                ? { threadReturnPane: "library" as const }
                : {}),
            }
          : {}),
      };
    case "thread":
      return {
        pane: "thread",
        workerEnv: mode.workerRef.environmentId,
        workerId: mode.workerRef.threadId,
        ...(mode.returnPane === "library" ? { returnPane: "library" } : {}),
      };
    case "file":
      return {
        pane: "file",
        fileEnv: mode.environmentId,
        ...(mode.threadId !== undefined ? { fileThread: mode.threadId } : {}),
        filePath: mode.filePath,
        ...(mode.title.length > 0 ? { fileTitle: mode.title } : {}),
        returnPane: mode.returnPane,
      };
  }
}

export function coordinatorRightPaneModeKey(mode: CoordinatorRightPaneMode): string {
  switch (mode.kind) {
    case "board":
    case "library":
    case "context":
      return mode.kind;
    case "diff":
      return mode.returnPane === "thread"
        ? `diff:${scopedThreadKey(mode.workerRef)}:thread:${mode.threadReturnPane ?? "board"}`
        : `diff:${scopedThreadKey(mode.workerRef)}`;
    case "thread":
      return `thread:${scopedThreadKey(mode.workerRef)}:${mode.returnPane ?? "board"}`;
    case "file":
      return `file:${mode.environmentId}:${mode.threadId ?? ""}:${mode.filePath}:${mode.title}:${mode.returnPane}`;
  }
}

export function isSameCoordinatorRightPaneMode(
  left: CoordinatorRightPaneMode,
  right: CoordinatorRightPaneMode,
): boolean {
  return coordinatorRightPaneModeKey(left) === coordinatorRightPaneModeKey(right);
}

export function isCoordinatorDrillInMode(
  mode: CoordinatorRightPaneMode,
): mode is CoordinatorDrillInMode {
  return (
    mode.kind === "thread" ||
    mode.kind === "file" ||
    (mode.kind === "diff" && mode.returnPane === "thread")
  );
}

export function shouldPushCoordinatorRightPaneMode(
  currentMode: CoordinatorRightPaneMode,
  nextMode: CoordinatorRightPaneMode,
): boolean {
  if (
    (nextMode.kind === "thread" || nextMode.kind === "file") &&
    (currentMode.kind === "board" ||
      currentMode.kind === "library" ||
      currentMode.kind === "context")
  ) {
    return true;
  }
  if (
    nextMode.kind === "diff" &&
    nextMode.returnPane === "thread" &&
    currentMode.kind === "thread"
  ) {
    return true;
  }
  return false;
}

export function coordinatorDrillInFallbackMode(
  mode: CoordinatorDrillInMode,
): CoordinatorRightPaneMode {
  switch (mode.kind) {
    case "file":
      return { kind: mode.returnPane };
    case "thread":
      return { kind: mode.returnPane ?? "board" };
    case "diff":
      return {
        kind: "thread",
        workerRef: mode.workerRef,
        ...(mode.threadReturnPane === "library" ? { returnPane: "library" as const } : {}),
      };
  }
}

export type CoordinatorDrillInHistoryState = HistoryState & {
  readonly __TSR_index?: number | undefined;
};

/**
 * Non-destructive check against the active TanStack Router history entry state. Because the marker
 * stays attached to the history entry, `library -> file -> back -> forward -> back` uses
 * `history.back()` cleanly both times without creating duplicate history stops.
 */
export function hasCoordinatorDrillIn(
  state: CoordinatorDrillInHistoryState | null | undefined,
  projectKey: string,
  mode: CoordinatorRightPaneMode,
): boolean {
  if (!state || !isCoordinatorDrillInMode(mode)) return false;
  if (typeof state.__TSR_index === "number" && state.__TSR_index <= 0) return false;
  const marker = state.coordinatorDrillIn;
  return (
    marker !== undefined &&
    marker.projectKey === projectKey &&
    marker.modeKey === coordinatorRightPaneModeKey(mode)
  );
}

export function clearCoordinatorDrillInHistoryState(previousState: HistoryState): HistoryState {
  if (previousState.coordinatorDrillIn === undefined) return previousState;
  const { coordinatorDrillIn: _removed, ...rest } = previousState;
  return rest;
}

export function nextCoordinatorRightPaneHistoryState(
  previousState: HistoryState,
  input: {
    readonly projectKey: string;
    readonly currentMode: CoordinatorRightPaneMode;
    readonly nextMode: CoordinatorRightPaneMode;
  },
): HistoryState {
  if (
    hasCoordinatorDrillIn(previousState, input.projectKey, input.currentMode) &&
    isCoordinatorDrillInMode(input.nextMode)
  ) {
    return {
      ...previousState,
      coordinatorDrillIn: {
        projectKey: input.projectKey,
        modeKey: coordinatorRightPaneModeKey(input.nextMode),
      },
    };
  }
  return clearCoordinatorDrillInHistoryState(previousState);
}

export function buildCoordinatorHubProjectGroups(
  projects: Parameters<typeof buildProjectGroups>[0]["projects"],
  groupingSettings: Parameters<typeof buildProjectGroups>[0]["settings"],
  preferredEnvironmentId: EnvironmentId | null,
): ReadonlyArray<CoordinatorHubProjectGroup> {
  return buildProjectGroups({
    projects,
    settings: groupingSettings,
    preferredEnvironmentId,
  }).map((group) => ({
    projectKey: group.key,
    memberProjectRefs: group.members.map(({ project }) => ({
      environmentId: project.environmentId,
      projectId: project.id,
    })),
  }));
}

export function resolveCoordinatorHubRouteFromState(input: {
  readonly threadRef: ScopedThreadRef;
  readonly threadShell?:
    | Pick<
        EnvironmentThreadShell,
        | "id"
        | "projectId"
        | "title"
        | "modelSelection"
        | "lineage"
        | "delegatedFrom"
        | "deletedAt"
        | "archivedAt"
      >
    | Pick<
        OrchestrationV2ThreadShell,
        | "id"
        | "projectId"
        | "title"
        | "modelSelection"
        | "lineage"
        | "delegatedFrom"
        | "deletedAt"
        | "archivedAt"
      >
    | null
    | undefined;
  readonly delegatedFrom?: OrchestrationV2DelegatedFrom | null | undefined;
}): CoordinatorHubRouteMatch | null {
  const projects = appAtomRegistry.get(environmentProjects.projectsAtom);
  const groupingSettings = selectProjectGroupingSettings(getClientSettings());
  const primaryEnvironmentId = readPrimaryEnvironmentId();
  const projectGroups = buildCoordinatorHubProjectGroups(
    projects,
    groupingSettings,
    primaryEnvironmentId,
  );
  const providersByEnvironment = appAtomRegistry.get(
    environmentPresentations.providersByEnvironmentAtom,
  );
  const serverConfigs = appAtomRegistry.get(environmentPresentations.serverConfigsAtom);
  const providerEntriesByEnvironment = deriveProviderEntriesByEnvironment(
    [...providersByEnvironment.entries()].map(([environmentId, providers]) => {
      const settings = serverConfigs.get(environmentId)?.settings;
      return settings === undefined
        ? ([environmentId, providers] as const)
        : ([environmentId, providers, settings] as const);
    }),
  );
  const bindings = useCoordinatorHubStore.getState().coordinatorByProjectKey;
  return resolveCoordinatorHubRouteForThread({
    threadRef: input.threadRef,
    threadShell: input.threadShell,
    delegatedFrom: input.delegatedFrom,
    providerEntriesByEnvironment,
    projectGroups,
    bindings,
  });
}

export function bindAndOpenCoordinatorHub(
  navigate: ReturnType<typeof useNavigate>,
  match: CoordinatorHubRouteMatch,
) {
  const store = useCoordinatorHubStore.getState();
  const existing = store.coordinatorByProjectKey[match.projectKey];
  if (
    existing?.environmentId !== match.threadRef.environmentId ||
    existing.threadId !== match.threadRef.threadId
  ) {
    store.setProjectCoordinator(match.projectKey, match.threadRef);
  }
  void navigate({
    to: "/coordinator/$projectKey",
    params: { projectKey: match.projectKey },
  });
}
