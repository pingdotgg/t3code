import { msg } from "gt-i18n";
import {
  PULL_REQUEST_AUTO_FIX_MAX_ATTEMPTS,
  type PullRequestAutoFixState,
  type ThreadPullRequestKey,
} from "@t3tools/contracts/threadPullRequest";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentCapabilities } from "@t3tools/contracts/environment";
import type { EnvironmentThreadShell } from "./state/models.ts";
import { normalizeThreadPullRequestKey } from "./threadPullRequests.ts";

/** "unsupported" until the environment's server config has loaded. */
export function threadPullRequestLinkMode(
  capabilities: ExecutionEnvironmentCapabilities | null | undefined,
) {
  return capabilities ? ("multiple" as const) : ("unsupported" as const);
}

/** The server refuses new watches on settled, archived, and subagent threads. */
export function canStartThreadPullRequestWatch(
  thread: Pick<EnvironmentThreadShell, "archivedAt" | "settledAt" | "settledOverride" | "lineage">,
): boolean {
  return (
    thread.archivedAt === null &&
    thread.settledAt === null &&
    thread.settledOverride !== "settled" &&
    thread.lineage.relationshipToParent !== "subagent"
  );
}

export function planThreadPullRequestMutation({
  capabilities,
  threadId,
  reference,
  linked,
}: {
  capabilities: ExecutionEnvironmentCapabilities | null | undefined;
  threadId: ThreadId;
  reference: ThreadPullRequestKey & { readonly url: string };
  linked: boolean;
}) {
  const key = normalizeThreadPullRequestKey(reference);
  switch (threadPullRequestLinkMode(capabilities)) {
    case "multiple":
      return linked
        ? {
            type: "thread.pull-request.link" as const,
            input: { threadId, ...reference, ...key, source: "manual" as const },
          }
        : {
            type: "thread.pull-request.unlink" as const,
            input: {
              threadId,
              ...key,
            },
          };
    case "unsupported":
      return null;
  }
}

export function autoFixStatus(state: PullRequestAutoFixState) {
  const count = state.attempts + "/" + PULL_REQUEST_AUTO_FIX_MAX_ATTEMPTS;
  switch (state.status) {
    case "no-push":
      return msg`Auto-fix paused · No push · ${{ count }}`;
    case "attempt-limit":
      return msg`Auto-fix paused · Attempt limit · ${{ count }}`;
    case "fixing":
      return msg`Fixing CI · ${{ count }}`;
    case "watching":
      return msg`Auto-fix CI · ${{ count }}`;
  }
}
