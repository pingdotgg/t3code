import type { EnvironmentId, MessageId, RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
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
  const [localDispatch, setLocalDispatch] = useState<LocalDispatchSnapshot | null>(null);
  const [localDispatchThreadKey, setLocalDispatchThreadKey] = useState(input.threadKey);
  if (localDispatchThreadKey !== input.threadKey) {
    setLocalDispatchThreadKey(input.threadKey);
    setLocalDispatch(null);
  }

  const resetLocalDispatch = () => {
    setLocalDispatch(null);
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
    setLocalDispatch((current) => {
      const active = serverAcknowledgedLocalDispatch ? null : current;
      if (active) {
        const submissionIntent = options?.submissionIntent ?? active.submissionIntent;
        const providerInstanceId = options?.providerInstanceId ?? active.providerInstanceId;
        return active.preparingWorktree === preparingWorktree &&
          active.submissionIntent === submissionIntent &&
          active.providerInstanceId === providerInstanceId
          ? active
          : { ...active, preparingWorktree, submissionIntent, providerInstanceId };
      }
      return createLocalDispatchSnapshot(input.activeThread, {
        ...options,
        environmentId: input.environmentId,
        latestUserMessageId: input.latestUserMessageId,
      });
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
