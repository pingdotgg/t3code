import { worktreeSetupAgentStarted } from "@t3tools/client-runtime/worktree-setup";
import {
  pendingWorktreeSetupStage,
  type ScopedThreadRef,
  type WorktreeSetupSnapshot,
} from "@t3tools/contracts";
import { T } from "gt-react";
import { useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { vcsEnvironment } from "../../state/vcs";
import { Spinner } from "../ui/spinner";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

/**
 * What a cloud thread's machine is doing while something waits for it, or null. A thread's first
 * message always waits, so it shows from the press instead of from the first report. A failure is
 * left to whatever waited, which reports it in the same words.
 */
export function useCloudMachineProgress(input: {
  readonly threadRef: ScopedThreadRef;
  readonly isCloud: boolean;
  /** When the thread's first message was sent, until something answers it. */
  readonly firstMessageSentAt: string | null;
}): WorktreeSetupSnapshot | null {
  const { threadRef, isCloud, firstMessageSentAt } = input;
  const query = useEnvironmentQuery(
    isCloud
      ? vcsEnvironment.worktreeSetup({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId },
        })
      : null,
  );
  const reported = query.data?.purpose === "machine" ? query.data : null;
  // Once the machine reported in, an empty stream means it is ready, not that it is yet to start.
  const [reportedFor, setReportedFor] = useState<string | null>(null);
  if (reported !== null && reportedFor !== threadRef.threadId) setReportedFor(threadRef.threadId);
  if (reported !== null) {
    return reported.phase === "running" && !worktreeSetupAgentStarted(reported) ? reported : null;
  }
  if (!isCloud || firstMessageSentAt === null || reportedFor === threadRef.threadId) return null;
  return {
    threadId: threadRef.threadId,
    phase: "running",
    startedAt: firstMessageSentAt,
    endedAt: null,
    branch: null,
    baseRef: null,
    worktreePath: null,
    setupScript: null,
    stages: [
      {
        ...pendingWorktreeSetupStage("machine"),
        status: "running",
        startedAt: firstMessageSentAt,
      },
    ],
    error: null,
    sequence: 0,
    purpose: "machine",
  };
}

/** The same progress in one line, for when files or a terminal wait and no message does. */
export function cloudMachineBannerItem(snapshot: WorktreeSetupSnapshot): ComposerBannerStackItem {
  // Between two steps the last finished one still says how far it is.
  const stage =
    snapshot.stages.findLast((candidate) => candidate.status === "running") ??
    snapshot.stages.findLast((candidate) => candidate.status === "done");
  return {
    id: "cloud-machine",
    variant: "default",
    group: "environment",
    icon: <Spinner size="sm" tone="muted" />,
    title: stage?.detail ?? <T>Getting your cloud machine ready</T>,
  };
}
