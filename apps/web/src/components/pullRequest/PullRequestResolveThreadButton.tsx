import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  PullRequestDetailView,
  PullRequestRef,
  PullRequestConversationThread,
} from "@t3tools/contracts/pullRequest";
import { canResolvePullRequestThread } from "@t3tools/client-runtime/pull-request-editing";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useMessages, msg, useGT } from "gt-react";

import { pullRequestEnvironment } from "~/state/pullRequests";
import { useAtomCommand } from "~/state/use-atom-command";

import { isTrailingDoubleClick } from "../Sidebar.logic";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { readableFailure } from "./pullRequestDetail.logic";

/**
 * Resolves or unresolves a thread from the conversation, so threads without a diff line (such as
 * GitLab overview threads) can be resolved too. Callers put it on the thread's first comment only.
 */
export function PullRequestResolveThreadButton({
  environmentId,
  reference,
  detail,
  thread,
  disabled,
  onRefresh,
}: {
  environmentId: EnvironmentId;
  reference: PullRequestRef;
  detail: PullRequestDetailView;
  thread: Pick<PullRequestConversationThread, "id" | "isResolved" | "canResolve">;
  disabled: boolean;
  onRefresh: () => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const setThreadResolution = useAtomCommand(pullRequestEnvironment.setThreadResolution, {
    reportFailure: false,
  });
  if (!detail.capabilities.review.resolve || !canResolvePullRequestThread(detail, thread)) {
    return null;
  }

  const toggle = async () => {
    const result = await setThreadResolution({
      environmentId,
      input: { ...reference, threadId: thread.id, resolved: !thread.isResolved },
    });
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: m(msg("The conversation could not be updated")),
        description: readableFailure(
          isAtomCommandInterrupted(result) ? undefined : squashAtomCommandFailure(result),
          m(msg("Something went wrong. Try again.")),
        ),
      });
      return;
    }
    onRefresh();
  };

  return (
    <Button
      size="xs"
      variant="ghost"
      className="shrink-0"
      disabled={disabled}
      onKeyDown={(event) => {
        if (event.key === "Enter" && event.repeat) event.preventDefault();
      }}
      onClick={(event) => {
        if (!isTrailingDoubleClick(event.detail)) void toggle();
      }}
    >
      {thread.isResolved ? gt`Unresolve` : gt`Resolve`}
    </Button>
  );
}
