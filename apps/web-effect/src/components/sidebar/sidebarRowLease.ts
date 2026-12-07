import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { resolveThreadCurrentPullRequestLink } from "@t3tools/client-runtime/thread-pull-requests";
import type { EnvironmentId, PullRequestRef, PullRequestSummary } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { Mount } from "effect/ui";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { pullRequestMatchesSearchQuery, type SidebarThread } from "./sidebarLogic.ts";

// apps/web's SIDEBAR_ROW_SUBSCRIPTION_OVERSCAN_PX: each live read retains detail and a server
// subscription, so only rows near the list's visible part hold one.
const ROW_OVERSCAN_PX = 160;

/**
 * apps/web's useSidebarRowSubscriptionLease: whether the row is within its scroller's visible part
 * and the overscan. Without IntersectionObserver every row holds its lease.
 */
export const LeaseRowNearViewport = Mount.makeStream(
  "LeaseRowNearViewport",
  { args: {} },
  (node: HTMLElement) =>
    Stream.callback<boolean>(
      Effect.fnUntraced(function* (queue) {
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            if (typeof IntersectionObserver === "undefined") {
              Queue.offerUnsafe(queue, true);
              return () => {};
            }
            // The overscan has to apply to the sidebar's own scroller; a viewport-rooted margin is
            // still clipped by it.
            const observer = new IntersectionObserver(
              (entries) => {
                for (const entry of entries) Queue.offerUnsafe(queue, entry.isIntersecting);
              },
              {
                root: node.closest('[data-slot="scroll-area-viewport"]'),
                rootMargin: `${ROW_OVERSCAN_PX}px 0px`,
              },
            );
            observer.observe(node);
            return () => observer.disconnect();
          }),
          (stop) => Effect.sync(stop),
        );
      }),
    ),
);

export type LivePullRequestArgs = PullRequestRef & { readonly environmentId: EnvironmentId };

/**
 * apps/web's useLinkedThreadPullRequest: a thread's current link reads its synced snapshot; with no
 * current link, its own linked pull request (on a machine without links) or the one found for its
 * branch is read live from the host.
 */
export function livePullRequestArgs(
  thread: SidebarThread,
  supportsLinks: boolean,
): LivePullRequestArgs | null {
  const current = supportsLinks
    ? resolveThreadCurrentPullRequestLink(thread.pullRequests ?? [])
    : null;
  const fallback = thread.pullRequest;
  if (current !== null || fallback == null) return null;
  if (supportsLinks && fallback.source !== "branch") return null;
  if (fallback.projectId === undefined || fallback.repository === undefined) return null;
  const host = sourceControlClients.parseChangeRequestUrl(fallback.url)?.link.host;
  return {
    environmentId: thread.ref.environmentId,
    projectId: fallback.projectId,
    repository: fallback.repository,
    number: fallback.number,
    ...(host === undefined ? {} : { host }),
  };
}

const argsKey = (args: LivePullRequestArgs) =>
  [args.environmentId, args.projectId, args.host ?? "", args.repository, args.number].join(
    "\u0000",
  );

type ConfigResults = ReadonlyArray<{
  readonly args: { readonly environmentId: string };
  readonly result: AsyncResult.AsyncResult<unknown, unknown>;
}>;

/** apps/web's useSupportsMultiplePullRequests: the thread's machine answered with its config. */
const supportsLinksIn = (configs: ConfigResults) => (environmentId: string) =>
  configs.some(
    ({ args, result }) => args.environmentId === environmentId && AsyncResult.isSuccess(result),
  );

/**
 * The live reads the leased rows hold: each row near the visible part, the open thread's and the
 * highlighted result's. A search result reads its pull request only when the query names it.
 */
export function leasedPullRequestArgs(input: {
  readonly threads: ReadonlyArray<SidebarThread>;
  readonly leased: ReadonlySet<string>;
  readonly search: string;
  readonly configs: ConfigResults;
}): ReadonlyArray<LivePullRequestArgs> {
  const supportsLinks = supportsLinksIn(input.configs);
  const searching = input.search.trim().length > 0;
  const byKey = new Map<string, LivePullRequestArgs>();
  for (const thread of input.threads) {
    if (!input.leased.has(threadKey(thread.ref))) continue;
    if (searching && !pullRequestMatchesSearchQuery(thread, input.search)) continue;
    const args = livePullRequestArgs(thread, supportsLinks(thread.ref.environmentId));
    if (args !== null) byKey.set(argsKey(args), args);
  }
  return [...byKey.values()];
}

/** Each thread's live pull request summary among the answered reads. */
export function livePullRequestLookup(
  configs: ConfigResults,
  reads: ReadonlyArray<{
    readonly args: LivePullRequestArgs;
    readonly result: AsyncResult.AsyncResult<PullRequestSummary, unknown>;
  }>,
): (thread: SidebarThread) => PullRequestSummary | null {
  if (reads.length === 0) return () => null;
  const supportsLinks = supportsLinksIn(configs);
  const answers = new Map(
    reads.flatMap(({ args, result }) =>
      AsyncResult.isSuccess(result) ? [[argsKey(args), result.value] as const] : [],
    ),
  );
  return (thread) => {
    const args = livePullRequestArgs(thread, supportsLinks(thread.ref.environmentId));
    return args === null ? null : (answers.get(argsKey(args)) ?? null);
  };
}
