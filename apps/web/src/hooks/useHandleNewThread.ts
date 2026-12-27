import {
  scopedProjectKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type { T3ProjectFile } from "@t3tools/contracts/t3ProjectFile";
import { type AnyRouter, useRouter } from "@tanstack/react-router";
import {
  composerDraftHasUserContent,
  markPromotedDraftThreadByRef,
  type DraftId,
  type DraftThreadEnvMode,
  type DraftThreadState,
  useComposerDraftStore,
} from "../composerDraftStore";
import { hasPendingKeys } from "../components/chat/pendingKeys";
import { countPreparingComposerImages } from "../components/chat/preparingComposerImages";
import { newDraftId, newThreadId } from "../lib/utils";
import { orderItemsByPreferredIds } from "../components/Sidebar.logic";
import { hasActiveSandboxDispatch } from "../components/chat/sandboxDispatchStore";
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
import { localEnvironmentIdAtom, primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import {
  readLastUsedNonSandboxEnvironmentId,
  readSandboxEnvironmentIds,
  useSandboxEnvironmentIds,
} from "../state/sandbox";
import { resolvePreferredNewThreadProjectRef } from "../state/sandbox.logic";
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

function readLocalEnvironmentIdFromRegistry(): EnvironmentId | null {
  const rawLocal = appAtomRegistry.get(localEnvironmentIdAtom);
  if (typeof rawLocal === "string") {
    return rawLocal as EnvironmentId;
  }
  const rawPrimary = appAtomRegistry.get(primaryEnvironmentIdAtom);
  return typeof rawPrimary === "string" ? (rawPrimary as EnvironmentId) : null;
}

function readDefaultNewThreadEnvironmentId(): EnvironmentId | null {
  const environmentId = getClientSettings().newThreadEnvironmentId ?? null;
  if (environmentId === null) return null;
  const connected = appAtomRegistry.get(environmentSummaries.connectedEnvironmentIdsAtom);
  return connected.includes(environmentId) ? environmentId : null;
}

export function preferPrimaryEnvironmentProjectRef(input: {
  readonly projectRef: ScopedProjectRef;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly defaultEnvironmentId?: EnvironmentId | null;
  readonly sandboxEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly lastUsedNonSandboxEnvironmentId?: EnvironmentId | null;
  readonly groupingSettings: ProjectGroupingSettings;
  readonly preserveEnvironment?: boolean | undefined;
}): ScopedProjectRef {
  return resolvePreferredNewThreadProjectRef({
    projectRef: input.projectRef,
    projects: input.projects,
    localEnvironmentId: input.primaryEnvironmentId,
    defaultEnvironmentId: input.defaultEnvironmentId ?? null,
    ...(input.sandboxEnvironmentIds ? { sandboxEnvironmentIds: input.sandboxEnvironmentIds } : {}),
    ...(input.lastUsedNonSandboxEnvironmentId !== undefined
      ? { lastUsedNonSandboxEnvironmentId: input.lastUsedNonSandboxEnvironmentId }
      : {}),
    groupingSettings: input.groupingSettings,
    preserveEnvironment: input.preserveEnvironment,
  });
}

export function createNewThreadHandler(router: AnyRouter) {
  const getCurrentRouteTarget = () => {
    const currentRouteParams = router.state.matches[router.state.matches.length - 1]?.params ?? {};
    return resolveThreadRouteTarget(currentRouteParams);
  };

  return (
    projectRef: ScopedProjectRef,
    options?: {
      branch?: string | null;
      worktreePath?: string | null;
      envMode?: DraftThreadEnvMode;
      startFromOrigin?: boolean;
      replace?: boolean;
      preserveEnvironment?: boolean;
      /** Keeps Auto routing from moving the draft off the machine `projectRef` names. */
      environmentSelection?: "manual";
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
    const localEnvironmentId = readLocalEnvironmentIdFromRegistry();
    const sandboxEnvironmentIds = readSandboxEnvironmentIds(localEnvironmentId);
    const lastUsedNonSandboxEnvironmentId = readLastUsedNonSandboxEnvironmentId();
    const preserveEnvironment =
      options?.preserveEnvironment === true || options?.environmentSelection === "manual";
    const targetProjectRef = preferPrimaryEnvironmentProjectRef({
      projectRef,
      projects,
      primaryEnvironmentId: localEnvironmentId,
      defaultEnvironmentId: readDefaultNewThreadEnvironmentId(),
      sandboxEnvironmentIds,
      lastUsedNonSandboxEnvironmentId,
      groupingSettings: projectGroupingSettings,
      preserveEnvironment,
    });
    const normalizedOptions =
      options && targetProjectRef.environmentId !== projectRef.environmentId && options.worktreePath
        ? { ...options, worktreePath: null }
        : options;
    const shouldResetSandboxTarget = !preserveEnvironment;
    // Read at call time; status pushes replace the config map and would recreate every sidebar handler.
    const environmentServerConfigs = appAtomRegistry.get(environmentServerConfigsAtom);
    const targetServerSettings =
      environmentServerConfigs.get(targetProjectRef.environmentId)?.settings ??
      DEFAULT_SERVER_SETTINGS;
    const {
      getComposerDraft,
      getDraftSessionByLogicalProjectKey,
      getDraftSession,
      getDraftThread,
      applyStickyState,
      setDraftThreadContext,
      setLogicalProjectDraftThreadId,
      setModelSelection,
      setPrompt,
    } = useComposerDraftStore.getState();
    const hasContent = (id: DraftId) =>
      hasPendingKeys(id) ||
      countPreparingComposerImages(id) > 0 ||
      composerDraftHasUserContent(getComposerDraft(id));
    // Never over text the user wrote: a draft can gain some while this awaits.
    const seedPrompt = (draftId: DraftId) => {
      if (options?.prompt === undefined) return;
      if (hasContent(draftId)) return;
      setPrompt(draftId, options.prompt);
    };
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
        candidate.id === targetProjectRef.projectId &&
        candidate.environmentId === targetProjectRef.environmentId,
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
              environmentServerConfigs.get(targetProjectRef.environmentId)?.providers ?? [],
              targetServerSettings,
              targetProjectRef.projectId,
            )),
      fallbackSelection: targetServerSettings.fallbackModelSelection ?? null,
      providers: environmentServerConfigs.get(targetProjectRef.environmentId)?.providers ?? [],
      settings: targetServerSettings,
      projectId: targetProjectRef.projectId,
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
    const envModeFor = (projectFile: T3ProjectFile | null): DraftThreadEnvMode =>
      resolveNewThreadEnvMode({
        projectSettings: resolveProjectSettings(
          targetServerSettings,
          project?.id ?? null,
          project,
          projectFile,
        ),
        workspaceRoot: project?.workspaceRoot ?? null,
        newProjectsRoot: environmentServerConfigs.get(targetProjectRef.environmentId)
          ?.newProjectsRoot,
        projectHasThreads:
          readThreadShells().some(
            (thread) =>
              thread.environmentId === targetProjectRef.environmentId &&
              thread.projectId === targetProjectRef.projectId,
          ) ||
          readUnloadedThreadCount(
            [{ environmentId: targetProjectRef.environmentId, id: targetProjectRef.projectId }],
            [],
          ) > 0,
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
      const projectFileRead = readT3ProjectFile(project.environmentId, project.workspaceRoot);
      const cachedProjectFile = peekT3ProjectFile(project.environmentId, project.workspaceRoot);
      if (cachedProjectFile !== undefined) {
        return { envMode: envModeFor(cachedProjectFile), applyProjectFile: () => {} };
      }
      const envMode = envModeFor(null);
      const applyProjectFile = (draftId: DraftId) => {
        trackPendingWorkspaceDefault(
          draftId,
          targetProjectRef,
          { envMode, startFromOrigin: startFromOriginFor(envMode) },
          projectFileRead.then((projectFile) => {
            const envMode = envModeFor(projectFile);
            return { envMode, startFromOrigin: startFromOriginFor(envMode) };
          }),
        );
      };
      return { envMode, applyProjectFile };
    };
    const logicalProjectKey = project
      ? deriveLogicalProjectKeyFromSettings(project, projectGroupingSettings)
      : scopedProjectKey(targetProjectRef);
    const hasBranchOption = normalizedOptions?.branch !== undefined;
    const hasWorktreePathOption = normalizedOptions?.worktreePath !== undefined;
    const hasEnvModeOption = normalizedOptions?.envMode !== undefined;
    const hasStartFromOriginOption = normalizedOptions?.startFromOrigin !== undefined;
    const group = normalizedOptions?.group;
    const environmentOverride = options?.environmentSelection
      ? { environmentSelection: options.environmentSelection }
      : {};
    const storedDraftThread = getDraftSessionByLogicalProjectKey(logicalProjectKey, group?.id);
    const storedDraftThreadRef = storedDraftThread
      ? scopeThreadRef(storedDraftThread.environmentId, storedDraftThread.threadId)
      : null;
    const reusableStoredDraftThread =
      storedDraftThread !== null &&
      storedDraftThread.promotedTo == null &&
      storedDraftThreadRef !== null &&
      readThreadShell(storedDraftThreadRef) === null
        ? storedDraftThread
        : null;
    if (storedDraftThreadRef && reusableStoredDraftThread === null) {
      markPromotedDraftThreadByRef(storedDraftThreadRef);
    }
    const emptyStoredDraftThread =
      reusableStoredDraftThread &&
      !hasActiveSandboxDispatch(reusableStoredDraftThread.draftId) &&
      !hasContent(reusableStoredDraftThread.draftId)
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
        const targetEnvironmentChanged =
          emptyStoredDraftThread.environmentId !== targetProjectRef.environmentId ||
          (emptyStoredDraftThread.projectId !== undefined &&
            emptyStoredDraftThread.projectId !== targetProjectRef.projectId);
        const hasActiveSandboxTarget =
          (emptyStoredDraftThread.sandboxTarget?.mode ?? "local") !== "local";
        const sandboxTargetChanged = shouldResetSandboxTarget && hasActiveSandboxTarget;
        const staleLoadBalancedSandbox = Boolean(
          emptyStoredDraftThread.loadBalancedEnvironmentId &&
          sandboxEnvironmentIds.has(emptyStoredDraftThread.loadBalancedEnvironmentId),
        );
        const hasExplicitWorkspaceOption =
          hasBranchOption || hasWorktreePathOption || hasEnvModeOption || hasStartFromOriginOption;
        let workspaceContext: NewThreadWorkspaceOptions | null = null;
        let applyProjectFile: ((draftId: DraftId) => void) | null = null;
        if (hasExplicitWorkspaceOption) {
          workspaceContext = pickExplicitWorkspaceOptions(normalizedOptions);
        } else if (!isDraftAlreadyOpen || targetEnvironmentChanged) {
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
        if (
          workspaceContext ||
          targetEnvironmentChanged ||
          sandboxTargetChanged ||
          staleLoadBalancedSandbox
        ) {
          setDraftThreadContext(emptyStoredDraftThread.draftId, {
            ...(targetEnvironmentChanged ? { projectRef: targetProjectRef } : {}),
            ...workspaceContext,
            ...(!isDraftAlreadyOpen || targetEnvironmentChanged
              ? { runtimeMode: defaultRuntimeMode }
              : {}),
            ...(carryInteractionMode ? { interactionMode: carryInteractionMode } : {}),
            ...(shouldResetSandboxTarget ? { sandboxTarget: null } : {}),
            ...(targetEnvironmentChanged || staleLoadBalancedSandbox
              ? { loadBalancedEnvironmentId: null }
              : {}),
          });
        }
        if (
          !isDraftAlreadyOpen ||
          targetEnvironmentChanged ||
          !hasExplicitComposerModelSelection(getComposerDraft(emptyStoredDraftThread.draftId))
        ) {
          applyStickyState(emptyStoredDraftThread.draftId);
          const modelSelectionOverride = resolveModelSelectionOverride(
            emptyStoredDraftThread.draftId,
          );
          if (modelSelectionOverride) {
            setModelSelection(emptyStoredDraftThread.draftId, modelSelectionOverride, {
              replaceOptions: true,
            });
          }
        }
        // Remapping physical projects clears workspace context; preserve the branch and worktree.
        setLogicalProjectDraftThreadId(
          logicalProjectKey,
          targetProjectRef,
          emptyStoredDraftThread.draftId,
          {
            threadId: emptyStoredDraftThread.threadId,
            ...workspaceContext,
            ...environmentOverride,
            ...(!isDraftAlreadyOpen || targetEnvironmentChanged
              ? { runtimeMode: defaultRuntimeMode }
              : {}),
            ...(carryInteractionMode ? { interactionMode: carryInteractionMode } : {}),
            ...(shouldResetSandboxTarget ? { sandboxTarget: null } : {}),
            ...(targetEnvironmentChanged || staleLoadBalancedSandbox
              ? { loadBalancedEnvironmentId: null }
              : {}),
            // Also takes the group's current name.
            ...(group ? { group } : {}),
          },
        );
        const opened = {
          draftId: emptyStoredDraftThread.draftId,
          threadId: emptyStoredDraftThread.threadId,
        };
        seedPrompt(emptyStoredDraftThread.draftId);
        applyProjectFile?.(emptyStoredDraftThread.draftId);
        const routeTargetAfterWrites = getCurrentRouteTarget();
        if (
          routeTargetAfterWrites?.kind === "draft" &&
          routeTargetAfterWrites.draftId === emptyStoredDraftThread.draftId
        ) {
          return opened;
        }
        await router.navigate({
          to: "/draft/$draftId",
          params: { draftId: emptyStoredDraftThread.draftId },
          replace: options?.replace ?? false,
        });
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
      !hasActiveSandboxDispatch(currentRouteTarget.draftId) &&
      !hasContent(currentRouteTarget.draftId)
    ) {
      const activeTargetEnvironmentChanged =
        latestActiveDraftThread.environmentId !== targetProjectRef.environmentId ||
        (latestActiveDraftThread.projectId !== undefined &&
          latestActiveDraftThread.projectId !== targetProjectRef.projectId);
      const activeSandboxTargetChanged =
        shouldResetSandboxTarget &&
        (latestActiveDraftThread.sandboxTarget?.mode ?? "local") !== "local";
      if (
        hasBranchOption ||
        hasWorktreePathOption ||
        hasEnvModeOption ||
        hasStartFromOriginOption ||
        activeTargetEnvironmentChanged ||
        activeSandboxTargetChanged
      ) {
        setDraftThreadContext(currentRouteTarget.draftId, {
          ...(activeTargetEnvironmentChanged ? { projectRef: targetProjectRef } : {}),
          ...pickExplicitWorkspaceOptions(normalizedOptions),
          ...(shouldResetSandboxTarget ? { sandboxTarget: null } : {}),
        });
      }
      setLogicalProjectDraftThreadId(
        logicalProjectKey,
        targetProjectRef,
        currentRouteTarget.draftId,
        {
          threadId: latestActiveDraftThread.threadId,
          createdAt: latestActiveDraftThread.createdAt,
          runtimeMode: latestActiveDraftThread.runtimeMode,
          interactionMode: latestActiveDraftThread.interactionMode,
          ...environmentOverride,
          ...pickExplicitWorkspaceOptions(normalizedOptions),
          ...(shouldResetSandboxTarget ? { sandboxTarget: null } : {}),
        },
      );
      seedPrompt(currentRouteTarget.draftId);
      return Promise.resolve({
        draftId: currentRouteTarget.draftId,
        threadId: latestActiveDraftThread.threadId,
      });
    }

    const draftId = newDraftId();
    const threadId = newThreadId();
    const createdAt = new Date().toISOString();
    return (async () => {
      const defaultEnvMode =
        normalizedOptions?.envMode === undefined ? resolveDefaultEnvMode() : null;
      const initialEnvMode = normalizedOptions?.envMode ?? defaultEnvMode?.envMode ?? "local";
      setLogicalProjectDraftThreadId(logicalProjectKey, targetProjectRef, draftId, {
        threadId,
        createdAt,
        branch: normalizedOptions?.branch ?? null,
        worktreePath: normalizedOptions?.worktreePath ?? null,
        envMode: initialEnvMode,
        startFromOrigin: normalizedOptions?.startFromOrigin ?? startFromOriginFor(initialEnvMode),
        ...(normalizedOptions?.envMode !== undefined ||
        normalizedOptions?.startFromOrigin !== undefined
          ? { workspaceExplicit: true }
          : {}),
        runtimeMode: defaultRuntimeMode,
        ...environmentOverride,
        ...(carryInteractionMode ? { interactionMode: carryInteractionMode } : {}),
        ...(shouldResetSandboxTarget ? { sandboxTarget: null } : {}),
        ...(group ? { group } : {}),
      });
      applyStickyState(draftId);
      const modelSelectionOverride = resolveModelSelectionOverride(draftId);
      if (modelSelectionOverride) {
        setModelSelection(draftId, modelSelectionOverride, { replaceOptions: true });
      }
      seedPrompt(draftId);
      defaultEnvMode?.applyProjectFile(draftId);
      await router.navigate({
        to: "/draft/$draftId",
        params: { draftId },
        replace: options?.replace ?? false,
      });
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
  environmentPreferences?: {
    readonly localEnvironmentId?: EnvironmentId | null;
    readonly sandboxEnvironmentIds?: ReadonlySet<EnvironmentId>;
    readonly lastUsedNonSandboxEnvironmentId?: EnvironmentId | null;
  },
): ScopedProjectRef | null {
  const sandboxIds = environmentPreferences?.sandboxEnvironmentIds;
  const localEnvironmentId = environmentPreferences?.localEnvironmentId ?? null;
  const lastUsedNonSandboxEnvironmentId =
    environmentPreferences?.lastUsedNonSandboxEnvironmentId ?? null;
  const effectiveGroupingSettings: ProjectGroupingSettings = groupingSettings ?? {
    sidebarProjectGroupingMode: "repository",
    sidebarProjectGroupingOverrides: {},
  };

  const lastUsed = projects.find(
    (project) =>
      project.archivedAt == null &&
      scopedProjectKey(scopeProjectRef(project.environmentId, project.id)) === lastUsedProjectKey,
  );
  if (lastUsed) {
    const lastUsedRef = scopeProjectRef(lastUsed.environmentId, lastUsed.id);
    if (!sandboxIds?.has(lastUsed.environmentId)) {
      return lastUsedRef;
    }
    const redirected = resolvePreferredNewThreadProjectRef({
      projectRef: lastUsedRef,
      projects,
      localEnvironmentId,
      sandboxEnvironmentIds: sandboxIds,
      lastUsedNonSandboxEnvironmentId,
      groupingSettings: effectiveGroupingSettings,
    });
    if (!sandboxIds.has(redirected.environmentId)) {
      return redirected;
    }
  }
  if (!fallbackReady) return null;
  const liveProjects = projects.filter((project) => project.archivedAt == null);
  const nonSandboxLiveProjects = sandboxIds
    ? liveProjects.filter((project) => !sandboxIds.has(project.environmentId))
    : liveProjects;
  const candidateProjects =
    nonSandboxLiveProjects.length > 0 ? nonSandboxLiveProjects : liveProjects;
  const [firstProject] = orderItemsByPreferredIds({
    items: candidateProjects,
    preferredIds: projectOrder,
    getId: getProjectOrderKey,
    getPreferenceIds: (project) => [
      getProjectOrderKey(project),
      legacyProjectCwdPreferenceKey(project.workspaceRoot),
    ],
  });
  if (!firstProject) return null;
  const defaultProject = groupingSettings
    ? resolveGroupDefaultProject(firstProject, candidateProjects, groupingSettings)
    : firstProject;
  const candidateRef = scopeProjectRef(defaultProject.environmentId, defaultProject.id);
  if (localEnvironmentId === null && !sandboxIds) {
    return candidateRef;
  }
  return resolvePreferredNewThreadProjectRef({
    projectRef: candidateRef,
    projects,
    localEnvironmentId,
    ...(sandboxIds ? { sandboxEnvironmentIds: sandboxIds } : {}),
    ...(lastUsedNonSandboxEnvironmentId !== null ? { lastUsedNonSandboxEnvironmentId } : {}),
    groupingSettings: effectiveGroupingSettings,
  });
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
  const getDraftThread = useComposerDraftStore((store) => store.getDraftThread);
  const activeDraftThread = useComposerDraftStore(() =>
    routeTarget
      ? routeTarget.kind === "server"
        ? getDraftThread(routeTarget.threadRef)
        : useComposerDraftStore.getState().getDraftSession(routeTarget.draftId)
      : null,
  );
  const projects = useProjects();
  const handleNewThread = useNewThreadHandler();
  const groupingSettings = useClientSettings(selectProjectGroupingSettings);
  const rawLocalEnvId = useAtomValue(localEnvironmentIdAtom);
  const localEnvironmentId = typeof rawLocalEnvId === "string" ? rawLocalEnvId : null;
  const sandboxEnvironmentIds = useSandboxEnvironmentIds(localEnvironmentId);
  const lastUsedNonSandboxEnvironmentId = readLastUsedNonSandboxEnvironmentId();
  const defaultProjectRef = resolveDefaultProjectRef(
    projects,
    projectOrder,
    lastUsedProjectKey,
    defaultProjectFallbackReady,
    groupingSettings,
    {
      localEnvironmentId,
      sandboxEnvironmentIds,
      lastUsedNonSandboxEnvironmentId,
    },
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
