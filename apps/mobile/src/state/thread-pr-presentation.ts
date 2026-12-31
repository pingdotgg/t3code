import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { VcsStatusResult } from "@t3tools/contracts/git";
import type { PullRequestSummary } from "@t3tools/contracts/pullRequest";
import type {
  ThreadPullRequestKey,
  ThreadPullRequestLink,
} from "@t3tools/contracts/threadPullRequest";
import {
  sourceControlClients,
  type ChangeRequestTerminology,
} from "@t3tools/client-runtime/source-control-clients";
import { changeRequestTermKind } from "../lib/changeRequestTerm";

import {
  legacyThreadPullRequestKey,
  resolveThreadCurrentPullRequestLink,
  resolveThreadPullRequestBadge,
  threadPullRequestKeyOf,
  threadPullRequestCountLabel,
} from "@t3tools/client-runtime/thread-pull-requests";
import { mSource, msg, select, part, plural } from "gt-react-native";

import type { MessageResolver } from "../i18n/messages";

export type ThreadPr = NonNullable<VcsStatusResult["pr"]>;

export interface ThreadPrPresentation {
  readonly number: number;
  readonly state: ThreadPr["state"] | null;
  readonly kind: "pull-request" | "stack";
  readonly others: number;
  readonly isDraft: boolean;
  readonly updatedAt: string | null;
  readonly url: string;
  readonly changeRequest: ChangeRequestTerminology;
  readonly label: string;
  readonly accessibilityLabel: string;
  readonly textClassName: string;
}

const PR_STATE_TEXT_CLASS: Record<ThreadPr["state"], string> = {
  open: "text-adaptive-emerald-600-400",
  merged: "text-adaptive-violet-600-400",
  closed: "text-adaptive-rose-600-400",
};

function prStateKey(state: ThreadPr["state"] | "draft" | null) {
  return state ?? "pending";
}

/** Render callers pass `useMessages()` so the label follows a language switch. */
export function presentThreadPr(
  pr: ThreadPr,
  provider: VcsStatusResult["sourceControlProvider"] | null | undefined,
  resolve: MessageResolver = mSource,
): ThreadPrPresentation {
  const { changeRequest } = sourceControlClients.get(provider?.kind);
  const isDraft = pr.state === "open" && pr.isDraft === true;
  return {
    kind: "pull-request",
    others: 0,
    number: pr.number,
    state: pr.state,
    isDraft,
    updatedAt: pr.updatedAt ?? null,
    url: pr.url,
    changeRequest,
    label: String(pr.number),
    accessibilityLabel: resolve(
      msg`${select(
        { term: changeRequestTermKind(changeRequest) },
        {
          mr: part`#${{ number: String(pr.number) }} merge request ${select(
            { state: prStateKey(isDraft ? "draft" : pr.state) },
            {
              pending: "status pending",
              draft: "draft",
              open: "open",
              merged: "merged",
              other: "closed",
            },
          )}`,
          cr: part`#${{ number: String(pr.number) }} change request ${select(
            { state: prStateKey(isDraft ? "draft" : pr.state) },
            {
              pending: "status pending",
              draft: "draft",
              open: "open",
              merged: "merged",
              other: "closed",
            },
          )}`,
          other: part`#${{ number: String(pr.number) }} pull request ${select(
            { state: prStateKey(isDraft ? "draft" : pr.state) },
            {
              pending: "status pending",
              draft: "draft",
              open: "open",
              merged: "merged",
              other: "closed",
            },
          )}`,
        },
      )}`,
    ),
    textClassName: isDraft ? "text-foreground-muted" : PR_STATE_TEXT_CLASS[pr.state],
  };
}

export function presentThreadLinkedPullRequests(
  links: ReadonlyArray<ThreadPullRequestLink>,
  resolve: MessageResolver = mSource,
): ThreadPrPresentation | null {
  const link = resolveThreadCurrentPullRequestLink(links);
  const badge = resolveThreadPullRequestBadge(links);
  if (link === null || badge === null) return null;
  const { changeRequest } =
    sourceControlClients.findByChangeRequestUrl(link.url) ?? sourceControlClients.get(undefined);
  const snapshot = link.snapshot;
  const linkedCount = badge.kind === "pull-request" && badge.others > 0 ? badge.others + 1 : null;
  const isMultiple = badge.kind === "stack" || linkedCount !== null;
  const isDraft = badge.state === "draft";
  const state = badge.state === "draft" ? "open" : badge.state;
  const label =
    badge.kind === "stack"
      ? String(badge.layers)
      : linkedCount !== null
        ? `+${linkedCount}`
        : String(link.number);
  const presentation = {
    kind: badge.kind,
    others: badge.kind === "pull-request" ? badge.others : 0,
    number: link.number,
    state,
    isDraft,
    updatedAt: snapshot?.updatedAt ?? null,
    url: link.url,
    changeRequest,
    label,
    textClassName: state === null || isDraft ? "text-foreground-muted" : PR_STATE_TEXT_CLASS[state],
  };
  if (isMultiple && badge.state === null) {
    return {
      ...presentation,
      accessibilityLabel: resolve(
        threadPullRequestCountLabel(badge, changeRequestTermKind(changeRequest)),
      ),
    };
  }
  return {
    ...presentation,
    accessibilityLabel:
      badge.kind === "stack"
        ? resolve(
            msg`${select(
              { term: changeRequestTermKind(changeRequest) },
              {
                mr: part`${plural(
                  { count: badge.layers },
                  {
                    one: part`${{ count: badge.layers }} merge requests in stack, ${select(
                      { state: prStateKey(isDraft ? "draft" : state) },
                      {
                        pending: "status pending",
                        draft: "draft",
                        open: "open",
                        merged: "merged",
                        other: "closed",
                      },
                    )}`,
                    other: part`${{ count: badge.layers }} merge requests in stack, ${select(
                      { state: prStateKey(isDraft ? "draft" : state) },
                      {
                        pending: "status pending",
                        draft: "draft",
                        open: "open",
                        merged: "merged",
                        other: "closed",
                      },
                    )}`,
                  },
                )}`,
                cr: part`${plural(
                  { count: badge.layers },
                  {
                    one: part`${{ count: badge.layers }} change requests in stack, ${select(
                      { state: prStateKey(isDraft ? "draft" : state) },
                      {
                        pending: "status pending",
                        draft: "draft",
                        open: "open",
                        merged: "merged",
                        other: "closed",
                      },
                    )}`,
                    other: part`${{ count: badge.layers }} change requests in stack, ${select(
                      { state: prStateKey(isDraft ? "draft" : state) },
                      {
                        pending: "status pending",
                        draft: "draft",
                        open: "open",
                        merged: "merged",
                        other: "closed",
                      },
                    )}`,
                  },
                )}`,
                other: part`${plural(
                  { count: badge.layers },
                  {
                    one: part`${{ count: badge.layers }} pull requests in stack, ${select(
                      { state: prStateKey(isDraft ? "draft" : state) },
                      {
                        pending: "status pending",
                        draft: "draft",
                        open: "open",
                        merged: "merged",
                        other: "closed",
                      },
                    )}`,
                    other: part`${{ count: badge.layers }} pull requests in stack, ${select(
                      { state: prStateKey(isDraft ? "draft" : state) },
                      {
                        pending: "status pending",
                        draft: "draft",
                        open: "open",
                        merged: "merged",
                        other: "closed",
                      },
                    )}`,
                  },
                )}`,
              },
            )}`,
          )
        : linkedCount !== null
          ? resolve(
              msg`${select(
                { term: changeRequestTermKind(changeRequest) },
                {
                  mr: part`${plural(
                    { count: linkedCount },
                    {
                      one: part`${{ count: linkedCount }} linked merge requests, overall ${select(
                        { state: prStateKey(badge.state) },
                        {
                          pending: "status pending",
                          draft: "draft",
                          open: "open",
                          merged: "merged",
                          other: "closed",
                        },
                      )}`,
                      other: part`${{ count: linkedCount }} linked merge requests, overall ${select(
                        { state: prStateKey(badge.state) },
                        {
                          pending: "status pending",
                          draft: "draft",
                          open: "open",
                          merged: "merged",
                          other: "closed",
                        },
                      )}`,
                    },
                  )}`,
                  cr: part`${plural(
                    { count: linkedCount },
                    {
                      one: part`${{ count: linkedCount }} linked change requests, overall ${select(
                        { state: prStateKey(badge.state) },
                        {
                          pending: "status pending",
                          draft: "draft",
                          open: "open",
                          merged: "merged",
                          other: "closed",
                        },
                      )}`,
                      other: part`${{ count: linkedCount }} linked change requests, overall ${select(
                        { state: prStateKey(badge.state) },
                        {
                          pending: "status pending",
                          draft: "draft",
                          open: "open",
                          merged: "merged",
                          other: "closed",
                        },
                      )}`,
                    },
                  )}`,
                  other: part`${plural(
                    { count: linkedCount },
                    {
                      one: part`${{ count: linkedCount }} linked pull requests, overall ${select(
                        { state: prStateKey(badge.state) },
                        {
                          pending: "status pending",
                          draft: "draft",
                          open: "open",
                          merged: "merged",
                          other: "closed",
                        },
                      )}`,
                      other: part`${{ count: linkedCount }} linked pull requests, overall ${select(
                        { state: prStateKey(badge.state) },
                        {
                          pending: "status pending",
                          draft: "draft",
                          open: "open",
                          merged: "merged",
                          other: "closed",
                        },
                      )}`,
                    },
                  )}`,
                },
              )}`,
            )
          : resolve(
              msg`${select(
                { term: changeRequestTermKind(changeRequest) },
                {
                  mr: part`#${{ number: String(link.number) }} merge request ${select(
                    { state: prStateKey(state === null ? null : isDraft ? "draft" : state) },
                    {
                      pending: "status pending",
                      draft: "draft",
                      open: "open",
                      merged: "merged",
                      other: "closed",
                    },
                  )}`,
                  cr: part`#${{ number: String(link.number) }} change request ${select(
                    { state: prStateKey(state === null ? null : isDraft ? "draft" : state) },
                    {
                      pending: "status pending",
                      draft: "draft",
                      open: "open",
                      merged: "merged",
                      other: "closed",
                    },
                  )}`,
                  other: part`#${{ number: String(link.number) }} pull request ${select(
                    { state: prStateKey(state === null ? null : isDraft ? "draft" : state) },
                    {
                      pending: "status pending",
                      draft: "draft",
                      open: "open",
                      merged: "merged",
                      other: "closed",
                    },
                  )}`,
                },
              )}`,
            ),
  };
}

export function resolveThreadPrSource(
  thread: Pick<EnvironmentThreadShell, "pullRequests" | "linkedPullRequest" | "branchPullRequest">,
  /** False until the server config loads; the stored references serve until then. */
  supportsSnapshots: boolean,
  resolve: MessageResolver = mSource,
) {
  const linkedPresentation = supportsSnapshots
    ? presentThreadLinkedPullRequests(thread.pullRequests, resolve)
    : null;
  const pullRequestRef =
    linkedPresentation !== null
      ? null
      : ((supportsSnapshots
          ? thread.branchPullRequest
          : (thread.linkedPullRequest ?? thread.branchPullRequest)) ?? null);
  return { linkedPresentation, pullRequestRef };
}

export function resolveThreadPrBadgeAction(
  pr: ThreadPrPresentation,
  resolve: MessageResolver = mSource,
) {
  return pr.kind === "stack" || pr.others > 0
    ? {
        kind: "list" as const,
        accessibilityLabel: resolve(msg`Show ${{ label: pr.accessibilityLabel }}`),
      }
    : {
        kind: "open" as const,
        accessibilityLabel: resolve(msg`Open ${{ label: pr.accessibilityLabel }}`),
      };
}

/** Records `value` as the newest entry, evicting the least recently answered beyond `limit`. */
export function rememberBounded<V>(
  current: ReadonlyMap<string, V>,
  key: string,
  value: V,
  limit: number,
): ReadonlyMap<string, V> {
  const next = new Map(current);
  next.delete(key);
  next.set(key, value);
  for (const oldest of next.keys()) {
    if (next.size <= limit) break;
    next.delete(oldest);
  }
  return next;
}

/** The newest summary held for `pullRequest`, matched strictly by host, repository and number. */
export function knownPullRequestSummary(
  pullRequest: ThreadPullRequestKey,
  threads: Iterable<Pick<EnvironmentThreadShell, "projectId" | "pullRequests">>,
  summaries: Iterable<PullRequestSummary>,
): PullRequestSummary | undefined {
  const key = threadPullRequestKeyOf(pullRequest);
  let newest:
    | { readonly summary: PullRequestSummary; readonly updatedAt: number; readonly readAt: number }
    | undefined;
  // Checks and reviews change without moving `updatedAt`, so equal versions prefer the later read.
  const consider = (summary: PullRequestSummary, readAt = Number.NEGATIVE_INFINITY) => {
    const updatedAt = Date.parse(summary.updatedAt);
    if (
      newest === undefined ||
      updatedAt > newest.updatedAt ||
      (updatedAt === newest.updatedAt && readAt > newest.readAt)
    ) {
      newest = { summary, updatedAt, readAt };
    }
  };
  for (const summary of summaries) {
    if (threadPullRequestKeyOf(legacyThreadPullRequestKey(summary)) === key) {
      consider(summary, summary.observedAt);
    }
  }
  for (const thread of threads) {
    for (const link of thread.pullRequests) {
      if (link.source === "stack-dismissed") continue;
      const snapshot = link.snapshot;
      if (snapshot?.updatedAt == null || threadPullRequestKeyOf(link) !== key) continue;
      consider(
        {
          ...snapshot,
          updatedAt: snapshot.updatedAt,
          provider: (
            sourceControlClients.findByChangeRequestUrl(link.url) ??
            sourceControlClients.get(undefined)
          ).kind,
          projectId: thread.projectId,
          repository: link.repository,
          number: link.number,
          url: link.url,
        },
        Date.parse(snapshot.syncedAt),
      );
    }
  }
  return newest?.summary;
}
