import { useMessages, msg, useGT } from "gt-react";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import { pastedSecretReferenceFiles } from "@t3tools/client-runtime/secret-request";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import { useLoadBalancedEnvironment } from "../../hooks/useLoadBalancedEnvironment";
import { useLogicalProjectEnvironments } from "../../hooks/useLogicalProjectEnvironments";
import { useScratchProject } from "../../hooks/useScratchProject";
import { useStableCallback } from "../../hooks/useStableCallback";
import {
  type EnvironmentId,
  type ProviderDriverKind,
  ProviderInstanceId,
  resolveReportedProviderEnabled,
  type ScopedProjectRef,
  type ThreadContextRecord,
} from "@t3tools/contracts";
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
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { useComposerDraftStore, DraftId } from "../../composerDraftStore";
import { type EnvironmentPresentation, useEnvironmentProviders } from "../../state/environments";
import { connectPairing } from "../../connection/onboarding";
import { environmentProjects } from "../../state/projects";
import { waitForAtomValue } from "../../state/waitForAtomValue";
import { randomUUID } from "../../lib/utils";
import { currentClientMetadata } from "../../connection/platform";
import { readProject, readProjects, subscribeProjects, useProjects } from "../../state/entities";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import type { DraftSessionState } from "../../composerDraftStore";
import { environmentsReadingEveryThread, loadBalancingSendWarning } from "./composerSend.logic";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { retargetDraftWorkspace } from "../../lib/retargetDraftWorkspace";
import { trackPendingWorkspaceDefault } from "../../lib/draftWorkspaceDefaults";
import { vcsEnvironment } from "../../state/vcs";
import { readInitialBranchRefs } from "../../state/queries";
import { resolveDefaultWorktreeBaseBranch } from "../BranchToolbar.logic";
import { seedDraftModelSelection } from "../../lib/seedDraftModelSelection";
import { draftFanoutSelectionsAtom } from "./chatViewSend";

interface DraftEnvironmentRoutingInput {
  readonly draftId: DraftId | null;
  readonly draftThread: DraftSessionState | null;
  readonly envLocked: boolean;
  readonly automaticEnvironment: boolean;
  readonly logicalProjectEnvironments: ReturnType<typeof useLogicalProjectEnvironments>;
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

// The base a new worktree starts from follows the draft to another machine when it exists there.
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
  const pair = useAtomCommand(connectPairing, { reportFailure: false });
  const prepareTriage = useAtomCommand(serverEnvironment.prepareTriage, { reportFailure: false });
  const setLogicalProjectDraftThreadId = useComposerDraftStore(
    (store) => store.setLogicalProjectDraftThreadId,
  );
  const allProjects = useProjects();
  const readRefs = useAtomCommand(vcsEnvironment.readRefs, { reportFailure: false });
  const { openScratchProject } = useScratchProject();
  const balancedId = draftThread?.loadBalancedEnvironmentId;
  const needsLoadBalancing =
    automaticEnvironment &&
    (!balancedId ||
      (!composerHasAttachments &&
        !draftThread?.promotedTo &&
        environmentById.get(balancedId)?.connection.phase !== "connected"));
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
    const shouldBalance =
      automaticEnvironment &&
      originalDraft.loadBalancedEnvironmentId != null &&
      !composerHasAttachments;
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
          }));
      return mountedRoutingScope.current === scope &&
        current.input.draftId === draftId &&
        current.input.activeProjectKey === activeProjectKey &&
        current.input.selectedProvider === selectedProvider &&
        current.input.activeProviderInstanceId === activeProviderInstanceId &&
        draftMatches &&
        (!shouldBalance ||
          (current.input.automaticEnvironment &&
            !current.input.composerHasAttachments &&
            current.input.loadBalancingSettings.loadBalancingWeights ===
              loadBalancingSettings.loadBalancingWeights &&
            current.loadBalancingCandidates.join("\n") === loadBalancingCandidates.join("\n") &&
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
    return loadBalancing.refreshSelection(loadBalancingCandidates).then(async (environmentId) => {
      const current = readCurrentRouting();
      if (!current) return false;
      const target = current.input.logicalProjectEnvironments.find(
        (candidate) => candidate.environmentId === environmentId,
      );
      if (!target?.projectId) {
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
      const projectRef = scopeProjectRef(target.environmentId, target.projectId);
      const moved = changesProject(originalDraft, projectRef);
      const workspace = moved ? await readDestinationWorkspace(originalDraft, projectRef) : {};
      const isWorktree = (workspace.envMode ?? originalDraft.envMode) === "worktree";
      const branch =
        isWorktree && (moved || originalDraft.branch === null)
          ? await readWorktreeBase(projectRef, originalDraft.branch)
          : moved
            ? null
            : originalDraft.branch;
      if (
        !readCurrentRouting()?.input.logicalProjectEnvironments.some(
          (candidate) =>
            candidate.environmentId === environmentId && candidate.projectId === target.projectId,
        )
      )
        return false;

      carryFanoutSelections(originalDraft, target.environmentId);
      // The send must read the target project's composer and provider context after retargeting.
      flushSync(() =>
        setDraftThreadContext(draftId, {
          projectRef,
          environmentSelection: "auto",
          loadBalancedEnvironmentId: target.environmentId,
          ...workspace,
          branch,
        }),
      );
      return true;
    });
  };
  const environmentChangeScope = `${draftId ?? ""}:${activeProjectKey ?? ""}`;
  // The busy state belongs to the request that set it, so an older request settling late
  // (abandoned, or superseded by a newer switch) can never clear a newer one's.
  const [busyEnvironmentChange, setBusyEnvironmentChange] = useState<{
    readonly environmentId: EnvironmentId | null;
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
    const target = logicalProjectEnvironments.find(
      (environment) => environment.environmentId === loadBalancing.environmentId,
    );
    if (!target?.projectId) return;
    const draft = getDraftSession(draftId);
    if (!draft) return;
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
    readonly environmentId: EnvironmentId | null;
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
        : loadBalancing.failed
          ? gt`Auto balance unavailable`
          : gt`Auto balance`
    : undefined;

  const launchMachine = useStableCallback((name: string) => {
    const bridge = window.desktopBridge?.machineLaunchers;
    if (
      !bridge ||
      !draftId ||
      envLocked ||
      sendInFlightRef.current ||
      readPendingEnvironmentChange()
    )
      return;
    const draft = getDraftSession(draftId);
    if (!draft || draft.promotedTo) return;
    const source = readProject(scopeProjectRef(draft.environmentId, draft.projectId));
    const repository = source?.repositoryIdentity?.canonicalKey;
    if (!repository) return;

    const requestId = randomUUID();
    const controller = new AbortController();
    const request = { controller, scope: environmentChangeScope, environmentId: null };
    environmentChangeRef.current = request;
    setBusyEnvironmentChange(request);
    const finish = () => {
      if (environmentChangeRef.current === request) environmentChangeRef.current = null;
      setBusyEnvironmentChange((busy) => (busy === request ? null : busy));
    };
    const toast = toastManager.add(
      stackedThreadToast({
        type: "loading",
        title: gt`Creating ${{ name }}…`,
        timeout: 0,
        actionProps: { children: gt`Cancel`, onClick: () => controller.abort() },
      }),
    );
    controller.signal.addEventListener(
      "abort",
      () => {
        finish();
        toastManager.close(toast);
        void bridge.cancel(requestId).catch(() => undefined);
      },
      { once: true },
    );

    let message = gt`Check the launcher command and its JSON output.`;
    const create = async () => {
      const result = await bridge.launch({ requestId, name, repository, branch: draft.branch });
      if (controller.signal.aborted) return;
      if (!result) throw new Error(message);
      message = gt`Could not pair with the new machine.`;
      const connected = await pair(
        { pairingUrl: result.pairingUrl },
        { signal: controller.signal },
      );
      if (controller.signal.aborted) return;
      if (connected._tag === "Failure") throw new Error(message);
      const environmentId = connected.value;
      message = gt`The project did not appear on the new machine.`;
      const root = normalizeProjectPathForComparison(result.workspaceRoot);
      const matches = (project: (typeof allProjects)[number]) =>
        project.environmentId === environmentId &&
        normalizeProjectPathForComparison(project.workspaceRoot) === root &&
        project.repositoryIdentity?.canonicalKey === repository;
      await waitForAtomValue({
        registry: appAtomRegistry,
        atom: environmentProjects.projectsAtom,
        predicate: (projects) => projects.some(matches),
        timeoutMs: 30000,
      });
      if (controller.signal.aborted) return;
      const destination = readProjects().find(matches);
      if (!destination) throw new Error(message);
      const current = getDraftSession(draftId);
      if (
        !current ||
        current.promotedTo ||
        current.environmentId !== draft.environmentId ||
        current.projectId !== draft.projectId ||
        sendInFlightRef.current ||
        pastedSecretReferenceFiles(getComposerDraft(draftId)?.prompt ?? "").length
      )
        return;
      const projectRef = scopeProjectRef(environmentId, destination.id);
      carryFanoutSelections(current, environmentId);
      setLogicalProjectDraftThreadId(
        deriveLogicalProjectKeyFromSettings(destination, projectGroupingSettings),
        projectRef,
        draftId,
        {
          environmentSelection: "manual",
          loadBalancedEnvironmentId: null,
          envMode: "local",
          worktreePath: null,
          branch: null,
          workspaceExplicit: true,
        },
      );
      seedDraftModelSelection(draftId, projectRef);
    };
    void create()
      .catch(() => {
        if (!controller.signal.aborted)
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt`Could not create machine`,
              description: message,
            }),
          );
      })
      .finally(() => {
        toastManager.close(toast);
        finish();
      });
  });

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
    launchMachine,
    onEnvironmentChangeStable,
  };
}
