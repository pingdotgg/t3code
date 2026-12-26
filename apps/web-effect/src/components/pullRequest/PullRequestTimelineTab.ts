import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import type * as View from "effect/ui/View";
import * as Mount from "effect/ui/Mount";
import { textDirection } from "@t3tools/shared/textDirection";
import { localeOf } from "../../i18n/messages.ts";
import * as Function from "effect/Function";
import {
  pullRequestConversationThreads,
  type PullRequestActor,
  type PullRequestComment,
  type PullRequestCommit,
  type PullRequestConversationThread,
} from "@t3tools/contracts/pullRequest";
import { canReactPullRequestComment } from "@t3tools/client-runtime/pull-request-reactions";
import {
  newestPullRequestCommitTime,
  pullRequestReviewFreshness,
} from "@t3tools/client-runtime/pull-request-reviewers";
import { msg, plural, part, select } from "gt-i18n";
import type { M } from "gt-i18n";
import { FileCode2, MessageSquare } from "lucide";

import { Alert, LinkButton, LucideIcon, PlainButton } from "../../ui/index.ts";
import { Icons } from "../Icons.ts";
import {
  AddToChatButton,
  CommentCard,
  Markdown,
  REVIEW_OUTCOME_TONE,
  reviewOutcomeOf,
  ThreadCard,
  type ReviewOutcomeOrDismissed,
} from "./PullRequestConversation.ts";
import {
  AvatarMark,
  DiffStat,
  MUTED,
  PullRequestStateGlyph,
  ReactionBar,
  changeRequestTerm,
  type ChangeRequestTerm,
} from "./presentation.ts";
import {
  PullRequestDetailPanelMessage as Msg,
  type PullRequestDetailPanelMessage,
  type DetailH,
  type DetailState,
} from "./pullRequestDetailSchema.ts";
import type { PullRequestLoaded } from "./pullRequestWrites.ts";
import { commentMatchesAnchor, RevealLinked, timelineRevealAnchor } from "./pullRequestReveal.ts";

/** apps/web's timeline events (pullRequestDetail.logic's buildPullRequestTimeline). */
export type TimelineEvent =
  | {
      readonly kind: "lifecycle";
      readonly key: string;
      readonly at: string;
      readonly state: "open" | "merged" | "closed";
      readonly actor: PullRequestActor | null;
    }
  | {
      readonly kind: "commit";
      readonly key: string;
      readonly at: string;
      readonly commit: PullRequestCommit;
    }
  | {
      readonly kind: "comment";
      readonly key: string;
      readonly at: string;
      readonly comment: PullRequestComment;
    }
  | {
      readonly kind: "thread";
      readonly key: string;
      readonly at: string;
      readonly thread: PullRequestConversationThread;
    };

type TimelineRow =
  | { readonly kind: "event"; readonly event: TimelineEvent }
  | {
      readonly kind: "comments";
      readonly key: string;
      readonly comments: ReadonlyArray<PullRequestComment>;
    };

// Host UTC offsets make lexical timestamp sorting unsafe.
const instant = (iso: string) => Date.parse(iso);

function timelineEvents(loaded: PullRequestLoaded): ReadonlyArray<TimelineEvent> {
  const { detail, activity } = loaded;
  const threads = activity ? pullRequestConversationThreads(activity) : [];
  const threaded = new Set(threads.flatMap((thread) => thread.comments.map((entry) => entry.id)));
  const events: Array<TimelineEvent> = [
    {
      kind: "lifecycle",
      key: "created",
      at: detail.createdAt,
      state: "open",
      actor: detail.author,
    },
    ...(activity?.commits ?? []).map((commit): TimelineEvent => ({
      kind: "commit",
      key: `k:${commit.oid}`,
      at: commit.committedDate,
      commit,
    })),
    ...(activity?.comments ?? [])
      .filter((comment) => !threaded.has(comment.id))
      .map((comment): TimelineEvent => ({
        kind: "comment",
        key: `c:${comment.id}`,
        at: comment.createdAt,
        comment,
      })),
    ...threads.flatMap((thread): ReadonlyArray<TimelineEvent> => {
      const first = thread.comments[0];
      return first === undefined
        ? []
        : [{ kind: "thread", key: `t:${thread.id}`, at: first.createdAt, thread }];
    }),
  ];
  if (detail.mergedAt !== null) {
    events.push({
      kind: "lifecycle",
      key: "merged",
      at: detail.mergedAt,
      state: "merged",
      actor: null,
    });
  } else if (detail.closedAt !== null) {
    events.push({
      kind: "lifecycle",
      key: "closed",
      at: detail.closedAt,
      state: "closed",
      actor: null,
    });
  }
  return events
    .map((event) => ({ event, at: instant(event.at) }))
    .sort((a, b) => a.at - b.at)
    .map(({ event }) => event);
}

/** A run of plain comments is one collapsed row; verdicts and conversations stand alone. */
export function timelineRows(
  events: ReadonlyArray<TimelineEvent>,
  order: "oldest" | "newest",
): ReadonlyArray<TimelineRow> {
  const rows: Array<TimelineRow> = [];
  let group: { kind: "comments"; key: string; comments: Array<PullRequestComment> } | undefined;
  for (const event of events) {
    if (event.kind === "comment" && reviewOutcomeOf(event.comment.reviewState) === null) {
      if (group === undefined) {
        group = { kind: "comments", key: `g:${event.comment.id}`, comments: [] };
        rows.push(group);
      } else if (order === "newest") {
        // A new comment joins a group at its newest end; the oldest keeps an open group open.
        group.key = `g:${event.comment.id}`;
      }
      group.comments.push(event.comment);
    } else {
      group = undefined;
      rows.push({ kind: "event", event });
    }
  }
  return rows;
}

const ROW = "relative mb-5 pl-12 [contain-intrinsic-block-size:48px] [content-visibility:auto]";
const MARKER = "absolute left-0 z-10 flex size-8 items-center justify-center bg-background";

const actorMarker = (
  h: DetailH,
  actor: PullRequestActor | null | undefined,
  fallback: View.Content<PullRequestDetailPanelMessage>,
  options: { readonly top?: string; readonly muted?: boolean } = {},
) =>
  h.span.class(MARKER, options.top ?? "top-1/2 -translate-y-1/2").children(
    actor == null
      ? h.span
          .class(`flex size-7 items-center justify-center bg-background ${MUTED}`)
          .children(fallback)
      : h.span
          .class(options.muted ? "opacity-45 grayscale transition-opacity" : "transition-opacity")
          .children(
            AvatarMark(h, {
              url: actor.avatarUrl ?? null,
              label: actor.login,
              size: 28,
              fontSize: 10,
            }),
          ),
  );

const relative = (iso: string, m: M, nowMs: number) => formatRelativeTimeLabel(iso, m, nowMs);

function uniqueActors(comments: ReadonlyArray<PullRequestComment>) {
  const actors = new Map<string, PullRequestActor>();
  for (const comment of comments) {
    const actor = comment.author;
    if (actor !== null && !actors.has(actor.login)) actors.set(actor.login, actor);
  }
  return [...actors.values()];
}

function CommentsRow(
  h: DetailH,
  model: DetailState,
  loaded: PullRequestLoaded,
  row: Extract<TimelineRow, { kind: "comments" }>,
  theme: "dark" | "light",
  m: M,
) {
  const open = model.openTimelineGroups.includes(row.key);
  const actors = uniqueActors(row.comments);
  const first = row.comments[0];
  return h.div
    .key(row.key)
    .class(ROW)
    .children(
      actorMarker(h, actors[0], LucideIcon(h, MessageSquare, { size: 14 }), {
        top: "top-6 -translate-y-1/2",
        muted: !open,
      }),
      PlainButton(h, { onPress: Msg.ToggledTimelineGroup({ key: row.key }) })
        .attr("aria-expanded", open ? "true" : "false")
        .class(
          "flex w-full min-w-0 items-center gap-3 py-2 text-left transition-opacity hover:opacity-100",
          open ? "text-foreground opacity-100" : "text-muted-foreground opacity-55",
        )
        .children(
          h.span
            .class("min-w-0 flex-1")
            .children(
              h.span
                .class("block text-xs font-semibold")
                .children(
                  m(
                    msg`${plural({ count: row.comments.length }, { one: part`${{ formatted: row.comments.length.toLocaleString(localeOf(m)) }} comment`, other: part`${{ formatted: row.comments.length.toLocaleString(localeOf(m)) }} comments` })}`,
                  ),
                ),
              h.span
                .class(`block truncate text-3xs ${MUTED}`)
                .children(
                  m(
                    msg`${plural({ count: actors.length }, { one: part`${{ formatted: actors.length.toLocaleString(localeOf(m)) }} author`, other: part`${{ formatted: actors.length.toLocaleString(localeOf(m)) }} authors` })}`,
                  ),
                  " · ",
                  first === undefined ? "" : relative(first.createdAt, m, model.nowMs),
                ),
            ),
          h.span
            .class(`shrink-0 transition-transform ${MUTED}`, open ? "rotate-180" : "")
            .children(Icons.chevronDown(h, 14)),
        ),
      open
        ? h.div
            .class("mt-1 space-y-1")
            .children(
              row.comments.map((comment) =>
                CommentCard(h, model, loaded, comment, theme, m, { bare: true }),
              ),
            )
        : null,
    );
}

const VERDICT_LABEL = {
  approved: msg({ context: "review outcome" })`Approved`,
  "changes-requested": msg("Changes requested"),
  dismissed: msg("Review dismissed"),
} as const;

const STALE_VERDICT_LABEL = {
  approved: msg("Approved, before the latest commits"),
  "changes-requested": msg("Changes requested, before the latest commits"),
  dismissed: msg("Review dismissed, before the latest commits"),
} as const;

function VerdictRow(
  h: DetailH,
  model: DetailState,
  loaded: PullRequestLoaded,
  comment: PullRequestComment,
  outcome: ReviewOutcomeOrDismissed,
  /** client-runtime's pullRequestReviewFreshness: `historical` is an approval GitLab no longer counts. */
  freshness: "current" | "outdated" | "historical",
  theme: "dark" | "light",
  m: M,
) {
  const { detail } = loaded;
  const label = m(VERDICT_LABEL[outcome]);
  return h.div
    .key(`v:${comment.id}`)
    .class("group", ROW)
    .children(
      actorMarker(h, comment.author, Icons.check(h, 14), { top: "top-6 -translate-y-1/2" }),
      h.div.class("flex min-w-0 flex-wrap items-center gap-2 py-1.5").children(
        h.div.class("min-w-0 flex-1").children(
          h.h2.class("flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-xs").children(
            h.span
              .class("font-semibold text-foreground")
              .children(comment.author?.login ?? "ghost"),
            freshness === "historical"
              ? h.span
                  .class(`font-medium lowercase opacity-70 ${MUTED}`)
                  .children(m(msg("Previously approved")))
              : freshness === "outdated"
                ? h.span
                    .class(`font-medium lowercase opacity-70 ${MUTED}`)
                    .attr("title", m(STALE_VERDICT_LABEL[outcome]))
                    .children(
                      h.span.attr("aria-hidden", "true").children(label),
                      h.span.class("sr-only").children(m(STALE_VERDICT_LABEL[outcome])),
                    )
                : h.span
                    .class("font-medium lowercase", REVIEW_OUTCOME_TONE[outcome])
                    .children(label),
          ),
          h.div
            .class(`mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 text-2xs ${MUTED}`)
            .children(
              h.span.children(relative(comment.createdAt, m, model.nowMs)),
              comment.path
                ? h.span
                    .class("inline-flex min-w-0 items-center gap-1")
                    .children(
                      LucideIcon(h, FileCode2, { size: 12 }),
                      h.span.attr("dir", "ltr").class("truncate").children(comment.path),
                    )
                : null,
            ),
        ),
        ReactionBar(h, {
          reactions: comment.reactions,
          m,
          canReact: canReactPullRequestComment(detail, comment),
          pickerOpen: model.reactionPickerFor === comment.id,
          onToggle: (content, reacted) =>
            Msg.PressedToggleReaction({ subject: comment.id, content, reacted }),
          onTogglePicker: Msg.ToggledReactionPicker({ subject: comment.id }),
        }),
        AddToChatButton(h, model, { kind: "comment", comment }, m, Function.identity, "icon"),
        comment.url
          ? LinkButton(h, { href: comment.url, variant: "ghost-muted", size: "icon-micro" })
              .attr("aria-label", m(msg("Open activity on host")))
              .children(Icons.externalLink(h, 12))
          : null,
      ),
      comment.body.trim().length > 0
        ? h.div.class("mt-3").children(
            Markdown(h, {
              key: `pr-v:${comment.id}`,
              markdown: comment.body,
              theme,
              detail,
              environmentId: model.environmentId,
              m,
            }),
          )
        : null,
    );
}

function CommitRow(h: DetailH, commit: PullRequestCommit, m: M, nowMs: number) {
  return PlainButton(h, { onPress: Msg.PressedOpenCommit({ oid: commit.oid }) })
    .key(`k:${commit.oid}`)
    .attr("aria-label", m(msg`View commit ${{ sha: commit.oid }}`))
    .class(
      "group block w-full cursor-pointer rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
      ROW,
    )
    .children(
      actorMarker(h, commit.authors?.[0], Icons.gitCommit(h, 14)),
      h.div.class("flex min-w-0 items-center gap-2.5 py-1.5").children(
        h.div.class("min-w-0 flex-1").children(
          h.div
            .class(
              "truncate text-xs font-semibold text-foreground transition-colors group-hover:text-primary",
            )
            .attr("dir", commit.messageHeadline ? textDirection(commit.messageHeadline) : undefined)
            .children(commit.messageHeadline || m(msg("Untitled commit"))),
          h.div
            .class(`mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-3xs ${MUTED}`)
            .children(
              h.code.class("font-mono").children(commit.oid.slice(0, 7)),
              h.span.children(relative(commit.committedDate, m, nowMs)),
            ),
        ),
        commit.additions !== undefined && commit.deletions !== undefined
          ? DiffStat(
              h,
              m,
              { additions: commit.additions, deletions: commit.deletions },
              "ml-auto shrink-0 font-mono text-3xs",
            )
          : null,
      ),
    );
}

function LifecycleRow(
  h: DetailH,
  event: Extract<TimelineEvent, { kind: "lifecycle" }>,
  term: ChangeRequestTerm,
  m: M,
  nowMs: number,
) {
  const label =
    event.state === "open"
      ? msg`${select({ term }, { mr: "Merge request", cr: "Change request", other: "Pull request" })} opened`
      : event.state === "merged"
        ? msg`${select({ term }, { mr: "Merge request", cr: "Change request", other: "Pull request" })} merged`
        : msg`${select({ term }, { mr: "Merge request", cr: "Change request", other: "Pull request" })} closed`;
  return h.div
    .key(event.key)
    .class(ROW)
    .children(
      h.span
        .class(MARKER, "top-1/2 -translate-y-1/2")
        .children(
          h.span
            .class(`flex size-7 items-center justify-center bg-background ${MUTED}`)
            .children(PullRequestStateGlyph(h, { state: event.state, isDraft: false }, m, 14)),
        ),
      h.div
        .class("py-1.5 text-xs")
        .children(
          h.div
            .class("flex flex-wrap items-center gap-1.5")
            .children(
              event.actor
                ? h.span.class("font-semibold text-foreground").children(event.actor.login)
                : null,
              h.span.class("font-semibold text-foreground").children(m(label)),
            ),
          h.div.class(`mt-0.5 text-2xs ${MUTED}`).children(relative(event.at, m, nowMs)),
        ),
    );
}

/** apps/web's PullRequestTimelineTab: one rail, newest or oldest first. */
export function TimelineTab(
  h: DetailH,
  model: DetailState,
  loaded: PullRequestLoaded,
  theme: "dark" | "light",
  m: M,
) {
  const events = timelineEvents(loaded);
  const ordered = model.timelineOrder === "newest" ? events.toReversed() : events;
  const rows = timelineRows(ordered, model.timelineOrder);
  const link = model.revealLink;
  const anchor =
    link === null
      ? null
      : timelineRevealAnchor(
          link.url,
          loaded.activity?.comments ?? [],
          loaded.activity?.reviewThreads ?? [],
        );
  // apps/web's linked row: marked, opened, and scrolled into view once it renders.
  const linked = <R>(
    matched: boolean,
    group: string | null,
    row: View.Content<PullRequestDetailPanelMessage, R>,
  ) => {
    if (!matched || link === null) return row;
    const marked = h.div
      .key(`linked:${link.seq}`)
      .attr("data-pr-link-target", "true")
      .class("scroll-mt-3 rounded-lg ring-1 ring-primary/40 ring-offset-4 ring-offset-background")
      .children(row);
    return link.shown
      ? marked
      : marked.onMount(
          RevealLinked({ seq: link.seq, heading: null }).pipe(
            Mount.map(() => Msg.RevealedLink({ seq: link.seq, group })),
          ),
        );
  };
  const commits = loaded.activity?.commits ?? [];
  const newestCommitAt = newestPullRequestCommitTime(commits);
  return h.div.class("flex flex-col").children(
    loaded.activityError
      ? Alert(h, { variant: "error", size: "sm" }).class("mb-3").children(loaded.activityError)
      : null,
    events.length === 0
      ? h.div
          .class(`flex flex-col items-center justify-center py-16 text-center ${MUTED}`)
          .children(
            h.span.class("mb-2").children(Icons.gitPullRequest(h, 20)),
            h.p.class("text-xs").children(m(msg("No activity yet."))),
          )
      : h.div
          .class(
            "relative mx-auto w-full max-w-3xl pt-1 before:absolute before:bottom-10 before:left-[15px] before:top-6 before:w-px before:bg-border/45",
          )
          .children(
            rows.map((row) => {
              if (row.kind === "comments") {
                const matched = row.comments.some((comment) =>
                  commentMatchesAnchor(anchor, comment),
                );
                // The linked comment's run is open while it is revealed, then stays open.
                const shown =
                  matched && link !== null && !link.shown
                    ? { ...model, openTimelineGroups: [...model.openTimelineGroups, row.key] }
                    : model;
                return linked(matched, row.key, CommentsRow(h, shown, loaded, row, theme, m));
              }
              const event = row.event;
              switch (event.kind) {
                case "lifecycle":
                  return LifecycleRow(
                    h,
                    event,
                    changeRequestTerm(loaded.detail.provider),
                    m,
                    model.nowMs,
                  );
                case "commit":
                  return CommitRow(h, event.commit, m, model.nowMs);
                case "thread":
                  return linked(
                    event.thread.comments.some((comment) => commentMatchesAnchor(anchor, comment)),
                    null,
                    h.div
                      .key(event.key)
                      .class(ROW)
                      .children(
                        actorMarker(
                          h,
                          event.thread.comments[0]?.author,
                          LucideIcon(h, MessageSquare, { size: 14 }),
                          {
                            top: "top-6 -translate-y-1/2",
                          },
                        ),
                        ThreadCard(
                          h,
                          model,
                          loaded.detail,
                          event.thread,
                          theme,
                          m,
                          Function.identity,
                        ),
                      ),
                  );
                case "comment": {
                  const outcome = reviewOutcomeOf(event.comment.reviewState);
                  return linked(
                    commentMatchesAnchor(anchor, event.comment),
                    null,
                    outcome === null
                      ? CommentCard(h, model, loaded, event.comment, theme, m)
                      : VerdictRow(
                          h,
                          model,
                          loaded,
                          event.comment,
                          outcome,
                          pullRequestReviewFreshness(event.comment, newestCommitAt),
                          theme,
                          m,
                        ),
                  );
                }
              }
            }),
          ),
  );
}
