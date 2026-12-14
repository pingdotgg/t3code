import type { ThreadPullRequestKey, ThreadPullRequestLink } from "@t3tools/contracts";
import { makeThreadPullRequests } from "@t3tools/source-control-core/shared/threadPullRequests";

import { sourceControlDefinitions } from "./sourceControlDefinitions.ts";

export { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";

export const {
  normalizeThreadPullRequestKey,
  legacyThreadPullRequestKey,
  threadPullRequestKeysEqual,
  threadPullRequestKeyOf,
  resolveThreadPullRequestChains,
  threadPullRequestsOf,
  applyThreadPullRequestLinkUpdate,
} = makeThreadPullRequests(sourceControlDefinitions);

export function canonicalPullRequestKeyFromUrl(url: string): ThreadPullRequestKey | null {
  const parsed = sourceControlDefinitions.parseChangeRequestUrl(url);
  if (parsed === null) return null;
  const { host, repository, number, authority } = parsed.link;
  return normalizeThreadPullRequestKey({
    host,
    repository,
    number,
    ...(authority === undefined ? {} : { authority }),
    url,
  });
}

export function pullRequestUrlsMatch(leftUrl: string, rightUrl: string): boolean {
  if (leftUrl === rightUrl) return true;
  const left = canonicalPullRequestKeyFromUrl(leftUrl);
  const right = canonicalPullRequestKeyFromUrl(rightUrl);
  if (left === null || right === null) return false;
  return threadPullRequestKeysEqual(
    { ...left, target: undefined },
    { ...right, target: undefined },
  );
}

export function pullRequestUrlMatchesLink(url: string, link: ThreadPullRequestLink): boolean {
  if (link.url === url) return true;
  const canonical = canonicalPullRequestKeyFromUrl(url);
  if (canonical === null) return false;
  return threadPullRequestKeysEqual(
    { ...link, target: undefined },
    { ...canonical, target: undefined },
  );
}
