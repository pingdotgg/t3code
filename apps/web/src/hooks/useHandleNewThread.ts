import {
  scopedProjectKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import {
  DEFAULT_SERVER_SETTINGS,
  type ScopedProjectRef,
  type T3ProjectFile,
  type ThreadGroup,
  type ThreadId,
} from "@t3tools/contracts";
import { type AnyRouter, useRouter } from "@tanstack/react-router";
import { flushSync } from "react-dom";
import { useShallow } from "zustand/react/shallow";
import {
  composerDraftHasUserContent,
  markPromotedDraftThreadByRef,
  type DraftId,
  type DraftThreadEnvMode,
  type DraftThreadState,
  useComposerDraftStore,
} from "../composerDraftStore";
import { newDraftId, newThreadId } from "../lib/utils";
import { orderItemsByPreferredIds } from "../components/Sidebar.logic";
import {
  cancelDeferredRouterNavigation,
  clearPendingThreadNavigation,
  ensureOptimisticNavigationCancellation,
  schedulePostPaintRouterNavigation,
} from "../components/optimisticThreadNavigation";
import {
  deriveLogicalProjectKeyFromSettings,
  getProjectOrderKey,
  resolveGroupDefaultProject,
  selectProjectGroupingSettings,
  type ProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { resolveNewThreadEnvMode, resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  readProjects,
  readThreadShell,
  readThreadShells,
  useProjects,
  useQuietThreadShell,
} from "../state/entities";
import {
  draftModelSelectionApplies,
  hasExplicitComposerModelSelection,
  resolveNewDraftStartFromOrigin,
  resolveNewThreadModelSelectionOverride,
  threadHasStarted,
} from "../lib/chatThreadActions";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { trackPendingWorkspaceDefault } from "../lib/draftWorkspaceDefaults";
import { peekT3ProjectFile, readT3ProjectFile } from "../lib/t3ProjectFileDefaults";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentSummaries } from "../state/presentation";
import { environmentServerConfigsAtom } from "../state/server";
import { resolveThreadRouteTarget } from "../threadRoutes";
import { legacyProjectCwdPreferenceKey, useUiStateStore } from "../uiStateStore";
import { getClientSettings, useClientSettings } from "./useSettings";
import { getLocalStorageItem, useLocalStorage } from "./useLocalStorage";
import * as Schema from "effect/Schema";
import { useAtomValue } from "@effect/atom-react";
import { defaultProjectFallbackReadyAtom } from "../state/projects";
import { useThreadRouteTarget } from "./useThreadRouteTarget";
import { readUnloadedThreadCount } from "../state/olderSettledShelf";
import { resolveProjectDefaultProviderModelSelection } from "../providerInstances";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";

export const LAST_USED_PROJECT_STORAGE_KEY = "t3code:last-used-project:v1";
export const lastUsedProjectKeySchema = Schema.NullOr(Schema.String);

export function readLastUsedProjectKey(): string | null {
  try {
    return getLocalStorageItem(LAST_USED_PROJECT_STORAGE_KEY, lastUsedProjectKeySchema);
  } catch {
    return null;
  }
}

interface NewThreadWorkspaceOptions {
  branch?: string | null;
  worktreePath?: string | null;
  envMode?: DraftThreadEnvMode;
  startFromOrigin?: boolean;
  workspaceExplicit?: boolean;
}

function pickExplicitWorkspaceOptions(options: NewThreadWorkspaceOptions | undefined) {
  return {
    ...(options?.branch !== undefined ? { branch: options.branch } : {}),
    ...(options?.worktreePath !== undefined ? { worktreePath: options.worktreePath } : {}),
    ...(options?.envMode !== undefined ? { envMode: options.envMode } : {}),
    ...(options?.startFromOrigin !== undefined ? { startFromOrigin: options.startFromOrigin } : {}),
    ...(options?.envMode !== undefined || options?.startFromOrigin !== undefined
      ? { workspaceExplicit: true }
      : {}),
  };
}

export function useNewThreadHandler() {
  return createNewThreadHandler(useRouter());
}

export type NewThreadHandler = ReturnType<typeof createNewThreadHandler>;

function routeTargetKey(target: ReturnType<typeof resolveThreadRouteTarget>): string | null {
  if (target === null) return null;
  return target.kind === "draft"
    ? `draft:${target.draftId}`
    : `server:${target.threadRef.environmentId}:${target.threadRef.threadId}`;
}

export function createNewThreadHandler(router: AnyRouter) {
  ensureOptimisticNavigationCancellation(router);
  const getCurrentRouteTarget = () => {
    const currentRouteParams = router.state.matches[router.state.matches.length - 1]?.params ?? {};
    return resolveThreadRouteTarget(currentRouteParams);
  };

  const navigateOpenedDraft = (
    targetDraftId: DraftId,
    useOptimisticNavigation: boolean,
    replace: boolean,
  ) => {
    const draftState = useComposerDraftStore.getState();
    const pending = draftState.pendingDraftNavigation;
    if (
      useOptimisticNavigation
        ? pending !== undefined && pending?.draftId !== targetDraftId
        : pending !== undefined && pending !== null && pending.draftId !== targetDraftId
    ) {
      return;
    }
    const session = draftState.getDraftSession(targetDraftId);
    if (session !== null) {
      if (
        session.promotedTo != null &&
        draftState.isBackgroundDraftSubmission?.(session.promotedTo) === true
      ) {
        return;
      }
      return Promise.resolve(
        router.navigate({
          to: "/draft/$draftId",
          params: { draftId: targetDraftId },
          replace,
        }),
      ).finally(() => {
        useComposerDraftStore.getState().clearPendingDraftNavigation?.(targetDraftId);
      });
    }
    const promotedRedirect = draftState.getPromotedDraftRedirect?.(targetDraftId) ?? null;
    if (
      promotedRedirect !== null &&
      draftState.isBackgroundDraftSubmission?.(promotedRedirect) !== true
    ) {
      return Promise.resolve(
        router.navigate({
          to: "/$environmentId/$threadId",
          params: {
            environmentId: promotedRedirect.environmentId,
            threadId: promotedRedirect.threadId,
          },
          replace,
        }),
      ).finally(() => {
        useComposerDraftStore.getState().clearPendingDraftNavigation?.(targetDraftId);
      });
    }
    return;
  };

  return (
    projectRef: ScopedProjectRef,
    options?: {
      branch?: string | null;
      worktreePath?: string | null;
      envMode?: DraftThreadEnvMode;
      startFromOrigin?: boolean;
      replace?: boolean;
      /** Composer text for the draft, set before it shows. A draft with user text keeps it. */
      prompt?: string;
      /**
       * Opens the project's draft for this thread group, which joins the group when sent. It is
       * never the project's ordinary draft, and an ordinary call never opens or changes it.
       */
      group?: ThreadGroup;
    },
  ): Promise<{ draftId: DraftId; threadId: ThreadId } | null> => {
    const projects = readProjects();
    const projectGroupingSettings = selectProjectGroupingSettings(getClientSettings());
    // Read at call time; status pushes replace the config map and would recreate every sidebar handler.
    const environmentServerConfigs = appAtomRegistry.get(environmentServerConfigsAtom);
    const targetServerSettings =
      environmentServerConfigs.get(projectRef.environmentId)?.settings ?? DEFAULT_SERVER_SETTINGS;
    const {
      getComposerDraft,
      getDraftSessionByLogicalProjectKey,
      getDraftSession,
      getDraftThread,
      openDraftThread,
    } = useComposerDraftStore.getState();
    const currentRouteTarget = getCurrentRouteTarget();
    const carrySourceShell =
      currentRouteTarget?.kind === "server" ? readThreadShell(currentRouteTarget.threadRef) : null;
    const carrySourceDraft =
      currentRouteTarget?.kind === "draft" ? getDraftSession(currentRouteTarget.draftId) : null;
    const carrySourceComposer = currentRouteTarget
      ? getComposerDraft(
          currentRouteTarget.kind === "server"
            ? currentRouteTarget.threadRef
            : currentRouteTarget.draftId,
        )
      : null;
    const composerActiveProvider = draftModelSelectionApplies(
      carrySourceComposer,
      threadHasStarted(carrySourceShell),
    )
      ? (carrySourceComposer?.activeProvider ?? null)
      : null;
    const composerModelSelection = composerActiveProvider
      ? (carrySourceComposer?.modelSelectionByProvider[composerActiveProvider] ?? null)
      : null;
    const carryModelSelection = composerModelSelection ?? carrySourceShell?.modelSelection ?? null;
    const carryInteractionMode =
      carrySourceComposer?.interactionMode ??
      carrySourceShell?.interactionMode ??
      carrySourceDraft?.interactionMode ??
      null;
    const project = projects.find(
      (candidate) =>
        candidate.id === projectRef.projectId &&
        candidate.environmentId === projectRef.environmentId,
    );
    const projectSettings = resolveProjectSettings(
      targetServerSettings,
      project?.id ?? null,
      project,
    );
    const configuredDefaultModelSelection = projectSettings.settings.defaultModelSelection ?? null;
    const fallbackResolution = resolveNewThreadModelSelection({
      defaultSelection:
        configuredDefaultModelSelection ??
        (carryModelSelection || useComposerDraftStore.getState().stickyActiveProvider !== null
          ? null
          : resolveProjectDefaultProviderModelSelection(
              environmentServerConfigs.get(projectRef.environmentId)?.providers ?? [],
              targetServerSettings,
              projectRef.projectId,
            )),
      fallbackSelection: targetServerSettings.fallbackModelSelection ?? null,
      providers: environmentServerConfigs.get(projectRef.environmentId)?.providers ?? [],
      settings: targetServerSettings,
      projectId: projectRef.projectId,
      now: Date.now(),
    });
    const projectDefaultModelSelection = fallbackResolution.fallback
      ? fallbackResolution.selection
      : configuredDefaultModelSelection;
    const defaultRuntimeMode = projectSettings.settings.defaultRuntimeMode;
    const resolveModelSelectionOverride = (destinationDraftId: DraftId) =>
      resolveNewThreadModelSelectionOverride({
        projectDefaultSelection: projectDefaultModelSelection ?? null,
        carrySelection: carryModelSelection,
        carrySourceDraftId:
          currentRouteTarget?.kind === "draft" ? currentRouteTarget.draftId : null,
        destinationDraftId,
      });
    let cachedProjectHasThreads: boolean | undefined;
    const projectHasThreads = () => {
      if (cachedProjectHasThreads === undefined) {
        cachedProjectHasThreads =
          readThreadShells().some(
            (thread) =>
              thread.environmentId === projectRef.environmentId &&
              thread.projectId === projectRef.projectId,
          ) ||
          readUnloadedThreadCount(
            [{ environmentId: projectRef.environmentId, id: projectRef.projectId }],
            [],
          ) > 0;
      }
      return cachedProjectHasThreads;
    };
    const envModeFor = (projectFile: T3ProjectFile | null): DraftThreadEnvMode =>
      resolveNewThreadEnvMode({
        projectSettings: resolveProjectSettings(
          targetServerSettings,
          project?.id ?? null,
          project,
          projectFile,
        ),
        workspaceRoot: project?.workspaceRoot ?? null,
        newProjectsRoot: environmentServerConfigs.get(projectRef.environmentId)?.newProjectsRoot,
        projectHasThreads: projectHasThreads(),
      });
    const startFromOriginFor = (envMode: DraftThreadEnvMode) =>
      resolveNewDraftStartFromOrigin({
        envMode,
        newWorktreesStartFromOrigin: projectSettings.settings.newWorktreesStartFromOrigin,
      });
    // The draft opens without waiting on t3.json: a cold read takes seconds on a loaded host.
    // Its workspace default lands afterwards unless the user picked a workspace or sent first.
    const resolveDefaultEnvMode = () => {
      // Environment queries wait for a connection, so an offline machine's file is never read.
      const consultProjectFile =
        project !== undefined &&
        projectSettings.settings.defaultThreadEnvMode === null &&
        appAtomRegistry
          .get(environmentSummaries.connectedEnvironmentIdsAtom)
          .includes(project.environmentId);
      if (!consultProjectFile) return { envMode: envModeFor(null), applyProjectFile: () => {} };
      const cachedProjectFile = peekT3ProjectFile(project.environmentId, project.workspaceRoot);
      if (cachedProjectFile !== undefined) {
        return { envMode: envModeFor(cachedProjectFile), applyProjectFile: () => {} };
      }
      const envMode = envModeFor(null);
      const applyProjectFile = (draftId: DraftId) => {
        const projectFileRead = readT3ProjectFile(project.environmentId, project.workspaceRoot);
        trackPendingWorkspaceDefault(
          draftId,
          projectRef,
          { envMode, startFromOrigin: startFromOriginFor(envMode) },
          projectFileRead.then((projectFile) => {
            const nextEnvMode = envModeFor(projectFile);
            return { envMode: nextEnvMode, startFromOrigin: startFromOriginFor(nextEnvMode) };
          }),
        );
      };
      return { envMode, applyProjectFile };
    };
    const logicalProjectKey = project
      ? deriveLogicalProjectKeyFromSettings(project, projectGroupingSettings)
      : scopedProjectKey(projectRef);
    const hasBranchOption = options?.branch !== undefined;
    const hasWorktreePathOption = options?.worktreePath !== undefined;
    const hasEnvModeOption = options?.envMode !== undefined;
    const hasStartFromOriginOption = options?.startFromOrigin !== undefined;
    const group = options?.group;
    const storedDraftThread = getDraftSessionByLogicalProjectKey(logicalProjectKey, group?.id);
    const storedDraftThreadRef = storedDraftThread
      ? scopeThreadRef(storedDraftThread.environmentId, storedDraftThread.threadId)
      : null;
    const isStoredDraftSubmitting =
      storedDraftThread !== null &&
      useComposerDraftStore.getState().isDraftThreadSubmitting?.(storedDraftThread.draftId) ===
        true;
    const reusableStoredDraftThread =
      storedDraftThread !== null &&
      storedDraftThread.promotedTo == null &&
      !isStoredDraftSubmitting &&
      storedDraftThreadRef !== null &&
      readThreadShell(storedDraftThreadRef) === null
        ? storedDraftThread
        : null;
    if (storedDraftThreadRef && reusableStoredDraftThread === null && !isStoredDraftSubmitting) {
      markPromotedDraftThreadByRef(storedDraftThreadRef);
    }
    const emptyStoredDraftThread =
      reusableStoredDraftThread &&
      !composerDraftHasUserContent(getComposerDraft(reusableStoredDraftThread.draftId))
        ? reusableStoredDraftThread
        : null;
    const latestActiveDraftThread: DraftThreadState | null = currentRouteTarget
      ? currentRouteTarget.kind === "server"
        ? getDraftThread(currentRouteTarget.threadRef)
        : getDraftSession(currentRouteTarget.draftId)
      : null;
    if (emptyStoredDraftThread) {
      return (async () => {
        const isDraftAlreadyOpen =
          currentRouteTarget?.kind === "draft" &&
          currentRouteTarget.draftId === emptyStoredDraftThread.draftId;
        const hasExplicitWorkspaceOption =
          hasBranchOption || hasWorktreePathOption || hasEnvModeOption || hasStartFromOriginOption;
        let workspaceContext: NewThreadWorkspaceOptions | null = null;
        let applyProjectFile: ((draftId: DraftId) => void) | null = null;
        if (hasExplicitWorkspaceOption) {
          workspaceContext = pickExplicitWorkspaceOptions(options);
        } else if (!isDraftAlreadyOpen) {
          const defaultEnvMode = resolveDefaultEnvMode();
          applyProjectFile = defaultEnvMode.applyProjectFile;
          workspaceContext = {
            branch: null,
            worktreePath: null,
            envMode: defaultEnvMode.envMode,
            startFromOrigin: startFromOriginFor(defaultEnvMode.envMode),
            workspaceExplicit: false,
          };
        }
        const shouldApplySticky =
          !isDraftAlreadyOpen ||
          !hasExplicitComposerModelSelection(getComposerDraft(emptyStoredDraftThread.draftId));
        const modelSelectionOverride = shouldApplySticky
          ? resolveModelSelectionOverride(emptyStoredDraftThread.draftId)
          : null;
        const sharedDraftThreadFields = {
          ...workspaceContext,
          ...(!isDraftAlreadyOpen ? { runtimeMode: defaultRuntimeMode } : {}),
          ...(carryInteractionMode ? { interactionMode: carryInteractionMode } : {}),
        };
        const useOptimisticNavigation = currentRouteTarget !== null && !isDraftAlreadyOpen;
        const openDraftInput = {
          logicalProjectKey,
          projectRef,
          draftId: emptyStoredDraftThread.draftId,
          contextUpdate: workspaceContext ? sharedDraftThreadFields : null,
          draftThreadOptions: {
            threadId: emptyStoredDraftThread.threadId,
            ...sharedDraftThreadFields,
            // Also takes the group's current name.
            ...(group ? { group } : {}),
          },
          applySticky: shouldApplySticky,
          modelSelectionOverride,
          seedPrompt: options?.prompt,
          ...(useOptimisticNavigation
            ? { optimisticNavigation: { fromRouteKey: routeTargetKey(currentRouteTarget) } }
            : {}),
        };
        // Remapping physical projects clears workspace context; preserve the branch and worktree.
        // Commit the optimistic draft switch before paint so keystrokes right after Ctrl+N land in the new draft.
        cancelDeferredRouterNavigation();
        if (useOptimisticNavigation) {
          flushSync(() => {
            clearPendingThreadNavigation();
            openDraftThread(openDraftInput);
          });
        } else {
          clearPendingThreadNavigation();
          useComposerDraftStore.getState().clearPendingDraftNavigation?.();
          openDraftThread(openDraftInput);
        }
        applyProjectFile?.(emptyStoredDraftThread.draftId);
        const opened = {
          draftId: emptyStoredDraftThread.draftId,
          threadId: emptyStoredDraftThread.threadId,
        };
        const routeTargetAfterWrites = getCurrentRouteTarget();
        if (
          routeTargetAfterWrites?.kind === "draft" &&
          routeTargetAfterWrites.draftId === emptyStoredDraftThread.draftId
        ) {
          useComposerDraftStore
            .getState()
            .clearPendingDraftNavigation?.(emptyStoredDraftThread.draftId);
          return opened;
        }
        const runNavigation = () =>
          navigateOpenedDraft(
            emptyStoredDraftThread.draftId,
            useOptimisticNavigation,
            options?.replace ?? false,
          );
        if (useOptimisticNavigation) {
          await schedulePostPaintRouterNavigation(runNavigation, { minDelayMs: 220 });
        } else {
          await runNavigation();
        }
        return opened;
      })();
    }

    if (
      latestActiveDraftThread &&
      currentRouteTarget?.kind === "draft" &&
      latestActiveDraftThread.logicalProjectKey === logicalProjectKey &&
      // An open group draft stays that group's draft; an ordinary draft does not become one.
      latestActiveDraftThread.group?.id === group?.id &&
      latestActiveDraftThread.promotedTo == null &&
      useComposerDraftStore.getState().isDraftThreadSubmitting?.(currentRouteTarget.draftId) !==
        true &&
      !composerDraftHasUserContent(getComposerDraft(currentRouteTarget.draftId))
    ) {
      const explicitWorkspaceOptions =
        hasBranchOption || hasWorktreePathOption || hasEnvModeOption || hasStartFromOriginOption
          ? pickExplicitWorkspaceOptions(options)
          : null;
      openDraftThread({
        logicalProjectKey,
        projectRef,
        draftId: currentRouteTarget.draftId,
        contextUpdate: explicitWorkspaceOptions,
        draftThreadOptions: {
          threadId: latestActiveDraftThread.threadId,
          createdAt: latestActiveDraftThread.createdAt,
          runtimeMode: latestActiveDraftThread.runtimeMode,
          interactionMode: latestActiveDraftThread.interactionMode,
          ...explicitWorkspaceOptions,
        },
        seedPrompt: options?.prompt,
      });
      return Promise.resolve({
        draftId: currentRouteTarget.draftId,
        threadId: latestActiveDraftThread.threadId,
      });
    }

    const draftId = newDraftId();
    const threadId = newThreadId();
    const createdAt = new Date().toISOString();
    return (async () => {
      const defaultEnvMode = options?.envMode === undefined ? resolveDefaultEnvMode() : null;
      const initialEnvMode = options?.envMode ?? defaultEnvMode?.envMode ?? "local";
      const useOptimisticNavigation = currentRouteTarget !== null;
      const openDraftInput = {
        logicalProjectKey,
        projectRef,
        draftId,
        draftThreadOptions: {
          threadId,
          createdAt,
          branch: options?.branch ?? null,
          worktreePath: options?.worktreePath ?? null,
          envMode: initialEnvMode,
          startFromOrigin: options?.startFromOrigin ?? startFromOriginFor(initialEnvMode),
          ...(options?.envMode !== undefined || options?.startFromOrigin !== undefined
            ? { workspaceExplicit: true }
            : {}),
          runtimeMode: defaultRuntimeMode,
          ...(carryInteractionMode ? { interactionMode: carryInteractionMode } : {}),
          ...(group ? { group } : {}),
        },
        applySticky: true,
        modelSelectionOverride: resolveModelSelectionOverride(draftId),
        seedPrompt: options?.prompt,
        ...(useOptimisticNavigation
          ? { optimisticNavigation: { fromRouteKey: routeTargetKey(currentRouteTarget) } }
          : {}),
      };
      cancelDeferredRouterNavigation();
      if (useOptimisticNavigation) {
        flushSync(() => {
          clearPendingThreadNavigation();
          openDraftThread(openDraftInput);
        });
      } else {
        clearPendingThreadNavigation();
        useComposerDraftStore.getState().clearPendingDraftNavigation?.();
        openDraftThread(openDraftInput);
      }
      defaultEnvMode?.applyProjectFile(draftId);
      const runNavigation = () =>
        navigateOpenedDraft(draftId, useOptimisticNavigation, options?.replace ?? false);
      if (useOptimisticNavigation) {
        await schedulePostPaintRouterNavigation(runNavigation, { minDelayMs: 220 });
      } else {
        await runNavigation();
      }
      return { draftId, threadId };
    })();
  };
}

export function resolveDefaultProjectRef(
  projects: ReadonlyArray<EnvironmentProject>,
  projectOrder: readonly string[],
  lastUsedProjectKey: string | null,
  fallbackReady = true,
  groupingSettings?: ProjectGroupingSettings,
): ScopedProjectRef | null {
  const lastUsed = projects.find(
    (project) =>
      project.archivedAt == null &&
      scopedProjectKey(scopeProjectRef(project.environmentId, project.id)) === lastUsedProjectKey,
  );
  if (lastUsed) return scopeProjectRef(lastUsed.environmentId, lastUsed.id);
  if (!fallbackReady) return null;
  const liveProjects = projects.filter((project) => project.archivedAt == null);
  const [firstProject] = orderItemsByPreferredIds({
    items: liveProjects,
    preferredIds: projectOrder,
    getId: getProjectOrderKey,
    getPreferenceIds: (project) => [
      getProjectOrderKey(project),
      legacyProjectCwdPreferenceKey(project.workspaceRoot),
    ],
  });
  if (!firstProject) return null;
  const defaultProject = groupingSettings
    ? resolveGroupDefaultProject(firstProject, liveProjects, groupingSettings)
    : firstProject;
  return scopeProjectRef(defaultProject.environmentId, defaultProject.id);
}

export function useHandleNewThread() {
  const projectOrder = useUiStateStore((store) => store.projectOrder);
  const [lastUsedProjectKey] = useLocalStorage(
    LAST_USED_PROJECT_STORAGE_KEY,
    null,
    lastUsedProjectKeySchema,
  );
  const defaultProjectFallbackReady = useAtomValue(
    defaultProjectFallbackReadyAtom(lastUsedProjectKey),
  );
  const routeTarget = useThreadRouteTarget();
  const routeThreadRef = routeTarget?.kind === "server" ? routeTarget.threadRef : null;
  const routeDraftId = routeTarget?.kind === "draft" ? routeTarget.draftId : null;
  const activeThread = useQuietThreadShell(routeThreadRef);
  const activeDraftThread = useComposerDraftStore(
    useShallow((store) => {
      const draft = routeTarget
        ? routeTarget.kind === "server"
          ? store.getDraftThread(routeTarget.threadRef)
          : store.getDraftSession(routeTarget.draftId)
        : null;
      return draft
        ? {
            environmentId: draft.environmentId,
            projectId: draft.projectId,
            threadId: draft.threadId,
            worktreePath: draft.worktreePath,
          }
        : null;
    }),
  );
  const projects = useProjects();
  const handleNewThread = useNewThreadHandler();
  const groupingSettings = useClientSettings(selectProjectGroupingSettings);
  const defaultProjectRef = resolveDefaultProjectRef(
    projects,
    projectOrder,
    lastUsedProjectKey,
    defaultProjectFallbackReady,
    groupingSettings,
  );

  return {
    activeDraftThread,
    activeThread,
    defaultProjectRef,
    defaultProjectFallbackReady,
    handleNewThread,
    routeDraftId,
    routeThreadRef,
  };
}
