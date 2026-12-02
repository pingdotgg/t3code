import type {
  ThreadPullRequestLink,
  ThreadPullRequestSnapshot,
  ThreadPullRequestStack,
} from "@t3tools/contracts";
import { canonicalizeGitCafePullRequestUrl } from "@t3tools/source-control-definitions/registry";

import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import {
  normalizeThreadPullRequestKey,
  threadPullRequestKeysEqual,
} from "../sourceControl/threadPullRequests.ts";

/** Apply a host snapshot, and replace a stale agent URL with the forge's html_url when given. */
export function applyPullRequestLinkSync(
  links: ReadonlyArray<ThreadPullRequestLink>,
  existing: ThreadPullRequestLink,
  update: {
    readonly url?: string | undefined;
    readonly snapshot: ThreadPullRequestSnapshot;
    readonly stack: ThreadPullRequestStack | null;
  },
): ReadonlyArray<ThreadPullRequestLink> {
  const nextUrl =
    update.url === undefined ? existing.url : canonicalizeGitCafePullRequestUrl(update.url);
  const parsed =
    update.url === undefined
      ? null
      : (sourceControlDefinitions.parseChangeRequestUrl(nextUrl)?.link ?? null);
  const nextKey =
    parsed !== null && parsed.number === existing.number
      ? normalizeThreadPullRequestKey({ ...parsed, url: nextUrl })
      : null;
  const rewritten = nextKey !== null && !threadPullRequestKeysEqual(nextKey, existing);
  const collision = rewritten
    ? links.find((link) => link !== existing && threadPullRequestKeysEqual(link, nextKey!))
    : undefined;

  if (collision !== undefined) {
    const merged: ThreadPullRequestLink = {
      ...collision,
      url: nextUrl,
      snapshot: update.snapshot,
      stack: update.stack,
      ...(existing.watch !== undefined && collision.watch === undefined
        ? { watch: existing.watch }
        : {}),
      ...(existing.endedWatch !== undefined && collision.endedWatch === undefined
        ? { endedWatch: existing.endedWatch }
        : {}),
    };
    return links
      .filter((link) => link !== existing)
      .map((link) => (link === collision ? merged : link));
  }

  const next: ThreadPullRequestLink = {
    ...existing,
    ...(rewritten && nextKey !== null ? nextKey : {}),
    url: nextUrl,
    snapshot: update.snapshot,
    stack: update.stack,
  };
  return links.map((link) => (link === existing ? next : link));
}
