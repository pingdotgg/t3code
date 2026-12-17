import { useEnvironmentQuery } from "./query";
import { useAtomValue } from "@effect/atom-react";
import { secondTick } from "@t3tools/client-runtime/clock";
import {
  vcsActionLabelText,
  type VcsActionState,
  type VcsActionTarget,
} from "@t3tools/client-runtime/state/vcs";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import * as Haptics from "expo-haptics";
import { msg, useMessages } from "gt-react-native";
import { useSyncExternalStore } from "react";

import type { MessageResolver } from "../i18n/messages";
import { appAtomRegistry } from "./atom-registry";
import { vcsActionManager } from "./vcs";
import { gitEnvironment } from "./git";
import { useAtomCommand } from "./use-atom-command";
import { CommandId } from "@t3tools/contracts";

export function useVcsActionState(target: VcsActionTarget): VcsActionState {
  return useAtomValue(vcsActionManager.stateAtom(target));
}

interface RepositoryGitAction {
  readonly threadRef: ScopedThreadRef;
  readonly cwd: string;
}

// The tracked repository a thread last ran an action in, so the thread can show its progress.
const repositoryGitActionAtom = Atom.make<RepositoryGitAction | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:repository-git-action"),
);

export function noteRepositoryGitAction(action: RepositoryGitAction): void {
  appAtomRegistry.set(repositoryGitActionAtom, action);
}

export interface GitActionResultNotification {
  readonly type: "success" | "error";
  readonly title: string;
  readonly description?: string;
  readonly prUrl?: string;
}

const RESULT_DISMISS_MS = 5_000;

interface PendingGitActionResult {
  readonly notification: GitActionResultNotification;
  readonly timer: ReturnType<typeof setTimeout>;
}

const gitActionResultsAtom = Atom.make<ReadonlyMap<string, PendingGitActionResult>>(new Map()).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:git-action-results"),
);

function gitActionResultKey({ environmentId, threadId }: ScopedThreadRef): string {
  return JSON.stringify([environmentId, threadId]);
}

export function showGitActionResult({
  threadRef,
  ...notification
}: GitActionResultNotification & { readonly threadRef: ScopedThreadRef }): void {
  // Best effort: devices without a haptics engine reject.
  Haptics.notificationAsync(
    notification.type === "success"
      ? Haptics.NotificationFeedbackType.Success
      : Haptics.NotificationFeedbackType.Error,
  ).catch(() => undefined);
  const key = gitActionResultKey(threadRef);
  const results = new Map(appAtomRegistry.get(gitActionResultsAtom));
  const previous = results.get(key);
  if (previous !== undefined) clearTimeout(previous.timer);
  results.set(key, {
    notification,
    timer: setTimeout(() => dismissGitActionResult(threadRef), RESULT_DISMISS_MS),
  });
  appAtomRegistry.set(gitActionResultsAtom, results);
}

export function dismissGitActionResult(threadRef: ScopedThreadRef | null): void {
  if (threadRef === null) return;
  const key = gitActionResultKey(threadRef);
  const results = appAtomRegistry.get(gitActionResultsAtom);
  const entry = results.get(key);
  if (entry === undefined) return;
  clearTimeout(entry.timer);
  const next = new Map(results);
  next.delete(key);
  appAtomRegistry.set(gitActionResultsAtom, next);
}

export type GitActionProgressPhase = "idle" | "running" | "success" | "error";

export interface GitActionProgress {
  readonly phase: GitActionProgressPhase;
  readonly label: string | null;
  readonly description: string | null;
  readonly prUrl?: string;
  readonly onCancel?: () => void;
}

const subscribeNever = () => () => {};

const EMPTY_PROGRESS: GitActionProgress = {
  phase: "idle",
  label: null,
  description: null,
};

function formatElapsedSeconds(
  ms: number | null,
  nowMs: number,
  resolve: MessageResolver,
): string | null {
  if (ms === null) return null;
  const elapsed = Math.max(0, Math.floor((nowMs - ms) / 1000));
  if (elapsed < 2) return null;
  return resolve(msg`Running for ${{ elapsed: String(elapsed) }}s`);
}

/** Checkout progress and the selected thread's own Git result. */
export function useGitActionProgress(
  target: VcsActionTarget,
  threadRef: ScopedThreadRef | null,
): GitActionProgress {
  const m = useMessages();
  const threadFolderState = useVcsActionState(target);
  const repositoryCwd = useAtomValue(repositoryGitActionAtom, (action) =>
    action !== null &&
    threadRef !== null &&
    action.threadRef.environmentId === threadRef.environmentId &&
    action.threadRef.threadId === threadRef.threadId
      ? action.cwd
      : null,
  );
  const repositoryState = useVcsActionState({
    environmentId: threadRef?.environmentId ?? null,
    cwd: repositoryCwd,
  });
  const actionState = repositoryState.isRunning ? repositoryState : threadFolderState;
  const actionTarget = repositoryState.isRunning
    ? { environmentId: threadRef?.environmentId ?? null, cwd: repositoryCwd }
    : target;
  const resultKey = threadRef === null ? null : gitActionResultKey(threadRef);
  const result = useAtomValue(gitActionResultsAtom, (results) =>
    resultKey === null ? undefined : results.get(resultKey)?.notification,
  );
  const resolve = useMessages();
  const cancelSplit = useAtomCommand(gitEnvironment.cancelCommitWorkflow, { reportFailure: true });
  const workflow = useEnvironmentQuery(
    actionTarget.environmentId && actionTarget.cwd
      ? gitEnvironment.workflowProgress({
          environmentId: actionTarget.environmentId,
          input: { cwd: actionTarget.cwd },
        })
      : null,
  ).data;
  const running = actionState.isRunning || workflow?.state === "running";

  // Only a running action shows elapsed time, so only it subscribes to the second tick.
  const nowMs = useSyncExternalStore(
    running ? secondTick.subscribe : subscribeNever,
    secondTick.getSnapshot,
    secondTick.getSnapshot,
  );

  if (running) {
    const description =
      actionState.lastOutputLine ??
      formatElapsedSeconds(
        workflow?.activity?.startedAtMs ??
          actionState.hookStartedAtMs ??
          actionState.phaseStartedAtMs,
        nowMs,
        m,
      );
    return {
      phase: "running",
      label:
        workflow?.state === "running"
          ? (workflow.activity?.label ?? workflow.label)
          : vcsActionLabelText(actionState, resolve),
      description,
      ...(actionState.operation === "split_commits" &&
      actionState.actionId &&
      actionTarget.environmentId &&
      actionTarget.cwd
        ? {
            onCancel: () => {
              if (!actionState.actionId || !actionTarget.environmentId || !actionTarget.cwd) return;
              void cancelSplit({
                environmentId: actionTarget.environmentId,
                input: { commandId: CommandId.make(actionState.actionId), cwd: actionTarget.cwd },
              });
            },
          }
        : {}),
    };
  }

  if (actionState.error)
    return { phase: "error", label: "Source control failed", description: actionState.error };

  if (result) {
    return {
      phase: result.type,
      label: result.title,
      description: result.description ?? null,
      prUrl: result.prUrl,
    };
  }

  return EMPTY_PROGRESS;
}
