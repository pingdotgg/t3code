import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { DEFAULT_SERVER_SETTINGS, type T3ProjectFile } from "@t3tools/contracts";
import { resolveNewThreadEnvMode, resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";

import { bindBootComposerHandoffDraftKey } from "../bootComposerHandoff";
import { sortScopedProjectsForSidebar } from "../components/Sidebar.logic";
import {
  composerDraftHasUserContent,
  markPromotedDraftThreadByRef,
  type DraftId,
  type DraftThreadEnvMode,
  useComposerDraftStore,
} from "../composerDraftStore";
import { isElectron } from "../env";
import { isHostedStaticApp } from "../hostedPairing";
import { getClientSettings } from "../hooks/useSettings";
import { isLocalEnvironmentDisabled } from "../localEnvironment";
import { resolveProjectDefaultProviderModelSelection } from "../providerInstances";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readProject, readProjects, readThreadShell, readThreadShells } from "../state/entities";
import { readUnloadedThreadCount } from "../state/olderSettledShelf";
import { environmentSummaries } from "../state/presentation";
import { environmentServerConfigsAtom } from "../state/server";
import { readBootPrimaryProjects } from "../state/shell";
import {
  resolveNewDraftStartFromOrigin,
  resolveNewThreadModelSelectionOverride,
} from "./chatThreadActions";
import { trackPendingWorkspaceDefault } from "./draftWorkspaceDefaults";
import { readSnapShotSetupResume } from "./snapShotSetupResume";
import { peekT3ProjectFile, readT3ProjectFile } from "./t3ProjectFileDefaults";
import { newDraftId, newThreadId } from "./utils";

let initialBootDraftRedirectChecked = false;

/**
 * Opens or reuses the boot draft thread synchronously so Electron returning launches render
 * ChatView and `.composer-tiptap` on the first React pass without a blank `/` frame.
 */
export function tryOpenBootDraft(): DraftId | null {
  if (!isElectron || getClientSettings().onboardingCompletedAt === null) return null;

  const isInitialBootAttempt = !initialBootDraftRedirectChecked;
  initialBootDraftRedirectChecked = true;
  const bootProjects = isInitialBootAttempt ? readBootPrimaryProjects() : [];
  const useBootSeedOnly = bootProjects.length > 0;

  const projects = useBootSeedOnly
    ? bootProjects
    : (() => {
        const liveProjects = readProjects();
        return liveProjects.length > 0 ? liveProjects : readBootPrimaryProjects();
      })();
  const threads = useBootSeedOnly ? [] : readThreadShells();
  const mostRecentProject =
    sortScopedProjectsForSidebar(
      projects.filter((project) => project.archivedAt == null),
      threads,
      "updated_at",
    )[0] ?? null;
  if (mostRecentProject === null) return null;

  const projectRef = scopeProjectRef(mostRecentProject.environmentId, mostRecentProject.id);
  const project = useBootSeedOnly
    ? mostRecentProject
    : (readProject(projectRef) ?? mostRecentProject);

  const projectGroupingSettings = selectProjectGroupingSettings(getClientSettings());
  const serverConfig = useBootSeedOnly
    ? undefined
    : appAtomRegistry.get(environmentServerConfigsAtom).get(projectRef.environmentId);
  const targetServerSettings = serverConfig?.settings ?? DEFAULT_SERVER_SETTINGS;
  const projectSettings = resolveProjectSettings(targetServerSettings, project.id, project);
  const configuredDefaultModelSelection = projectSettings.settings.defaultModelSelection ?? null;
  const store = useComposerDraftStore.getState();
  const fallbackResolution = resolveNewThreadModelSelection({
    defaultSelection:
      configuredDefaultModelSelection ??
      (store.stickyActiveProvider !== null
        ? null
        : resolveProjectDefaultProviderModelSelection(
            serverConfig?.providers ?? [],
            targetServerSettings,
            projectRef.projectId,
          )),
    fallbackSelection: targetServerSettings.fallbackModelSelection ?? null,
    providers: serverConfig?.providers ?? [],
    settings: targetServerSettings,
    projectId: projectRef.projectId,
    now: Date.now(),
  });
  const projectDefaultModelSelection = fallbackResolution.fallback
    ? fallbackResolution.selection
    : configuredDefaultModelSelection;
  const defaultRuntimeMode = projectSettings.settings.defaultRuntimeMode;
  const projectHasThreads =
    !useBootSeedOnly &&
    (threads.some(
      (thread) =>
        thread.environmentId === projectRef.environmentId &&
        thread.projectId === projectRef.projectId,
    ) ||
      readUnloadedThreadCount(
        [{ environmentId: projectRef.environmentId, id: projectRef.projectId }],
        [],
      ) > 0);
  const envModeFor = (projectFile: T3ProjectFile | null): DraftThreadEnvMode =>
    resolveNewThreadEnvMode({
      projectSettings: resolveProjectSettings(
        targetServerSettings,
        project.id,
        project,
        projectFile,
      ),
      workspaceRoot: project.workspaceRoot,
      newProjectsRoot: serverConfig?.newProjectsRoot,
      projectHasThreads,
    });
  const startFromOriginFor = (envMode: DraftThreadEnvMode) =>
    resolveNewDraftStartFromOrigin({
      envMode,
      newWorktreesStartFromOrigin: projectSettings.settings.newWorktreesStartFromOrigin,
    });
  const resolveDefaultEnvMode = () => {
    const consultProjectFile =
      !useBootSeedOnly &&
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

  const logicalProjectKey = deriveLogicalProjectKeyFromSettings(project, projectGroupingSettings);
  const storedDraftThread = store.getDraftSessionByLogicalProjectKey(logicalProjectKey);
  const storedDraftThreadRef = storedDraftThread
    ? scopeThreadRef(storedDraftThread.environmentId, storedDraftThread.threadId)
    : null;
  const reusableStoredDraftThread =
    storedDraftThread !== null &&
    storedDraftThread.promotedTo == null &&
    storedDraftThreadRef !== null &&
    (useBootSeedOnly || readThreadShell(storedDraftThreadRef) === null)
      ? storedDraftThread
      : null;
  if (storedDraftThreadRef && reusableStoredDraftThread === null) {
    markPromotedDraftThreadByRef(storedDraftThreadRef);
  }
  const emptyStoredDraftThread =
    reusableStoredDraftThread &&
    !composerDraftHasUserContent(store.getComposerDraft(reusableStoredDraftThread.draftId))
      ? reusableStoredDraftThread
      : null;

  const defaultEnvMode = resolveDefaultEnvMode();
  const workspaceContext = {
    branch: null,
    worktreePath: null,
    envMode: defaultEnvMode.envMode,
    startFromOrigin: startFromOriginFor(defaultEnvMode.envMode),
    workspaceExplicit: false,
  } as const;

  if (emptyStoredDraftThread) {
    const sharedDraftThreadFields = {
      ...workspaceContext,
      runtimeMode: defaultRuntimeMode,
    };
    store.openDraftThread({
      logicalProjectKey,
      projectRef,
      draftId: emptyStoredDraftThread.draftId,
      contextUpdate: sharedDraftThreadFields,
      draftThreadOptions: {
        threadId: emptyStoredDraftThread.threadId,
        ...sharedDraftThreadFields,
      },
      applySticky: true,
      modelSelectionOverride: resolveNewThreadModelSelectionOverride({
        projectDefaultSelection: projectDefaultModelSelection ?? null,
        carrySelection: null,
        carrySourceDraftId: null,
        destinationDraftId: emptyStoredDraftThread.draftId,
      }),
    });
    defaultEnvMode.applyProjectFile(emptyStoredDraftThread.draftId);
    bindBootComposerHandoffDraftKey(emptyStoredDraftThread.draftId);
    return emptyStoredDraftThread.draftId;
  }

  const draftId = newDraftId();
  const threadId = newThreadId();
  const createdAt = new Date().toISOString();
  store.openDraftThread({
    logicalProjectKey,
    projectRef,
    draftId,
    draftThreadOptions: {
      threadId,
      createdAt,
      branch: null,
      worktreePath: null,
      envMode: defaultEnvMode.envMode,
      startFromOrigin: startFromOriginFor(defaultEnvMode.envMode),
      runtimeMode: defaultRuntimeMode,
    },
    applySticky: true,
    modelSelectionOverride: resolveNewThreadModelSelectionOverride({
      projectDefaultSelection: projectDefaultModelSelection ?? null,
      carrySelection: null,
      carrySourceDraftId: null,
      destinationDraftId: draftId,
    }),
  });
  defaultEnvMode.applyProjectFile(draftId);
  bindBootComposerHandoffDraftKey(draftId);
  return draftId;
}

/**
 * Sets the hash URL to `/draft/$draftId` before TanStack Router creates its hash history so
 * `router.load()` resolves `/_chat/draft/$draftId` in a single pass instead of matching `/` and
 * throwing a redirect.
 */
export function tryPrepareBootDraftHashBeforeRouter(): DraftId | null {
  if (typeof window === "undefined") return null;
  if (!isElectron || isLocalEnvironmentDisabled()) return null;
  const hash = window.location.hash;
  if (hash !== "" && hash !== "#" && hash !== "#/") return null;
  if (readSnapShotSetupResume() !== null) return null;
  try {
    if (isHostedStaticApp(new URL(window.location.href))) return null;
  } catch {
    if (isHostedStaticApp()) return null;
  }
  const draftId = tryOpenBootDraft();
  if (draftId === null) return null;
  try {
    window.history.replaceState(
      window.history.state,
      "",
      `${window.location.pathname}${window.location.search}#/draft/${encodeURIComponent(draftId)}`,
    );
  } catch {
    window.location.hash = `#/draft/${encodeURIComponent(draftId)}`;
  }
  return draftId;
}
