import type { PullRequestRef, PullRequestStack, ThreadPullRequestLink } from "@t3tools/contracts";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";

function syncedAtMs(link: ThreadPullRequestLink): number {
  const ms = Date.parse(link.snapshot?.syncedAt ?? link.linkedAt);
  return Number.isNaN(ms) ? 0 : ms;
}

function compareBySyncedAt(a: ThreadPullRequestLink, b: ThreadPullRequestLink) {
  return Number(b.snapshot !== null) - Number(a.snapshot !== null) || syncedAtMs(b) - syncedAtMs(a);
}

/** Saved membership supports navigation, never action head SHAs. */
export function savedPullRequestStack(
  links: ReadonlyArray<ThreadPullRequestLink>,
  reference: PullRequestRef,
): PullRequestStack | null {
  const host = reference.host?.toLowerCase();
  if (!host) return null;
  const matching = links.filter(
    (link) =>
      link.host.toLowerCase() === host &&
      link.repository.toLowerCase() === reference.repository.toLowerCase(),
  );
  const exact = matching.filter(
    (link) => link.number === reference.number && link.snapshot !== null,
  );
  const candidates =
    exact.length > 0
      ? exact
      : matching.filter((link) =>
          link.stack?.layers.some((layer) => layer.number === reference.number),
        );
  const newest = candidates.toSorted(compareBySyncedAt)[0];
  const stack = newest?.stack;
  if (!stack || !stack.layers.some((layer) => layer.number === reference.number)) return null;
  return {
    id: stack.id,
    number: stack.number,
    url: stack.url,
    base: stack.base,
    layers: stack.layers.map((layer) => {
      const snapshot = matching
        .filter((link) => link.number === layer.number)
        .toSorted(compareBySyncedAt)[0]?.snapshot;
      return {
        ...layer,
        ...(snapshot ? { title: snapshot.title, isDraft: snapshot.isDraft } : {}),
      };
    }),
  };
}

export function pullRequestStackView(
  query: {
    data: PullRequestStack | null;
    isSuccess: boolean;
    isPending: boolean;
    error: string | null;
  },
  saved: PullRequestStack | null,
  resolve: MessageResolver = mSource,
) {
  const data = query.isSuccess ? query.data : (query.data ?? saved);
  return {
    data,
    // A settled read: one still out may be showing an answer restored from the device.
    isFresh: query.isSuccess && !query.isPending,
    notice:
      data === null
        ? null
        : query.error
          ? resolve(msg("Stack data may be stale. We couldn’t refresh it."))
          : !query.isSuccess || query.isPending
            ? resolve(msg("Refreshing stack… Showing saved data."))
            : null,
  };
}
