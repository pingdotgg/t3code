import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import type * as View from "effect/ui/View";
import * as Mount from "effect/ui/Mount";
import { parsePullRequestAnchor } from "@t3tools/shared/pullRequestAnchor";
import { markdownProseDirection } from "@t3tools/shared/textDirection";
import * as Html from "effect/ui/html/Html";
import {
  canEditPullRequestComment,
  isPullRequestEditValueValid,
} from "@t3tools/client-runtime/pull-request-editing";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  canReactPullRequestComment,
  canReactPullRequestDescription,
} from "@t3tools/client-runtime/pull-request-reactions";
import {
  mergeReviewerCandidates,
  pullRequestReviewerEntries,
} from "@t3tools/client-runtime/pull-request-reviewers";
import { isGitLabApprovalWithdrawal } from "@t3tools/client-runtime/pull-request-activity-filter";
import { matchingPullRequestLabels } from "@t3tools/client-runtime/pull-request-selection";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  pullRequestConversationThreads,
  type PullRequestActor,
  type PullRequestComment,
  type PullRequestActivity,
  type PullRequestConversationThread,
  type PullRequestReviewVerdict,
} from "@t3tools/contracts/pullRequest";
import { type SourceControlProviderKind } from "@t3tools/contracts/sourceControl";

import { msg, plural, part, select } from "gt-i18n";
import { asText, localeOf } from "../../i18n/messages.ts";
import { RevealLinked, summaryRevealSection } from "./pullRequestReveal.ts";
import type { Marked } from "@t3tools/client-runtime/errors";
import type { M } from "gt-i18n";
import { interleave, part as slot } from "../workflows/workflowUi.ts";

import {
  ArrowDownUp,
  Check,
  CircleCheck,
  CircleX,
  ChevronDown,
  ChevronRight,
  ListFilter,
  MessageSquare,
  MessagesSquare,
  Pencil,
  UserPlus,
  Tag,
  Trash2,
  Users,
  MessageSquarePlus,
  X,
} from "lucide";

import { PullRequestMarkdown } from "./PullRequestMarkdown.ts";
import { visibleBody } from "./pullRequestRemark.ts";
import { pullRequestCommentPreview } from "./commentPreview.ts";
import {
  type ConversationItem,
  conversationItems,
  filterConversationItems,
} from "./conversationItems.ts";
import {
  Alert,
  Badge,
  Button,
  InlineButton,
  Input,
  LinkButton,
  LucideIcon,
  Menu,
  NativeSelect,
  PlainButton,
  Popover,
  type LucideIconNode,
} from "../../ui/index.ts";
import * as Function from "effect/Function";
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
  changeRequestTerm,
  APPROVAL_NOTE,
  ReviewDecisionGlyph,
} from "./presentation.ts";
import {
  BODY_REACTION_SUBJECT,
  PullRequestDetailPanelMessage as Msg,
  type DetailH,
  type PullRequestDetailPanelMessage,
  type DetailState,
} from "./pullRequestDetailSchema.ts";
import type { PullRequestLoaded } from "./pullRequestWrites.ts";

import { workflowRunsAboutPullRequest } from "@t3tools/client-runtime/workflows";
import { WorkflowRunsAbout } from "../workflows/WorkflowRunsAbout.ts";
import type { PullRequestRefArgs } from "./pullRequestRef.ts";
import type { CodeTopLine } from "./codeViewTop.ts";
import { reviewThreadLine } from "./pullRequestReveal.ts";
import { PullRequestMarkdownTextarea } from "./PullRequestMarkdownTextarea.ts";

const VERDICT_LABEL: Record<PullRequestReviewVerdict, Marked> = {
  comment: msg({ context: "review verdict" })`Comment`,
  approve: msg({ context: "review verdict" })`Approve`,
  "request-changes": msg("Request changes"),
};

export function reviewStateLabel(state: string | null): string | null {
  switch (state?.toUpperCase()) {
    case "APPROVED":
      return asText(msg({ context: "review outcome" })`Approved`);
    case "CHANGES_REQUESTED":
      return msg("Changes requested");
    case "COMMENTED":
      return asText(msg({ context: "review state" })`Commented`);
    case "DISMISSED":
      return msg("Review dismissed");
    case "PENDING":
      return asText(msg({ context: "review state" })`Pending`);
    default:
      return null;
  }
}

export function Markdown<Msg>(
  h: Html.H<Msg>,
  input: {
    readonly key: string;
    readonly markdown: string;
    readonly theme: "dark" | "light";
    /** The pull request, so its host's `#12` and commit references link (apps/web's context). */
    readonly detail: {
      readonly provider: string;
      readonly url: string;
      readonly repository?: string | undefined;
      readonly workspaceRoot?: string | undefined;
    };
    /** Where the body's credentialed host media is minted; links without it. */
    readonly environmentId?: EnvironmentId | undefined;
    readonly m: M;
  },
) {
  return PullRequestMarkdown(h, input);
}

/**
 * apps/web's CommentLocation: a remark's file, which opens it in the Code tab where the host
 * serves a diff, and is plain text elsewhere.
 */
function FileLocation<Out>(
  h: Html.H<Out>,
  input: {
    readonly path: string;
    readonly label: string;
    readonly opens: boolean;
    /** A review thread's line, which the file opens at. */
    readonly line?: CodeTopLine | undefined;
  },
  className: string,
  m: M,
  wrap: (message: PullRequestDetailPanelMessage) => Out,
) {
  return input.opens
    ? InlineButton(h, {
        tone: "muted",
        onPress: wrap(
          Msg.PressedOpenFileInCode({
            path: input.path,
            ...(input.line === undefined ? {} : { line: input.line }),
          }),
        ),
      })
        .class(`min-w-0 shrink ${className}`)
        .attr("aria-label", m(msg`Open ${{ path: input.label }} in Code`))
        .attr("title", input.label)
        .children(h.span.class("truncate font-mono font-normal").children(input.label))
    : h.span.class(`truncate font-mono ${className}`).children(input.label);
}

export function CommentCard(
  h: DetailH,
  model: DetailState,
  loaded: PullRequestLoaded,
  comment: PullRequestComment,
  theme: "dark" | "light",
  m: M,
  /** apps/web's Timeline run: no border, and "{name} commented" over the time. */
  options: {
    readonly bare?: boolean;
    readonly collapse?: CollapseTrigger;
    /** apps/web's Summary: the location opens its file in the Code tab. */
    readonly opensFile?: boolean;
  } = {},
) {
  const { detail } = loaded;
  const bare = options.bare === true;
  const editing = model.editingCommentId === comment.id;
  const editable = canEditPullRequestComment(detail, comment);
  // apps/web's historical badge: an approval the host no longer counts.
  const state =
    comment.approvalConfirmed === false
      ? msg("Previously approved")
      : reviewStateLabel(comment.reviewState);
  const editableKind = comment.kind === "issue-comment" || comment.kind === "review-comment";
  return h.article
    .key(comment.id)
    .class(
      bare
        ? "group px-2 py-2"
        : "group rounded-lg border border-border/60 p-3 [contain-intrinsic-block-size:44px] [content-visibility:auto]",
    )
    .children(
      h.div.class("mb-2 flex items-center justify-between gap-2 text-[11px]").children(
        h.span.class("flex min-w-0 items-center gap-2").children(
          bare
            ? h.span.class("text-xs").children(
                interleave(m(msg`${{ name: slot("name") }} commented`), {
                  name: h.span
                    .class("font-medium text-foreground")
                    .children(ActorLabel(h, comment.author)),
                }).map((piece) =>
                  typeof piece === "string"
                    ? h.span.class("text-muted-foreground").children(piece)
                    : piece,
                ),
              )
            : h.span.class("font-medium text-foreground").children(ActorLabel(h, comment.author)),
          state && options.collapse === undefined
            ? Badge(h, { variant: "outline", size: "sm" }).children(m(state))
            : null,
          comment.path
            ? FileLocation(
                h,
                { path: comment.path, label: comment.path, opens: options.opensFile === true },
                MUTED,
                m,
                Function.identity,
              )
            : null,
        ),
        h.span.class("flex shrink-0 items-center gap-1").children(
          options.collapse ? FinishedTrigger(h, options.collapse, m, Function.identity) : null,
          AddToChatButton(h, model, { kind: "comment", comment }, m, Function.identity, "icon"),
          h.span
            .class(`font-mono ${MUTED}`)
            .children(
              comment.editedAt
                ? m(
                    msg`${{ time: formatRelativeTimeLabel(comment.createdAt, m, model.nowMs) }} (edited)`,
                  )
                : formatRelativeTimeLabel(comment.createdAt, m, model.nowMs),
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
                onPress: Msg.PressedCopy({ text: comment.url, label: m(msg("Copied")) }),
              })
                .attr("aria-label", m(msg("Copy link")))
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
            PullRequestMarkdownTextarea(h, {
              key: `edit-comment:${comment.id}`,
              props: {
                id: `pr-edit-comment-${comment.id}`,
                value: model.editingCommentBody,
                scope: model.completionScope ?? null,
                label: m(msg("Edit comment")),
                rows: 4,
                size: "sm",
                cancellable: true,
              },
              onEmit: (event) =>
                event._tag === "ChangedValue"
                  ? Msg.UpdatedEditCommentBody({ value: event.value })
                  : event._tag === "PressedCancel"
                    ? model.pending === "edit-comment"
                      ? undefined
                      : Msg.PressedCancelEditComment()
                    : model.pending !== "edit-comment" && comment.kind !== "review"
                      ? Msg.PressedSaveComment({ kind: comment.kind })
                      : undefined,
            }),
            h.div.class("flex justify-end gap-2").children(
              Button(h, {
                variant: "outline",
                size: "compact",
                onPress: Msg.PressedCancelEditComment(),
              }).children(m(msg("Cancel"))),
              Button(h, {
                variant: "default",
                size: "compact",
                disabled:
                  model.pending === "edit-comment" ||
                  !isPullRequestEditValueValid("comment", model.editingCommentBody),
                onPress: Msg.PressedSaveComment({ kind: comment.kind }),
              }).children(m(msg("Save"))),
            ),
          )
        : comment.body.trim().length > 0
          ? Markdown(h, {
              key: `pr-c:${comment.id}`,
              markdown: comment.body,
              theme,
              detail,
              environmentId: model.environmentId,
              m,
            })
          : h.p.class(`text-[11px] ${MUTED}`).children(m(msg("No summary."))),
      ReactionBar(h, {
        reactions: comment.reactions,
        m,
        canReact: canReactPullRequestComment(detail, comment),
        pickerOpen: model.reactionPickerFor === comment.id,
        onToggle: (content, reacted) =>
          Msg.PressedToggleReaction({ subject: comment.id, content, reacted }),
        onTogglePicker: Msg.ToggledReactionPicker({ subject: comment.id }),
      }),
    );
}

/**
 * apps/web's Add to chat on a remark, beside a composer only: a comment with no words to talk
 * about has none.
 */
export function AddToChatButton<Out>(
  h: Html.H<Out>,
  model: { readonly besideComposer?: boolean | undefined },
  subject:
    | { readonly kind: "comment"; readonly comment: { readonly id: string; readonly body: string } }
    | {
        readonly kind: "thread";
        readonly thread: {
          readonly id: string;
          readonly path: string | null;
          readonly comments: ReadonlyArray<{ readonly id: string; readonly body: string }>;
        };
      },
  m: M,
  wrap: (message: PullRequestDetailPanelMessage) => Out,
  style: "icon" | "label",
) {
  if (model.besideComposer !== true) return null;
  const message = remarkChatMessage(subject);
  if (message === null) return null;
  const label = m(msg("Add to chat"));
  return style === "icon"
    ? Button(h, { variant: "ghost-muted", size: "icon-micro", onPress: wrap(message) })
        .attr("aria-label", label)
        .attr("title", label)
        .children(LucideIcon(h, MessageSquarePlus, { size: 10 }))
    : Button(h, { variant: "ghost-muted", size: "micro", onPress: wrap(message) }).children(
        LucideIcon(h, MessageSquarePlus, { size: 12 }),
        label,
      );
}

/** An overview thread has no line to attach, so it goes as its opening remark, as apps/web's. */
function remarkChatMessage(
  subject: Parameters<typeof AddToChatButton>[2],
): PullRequestDetailPanelMessage | null {
  if (subject.kind === "comment") {
    return visibleBody(subject.comment.body) === null
      ? null
      : Msg.PressedAddToChat({ kind: "comment", id: subject.comment.id });
  }
  const { thread } = subject;
  if (!thread.comments.some((comment) => visibleBody(comment.body) !== null)) return null;
  if (thread.path !== null) return Msg.PressedAddToChat({ kind: "thread", id: thread.id });
  const root = thread.comments[0];
  return root === undefined || visibleBody(root.body) === null
    ? null
    : Msg.PressedAddToChat({ kind: "comment", id: root.id });
}

/** The status button of a resolved or dismissed item, by its collapse key. */
export const FinishedStatusRef = Html.ref("PullRequestFinishedStatus", "button");

/** A resolved or dismissed item's status, which opens and closes its card, as apps/web's. */
interface CollapseTrigger {
  readonly key: string;
  readonly label: string;
  readonly open: boolean;
}

function finishedCollapse(
  item: ConversationItem,
  provider: SourceControlProviderKind,
  m: M,
): CollapseTrigger | undefined {
  const comment = item.kind === "comment" ? item.comment : item.root;
  const resolved = item.kind === "thread" && item.thread.isResolved;
  // A GitLab withdrawal is news: collapsing it leaves the earlier approval looking current.
  if (
    !resolved &&
    (comment.reviewState?.trim().toUpperCase() !== "DISMISSED" ||
      isGitLabApprovalWithdrawal(comment, provider))
  ) {
    return undefined;
  }
  return {
    key: `finished:${item.kind}:${item.id}`,
    label: resolved
      ? m(msg({ context: "review thread state" })`Resolved`)
      : m(msg("Review dismissed")),
    open: true,
  };
}

function FinishedTrigger<Out>(
  h: Html.H<Out>,
  collapse: CollapseTrigger,
  m: M,
  wrap: (message: PullRequestDetailPanelMessage) => Out,
) {
  return PlainButton(h, { onPress: wrap(Msg.ToggledTimelineGroup({ key: collapse.key })) })
    .ref(FinishedStatusRef.at(collapse.key))
    .attr("aria-expanded", collapse.open ? "true" : "false")
    .class(
      "flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground",
    )
    .children(
      collapse.label,
      h.span
        .class("transition-transform", collapse.open ? "rotate-180" : "")
        .attr("aria-hidden", "true")
        .children(LucideIcon(h, ChevronDown, { size: 14 })),
    );
}

/**
 * apps/web's CollapsedComment: a resolved or dismissed item as one line of its text, which opens
 * into the full card.
 */
function FinishedCard(
  h: DetailH,
  model: DetailState,
  loaded: PullRequestLoaded,
  item: ConversationItem,
  collapse: CollapseTrigger,
  m: M,
) {
  const { detail } = loaded;
  const comment = item.kind === "comment" ? item.comment : item.root;
  const replyCount =
    item.kind === "thread" ? Math.max(item.replies.length, (item.thread.commentCount ?? 0) - 1) : 0;
  const path = item.kind === "thread" ? item.thread.path : comment.path;
  const line = item.kind === "thread" ? item.thread.line : null;
  const body = comment.body.trim();
  return h.article
    .key(collapse.key)
    .class(
      "group rounded-lg border border-border/60 p-3 [contain-intrinsic-block-size:44px] [content-visibility:auto]",
    )
    .children(
      h.div.class("flex flex-wrap items-baseline gap-2").children(
        h.span
          .class("flex min-w-0 items-center gap-1.5 self-center text-xs")
          .children(
            ActorAvatar(h, comment.author, 16),
            h.span.class("font-medium text-foreground").children(ActorLabel(h, comment.author)),
            h.span
              .class(`font-mono text-[11px] ${MUTED}`)
              .children(formatRelativeTimeLabel(comment.createdAt, m, model.nowMs)),
          ),
        replyCount > 0
          ? h.span
              .class("shrink-0 py-1 text-xs text-muted-foreground")
              .children(
                m(
                  msg`${plural({ count: replyCount }, { one: part`${{ count: replyCount }} reply`, other: part`${{ count: replyCount }} replies` })}`,
                ),
              )
          : null,
        FinishedTrigger(h, { ...collapse, open: false }, m, Function.identity),
        item.kind === "comment"
          ? AddToChatButton(h, model, { kind: "comment", comment }, m, Function.identity, "icon")
          : AddToChatButton(
              h,
              model,
              { kind: "thread", thread: item.thread },
              m,
              Function.identity,
              "icon",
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
      ),
      path === null
        ? null
        : h.p.class("mt-1 flex min-w-0 text-[11px]").children(
            FileLocation(
              h,
              {
                path,
                label: line === null ? path : `${path}:${line}`,
                opens: detail.capabilities.diff,
                line: item.kind === "thread" ? reviewThreadLine(item.thread) : undefined,
              },
              MUTED,
              m,
              Function.identity,
            ),
          ),
      body.length > 0
        ? PlainButton(h, { onPress: Msg.PressedFinishedPreview({ key: collapse.key }) })
            .attr("dir", markdownProseDirection(body))
            .class(
              "mt-2 block w-full cursor-pointer truncate text-start text-xs text-muted-foreground hover:text-foreground",
            )
            .children(pullRequestCommentPreview(body, detail.provider))
        : null,
    );
}

const moreReplies = (count: number, m: M) =>
  m(
    msg`${plural({ count }, { one: part`${{ formatted: count.toLocaleString(localeOf(m)) }} more reply`, other: part`${{ formatted: count.toLocaleString(localeOf(m)) }} more replies` })}`,
  );

/** What a conversation card reads of the panel's state. */
export type ThreadCardState = Pick<
  DetailState,
  | "replyThreadId"
  | "replyDraft"
  | "pending"
  | "replies"
  | "editingCommentId"
  | "editingCommentBody"
  | "reactionPickerFor"
  | "nowMs"
> &
  Partial<Pick<DetailState, "environmentId" | "completionScope">> & {
    readonly besideComposer?: boolean | undefined;
  };

/**
 * A review conversation: its comments, Resolve, more replies and a reply form. Generic in its
 * messages, so the Code tab draws it under a diff line and forwards what it sends to the panel.
 */
export function ThreadCard<Out>(
  h: Html.H<Out>,
  model: ThreadCardState,
  detail: PullRequestLoaded["detail"],
  thread: Pick<
    PullRequestConversationThread,
    | "id"
    | "path"
    | "line"
    | "isOutdated"
    | "isResolved"
    | "canResolve"
    | "comments"
    | "commentCount"
    | "nextCommentsCursor"
  >,
  theme: "dark" | "light",
  m: M,
  wrap: (message: PullRequestDetailPanelMessage) => Out,
  collapse?: CollapseTrigger,
  /** apps/web's Summary: the location opens its file in the Code tab. */
  opensFile = false,
) {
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
    .attr("data-slot", "review-thread")
    .class(
      "group rounded-lg border border-border/60 p-3",
      thread.isResolved && collapse === undefined ? "opacity-70" : "",
    )
    .children(
      h.div.class(`mb-2 flex items-center justify-between gap-2 text-[11px] ${MUTED}`).children(
        thread.path === null
          ? h.span.class("truncate font-mono").children(m(msg("Conversation")))
          : FileLocation(
              h,
              {
                path: thread.path,
                label: `${thread.path}${thread.line === null ? "" : `:${thread.line}`}`,
                opens: opensFile,
                // Only a review thread, not an overview one, sits on a side of the diff.
                line:
                  "side" in thread
                    ? reviewThreadLine({
                        ...thread,
                        side: thread.side === "left" ? "left" : "right",
                      })
                    : undefined,
              },
              "",
              m,
              wrap,
            ),
        h.span.class("flex shrink-0 items-center gap-1.5").children(
          thread.isOutdated
            ? Badge(h, { variant: "outline", size: "sm" }).children(
                m(msg({ context: "review thread state" })`Outdated`),
              )
            : null,
          collapse
            ? FinishedTrigger(h, collapse, m, wrap)
            : thread.isResolved
              ? Badge(h, { variant: "success", size: "sm" }).children(
                  m(msg({ context: "review thread state" })`Resolved`),
                )
              : null,
          AddToChatButton(h, model, { kind: "thread", thread }, m, wrap, "label"),
          canResolve
            ? Button(h, {
                variant: "ghost-muted",
                size: "micro",
                disabled: model.pending === `resolve:${thread.id}`,
                onPress: wrap(
                  Msg.PressedResolveThread({
                    threadId: thread.id,
                    resolved: !thread.isResolved,
                  }),
                ),
              }).children(thread.isResolved ? m(msg("Unresolve")) : m(msg("Resolve")))
            : null,
        ),
      ),
      h.div.class("flex flex-col gap-3").children(
        comments.map((comment) =>
          h.div
            .key(comment.id)
            .attr("data-thread-comment", comment.id)
            .class("flex gap-2")
            .children(
              ActorAvatar(h, comment.author, 18),
              h.div.class("min-w-0 flex-1").children(
                h.div.class("mb-1 flex items-center gap-2 text-[11px]").children(
                  h.span
                    .class("font-medium text-foreground")
                    .children(comment.author?.login ?? "ghost"),
                  h.span
                    .class(`font-mono ${MUTED}`)
                    .children(formatRelativeTimeLabel(comment.createdAt, m, model.nowMs)),
                  // apps/web edits a reply in place, as a top-level comment.
                  canEditPullRequestComment(detail, { ...comment, kind: "review-comment" }) &&
                    model.editingCommentId !== comment.id
                    ? Button(h, {
                        variant: "ghost-muted",
                        size: "icon-micro",
                        onPress: wrap(
                          Msg.PressedEditComment({ commentId: comment.id, body: comment.body }),
                        ),
                      })
                        .class("ms-auto")
                        .attr("aria-label", m(msg("Edit comment")))
                        .children(Icons.pencil(h, 10))
                    : null,
                ),
                model.editingCommentId === comment.id
                  ? h.div.class("flex flex-col gap-2").children(
                      PullRequestMarkdownTextarea(h, {
                        key: `edit-comment:${comment.id}`,
                        props: {
                          id: `pr-edit-comment-${comment.id}`,
                          value: model.editingCommentBody,
                          scope: model.completionScope ?? null,
                          label: m(msg("Edit comment")),
                          rows: 4,
                          size: "sm",
                          cancellable: true,
                        },
                        onEmit: (event) =>
                          event._tag === "ChangedValue"
                            ? wrap(Msg.UpdatedEditCommentBody({ value: event.value }))
                            : event._tag === "PressedCancel"
                              ? model.pending === "edit-comment"
                                ? undefined
                                : wrap(Msg.PressedCancelEditComment())
                              : model.pending !== "edit-comment"
                                ? wrap(Msg.PressedSaveComment({ kind: "review-comment" }))
                                : undefined,
                      }),
                      h.div.class("flex justify-end gap-2").children(
                        Button(h, {
                          variant: "outline",
                          size: "compact",
                          onPress: wrap(Msg.PressedCancelEditComment()),
                        }).children(m(msg("Cancel"))),
                        Button(h, {
                          variant: "default",
                          size: "compact",
                          disabled:
                            model.pending === "edit-comment" ||
                            !isPullRequestEditValueValid("comment", model.editingCommentBody),
                          onPress: wrap(Msg.PressedSaveComment({ kind: "review-comment" })),
                        }).children(m(msg("Save"))),
                      ),
                    )
                  : Markdown(h, {
                      key: `pr-tc:${comment.id}`,
                      markdown: comment.body,
                      theme,
                      detail,
                      environmentId: model.environmentId,
                      m,
                    }),
                ReactionBar(h, {
                  reactions: comment.reactions,
                  m,
                  canReact: canReactPullRequestComment(detail, { kind: "review-comment" }),
                  pickerOpen: model.reactionPickerFor === comment.id,
                  onToggle: (content, reacted) =>
                    wrap(Msg.PressedToggleReaction({ subject: comment.id, content, reacted })),
                  onTogglePicker: wrap(Msg.ToggledReactionPicker({ subject: comment.id })),
                }),
              ),
            ),
        ),
        cursor !== null
          ? Button(h, {
              variant: "ghost-muted",
              size: "micro",
              disabled: extra?.loading === true,
              onPress: wrap(Msg.PressedLoadMoreReplies({ threadId: thread.id, cursor })),
            })
              .class("self-start")
              .children(
                extra?.loading === true
                  ? m(msg("Loading..."))
                  : hidden > 0
                    ? moreReplies(hidden, m)
                    : m(msg("More replies")),
              )
          : hidden > 0
            ? h.p.class(`text-[11px] ${MUTED}`).children(moreReplies(hidden, m))
            : null,
        extra?.error ? h.p.class("text-[11px] text-destructive").children(extra.error) : null,
      ),
      detail.capabilities.review.reply && detail.viewerPermissions.comment
        ? replying
          ? h.div.class("mt-3 flex flex-col gap-2").children(
              PullRequestMarkdownTextarea(h, {
                key: `reply:${thread.id}`,
                props: {
                  id: `pr-reply-${thread.id}`,
                  value: model.replyDraft,
                  scope: model.completionScope ?? null,
                  label: m(msg("Reply to this conversation")),
                  placeholder: m(msg({ context: "noun, placeholder" })`Reply`),
                  rows: 3,
                  size: "sm",
                  cancellable: true,
                },
                onEmit: (event) =>
                  event._tag === "ChangedValue"
                    ? wrap(Msg.UpdatedReplyDraft({ value: event.value }))
                    : event._tag === "PressedCancel"
                      ? wrap(Msg.PressedCancelReply())
                      : model.pending !== "reply" && model.replyDraft.trim().length > 0
                        ? wrap(Msg.PressedSendReply())
                        : undefined,
              }),
              h.div.class("flex justify-end gap-2").children(
                Button(h, {
                  variant: "outline",
                  size: "compact",
                  onPress: wrap(Msg.PressedCancelReply()),
                }).children(m(msg("Cancel"))),
                Button(h, {
                  variant: "default",
                  size: "compact",
                  disabled: model.pending === "reply" || model.replyDraft.trim().length === 0,
                  onPress: wrap(Msg.PressedSendReply()),
                }).children(
                  model.pending === "reply"
                    ? m(msg("Posting..."))
                    : m(msg({ context: "verb, button" })`Reply`),
                ),
              ),
            )
          : Button(h, {
              variant: "ghost-muted",
              size: "micro",
              onPress: wrap(Msg.PressedReply({ threadId: thread.id })),
            })
              .class("mt-2")
              .children(m(msg({ context: "verb, button" })`Reply`))
        : null,
    );
}

/** apps/web's PullRequestCandidatePicker: an icon trigger with a searchable list in a popover. */
function PickerPopover(h: DetailH, model: DetailState, kind: "labels" | "reviewers", m: M) {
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
      ? matchingPullRequestLabels(model.labelCandidates ?? [], model.pickerQuery).map((entry) =>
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
                .style(entry.color ? { backgroundColor: `#${entry.color.replace(/^#/, "")}` } : {}),
              h.span
                .class("min-w-0 flex-1 truncate")
                .children(
                  entry.name,
                  entry.description
                    ? h.span.class("text-muted-foreground").children(` · ${entry.description}`)
                    : null,
                ),
              check(entry.isApplied, m(msg({ context: "label is applied" })`Applied`)),
            ),
        )
      : mergeReviewerCandidates(model.reviewerCandidates ?? [], [], model.pickerQuery).map(
          (entry) =>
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
    props: { open: model.picker === kind, side: "bottom", align: "start", modal: true },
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
    label: msg({ context: "review outcome" })`Approved`,
    staleLabel: msg({
      context: "tooltip: this approval was given before the latest commits were pushed",
    })`Approved earlier changes`,
    icon: CircleCheck,
    ring: "ring-2 ring-emerald-500 dark:ring-emerald-400",
    staleRing:
      "ring-2 ring-[color-mix(in_srgb,var(--color-emerald-500)_35%,var(--background))] dark:ring-[color-mix(in_srgb,var(--color-emerald-400)_35%,var(--background))]",
    fill: "fill-emerald-500 dark:fill-emerald-400",
  },
  "changes-requested": {
    label: msg("Changes requested"),
    staleLabel: msg({
      context:
        "tooltip: the reviewer requested changes on an older version, before the latest commits",
    })`Changes requested earlier changes`,
    icon: CircleX,
    ring: "ring-2 ring-destructive",
    staleRing: "ring-2 ring-[color-mix(in_srgb,var(--destructive)_35%,var(--background))]",
    fill: "fill-destructive",
  },
} as const;

type ReviewOutcome = keyof typeof REVIEW_OUTCOME;

export type ReviewOutcomeOrDismissed = ReviewOutcome | "dismissed";

/** apps/web's pullRequestReviewOutcomeToneClassName. */
export const REVIEW_OUTCOME_TONE: Record<ReviewOutcomeOrDismissed, string> = {
  approved: "text-emerald-600 dark:text-emerald-300/90",
  "changes-requested": "text-destructive",
  dismissed: "text-muted-foreground/70",
};

export const reviewOutcomeOf = (state: string | null): ReviewOutcomeOrDismissed | null => {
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

/**
 * apps/web's latestPullRequestReviewOutcomes over client-runtime's reviewer entries: each
 * reviewer's current verdict by lowercased login, stale once a newer commit landed. A host's
 * current approvers (GitLab's) count even where the verdict history is cut short.
 */
export function latestReviewOutcomes(
  activity: Pick<PullRequestActivity, "comments" | "commits" | "currentApprovers">,
) {
  const latest = new Map<
    string,
    {
      actor: PullRequestActor | null;
      outcome: Exclude<ReviewOutcomeOrDismissed, "dismissed">;
      stale: boolean;
    }
  >();
  for (const review of pullRequestReviewerEntries(activity)) {
    const outcome = reviewOutcomeOf(review.reviewState);
    if (outcome === null || outcome === "dismissed") continue;
    latest.set((review.author?.login ?? `ghost:${review.id}`).toLowerCase(), {
      actor: review.author,
      outcome,
      stale: review.outdated,
    });
  }
  return latest;
}

/** apps/web's latestPullRequestReviewOutcomes merged into the requested reviewers. */
function reviewerEntries(
  requested: ReadonlyArray<PullRequestActor>,
  activity: Pick<PullRequestActivity, "comments" | "commits" | "currentApprovers"> | null,
) {
  const latest = latestReviewOutcomes(activity ?? { comments: [], commits: [] });
  const verdict = (login: string) => {
    const entry = latest.get(login.toLowerCase());
    return entry === undefined
      ? { outcome: null, stale: false }
      : { outcome: entry.outcome, stale: entry.stale };
  };
  const named = new Set(requested.map((actor) => actor.login.toLowerCase()));
  return [
    ...requested.map((actor) => ({ key: actor.login, actor, ...verdict(actor.login) })),
    ...[...latest.entries()]
      .filter(([login]) => !named.has(login))
      .map(([login, entry]) => ({ key: login, actor: entry.actor, ...verdict(login) })),
  ];
}

export function SummaryTab(
  h: DetailH,
  model: DetailState,
  loaded: PullRequestLoaded,
  theme: "dark" | "light",
  m: M,
  reference: PullRequestRefArgs,
) {
  const { detail, activity, activityError, linkedThreads } = loaded;
  const activityPending = activity === null && activityError === null;
  const term = changeRequestTerm(detail.provider);
  const threads = activity ? pullRequestConversationThreads(activity) : [];
  const canEditPr =
    detail.capabilities.edit?.changeRequest === true &&
    detail.viewerPermissions.editChangeRequest !== false;
  const reviewerPicker =
    detail.capabilities.reviewers.request && detail.viewerPermissions.requestReviewers
      ? ("reviewers" as const)
      : null;
  // apps/web's reviewer row: requested reviewers, then whoever left a verdict since, newest wins.
  const reviewers = reviewerEntries(activity?.reviewers ?? detail.reviewers, activity);
  const labelPicker =
    detail.capabilities.labels === true && detail.viewerPermissions.labels !== false
      ? ("labels" as const)
      : null;
  // apps/web's Summary: comments and conversations in one list by time, filtered together.
  const items = conversationItems(activity?.comments ?? [], threads);
  const visibleItems = filterConversationItems(
    items,
    { bots: !model.hideBots, resolved: !model.hideResolved },
    detail.provider,
  );
  const orderedItems = model.commentOrder === "newest" ? visibleItems.toReversed() : visibleItems;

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
    const sectionNode = h.section.key(`section:${id}`).attr("aria-label", title);
    return (
      reveal !== null && reveal.section === id
        ? sectionNode
            .class("scroll-mt-1")
            .onMount(
              RevealLinked({ seq: reveal.seq, heading: reveal.heading }).pipe(
                Mount.map(() => Msg.RevealedLink({ seq: reveal.seq, group: null })),
              ),
            )
        : sectionNode
    ).children(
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
  // apps/web's revealSummary: a link to the checks, the description or a heading in it.
  const link = model.revealLink;
  const revealSection = link === null || link.shown ? null : summaryRevealSection(link.url);
  const linkAnchor = link === null ? null : parsePullRequestAnchor(link.url);
  const reveal =
    link === null || revealSection === null
      ? null
      : {
          seq: link.seq,
          section: revealSection,
          heading: linkAnchor?.kind === "summary" ? linkAnchor.anchor : null,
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
  const hiddenCount = items.length - visibleItems.length;

  return h.div.class("flex flex-col").children(
    h.section.class("px-4 pt-2.5 pb-1").children(
      h.div.class("space-y-2").children(
        metaRow(Users, m(msg("Reviewers")), [
          h.span.class("flex min-w-0 flex-wrap items-center gap-1.5").children(
            // apps/web: GitHub's own review decision, which counts only approvals that count.
            reviewers.length === 0 && !detail.reviewDecision
              ? h.span
                  .class("text-muted-foreground")
                  .children(activityPending ? "…" : m(msg({ context: "no reviewers" })`None`))
              : reviewers.length > 0 &&
                  h.span.class("flex items-center -space-x-1").children(
                    reviewers.map((entry) => {
                      const login = entry.actor?.login ?? "ghost";
                      const named =
                        entry.actor?.name && entry.actor.name !== login
                          ? `${entry.actor.name} (@${login})`
                          : login;
                      const outcome = entry.outcome === null ? null : REVIEW_OUTCOME[entry.outcome];
                      const verdict =
                        outcome === null
                          ? null
                          : m(entry.stale ? outcome.staleLabel : outcome.label);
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
            detail.reviewDecision ? ReviewDecisionGlyph(h, detail.reviewDecision, m, true) : null,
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
                        .children(m(msg({ context: "no labels" })`None`))
                    : detail.labels.map((label) =>
                        LabelChip(h, label, { size: "default", wide: true }).key(label.name),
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
      WorkflowRunsAbout(h, {
        key: `workflow-runs:${detail.url}`,
        props: {
          item: workflowRunsAboutPullRequest(reference, detail.url),
        },
      }),
    ),
    section(
      "description",
      m(msg("Description")),
      [],
      [
        model.editingBody !== null
          ? h.div.class("flex flex-col gap-2").children(
              PullRequestMarkdownTextarea(h, {
                key: "edit-body",
                props: {
                  id: `pr-edit-body-${detail.repository}-${detail.number}`,
                  value: model.editingBody,
                  scope: model.completionScope ?? null,
                  label: m(
                    msg`${select({ term }, { mr: "Merge request", cr: "Change request", other: "Pull request" })} description`,
                  ),
                  rows: 10,
                  monospace: true,
                  cancellable: true,
                },
                onEmit: (event) =>
                  event._tag === "ChangedValue"
                    ? Msg.UpdatedBodyDraft({ value: event.value })
                    : event._tag === "PressedCancel" && model.pending !== "body"
                      ? Msg.PressedCancelBody()
                      : undefined,
              }),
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
                  environmentId: model.environmentId,
                  m,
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
          m,
          canReact: canReactPullRequestDescription(detail),
          pickerOpen: model.reactionPickerFor === BODY_REACTION_SUBJECT,
          onToggle: (content, reacted) =>
            Msg.PressedToggleReaction({ subject: BODY_REACTION_SUBJECT, content, reacted }),
          onTogglePicker: Msg.ToggledReactionPicker({ subject: BODY_REACTION_SUBJECT }),
        }),
      ],
    ),
    section(
      "checks",
      m(msg({ context: "CI checks section" })`Checks`),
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
                .attr("aria-label", m(msg`Details for ${{ check: check.name }}`))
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
      m(
        msg`Comments (${{ count: activityPending ? "…" : (activity?.commentCount ?? 0).toLocaleString(localeOf(m)) }})`,
      ),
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
                          msg`${plural({ count: hiddenCount }, { one: part`${{ count: hiddenCount }} hidden`, other: part`${{ count: hiddenCount }} hidden` })}`,
                        )
                      : m(msg({ context: "noun, filter menu" })`Filter`),
                  ),
                Menu.Popup(h, menu).children(
                  Menu.GroupLabel(h, menu, { group: "show" }).children(
                    m(msg({ context: "which comments to show" })`Show`),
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
              m(msg`Comments unavailable. ${{ detail: activityError }}`),
            )
          : null,
        activity && orderedItems.length === 0
          ? h.p
              .class("py-2 text-xs text-muted-foreground")
              .children(
                hiddenCount === 0
                  ? m(msg("No comments yet."))
                  : hiddenCount === 1
                    ? m(msg("The only comment is hidden by the filter."))
                    : m(
                        msg`${plural({ count: hiddenCount }, { one: part`All ${{ count: hiddenCount }} comments are hidden by the filter.`, other: part`All ${{ count: hiddenCount }} comments are hidden by the filter.` })}`,
                      ),
              )
          : h.div.class("space-y-3").children(
              orderedItems.map((item) => {
                const collapse = finishedCollapse(item, detail.provider, m);
                if (collapse !== undefined && !model.openTimelineGroups.includes(collapse.key)) {
                  return FinishedCard(h, model, loaded, item, collapse, m);
                }
                return item.kind === "comment"
                  ? CommentCard(h, model, loaded, item.comment, theme, m, {
                      ...(collapse ? { collapse } : {}),
                      opensFile: detail.capabilities.diff,
                    })
                  : ThreadCard(
                      h,
                      model,
                      loaded.detail,
                      item.thread,
                      theme,
                      m,
                      Function.identity,
                      collapse,
                      detail.capabilities.diff,
                    );
              }),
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

export function Composer(h: DetailH, model: DetailState, loaded: PullRequestLoaded, m: M) {
  const { detail } = loaded;
  const actions = allowedActions(detail);
  const isOpen = detail.state === "open";
  const verdicts = detail.capabilities.review.verdicts.filter((verdict) =>
    detail.viewerPermissions.verdicts.includes(verdict),
  );
  const canReview = verdicts.length > 0;
  const canComment = detail.capabilities.comment && detail.viewerPermissions.comment;
  if (!canComment && !canReview) return null;
  const mode =
    canReview && (model.composerMode === "review" || model.pendingComments.length > 0)
      ? "review"
      : "comment";
  // apps/web's comment form and review form each keep their own text.
  const draftText = mode === "review" ? model.reviewSummary : model.commentDraft;
  const draftEmpty = draftText.trim().length === 0;
  const pending = model.pending;
  // apps/web's canSubmit: a host such as Forgejo needs a summary to request changes; otherwise an
  // approval, a summary or a line comment is enough.
  const summaryRequired = sourceControlClients
    .get(detail.provider)
    .reviewSummaryRequired("request-changes");
  const reviewNeedsBody =
    model.reviewVerdict === "request-changes"
      ? summaryRequired
      : model.reviewVerdict !== "approve" && model.pendingComments.length === 0;

  const term = changeRequestTerm(loaded.detail.provider);
  const form = h.div.class("flex flex-col").children(
    h.div.class("mb-3 flex items-center justify-between gap-2").children(
      canReview
        ? h.div.children(
            ToggleGroup.SegmentedControl(h, {
              key: "composer-mode",
              label: m(msg("Composer mode")),
              value: mode,
              options: [
                { value: "comment", label: m(msg({ context: "noun, composer mode" })`Comment`) },
                {
                  value: "review",
                  label:
                    model.pendingComments.length > 0
                      ? m(msg`Review (${{ count: model.pendingComments.length }})`)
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
                msg`Comment on ${select({ term }, { mr: "merge request", cr: "change request", other: "pull request" })}`,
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
                  .attr("dir", markdownProseDirection(comment.draft.body))
                  .class("min-w-0 flex-1 whitespace-pre-wrap text-foreground")
                  .children(comment.draft.body),
                Button(h, {
                  variant: "ghost-destructive",
                  size: "icon-micro",
                  onPress: Msg.RemovedPendingComment({ id: comment.id }),
                })
                  .attr("aria-label", m(msg`Remove pending comment on ${{ line: comment.label }}`))
                  .children(Icons.x(h, 10)),
              ),
          ),
        )
      : null,
    PullRequestMarkdownTextarea(h, {
      key: "composer",
      props: {
        id: `pr-composer-${detail.repository}-${detail.number}`,
        value: draftText,
        scope: model.completionScope ?? null,
        label: mode === "review" ? m(msg("Review summary")) : m(msg("Pull request comment")),
        placeholder:
          mode === "review"
            ? model.reviewVerdict === "request-changes"
              ? m(msg("Summarize your review (required to request changes)"))
              : model.reviewVerdict === "approve"
                ? m(msg("Summarize your review (optional)"))
                : m(msg("Summarize your review or add line comments"))
            : m(msg("Leave a comment")),
        rows: 3,
        size: "sm",
      },
      onEmit: (event) =>
        event._tag === "ChangedValue"
          ? mode === "review"
            ? Msg.UpdatedReviewSummary({ value: event.value })
            : Msg.UpdatedCommentDraft({ value: event.value })
          : pending !== null
            ? undefined
            : mode === "review"
              ? reviewNeedsBody && draftEmpty
                ? undefined
                : Msg.PressedSubmitReview()
              : draftEmpty
                ? undefined
                : Msg.PressedSubmitComment(),
    }),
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
              width: "w-auto",
              onChange: (verdict) => Msg.SelectedReviewVerdict({ verdict }),
            }).key("verdict"),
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
                  disabled: pending !== null || draftEmpty,
                  onPress: Msg.PressedCommentAndAction({ action: "close" }),
                })
                  .key("close")
                  .children(
                    pending === "close"
                      ? m(msg("Closing..."))
                      : model.armed === "close"
                        ? m(msg("Confirm close?"))
                        : m(msg("Close with comment")),
                  )
              : null,
            detail.state === "closed" && actions.has("reopen")
              ? Button(h, {
                  variant: "outline",
                  size: "compact",
                  disabled: pending !== null || draftEmpty,
                  onPress: Msg.PressedCommentAndAction({ action: "reopen" }),
                })
                  .key("reopen")
                  .children(
                    pending === "reopen" ? m(msg("Reopening...")) : m(msg("Reopen with comment")),
                  )
              : null,
            Button(h, {
              variant: "default",
              size: "compact",
              disabled: pending !== null || draftEmpty,
              onPress: Msg.PressedSubmitComment(),
            })
              .key("comment")
              .children(
                pending === "comment"
                  ? m(msg("Posting..."))
                  : m(msg({ context: "verb, submit button" })`Comment`),
              ),
          ],
    ),
    mode === "review" &&
      model.reviewVerdict === "approve" &&
      detail.viewerPermissions.approvalAdvisory === true &&
      h.p.class("mt-2 text-xs text-muted-foreground").children(m(APPROVAL_NOTE)),
  );

  const label =
    model.pendingComments.length > 0
      ? m(
          msg`${plural({ count: model.pendingComments.length }, { one: part`Review ${select({ term }, { mr: "merge request", cr: "change request", other: "pull request" })}, ${{ count: model.pendingComments.length }} comment pending`, other: part`Review ${select({ term }, { mr: "merge request", cr: "change request", other: "pull request" })}, ${{ count: model.pendingComments.length }} comments pending` })}`,
        )
      : mode === "review" || !canComment
        ? m(
            msg`Review ${select({ term }, { mr: "merge request", cr: "change request", other: "pull request" })}`,
          )
        : m(
            msg`Comment on ${select({ term }, { mr: "merge request", cr: "change request", other: "pull request" })}`,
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
          shape: "round",
          shadow: "subtle",
          element: popover.trigger({ element: h.button }),
        })
          .attr("aria-label", label)
          .class("backdrop-blur")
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
