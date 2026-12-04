import type { OrchestrationV2AppThread } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type * as ServerSettings from "../serverSettings.ts";
import {
  threadPullRequestsOf,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";

export const THREAD_FACTS_APP_CONTEXT_KEY = "rucode_thread_facts";

const MAX_LINKS_PER_LIST = 10;
const MAX_VALUE_BYTES = 1024;
const MAX_CARD_BYTES = 8192;
const TRUNCATED = "…[truncated]";

function truncate(text: string, maxBytes: number): string {
  const encoder = new TextEncoder();
  const buffer = new Uint8Array(maxBytes);
  if (encoder.encodeInto(text, buffer).read === text.length) return text;
  const room = buffer.subarray(0, maxBytes - encoder.encode(TRUNCATED).length);
  return `${text.slice(0, encoder.encodeInto(text, room).read)}${TRUNCATED}`;
}

// Provider adapters wrap the card in <external_…> tags unescaped, so no value may close them or add lines.
const cardValue = (value: string) =>
  truncate(value.replace(/[<>\p{Cc}\p{Zl}\p{Zp}]/gu, encodeURIComponent), MAX_VALUE_BYTES);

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
  if (thread.worktreePath) lines.push(`Worktree: ${cardValue(thread.worktreePath)}`);
  if (thread.branch) lines.push(`Branch: ${cardValue(thread.branch)}`);

  const pullRequests = visibleThreadPullRequests(threadPullRequestsOf(thread));
  if (pullRequests.length > 0) {
    lines.push("Pull requests:");
    for (const link of pullRequests.slice(0, MAX_LINKS_PER_LIST)) {
      const watched = link.watch !== undefined ? " (watched)" : "";
      lines.push(`- #${link.number} ${cardValue(link.url)}${watched}`);
    }
    if (pullRequests.length > MAX_LINKS_PER_LIST) {
      lines.push(`- and ${pullRequests.length - MAX_LINKS_PER_LIST} more`);
    }
  }

  const issues = thread.issues ?? [];
  if (issues.length > 0) {
    const keys = issues.slice(0, MAX_LINKS_PER_LIST).map((issue) => cardValue(issue.displayKey));
    if (issues.length > MAX_LINKS_PER_LIST) {
      keys.push(`and ${issues.length - MAX_LINKS_PER_LIST} more`);
    }
    lines.push(`Issues: ${keys.join(", ")}`);
  }

  if (lines.length === 0) return undefined;
  return truncate(
    `RuCode thread facts (current as of this message):\n${lines.join("\n")}`,
    MAX_CARD_BYTES,
  );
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
