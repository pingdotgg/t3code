import type { OrchestrationV2AppThread } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type * as ServerSettings from "../serverSettings.ts";
import {
  threadPullRequestsOf,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";

export const THREAD_FACTS_APP_CONTEXT_KEY = "rucode_thread_facts";

const MAX_LINKS_PER_LIST = 10;

export function threadFactsCard(
  thread: Pick<
    OrchestrationV2AppThread,
    | "worktreePath"
    | "branch"
    | "pullRequests"
    | "linkedPullRequest"
    | "branchPullRequest"
    | "issues"
  >,
): string | undefined {
  const lines: string[] = [];
  if (thread.worktreePath) lines.push(`Worktree: ${thread.worktreePath}`);
  if (thread.branch) lines.push(`Branch: ${thread.branch}`);

  const pullRequests = visibleThreadPullRequests(threadPullRequestsOf(thread));
  if (pullRequests.length > 0) {
    lines.push("Pull requests:");
    for (const link of pullRequests.slice(0, MAX_LINKS_PER_LIST)) {
      lines.push(`- #${link.number} ${link.url}${link.watch !== undefined ? " (watched)" : ""}`);
    }
    if (pullRequests.length > MAX_LINKS_PER_LIST) {
      lines.push(`- and ${pullRequests.length - MAX_LINKS_PER_LIST} more`);
    }
  }

  const issues = thread.issues ?? [];
  if (issues.length > 0) {
    const keys = issues.slice(0, MAX_LINKS_PER_LIST).map((issue) => issue.displayKey);
    if (issues.length > MAX_LINKS_PER_LIST) {
      keys.push(`and ${issues.length - MAX_LINKS_PER_LIST} more`);
    }
    lines.push(`Issues: ${keys.join(", ")}`);
  }

  if (lines.length === 0) return undefined;
  return `RuCode thread facts (current as of this message):\n${lines.join("\n")}`;
}

export const forProvider = Effect.fn("ThreadFacts.forProvider")(function* (
  serverSettings: ServerSettings.ServerSettingsService["Service"],
  thread: OrchestrationV2AppThread,
): Effect.fn.Return<ReadonlyArray<{ readonly key: string; readonly text: string }>> {
  const settings = yield* serverSettings.getSettings.pipe(
    Effect.catch((cause) =>
      Effect.logWarning("Failed to read settings for thread facts.", { cause }).pipe(
        Effect.as(undefined),
      ),
    ),
  );
  if (!settings?.threadFactsEnabled) return [];

  const text = threadFactsCard(thread);
  return text === undefined ? [] : [{ key: THREAD_FACTS_APP_CONTEXT_KEY, text }];
});
