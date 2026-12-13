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
import type { useNavigate } from "@tanstack/react-router";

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
export type CoordinatorHubReturnPaneParam = "board" | "library";

export interface CoordinatorHubSearch {
  readonly pane?: CoordinatorHubPaneParam | undefined;
  readonly workerEnv?: string | undefined;
  readonly workerId?: string | undefined;
  readonly filePath?: string | undefined;
  readonly fileEnv?: string | undefined;
  readonly fileTitle?: string | undefined;
  readonly returnPane?: CoordinatorHubReturnPaneParam | undefined;
}

export type CoordinatorRightPaneMode =
  | { readonly kind: "board" }
  | { readonly kind: "diff"; readonly workerRef: ScopedThreadRef }
  | {
      readonly kind: "thread";
      readonly workerRef: ScopedThreadRef;
      readonly returnPane?: CoordinatorHubReturnPaneParam | undefined;
    }
  | { readonly kind: "library" }
  | { readonly kind: "context" }
  | {
      readonly kind: "file";
      readonly environmentId: EnvironmentId;
      readonly filePath: string;
      readonly title: string;
      readonly returnPane: CoordinatorHubReturnPaneParam;
    };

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
  const fileTitle = nonEmptySearchString(raw.fileTitle);
  const rawReturnPane = nonEmptySearchString(raw.returnPane);
  const returnPane =
    rawReturnPane === "board" || rawReturnPane === "library" ? rawReturnPane : undefined;

  return {
    ...(pane !== undefined ? { pane } : {}),
    ...(workerEnv !== undefined ? { workerEnv } : {}),
    ...(workerId !== undefined ? { workerId } : {}),
    ...(filePath !== undefined ? { filePath } : {}),
    ...(fileEnv !== undefined ? { fileEnv } : {}),
    ...(fileTitle !== undefined ? { fileTitle } : {}),
    ...(returnPane !== undefined ? { returnPane } : {}),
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
    return {
      kind: "file",
      environmentId: EnvironmentId.make(search.fileEnv),
      filePath: search.filePath,
      title: search.fileTitle ?? coordinatorFileBaseName(search.filePath),
      returnPane: search.returnPane ?? "library",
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
      return `diff:${scopedThreadKey(mode.workerRef)}`;
    case "thread":
      return `thread:${scopedThreadKey(mode.workerRef)}:${mode.returnPane ?? "board"}`;
    case "file":
      return `file:${mode.environmentId}:${mode.filePath}:${mode.title}:${mode.returnPane}`;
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
): mode is Extract<CoordinatorRightPaneMode, { readonly kind: "thread" | "file" }> {
  return mode.kind === "thread" || mode.kind === "file";
}

// Tracks drill-in entries pushed during this session so in-page back can call history.back()
// without leaving the app on deep links or creating duplicate back stops.
const pushedDrillInEntries = new Set<string>();
const MAX_PUSHED_DRILL_IN_ENTRIES = 50;

function drillInEntryKey(projectKey: string, historyIndex: number, mode: CoordinatorRightPaneMode) {
  return `${projectKey}\0${historyIndex}\0${coordinatorRightPaneModeKey(mode)}`;
}

export function recordCoordinatorDrillIn(
  projectKey: string,
  historyIndex: number,
  mode: CoordinatorRightPaneMode,
) {
  pushedDrillInEntries.add(drillInEntryKey(projectKey, historyIndex, mode));
  while (pushedDrillInEntries.size > MAX_PUSHED_DRILL_IN_ENTRIES) {
    const oldest = pushedDrillInEntries.values().next().value;
    if (oldest === undefined) break;
    pushedDrillInEntries.delete(oldest);
  }
}

export function replaceCoordinatorDrillIn(
  projectKey: string,
  historyIndex: number,
  previousMode: CoordinatorRightPaneMode,
  nextMode: CoordinatorRightPaneMode,
) {
  const previousKey = drillInEntryKey(projectKey, historyIndex, previousMode);
  if (!pushedDrillInEntries.delete(previousKey)) return;
  if (isCoordinatorDrillInMode(nextMode)) {
    recordCoordinatorDrillIn(projectKey, historyIndex, nextMode);
  }
}

export function consumeCoordinatorDrillIn(
  projectKey: string,
  historyIndex: number,
  mode: CoordinatorRightPaneMode,
): boolean {
  return pushedDrillInEntries.delete(drillInEntryKey(projectKey, historyIndex, mode));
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
