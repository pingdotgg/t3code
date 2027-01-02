import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { resolveThreadCurrentPullRequestLink } from "@t3tools/client-runtime/thread-pull-requests";
import type { PullRequestSummary } from "@t3tools/contracts/pullRequest";
import * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Mount from "effect/ui/Mount";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { watchedValue } from "../../lib/watchedValue.ts";
import {
  type LivePullRequestArgs,
  livePullRequestKey,
} from "../../queries/LivePullRequestSummary.ts";
import { pullRequestMatchesSearchQuery, type SidebarThread } from "./sidebarLogic.ts";

// apps/web's SIDEBAR_ROW_SUBSCRIPTION_OVERSCAN_PX: each live read retains detail and a server
// subscription, so only rows near the list's visible part hold one.
const ROW_OVERSCAN_PX = 160;

const makeRowLeases = () => {
  const counts = new Map<string, number>();
  const rows = watchedValue<ReadonlyArray<string>>([]);
  const publish = () => rows.set([...counts.keys()]);
  return {
    hold: (row: string) => {
      counts.set(row, (counts.get(row) ?? 0) + 1);
      publish();
    },
    release: (row: string) => {
      const count = (counts.get(row) ?? 0) - 1;
      if (count > 0) counts.set(row, count);
      else counts.delete(row);
      publish();
    },
    changes: rows.changes,
  };
};

type RowLeases = ReturnType<typeof makeRowLeases>;

/**
 * The rows holding apps/web's lease, by `threadKey`. A row adds itself while near the list's
 * visible part and removes itself when it leaves or unmounts, so a row the list dropped holds
 * nothing. Counted, since a row's card and its search result can overlap while the list swaps.
 */
export const SidebarRowLeases = Context.Reference("sidebar/SidebarRowLeases", {
  defaultValue: makeRowLeases,
});

/** The command palette's thread rows holding the same lease, apart from the sidebar's. */
export const PaletteRowLeases = Context.Reference("palette/PaletteRowLeases", {
  defaultValue: makeRowLeases,
});

/**
 * apps/web's useSidebarRowSubscriptionLease: the row holds its lease while within its scroller's
 * visible part and the overscan, and releases it when it unmounts. Without IntersectionObserver
 * every row holds its lease.
 */
const leaseWhileNear = (leases: RowLeases, row: string, node: HTMLElement, root: Element | null) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      let held = false;
      const hold = (near: boolean) => {
        if (near === held) return;
        held = near;
        if (near) leases.hold(row);
        else leases.release(row);
      };
      if (typeof IntersectionObserver === "undefined") {
        hold(true);
        return () => hold(false);
      }
      // The overscan has to apply to the list's own scroller; a viewport-rooted margin is still
      // clipped by it.
      const observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) hold(entry.isIntersecting);
        },
        { root, rootMargin: `${ROW_OVERSCAN_PX}px 0px` },
      );
      observer.observe(node);
      return () => {
        observer.disconnect();
        hold(false);
      };
    }),
    (stop) => Effect.sync(stop),
  );

export const LeaseRowNearViewport = Mount.makeStream(
  "LeaseRowNearViewport",
  { args: { row: Schema.String } },
  (node: HTMLElement, { row }) =>
    Stream.callback<never>(
      Effect.fnUntraced(function* () {
        const leases = yield* SidebarRowLeases;
        yield* leaseWhileNear(
          leases,
          row,
          node,
          node.closest('[data-slot="scroll-area-viewport"]'),
        );
      }),
    ),
);

/** A palette thread row's lease, observed against the palette's result list. */
export const LeasePaletteRowNearViewport = Mount.makeStream(
  "LeasePaletteRowNearViewport",
  { args: { row: Schema.String } },
  (node: HTMLElement, { row }) =>
    Stream.callback<never>(
      Effect.fnUntraced(function* () {
        const leases = yield* PaletteRowLeases;
        yield* leaseWhileNear(leases, row, node, node.closest('[role="listbox"]'));
      }),
    ),
);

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

export type ConfigResults = ReadonlyArray<{
  readonly args: { readonly environmentId: string };
  readonly result: AsyncResult.AsyncResult<unknown, unknown>;
}>;

/** apps/web's useSupportsMultiplePullRequests: the thread's machine answered with its config. */
export const supportsLinksIn = (configs: ConfigResults) => (environmentId: string) =>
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
  /** Merged summaries, which are final and not asked again. */
  readonly finals: Readonly<Record<string, PullRequestSummary>>;
}): ReadonlyArray<LivePullRequestArgs> {
  const supportsLinks = supportsLinksIn(input.configs);
  const searching = input.search.trim().length > 0;
  const byKey = new Map<string, LivePullRequestArgs>();
  for (const thread of input.threads) {
    if (!input.leased.has(threadKey(thread.ref))) continue;
    if (searching && !pullRequestMatchesSearchQuery(thread, input.search)) continue;
    const args = livePullRequestArgs(thread, supportsLinks(thread.ref.environmentId));
    if (args === null) continue;
    const key = livePullRequestKey(args);
    if (input.finals[key] === undefined) byKey.set(key, args);
  }
  return [...byKey.values()];
}

/** Each thread's live pull request summary among the answered reads. */
export function livePullRequestLookup(
  configs: ConfigResults,
  finals: Readonly<Record<string, PullRequestSummary>>,
  reads: ReadonlyArray<{
    readonly args: LivePullRequestArgs;
    readonly result: AsyncResult.AsyncResult<PullRequestSummary, unknown>;
  }>,
): (thread: SidebarThread) => PullRequestSummary | null {
  if (reads.length === 0 && Object.keys(finals).length === 0) return () => null;
  const supportsLinks = supportsLinksIn(configs);
  const answers = new Map(
    reads.flatMap(({ args, result }) =>
      AsyncResult.isSuccess(result) ? [[livePullRequestKey(args), result.value] as const] : [],
    ),
  );
  return (thread) => {
    const args = livePullRequestArgs(thread, supportsLinks(thread.ref.environmentId));
    if (args === null) return null;
    const key = livePullRequestKey(args);
    return finals[key] ?? answers.get(key) ?? null;
  };
}

const NO_FINALS: Readonly<Record<string, PullRequestSummary>> = {};

/** The final summaries the query holds so far. */
export const finalsOf = (
  result: AsyncResult.AsyncResult<Readonly<Record<string, PullRequestSummary>>, unknown>,
) => (AsyncResult.isSuccess(result) ? result.value : NO_FINALS);
