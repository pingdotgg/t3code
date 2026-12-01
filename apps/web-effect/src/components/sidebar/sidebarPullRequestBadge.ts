import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  resolveThreadCurrentPullRequestLink,
  resolveThreadPullRequestBadge,
} from "@t3tools/client-runtime/thread-pull-requests";
import type { ThreadPullRequestLink } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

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
}

// apps/web's PULL_REQUEST_STATE_PRESENTATION.
const STATE: Record<BadgeState, { readonly icon: PullRequestBadgeIcon; readonly tone: string }> = {
  open: { icon: "pull-request", tone: "text-emerald-600 dark:text-emerald-300/90" },
  draft: { icon: "draft", tone: "text-zinc-500 dark:text-zinc-400/80" },
  closed: { icon: "closed", tone: "text-red-600 dark:text-red-300/90" },
  merged: { icon: "merged", tone: "text-violet-600 dark:text-violet-300/90" },
};

const termOf = (url: string | undefined): TermKind => {
  const host = url === undefined ? null : sourceControlClients.findByChangeRequestUrl(url);
  const singular = (host ?? sourceControlClients.get(undefined)).changeRequest.singular;
  return singular === "merge request" ? "mr" : singular === "change request" ? "cr" : "pr";
};

const tooltipLead = (state: BadgeState, term: TermKind, number: number, m: MFunctionType) => {
  switch (state) {
    case "open":
      return m(
        msg("{term, select, mr {MR} cr {change request} other {PR}} #{number} - Open", {
          term,
          number,
        }),
      );
    case "draft":
      return m(
        msg("{term, select, mr {MR} cr {change request} other {PR}} #{number} - Draft", {
          term,
          number,
        }),
      );
    case "closed":
      return m(
        msg("{term, select, mr {MR} cr {change request} other {PR}} #{number} - Closed", {
          term,
          number,
        }),
      );
    case "merged":
      return m(
        msg("{term, select, mr {MR} cr {change request} other {PR}} #{number} - Merged", {
          term,
          number,
        }),
      );
  }
};

const stackLabel = (state: BadgeState, count: number, term: TermKind, m: MFunctionType) => {
  switch (state) {
    case "open":
      return m(
        msg(
          "{count, plural, one {Stack of {count} {term, select, mr {merge requests} cr {change requests} other {pull requests}}, open} other {Stack of {count} {term, select, mr {merge requests} cr {change requests} other {pull requests}}, open}}",
          { count, term },
        ),
      );
    case "draft":
      return m(
        msg(
          "{count, plural, one {Stack of {count} {term, select, mr {merge requests} cr {change requests} other {pull requests}}, draft} other {Stack of {count} {term, select, mr {merge requests} cr {change requests} other {pull requests}}, draft}}",
          { count, term },
        ),
      );
    case "closed":
      return m(
        msg(
          "{count, plural, one {Stack of {count} {term, select, mr {merge requests} cr {change requests} other {pull requests}}, closed} other {Stack of {count} {term, select, mr {merge requests} cr {change requests} other {pull requests}}, closed}}",
          { count, term },
        ),
      );
    case "merged":
      return m(
        msg(
          "{count, plural, one {Stack of {count} {term, select, mr {merge requests} cr {change requests} other {pull requests}}, merged} other {Stack of {count} {term, select, mr {merge requests} cr {change requests} other {pull requests}}, merged}}",
          { count, term },
        ),
      );
  }
};

const moreLinkedLabel = (state: BadgeState, tooltip: string, others: number, m: MFunctionType) => {
  switch (state) {
    case "open":
      return m(
        msg(
          "{others, plural, one {{tooltip}, and {others} more linked; overall open} other {{tooltip}, and {others} more linked; overall open}}",
          { tooltip, others },
        ),
      );
    case "draft":
      return m(
        msg(
          "{others, plural, one {{tooltip}, and {others} more linked; overall draft} other {{tooltip}, and {others} more linked; overall draft}}",
          { tooltip, others },
        ),
      );
    case "closed":
      return m(
        msg(
          "{others, plural, one {{tooltip}, and {others} more linked; overall closed} other {{tooltip}, and {others} more linked; overall closed}}",
          { tooltip, others },
        ),
      );
    case "merged":
      return m(
        msg(
          "{others, plural, one {{tooltip}, and {others} more linked; overall merged} other {{tooltip}, and {others} more linked; overall merged}}",
          { tooltip, others },
        ),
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
  m: MFunctionType,
): PullRequestBadgePresentation | null {
  const links = thread.pullRequests ?? [];
  const badge = resolveThreadPullRequestBadge(links);
  const current = resolveThreadCurrentPullRequestLink(links);
  if (badge?.kind === "stack") {
    return {
      icon: "stack",
      tone: STATE[badge.state].tone,
      text: String(badge.layers),
      label: stackLabel(badge.state, badge.layers, termOf(current?.url), m),
      opensList: true,
      url: null,
    };
  }
  const target = current ?? thread.pullRequest ?? null;
  if (target === null) return null;
  const term = termOf(target.url);
  const snapshot = current?.snapshot ?? null;
  const state: BadgeState | null =
    snapshot === null
      ? null
      : snapshot.state === "open" && snapshot.isDraft
        ? "draft"
        : snapshot.state;
  const tooltip =
    state === null || snapshot === null
      ? m(
          msg("{term, select, mr {MR} cr {change request} other {PR}} #{number}, status pending", {
            term,
            number: target.number,
          }),
        )
      : m(
          msg("{tooltipLead}: {title}", {
            tooltipLead: tooltipLead(state, term, target.number, m),
            title: snapshot.title,
          }),
        );
  if (badge !== null && badge.others > 0) {
    return {
      icon: STATE[badge.state].icon,
      tone: STATE[badge.state].tone,
      text: `+${badge.others + 1}`,
      label: moreLinkedLabel(badge.state, tooltip, badge.others, m),
      opensList: true,
      url: target.url,
    };
  }
  return {
    icon: state === null ? "pull-request" : STATE[state].icon,
    tone: state === null ? "text-muted-foreground" : STATE[state].tone,
    text: String(target.number),
    label: tooltip,
    opensList: false,
    url: target.url,
  };
}
