import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  isThreadPullRequestDismissed,
  resolveThreadCurrentPullRequestLink,
  resolveThreadPullRequestBadge,
  threadPullRequestCountLabel,
} from "@t3tools/client-runtime/thread-pull-requests";
import { referencesNameLink } from "@t3tools/shared/paletteSearch";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import type { PullRequestSummary } from "@t3tools/contracts/pullRequest";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import type { VcsStatusResult } from "@t3tools/contracts/git";
import { msg, select, plural, part } from "gt-i18n";
import type { M } from "gt-i18n";

type BadgeState = "open" | "draft" | "closed" | "merged";
type TermKind = "mr" | "cr" | "pr";

export type PullRequestBadgeIcon = "pull-request" | "draft" | "closed" | "merged" | "stack";

export interface PullRequestBadgePresentation {
  readonly icon: PullRequestBadgeIcon;
  readonly tone: string;
  readonly text: string;
  readonly label: string;
  /** Opens the thread's linked items instead of the pull request itself. */
  readonly opensList: boolean;
  readonly url: string | null;
  /** The state the badge shows, once known: its stack's or linked set's, else the one's. */
  readonly state: BadgeState | null;
  /** The current pull request's number; a stack may have none. */
  readonly number: number | undefined;
  /** Links folded into the badge beyond the one it names: stack layers or unrelated links. */
  readonly more: number;
  readonly stack: boolean;
}

// apps/web's PULL_REQUEST_STATE_PRESENTATION.
const STATE: Record<BadgeState, { readonly icon: PullRequestBadgeIcon; readonly tone: string }> = {
  open: { icon: "pull-request", tone: "text-emerald-600 dark:text-emerald-300/90" },
  draft: { icon: "draft", tone: "text-zinc-500 dark:text-zinc-400/80" },
  closed: { icon: "closed", tone: "text-red-600 dark:text-red-300/90" },
  merged: { icon: "merged", tone: "text-violet-600 dark:text-violet-300/90" },
};

export const PULL_REQUEST_STATE_TONES = {
  open: STATE.open.tone,
  draft: STATE.draft.tone,
  merged: STATE.merged.tone,
} as const;

/** A pull request's state icon and tone, or null before its status loads. */
export function pullRequestStatePresentation(
  snapshot: { readonly state: BadgeState | "open"; readonly isDraft: boolean } | null,
): { readonly icon: PullRequestBadgeIcon; readonly tone: string } | null {
  if (snapshot === null) return null;
  return STATE[snapshot.state === "open" && snapshot.isDraft ? "draft" : snapshot.state];
}

// Linked items whose states differ show neutral, with a count label.
const NEUTRAL = { icon: "pull-request", tone: "text-muted-foreground" } as const;
const presentationOf = (state: BadgeState | null) => (state === null ? NEUTRAL : STATE[state]);

const termOf = (url: string | undefined): TermKind => {
  const host = url === undefined ? null : sourceControlClients.findByChangeRequestUrl(url);
  const singular = (host ?? sourceControlClients.get(undefined)).changeRequest.singular;
  return singular === "merge request" ? "mr" : singular === "change request" ? "cr" : "pr";
};

const tooltipLead = (state: BadgeState, term: TermKind, number: number, m: M) => {
  switch (state) {
    case "open":
      return m(
        msg`${select({ term }, { mr: "MR", cr: "change request", other: "PR" })} #${{ number }} - Open`,
      );
    case "draft":
      return m(
        msg`${select({ term }, { mr: "MR", cr: "change request", other: "PR" })} #${{ number }} - Draft`,
      );
    case "closed":
      return m(
        msg`${select({ term }, { mr: "MR", cr: "change request", other: "PR" })} #${{ number }} - Closed`,
      );
    case "merged":
      return m(
        msg`${select({ term }, { mr: "MR", cr: "change request", other: "PR" })} #${{ number }} - Merged`,
      );
  }
};

const stackLabel = (state: BadgeState, count: number, term: TermKind, m: M) => {
  switch (state) {
    case "open":
      return m(
        msg`${plural({ count }, { one: part`Stack of ${{ count }} ${select({ term }, { mr: "merge requests", cr: "change requests", other: "pull requests" })}, open`, other: part`Stack of ${{ count }} ${select({ term }, { mr: "merge requests", cr: "change requests", other: "pull requests" })}, open` })}`,
      );
    case "draft":
      return m(
        msg`${plural({ count }, { one: part`Stack of ${{ count }} ${select({ term }, { mr: "merge requests", cr: "change requests", other: "pull requests" })}, draft`, other: part`Stack of ${{ count }} ${select({ term }, { mr: "merge requests", cr: "change requests", other: "pull requests" })}, draft` })}`,
      );
    case "closed":
      return m(
        msg`${plural({ count }, { one: part`Stack of ${{ count }} ${select({ term }, { mr: "merge requests", cr: "change requests", other: "pull requests" })}, closed`, other: part`Stack of ${{ count }} ${select({ term }, { mr: "merge requests", cr: "change requests", other: "pull requests" })}, closed` })}`,
      );
    case "merged":
      return m(
        msg`${plural({ count }, { one: part`Stack of ${{ count }} ${select({ term }, { mr: "merge requests", cr: "change requests", other: "pull requests" })}, merged`, other: part`Stack of ${{ count }} ${select({ term }, { mr: "merge requests", cr: "change requests", other: "pull requests" })}, merged` })}`,
      );
  }
};

const moreLinkedLabel = (state: BadgeState, tooltip: string, others: number, m: M) => {
  switch (state) {
    case "open":
      return m(
        msg`${plural({ others }, { one: part`${{ tooltip }}, and ${{ others }} more linked; overall open`, other: part`${{ tooltip }}, and ${{ others }} more linked; overall open` })}`,
      );
    case "draft":
      return m(
        msg`${plural({ others }, { one: part`${{ tooltip }}, and ${{ others }} more linked; overall draft`, other: part`${{ tooltip }}, and ${{ others }} more linked; overall draft` })}`,
      );
    case "closed":
      return m(
        msg`${plural({ others }, { one: part`${{ tooltip }}, and ${{ others }} more linked; overall closed`, other: part`${{ tooltip }}, and ${{ others }} more linked; overall closed` })}`,
      );
    case "merged":
      return m(
        msg`${plural({ others }, { one: part`${{ tooltip }}, and ${{ others }} more linked; overall merged`, other: part`${{ tooltip }}, and ${{ others }} more linked; overall merged` })}`,
      );
  }
};

/**
 * apps/web's sidebar pull request badge: a stack shows its layer count, several linked pull
 * requests show `+N`, and one shows its number tinted by its state.
 */
export function pullRequestBadge(
  thread: {
    readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink> | undefined;
    readonly pullRequest?: { readonly number: number; readonly url: string } | null | undefined;
  },
  m: M,
  /** The live summary of the pull request read without a current link, once its host answered. */
  live: Pick<PullRequestSummary, "state" | "isDraft" | "title"> | null = null,
): PullRequestBadgePresentation | null {
  const links = thread.pullRequests ?? [];
  const badge = resolveThreadPullRequestBadge(links);
  const current = resolveThreadCurrentPullRequestLink(links);
  if (badge?.kind === "stack") {
    return {
      icon: "stack",
      tone: presentationOf(badge.state).tone,
      text: String(badge.layers),
      label:
        badge.state === null
          ? m(threadPullRequestCountLabel(badge, termOf(current?.url)))
          : stackLabel(badge.state, badge.layers, termOf(current?.url), m),
      opensList: true,
      url: null,
      state: badge.state,
      number: current?.number,
      more: badge.layers - 1,
      stack: true,
    };
  }
  const target = current ?? thread.pullRequest ?? null;
  if (target === null) return null;
  const term = termOf(target.url);
  const snapshot =
    current?.snapshot ??
    (current === null && live !== null
      ? { state: live.state, isDraft: live.isDraft === true, title: live.title }
      : null);
  const state: BadgeState | null =
    snapshot === null
      ? null
      : snapshot.state === "open" && snapshot.isDraft
        ? "draft"
        : snapshot.state;
  const tooltip =
    state === null || snapshot === null
      ? m(
          msg`${select({ term }, { mr: "MR", cr: "change request", other: "PR" })} #${{ number: target.number }}, status pending`,
        )
      : m(
          msg`${{ tooltipLead: tooltipLead(state, term, target.number, m) }}: ${{ title: snapshot.title }}`,
        );
  if (badge !== null && badge.others > 0) {
    return {
      icon: presentationOf(badge.state).icon,
      tone: presentationOf(badge.state).tone,
      text: `+${badge.others + 1}`,
      label:
        badge.state === null
          ? m(threadPullRequestCountLabel(badge, term))
          : moreLinkedLabel(badge.state, tooltip, badge.others, m),
      opensList: true,
      url: target.url,
      state: badge.state,
      number: target.number,
      more: badge.others,
      stack: false,
    };
  }
  return {
    icon: state === null ? "pull-request" : STATE[state].icon,
    tone: state === null ? "text-muted-foreground" : STATE[state].tone,
    text: String(target.number),
    label: tooltip,
    opensList: false,
    url: target.url,
    state,
    number: target.number,
    more: 0,
    stack: false,
  };
}

/** A search result's pull request number: the one the search names, else the thread's own. */
export interface SearchPullRequestBadge {
  readonly number: number | undefined;
  /** How many more pull requests the number's stack or linked set holds. */
  readonly more: number;
  readonly icon: PullRequestBadgeIcon;
  readonly text: string;
  readonly label: string;
  readonly state: BadgeState | null;
  readonly tone: string;
}

/**
 * apps/web's ThreadSearchPullRequestNumber. A search naming a pull request shows that number; a
 * branch pull request outside the thread's linked set shows alone, without the set's status or
 * count, and one that is not the current link shows no status.
 */
export function searchPullRequestBadge(
  thread: {
    readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink> | undefined;
    readonly pullRequest?: { readonly number: number; readonly url: string } | null | undefined;
  },
  named: { readonly number: number; readonly references?: ReadonlyArray<string> } | undefined,
  m: M,
  live: Pick<PullRequestSummary, "state" | "isDraft" | "title"> | null = null,
): SearchPullRequestBadge | null {
  const links = thread.pullRequests ?? [];
  const current = resolveThreadCurrentPullRequestLink(links);
  const references = named?.references ?? [];
  const own = thread.pullRequest ?? null;
  const stored =
    current ??
    (own !== null && (named === undefined || referencesNameLink(references, own.url)) ? own : null);
  const snapshot =
    current?.snapshot ??
    (current === null && live !== null
      ? { state: live.state, isDraft: live.isDraft === true, title: live.title }
      : null);
  const url = stored?.url;
  const number = named?.number ?? stored?.number;
  const matchesCurrent =
    named === undefined || (url !== undefined && referencesNameLink(references, url));
  const inGroup =
    matchesCurrent ||
    visibleThreadPullRequests(links).some((link) => referencesNameLink(references, link.url));
  const badge = inGroup ? resolveThreadPullRequestBadge(links) : null;
  const shownUrl = matchesCurrent
    ? url
    : references.find((reference) => /^https?:\/\//.test(reference));
  const term = termOf(shownUrl);
  if (badge?.kind === "stack") {
    const label =
      badge.state === null
        ? m(threadPullRequestCountLabel(badge, term))
        : stackLabel(badge.state, badge.layers, term, m);
    const more = badge.layers - 1;
    const state = more > 0 ? badge.state : matchesCurrent ? stateOf(snapshot) : null;
    return {
      number,
      more,
      icon: "stack",
      text: String(badge.layers),
      label: number === undefined ? label : `#${number}, ${label}`,
      state,
      tone: state === null ? "text-muted-foreground" : STATE[state].tone,
    };
  }
  if (number === undefined || shownUrl === undefined) return null;
  const ownState = matchesCurrent ? stateOf(snapshot) : null;
  const tooltip =
    ownState === null || snapshot === null
      ? m(
          msg`${select({ term }, { mr: "MR", cr: "change request", other: "PR" })} #${{ number }}, status pending`,
        )
      : m(
          msg`${{ tooltipLead: tooltipLead(ownState, term, number, m) }}: ${{ title: snapshot.title }}`,
        );
  if (badge !== null && badge.others > 0) {
    return {
      number,
      more: badge.others,
      icon: presentationOf(badge.state).icon,
      text: `+${badge.others + 1}`,
      label:
        badge.state === null
          ? m(threadPullRequestCountLabel(badge, term))
          : moreLinkedLabel(badge.state, tooltip, badge.others, m),
      state: badge.state,
      tone: presentationOf(badge.state).tone,
    };
  }
  return {
    number,
    more: 0,
    icon: ownState === null ? "pull-request" : STATE[ownState].icon,
    text: String(number),
    label: tooltip,
    state: ownState,
    tone: ownState === null ? "text-muted-foreground" : STATE[ownState].tone,
  };
}

const stateOf = (
  snapshot: { readonly state: BadgeState | "open"; readonly isDraft: boolean } | null,
): BadgeState | null =>
  snapshot === null
    ? null
    : snapshot.state === "open" && snapshot.isDraft
      ? "draft"
      : snapshot.state;

/** apps/web's PR status icon before a palette thread row's title, from its current link. */
export interface PullRequestStatus {
  readonly icon: PullRequestBadgeIcon;
  readonly tone: string;
  readonly label: string;
  /** The tooltip's two parts, once the status is known: "PR #12 - Open" and the title. */
  readonly tooltip: { readonly lead: string; readonly title: string } | null;
}

interface ShownPullRequest {
  readonly number: number;
  readonly url: string;
  readonly title: string;
  readonly state: BadgeState;
  readonly isDraft?: boolean | undefined;
}

/**
 * apps/web's ThreadRowLeadingStatus: the current link's snapshot, else the live summary of the
 * pull request read without one, else an open pull request git status found for the thread's
 * branch. A current link with nothing loaded is pending only where threads hold several links.
 */
export function pullRequestStatusOf(
  thread: {
    readonly branch?: string | null | undefined;
    readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink> | undefined;
    readonly pullRequest?: { readonly source?: "linked" | "branch" | undefined } | null | undefined;
  },
  m: M,
  input: {
    readonly supportsLinks: boolean;
    readonly live: PullRequestSummary | null;
    readonly gitStatus: Pick<VcsStatusResult, "refName" | "pr"> | null;
  },
): PullRequestStatus | null {
  const links = thread.pullRequests ?? [];
  const current = input.supportsLinks ? resolveThreadCurrentPullRequestLink(links) : null;
  const snapshot = current?.snapshot ?? null;
  const branchPr = input.gitStatus?.pr ?? null;
  const shown: ShownPullRequest | null =
    current !== null && snapshot !== null
      ? { ...snapshot, number: current.number, url: current.url }
      : (input.live ??
        (thread.pullRequest?.source !== "linked" &&
        branchPr !== null &&
        thread.branch != null &&
        input.gitStatus?.refName === thread.branch &&
        branchPr.state === "open" &&
        !isThreadPullRequestDismissed(links, branchPr.url)
          ? branchPr
          : null));
  if (shown === null) {
    if (current === null) return null;
    const term = termOf(current.url);
    return {
      icon: "pull-request",
      tone: "text-muted-foreground",
      label: m(
        msg`${select({ term }, { mr: "MR", cr: "change request", other: "PR" })} #${{ number: current.number }}, status pending`,
      ),
      tooltip: null,
    };
  }
  const state: BadgeState =
    shown.state === "open" && shown.isDraft === true ? "draft" : shown.state;
  const lead = tooltipLead(state, termOf(shown.url), shown.number, m);
  return {
    icon: STATE[state].icon,
    tone: STATE[state].tone,
    label: m(msg`${{ tooltipLead: lead }}: ${{ title: shown.title }}`),
    tooltip: { lead, title: shown.title },
  };
}
