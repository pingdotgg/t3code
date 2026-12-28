import { useMessages, msg, useGT } from "gt-react";
import { pastedSecretReferenceFiles } from "@t3tools/client-runtime/secret-request";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import { useLoadBalancedEnvironment } from "../../hooks/useLoadBalancedEnvironment";
import { useLogicalProjectEnvironments } from "../../hooks/useLogicalProjectEnvironments";
import { useScratchProject } from "../../hooks/useScratchProject";
import { useStableCallback } from "../../hooks/useStableCallback";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ThreadContextRecord } from "@t3tools/contracts/composerContext";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { type ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  type ProjectDefaultEnvironmentIds,
  resolveReportedProviderEnabled,
} from "@t3tools/contracts/settings";
import { arrayElementsEqual } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  projectHasReadyProvider,
  selectProjectWithProvider,
  selectReadyMachineProject,
} from "@t3tools/client-runtime/state/new-thread-project";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { isTriagePrompt, replaceTriagePlaybookLink } from "@t3tools/shared/triagePrompt";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { shallow } from "zustand/shallow";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  deriveLogicalProjectKeyFromSettings,
  projectGroupMembers,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import {
  composerDraftHasNonPromptContent,
  isAutomaticDraftEnvironment,
  useComposerDraftStore,
  DraftId,
} from "../../composerDraftStore";
import { type EnvironmentPresentation, useEnvironmentProviders } from "../../state/environments";
import { currentClientMetadata } from "../../connection/platform";
import { readProject, readProjects, subscribeProjects, useProjects } from "../../state/entities";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import type { DraftSessionState } from "../../composerDraftStore";
import { environmentsReadingEveryThread, loadBalancingSendWarning } from "./composerSend.logic";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { retargetDraftWorkspace } from "../../lib/retargetDraftWorkspace";
import { trackPendingDraftCheckout } from "../../lib/draftWorkspaceDefaults";
import { trackDestinationWorkspace } from "../../lib/followWorkspaceDefaults";
import { vcsEnvironment } from "../../state/vcs";
import { readInitialBranchRefs } from "../../state/queries";
import { resolveDefaultWorktreeBaseBranch } from "../BranchToolbar.logic";
import { seedDraftModelSelection } from "../../lib/seedDraftModelSelection";
import { draftFanoutSelectionsAtom } from "./chatViewSend";
import { hasPendingKeys } from "./pendingKeys";
import { countPreparingComposerImages } from "./preparingComposerImages";

interface DraftEnvironmentRoutingInput {
  readonly draftId: DraftId | null;
  readonly draftThread: DraftSessionState | null;
  readonly envLocked: boolean;
  readonly automaticEnvironment: boolean;
  readonly projectDefaultEnvironmentIds?: ProjectDefaultEnvironmentIds;
  readonly logicalProjectEnvironments: ReturnType<typeof useLogicalProjectEnvironments>;
  readonly environmentById: ReadonlyMap<EnvironmentId, EnvironmentPresentation>;
  readonly providersByEnvironment: ReturnType<typeof useEnvironmentProviders>;
  readonly loadBalancingSettings: {
    readonly loadBalancingEnabled: boolean;
    readonly loadBalancingWeights: Readonly<Record<string, number>>;
  };
  readonly referencedThreadContexts: ReadonlyArray<ThreadContextRecord>;
  readonly activeProviderInstanceId: ProviderInstanceId | null;
  readonly selectedProvider: ProviderDriverKind;
  readonly composerHasAttachments: boolean;
  readonly activeProjectKey: string | null;
  readonly activeProjectIsScratch: boolean;
  readonly projectGroupingSettings: ReturnType<typeof selectProjectGroupingSettings>;
  readonly sendInFlightRef: { readonly current: boolean };
}

// Multiple-model selections are kept per route, so a draft moving machine takes them along.
export function carryFanoutSelections(
  draft: Pick<DraftSessionState, "environmentId" | "threadId">,
  environmentId: EnvironmentId,
) {
  if (draft.environmentId === environmentId) return;
  const selectionsOn = (id: EnvironmentId) =>
    draftFanoutSelectionsAtom(scopedThreadKey(scopeThreadRef(id, draft.threadId)));
  appAtomRegistry.set(
    selectionsOn(environmentId),
    appAtomRegistry.get(selectionsOn(draft.environmentId)),
  );
}

// The base a new worktree starts from follows the draft to another machine when it exists there.
function worktreeBase(draft: DraftSessionState) {
  return draft.envMode === "worktree" && draft.worktreePath === null ? draft.branch : null;
}

function changesProject(draft: DraftSessionState, projectRef: ScopedProjectRef) {
  return (
    draft.environmentId !== projectRef.environmentId || draft.projectId !== projectRef.projectId
  );
}

function canFollowProjectDefault(draft: DraftSessionState, input: DraftEnvironmentRoutingInput) {
  return (
    !input.envLocked &&
    !input.activeProjectIsScratch &&
    !input.composerHasAttachments &&
    !draft.promotedTo &&
    !draft.group &&
    !draft.checkoutPullRequest &&
    !draft.worktreeRepositories &&
    draft.environmentSelection !== "user-auto" &&
    (isAutomaticDraftEnvironment(draft) ||
      (draft.environmentSelection === "project-default" && !draft.worktreePath))
  );
}

function matchesSelectedProvider(
  provider: ServerProvider,
  driver: ProviderDriverKind,
  instanceId: ProviderInstanceId | null,
) {
  return provider.driver === driver && (instanceId === null || instanceId === provider.instanceId);
}

function draftProviderReady(candidate: EnvironmentProject, input: DraftEnvironmentRoutingInput) {
  const environment = input.environmentById.get(candidate.environmentId);
  if (environment?.connection.phase !== "connected") return false;
  const providers =
    input.providersByEnvironment
      .get(candidate.environmentId)
      ?.filter((provider) =>
        matchesSelectedProvider(provider, input.selectedProvider, input.activeProviderInstanceId),
      ) ?? [];
  return projectHasReadyProvider(true, { ...environment.serverConfig, providers }, candidate.id);
}

// Home can open on a fallback while the preferred machine is still connecting.
function selectDraftDefault(
  draft: DraftSessionState,
  input: DraftEnvironmentRoutingInput,
  projects: ReturnType<typeof readProjects>,
) {
  const { draftId, projectDefaultEnvironmentIds: defaults } = input;
  if (
    !draftId ||
    !defaults ||
    !Object.keys(defaults).length ||
    !canFollowProjectDefault(draft, input)
  )
    return null;
  const project = projects.find(
    (candidate) =>
      candidate.environmentId === draft.environmentId && candidate.id === draft.projectId,
  );
  if (!project || project.isScratch) return null;
  const { groupKey, members } = projectGroupMembers(
    project,
    projects,
    input.projectGroupingSettings,
  );
  const environmentId = defaults[groupKey];
  if (!environmentId) return null;
  const ready = (candidate: typeof project) => draftProviderReady(candidate, input);
  const following = draft.environmentSelection === "project-default";
  const target = following
    ? selectProjectWithProvider(project, members, ready, environmentId)
    : selectReadyMachineProject(project, members, environmentId, ready);
  if (!target || (following && target === project)) return null;
  if (target.environmentId === environmentId)
    return { project: target, selection: "project-default" } as const;
  return {
    project: target,
    selection: input.loadBalancingSettings.loadBalancingEnabled ? "balance" : "auto",
  } as const;
}

function readReadyDraftDefault(
  draftId: DraftId | null,
  target: ReturnType<typeof selectDraftDefault>,
  canOperate = target &&
    readEnvironmentScope(target.project.environmentId, AuthOrchestrationOperateScope),
  store = useComposerDraftStore.getState(),
) {
  if (!draftId || !target || !canOperate) return null;
  const composer = store.getComposerDraft(draftId);
  if (
    composerDraftHasNonPromptContent(composer) ||
    hasPendingKeys(draftId) ||
    countPreparingComposerImages(draftId) > 0 ||
    isTriagePrompt(composer?.prompt ?? "") ||
    pastedSecretReferenceFiles(composer?.prompt ?? "").length > 0
  )
    return null;
  return target;
}

function automaticDraftDestination(
  draft: DraftSessionState,
  preferred: ReturnType<typeof selectDraftDefault>,
  environments: DraftEnvironmentRoutingInput["logicalProjectEnvironments"],
  balancedId: EnvironmentId | null,
) {
  if (preferred && preferred.selection !== "balance") {
    return {
      projectRef: scopeProjectRef(preferred.project.environmentId, preferred.project.id),
      environmentSelection: preferred.selection,
      loadBalancedEnvironmentId: null,
    } as const;
  }
  const target = environments.find((candidate) => candidate.environmentId === balancedId);
  if (!target?.projectId) return null;
  return {
    projectRef: scopeProjectRef(target.environmentId, target.projectId),
    environmentSelection: draft.environmentSelection === "user-auto" ? "user-auto" : "auto",
    loadBalancedEnvironmentId: target.environmentId,
  } as const;
}

function needsInitialBranch(draft: DraftSessionState, isGitRepo: boolean, scratch: boolean) {
  return (
    isGitRepo &&
    !scratch &&
    draft.envMode === "worktree" &&
    draft.worktreePath === null &&
    draft.branch === null
  );
}

function matchesDraftForSend(
  original: DraftSessionState,
  latest: DraftSessionState | null,
  routeMachine: boolean,
) {
  if (latest === original) return true;
  // The picker may fill an empty base while routing reads are pending. A local pick
  // also switches to manual. Accept that only when staying on this machine.
  if (original.envMode !== "worktree" || original.branch !== null || latest?.branch == null)
    return false;
  return shallow(latest, {
    ...original,
    branch: latest.branch,
    environmentSelection:
      !routeMachine && latest.environmentSelection === "manual"
        ? "manual"
        : (original.environmentSelection ?? "auto"),
    // A fresh draft lacks this key. Any store update writes it as null.
    loadBalancedEnvironmentId: original.loadBalancedEnvironmentId ?? null,
  });
}

/**
 * Which machine an unsent draft runs on: a ready project default, automatic
 * load balancing, or a manual switch, which may first open a scratch
 * project on the target machine. A triage draft takes its session along: the
 * target machine prepares one, and the playbook link follows.
 */
export function useDraftEnvironmentRouting(input: DraftEnvironmentRoutingInput) {
  const m = useMessages();
  const gt = useGT();
  const {
    draftId,
    draftThread,
    envLocked,
    logicalProjectEnvironments,
    environmentById,
    providersByEnvironment,
    loadBalancingSettings,
    referencedThreadContexts,
    activeProviderInstanceId,
    selectedProvider,
    composerHasAttachments,
    activeProjectKey,
    activeProjectIsScratch,
    projectGroupingSettings,
    sendInFlightRef,
  } = input;
  const setDraftThreadContext = useComposerDraftStore((store) => store.setDraftThreadContext);
  const getDraftSession = useComposerDraftStore((store) => store.getDraftSession);
  const getComposerDraft = useComposerDraftStore((store) => store.getComposerDraft);
  const setPrompt = useComposerDraftStore((store) => store.setPrompt);
  const prepareTriage = useAtomCommand(serverEnvironment.prepareTriage, { reportFailure: false });
  const setLogicalProjectDraftThreadId = useComposerDraftStore(
    (store) => store.setLogicalProjectDraftThreadId,
  );
  const allProjects = useProjects();
  const readRefs = useAtomCommand(vcsEnvironment.readRefs, { reportFailure: false });
  const { openScratchProject } = useScratchProject();
  const defaultProject = draftThread && selectDraftDefault(draftThread, input, allProjects);
  const canOperateDefault = useEnvironmentScope(
    defaultProject?.project.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const route = useComposerDraftStore((store) =>
    readReadyDraftDefault(draftId, defaultProject, canOperateDefault, store),
  );
  const preferredProject = route?.selection === "balance" ? null : route;
  // Send can see a newly granted scope before the next render needs load samples.
  const automaticEnvironment =
    input.automaticEnvironment || defaultProject?.selection === "balance";
  const balancedId = draftThread?.loadBalancedEnvironmentId;
  const needsLoadBalancing =
    route?.selection === "balance" ||
    (!route &&
      input.automaticEnvironment &&
      (!balancedId ||
        (!composerHasAttachments &&
          !draftThread?.promotedTo &&
          environmentById.get(balancedId)?.connection.phase !== "connected")));
  const eligibleEnvironmentIds = automaticEnvironment
    ? logicalProjectEnvironments
        .filter((candidate) => {
          const environment = environmentById.get(candidate.environmentId);
          return (
            environment?.connection.phase === "connected" &&
            (loadBalancingSettings.loadBalancingWeights[candidate.environmentId] ?? 50) > 0 &&
            providersByEnvironment
              .get(candidate.environmentId)
              ?.some(
                (provider) =>
                  matchesSelectedProvider(provider, selectedProvider, activeProviderInstanceId) &&
                  (environment.serverConfig?.settings
                    ? resolveReportedProviderEnabled(
                        environment.serverConfig.settings,
                        candidate.projectId,
                        provider,
                      )
                    : provider.enabled) &&
                  provider.installed &&
                  provider.status !== "error" &&
                  provider.auth.status !== "unauthenticated" &&
                  provider.availability !== "unavailable",
              )
          );
        })
        .toSorted((a, b) => {
          if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
          return a.label.localeCompare(b.label) || a.environmentId.localeCompare(b.environmentId);
        })
        .map((candidate) => candidate.environmentId)
    : [];
  const draftEnvironmentId = automaticEnvironment ? (draftThread?.environmentId ?? null) : null;
  const linkedEnvironments = useLinkedEnvironments(draftEnvironmentId);
  const loadBalancingCandidates = environmentsReadingEveryThread({
    threadContexts: referencedThreadContexts,
    candidateEnvironmentIds: eligibleEnvironmentIds,
    draftEnvironmentId,
    linkedEnvironments,
  });
  const loadBalancing = useLoadBalancedEnvironment(
    needsLoadBalancing ? loadBalancingCandidates : [],
    loadBalancingSettings.loadBalancingWeights,
  );
  const mountedRoutingScope = useRef<object | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- invalidates send preparation when the draft or project scope closes
  useLayoutEffect(() => {
    mountedRoutingScope.current = { draftId, activeProjectKey };
    return () => {
      mountedRoutingScope.current = null;
    };
  }, [draftId, activeProjectKey]);
  const readRouting = useStableCallback(() => ({
    input,
    automaticEnvironment,
    loadBalancingCandidates,
  }));
  const readWorktreeBase = async (projectRef: ScopedProjectRef, branch: string | null) => {
    const cwd = readProject(projectRef)?.workspaceRoot;
    if (!cwd) return null;
    const { environmentId } = projectRef;
    const call = { signal: AbortSignal.timeout(5_000) };
    if (branch) {
      let cursor: number | undefined;
      do {
        const matching = await readRefs(
          {
            environmentId,
            input: {
              cwd,
              query: branch.slice(0, 256),
              cursor,
              includeMatchingRemoteRefs: true,
              // Only a refresh confirms a base created outside T3 Code since the last listing.
              refresh: cursor === undefined,
            },
          },
          call,
        );
        if (matching._tag !== "Success") break;
        if (matching.value.refs.some((ref) => ref.name === branch)) return branch;
        cursor = matching.value.nextCursor ?? undefined;
      } while (cursor !== undefined && !call.signal.aborted);
    }
    const result = await readRefs({ environmentId, input: { cwd, limit: 2 } }, call);
    return result._tag === "Success" ? resolveDefaultWorktreeBaseBranch(result.value.refs) : null;
  };
  const readWorktreeBaseStable = useStableCallback(readWorktreeBase);
  const refreshBeforeSend = (isGitRepo = true) => {
    if (!draftId || !draftThread || draftThread.promotedTo) return null;
    const originalDraft = getDraftSession(draftId);
    const scope = mountedRoutingScope.current;
    if (!originalDraft || originalDraft.promotedTo || !scope) return null;
    const readPreferred = (routing: DraftEnvironmentRoutingInput) =>
      readReadyDraftDefault(draftId, selectDraftDefault(originalDraft, routing, readProjects()));
    const preferred = readPreferred(input);
    const shouldBalance =
      preferred?.selection === "balance" ||
      (!preferred &&
        automaticEnvironment &&
        isAutomaticDraftEnvironment(originalDraft) &&
        originalDraft.loadBalancedEnvironmentId != null &&
        !composerHasAttachments);
    const routeMachine = preferred !== null || shouldBalance;
    if (!routeMachine && !needsInitialBranch(originalDraft, isGitRepo, activeProjectIsScratch))
      return null;
    const composerDraft = useComposerDraftStore.getState().getComposerDraft(draftId);
    const matchesSendContext = (latest: DraftEnvironmentRoutingInput) =>
      latest.draftId === draftId &&
      latest.activeProjectKey === activeProjectKey &&
      latest.selectedProvider === selectedProvider &&
      latest.activeProviderInstanceId === activeProviderInstanceId;
    const readCurrentRouting = () => {
      const current = readRouting();
      if (mountedRoutingScope.current !== scope || !matchesSendContext(current.input)) return null;
      if (!matchesDraftForSend(originalDraft, getDraftSession(draftId), routeMachine)) return null;
      if (!routeMachine) return current;

      if (useComposerDraftStore.getState().getComposerDraft(draftId) !== composerDraft) return null;
      if (!shallow(readPreferred(current.input), preferred)) return null;
      if (!shouldBalance) return current;

      if (!current.automaticEnvironment || current.input.composerHasAttachments) return null;
      if (
        current.input.loadBalancingSettings.loadBalancingWeights !==
        loadBalancingSettings.loadBalancingWeights
      )
        return null;
      if (!arrayElementsEqual(current.loadBalancingCandidates, loadBalancingCandidates))
        return null;
      return current;
    };
    // A first send can beat the branch picker even when the machine is already chosen.
    if (!routeMachine) {
      const { environmentId, projectId } = originalDraft;
      const cwd = readProject(scopeProjectRef(environmentId, projectId))?.workspaceRoot;
      if (!cwd) return null;
      return readInitialBranchRefs(environmentId, cwd).then((refs): boolean | "changed" => {
        if (!readCurrentRouting()) return "changed";
        const branch = resolveDefaultWorktreeBaseBranch(refs);
        const currentBranch = getDraftSession(draftId)?.branch;
        // A failed or empty lookup cannot contradict a base the user has already picked.
        if (currentBranch != null)
          return branch === null || currentBranch === branch ? true : "changed";
        if (branch !== null) {
          flushSync(() =>
            setDraftThreadContext(draftId, {
              branch,
              environmentSelection: originalDraft.environmentSelection ?? "auto",
            }),
          );
        }
        return true;
      });
    }
    const selection =
      preferred && !shouldBalance
        ? Promise.resolve(preferred.project.environmentId)
        : loadBalancing.refreshSelection(loadBalancingCandidates);
    return selection.then(async (environmentId) => {
      const current = readCurrentRouting();
      if (!current) return "changed";
      const target = automaticDraftDestination(
        originalDraft,
        preferred,
        current.input.logicalProjectEnvironments,
        environmentId,
      );
      if (!target) {
        toastManager.add({
          type: "warning",
          ...loadBalancingSendWarning(
            {
              pending: false,
              threadContexts: referencedThreadContexts,
              candidateEnvironmentIds: loadBalancingCandidates,
              draftEnvironmentId,
              linkedEnvironments,
            },
            m,
          ),
        });
        return false;
      }
      const { projectRef } = target;
      const moved = changesProject(originalDraft, projectRef);
      const workspace = moved ? await retargetDraftWorkspace(originalDraft, projectRef) : {};
      const isWorktree = (workspace.envMode ?? originalDraft.envMode) === "worktree";
      const branch =
        isWorktree && (moved || originalDraft.branch === null)
          ? await readWorktreeBase(projectRef, originalDraft.branch)
          : moved
            ? null
            : originalDraft.branch;
      const latest = readCurrentRouting();
      if (
        !latest ||
        (shouldBalance &&
          !latest.input.logicalProjectEnvironments.some(
            (candidate) =>
              candidate.environmentId === environmentId &&
              candidate.projectId === projectRef.projectId,
          ))
      )
        return "changed";

      carryFanoutSelections(originalDraft, projectRef.environmentId);
      // The send must read the target project's composer and provider context after retargeting.
      flushSync(() => setDraftThreadContext(draftId, { ...target, ...workspace, branch }));
      return true;
    });
  };
  const environmentChangeScope = `${draftId ?? ""}:${activeProjectKey ?? ""}`;
  // The busy state belongs to the request that set it, so an older request settling late
  // (abandoned, or superseded by a newer switch) can never clear a newer one's.
  const [busyEnvironmentChange, setBusyEnvironmentChange] = useState<{
    readonly environmentId: EnvironmentId;
    readonly scope: string;
  } | null>(null);
  const isEnvironmentChanging = busyEnvironmentChange?.scope === environmentChangeScope;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs the open draft with a ready project default or a settled load-balancing choice
  useEffect(() => {
    if (
      (!preferredProject && (!needsLoadBalancing || loadBalancing.pending)) ||
      !draftId ||
      isEnvironmentChanging ||
      sendInFlightRef.current
    )
      return;
    const draft = getDraftSession(draftId);
    if (!draft || draft !== draftThread || draft.promotedTo) return;
    const target = automaticDraftDestination(
      draft,
      preferredProject,
      logicalProjectEnvironments,
      loadBalancing.environmentId,
    );
    if (!target) return;
    const { projectRef } = target;
    const base = worktreeBase(draft);
    carryFanoutSelections(draft, projectRef.environmentId);
    setDraftThreadContext(draftId, {
      ...target,
      ...(base === null ? {} : { branch: base }),
    });
    if (changesProject(draft, projectRef)) {
      const workspace = trackDestinationWorkspace(draftId, draft, projectRef);
      if (base !== null) {
        // The base stays only while the destination keeps the draft a worktree and has the branch.
        const checked = Promise.all([workspace, readWorktreeBaseStable(projectRef, base)]).then(
          ([resolvedWorkspace, resolvedBase]) => {
            const latest = getDraftSession(draftId);
            if (!isCurrent() || !latest) return false;
            // Pinning the destination can change the machine selection while keeping the same base.
            if (latest.worktreePath !== null || latest.branch !== base) return true;
            const environmentSelection = latest.environmentSelection ?? target.environmentSelection;
            const branch = resolvedWorkspace.envMode !== "worktree" ? null : (resolvedBase ?? base);
            if (branch !== base)
              flushSync(() => setDraftThreadContext(draftId, { environmentSelection, branch }));
            return true;
          },
        );
        const isCurrent = trackPendingDraftCheckout(draftId, projectRef, checked);
      }
    }
  }, [
    preferredProject,
    draftThread,
    needsLoadBalancing,
    loadBalancing.pending,
    loadBalancing.environmentId,
    isEnvironmentChanging,
    draftId,
    logicalProjectEnvironments,
    sendInFlightRef,
    getDraftSession,
    setDraftThreadContext,
    readWorktreeBaseStable,
  ]);
  // A change in flight belongs to the draft and project it started on.
  const environmentChangeRef = useRef<{
    readonly controller: AbortController;
    readonly environmentId: EnvironmentId;
    readonly scope: string;
  } | null>(null);
  const environmentChangeScopeRef = useRef("");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors the current change scope into a ref that async environment switches compare against
  useLayoutEffect(() => {
    environmentChangeScopeRef.current = environmentChangeScope;
  });
  // Leaving the scope, or unmounting, abandons a change still in flight.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- abandons an in-flight environment change when the draft or project scope changes or unmounts
  useLayoutEffect(
    () => () => {
      if (environmentChangeRef.current?.scope === environmentChangeScope) {
        environmentChangeRef.current.controller.abort();
        environmentChangeRef.current = null;
      }
    },
    [environmentChangeScope],
  );
  const readPendingEnvironmentChange = () => {
    const pending = environmentChangeRef.current;
    return pending !== null && pending.scope === environmentChangeScopeRef.current ? pending : null;
  };
  const onAutoEnvironment = () => {
    if (envLocked || !draftId || sendInFlightRef.current) return;
    if (composerHasAttachments) {
      toastManager.add({
        type: "warning",
        id: "load-balancing-attachments",
        title: m(msg("Keep attachments on this machine")),
        description: m(
          msg(
            "Remove attachments before choosing automatic routing, then attach them on the selected machine.",
          ),
        ),
      });
      return;
    }
    environmentChangeRef.current?.controller.abort();
    environmentChangeRef.current = null;
    setBusyEnvironmentChange(null);
    loadBalancing.refresh(
      logicalProjectEnvironments
        .filter(
          ({ environmentId }) =>
            environmentById.get(environmentId)?.connection.phase === "connected",
        )
        .map(({ environmentId }) => environmentId),
    );
    const draft = getDraftSession(draftId);
    setDraftThreadContext(draftId, {
      environmentSelection: "user-auto",
      loadBalancedEnvironmentId: null,
      branch: draft ? worktreeBase(draft) : null,
      worktreePath: null,
    });
  };
  const onAutoEnvironmentStable = useStableCallback(onAutoEnvironment);
  const autoEnvironmentLabel = automaticEnvironment
    ? !needsLoadBalancing
      ? gt`Auto balance`
      : loadBalancing.pending
        ? gt`Checking machines…`
        : loadBalancing.failed
          ? gt`Auto balance unavailable`
          : gt`Auto balance`
    : undefined;

  const onEnvironmentChange = (nextEnvironmentId: EnvironmentId) => {
    if (envLocked || !draftId || sendInFlightRef.current) return;
    const originalDraft = getDraftSession(draftId);
    if (!originalDraft || originalDraft.promotedTo) return;
    const target = logicalProjectEnvironments.find(
      (env) => env.environmentId === nextEnvironmentId,
    );
    if (!target) return;
    environmentChangeRef.current?.controller.abort();
    const request = {
      controller: new AbortController(),
      environmentId: target.environmentId,
      scope: environmentChangeScope,
    };
    environmentChangeRef.current = request;
    setBusyEnvironmentChange(null);
    const readSwitchingDraft = () => {
      const currentDraft = getDraftSession(draftId);
      if (
        environmentChangeRef.current !== request ||
        pastedSecretReferenceFiles(getComposerDraft(draftId)?.prompt ?? "").length > 0 ||
        environmentChangeScopeRef.current !== request.scope ||
        sendInFlightRef.current ||
        !currentDraft ||
        currentDraft.promotedTo ||
        currentDraft.environmentId !== originalDraft.environmentId ||
        currentDraft.projectId !== originalDraft.projectId
      )
        return null;
      return currentDraft;
    };
    // `triagePrompt` is the prompt the target machine prepared for a triage draft.
    const retarget = async (
      project: (typeof allProjects)[number],
      triagePrompt?: string,
    ): Promise<void> => {
      const draft = readSwitchingDraft();
      if (!draft) return;
      const projectRef = scopeProjectRef(target.environmentId, project.id);
      // Use the catalog-backed list: an unpaired machine can still have a cached project snapshot.
      const findDestination = (projects: typeof allProjects) =>
        projects.find(
          (candidate) =>
            candidate.environmentId === projectRef.environmentId &&
            candidate.id === projectRef.projectId,
        );
      const workspaceRoot = findDestination(readProjects())?.workspaceRoot;
      const controller = new AbortController();
      const unsubscribe = subscribeProjects((projects) => {
        if (findDestination(projects)?.workspaceRoot !== workspaceRoot) controller.abort();
      });
      const workspaceRead =
        workspaceRoot === undefined
          ? Promise.resolve({})
          : retargetDraftWorkspace(
              draft,
              projectRef,
              AbortSignal.any([request.controller.signal, controller.signal]),
            );
      const base = worktreeBase(draft);
      const [defaultWorkspace, resolvedBase] = await Promise.all([
        workspaceRead.finally(unsubscribe),
        base === null ? null : readWorktreeBase(projectRef, base),
      ]);
      const currentDraft = readSwitchingDraft();
      if (!currentDraft) return;
      const destination = findDestination(readProjects());
      if (!destination) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: m(msg("Could not switch machine")),
            description: m(msg("This project is no longer available.")),
          }),
        );
        return;
      }
      if (controller.signal.aborted || destination.workspaceRoot !== workspaceRoot) {
        return retarget(destination, triagePrompt);
      }
      const workspace: Partial<Pick<DraftSessionState, "envMode" | "startFromOrigin">> =
        currentDraft.workspaceExplicit || currentDraft.worktreePath !== null
          ? {}
          : defaultWorkspace;
      if (triagePrompt !== undefined) {
        // Read now, so text typed while the machine prepared the session is kept.
        const prompt = getComposerDraft(draftId)?.prompt ?? "";
        const nextPrompt = replaceTriagePlaybookLink(prompt, triagePrompt);
        if (nextPrompt !== prompt) setPrompt(draftId, nextPrompt);
      }
      const moved = changesProject(currentDraft, projectRef);
      const keptBase =
        moved &&
        resolvedBase !== null &&
        (workspace.envMode ?? currentDraft.envMode) === "worktree" &&
        worktreeBase(currentDraft) === base
          ? { branch: resolvedBase }
          : {};
      carryFanoutSelections(currentDraft, target.environmentId);
      if (activeProjectIsScratch) {
        setLogicalProjectDraftThreadId(
          deriveLogicalProjectKeyFromSettings(destination, projectGroupingSettings),
          projectRef,
          draftId,
          {
            environmentSelection: "manual",
            loadBalancedEnvironmentId: null,
            ...workspace,
            ...keptBase,
          },
        );
      } else {
        setDraftThreadContext(draftId, {
          projectRef,
          environmentSelection: "manual",
          loadBalancedEnvironmentId: null,
          ...workspace,
          ...keptBase,
        });
      }
      if (moved) seedDraftModelSelection(draftId, projectRef);
    };
    const finish = () => {
      if (environmentChangeRef.current === request) environmentChangeRef.current = null;
      setBusyEnvironmentChange((busy) => (busy === request ? null : busy));
    };
    const knownProject = allProjects.find(
      (project) =>
        project.environmentId === target.environmentId && project.id === target.projectId,
    );
    // The playbook and context files exist only on the machine that prepared them.
    const followsTriage = isTriagePrompt(getComposerDraft(draftId)?.prompt ?? "");
    if (target.projectId !== null && !knownProject) {
      finish();
      return;
    }
    const prepareTriagePrompt = async () => {
      const prepared = await prepareTriage({
        environmentId: target.environmentId,
        input: { client: currentClientMetadata() },
      });
      if (prepared._tag === "Success") return prepared.value.prompt;
      if (!isAtomCommandInterrupted(prepared)) {
        const error = squashAtomCommandFailure(prepared);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: m(msg("Could not switch machine")),
            description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
          }),
        );
      }
      return null;
    };
    const switchMachine = async () => {
      const triagePrompt = followsTriage ? await prepareTriagePrompt() : undefined;
      if (triagePrompt === null) return;
      const project =
        knownProject ??
        (await openScratchProject(target.environmentId, m(msg("Could not switch machine"))));
      if (project) await retarget(project, triagePrompt);
    };
    setBusyEnvironmentChange(request);
    void switchMachine().finally(finish);
  };
  const onEnvironmentChangeStable = useStableCallback(onEnvironmentChange);

  return {
    needsLoadBalancing,
    loadBalancing,
    refreshBeforeSend,
    onAutoEnvironmentStable,
    autoEnvironmentLabel,
    isEnvironmentChanging,
    readPendingEnvironmentChange,
    onEnvironmentChangeStable,
  };
}
