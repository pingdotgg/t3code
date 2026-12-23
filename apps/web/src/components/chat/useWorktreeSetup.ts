import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  pendingWorktreeSetupStage,
  WORKTREE_SETUP_STAGE_ORDER,
  type WorktreeSetupSnapshot,
} from "@t3tools/contracts/worktreeSetup";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { msg, useMessages } from "gt-react";
import { useState } from "react";
import { useComposerDraftStore } from "../../composerDraftStore";
import { useStableCallback } from "../../hooks/useStableCallback";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { useThreadStructureValue } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { vcsEnvironment } from "../../state/vcs";
import { useTerminalUiStateStore } from "../../terminalUiStateStore";
import type { Thread } from "../../types";
import { focusTerminal } from "../../lib/terminalFocus";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { selectRetryableWorkspacePreparationRunIds } from "./threadSelections";
import {
  holdWorktreeSetupSnapshot,
  resolveVisibleWorktreeSetup,
  resolveWorktreeSetupProgress,
  type HeldWorktreeSetup,
} from "../ChatView.logic";
import { worktreeSetupAgentStarted } from "@t3tools/client-runtime/worktree-setup";

// Share in-flight preparation retries across ChatView instances.
const retryingWorkspacePreparationRunIds = new Set<RunId>();

export function useWorktreeSetup(input: {
  readonly routeThreadRef: ScopedThreadRef;
  // Use the draft id until promotion: bootstrap rotates the thread id.
  readonly ownerKey: string;
  readonly activeThread:
    | { readonly id: ThreadId; readonly worktreePath: string | null }
    | undefined;
  readonly threadRef: ScopedThreadRef | null;
  readonly threadDetailRef: ScopedThreadRef | null;
  readonly runs: ThreadStructure["runs"];
  readonly activityRun: Thread["latestRun"] | null;
  readonly providerInstanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly localPreparing: boolean;
  readonly sendQueuesBehindSetup: boolean;
  readonly userMessages: ReadonlyArray<{ readonly id: string; readonly createdAt: string }>;
}) {
  const {
    routeThreadRef,
    ownerKey,
    activeThread,
    threadRef,
    threadDetailRef,
    runs,
    activityRun,
    providerInstanceEntries,
    localPreparing,
    sendQueuesBehindSetup,
    userMessages,
  } = input;
  const cancelWorktreeSetup = useAtomCommand(vcsEnvironment.cancelWorktreeSetup, {
    reportFailure: false,
  });
  const m = useMessages();
  const retryWorkspacePreparation = useAtomCommand(threadEnvironment.retryWorkspacePreparation);
  const storeEnsureTerminal = useTerminalUiStateStore((state) => state.ensureTerminal);
  const [startedSetup, setStartedSetup] = useState<{
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly ownerKey: string;
    readonly projectCheck: WorktreeSetupSnapshot | null;
  } | null>(null);
  // Retain the dropped snapshot until settled activity reaches the projection.
  const [held, setHeld] = useState<HeldWorktreeSetup | null>(null);
  const heldSnapshot = held?.snapshot ?? null;
  const started = startedSetup !== null && startedSetup.ownerKey === ownerKey;
  const target = started ? startedSetup : routeThreadRef;
  const runPreparing = activityRun?.status === "preparing";
  const retryableRunIdsKey = useThreadStructureValue(
    threadDetailRef,
    selectRetryableWorkspacePreparationRunIds,
  );
  // Stop settles the run before checkout cleanup publishes the final setup snapshot.
  const snapshotQuery = useEnvironmentQuery(
    started ||
      (heldSnapshot?.threadId === target.threadId && heldSnapshot.phase === "running") ||
      (activeThread?.id === routeThreadRef.threadId &&
        (localPreparing ||
          runPreparing ||
          activeThread.worktreePath !== null ||
          retryableRunIdsKey !== ""))
      ? vcsEnvironment.worktreeSetup({
          environmentId: target.environmentId,
          input: { threadId: target.threadId },
        })
      : null,
  );
  const latestSnapshot = snapshotQuery.isSuccess ? snapshotQuery.data : undefined;
  const [heldFor, setHeldFor] = useState<{
    readonly routeThreadRef: ScopedThreadRef;
    readonly latestSnapshot: WorktreeSetupSnapshot | null | undefined;
  }>({ routeThreadRef, latestSnapshot: undefined });
  if (heldFor.routeThreadRef !== routeThreadRef || heldFor.latestSnapshot !== latestSnapshot) {
    const routeChanged = heldFor.routeThreadRef !== routeThreadRef;
    setHeldFor({ routeThreadRef, latestSnapshot });
    // A cached subscription can answer for the new thread on the switch render itself.
    if (routeChanged || latestSnapshot !== undefined) {
      setHeld((current) =>
        holdWorktreeSetupSnapshot(routeChanged ? null : current, latestSnapshot ?? null),
      );
    }
  }
  const { snapshot: liveSnapshot, isPreparingWorktree } = resolveWorktreeSetupProgress({
    threadId: target.threadId,
    localPreparing,
    runStatus: activityRun?.status,
    latest: latestSnapshot,
    held: heldSnapshot,
  });
  const projectCheck = started && liveSnapshot === null ? startedSetup.projectCheck : null;
  const worktreeSetup =
    projectCheck ??
    resolveVisibleWorktreeSetup({
      live: liveSnapshot,
      recorded: null,
      runs,
      userMessages,
    });
  // After agent handoff, sends queue behind setup without awaiting its scripts.
  const blocksSend =
    !sendQueuesBehindSetup &&
    (worktreeSetup !== null
      ? worktreeSetup.phase === "running" && !worktreeSetupAgentStarted(worktreeSetup)
      : isPreparingWorktree);

  const [retryableRunIds, setRetryableRunIds] = useState({
    key: retryableRunIdsKey,
    ids: new Set(retryableRunIdsKey === "" ? [] : (retryableRunIdsKey.split("\n") as RunId[])),
  });
  if (retryableRunIds.key !== retryableRunIdsKey) {
    setRetryableRunIds({
      key: retryableRunIdsKey,
      ids: new Set(retryableRunIdsKey === "" ? [] : (retryableRunIdsKey.split("\n") as RunId[])),
    });
  }

  const begin = useStableCallback(
    (
      thread: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId } | null,
      checkingProject = false,
    ) => {
      const startedAt = checkingProject ? new Date().toISOString() : null;
      const projectCheck: WorktreeSetupSnapshot | null =
        thread && startedAt
          ? {
              threadId: thread.threadId,
              phase: "running",
              startedAt,
              endedAt: null,
              branch: null,
              baseRef: null,
              worktreePath: null,
              setupScript: null,
              stages: [
                {
                  ...pendingWorktreeSetupStage("check-project"),
                  status: "running",
                  startedAt,
                },
                ...WORKTREE_SETUP_STAGE_ORDER.map(pendingWorktreeSetupStage),
              ],
              error: null,
              sequence: 0,
            }
          : null;
      const setup = thread === null ? null : { ...thread, ownerKey, projectCheck };
      setStartedSetup(setup);
      if (!setup?.projectCheck) return;
      return () => {
        setStartedSetup((current) =>
          current === setup ? { ...setup, projectCheck: null } : current,
        );
      };
    },
  );
  const cancel = useStableCallback(async () => {
    if (!worktreeSetup || projectCheck || worktreeSetup.phase !== "running") return false;
    const result = await cancelWorktreeSetup({
      environmentId: target.environmentId,
      input: { threadId: worktreeSetup.threadId },
    });
    return result._tag === "Success" && result.value.cancelled;
  });
  const retryPreparation = useStableCallback((runId: RunId) => {
    if (!threadRef || retryingWorkspacePreparationRunIds.has(runId)) return;
    retryingWorkspacePreparationRunIds.add(runId);
    // The thread's own draft: while a queued message is edited, the composer shows that one's model.
    const draft = useComposerDraftStore.getState().getComposerDraft(threadRef);
    const pick =
      draft?.modelSelectionExplicit && draft.activeProvider
        ? draft.modelSelectionByProvider[draft.activeProvider]
        : undefined;
    const pickAvailable = providerInstanceEntries.some(
      (entry) => entry.instanceId === pick?.instanceId && entry.enabled && entry.isAvailable,
    );
    void retryWorkspacePreparation({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        runId,
        ...(pick && pickAvailable ? { modelSelection: pick } : {}),
      },
    })
      .then((result) => {
        if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: m(msg("Could not retry setup")),
            description:
              thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(msg("Try again.")),
          }),
        );
      })
      .finally(() => retryingWorkspacePreparationRunIds.delete(runId));
  });
  // Failed bootstrap deletes threads and terminals; expose terminals only for active threads.
  const setupThreadRef =
    worktreeSetup && threadRef && worktreeSetup.threadId === threadRef.threadId ? threadRef : null;
  const openSetupTerminal = setupThreadRef
    ? (terminalId: string) => {
        storeEnsureTerminal(setupThreadRef, terminalId, { open: true, active: true });
        focusTerminal(setupThreadRef, terminalId);
      }
    : null;

  return {
    worktreeSetup,
    isPreparingWorktree,
    blocksSend,
    retryableRunIds: retryableRunIds.ids,
    begin,
    cancel,
    retryPreparation,
    openSetupTerminal,
  };
}
