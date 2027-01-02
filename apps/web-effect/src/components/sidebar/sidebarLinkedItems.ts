import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  openFirstPullRequestListLines,
  type PullRequestListLine,
  visibleThreadPullRequests,
} from "@t3tools/client-runtime/thread-pull-requests";
import type { IssueState, ThreadIssueLink } from "@t3tools/contracts/issue";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { textDirection } from "@t3tools/shared/textDirection";
import type * as Html from "effect/ui/html/Html";
import { msg, part as gtPart, plural, select } from "gt-i18n";
import type { M } from "gt-i18n";
import {
  CircleCheck,
  CircleDot,
  CircleSlash,
  GitMerge,
  GitPullRequestArrow,
  GitPullRequestClosed,
  GitPullRequestDraft,
  Layers,
} from "lucide";

import { LucideIcon } from "../../ui/index.ts";
import {
  type PullRequestBadgePresentation,
  type PullRequestBadgeIcon,
  pullRequestStatePresentation,
  PULL_REQUEST_STATE_TONES,
} from "./sidebarPullRequestBadge.ts";

/** apps/web's issueStatePresentation: open, closed as not done, or done, in the PR tones. */
export function issueStatePresentation(state: IssueState) {
  if (state.category === "open") {
    return { icon: CircleDot, tone: PULL_REQUEST_STATE_TONES.open, label: state.name };
  }
  if (state.closeReason !== undefined && state.closeReason !== "completed") {
    return { icon: CircleSlash, tone: PULL_REQUEST_STATE_TONES.draft, label: state.name };
  }
  return { icon: CircleCheck, tone: PULL_REQUEST_STATE_TONES.merged, label: state.name };
}

export const PR_BADGE_ICONS = {
  "pull-request": GitPullRequestArrow,
  draft: GitPullRequestDraft,
  closed: GitPullRequestClosed,
  merged: GitMerge,
  stack: Layers,
} satisfies Record<PullRequestBadgeIcon, unknown>;

// apps/web's LINKED_ITEMS_PREVIEW_LIMIT: hover previews stay short; the rest is in Linked items.
const PREVIEW_LIMIT = 8;

function MoreLine<Msg>(h: Html.H<Msg>, m: M, hidden: number) {
  return hidden <= 0
    ? null
    : h.div.class("px-1 pt-1 text-muted-foreground").children(m(msg`+${{ hidden }} more`));
}

function Line<Msg>(
  h: Html.H<Msg>,
  key: string,
  options: {
    readonly icon: PullRequestBadgeIcon | "issue";
    readonly tone: string | null;
    readonly lead: string;
    readonly title: string;
  },
) {
  const node = options.icon === "issue" ? CircleDot : PR_BADGE_ICONS[options.icon];
  return h.li
    .key(key)
    .class("flex min-w-0 items-center gap-2 px-1 py-1")
    .children(
      LucideIcon(h, node, { size: 12 }).attr(
        "class",
        `size-3 shrink-0 ${options.tone ?? "stroke-muted-foreground"}`,
      ),
      h.span.class("shrink-0 font-mono tabular-nums").children(options.lead),
      h.span
        .class("min-w-0 truncate text-foreground/75")
        .attr("dir", textDirection(options.title))
        .children(options.title),
    );
}

/** apps/web's previewChains: the preview's lines, a stack's layers gathered under it. */
function previewChains(lines: ReadonlyArray<PullRequestListLine>) {
  const shown: Array<Array<PullRequestListLine>> = [];
  for (const line of lines.slice(0, PREVIEW_LIMIT)) {
    const last = shown.at(-1);
    if (last?.[0] !== undefined && last[0].chainKey === line.chainKey) last.push(line);
    else shown.push([line]);
  }
  return { shown, hiddenCount: lines.length - PREVIEW_LIMIT };
}

/** apps/web's stack heading: "Stack", then how many it holds, in the host's own noun. */
function stackHeading<Msg>(h: Html.H<Msg>, m: M, lines: ReadonlyArray<PullRequestListLine>) {
  const singular = (
    sourceControlClients.findByChangeRequestUrl(lines[0]?.link.url ?? "") ??
    sourceControlClients.get(undefined)
  ).changeRequest.singular;
  const term = singular === "merge request" ? "mr" : singular === "change request" ? "cr" : "pr";
  const count = lines.length;
  return h.div
    .class("flex min-w-0 items-center gap-2 px-1 text-muted-foreground")
    .children(
      LucideIcon(h, Layers, { size: 12 }).attr("class", "size-3 shrink-0"),
      h.span
        .class("shrink-0 text-foreground")
        .children(m(msg({ context: "noun, a stack of pull requests" })`Stack`)),
      h.span
        .class("min-w-0 truncate")
        .children(
          m(
            msg`${plural({ count }, { one: gtPart`${{ count }} ${select({ term }, { mr: "merge request", cr: "change request", other: "pull request" })}`, other: gtPart`${{ count }} ${select({ term }, { mr: "merge requests", cr: "change requests", other: "pull requests" })}` })}`,
          ),
        ),
    );
}

/**
 * apps/web's ThreadPullRequestsMiniList: the thread's pull requests, open ones first and each
 * stack gathered under one heading, for the
 * badge tooltip and the hover card. Falls back to the one branch pull request the shell knows.
 */
export function PullRequestMiniList<Msg>(
  h: Html.H<Msg>,
  m: M,
  thread: {
    readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink> | undefined;
    readonly pullRequest?: { readonly number: number; readonly url: string } | null | undefined;
  },
  fallbackTitle: string,
) {
  const lines = openFirstPullRequestListLines(visibleThreadPullRequests(thread.pullRequests ?? []));
  if (lines.length === 0) {
    const only = thread.pullRequest;
    return only == null
      ? null
      : h.ul.class("flex flex-col gap-1").children(
          Line(h, only.url, {
            icon: "pull-request",
            tone: null,
            lead: `#${only.number}`,
            title: fallbackTitle,
          }),
        );
  }
  const { shown, hiddenCount } = previewChains(lines);
  const row = (line: PullRequestListLine) => {
    const state = pullRequestStatePresentation(line.link.snapshot);
    return Line(h, `${line.link.host}/${line.link.repository}#${line.link.number}`, {
      icon: state?.icon ?? "pull-request",
      tone: state?.tone ?? null,
      lead: `#${line.link.number}`,
      title: line.link.snapshot?.title ?? line.link.repository,
    });
  };
  return h.div.children(
    h.ul.class("flex flex-col gap-1").children(
      shown.flatMap((group) =>
        group.length < 2
          ? group.map(row)
          : [
              h.li
                .key(group[0]?.chainKey ?? "")
                .attr("data-pull-request-stack", "")
                .class("rounded-md py-0.5 outline outline-border/60")
                .children(
                  stackHeading(h, m, group),
                  h.ul.class("mt-1 flex flex-col gap-1").children(group.map(row)),
                ),
            ],
      ),
    ),
    MoreLine(h, m, hiddenCount),
  );
}

/** apps/web's ThreadDetailsIssueRows in the issue badge tooltip: key and title per issue. */
export function IssueMiniList<Msg>(h: Html.H<Msg>, m: M, issues: ReadonlyArray<ThreadIssueLink>) {
  return h.div.children(
    h.ul.class("flex flex-col gap-1").children(
      issues.slice(0, PREVIEW_LIMIT).map((issue) =>
        Line(h, issue.url, {
          icon: "issue",
          tone: null,
          lead: issue.displayKey,
          title: issue.title,
        }),
      ),
    ),
    MoreLine(h, m, issues.length - PREVIEW_LIMIT),
  );
}

export function issueLabel(
  m: M,
  issues: ReadonlyArray<{ displayKey: string; title: string }>,
  state: string | null,
) {
  const first = issues[0]!;
  return issues.length === 1
    ? state === null
      ? m(msg`Issue ${{ key: first.displayKey }}: ${{ title: first.title }}`)
      : m(msg`Issue ${{ key: first.displayKey }}: ${{ title: first.title }}, ${{ state }}`)
    : m(
        msg`${plural({ count: issues.length }, { one: gtPart`${{ count: issues.length }} linked issue`, other: gtPart`${{ count: issues.length }} linked issues` })}`,
      );
}

/** The issue badge's look: one issue shows its key, several `+N`. */
export function issueFace<Msg>(
  h: Html.H<Msg>,
  issues: ReadonlyArray<{ displayKey: string }>,
  state: IssueState | null,
) {
  const first = issues[0]!;
  return [
    LucideIcon(h, state === null ? CircleDot : issueStatePresentation(state).icon, {
      size: 12,
    }).attr("class", "size-3 shrink-0"),
    // Issue keys show in full; they are what tells neighbouring issues apart.
    h.span
      .class("truncate")
      .children(issues.length === 1 ? first.displayKey.replace(/^#/, "") : `+${issues.length}`),
  ];
}

export function pullRequestFace<Msg>(h: Html.H<Msg>, badge: PullRequestBadgePresentation) {
  return [
    LucideIcon(h, PR_BADGE_ICONS[badge.icon], { size: 12 }).attr("class", "size-3 shrink-0"),
    h.span.class("max-w-16 truncate").children(badge.text),
  ];
}
