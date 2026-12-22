import { ActiveNewTaskContext } from "../../state/active-new-task";
import { orderPinnedEnvironmentsFirst } from "@t3tools/client-runtime/state/presentation";
import { pastedSecretReferenceFiles } from "@t3tools/client-runtime/secret-request";
import { isMainOrMasterBranch } from "@t3tools/shared/git";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { msg, useMessages, mSource } from "gt-react-native";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import { trimMessageText, normalizeSelectionOptions } from "@t3tools/shared/model";
import { resolveVirtualModel, virtualModelName } from "@t3tools/shared/virtualModels";
import { subscribeAppActive } from "../../lib/appState";
import { useNowMinuteMs } from "../../lib/clock";
import type { MessageResolver } from "../../i18n/messages";
import { useUiTranslation } from "../../lib/useUiTranslation";
import * as Dialog from "../../components/ui/Dialog";
import React, { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";

import type {
  EnvironmentId,
  ModelSelection,
  ProviderOptionSelection,
  RuntimeMode,
  ServerProvider,
} from "@t3tools/contracts";
import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  MessageId,
  repositoryGroupingKeyOf,
  ThreadId,
  workspaceConfigRequiresMultipleRoots,
} from "@t3tools/contracts";
import { threadContextsOutsideEnvironment } from "@t3tools/shared/composerContextReferences";
import { isTriagePrompt, replaceTriagePlaybookLink } from "@t3tools/shared/triagePrompt";
import * as Arr from "effect/Array";
import { pipe } from "effect/Function";

import { useProjects, useServerConfigs, useThreadShells } from "../../state/entities";
import { filterMobileNonBotProjects } from "../bot/bot.logic";
import type { TurnCommandMetadata } from "../../lib/commandMetadata";
import type { DraftComposerAttachment } from "../../lib/composerImages";
import type { ModelOption, ProviderGroup } from "../../lib/modelOptions";
import {
  buildModelOptions,
  groupByProvider,
  resolveDefaultableModelSelection,
  resolveNewTaskModelSelection,
  resolveSelectableModelSelection,
  serverConfigForCwd,
} from "../../lib/modelOptions";
import { scopedProjectKey } from "../../lib/scopedEntities";
import { useAtomValue } from "@effect/atom-react";
import { appAtomRegistry } from "../../state/atom-registry";
import { projectEnvironment } from "../../state/projects";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { abortComposerDraftOperations } from "../../state/composerDraftOperations";
import {
  appendComposerDraftAttachments,
  type ComposerDraftInsertion,
  type ComposerDraftWorkspaceSelection,
  composerDraftsLoadedAtom,
  createNewTaskDraft,
  getComposerDraftSnapshot,
  isNewTaskDraftKey,
  removeComposerDraftAttachment,
  replaceComposerDraftAttachments,
  newWorktreeBase,
  retargetNewTaskDraft,
  setComposerDraftText,
  setStickyComposerModelSelection,
  updateComposerDraftSettings,
  useComposerDraft,
  useStickyComposerModelSelection,
} from "../../state/use-composer-drafts";
import {
  rememberModelOptions,
  withRememberedModelOptions,
} from "../../state/use-model-option-memory";
import { useBranches, usePaginatedBranches } from "../../state/queries";
import { vcsEnvironment } from "../../state/vcs";
import { type QueuedThreadMessage } from "../../state/thread-outbox";
import {
  setPendingConnectionError,
  useRemoteConnectionStatus,
  useSavedRemoteConnections,
} from "../../state/use-remote-environment-registry";
import { availableScratchWorkspaceRoot } from "@t3tools/client-runtime/operations/projects";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { readRefExists, type VcsRef } from "@t3tools/client-runtime/state/vcs";
import {
  buildHomeProjectScopes,
  sortHomeProjectScopes,
  type HomeProjectScope,
} from "../home/homeThreadList";
import { useMobileProjectGroupingSettings } from "../../state/project-grouping";
import {
  resolveNewTaskDraftWorkspace,
  resolveNewTaskBranchWorktreePath,
  resolveNewTaskLocalWorkspaceSelection,
} from "./new-task-context-presentation";
import {
  isSameRepository,
  resolveEnvironmentProjectMatch,
  workspaceFolderName,
} from "./new-task-project-selection";
import { useNewTaskProjectDefaults } from "./use-new-task-project-defaults";
import { resolveNewThreadRuntimeMode } from "./thread-settings-options";
import { resolveProjectThreadCreationBranch } from "./projectThreadCreationValidation";
import {
  INACTIVE_FLOW_KEY,
  type NewTaskFlowState,
  newTaskFlowStateAtom,
  readNewTaskFlowState,
  resolveRouteDraft,
  type RouteDraftResolution,
  stampedEnvironmentProjectsLoading,
  updateNewTaskFlowState,
} from "./new-task-flow-state";
import { usePrepareTriage } from "../triage/usePrepareTriage";
import { useEnvironmentShellReadiness } from "../../state/shell";
import { useWorktreeRepositoryChoices } from "../../state/use-worktree-repository-choices";
import {
  resolveWorktreeRepositorySelection,
  type WorktreeRepositoryChoice,
  type WorktreeRepositorySelection,
} from "@t3tools/client-runtime/state/thread-repositories";
import { useConnectionsReady, useWorkspaceEnvironments } from "../../state/workspace";

type WorkspaceMode = "local" | "worktree";

export function branchBadgeLabel(
  input: {
    readonly branch: VcsRef;
    readonly project: EnvironmentProject | null;
  },
  resolve: MessageResolver = mSource,
): string | null {
  if (input.branch.current) {
    return resolve(msg({ context: "branch badge, the checked-out branch" })`current`);
  }
  if (input.branch.worktreePath && input.branch.worktreePath !== input.project?.workspaceRoot) {
    return resolve(msg({ context: "branch badge, checked out in another worktree" })`worktree`);
  }
  if (input.branch.isRemote) {
    return resolve(msg({ context: "branch badge, a remote-tracking branch" })`remote`);
  }
  if (input.branch.isDefault) {
    return resolve(msg({ context: "branch badge, the repository default branch" })`default`);
  }
  return null;
}

type NewTaskFlowContextValue = {
  readonly activeNewTask: { readonly pendingKey: string | null } | null;
  readonly projectScopes: ReadonlyArray<HomeProjectScope>;
  readonly selectedEnvironmentId: EnvironmentId | null;
  readonly selectedProjectKey: string | null;
  readonly selectedModelKey: string | null;
  readonly workspaceMode: WorkspaceMode;
  readonly isGitRepo: boolean;
  readonly isGitRepoKnown: boolean;
  /** The project tracks a Git folder, so a worktree is possible without a Git project folder. */
  readonly tracksGitRepositories: boolean;
  /** The project's tracked Git folders; null while they load. */
  readonly worktreeRepositoryChoices: ReadonlyArray<WorktreeRepositoryChoice> | null;
  readonly refreshWorktreeRepositoryChoices: () => void;
  readonly worktreeRepositorySelection: WorktreeRepositorySelection;
  readonly setWorktreeRepositories: (repositoryPaths: ReadonlyArray<string>) => void;
  readonly canChooseWorkspace: boolean;
  readonly selectedBranchName: string | null;
  readonly selectedWorktreePath: string | null;
  /** Where the draft's agent will run: the selected worktree, else the project root. */
  readonly workspaceCwd: string | null;
  readonly resolveWorkspaceSelection: (
    selection: ComposerDraftWorkspaceSelection | undefined,
  ) => ComposerDraftWorkspaceSelection;
  readonly startFromOrigin: boolean;
  readonly newWorktreesMainBranchOnly: boolean;
  readonly pullRequestReference: string | undefined;
  readonly draftKey: string | null;
  readonly prompt: string;
  readonly hasSecuredKeys: boolean;
  readonly attachments: ReadonlyArray<DraftComposerAttachment>;
  readonly submitting: boolean;
  readonly branchesLoading: boolean;
  readonly availableBranches: ReadonlyArray<VcsRef>;
  readonly currentCheckoutBranchName: string | null;
  readonly runtimeMode: RuntimeMode;
  /** Explicit Bot supervision for the new thread; absent inherits the environment default. */
  readonly botSupervision: boolean | undefined;
  readonly setBotSupervision: (value: boolean) => void;
  readonly expandedProvider: string | null;
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly environmentLabel: string;
    readonly isPinned: boolean;
  }>;
  readonly selectedProject: EnvironmentProject | null;
  /** The machines the selected project's environment links to, whose threads it can read. */
  readonly linkedEnvironments: ReadonlyMap<EnvironmentId, string>;
  readonly isScratchDraft: boolean;
  readonly modelOptions: ReadonlyArray<ModelOption>;
  readonly selectedModel: ModelSelection | null;
  readonly selectedModelOption: ModelOption | null;
  readonly selectedProviderStatus: ServerProvider | null;
  readonly providerGroups: ReadonlyArray<ProviderGroup>;
  readonly setProject: (project: EnvironmentProject) => void;
  /** The flow's project, read when a continuation resumes after an await. */
  readonly getSelectedProjectKey: () => string | null;
  /**
   * The route this flow serves when its draft cannot open: the draft is gone
   * (`missing`) or only its project is (`pickProject`). Only the topmost draft
   * route is served, so a screen compares `draftId` with its own draft id.
   */
  readonly unopenableRouteDraft: {
    readonly draftId: string;
    readonly kind: "missing" | "pickProject";
  } | null;
  readonly selectEnvironment: (environmentId: EnvironmentId) => void;
  readonly switchEnvironment: (environmentId: EnvironmentId) => Promise<boolean>;
  readonly switchingToEnvironmentId: EnvironmentId | null;
  readonly setSelectedModelKey: (
    key: string | null,
    options?: ReadonlyArray<ProviderOptionSelection>,
  ) => void;
  readonly setWorkspaceMode: (mode: WorkspaceMode) => void;
  readonly selectBranch: (branch: VcsRef) => void;
  readonly setStartFromOrigin: (value: boolean) => void;
  readonly buildPendingTaskMessage: (
    metadata: TurnCommandMetadata,
    options?: {
      readonly currentCheckoutBranch?: string | null;
    },
  ) => QueuedThreadMessage | null;
  readonly setPrompt: (value: string) => void;
  readonly replaceAttachments: (attachments: ReadonlyArray<DraftComposerAttachment>) => void;
  /** Appends draft attachments; returns how many the live cap rejected. */
  readonly appendAttachments: (
    attachments: ReadonlyArray<DraftComposerAttachment>,
    insertion?: ComposerDraftInsertion,
  ) => number;
  readonly removeAttachment: (imageId: string) => void;
  readonly clearAttachments: () => void;
  readonly setSubmitting: (value: boolean) => void;
  readonly loadBranches: () => void;
  readonly setRuntimeMode: (value: RuntimeMode) => void;
  readonly setSelectedModelOptions: (
    value: ReadonlyArray<ProviderOptionSelection> | undefined,
  ) => void;
  readonly setExpandedProvider: (value: string | null) => void;
};

const NewTaskFlowContext = React.createContext<NewTaskFlowContextValue | null>(null);

type SwitchEnvironmentLoadResult<TTriage, TScratch> =
  | { readonly kind: "triage-failure"; readonly triage: TTriage }
  | { readonly kind: "scratch"; readonly triage: TTriage | null; readonly result: TScratch };

async function loadSwitchEnvironmentTarget<
  TTriage extends { readonly _tag: string },
  TScratch,
>(input: {
  readonly shouldPrepareTriage: boolean;
  readonly isCurrent: () => boolean;
  readonly prepareTriage: () => Promise<TTriage>;
  readonly openScratch: () => Promise<TScratch>;
  readonly onError: () => void;
}): Promise<SwitchEnvironmentLoadResult<TTriage, TScratch> | null> {
  try {
    const triage = input.shouldPrepareTriage ? await input.prepareTriage() : null;
    if (!input.isCurrent()) return null;
    if (triage?._tag === "Failure") {
      return { kind: "triage-failure", triage };
    }
    const result = await input.openScratch();
    return { kind: "scratch", triage, result };
  } catch (error) {
    input.onError();
    throw error;
  }
}

export function NewTaskFlowProvider(
  props: React.PropsWithChildren<{
    active?: boolean;
    /** Identifies the draft route this flow serves; a new key starts a fresh flow. */
    flowKey?: string;
    routeDraftId?: string;
  }>,
) {
  const m = useMessages();
  const rawProjects = useProjects();
  const messages = useMessages();
  const t = useUiTranslation();
  const threads = useThreadShells();
  const serverConfigs = useServerConfigs();
  const projects = React.useMemo(
    () => filterMobileNonBotProjects(rawProjects, threads, serverConfigs),
    [rawProjects, serverConfigs, threads],
  );
  const { savedConnectionsById } = useSavedRemoteConnections();
  const groupingSettings = useMobileProjectGroupingSettings();

  const projectScopes = sortHomeProjectScopes({
    scopes: buildHomeProjectScopes(
      {
        projects,
        environmentId: null,
        projectGroupingMode: groupingSettings.sidebarProjectGroupingMode,
      },
      messages,
    ),
    threads,
    pendingTasks: [],
    projectSortOrder: "updated_at",
  });

  const flowKey = props.flowKey ?? INACTIVE_FLOW_KEY;
  const storedFlowState = useAtomValue(newTaskFlowStateAtom(flowKey));
  const draftsLoaded = useAtomValue(composerDraftsLoadedAtom);
  // A draft route opened from a list row, a deep link, or restored state binds
  // its draft here until the flow's first write stores the binding; after that
  // its stamp still tells whether the draft's project is gone.
  const routeDraft = useComposerDraft(props.routeDraftId ?? null);
  // Readiness of the environment the route's draft is stamped to; another
  // environment's projects loading first says nothing about it.
  const stampedEnvironmentId = routeDraft.project?.environmentId ?? null;
  const connectionsReady = useConnectionsReady();
  const stampedEnvironmentConnection =
    useWorkspaceEnvironments().find(
      (environment) => environment.environmentId === stampedEnvironmentId,
    )?.connectionState ?? null;
  const stampedEnvironmentShell = useEnvironmentShellReadiness(stampedEnvironmentId);
  const stampedEnvironmentLoading = stampedEnvironmentProjectsLoading({
    connectionsReady,
    connectionState: stampedEnvironmentConnection,
    shellCacheRead: stampedEnvironmentShell.cacheRead,
    shellStatus: stampedEnvironmentShell.status,
    shellHasError: stampedEnvironmentShell.hasError,
  });
  const resolveRoute = (
    flow: NewTaskFlowState,
    loaded: boolean,
    stamp: Parameters<typeof resolveRouteDraft>[0]["stamp"],
  ): RouteDraftResolution =>
    resolveRouteDraft({
      flow,
      routeDraftId: props.routeDraftId,
      draftsLoaded: loaded,
      stamp,
      projects,
      stampedEnvironmentLoading,
    });
  const routeDraftResolution = resolveRoute(storedFlowState, draftsLoaded, routeDraft.project);
  const flowState =
    routeDraftResolution.kind === "open" ? routeDraftResolution.flow : storedFlowState;
  const {
    environmentId: selectedEnvironmentIdOverride,
    projectKey: selectedProjectKey,
    draftKey: activeDraftKey,
    submitting,
    expandedProvider,
  } = flowState;
  // Continuations read the flow at use time, with the route's draft applied.
  const readFlow = (): NewTaskFlowState => {
    const stored = readNewTaskFlowState(flowKey);
    const resolution = resolveRoute(
      stored,
      appAtomRegistry.get(composerDraftsLoadedAtom),
      props.routeDraftId === undefined
        ? undefined
        : getComposerDraftSnapshot(props.routeDraftId).project,
    );
    return resolution.kind === "open" ? resolution.flow : stored;
  };
  // Every flow write stores the route's draft binding along with it, so the
  // binding outlives the draft's project stamp (submit clears it).
  const updateFlow = (patch: Partial<NewTaskFlowState>) =>
    updateNewTaskFlowState(flowKey, { ...readFlow(), ...patch });
  // A draft's project stamp is the selection: picking a project writes it, and uploads and
  // the send read it, so the screen cannot show one project while the draft holds another.
  const draftStamp = useComposerDraft(activeDraftKey).project;
  const stampedProject =
    draftStamp === undefined
      ? undefined
      : rawProjects.find(
          (project) =>
            project.environmentId === draftStamp.environmentId &&
            project.id === draftStamp.projectId,
        );
  const selectedEnvironmentId =
    stampedProject?.environmentId ??
    (selectedEnvironmentIdOverride !== null &&
    projects.some((project) => project.environmentId === selectedEnvironmentIdOverride)
      ? selectedEnvironmentIdOverride
      : (projects[0]?.environmentId ?? null));
  const projectsForEnvironment = pipe(
    projects,
    Arr.filter((project) => project.environmentId === selectedEnvironmentId),
  );

  // A route draft still waiting for its environment, or for a project to replace
  // its removed one, has no project: the fallback could send it somewhere else.
  const routeDraftAwaitsProject =
    routeDraftResolution.kind === "pending" || routeDraftResolution.kind === "pickProject";
  const selectedProject = routeDraftAwaitsProject
    ? null
    : (stampedProject ??
      projectsForEnvironment.find(
        (project) => scopedProjectKey(project.environmentId, project.id) === selectedProjectKey,
      ) ??
      projectsForEnvironment[0] ??
      null);

  const linkedEnvironments = useLinkedEnvironments(selectedProject?.environmentId ?? null);
  const storedStickyModelSelection = useStickyComposerModelSelection();
  const modelSelectionNow = useNowMinuteMs();
  const projectDefaults = useNewTaskProjectDefaults(selectedProject);
  const isScratchDraft = projectDefaults.isScratch;
  const { connectedEnvironments } = useRemoteConnectionStatus();
  // A bound draft keeps its content while it waits for its project to be picked again.
  const selectedProjectDraftKey =
    selectedProject || routeDraftAwaitsProject ? activeDraftKey : null;
  const activePendingKey =
    props.active === false
      ? null
      : props.routeDraftId
        ? `draft-task:${props.routeDraftId}`
        : selectedProjectDraftKey
          ? `draft-task:${selectedProjectDraftKey}`
          : null;
  const activeNewTask = props.active === false ? null : { pendingKey: activePendingKey };
  const selectedProjectDraft = useComposerDraft(selectedProjectDraftKey);
  const prompt = selectedProjectDraft.text;
  const hasSecuredKeys = pastedSecretReferenceFiles(prompt).length > 0;
  const attachments = selectedProjectDraft.attachments;
  const projectGitStatus = useEnvironmentQuery(
    props.active !== false && selectedProject !== null && selectedProject.workspaceRoot !== ""
      ? vcsEnvironment.status({
          environmentId: selectedProject.environmentId,
          input: { cwd: selectedProject.workspaceRoot },
        })
      : null,
  );
  const currentCheckoutBranchName = projectGitStatus.data?.refName ?? null;
  // The unfiltered ref list also provides repository capability while offline.
  const projectBranches = useBranches({
    environmentId: selectedProject?.environmentId ?? null,
    cwd: selectedProject?.workspaceRoot || null,
  });
  const knownIsGitRepo = projectGitStatus.data?.isRepo ?? projectBranches.data?.isRepo ?? null;
  const isGitRepo = knownIsGitRepo ?? true;
  const {
    choices: worktreeRepositoryChoices,
    tracksGitRepositories,
    refresh: refreshWorktreeRepositoryChoices,
  } = useWorktreeRepositoryChoices(props.active === false ? null : selectedProject);
  const projectSettings = projectDefaults.projectSettings;
  const newWorktreesMainBranchOnly = projectSettings.settings.newWorktreesMainBranchOnly;
  const canChooseWorkspace = !isScratchDraft;
  const defaultWorkspaceMode: WorkspaceMode = projectDefaults.defaultWorkspaceMode;
  const branchState = usePaginatedBranches({
    environmentId: selectedProject?.environmentId ?? null,
    cwd: selectedProject?.workspaceRoot || null,
  });
  const branchesLoading = branchState.isPending && branchState.data === null;
  const allBranchRefs = branchState.refs;
  const resolveWorkspaceSelection = (selection: ComposerDraftWorkspaceSelection | undefined) =>
    resolveNewTaskDraftWorkspace({
      selection,
      canChooseWorkspace,
      defaultMode: defaultWorkspaceMode,
      defaultModeSettled: projectDefaults.defaultWorkspaceModeSettled,
      isGitRepo,
      tracksGitRepositories,
      branches: allBranchRefs,
      projectCwd: selectedProject?.workspaceRoot ?? null,
      mainBranchOnly: newWorktreesMainBranchOnly,
    });
  const workspaceSelection = resolveWorkspaceSelection(selectedProjectDraft.workspaceSelection);
  const workspaceMode = workspaceSelection.mode;
  const availableBranches = pipe(
    allBranchRefs,
    Arr.filter(
      (branch) =>
        !branch.isRemote &&
        (workspaceMode !== "worktree" ||
          !newWorktreesMainBranchOnly ||
          isMainOrMasterBranch(branch.name)),
    ),
  );
  const selectedBranchName = workspaceSelection.branch;
  const selectedWorktreePath = workspaceSelection.worktreePath;
  // A new worktree does not exist yet, so the project root stands in for it.
  const workspaceCwd =
    (workspaceMode === "worktree"
      ? selectedProject?.workspaceRoot
      : (selectedWorktreePath ?? selectedProject?.workspaceRoot)) || null;
  const selectedEnvironmentServerConfig = serverConfigForCwd(
    projectDefaults.serverConfig,
    workspaceCwd,
  );
  // Keep the user's explicit choice separate from the resolved display value:
  // only the explicit flag is ever written back to the draft, so the resolved
  // value keeps tracking the server setting when the config loads late.
  const draftStartFromOrigin = selectedProjectDraft.workspaceSelection?.startFromOrigin;
  const draftRepositories = workspaceSelection.repositories;
  const worktreeRepositorySelection = resolveWorktreeRepositorySelection(
    { choices: worktreeRepositoryChoices, chosen: draftRepositories },
    messages,
  );
  const startFromOrigin =
    isGitRepo && (draftStartFromOrigin ?? projectSettings.settings.newWorktreesStartFromOrigin);
  const defaultRuntimeMode = projectSettings.settings.defaultRuntimeMode;
  const managedPolicy = selectedEnvironmentServerConfig?.managedPolicy;
  const runtimeMode = resolveNewThreadRuntimeMode(
    selectedProjectDraft.runtimeMode,
    defaultRuntimeMode,
    managedPolicy,
  );

  const requireMultipleRoots = workspaceConfigRequiresMultipleRoots(
    selectedProject?.workspaceConfig,
  );
  // Antigravity keeps unavailable selections so sign-out or a catalog change
  // cannot switch the user's model.
  const draftModelSelection = resolveSelectableModelSelection(
    selectedEnvironmentServerConfig,
    selectedProjectDraft.modelSelection ?? null,
    selectedProject?.id ?? null,
    requireMultipleRoots,
  );
  const configuredModel = resolveVirtualModel(
    projectSettings.settings,
    projectSettings.settings.defaultModelSelection,
  );
  const projectDefaultModelSelection = configuredModel?.virtualModelId
    ? configuredModel
    : resolveDefaultableModelSelection(
        selectedEnvironmentServerConfig,
        configuredModel,
        selectedProject?.id ?? null,
        requireMultipleRoots,
      );
  const stickyModelSelection = resolveDefaultableModelSelection(
    selectedEnvironmentServerConfig,
    storedStickyModelSelection,
    selectedProject?.id ?? null,
    requireMultipleRoots,
  );
  const modelOptions = buildModelOptions(
    selectedEnvironmentServerConfig,
    draftModelSelection ?? projectDefaultModelSelection ?? stickyModelSelection,
    undefined,
    selectedProject?.id ?? null,
    false,
    requireMultipleRoots,
  );

  const selectedDefaultModel = resolveNewTaskModelSelection({
    draftSelection: draftModelSelection,
    projectDefaultSelection: projectDefaultModelSelection,
    stickySelection: stickyModelSelection,
    modelOptions,
  });
  const selectedModel = resolveNewThreadModelSelection({
    defaultSelection: selectedDefaultModel,
    explicitSelection:
      draftModelSelection ?? (projectDefaultModelSelection ? null : stickyModelSelection),
    fallbackSelection: selectedEnvironmentServerConfig?.settings.fallbackModelSelection ?? null,
    providers: selectedEnvironmentServerConfig?.providers ?? [],
    ...(selectedEnvironmentServerConfig ? { settings: projectSettings.settings } : {}),
    projectId: selectedProject?.id ?? null,
    now: modelSelectionNow,
  }).selection;
  const selectedModelKey = selectedModel
    ? `${selectedModel.instanceId}:${selectedModel.model}`
    : null;

  const selectedModelOption =
    modelOptions.find(
      (option) =>
        selectedModel &&
        option.selection.instanceId === selectedModel.instanceId &&
        option.selection.model === selectedModel.model,
    ) ?? null;
  const selectedProviderStatus =
    selectedEnvironmentServerConfig?.providers.find(
      (provider) => provider.instanceId === selectedModel?.instanceId,
    ) ?? null;
  const setSelectedModelKey = (
    key: string | null,
    options?: ReadonlyArray<ProviderOptionSelection>,
  ) => {
    if (!key || !selectedProjectDraftKey) {
      return;
    }
    const option = modelOptions.find((candidate) => candidate.key === key);
    if (!option) {
      return;
    }
    const selection = normalizeSelectionOptions(
      options ? { ...option.selection, options } : withRememberedModelOptions(option.selection),
      option.providerDriver,
      option.capabilities,
    );
    rememberModelOptions(selection.instanceId, selection.model, selection.options ?? []);
    updateComposerDraftSettings(selectedProjectDraftKey, { modelSelection: selection });
    setStickyComposerModelSelection(selection);
  };
  const setSelectedModelOptions = (options: ReadonlyArray<ProviderOptionSelection> | undefined) => {
    if (!selectedModel || !selectedProjectDraftKey) {
      return;
    }
    rememberModelOptions(selectedModel.instanceId, selectedModel.model, options ?? []);
    const nextSelection: ModelSelection = options
      ? { ...selectedModel, options }
      : {
          instanceId: selectedModel.instanceId,
          model: selectedModel.model,
        };
    updateComposerDraftSettings(selectedProjectDraftKey, {
      modelSelection: nextSelection,
    });
    setStickyComposerModelSelection(nextSelection);
  };

  const providerGroups = groupByProvider(modelOptions);
  const setPrompt = (value: string) => {
    if (!selectedProjectDraftKey) {
      return;
    }
    setComposerDraftText(selectedProjectDraftKey, value);
  };
  const replaceAttachments = (nextAttachments: ReadonlyArray<DraftComposerAttachment>) => {
    if (!selectedProjectDraftKey) {
      return;
    }
    replaceComposerDraftAttachments(selectedProjectDraftKey, nextAttachments);
  };
  const appendAttachments = (
    nextAttachments: ReadonlyArray<DraftComposerAttachment>,
    insertion?: ComposerDraftInsertion,
  ): number => {
    if (!selectedProjectDraftKey) {
      return 0;
    }
    return appendComposerDraftAttachments(selectedProjectDraftKey, nextAttachments, {
      appendReference: true,
      skipImageReferencesWithoutText: true,
      insertion,
    });
  };
  const removeAttachment = (imageId: string) => {
    if (!selectedProjectDraftKey) {
      return;
    }
    removeComposerDraftAttachment(selectedProjectDraftKey, imageId);
  };
  const clearAttachments = () => {
    if (!selectedProjectDraftKey) {
      return;
    }
    replaceComposerDraftAttachments(selectedProjectDraftKey, []);
  };

  const draftHasSecuredKeys = (draftKey: string | null) =>
    draftKey !== null &&
    pastedSecretReferenceFiles(getComposerDraftSnapshot(draftKey).text).length > 0;

  const isCrossEnvironmentSecuredDraft = (targetEnvironmentId: EnvironmentId) => {
    const currentDraftKey = readFlow().draftKey;
    if (currentDraftKey === null || !draftHasSecuredKeys(currentDraftKey)) return false;
    const currentEnvironmentId =
      getComposerDraftSnapshot(currentDraftKey).project?.environmentId ?? selectedEnvironmentId;
    return currentEnvironmentId !== null && targetEnvironmentId !== currentEnvironmentId;
  };

  const carryDraftContentTo = (
    project: EnvironmentProject,
    options?: Parameters<typeof retargetNewTaskDraft>[2],
  ): string => {
    const target = { environmentId: project.environmentId, projectId: project.id };
    const current = readFlow().draftKey;
    if (current !== null && isNewTaskDraftKey(current)) {
      const currentEnvironmentId = getComposerDraftSnapshot(current).project?.environmentId;
      if (currentEnvironmentId !== undefined && currentEnvironmentId !== project.environmentId) {
        abortComposerDraftOperations(current);
      }
      retargetNewTaskDraft(current, target, options);
      return current;
    }
    return createNewTaskDraft(target);
  };

  const [switchingToEnvironmentId, setSwitchingToEnvironmentId] = useState<EnvironmentId | null>(
    null,
  );
  const latestSwitchRef = useRef<{
    readonly id: number;
    readonly environmentId: EnvironmentId;
    readonly flowKey: string;
  } | null>(null);
  const nextSwitchIdRef = useRef(0);
  const clearPendingSwitch = () => {
    latestSwitchRef.current = null;
    setSwitchingToEnvironmentId(null);
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- invalidate any in-flight machine switch when the provider switches to another draft flow or unmounts
  useLayoutEffect(() => {
    if (latestSwitchRef.current !== null && latestSwitchRef.current.flowKey !== flowKey) {
      latestSwitchRef.current = null;
      setSwitchingToEnvironmentId(null);
    }
    return () => {
      latestSwitchRef.current = null;
      setSwitchingToEnvironmentId(null);
    };
  }, [flowKey]);

  const setProject = (project: EnvironmentProject) => {
    const currentDraftKey = readFlow().draftKey;
    if (
      currentDraftKey !== null &&
      isNewTaskDraftKey(currentDraftKey) &&
      isCrossEnvironmentSecuredDraft(project.environmentId)
    ) {
      clearPendingSwitch();
      return;
    }
    clearPendingSwitch();
    updateFlow({
      draftKey: carryDraftContentTo(project),
      environmentId: project.environmentId,
      projectKey: scopedProjectKey(project.environmentId, project.id),
    });
  };

  const selectEnvironment = (environmentId: EnvironmentId) => {
    if (isCrossEnvironmentSecuredDraft(environmentId)) {
      clearPendingSwitch();
      return;
    }
    clearPendingSwitch();
    const match = resolveEnvironmentProjectMatch(
      projects.filter((project) => project.environmentId === environmentId),
      selectedProject,
    );
    const draftKey = match
      ? carryDraftContentTo(match, {
          // A name or title match may be another repository, which must not receive the PR checkout.
          keepPullRequestWorkspace: isSameRepository(match, selectedProject),
          keepWorktreeBase: true,
        })
      : readFlow().draftKey;
    updateFlow({
      draftKey,
      environmentId,
      projectKey: match ? scopedProjectKey(match.environmentId, match.id) : null,
    });
    const base =
      match && draftKey !== null
        ? newWorktreeBase(getComposerDraftSnapshot(draftKey).workspaceSelection)
        : null;
    if (!match || draftKey === null || base === null || match.workspaceRoot === "") return;
    // A base the destination lacks falls back to its default branch.
    void readRefExists(appAtomRegistry, vcsEnvironment.readRefs, {
      environmentId: match.environmentId,
      cwd: match.workspaceRoot,
      name: base,
    }).then((exists) => {
      const { project, workspaceSelection } = getComposerDraftSnapshot(draftKey);
      if (
        exists !== false ||
        workspaceSelection === undefined ||
        project?.environmentId !== match.environmentId ||
        project.projectId !== match.id ||
        newWorktreeBase(workspaceSelection) !== base
      )
        return;
      updateComposerDraftSettings(draftKey, {
        workspaceSelection: { ...workspaceSelection, branch: null },
      });
    });
  };

  const openScratch = useAtomCommand(projectEnvironment.openScratch, { reportFailure: false });
  const prepareTriage = usePrepareTriage();
  const switchEnvironment = async (environmentId: EnvironmentId): Promise<boolean> => {
    if (environmentId === selectedEnvironmentId) {
      clearPendingSwitch();
      return true;
    }
    if (isCrossEnvironmentSecuredDraft(environmentId)) {
      clearPendingSwitch();
      return false;
    }
    if (!isScratchDraft) {
      selectEnvironment(environmentId);
      return true;
    }
    const activeSwitch = latestSwitchRef.current;
    if (activeSwitch?.flowKey === flowKey && activeSwitch.environmentId === environmentId) {
      return false;
    }
    const request = { id: ++nextSwitchIdRef.current, environmentId, flowKey };
    latestSwitchRef.current = request;
    setSwitchingToEnvironmentId(environmentId);
    // A triage draft takes its session along: the playbook and context files
    // exist only on the machine that prepared them.
    const { draftKey, projectKey } = readFlow();
    const shouldPrepareTriage =
      draftKey !== null && isTriagePrompt(getComposerDraftSnapshot(draftKey).text);
    const isCurrent = () => latestSwitchRef.current === request;
    const resetIfCurrent = () => {
      if (isCurrent()) {
        latestSwitchRef.current = null;
        setSwitchingToEnvironmentId(null);
      }
    };
    const loaded = await loadSwitchEnvironmentTarget({
      shouldPrepareTriage,
      isCurrent,
      prepareTriage: () => prepareTriage(environmentId),
      openScratch: () => openScratch({ environmentId, input: {} }),
      onError: resetIfCurrent,
    });
    if (loaded === null || !isCurrent()) return false;
    resetIfCurrent();
    // A project picked while this waited stands.
    if (readFlow().projectKey !== projectKey) return false;
    if (isCrossEnvironmentSecuredDraft(environmentId)) return false;
    if (loaded.kind === "scratch" && loaded.result._tag === "Success") {
      if (
        loaded.triage?._tag === "Success" &&
        draftKey !== null &&
        readFlow().draftKey === draftKey
      ) {
        // Read now, so text typed while the machine prepared the session is kept.
        const text = getComposerDraftSnapshot(draftKey).text;
        const nextText = replaceTriagePlaybookLink(text, loaded.triage.value.prompt);
        if (nextText !== text) setComposerDraftText(draftKey, nextText);
      }
      setProject(loaded.result.value);
      return true;
    }
    const failureResult = loaded.kind === "triage-failure" ? loaded.triage : loaded.result;
    if (failureResult._tag === "Failure" && !isAtomCommandInterrupted(failureResult)) {
      const error = squashAtomCommandFailure(failureResult);
      Dialog.alert(
        m(msg("Could not switch machine")),
        errorDisplayMessage(error, m) ??
          (loaded.kind === "triage-failure"
            ? m(msg("The server could not prepare triage."))
            : m(msg("The folder for threads without a project could not be created."))),
      );
    }
    return false;
  };

  const setWorkspaceMode = (mode: WorkspaceMode) => {
    if (!selectedProjectDraftKey) {
      return;
    }
    if (!selectedProject) {
      return;
    }
    const localSelection = resolveNewTaskLocalWorkspaceSelection({
      branches: availableBranches,
      projectCwd: selectedProject.workspaceRoot,
    });
    updateComposerDraftSettings(selectedProjectDraftKey, {
      workspaceSelection: {
        mode,
        branch: mode === "local" ? localSelection.branch : selectedBranchName,
        worktreePath: mode === "local" ? localSelection.worktreePath : selectedWorktreePath,
        ...(draftStartFromOrigin !== undefined ? { startFromOrigin: draftStartFromOrigin } : {}),
        ...(draftRepositories !== undefined ? { repositories: draftRepositories } : {}),
        // Refs have not named the current branch yet; the selection follows it.
        ...(mode === "local" && localSelection.awaitsCurrentBranch
          ? { followsCurrentCheckout: true }
          : {}),
      },
    });
  };

  const selectBranch = (branch: VcsRef) => {
    if (!selectedProject || !selectedProjectDraftKey) {
      return;
    }
    updateComposerDraftSettings(selectedProjectDraftKey, {
      workspaceSelection: {
        mode: workspaceMode,
        branch: branch.name,
        worktreePath: resolveNewTaskBranchWorktreePath({
          workspaceMode,
          projectCwd: selectedProject.workspaceRoot,
          branchWorktreePath: branch.worktreePath,
        }),
        ...(draftStartFromOrigin !== undefined ? { startFromOrigin: draftStartFromOrigin } : {}),
        ...(draftRepositories !== undefined ? { repositories: draftRepositories } : {}),
      },
    });
  };

  const setStartFromOrigin = (value: boolean) => {
    if (!selectedProjectDraftKey) {
      return;
    }
    updateComposerDraftSettings(selectedProjectDraftKey, {
      workspaceSelection: {
        mode: workspaceMode,
        branch: selectedBranchName,
        worktreePath: selectedWorktreePath,
        startFromOrigin: value,
        ...(draftRepositories !== undefined ? { repositories: draftRepositories } : {}),
        ...(selectedBranchName === null && workspaceSelection.followsCurrentCheckout
          ? { followsCurrentCheckout: true }
          : {}),
      },
    });
  };

  const setWorktreeRepositories = (repositoryPaths: ReadonlyArray<string>) => {
    if (!selectedProjectDraftKey) {
      return;
    }
    // The stored selection, not the resolved one: a derived base branch stays derived.
    const stored = canChooseWorkspace ? selectedProjectDraft.workspaceSelection : undefined;
    updateComposerDraftSettings(selectedProjectDraftKey, {
      workspaceSelection: {
        ...(stored ?? { mode: workspaceMode, branch: null, worktreePath: null }),
        repositories: repositoryPaths,
      },
    });
  };

  const refreshBranches = branchState.refresh;
  const loadBranches = () => {
    if (!selectedProject) {
      return;
    }
    setPendingConnectionError(null);
    refreshBranches();
  };

  const setRuntimeMode = (value: RuntimeMode) => {
    if (selectedProjectDraftKey) {
      updateComposerDraftSettings(selectedProjectDraftKey, { runtimeMode: value });
    }
  };

  const setBotSupervision = (value: boolean) => {
    if (selectedProjectDraftKey) {
      const defaultSupervision = selectedEnvironmentServerConfig?.settings.botGlobalSupervision;
      updateComposerDraftSettings(selectedProjectDraftKey, {
        botSupervision: value === defaultSupervision ? undefined : value,
      });
    }
  };

  const worktreeCreation = (chosen: ReadonlyArray<string> | undefined) => {
    const repositories = resolveWorktreeRepositorySelection({
      choices: worktreeRepositoryChoices,
      chosen,
    }).strategyRepositories;
    return {
      ...(repositories === undefined
        ? {}
        : { repositories: repositories.map((repository) => repository.path) }),
      ...(isGitRepo ? {} : { startsFromRepositoryDefaults: true }),
    };
  };

  const buildPendingTaskMessage = (
    metadata: TurnCommandMetadata,
    options?: { readonly currentCheckoutBranch?: string | null },
  ): QueuedThreadMessage | null => {
    if (!selectedProject || !selectedProjectDraftKey) {
      return null;
    }
    const draft = getComposerDraftSnapshot(selectedProjectDraftKey);
    const text = trimMessageText(draft.text);
    const draftModelSelection =
      resolveSelectableModelSelection(
        selectedEnvironmentServerConfig,
        draft.modelSelection ?? null,
        selectedProject.id,
      ) ?? selectedModel;
    if (
      draftModelSelection &&
      "virtualModelId" in draftModelSelection &&
      typeof draftModelSelection.virtualModelId === "string"
    ) {
      const id = draftModelSelection.virtualModelId;
      setPendingConnectionError(
        t('Virtual model "{model}" is not bound. Configure it in Settings → Providers.', {
          model: projectSettings.settings.virtualModels?.[id]?.name ?? virtualModelName(id, t),
        }),
      );
      return null;
    }
    if ((text.length === 0 && draft.attachments.length === 0) || !draftModelSelection) {
      return null;
    }
    if (
      threadContextsOutsideEnvironment({
        text: draft.text,
        records: draft.context?.records ?? [],
        environmentId: selectedProject.environmentId,
        linkedEnvironments,
      }).length > 0
    ) {
      return null;
    }
    const workspaceSelection = resolveWorkspaceSelection(draft.workspaceSelection);
    const mode = workspaceSelection.mode;
    return {
      environmentId: selectedProject.environmentId,
      threadId: ThreadId.make(metadata.threadId),
      messageId: MessageId.make(metadata.messageId),
      commandId: CommandId.make(metadata.commandId),
      text,
      attachments: draft.attachments,
      context: draft.context,
      modelSelection: draftModelSelection,
      runtimeMode: resolveNewThreadRuntimeMode(
        draft.runtimeMode,
        defaultRuntimeMode,
        managedPolicy,
      ),
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      creation: {
        projectId: selectedProject.id,
        projectTitle: selectedProject.title,
        projectCwd: selectedProject.workspaceRoot,
        workspaceMode: mode,
        ...(mode === "worktree" && workspaceSelection?.pullRequestReference
          ? { pullRequestReference: workspaceSelection.pullRequestReference }
          : {}),
        // Queued local tasks use drain-time checkout; snapshot branches only for immediate sends or explicit choices.
        branch: resolveProjectThreadCreationBranch({
          workspaceMode: mode,
          selectedBranch: workspaceSelection?.branch ?? null,
          currentCheckoutBranch: options?.currentCheckoutBranch ?? null,
        }),
        worktreePath: mode === "worktree" ? null : (workspaceSelection?.worktreePath ?? null),
        ...((workspaceSelection?.startFromOrigin ?? startFromOrigin)
          ? { startFromOrigin: true }
          : {}),
        ...(mode === "worktree" ? worktreeCreation(workspaceSelection.repositories) : {}),
        ...(draft.botSupervision !== undefined ? { botSupervision: draft.botSupervision } : {}),
      },
      createdAt: metadata.createdAt,
    };
  };

  const scratchEnvironments = connectedEnvironments.filter(
    (environment) =>
      availableScratchWorkspaceRoot(
        environment.connectionState,
        serverConfigs.get(environment.environmentId),
      ) !== null,
  );

  const selectedRepositoryKey = selectedProject?.repositoryIdentity
    ? repositoryGroupingKeyOf(selectedProject.repositoryIdentity)
    : null;
  const selectedWorkspaceBasename = selectedProject
    ? workspaceFolderName(selectedProject.workspaceRoot)
    : null;
  const selectedProjectTitle = selectedProject?.title ?? null;
  const environments = (() => {
    if (isScratchDraft) {
      return scratchEnvironments.map((environment) => ({
        environmentId: environment.environmentId,
        environmentLabel: environment.environmentLabel,
        isPinned: environment.isPinned,
      }));
    }
    const pinnedById = new Map(
      connectedEnvironments.map((environment) => [environment.environmentId, environment.isPinned]),
    );
    const seen = new Set<EnvironmentId>();
    const result: Array<{
      readonly environmentId: EnvironmentId;
      readonly environmentLabel: string;
      readonly isPinned: boolean;
    }> = [];
    const hostsSelectedRepository = (project: EnvironmentProject) => {
      if (selectedRepositoryKey === null && selectedWorkspaceBasename === null) {
        return true;
      }
      const projectKey = project.repositoryIdentity
        ? repositoryGroupingKeyOf(project.repositoryIdentity)
        : null;
      if (selectedRepositoryKey !== null && projectKey !== null) {
        return projectKey === selectedRepositoryKey;
      }
      return (
        (selectedWorkspaceBasename !== null &&
          workspaceFolderName(project.workspaceRoot) === selectedWorkspaceBasename) ||
        (selectedProjectTitle !== null && project.title === selectedProjectTitle)
      );
    };
    for (const project of projects) {
      if (!hostsSelectedRepository(project)) {
        continue;
      }
      if (seen.has(project.environmentId)) {
        continue;
      }
      const environment = savedConnectionsById[project.environmentId];
      if (!environment) {
        continue;
      }
      seen.add(project.environmentId);
      result.push({
        environmentId: project.environmentId,
        environmentLabel: environment.environmentLabel,
        isPinned: pinnedById.get(project.environmentId) === true,
      });
    }
    return orderPinnedEnvironmentsFirst(result, (environment) => environment.isPinned);
  })();

  // Also while the first read is in flight: its answer may predate the repository.
  const awaitsRepositoryChoice =
    canChooseWorkspace &&
    (selectedProject?.trackedFolders?.length ?? 0) > 0 &&
    (worktreeRepositoryChoices === null || worktreeRepositoryChoices.length === 0);
  const offersNoRepositoryChoice =
    workspaceMode === "worktree" && worktreeRepositoryChoices?.length === 0;
  const refreshRepositoryChoices = useEffectEvent(refreshWorktreeRepositoryChoices);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a hidden repository picker has nothing to press; re-read the folders when it is offered, as a repository may have had its first commit since
  useEffect(() => {
    if (offersNoRepositoryChoice) refreshRepositoryChoices();
  }, [offersNoRepositoryChoice]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the app's return to re-read folders changed outside the app, whatever workspace mode the draft holds
  useEffect(() => {
    if (!awaitsRepositoryChoice) return;
    return subscribeAppActive(() => refreshRepositoryChoices());
  }, [awaitsRepositoryChoice]);

  const value = {
    activeNewTask,
    projectScopes,
    selectedEnvironmentId,
    selectedProjectKey,
    selectedModelKey,
    workspaceMode,
    isGitRepo,
    isGitRepoKnown: knownIsGitRepo !== null,
    tracksGitRepositories,
    worktreeRepositoryChoices,
    refreshWorktreeRepositoryChoices,
    worktreeRepositorySelection,
    setWorktreeRepositories,
    canChooseWorkspace,
    selectedBranchName,
    selectedWorktreePath,
    workspaceCwd,
    resolveWorkspaceSelection,
    startFromOrigin,
    newWorktreesMainBranchOnly,
    draftKey: selectedProjectDraftKey,
    pullRequestReference: selectedProjectDraft.workspaceSelection?.pullRequestReference,
    prompt,
    hasSecuredKeys,
    attachments,
    submitting,
    branchesLoading,
    availableBranches,
    currentCheckoutBranchName,
    runtimeMode,
    botSupervision: selectedProjectDraft.botSupervision,
    setBotSupervision,
    expandedProvider,
    environments,
    selectedProject,
    linkedEnvironments,
    isScratchDraft,
    modelOptions,
    selectedModel,
    selectedModelOption,
    selectedProviderStatus,
    providerGroups,
    setProject,
    getSelectedProjectKey: () => readFlow().projectKey,
    unopenableRouteDraft:
      props.routeDraftId !== undefined &&
      (routeDraftResolution.kind === "missing" || routeDraftResolution.kind === "pickProject")
        ? { draftId: props.routeDraftId, kind: routeDraftResolution.kind }
        : null,
    selectEnvironment,
    switchEnvironment,
    switchingToEnvironmentId,
    setSelectedModelKey,
    setWorkspaceMode,
    selectBranch,
    setStartFromOrigin,
    buildPendingTaskMessage,
    setPrompt,
    replaceAttachments,
    appendAttachments,
    removeAttachment,
    clearAttachments,
    setSubmitting: (value: boolean) => {
      // A send takes the draft as it is, so a machine switch still waiting is dropped.
      if (value) {
        clearPendingSwitch();
      }
      updateFlow({ submitting: value });
    },
    loadBranches,
    setRuntimeMode,
    setSelectedModelOptions,
    setExpandedProvider: (value: string | null) => updateFlow({ expandedProvider: value }),
  } satisfies NewTaskFlowContextValue;

  return (
    <ActiveNewTaskContext value={activeNewTask}>
      <NewTaskFlowContext.Provider value={value}>{props.children}</NewTaskFlowContext.Provider>
    </ActiveNewTaskContext>
  );
}

export function useNewTaskFlow() {
  const value = React.use(NewTaskFlowContext);
  if (value === null) {
    throw new Error("useNewTaskFlow must be used within NewTaskFlowProvider.");
  }
  return value;
}
