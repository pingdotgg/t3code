import type { View } from "@effect/ui";
import { canEditPullRequestComment } from "@t3tools/client-runtime/pull-request-editing";
import { canReactPullRequestComment } from "@t3tools/client-runtime/pull-request-reactions";
import {
  pullRequestConversationThreads,
  type PullRequestActor,
  type PullRequestComment,
  type PullRequestConversationThread,
  type PullRequestReviewVerdict,
} from "@t3tools/contracts";

import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import {
  ArrowDownUp,
  Check,
  CircleCheck,
  CircleX,
  ChevronRight,
  ListFilter,
  MessageSquare,
  MessagesSquare,
  Pencil,
  UserPlus,
  Tag,
  Trash2,
  Users,
  X,
} from "lucide";

import { MountWordsMarkdown } from "../../lib/wordsMarkdown.ts";
import {
  Alert,
  Badge,
  Button,
  Input,
  LinkButton,
  LucideIcon,
  Menu,
  NativeSelect,
  PlainButton,
  Popover,
  type LucideIconNode,
  Textarea,
} from "../../ui/index.ts";
import * as ToggleGroup from "../../ui/ToggleGroup.ts";
import { Icons } from "../Icons.ts";
import {
  ActorAvatar,
  ActorLabel,
  allowedActions,
  checkStatusPresentation,
  LabelChip,
  MUTED,
  PICKER_ROW_CLASS,
  ReactionBar,
} from "./presentation.ts";
import {
  BODY_REACTION_SUBJECT,
  PullRequestDetailPanelMessage as Msg,
  type DetailH,
  type PullRequestDetailPanelMessage,
  type PullRequestDetailPanelModel,
} from "./pullRequestDetailSchema.ts";
import type { PullRequestLoaded } from "./pullRequestWrites.ts";
import { formatRelativeTimeLabel } from "../../lib/time.ts";

const VERDICT_LABEL: Record<PullRequestReviewVerdict, string> = {
  comment: msg("Comment", { $context: "review verdict" }),
  approve: msg("Approve", { $context: "review verdict" }),
  "request-changes": msg("Request changes"),
};

function isBot(comment: { readonly author: PullRequestComment["author"] }): boolean {
  return comment.author?.isBot === true || /\[bot\]$/.test(comment.author?.login ?? "");
}

export function reviewStateLabel(state: string | null): string | null {
  switch (state?.toUpperCase()) {
    case "APPROVED":
      return msg("Approved", { $context: "review outcome" });
    case "CHANGES_REQUESTED":
      return msg("Changes requested");
    case "COMMENTED":
      return msg("Commented", { $context: "review state" });
    case "DISMISSED":
      return msg("Review dismissed");
    case "PENDING":
      return msg("Pending", { $context: "review state" });
    default:
      return null;
  }
}

const isDismissed = (state: string | null) => state?.toUpperCase() === "DISMISSED";

export function Markdown(
  h: DetailH,
  input: {
    readonly key: string;
    readonly markdown: string;
    readonly theme: "dark" | "light";
    /** The pull request, so its host's `#12` and commit references link (apps/web's context). */
    readonly detail: { readonly provider: string; readonly url: string };
  },
) {
  return h.div
    .key(`${input.key}:${input.theme}`)
    .class("t3-words-markdown t3-chat-markdown w-full min-w-0 [word-break:break-word]")
    .onMount(
      MountWordsMarkdown({
        markdown: input.markdown,
        theme: input.theme,
        changeRequest: { provider: input.detail.provider, url: input.detail.url },
      }),
    )
    .children(input.markdown);
}

function CommentCard(
  h: DetailH,
  model: PullRequestDetailPanelModel,
  loaded: PullRequestLoaded,
  comment: PullRequestComment,
  theme: "dark" | "light",
  m: MFunctionType,
) {
  const { detail } = loaded;
  const editing = model.editingCommentId === comment.id;
  const editable = canEditPullRequestComment(detail, comment);
  const state = reviewStateLabel(comment.reviewState);
  const editableKind = comment.kind === "issue-comment" || comment.kind === "review-comment";
  return h.article
    .key(comment.id)
    .class(
      "group rounded-lg border border-border/60 p-3 [contain-intrinsic-block-size:44px] [content-visibility:auto]",
    )
    .children(
      h.div.class("mb-2 flex items-center justify-between gap-2 text-[11px]").children(
        h.span
          .class("flex min-w-0 items-center gap-2")
          .children(
            h.span.class("font-medium text-foreground").children(ActorLabel(h, comment.author)),
            state ? Badge(h, { variant: "outline", size: "sm" }).children(m(state)) : null,
            comment.path
              ? h.span.class(`truncate font-mono ${MUTED}`).children(comment.path)
              : null,
          ),
        h.span.class("flex shrink-0 items-center gap-1").children(
          h.span.class(`font-mono ${MUTED}`).children(
            comment.editedAt
              ? m(
                  msg("{time} (edited)", {
                    time: formatRelativeTimeLabel(comment.createdAt, Date.now(), m),
                  }),
                )
              : formatRelativeTimeLabel(comment.createdAt, Date.now(), m),
          ),
          editable && !editing && editableKind
            ? Button(h, {
                variant: "ghost-muted",
                size: "icon-micro",
                onPress: Msg.PressedEditComment({ commentId: comment.id, body: comment.body }),
              })
                .attr("aria-label", m(msg("Edit comment")))
                .children(Icons.pencil(h, 10))
            : null,
          comment.url
            ? Button(h, {
                variant: "ghost-muted",
                size: "icon-micro",
                onPress: Msg.PressedCopy({ text: comment.url, label: m(msg("Comment link")) }),
              })
                .attr("aria-label", m(msg("Copy comment link")))
                .children(Icons.paperclip(h, 10))
            : null,
          comment.url
            ? LinkButton(h, { href: comment.url, variant: "ghost-muted", size: "icon-micro" })
                .attr("aria-label", m(msg("Open comment on host")))
                .children(Icons.externalLink(h, 10))
            : null,
        ),
      ),
      editing && editableKind
        ? h.div.class("flex flex-col gap-2").children(
            Textarea(h, { size: "sm" })
              .attr("rows", "4")
              .attr("aria-label", m(msg("Edit comment body")))
              .value(model.editingCommentBody)
              .on("input", ({ value }) => Msg.UpdatedEditCommentBody({ value })),
            h.div.class("flex justify-end gap-2").children(
              Button(h, {
                variant: "outline",
                size: "compact",
                onPress: Msg.PressedCancelEditComment(),
              }).children(m(msg("Cancel"))),
              Button(h, {
                variant: "default",
                size: "compact",
                disabled: model.pending === "edit-comment",
                onPress: Msg.PressedSaveComment({ kind: comment.kind }),
              }).children(m(msg("Save"))),
            ),
          )
        : comment.body.trim().length > 0
          ? Markdown(h, { key: `pr-c:${comment.id}`, markdown: comment.body, theme, detail })
          : h.p.class(`text-[11px] ${MUTED}`).children(m(msg("No summary."))),
      ReactionBar(h, {
        reactions: comment.reactions,
        subject: m(msg("{login}'s comment", { login: comment.author?.login ?? "ghost" })),
        m,
        canReact: canReactPullRequestComment(detail, comment),
        pickerOpen: model.reactionPickerFor === comment.id,
        onToggle: (content, reacted) =>
          Msg.PressedToggleReaction({ subject: comment.id, content, reacted }),
        onTogglePicker: Msg.ToggledReactionPicker({ subject: comment.id }),
      }),
    );
}

function ThreadCard(
  h: DetailH,
  model: PullRequestDetailPanelModel,
  loaded: PullRequestLoaded,
  thread: PullRequestConversationThread,
  theme: "dark" | "light",
  m: MFunctionType,
) {
  const { detail } = loaded;
  const replying = model.replyThreadId === thread.id;
  const canResolve =
    detail.capabilities.review.resolve &&
    detail.viewerPermissions.resolve &&
    thread.canResolve !== false;
  const extra = model.replies[thread.id];
  const comments = [...thread.comments, ...(extra?.comments ?? [])];
  const cursor = extra === undefined ? (thread.nextCommentsCursor ?? null) : extra.nextCursor;
  const hidden = Math.max(0, (thread.commentCount ?? comments.length) - comments.length);
  return h.article
    .key(thread.id)
    .class("group rounded-lg border border-border/60 p-3", thread.isResolved ? "opacity-70" : "")
    .children(
      h.div.class(`mb-2 flex items-center justify-between gap-2 text-[11px] ${MUTED}`).children(
        h.span
          .class("truncate font-mono")
          .children(
            thread.path === null
              ? m(msg("Conversation"))
              : `${thread.path}${thread.line === null ? "" : `:${thread.line}`}`,
          ),
        h.span.class("flex shrink-0 items-center gap-1.5").children(
          thread.isOutdated
            ? Badge(h, { variant: "outline", size: "sm" }).children(m(msg("Outdated")))
            : null,
          thread.isResolved
            ? Badge(h, { variant: "success", size: "sm" }).children(m(msg("Resolved")))
            : null,
          canResolve
            ? Button(h, {
                variant: "ghost-muted",
                size: "micro",
                disabled: model.pending === `resolve:${thread.id}`,
                onPress: Msg.PressedResolveThread({
                  threadId: thread.id,
                  resolved: !thread.isResolved,
                }),
              }).children(thread.isResolved ? m(msg("Unresolve")) : m(msg("Resolve")))
            : null,
        ),
      ),
      h.div.class("flex flex-col gap-3").children(
        comments.map((comment) =>
          h.div
            .key(comment.id)
            .class("flex gap-2")
            .children(
              ActorAvatar(h, comment.author, 18),
              h.div.class("min-w-0 flex-1").children(
                h.div
                  .class("mb-1 flex items-center gap-2 text-[11px]")
                  .children(
                    h.span
                      .class("font-medium text-foreground")
                      .children(comment.author?.login ?? "ghost"),
                    h.span
                      .class(`font-mono ${MUTED}`)
                      .children(formatRelativeTimeLabel(comment.createdAt, Date.now(), m)),
                  ),
                Markdown(h, {
                  key: `pr-tc:${comment.id}`,
                  markdown: comment.body,
                  theme,
                  detail,
                }),
              ),
            ),
        ),
        cursor !== null
          ? Button(h, {
              variant: "ghost-muted",
              size: "micro",
              disabled: extra?.loading === true,
              onPress: Msg.PressedLoadMoreReplies({ threadId: thread.id, cursor }),
            })
              .class("self-start")
              .children(
                extra?.loading === true
                  ? m(msg("Loading replies…"))
                  : hidden > 0
                    ? m(
                        msg(
                          "{count, plural, one {Show {count} more reply} other {Show {count} more replies}}",
                          {
                            count: hidden,
                          },
                        ),
                      )
                    : m(msg("Show more replies")),
              )
          : hidden > 0
            ? h.p
                .class(`text-[11px] ${MUTED}`)
                .children(m(msg("{count} more on the host", { count: hidden })))
            : null,
        extra?.error ? h.p.class("text-[11px] text-destructive").children(extra.error) : null,
      ),
      detail.capabilities.review.reply && detail.viewerPermissions.comment
        ? replying
          ? h.div.class("mt-3 flex flex-col gap-2").children(
              Textarea(h, { size: "sm" })
                .attr("rows", "3")
                .attr("aria-label", m(msg("Reply to conversation")))
                .attr("placeholder", m(msg("Reply")))
                .value(model.replyDraft)
                .on("input", ({ value }) => Msg.UpdatedReplyDraft({ value })),
              h.div.class("flex justify-end gap-2").children(
                Button(h, {
                  variant: "outline",
                  size: "compact",
                  onPress: Msg.PressedCancelReply(),
                }).children(m(msg("Cancel"))),
                Button(h, {
                  variant: "default",
                  size: "compact",
                  disabled: model.pending === "reply" || model.replyDraft.trim().length === 0,
                  onPress: Msg.PressedSendReply(),
                }).children(model.pending === "reply" ? m(msg("Posting...")) : m(msg("Reply"))),
              ),
            )
          : Button(h, {
              variant: "ghost-muted",
              size: "micro",
              onPress: Msg.PressedReply({ threadId: thread.id }),
            })
              .class("mt-2")
              .children(m(msg("Reply")))
        : null,
    );
}

/** apps/web's PullRequestCandidatePicker: an icon trigger with a searchable list in a popover. */
function PickerPopover(
  h: DetailH,
  model: PullRequestDetailPanelModel,
  kind: "labels" | "reviewers",
  m: MFunctionType,
) {
  const query = model.pickerQuery.trim().toLowerCase();
  const loaded = kind === "labels" ? model.labelCandidates : model.reviewerCandidates;
  const label = kind === "labels" ? m(msg("Change labels")) : m(msg("Request a review"));
  const searchLabel =
    kind === "labels" ? m(msg("Search labels")) : m(msg("Search people with access"));
  const check = (applied: boolean, ariaLabel: string) =>
    applied
      ? LucideIcon(h, Check, { size: 14, label: ariaLabel }).attr("class", "size-3.5 shrink-0")
      : null;
  const rows =
    kind === "labels"
      ? (model.labelCandidates ?? [])
          .filter((entry) => query.length === 0 || entry.name.toLowerCase().includes(query))
          .map((entry) =>
            PlainButton(h, {
              onPress: Msg.PressedToggleLabel({ name: entry.name, applied: !entry.isApplied }),
            })
              .key(entry.name)
              .attr("role", "menuitemcheckbox")
              .attr("aria-checked", entry.isApplied ? "true" : "false")
              .class(PICKER_ROW_CLASS)
              .children(
                h.span
                  .attr("aria-hidden", "true")
                  .class("size-2 shrink-0 rounded-full bg-muted-foreground")
                  .style(
                    entry.color ? { backgroundColor: `#${entry.color.replace(/^#/, "")}` } : {},
                  ),
                h.span
                  .class("min-w-0 flex-1 truncate")
                  .children(
                    entry.name,
                    entry.description
                      ? h.span.class("text-muted-foreground").children(` · ${entry.description}`)
                      : null,
                  ),
                check(entry.isApplied, m(msg("Applied", { $context: "label is applied" }))),
              ),
          )
      : (model.reviewerCandidates ?? [])
          .filter((entry) => query.length === 0 || entry.login.toLowerCase().includes(query))
          .map((entry) =>
            PlainButton(h, {
              onPress: Msg.PressedToggleReviewer({
                id: entry.id,
                kind: entry.kind,
                requested: !entry.isRequested,
              }),
            })
              .key(`${entry.kind}:${entry.id}`)
              .attr("role", "menuitemcheckbox")
              .attr("aria-checked", entry.isRequested ? "true" : "false")
              .class(PICKER_ROW_CLASS)
              .children(
                h.span.class("flex min-w-0 flex-1").children(ActorLabel(h, entry)),
                entry.kind === "team"
                  ? h.span.class("shrink-0 text-muted-foreground").children("team")
                  : null,
                check(entry.isRequested, m(msg("Already asked"))),
              ),
          );
  return Popover.Root(h, {
    key: `picker:${kind}`,
    props: { open: model.picker === kind, side: "bottom", align: "start" },
    onEmit: Popover.events(h, {
      onOpen: () => Msg.PressedOpenPicker({ picker: kind }),
      onClose: () => Msg.ClosedPicker(),
    }),
    view: (popover) =>
      h.span.class("inline-flex").children(
        Button(h, {
          variant: "ghost",
          size: "icon-xs",
          element: popover.trigger({ element: h.button }),
        })
          .attr("aria-label", label)
          .children(LucideIcon(h, kind === "labels" ? Tag : UserPlus).attr("class", "size-3.5")),
        Popover.Content(h, popover, {
          padding: "none",
          popupClass: "w-72",
          children: [
            h.div.class("border-b border-border/60 p-1").children(
              Input(h, {
                size: "sm",
                value: model.pickerQuery,
                onUpdate: (value) => Msg.UpdatedPickerQuery({ value }),
              })
                .attr("type", "search")
                .attr("aria-label", searchLabel)
                .attr("placeholder", searchLabel),
            ),
            h.div
              .class("flex max-h-72 flex-col overflow-y-auto p-1")
              .children(
                model.pickerError
                  ? h.p
                      .class("p-2 text-xs text-muted-foreground")
                      .children(
                        kind === "labels"
                          ? m(msg("The labels could not be read."))
                          : m(msg("The people with access could not be read.")),
                        " ",
                        model.pickerError,
                      )
                  : loaded === null
                    ? h.p.class(`p-2 text-xs ${MUTED}`).children(m(msg("Loading…")))
                    : rows.length === 0
                      ? h.p
                          .class("p-2 text-xs text-muted-foreground")
                          .children(
                            query.length > 0
                              ? kind === "labels"
                                ? m(msg("No label matches that."))
                                : m(msg("Nobody with access matches that."))
                              : kind === "labels"
                                ? m(msg("This repository has no labels."))
                                : m(msg("Nobody else has access to this repository.")),
                          )
                      : rows,
              ),
          ],
        }),
      ),
  });
}

const REVIEW_OUTCOME = {
  approved: {
    label: msg("Approved", { $context: "review outcome" }),
    staleLabel: msg("Approved earlier changes", {
      $context: "tooltip: this approval was given before the latest commits were pushed",
    }),
    icon: CircleCheck,
    ring: "ring-2 ring-emerald-500 dark:ring-emerald-400",
    staleRing:
      "ring-2 ring-[color-mix(in_srgb,var(--color-emerald-500)_35%,var(--background))] dark:ring-[color-mix(in_srgb,var(--color-emerald-400)_35%,var(--background))]",
    fill: "fill-emerald-500 dark:fill-emerald-400",
  },
  "changes-requested": {
    label: msg("Changes requested"),
    staleLabel: msg("Changes requested earlier changes", {
      $context:
        "tooltip: the reviewer requested changes on an older version, before the latest commits",
    }),
    icon: CircleX,
    ring: "ring-2 ring-destructive",
    staleRing: "ring-2 ring-[color-mix(in_srgb,var(--destructive)_35%,var(--background))]",
    fill: "fill-destructive",
  },
} as const;

type ReviewOutcome = keyof typeof REVIEW_OUTCOME;

const reviewOutcomeOf = (state: string | null): ReviewOutcome | "dismissed" | null => {
  switch (state?.trim().toLowerCase().replaceAll("_", "-")) {
    case "approved":
      return "approved";
    case "changes-requested":
      return "changes-requested";
    case "dismissed":
      return "dismissed";
    default:
      return null;
  }
};

/** apps/web's latestPullRequestReviewOutcomes merged into the requested reviewers. */
function reviewerEntries(
  requested: ReadonlyArray<PullRequestActor>,
  comments: ReadonlyArray<PullRequestComment>,
  commits: ReadonlyArray<{ readonly committedDate: string }>,
) {
  const newestCommit = Math.max(
    Number.NEGATIVE_INFINITY,
    ...commits.map((commit) => Date.parse(commit.committedDate)).filter((at) => !Number.isNaN(at)),
  );
  const latest = new Map<
    string,
    { actor: PullRequestActor | null; outcome: ReviewOutcome | "dismissed"; at: number }
  >();
  for (const comment of comments) {
    const outcome = reviewOutcomeOf(comment.reviewState);
    if (outcome === null) continue;
    const login = (comment.author?.login ?? `ghost:${comment.id}`).toLowerCase();
    const at = Date.parse(comment.createdAt);
    const current = latest.get(login);
    if (current !== undefined && current.at > at) continue;
    latest.set(login, { actor: comment.author, outcome, at });
  }
  const verdict = (login: string) => {
    const entry = latest.get(login.toLowerCase());
    return entry === undefined || entry.outcome === "dismissed"
      ? { outcome: null, stale: false }
      : { outcome: entry.outcome, stale: entry.at < newestCommit };
  };
  const named = new Set(requested.map((actor) => actor.login.toLowerCase()));
  return [
    ...requested.map((actor) => ({ key: actor.login, actor, ...verdict(actor.login) })),
    ...[...latest.entries()]
      .filter(([login, entry]) => !named.has(login) && entry.outcome !== "dismissed")
      .map(([login, entry]) => ({ key: login, actor: entry.actor, ...verdict(login) })),
  ];
}

export function SummaryTab(
  h: DetailH,
  model: PullRequestDetailPanelModel,
  loaded: PullRequestLoaded,
  theme: "dark" | "light",
  m: MFunctionType,
) {
  const { detail, activity, activityError, linkedThreads } = loaded;
  const threads = activity ? pullRequestConversationThreads(activity) : [];
  const canEditPr =
    detail.capabilities.edit?.changeRequest === true &&
    detail.viewerPermissions.editChangeRequest !== false;
  const reviewerPicker =
    detail.capabilities.reviewers.request && detail.viewerPermissions.requestReviewers
      ? ("reviewers" as const)
      : null;
  // apps/web's reviewer row: requested reviewers, then whoever left a verdict since, newest wins.
  const reviewers = reviewerEntries(
    activity?.reviewers ?? detail.reviewers,
    activity?.comments ?? [],
    activity?.commits ?? [],
  );
  const labelPicker =
    detail.capabilities.labels === true && detail.viewerPermissions.labels !== false
      ? ("labels" as const)
      : null;
  const visibleComments = (activity?.comments ?? [])
    .filter((comment) => comment.kind !== "review-comment")
    .filter((comment) => !model.hideBots || !isBot(comment))
    .filter((comment) => !model.hideResolved || !isDismissed(comment.reviewState));
  const orderedComments =
    model.commentOrder === "newest" ? visibleComments.toReversed() : visibleComments;
  const visibleThreads = threads.filter((thread) => !model.hideResolved || !thread.isResolved);

  const section = <
    A extends View.Children<PullRequestDetailPanelMessage>,
    C extends View.Children<PullRequestDetailPanelMessage>,
  >(
    id: string,
    title: string,
    actions: A,
    children: C,
  ) => {
    const open = !model.collapsedSections.includes(id);
    return h.section
      .key(`section:${id}`)
      .attr("aria-label", title)
      .children(
        h.div.class("sticky top-0 z-10 flex w-full items-center bg-background pr-4").children(
          PlainButton(h, { onPress: Msg.ToggledSection({ id }) })
            .attr("aria-expanded", open ? "true" : "false")
            .class(
              "flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 px-4 py-3 text-left text-xs font-medium text-muted-foreground hover:text-foreground",
            )
            .children(
              h.span.children(title),
              h.span
                .class("text-muted-foreground/60 transition-transform", open ? "rotate-90" : "")
                .children(LucideIcon(h, ChevronRight, { size: 14 })),
            ),
          actions,
        ),
        open ? h.div.class("px-4 pb-4").children(children) : null,
      );
  };
  const metaRow = <C extends View.Children<PullRequestDetailPanelMessage>>(
    icon: LucideIconNode,
    label: string,
    content: C,
  ) =>
    h.div
      .class(
        "grid min-h-7 min-w-0 grid-cols-[6rem_minmax(0,1fr)] items-center gap-2 text-xs sm:min-h-6",
      )
      .children(
        h.span
          .class("flex items-center gap-1.5 text-muted-foreground")
          .children(LucideIcon(h, icon, { size: 14 }), label),
        h.span.class("min-w-0 text-foreground").children(content),
      );
  const hiddenCount =
    (activity?.comments ?? []).filter((comment) => comment.kind !== "review-comment").length -
    visibleComments.length +
    (threads.length - visibleThreads.length);

  return h.div.class("flex flex-col").children(
    h.section.class("px-4 pt-2.5 pb-1").children(
      h.div.class("space-y-2").children(
        metaRow(Users, m(msg("Reviewers")), [
          h.span.class("flex min-w-0 flex-wrap items-center gap-1.5").children(
            reviewers.length === 0
              ? h.span
                  .class("text-muted-foreground")
                  .children(m(msg("None", { $context: "no reviewers" })))
              : h.span.class("flex items-center -space-x-1").children(
                  reviewers.map((entry) => {
                    const login = entry.actor?.login ?? "ghost";
                    const named =
                      entry.actor?.name && entry.actor.name !== login
                        ? `${entry.actor.name} (@${login})`
                        : login;
                    const outcome = entry.outcome === null ? null : REVIEW_OUTCOME[entry.outcome];
                    const verdict =
                      outcome === null ? null : m(entry.stale ? outcome.staleLabel : outcome.label);
                    return h.span
                      .key(entry.key)
                      .attr("title", verdict === null ? named : `${named}: ${verdict}`)
                      .attr("aria-label", verdict === null ? named : `${named}: ${verdict}`)
                      .class(
                        "relative rounded-full hover:z-10",
                        outcome === null ? "" : entry.stale ? outcome.staleRing : outcome.ring,
                      )
                      .children(
                        ActorAvatar(h, entry.actor, 16),
                        outcome === null
                          ? null
                          : h.span
                              .attr("aria-hidden", "true")
                              .class(
                                "absolute -right-1 -bottom-1 inline-flex size-3 text-background",
                                outcome.fill,
                                entry.stale ? "opacity-50" : "",
                              )
                              .children(LucideIcon(h, outcome.icon, { size: 12 })),
                      );
                  }),
                ),
            reviewerPicker !== null ? PickerPopover(h, model, reviewerPicker, m) : null,
          ),
        ]),
        detail.labels.length > 0 || labelPicker !== null
          ? metaRow(Tag, m(msg("Labels")), [
              h.span
                .class("flex min-w-0 flex-wrap items-center gap-1")
                .children(
                  detail.labels.length === 0
                    ? h.span
                        .class("text-muted-foreground")
                        .children(m(msg("None", { $context: "no labels" })))
                    : detail.labels.map((label) =>
                        LabelChip(h, label, { size: "default", className: "max-w-48" }).key(
                          label.name,
                        ),
                      ),
                  labelPicker !== null ? PickerPopover(h, model, labelPicker, m) : null,
                ),
            ])
          : null,
        linkedThreads.length > 0
          ? metaRow(MessagesSquare, m(msg("Linked threads")), [
              h.span.class("flex min-w-0 flex-col gap-0.5").children(
                linkedThreads.map((thread) =>
                  PlainButton(h, { onPress: Msg.PressedOpenLinkedThread({ threadId: thread.id }) })
                    .key(thread.id)
                    .class("min-w-0 cursor-pointer truncate text-left hover:underline")
                    .children(thread.title || m(msg("Untitled thread"))),
                ),
              ),
            ])
          : null,
      ),
    ),
    section(
      "description",
      m(msg("Description")),
      [],
      [
        model.editingBody !== null
          ? h.div.class("flex flex-col gap-2").children(
              Textarea(h)
                .attr("rows", "10")
                .attr(
                  "aria-label",
                  m(
                    msg(
                      "{term, select, mr {Merge request} cr {Change request} other {Pull request}} description",
                      { term: "pr" },
                    ),
                  ),
                )
                .class("font-mono text-xs")
                .value(model.editingBody)
                .on("input", ({ value }) => Msg.UpdatedBodyDraft({ value })),
              h.div.class("flex justify-end gap-2").children(
                Button(h, {
                  variant: "ghost",
                  size: "sm",
                  onPress: Msg.PressedCancelBody(),
                }).children(m(msg("Cancel"))),
                Button(h, {
                  variant: "default",
                  size: "sm",
                  disabled: model.pending === "body",
                  onPress: Msg.PressedSaveBody(),
                }).children(model.pending === "body" ? m(msg("Saving...")) : m(msg("Save"))),
              ),
            )
          : h.div.class("group flex items-start gap-1").children(
              h.div.class("min-w-0 flex-1").children(
                Markdown(h, {
                  key: `pr-body:${detail.repository}#${detail.number}`,
                  markdown:
                    detail.body.trim().length > 0
                      ? detail.body
                      : m(msg("_No description provided._")),
                  theme,
                  detail,
                }),
              ),
              canEditPr
                ? Button(h, {
                    variant: "ghost-muted",
                    size: "icon-xs",
                    onPress: Msg.PressedEditBody(),
                  })
                    .attr("aria-label", m(msg("Edit description")))
                    .class("opacity-0 group-hover:opacity-100 focus-visible:opacity-100")
                    .children(LucideIcon(h, Pencil, { size: 14 }))
                : null,
            ),
        ReactionBar(h, {
          reactions: activity?.reactions,
          subject: m(msg("the description")),
          m,
          canReact: detail.capabilities.reactions === true,
          pickerOpen: model.reactionPickerFor === BODY_REACTION_SUBJECT,
          onToggle: (content, reacted) =>
            Msg.PressedToggleReaction({ subject: BODY_REACTION_SUBJECT, content, reacted }),
          onTogglePicker: Msg.ToggledReactionPicker({ subject: BODY_REACTION_SUBJECT }),
        }),
      ],
    ),
    section(
      "checks",
      m(msg("Checks", { $context: "CI checks section" })),
      [],
      [
        detail.checks.length === 0
          ? h.p.class("text-xs text-muted-foreground").children(m(msg("No checks reported.")))
          : null,
        ...detail.checks.map((check, index) => {
          const status = checkStatusPresentation(check.status);
          return h.div
            .key(`${index}:${check.name}`)
            .class("group flex items-center gap-2 rounded-md pr-1 hover:bg-accent/60")
            .children(
              PlainButton(h, {
                props: { disabled: !check.url },
                ...(check.url ? { onPress: Msg.PressedOpenExternal({ url: check.url }) } : {}),
              })
                .attr("aria-label", m(msg("Details for {check}", { check: check.name })))
                .class(
                  "flex min-w-0 flex-1 items-start gap-2 rounded-md px-2 py-2 text-left text-xs leading-5",
                  check.url ? "cursor-pointer" : "cursor-default",
                )
                .children(
                  h.span
                    .class(`mt-0.5 w-3.5 shrink-0 text-center font-mono ${status.tone}`)
                    .attr("aria-hidden", "true")
                    .children(status.glyph),
                  h.span.class("min-w-0 flex-1 wrap-anywhere").children(check.name),
                  h.span.class("shrink-0 text-muted-foreground").children(m(status.label)),
                ),
            );
        }),
      ],
    ),
    section(
      "comments",
      m(msg("Comments ({count})", { count: activity?.commentCount ?? 0 })),
      [
        h.div.class("flex shrink-0 items-center gap-1").children(
          Menu.Root(h, {
            key: "comment-filter",
            props: {
              open: model.commentFilterOpen,
              items: [
                { value: "bots", label: m(msg("Bot comments")), checked: !model.hideBots },
                {
                  value: "resolved",
                  label: m(msg("Resolved or dismissed")),
                  checked: !model.hideResolved,
                },
              ],
              side: "bottom",
              align: "end",
            },
            onEmit: Menu.events(h, {
              onOpen: () => Msg.RequestedOpenCommentFilter(),
              onClose: () => Msg.RequestedCloseCommentFilter(),
              onPick: (value) =>
                value === "bots"
                  ? Msg.ToggledHideBots()
                  : value === "resolved"
                    ? Msg.ToggledHideResolved()
                    : undefined,
            }),
            view: (menu) =>
              h.div.class("contents").children(
                Button(h, {
                  variant: "ghost-muted",
                  size: "xs",
                  element: menu.trigger({ element: h.button }),
                })
                  .attr("aria-label", m(msg("Filter comments")))
                  .children(
                    LucideIcon(h, ListFilter, { size: 12 }),
                    hiddenCount > 0
                      ? m(
                          msg("{count, plural, one {{count} hidden} other {{count} hidden}}", {
                            count: hiddenCount,
                          }),
                        )
                      : m(msg("Filter", { $context: "noun, filter menu" })),
                  ),
                Menu.Popup(h, menu).children(
                  Menu.GroupLabel(h, menu, { group: "show" }).children(
                    m(msg("Show", { $context: "which comments to show" })),
                  ),
                  Menu.CheckboxItem(h, menu, {
                    value: "bots",
                    closeOnClick: false,
                  })
                    .attr("aria-label", m(msg("Bot comments")))
                    .children(h.span.class("col-start-2").children(m(msg("Bot comments")))),
                  Menu.CheckboxItem(h, menu, {
                    value: "resolved",
                    closeOnClick: false,
                  })
                    .attr("aria-label", m(msg("Resolved or dismissed")))
                    .children(
                      h.span.class("col-start-2").children(m(msg("Resolved or dismissed"))),
                    ),
                ),
              ),
          }),
          Button(h, { variant: "ghost-muted", size: "xs", onPress: Msg.ToggledCommentOrder() })
            .attr(
              "aria-label",
              model.commentOrder === "newest"
                ? m(msg("Show oldest comments first"))
                : m(msg("Show newest comments first")),
            )
            .children(
              LucideIcon(h, ArrowDownUp, { size: 12 }),
              model.commentOrder === "newest" ? m(msg("Newest first")) : m(msg("Oldest first")),
            ),
        ),
      ],
      [
        activityError
          ? Alert(h, { variant: "error", size: "sm" }).children(
              m(msg("Comments unavailable. {detail}", { detail: activityError })),
            )
          : null,
        activity && orderedComments.length === 0 && visibleThreads.length === 0
          ? h.p
              .class("py-2 text-xs text-muted-foreground")
              .children(
                hiddenCount === 0
                  ? m(msg("No comments yet."))
                  : hiddenCount === 1
                    ? m(msg("The only comment is hidden by the filter."))
                    : m(
                        msg(
                          "{count, plural, one {All {count} comments are hidden by the filter.} other {All {count} comments are hidden by the filter.}}",
                          { count: hiddenCount },
                        ),
                      ),
              )
          : h.div.class("space-y-3").children(
              orderedComments.map((comment) => CommentCard(h, model, loaded, comment, theme, m)),
              visibleThreads.map((thread) => ThreadCard(h, model, loaded, thread, theme, m)),
            ),
        activity?.commentsTruncated
          ? h.p
              .class("text-xs text-muted-foreground")
              .children(m(msg("Older comments are only on the host.")))
          : null,
      ],
    ),
  );
}

export function TimelineTab(
  h: DetailH,
  model: PullRequestDetailPanelModel,
  loaded: PullRequestLoaded,
  theme: "dark" | "light",
  m: MFunctionType,
) {
  const { activity, activityError } = loaded;
  // apps/web's timeline shows a review conversation as one entry with its anchor and Resolve,
  // at the time its first comment was made, instead of its comments one by one.
  const threads = activity ? pullRequestConversationThreads(activity) : [];
  const threaded = new Set(threads.flatMap((thread) => thread.comments.map((entry) => entry.id)));
  const entries = [
    ...(activity?.comments ?? [])
      .filter((comment) => !threaded.has(comment.id))
      .map((comment) => ({
        key: `c:${comment.id}`,
        at: comment.createdAt,
        comment,
        commit: null,
        thread: null,
      })),
    ...threads.flatMap((thread) => {
      const first = thread.comments[0];
      return first === undefined
        ? []
        : [{ key: `t:${thread.id}`, at: first.createdAt, comment: null, commit: null, thread }];
    }),
    ...(activity?.commits ?? []).map((commit) => ({
      key: `k:${commit.oid}`,
      at: commit.committedDate,
      comment: null,
      commit,
      thread: null,
    })),
  ].toSorted((a, b) =>
    model.timelineOrder === "newest" ? b.at.localeCompare(a.at) : a.at.localeCompare(b.at),
  );

  return h.div.class("flex flex-col gap-2.5").children(
    activityError ? Alert(h, { variant: "error", size: "sm" }).children(activityError) : null,
    entries.length === 0
      ? h.p.class(`text-xs ${MUTED}`).children(m(msg("Nothing has happened here yet.")))
      : entries.map((entry) =>
          entry.commit !== null
            ? h.div
                .key(entry.key)
                .class(
                  `flex items-center gap-2 px-2 py-1 text-[11px] ${MUTED} [content-visibility:auto] [contain-intrinsic-block-size:24px]`,
                )
                .children(
                  Icons.gitCommit(h, 12),
                  h.span
                    .class("min-w-0 flex-1 truncate text-foreground")
                    .children(entry.commit.messageHeadline),
                  entry.commit.authors?.[0] ? h.span.children(entry.commit.authors[0].login) : null,
                  Button(h, {
                    variant: "ghost-muted",
                    size: "micro",
                    onPress: Msg.PressedCopy({
                      text: entry.commit.oid,
                      label: m(msg("Commit SHA")),
                    }),
                  })
                    .attr(
                      "aria-label",
                      m(msg("Copy commit {sha}", { sha: entry.commit.oid.slice(0, 7) })),
                    )
                    .class("font-mono")
                    .children(entry.commit.oid.slice(0, 7)),
                  h.span
                    .class("font-mono")
                    .children(formatRelativeTimeLabel(entry.commit.committedDate, Date.now(), m)),
                )
            : entry.thread !== null
              ? ThreadCard(h, model, loaded, entry.thread, theme, m)
              : entry.comment !== null
                ? CommentCard(h, model, loaded, entry.comment, theme, m)
                : null,
        ),
  );
}

export function Composer(
  h: DetailH,
  model: PullRequestDetailPanelModel,
  loaded: PullRequestLoaded,
  m: MFunctionType,
) {
  const { detail } = loaded;
  const actions = allowedActions(detail);
  const isOpen = detail.state === "open";
  const verdicts = detail.capabilities.review.verdicts.filter((verdict) =>
    detail.viewerPermissions.verdicts.includes(verdict),
  );
  const canReview = isOpen && verdicts.length > 0;
  const canComment = detail.capabilities.comment && detail.viewerPermissions.comment;
  if (!canComment && !canReview) return null;
  const mode =
    canReview && (model.composerMode === "review" || model.pendingComments.length > 0)
      ? "review"
      : "comment";
  const draftEmpty = model.commentDraft.trim().length === 0;
  const pending = model.pending;
  const reviewNeedsBody =
    model.reviewVerdict === "request-changes" ||
    (model.reviewVerdict === "comment" && model.pendingComments.length === 0);

  const term = { term: "pr" } as const;
  const form = h.div.class("flex flex-col").children(
    h.div.class("mb-3 flex items-center justify-between gap-2").children(
      canReview
        ? h.div.children(
            ToggleGroup.SegmentedControl(h, {
              key: "composer-mode",
              label: m(msg("Composer mode")),
              value: mode,
              options: [
                { value: "comment", label: m(msg("Comment", { $context: "noun, composer mode" })) },
                {
                  value: "review",
                  label:
                    model.pendingComments.length > 0
                      ? m(msg("Review ({count})", { count: model.pendingComments.length }))
                      : m(msg("Review")),
                },
              ],
              onChange: (value) => Msg.SelectedComposerMode({ mode: value }),
            }),
          )
        : h.span
            .class("text-sm font-semibold")
            .children(
              m(
                msg(
                  "Comment on {term, select, mr {merge request} cr {change request} other {pull request}}",
                  term,
                ),
              ),
            ),
      h.div.class("flex items-center gap-1").children(
        mode === "review" && model.pendingComments.length > 0
          ? Button(h, { variant: "ghost", size: "icon-xs", onPress: Msg.PressedDiscardPending() })
              .attr("aria-label", m(msg("Discard pending line comments")))
              .attr("title", m(msg("Discard pending line comments")))
              .children(LucideIcon(h, Trash2, { size: 14 }))
          : null,
        Button(h, { variant: "ghost", size: "icon-xs", onPress: Msg.RequestedCloseComposer() })
          .attr("aria-label", m(msg("Close composer")))
          .children(LucideIcon(h, X, { size: 14 })),
      ),
    ),
    mode === "review" && model.pendingComments.length > 0
      ? h.ul.class("mb-2 flex flex-col gap-1").children(
          model.pendingComments.map((comment) =>
            h.li
              .key(comment.id)
              .class("flex items-start gap-2 rounded-md bg-muted px-2 py-1.5 text-[11px]")
              .children(
                h.span.class(`shrink-0 font-mono ${MUTED}`).children(comment.label),
                h.span
                  .class("min-w-0 flex-1 whitespace-pre-wrap text-foreground")
                  .children(comment.draft.body),
                Button(h, {
                  variant: "ghost-destructive",
                  size: "icon-micro",
                  onPress: Msg.RemovedPendingComment({ id: comment.id }),
                })
                  .attr(
                    "aria-label",
                    m(msg("Remove pending comment on {line}", { line: comment.label })),
                  )
                  .children(Icons.x(h, 10)),
              ),
          ),
        )
      : null,
    Textarea(h, { size: "sm" })
      .attr("rows", "3")
      .attr(
        "placeholder",
        mode === "review"
          ? model.reviewVerdict === "request-changes"
            ? m(msg("Summarize your review (required to request changes)"))
            : model.reviewVerdict === "approve"
              ? m(msg("Summarize your review (optional)"))
              : m(msg("Summarize your review or add line comments"))
          : m(msg("Leave a comment")),
      )
      .attr(
        "aria-label",
        mode === "review" ? m(msg("Review summary")) : m(msg("Pull request comment")),
      )
      .value(model.commentDraft)
      .on("input", ({ value }) => Msg.UpdatedCommentDraft({ value })),
    h.div.class("mt-2 flex flex-wrap items-center justify-end gap-2").children(
      mode === "review"
        ? [
            model.pendingComments.length > 0
              ? Button(h, {
                  variant: "ghost-destructive",
                  size: "compact",
                  onPress: Msg.PressedDiscardPending(),
                })
                  .key("discard")
                  .attr("aria-label", m(msg("Discard pending line comments")))
                  .children(m(msg("Discard")))
              : null,
            NativeSelect(h, {
              label: m(msg("Review verdict")),
              size: "sm",
              value: model.reviewVerdict,
              options: verdicts.map((verdict) => ({
                value: verdict,
                label: m(VERDICT_LABEL[verdict]),
              })),
              onChange: (verdict) => Msg.SelectedReviewVerdict({ verdict }),
            })
              .key("verdict")
              .class("w-auto"),
            Button(h, {
              variant: "default",
              size: "compact",
              disabled: pending !== null || (reviewNeedsBody && draftEmpty),
              onPress: Msg.PressedSubmitReview(),
            })
              .key("submit")
              .children(pending === "review" ? m(msg("Submitting...")) : m(msg("Submit review"))),
          ]
        : [
            isOpen && actions.has("close")
              ? Button(h, {
                  variant: "destructive-outline",
                  size: "compact",
                  disabled: pending !== null,
                  onPress: Msg.PressedCommentAndAction({ action: "close" }),
                })
                  .key("close")
                  .children(
                    pending === "close"
                      ? m(msg("Closing..."))
                      : model.armed === "close"
                        ? m(msg("Confirm close?"))
                        : draftEmpty
                          ? m(msg("Close"))
                          : m(msg("Close with comment")),
                  )
              : null,
            detail.state === "closed" && actions.has("reopen")
              ? Button(h, {
                  variant: "outline",
                  size: "compact",
                  disabled: pending !== null,
                  onPress: Msg.PressedCommentAndAction({ action: "reopen" }),
                })
                  .key("reopen")
                  .children(
                    pending === "reopen"
                      ? m(msg("Reopening..."))
                      : draftEmpty
                        ? m(msg("Reopen"))
                        : m(msg("Reopen with comment")),
                  )
              : null,
            Button(h, {
              variant: "default",
              size: "compact",
              disabled: pending !== null || draftEmpty,
              onPress: Msg.PressedSubmitComment(),
            })
              .key("comment")
              .children(pending === "comment" ? m(msg("Posting...")) : m(msg("Comment"))),
          ],
    ),
  );

  const label =
    model.pendingComments.length > 0
      ? m(
          msg(
            "{count, plural, one {Review {term, select, mr {merge request} cr {change request} other {pull request}}, {count} comment pending} other {Review {term, select, mr {merge request} cr {change request} other {pull request}}, {count} comments pending}}",
            { count: model.pendingComments.length, term: "pr" },
          ),
        )
      : mode === "review" || !canComment
        ? m(
            msg(
              "Review {term, select, mr {merge request} cr {change request} other {pull request}}",
              term,
            ),
          )
        : m(
            msg(
              "Comment on {term, select, mr {merge request} cr {change request} other {pull request}}",
              term,
            ),
          );
  return Popover.Root(h, {
    key: "composer",
    props: { open: model.composerOpen, side: "top", align: "end", sideOffset: 8 },
    onEmit: Popover.events(h, {
      onOpen: () => Msg.RequestedOpenComposer(),
      onClose: () => Msg.RequestedCloseComposer(),
    }),
    view: (popover) =>
      h.span.class("inline-flex").children(
        Button(h, {
          variant: "outline",
          size: "icon",
          element: popover.trigger({ element: h.button }),
        })
          .attr("aria-label", label)
          .class("relative rounded-full shadow-md/5 backdrop-blur")
          .children(
            LucideIcon(h, MessageSquare, { size: 16 }),
            model.pendingComments.length > 0
              ? h.span
                  .attr("aria-hidden", "true")
                  .class(
                    "absolute -top-1 -right-1 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-info px-1 text-[0.625rem] font-semibold tabular-nums text-white",
                  )
                  .children(String(model.pendingComments.length))
              : null,
          ),
        Popover.Content(h, popover, {
          popupClass: "w-[min(32rem,calc(100vw-2rem))]",
          children: [form],
        }),
      ),
  });
}
