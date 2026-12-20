import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  resolveThreadAutoMergeMenuState,
  type ThreadAutoMergeTarget,
} from "@t3tools/client-runtime/thread-pull-request-compatibility";
import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  type EnvironmentId,
  type ExecutionEnvironmentCapabilities,
  type PullRequestAutoMergeStopReason,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import type { UiTranslator } from "@t3tools/shared/uiLocale";
import { msg, useMessages } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { readEnvironmentScope } from "../state/session";
import { threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import { useUiTranslation } from "./useUiTranslation";

export function buildThreadAutoMergeMenuOption({
  environmentId,
  capabilities,
  thread,
}: {
  readonly environmentId: EnvironmentId;
  readonly capabilities: ExecutionEnvironmentCapabilities | null | undefined;
  readonly thread: Parameters<typeof resolveThreadAutoMergeMenuState>[0]["thread"];
}) {
  const state = resolveThreadAutoMergeMenuState({ capabilities, thread });
  if (state === null) return null;
  const canOperate = readEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canWriteSourceControl = readEnvironmentScope(environmentId, AuthSourceControlWriteScope);
  return {
    state,
    canArm: canOperate && canWriteSourceControl,
    canCancel: canOperate,
  };
}

export function formatAutoMergeStopReason(
  reason: PullRequestAutoMergeStopReason | undefined,
  detail: string | undefined,
  t: UiTranslator,
): string {
  switch (reason) {
    case "checks-failed":
      return detail ? t("Checks failed: {detail}", { detail }) : t("Checks failed");
    case "checks-awaiting-approval":
      return detail
        ? t("Checks awaiting approval: {detail}", { detail })
        : t("Checks awaiting approval");
    case "no-checks":
      return t("No CI checks reported");
    case "conflicting":
      return t("Merge conflict detected");
    case "needs-rebase":
      return t("Branch requires a rebase");
    case "changes-requested":
      return t("Changes requested in review");
    case "new-comments":
      return detail
        ? t("New review comments from {detail}", { detail })
        : t("New review comments arrived");
    case "head-changed":
      return t("New commits pushed to branch");
    case "draft":
      return t("Pull request is a draft");
    case "merge-queue-removed":
      return detail
        ? t("Removed from merge queue: {detail}", { detail })
        : t("Removed from merge queue");
    case "closed":
      return t("Pull request was closed");
    case "merge-failed":
      return detail ?? t("Pull request merge failed");
    case "unreadable":
      return detail ?? t("Could not read pull request from host");
    default:
      return detail ?? t("Auto-merge stopped");
  }
}

export function useThreadAutoMergeAction() {
  const t = useUiTranslation();
  const m = useMessages();
  const setAutoMergeSettle = useAtomCommand(threadEnvironment.setPullRequestAutoMergeSettle, {
    reportFailure: false,
  });

  const armAutoMerge = async (
    threadRef: ScopedThreadRef,
    target?: Partial<
      Pick<ThreadAutoMergeTarget, "url" | "host" | "target" | "repository" | "number" | "projectId">
    >,
  ) => {
    const result = await setAutoMergeSettle({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        enabled: true,
        ...(target?.projectId !== undefined ? { projectId: target.projectId } : {}),
        ...(target?.url !== undefined ? { url: target.url } : {}),
        ...(target?.host !== undefined ? { host: target.host } : {}),
        ...(target?.target !== undefined ? { target: target.target } : {}),
        ...(target?.repository !== undefined ? { repository: target.repository } : {}),
        ...(target?.number !== undefined ? { number: target.number } : {}),
      },
    });
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: t("Could not enable auto-merge"),
          description:
            thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
        }),
      );
      return;
    }
    const reply = result.value;
    if (reply.status === "cancelled") {
      return;
    }
    if (reply.status === "merged") {
      toastManager.add({
        type: "success",
        title: t("Merged #{number} and settled", { number: reply.number }),
      });
      return;
    }
    if (reply.status === "already-merged") {
      toastManager.add({
        type: "success",
        title: t("#{number} is already merged; thread settled", { number: reply.number }),
      });
      return;
    }
    toastManager.add({
      type: "info",
      title: t("Auto-merge enabled"),
      description: t("#{number} will merge and settle when checks pass", {
        number: reply.number,
      }),
    });
  };

  const cancelAutoMerge = async (
    threadRef: ScopedThreadRef,
    target?: Partial<
      Pick<ThreadAutoMergeTarget, "url" | "host" | "target" | "repository" | "number">
    >,
  ) => {
    const result = await setAutoMergeSettle({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        enabled: false,
        ...(target?.url !== undefined ? { url: target.url } : {}),
        ...(target?.host !== undefined ? { host: target.host } : {}),
        ...(target?.target !== undefined ? { target: target.target } : {}),
        ...(target?.repository !== undefined ? { repository: target.repository } : {}),
        ...(target?.number !== undefined ? { number: target.number } : {}),
      },
    });
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: t("Could not cancel auto-merge"),
          description:
            thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
        }),
      );
      return;
    }
    toastManager.add({
      type: "info",
      title: t("Auto-merge cancelled"),
      description: `#${result.value.number}`,
    });
  };

  return { armAutoMerge, cancelAutoMerge };
}
