import {
  type EnvironmentId,
  type MessageId,
  type ProviderInstanceId,
  type RuntimeRequestId,
} from "@t3tools/contracts";
import { useState } from "react";
import { type ComposerSubmissionIntent } from "../../composer-logic";
import { type SessionPhase, type Thread } from "../../types";
import {
  createLocalDispatchSnapshot,
  hasServerAcknowledgedLocalDispatch,
  type LocalDispatchSnapshot,
} from "../ChatView.logic";

export function useLocalDispatchState(input: {
  environmentId: EnvironmentId;
  /** The scoped route thread key, which stays the same when a draft is promoted. */
  threadKey: string;
  activeThread: Thread | undefined;
  activeLatestRun: Thread["latestRun"] | null;
  latestUserMessageId: MessageId | null;
  phase: SessionPhase;
  activePendingApproval: RuntimeRequestId | null;
  activePendingUserInput: RuntimeRequestId | null;
  threadError: string | null | undefined;
}) {
  const [localDispatchEntry, setLocalDispatchEntry] = useState<{
    readonly threadKey: string;
    readonly snapshot: LocalDispatchSnapshot;
  } | null>(null);
  if (localDispatchEntry !== null && localDispatchEntry.threadKey !== input.threadKey) {
    setLocalDispatchEntry(null);
  }
  const localDispatch =
    localDispatchEntry !== null && localDispatchEntry.threadKey === input.threadKey
      ? localDispatchEntry.snapshot
      : null;

  const resetLocalDispatch = () => {
    setLocalDispatchEntry((current) =>
      current !== null && current.threadKey === input.threadKey ? null : current,
    );
  };

  const serverAcknowledgedLocalDispatch = hasServerAcknowledgedLocalDispatch({
    localDispatch,
    phase: input.phase,
    latestRun: input.activeLatestRun,
    latestUserMessageId: input.latestUserMessageId,
    runtime: input.activeThread?.runtime ?? null,
    hasPendingApproval: input.activePendingApproval !== null,
    hasPendingUserInput: input.activePendingUserInput !== null,
    threadError: input.threadError,
  });
  const activeLocalDispatch = serverAcknowledgedLocalDispatch ? null : localDispatch;
  const beginLocalDispatch = (options?: {
    preparingWorktree?: boolean;
    submissionIntent?: ComposerSubmissionIntent;
    providerInstanceId?: ProviderInstanceId;
  }) => {
    const preparingWorktree = Boolean(options?.preparingWorktree);
    setLocalDispatchEntry((current) => {
      const currentSnapshot =
        current !== null && current.threadKey === input.threadKey ? current.snapshot : null;
      const active = serverAcknowledgedLocalDispatch ? null : currentSnapshot;
      if (active) {
        const submissionIntent = options?.submissionIntent ?? active.submissionIntent;
        const providerInstanceId = options?.providerInstanceId ?? active.providerInstanceId;
        if (
          active.preparingWorktree === preparingWorktree &&
          active.submissionIntent === submissionIntent &&
          active.providerInstanceId === providerInstanceId
        ) {
          return current;
        }
        return {
          threadKey: input.threadKey,
          snapshot: { ...active, preparingWorktree, submissionIntent, providerInstanceId },
        };
      }
      return {
        threadKey: input.threadKey,
        snapshot: createLocalDispatchSnapshot(input.activeThread, {
          ...options,
          environmentId: input.environmentId,
          latestUserMessageId: input.latestUserMessageId,
        }),
      };
    });
  };

  return {
    beginLocalDispatch,
    resetLocalDispatch,
    localDispatchStartedAt: activeLocalDispatch?.startedAt ?? null,
    isPreparingWorktree: activeLocalDispatch?.preparingWorktree ?? false,
    isSendBusy: activeLocalDispatch !== null,
    localDispatchProviderInstanceId: activeLocalDispatch?.providerInstanceId ?? null,
    backgroundSubmissionPending: activeLocalDispatch?.submissionIntent === "background",
  };
}
