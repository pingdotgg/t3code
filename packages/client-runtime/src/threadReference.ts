import {
  COMPOSER_CONTEXT_MAX_RECORDS,
  type ComposerContextClipboardFragment,
  type ScopedThreadRef,
  type ThreadContextRecord,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import {
  threadContextRecord,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { hostedThreadLink } from "@t3tools/shared/threadLinks";

import { resolveThreadCurrentPullRequestLink } from "./threadPullRequests.ts";
import { mFallback, msg, part, plural } from "gt-i18n";
import type { M } from "gt-i18n";

export interface ThreadReferenceCopyTarget {
  readonly kind: "pull-request" | "thread";
  /** The plain text: a PR URL, or a link that opens the thread from anywhere. */
  readonly value: string;
  /** What a toast or palette row shows for the copy. */
  readonly description: string;
  /** T3's clipboard format, which pastes a thread back into a composer as a chip. */
  readonly fragment?: ComposerContextClipboardFragment;
  readonly clipboardTarget: string;
  readonly successTitle: string;
  readonly failureTitle: string;
}

export interface ThreadChipCopyInput {
  readonly threadRef: ScopedThreadRef;
  readonly title: string;
}

/**
 * A link that opens the thread from anywhere, through `hostedAppUrl`, this build's hosted app. It
 * pastes back as a chip into any composer whose agent reads that thread's machine.
 */
export function threadChipCopyTarget(
  threadRef: ScopedThreadRef,
  title: string,
  hostedAppUrl?: string,
  resolve: M = mFallback,
): ThreadReferenceCopyTarget {
  const record = threadContextRecord(threadRef, title);
  return {
    kind: "thread",
    value: hostedThreadLink(threadRef, hostedAppUrl),
    description: record.title,
    fragment: { version: 1, source: { environmentId: threadRef.environmentId }, records: [record] },
    clipboardTarget: "thread",
    successTitle: resolve(msg("Thread copied")),
    failureTitle: resolve(msg("Failed to copy thread")),
  };
}

/**
 * Links that open each thread from anywhere, joined by newlines, paired with one clipboard
 * fragment so pasting into a T3 Code composer turns every readable thread into a chip.
 */
export function threadsChipCopyTarget(
  threads: ReadonlyArray<ThreadChipCopyInput>,
  hostedAppUrl?: string,
  resolve: M = mFallback,
): ThreadReferenceCopyTarget | null {
  const unique: ThreadChipCopyInput[] = [];
  const seen = new Set<string>();
  for (const thread of threads) {
    const key = `${thread.threadRef.environmentId}/${thread.threadRef.threadId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(thread);
  }
  const first = unique[0];
  if (!first) return null;
  if (unique.length === 1) {
    return threadChipCopyTarget(first.threadRef, first.title, hostedAppUrl, resolve);
  }
  const records: ThreadContextRecord[] = [];
  const takenContextIds = new Set<string>();
  for (const thread of unique) {
    const base = threadContextRecord(thread.threadRef, thread.title);
    let contextId = base.contextId;
    for (let attempt = 0; takenContextIds.has(contextId); attempt += 1) {
      contextId = toKindScopedComposerContextId(
        "thread",
        `${thread.threadRef.environmentId}/${thread.threadRef.threadId}/${attempt}`,
      );
    }
    takenContextIds.add(contextId);
    records.push(contextId === base.contextId ? base : { ...base, contextId });
  }
  const count = unique.length;
  return {
    kind: "thread",
    value: unique.map((thread) => hostedThreadLink(thread.threadRef, hostedAppUrl)).join("\n"),
    description: records.map((record) => record.title).join(", "),
    fragment: {
      version: 1,
      source: { environmentId: first.threadRef.environmentId },
      records: records.slice(0, COMPOSER_CONTEXT_MAX_RECORDS),
    },
    clipboardTarget: "threads",
    successTitle: resolve(
      msg`${plural(
        { count },
        {
          one: part`${{ count }} thread copied`,
          other: part`${{ count }} threads copied`,
        },
      )}`,
    ),
    failureTitle: resolve(msg("Failed to copy threads")),
  };
}

export function resolveThreadReferenceCopyTarget(
  input: {
    readonly threadRef: ScopedThreadRef;
    readonly title: string;
    /** Undefined means no PR panel; null means its URL is not available yet. */
    readonly openPanelPullRequestUrl?: string | null | undefined;
    readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink> | undefined;
    readonly linkedPullRequestUrl?: string | null;
    readonly hostedAppUrl?: string;
  },
  resolve: M = mFallback,
): ThreadReferenceCopyTarget | null {
  if (input.openPanelPullRequestUrl === null) return null;
  const pullRequestUrl =
    input.openPanelPullRequestUrl ??
    resolveThreadCurrentPullRequestLink(input.pullRequests ?? [])?.url ??
    input.linkedPullRequestUrl;
  return pullRequestUrl
    ? {
        kind: "pull-request",
        value: pullRequestUrl,
        description: pullRequestUrl,
        clipboardTarget: "pull request link",
        successTitle: resolve(msg("PR link copied")),
        failureTitle: resolve(msg("Failed to copy PR link")),
      }
    : threadChipCopyTarget(input.threadRef, input.title, input.hostedAppUrl, resolve);
}
