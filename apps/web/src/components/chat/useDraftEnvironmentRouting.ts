import { useMessages, msg, useGT } from "gt-react";
import { pastedSecretReferenceFiles } from "@t3tools/client-runtime/secret-request";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import { useLoadBalancedEnvironment } from "../../hooks/useLoadBalancedEnvironment";
import type { AddProjectTarget } from "../../hooks/useAddProjectTargets";
import { useLogicalProjectEnvironments } from "../../hooks/useLogicalProjectEnvironments";
import { useScratchProject } from "../../hooks/useScratchProject";
import { useStableCallback } from "../../hooks/useStableCallback";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ThreadContextRecord } from "@t3tools/contracts/composerContext";
import { repositoryGroupingKeyOf, type ScopedProjectRef } from "@t3tools/contracts/environment";
import { type ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { resolveReportedProviderEnabled } from "@t3tools/contracts/settings";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { taskNeedsMac } from "@t3tools/shared/loadBalancing";
import { isTriagePrompt, replaceTriagePlaybookLink } from "@t3tools/shared/triagePrompt";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { shallow } from "zustand/shallow";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { useComposerDraftStore, DraftId } from "../../composerDraftStore";
import { type EnvironmentPresentation, useEnvironmentProviders } from "../../state/environments";
import { currentClientMetadata } from "../../connection/platform";
import { readProject, readProjects, subscribeProjects, useProjects } from "../../state/entities";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import type { DraftSessionState } from "../../composerDraftStore";
import { environmentsReadingEveryThread } from "./composerSend.logic";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { retargetDraftWorkspace } from "../../lib/retargetDraftWorkspace";
import { cloneProjectOverSsh } from "../../lib/addProjectToMachine";
import { silenceProjectCloneToasts } from "../../state/projectClones";
import { trackPendingWorkspaceDefault } from "../../lib/draftWorkspaceDefaults";
import { vcsEnvironment } from "../../state/vcs";
import { readInitialBranchRefs } from "../../state/queries";
import { resolveDefaultWorktreeBaseBranch } from "@t3tools/client-runtime/state/vcs";
import { seedDraftModelSelection } from "../../lib/seedDraftModelSelection";
import { draftFanoutSelectionsAtom } from "./chatViewSend";

interface DraftEnvironmentRoutingInput {
  readonly draftId: DraftId | null;
  readonly draftThread: DraftSessionState | null;
  readonly envLocked: boolean;
  readonly automaticEnvironment: boolean;
  readonly logicalProjectEnvironments: ReturnType<typeof useLogicalProjectEnvironments>;
  /** Machines without the project; picking one clones it there first. */
  readonly cloneTargets: readonly AddProjectTarget[];
  readonly environmentById: ReadonlyMap<EnvironmentId, EnvironmentPresentation>;
  readonly providersByEnvironment: ReturnType<typeof useEnvironmentProviders>;
  readonly loadBalancingSettings: {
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

// A send waits on this; a read stuck on a reconnecting machine falls back to no project file.
function readDestinationWorkspace(draft: DraftSessionState, projectRef: ScopedProjectRef) {
  return retargetDraftWorkspace(draft, projectRef, AbortSignal.timeout(5_000));
}

// The base a new worktree starts from follows the draft to another machine unless that machine
// answers without it. An unreadable or empty branch list is no reason to drop the user's pick.
function worktreeBase(draft: DraftSessionState) {
  return draft.envMode === "worktree" && draft.worktreePath === null ? draft.branch : null;
}

function changesProject(draft: DraftSessionState, projectRef: ScopedProjectRef) {
  return (
    draft.environmentId !== projectRef.environmentId || draft.projectId !== projectRef.projectId
  );
}

/**
 * Which machine an unsent draft runs on: automatic load balancing across the
 * project's machines, or a manual switch, which may first open a scratch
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
    automaticEnvironment,
    logicalProjectEnvironments,
    cloneTargets,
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
  const balancedId = draftThread?.loadBalancedEnvironmentId;
  const balancedMachineOffline =
    balancedId != null && environmentById.get(balancedId)?.connection.phase !== "connected";
  const needsLoadBalancing =
    automaticEnvironment &&
    (!balancedId ||
      (!composerHasAttachments && !draftThread?.promotedTo && balancedMachineOffline));
  const repository = allProjects.find(
    (project) =>
      project.environmentId === draftThread?.environmentId && project.id === draftThread.projectId,
  )?.repositoryIdentity;
  // With project grouping off, a machine's own checkout is not listed; a clone would collide with it.
  const machinesWithCheckout = new Set(
    repository
      ? allProjects
          .filter(
            (project) =>
              project.repositoryIdentity &&
              repositoryGroupingKeyOf(project.repositoryIdentity) ===
                repositoryGroupingKeyOf(repository),
          )
          .map((project) => project.environmentId)
      : [],
  );
  // Machines without the project compete too; a send that picks one clones it there first.
  const eligibleEnvironmentIds = automaticEnvironment
    ? [
        ...logicalProjectEnvironments,
        ...cloneTargets
          .filter((target) => !machinesWithCheckout.has(target.environmentId))
          .map((target) => ({ ...target, projectId: null, isPrimary: false })),
      ]
        .filter((candidate) => {
          const environment = environmentById.get(candidate.environmentId);
          return (
            environment?.connection.phase === "connected" &&
            (loadBalancingSettings.loadBalancingWeights[candidate.environmentId] ?? 50) > 0 &&
            providersByEnvironment
              .get(candidate.environmentId)
              ?.some(
                (provider) =>
                  (activeProviderInstanceId === null ||
                    provider.instanceId === activeProviderInstanceId) &&
                  provider.driver === selectedProvider &&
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
  // Recover the draft onto an existing checkout so it can send and clone from there.
  const recoveryCandidates =
    needsLoadBalancing && balancedMachineOffline
      ? loadBalancingCandidates.filter((id) =>
          logicalProjectEnvironments.some((candidate) => candidate.environmentId === id),
        )
      : [];
  const loadBalancing = useLoadBalancedEnvironment(
    needsLoadBalancing
      ? recoveryCandidates.length > 0
        ? recoveryCandidates
        : loadBalancingCandidates
      : [],
    loadBalancingSettings.loadBalancingWeights,
    (environmentId) => cloneTargets.some((target) => target.environmentId === environmentId),
  );
  // With nowhere better to go, a project on one machine starts there, as it does without Auto.
  const onlyMachineId =
    logicalProjectEnvironments.length === 1 ? logicalProjectEnvironments[0]!.environmentId : null;
  const mountedRoutingScope = useRef<object | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- invalidates send preparation when the draft or project scope closes
  useLayoutEffect(() => {
    mountedRoutingScope.current = { draftId, activeProjectKey };
    return () => {
      mountedRoutingScope.current = null;
    };
  }, [draftId, activeProjectKey]);
  const readRouting = useStableCallback(() => ({ input, loadBalancingCandidates }));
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
    const shouldBalance = automaticEnvironment && !composerHasAttachments;
    if (
      !shouldBalance &&
      (!isGitRepo ||
        activeProjectIsScratch ||
        originalDraft.envMode !== "worktree" ||
        originalDraft.worktreePath !== null ||
        originalDraft.branch !== null)
    )
      return null;
    const composerDraft = useComposerDraftStore.getState().getComposerDraft(draftId);
    const readCurrentRouting = () => {
      const current = readRouting();
      const latestDraft = getDraftSession(draftId);
      const draftMatches =
        latestDraft === originalDraft ||
        // The picker may fill an empty base while any of the routing reads are pending.
        // A local pick also switches to manual. Accept that only when staying on this machine.
        (originalDraft.envMode === "worktree" &&
          originalDraft.branch === null &&
          latestDraft?.branch != null &&
          shallow(latestDraft, {
            ...originalDraft,
            branch: latestDraft.branch,
            environmentSelection:
              !shouldBalance && latestDraft.environmentSelection === "manual"
                ? "manual"
                : (originalDraft.environmentSelection ?? "auto"),
            // A fresh draft lacks this key; any store update writes it as null.
            loadBalancedEnvironmentId: originalDraft.loadBalancedEnvironmentId ?? null,
          }));
      return mountedRoutingScope.current === scope &&
        current.input.draftId === draftId &&
        current.input.activeProjectKey === activeProjectKey &&
        current.input.selectedProvider === selectedProvider &&
        current.input.activeProviderInstanceId === activeProviderInstanceId &&
        draftMatches &&
        // Machines that come or go meanwhile, even the last alternative, do not stop the send.
        (!shouldBalance ||
          (!current.input.composerHasAttachments &&
            current.input.loadBalancingSettings.loadBalancingWeights ===
              loadBalancingSettings.loadBalancingWeights &&
            useComposerDraftStore.getState().getComposerDraft(draftId) === composerDraft))
        ? current
        : null;
    };
    // A first send can beat the branch picker even when the machine is already chosen.
    if (!shouldBalance) {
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
    const macs = taskNeedsMac(composerDraft?.prompt ?? "")
      ? loadBalancingCandidates.filter(
          (id) => environmentById.get(id)?.serverConfig?.environment.platform.os === "darwin",
        )
      : [];
    const candidates = macs.length > 0 ? macs : loadBalancingCandidates;
    return loadBalancing.refreshSelection(candidates).then(async (picked) => {
      const current = readCurrentRouting();
      if (!current) return "changed";
      // A machine that dropped out since cannot take the thread.
      const balancedTo = current.loadBalancingCandidates.find((id) => id === picked) ?? null;
      const cloneTarget = current.input.cloneTargets.find(
        (candidate) => candidate.environmentId === balancedTo,
      );
      const source = readProject(
        scopeProjectRef(originalDraft.environmentId, originalDraft.projectId),
      );
      const cloned =
        cloneTarget && source
          ? await cloneProjectOverSsh(source, cloneTarget, { waitUntilReady: true }).catch(
              (error: unknown) => {
                // The draft still sits on a machine that has the project, so it sends there.
                toastManager.add(
                  stackedThreadToast({
                    type: "warning",
                    title: gt`Could not clone to ${{ machine: cloneTarget.label }}; sending here`,
                    description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
                  }),
                );
                return null;
              },
            )
          : undefined;
      if (cloned === null) return readCurrentRouting() !== null ? true : "changed";
      const balancedProjectId =
        cloned ??
        current.input.logicalProjectEnvironments.find(
          (candidate) => candidate.environmentId === balancedTo,
        )?.projectId;
      const here = scopeProjectRef(originalDraft.environmentId, originalDraft.projectId);
      // With no machine to pick, or one that drops out before the draft is there, the thread
      // starts where the draft is, as it does without Auto.
      const destinations =
        balancedTo !== null && balancedProjectId != null
          ? [scopeProjectRef(balancedTo, balancedProjectId), here]
          : [here];
      for (const projectRef of destinations) {
        const moved = changesProject(originalDraft, projectRef);
        const workspace = moved ? await readDestinationWorkspace(originalDraft, projectRef) : {};
        const isWorktree = (workspace.envMode ?? originalDraft.envMode) === "worktree";
        const branch =
          isWorktree && (moved || originalDraft.branch === null)
            ? ((await readWorktreeBase(projectRef, originalDraft.branch)) ??
              worktreeBase(originalDraft))
            : moved
              ? null
              : originalDraft.branch;
        const latest = readCurrentRouting();
        if (!latest) return "changed";
        // A project cloned just now may not be listed yet; the clone itself resolved it.
        if (
          moved &&
          cloned === undefined &&
          !(
            latest.loadBalancingCandidates.includes(projectRef.environmentId) &&
            latest.input.logicalProjectEnvironments.some(
              (candidate) =>
                candidate.environmentId === projectRef.environmentId &&
                candidate.projectId === projectRef.projectId,
            )
          )
        )
          continue;

        carryFanoutSelections(originalDraft, projectRef.environmentId);
        // The send must read the target project's composer and provider context after retargeting.
        flushSync(() =>
          setDraftThreadContext(draftId, {
            projectRef,
            environmentSelection: "auto",
            loadBalancedEnvironmentId: projectRef.environmentId,
            ...workspace,
            // The picker may have filled an empty base meanwhile.
            branch: moved ? branch : (getDraftSession(draftId)?.branch ?? branch),
          }),
        );
        return true;
      }
      return false;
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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- writes the resolved load-balanced environment into the draft store once the async pick settles
  useEffect(() => {
    if (
      !needsLoadBalancing ||
      loadBalancing.pending ||
      !draftId ||
      isEnvironmentChanging ||
      sendInFlightRef.current
    )
      return;
    const draft = getDraftSession(draftId);
    if (!draft) return;
    // A machine without the project is only cloned to when a send picks it, so the draft
    // waits where it is, already balanced.
    const chosenId = loadBalancing.environmentId ?? onlyMachineId;
    if (cloneTargets.some((env) => env.environmentId === chosenId)) {
      setDraftThreadContext(draftId, {
        environmentSelection: "auto",
        loadBalancedEnvironmentId: draft.environmentId,
      });
      return;
    }
    const target = logicalProjectEnvironments.find(
      (environment) => environment.environmentId === chosenId,
    );
    if (!target?.projectId) return;
    const projectRef = scopeProjectRef(target.environmentId, target.projectId);
    const base = worktreeBase(draft);
    carryFanoutSelections(draft, target.environmentId);
    setDraftThreadContext(draftId, {
      projectRef,
      environmentSelection: "auto",
      loadBalancedEnvironmentId: target.environmentId,
      ...(base === null ? {} : { branch: base }),
    });
    if (changesProject(draft, projectRef)) {
      const current = { envMode: draft.envMode, startFromOrigin: draft.startFromOrigin };
      const workspace = readDestinationWorkspace(draft, projectRef);
      trackPendingWorkspaceDefault(
        draftId,
        projectRef,
        current,
        workspace.then((resolved) => ({ ...current, ...resolved })),
      );
      if (base !== null) {
        // The base stays only while the destination keeps the draft a worktree and has the branch.
        void Promise.all([workspace, readWorktreeBaseStable(projectRef, base)]).then(
          ([resolvedWorkspace, resolvedBase]) => {
            const latest = getDraftSession(draftId);
            if (
              latest?.environmentId !== projectRef.environmentId ||
              latest.projectId !== projectRef.projectId ||
              latest.environmentSelection !== "auto" ||
              latest.worktreePath !== null ||
              latest.branch !== base
            )
              return;
            const branch =
              (resolvedWorkspace.envMode ?? draft.envMode) !== "worktree"
                ? null
                : (resolvedBase ?? base);
            if (branch !== base)
              setDraftThreadContext(draftId, { environmentSelection: "auto", branch });
          },
        );
      }
    }
  }, [
    needsLoadBalancing,
    loadBalancing.pending,
    loadBalancing.environmentId,
    onlyMachineId,
    isEnvironmentChanging,
    draftId,
    logicalProjectEnvironments,
    cloneTargets,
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
      environmentSelection: "auto",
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
        : gt`Auto balance`
    : undefined;

  const onEnvironmentChange = (nextEnvironmentId: EnvironmentId) => {
    if (envLocked || !draftId || sendInFlightRef.current) return;
    const originalDraft = getDraftSession(draftId);
    if (!originalDraft || originalDraft.promotedTo) return;
    const target = logicalProjectEnvironments.find(
      (env) => env.environmentId === nextEnvironmentId,
    );
    if (!target) {
      const cloneTarget = cloneTargets.find((env) => env.environmentId === nextEnvironmentId);
      if (cloneTarget) cloneToMachine(draftId, originalDraft, cloneTarget);
      return;
    }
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
        base !== null &&
        (workspace.envMode ?? currentDraft.envMode) === "worktree" &&
        worktreeBase(currentDraft) === base
          ? { branch: resolvedBase ?? base }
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
  // The draft lands on the new project as soon as the clone starts; its composer shows the
  // clone and holds sends until it finishes.
  const cloneToMachine = (
    draftId: DraftId,
    originalDraft: DraftSessionState,
    target: AddProjectTarget,
  ) => {
    const source = readProject(
      scopeProjectRef(originalDraft.environmentId, originalDraft.projectId),
    );
    if (!source) return;
    environmentChangeRef.current?.controller.abort();
    const request = {
      controller: new AbortController(),
      environmentId: target.environmentId,
      scope: environmentChangeScope,
    };
    environmentChangeRef.current = request;
    setBusyEnvironmentChange(request);
    const onStarted = (projectId: ProjectId) => {
      const draft = getDraftSession(draftId);
      if (
        environmentChangeRef.current !== request ||
        environmentChangeScopeRef.current !== request.scope ||
        sendInFlightRef.current ||
        !draft ||
        draft.promotedTo ||
        draft.environmentId !== originalDraft.environmentId ||
        draft.projectId !== originalDraft.projectId
      )
        return;
      const projectRef = scopeProjectRef(target.environmentId, projectId);
      silenceProjectCloneToasts(projectRef);
      carryFanoutSelections(draft, target.environmentId);
      setDraftThreadContext(draftId, {
        projectRef,
        environmentSelection: "manual",
        loadBalancedEnvironmentId: null,
      });
      seedDraftModelSelection(draftId, projectRef);
    };
    void cloneProjectOverSsh(source, target, { onStarted })
      .catch((error: unknown) => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: m(msg("Could not switch machine")),
            description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
          }),
        );
      })
      .finally(() => {
        if (environmentChangeRef.current === request) environmentChangeRef.current = null;
        setBusyEnvironmentChange((busy) => (busy === request ? null : busy));
      });
  };
  const onEnvironmentChangeStable = useStableCallback(onEnvironmentChange);

  return {
    refreshBeforeSend,
    onAutoEnvironmentStable,
    autoEnvironmentLabel,
    isEnvironmentChanging,
    readPendingEnvironmentChange,
    onEnvironmentChangeStable,
  };
}
