import { pullRequestAnchorMatchesUrl } from "@t3tools/shared/pullRequestAnchor";
import type {
  EnvironmentId,
  PullRequestActor,
  PullRequestDiffSide,
  PullRequestRef,
  PullRequestReviewPosition,
  PullRequestReviewThread,
  PullRequestThreadCommentsResult,
  PullRequestThreadComment,
  ScopedThreadRef,
} from "@t3tools/contracts";
import {
  CheckIcon,
  FileCodeIcon,
  HammerIcon,
  MessageSquarePlusIcon,
  Trash2Icon,
  CircleIcon,
  CircleCheckIcon,
} from "lucide-react";
import { msg, T, useGT, plural, part } from "gt-react";
import { type ReactNode, useRef, useState, useSyncExternalStore } from "react";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";

import { RelativeTime } from "~/components/RelativeTime";
import { m } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { markdownProseDirection } from "~/textDirection";
import { SpeechTextField, TextFieldSpeechControls } from "~/speech/useTextFieldSpeech";

import { Button, InlineButton } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { toastManager } from "../ui/toast";
import { PullRequestEditButton } from "./PullRequestEditButton";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { isCommentSubmitShortcut } from "../diffs/commentSubmitShortcut";
import { COMMENT_CARD_CLASS, CommentCardHead } from "../diffs/DiffCommentAnnotation";
import { Badge } from "../ui/badge";
import {
  editPullRequestThreadComment,
  mergePullRequestThreadComments,
  trimCommentBody,
  visibleBody,
} from "./pullRequestDetail.logic";
import {
  AddToChatIconButton,
  PullRequestActorAvatar,
  PullRequestActorLabel,
} from "./pullRequestPresentation";
import { PullRequestCommentBody } from "./PullRequestCommentBody";
import { PullRequestMarkdownEditor } from "./PullRequestMarkdownEditor";
import { PullRequestMoreReplies } from "./PullRequestMoreReplies";
import { PullRequestReactionBar } from "./PullRequestReactions";
import type { PendingReviewComment } from "./pullRequestReviewStore";
import {
  PullRequestMarkdownTextarea,
  type PullRequestCompletionScope,
} from "./PullRequestMarkdownTextarea";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

interface UnsentReply {
  readonly text: string;
  readonly open: boolean;
  readonly edit?: { readonly id: string; readonly text: string } | null;
}
const NO_REPLY: UnsentReply = { text: "", open: false };
// The diff viewer remounts a file's conversations when a push re-keys it, so drafts live outside.
// A send that finishes after such a remount clears the reply the new card shows.
const unsentReplies = new Map<string, UnsentReply>();
const unsentReplyListeners = new Set<() => void>();
const subscribeUnsentReplies = (listener: () => void) => {
  unsentReplyListeners.add(listener);
  return () => {
    unsentReplyListeners.delete(listener);
  };
};
const keepUnsentReply = (key: string, change: Partial<UnsentReply>) => {
  const next = { ...(unsentReplies.get(key) ?? NO_REPLY), ...change };
  if (next.text === "" && !next.open && !next.edit) unsentReplies.delete(key);
  else unsentReplies.set(key, next);
  for (const listener of unsentReplyListeners) listener();
};

/** Inset under the code like the thread diff's comments, on the same raised card. */
const CARD_CLASS = `mx-2.5 mt-1.5 mb-2 p-2.5 text-sm ${COMMENT_CARD_CLASS}`;

function submitKeys(input: {
  readonly value: string;
  readonly pending: boolean;
  readonly allowEmpty?: boolean;
  readonly onSubmit: () => void;
  readonly onCancel?: (() => void) | undefined;
}) {
  return (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // Unclaimed, an IME Escape would reach the pull requests page and leave it.
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      event.stopPropagation();
      return;
    }
    if (event.key === "Escape" && input.onCancel) {
      event.preventDefault();
      event.stopPropagation();
      input.onCancel();
    }
    if (isCommentSubmitShortcut(event, input.value, input.pending, input.allowEmpty)) {
      event.preventDefault();
      input.onSubmit();
    }
  };
}

export function explainUnanchoredReviewSelection() {
  toastManager.add({
    type: "info",
    title: m(msg("Comments must be anchored to a line within the diff.")),
  });
}

export function toViewerSide(side: PullRequestDiffSide) {
  return side === "left" ? ("deletions" as const) : ("additions" as const);
}

export function getReviewPositionAnchor(position: PullRequestReviewPosition): {
  line: number;
  side: PullRequestDiffSide;
} {
  switch (position.kind) {
    case "added":
      return { line: position.newLine, side: "right" };
    case "deleted":
      return { line: position.oldLine, side: "left" };
    case "context":
      return {
        line: position.side === "left" ? position.oldLine : position.newLine,
        side: position.side,
      };
  }
}

export function PendingReviewCommentCard({
  comment,
  onRemove,
}: {
  comment: PendingReviewComment;
  onRemove: () => void;
}) {
  const gt = useGT();
  return (
    <div
      className={cn(CARD_CLASS, "[--surface-tint-rim:var(--diff-comment-rim,var(--popover-rim))]")}
      contentEditable={false}
      onPointerDown={(event) => event.stopPropagation()}
    >
      <CommentCardHead
        stateLabel={
          <Tooltip>
            <TooltipTrigger render={<Badge variant="secondary" />}>
              <T context="review state">Pending</T>
            </TooltipTrigger>
            <TooltipPopup side="top">
              <T>Sent when you submit the review</T>
            </TooltipPopup>
          </Tooltip>
        }
        action={
          <Button
            size="icon-xs"
            variant="ghost-muted"
            aria-label={gt`Discard this comment`}
            onClick={onRemove}
          >
            <Trash2Icon className="size-3" />
          </Button>
        }
      />
      <p
        dir={markdownProseDirection(comment.body)}
        className="mt-1.5 whitespace-pre-wrap leading-relaxed"
      >
        {comment.body}
      </p>
    </div>
  );
}

/** The file and line a thread sits on, and the last lines of code it was written against. */
function ReviewThreadLocation({ thread }: { thread: PullRequestReviewThread }) {
  const gt = useGT();
  const label = `${thread.path}${thread.line ? `:${thread.line}` : ""}`;
  return (
    <div className="-mx-3 -mt-3 mb-3 border-b border-border bg-foreground/[0.015]">
      <div className="flex min-w-0 items-center gap-2 px-3 py-2">
        <Tooltip>
          <TooltipTrigger
            render={
              <span className="inline-flex min-w-0 items-center gap-1.5 rounded-kbd bg-secondary px-1.5 py-0.5 font-mono text-meta text-muted-foreground" />
            }
          >
            <FileCodeIcon aria-hidden className="size-3.5 shrink-0" />
            <span className="truncate">{label}</span>
          </TooltipTrigger>
          <TooltipPopup side="bottom">{label}</TooltipPopup>
        </Tooltip>
        {thread.isOutdated ? (
          <Badge variant="secondary">
            <T context="review thread state">Outdated</T>
          </Badge>
        ) : null}
        <Badge variant={thread.isResolved ? "success" : "warning"} className="ml-auto">
          {thread.isResolved
            ? gt({ context: "review thread state" })`Resolved`
            : gt({ context: "review thread state" })`Unresolved`}
        </Badge>
      </div>
      {thread.snippet && thread.snippet.length > 0 ? (
        <div className="mx-3 mb-3 overflow-x-auto rounded-control surface-well py-1 font-mono text-meta leading-5">
          {thread.snippet.map((line, index) => (
            <div
              // oxlint-disable-next-line react/no-array-index-key -- Snippet lines can repeat; these stateless rows never reorder.
              key={index}
              className={cn(
                "flex min-w-max gap-3 px-3",
                line.kind === "added" && "bg-success-tint",
                line.kind === "deleted" && "bg-error-tint",
              )}
            >
              <span className="w-8 shrink-0 text-right tabular-nums text-dim-foreground">
                {line.line ?? ""}
              </span>
              <span className="whitespace-pre text-foreground">{line.text}</span>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** The conversations on one diff line. Resolved ones hide behind their authors' avatars. */
export function InlineReviewThreads({
  threads,
  renderThread,
}: {
  threads: ReadonlyArray<PullRequestReviewThread>;
  renderThread: (thread: PullRequestReviewThread, hidden: boolean) => ReactNode;
}) {
  const gt = useGT();
  const [shown, setShown] = useState<ReadonlySet<string>>(() => new Set());
  // A conversation seen open stays shown once resolved, so it does not vanish under the reader.
  const open = threads.filter((thread) => !thread.isResolved);
  if (open.some((thread) => !shown.has(thread.id))) {
    setShown(new Set([...shown, ...open.map((thread) => thread.id)]));
  }
  const resolved = threads.filter((thread) => thread.isResolved);
  const expanded = resolved.every((thread) => shown.has(thread.id));
  const authors = new Map<string, PullRequestActor | null>();
  for (const comment of resolved.flatMap((thread) => thread.comments)) {
    authors.set(comment.author?.login ?? "ghost", comment.author);
  }
  if (authors.size === 0) authors.set("ghost", null);
  const label = gt`${plural(
    { count: resolved.length },
    {
      "=1": "Resolved conversation",
      other: part`${{ count: resolved.length }} resolved conversations`,
    },
  )}`;
  return (
    <>
      {resolved.length > 0 ? (
        <SharedTooltipTrigger
          render={
            <button
              type="button"
              data-resolved-threads
              aria-label={label}
              aria-expanded={expanded}
              // Sits on the commented line, which is the row above this annotation.
              className="absolute right-3 bottom-full flex h-[var(--diffs-line-height,20px)] cursor-pointer items-center -space-x-1 rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
              contentEditable={false}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={() =>
                setShown(new Set((expanded ? open : threads).map((thread) => thread.id)))
              }
            />
          }
          label={label}
          side="left"
        >
          {[...authors].slice(0, 3).map(([login, author]) => (
            <PullRequestActorAvatar key={login} actor={author} className="ring-1 ring-background" />
          ))}
        </SharedTooltipTrigger>
      ) : null}
      {threads.map((thread) => renderThread(thread, thread.isResolved && !shown.has(thread.id)))}
    </>
  );
}

export function ReviewThreadCard({
  thread,
  standalone = false,
  revealAnchor,
  workspaceRoot,
  canReply,
  canResolve,
  canReact,
  environmentId,
  threadRef = null,
  reference,
  completionScope,
  pending,
  fixPending,
  fixLabel,
  onFix,
  onAddToChat,
  onReply,
  onLoadMore,
  canEditComment,
  onEditComment,
  onToggleResolved,
  onReacted,
  hidden,
}: {
  thread: PullRequestReviewThread;
  /**
   * Read away from the diff, in the Summary conversation: the card names its file and line,
   * shows the code it is about, and keeps a reply box open at its foot.
   */
  standalone?: boolean;
  revealAnchor?: string | null;
  workspaceRoot: string;
  canReply: boolean;
  canResolve: boolean;
  canReact: boolean;
  environmentId: EnvironmentId;
  threadRef?: ScopedThreadRef | null;
  reference: PullRequestRef;
  completionScope: PullRequestCompletionScope | null;
  pending: boolean;
  fixPending?: boolean;
  fixLabel?: string;
  onFix?: () => void;
  /**
   * Absent where there is no composer beside the panel to add the conversation to. Handed the
   * thread with every comment the reader has loaded, not only the first page.
   */
  onAddToChat?: (thread: PullRequestReviewThread) => void;
  onReply: (body: string) => Promise<boolean>;
  onLoadMore: (cursor: string) => Promise<PullRequestThreadCommentsResult | null>;
  canEditComment: (comment: PullRequestThreadComment) => boolean;
  onEditComment: (commentId: string, body: string) => Promise<boolean>;
  onToggleResolved: () => void;
  onReacted: () => void;
  /** Set on a diff line. Hidden draws nothing but stays mounted, so an unsent reply survives. */
  hidden?: boolean;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(
    hidden !== undefined ||
      !thread.isResolved ||
      Boolean(
        revealAnchor &&
        thread.comments.some((comment) => pullRequestAnchorMatchesUrl(revealAnchor, comment.url)),
      ),
  );
  const [seenRevealAnchor, setSeenRevealAnchor] = useState(revealAnchor);
  if (revealAnchor !== seenRevealAnchor) {
    setSeenRevealAnchor(revealAnchor);
    if (
      revealAnchor &&
      thread.comments.some((comment) => pullRequestAnchorMatchesUrl(revealAnchor, comment.url))
    )
      setExpanded(true);
  }
  const replyKey = JSON.stringify([
    environmentId,
    reference.projectId,
    reference.host ?? null,
    reference.repository,
    reference.number,
    thread.id,
  ]);
  const {
    text: reply,
    open: replying,
    edit,
  } = useSyncExternalStore(subscribeUnsentReplies, () => unsentReplies.get(replyKey) ?? NO_REPLY);
  const setReply = (text: string) => keepUnsentReply(replyKey, { text });
  const setReplying = (open: boolean) => keepUnsentReply(replyKey, { open });
  const editingId = edit?.id ?? null;
  const setEdit = (next: { id: string; text: string } | null) =>
    keepUnsentReply(replyKey, { edit: next });
  const [savingEdit, setSavingEdit] = useState(false);
  const sendingRef = useRef(false);
  const replyRef = useRef<HTMLTextAreaElement>(null);
  const [loadedPage, setLoadedPage] = useState<
    (PullRequestThreadCommentsResult & { readonly threadId: string }) | null
  >(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const currentPage = loadedPage?.threadId === thread.id ? loadedPage : null;
  const comments = mergePullRequestThreadComments(thread.comments, currentPage?.comments ?? []);
  const nextCommentsCursor =
    currentPage === null ? (thread.nextCommentsCursor ?? null) : currentPage.nextCursor;
  const commentCount = thread.commentCount ?? comments.length;

  const saveEdit = async (commentId: string, body: string) => {
    if (savingEdit) return;
    setSavingEdit(true);
    const saved = await onEditComment(commentId, body);
    setSavingEdit(false);
    if (saved) {
      setLoadedPage((previous) =>
        previous?.threadId === thread.id
          ? {
              ...previous,
              comments: editPullRequestThreadComment(previous.comments, commentId, body),
            }
          : previous,
      );
      // A remounted card may hold a newer draft than the one this save sent.
      const current = unsentReplies.get(replyKey)?.edit;
      if (current?.id === commentId && current.text === body) setEdit(null);
    }
  };

  const send = async (text: string) => {
    const trimmed = trimCommentBody(text);
    if (trimmed.length === 0 || pending || sendingRef.current) return;
    sendingRef.current = true;
    const result = await settlePromise(() => onReply(trimmed));
    sendingRef.current = false;
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    if (!result.value) return;
    // Replies return no comment; retain loaded data and reopen pagination for a later read.
    setLoadedPage((previous) =>
      previous?.threadId === thread.id
        ? {
            ...previous,
            nextCursor: previous.nextCursor ?? thread.nextCommentsCursor ?? null,
          }
        : previous,
    );
    setReply("");
    setReplying(false);
  };
  const loadMore = async () => {
    if (nextCommentsCursor === null || loadingMore) return;
    setLoadingMore(true);
    const result = await settlePromise(() => onLoadMore(nextCommentsCursor));
    setLoadingMore(false);
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    const page = result.value;
    if (page === null) return;
    setLoadedPage((previous) => ({
      threadId: thread.id,
      comments: mergePullRequestThreadComments(
        previous?.threadId === thread.id ? previous.comments : [],
        page.comments,
      ),
      nextCursor: page.nextCursor,
    }));
  };

  if (hidden) return null;

  // Beside the reply field while the conversation is open; in the head otherwise, so a folded
  // or read-only thread can still be resolved or reopened.
  const resolveBesideReply = canResolve && expanded && canReply;
  const resolveButton = (
    <Button size="xs" variant="secondary" disabled={pending} onClick={onToggleResolved}>
      {thread.isResolved ? null : <CheckIcon />}
      {thread.isResolved ? gt`Unresolve` : gt`Resolve`}
    </Button>
  );

  if (standalone) {
    return (
      <div className="group overflow-hidden rounded-xl surface-popover p-3 text-body">
        <ReviewThreadLocation thread={thread} />
        <div className="space-y-3">
          {comments.map((comment, index) => (
            <article
              key={comment.id}
              tabIndex={
                revealAnchor && pullRequestAnchorMatchesUrl(revealAnchor, comment.url)
                  ? -1
                  : undefined
              }
              data-pr-link-target={
                Boolean(revealAnchor && pullRequestAnchorMatchesUrl(revealAnchor, comment.url)) ||
                undefined
              }
              className={cn(
                "group min-w-0 data-[pr-link-target=true]:ring-1 data-[pr-link-target=true]:ring-primary/40",
                index > 0 && "ml-6",
              )}
            >
              <div className="flex flex-wrap items-center gap-2 text-meta text-muted-foreground">
                <PullRequestActorLabel actor={comment.author} />
                <span>
                  <RelativeTime timestamp={comment.createdAt} />
                </span>
                {editingId === comment.id ? null : canEditComment(comment) ? (
                  <PullRequestEditButton
                    aria-label={gt`Edit comment`}
                    onClick={() => setEdit({ id: comment.id, text: comment.body })}
                  />
                ) : null}
                {index === 0 &&
                onAddToChat &&
                comments.some((comment) => visibleBody(comment.body) !== null) ? (
                  <span className="ml-auto">
                    <AddToChatIconButton onClick={() => onAddToChat({ ...thread, comments })} />
                  </span>
                ) : null}
              </div>
              {editingId === comment.id ? (
                <PullRequestMarkdownEditor
                  className="mt-1"
                  value={edit?.text ?? comment.body}
                  onDraftChange={(text) => setEdit({ id: comment.id, text })}
                  cwd={workspaceRoot}
                  environmentId={environmentId}
                  completionScope={completionScope}
                  label={gt`Edit comment`}
                  saving={savingEdit}
                  onSave={(body) => void saveEdit(comment.id, body)}
                  onCancel={() => setEdit(null)}
                />
              ) : (
                <PullRequestCommentBody
                  className="mt-1 min-w-0 text-body"
                  expandedKey={`${environmentId}:${comment.id}`}
                  text={comment.body}
                  revealCount={
                    revealAnchor && pullRequestAnchorMatchesUrl(revealAnchor, comment.url) ? 1 : 0
                  }
                  cwd={workspaceRoot}
                  environmentId={environmentId}
                />
              )}
              <PullRequestReactionBar
                className="mt-1"
                reactions={comment.reactions ?? []}
                canReact={canReact}
                subjectId={comment.id}
                environmentId={environmentId}
                reference={reference}
                onRefresh={onReacted}
              />
            </article>
          ))}
        </div>
        {nextCommentsCursor !== null ? (
          <Button
            size="xs"
            variant="ghost"
            className="mt-2"
            disabled={loadingMore}
            onClick={() => void loadMore()}
          >
            {loadingMore ? gt`Loading...` : gt`Load more comments`}
          </Button>
        ) : commentCount > comments.length ? (
          <div className="mt-2">
            <PullRequestMoreReplies
              moreReplies={commentCount - comments.length}
              hasMoreReplies
              url={comments.find((comment) => comment.url !== null)?.url ?? null}
              threadRef={threadRef}
            />
          </div>
        ) : null}
        {canReply || canResolve || onFix ? (
          <div className="mt-3 flex min-w-0 items-start gap-2">
            {canReply ? (
              <Textarea
                size="sm"
                rows={1}
                className="min-w-0 flex-1"
                value={reply}
                placeholder={gt({ context: "noun, placeholder" })`Reply...`}
                aria-label={gt`Reply to this conversation`}
                onChange={(event) => setReply(event.target.value)}
                onKeyDown={(event) =>
                  submitKeys({
                    value: reply,
                    pending,
                    onSubmit: () => void send(reply),
                    onCancel: () => setReply(""),
                  })(event)
                }
              />
            ) : (
              <span className="flex-1" />
            )}
            {canReply && reply.trim().length > 0 ? (
              <Button size="sm" disabled={pending} onClick={() => void send(reply)}>
                <T context="verb, button">Reply</T>
              </Button>
            ) : null}
            {onFix ? (
              <Button size="sm" variant="ghost" disabled={pending || fixPending} onClick={onFix}>
                <HammerIcon className="size-3.5" />
                {fixPending ? gt`Preparing...` : (fixLabel ?? gt`Fix in a thread`)}
              </Button>
            ) : null}
            {canResolve ? (
              <Button size="sm" variant="secondary" disabled={pending} onClick={onToggleResolved}>
                <CheckIcon aria-hidden className="size-3.5" />
                {thread.isResolved ? gt`Unresolve` : gt`Resolve`}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div
      className={cn(CARD_CLASS, "[--surface-tint-rim:var(--popover-rim)]", !expanded && "py-1")}
      contentEditable={false}
      onPointerDown={(event) => event.stopPropagation()}
    >
      <div className="flex flex-wrap items-center gap-2 text-meta text-muted-foreground">
        {thread.isResolved ? (
          <CircleCheckIcon
            className={cn("size-3.5", thread.isResolved && "text-success-foreground")}
          />
        ) : (
          <CircleIcon className={cn("size-3.5", thread.isResolved && "text-success-foreground")} />
        )}
        <InlineButton
          tone="muted"
          aria-expanded={expanded}
          aria-label={
            thread.isResolved
              ? gt`${plural(
                  { count: commentCount },
                  {
                    one: part`Resolved, ${{ count: commentCount }} comment`,
                    other: part`Resolved, ${{ count: commentCount }} comments`,
                  },
                )}`
              : gt`${plural(
                  { count: commentCount },
                  {
                    one: part`Open, ${{ count: commentCount }} comment`,
                    other: part`Open, ${{ count: commentCount }} comments`,
                  },
                )}`
          }
          onClick={() => setExpanded((current) => !current)}
        >
          {gt`${plural(
            { count: commentCount },
            {
              one: part`${{ count: commentCount }} comment`,
              other: part`${{ count: commentCount }} comments`,
            },
          )}`}
        </InlineButton>
        {thread.isOutdated ? (
          <span>
            <T context="review thread state">Outdated</T>
          </span>
        ) : null}
        {onFix ? (
          <Button
            size="compact"
            variant="ghost"
            className="ml-auto"
            disabled={pending || fixPending}
            onClick={onFix}
          >
            <HammerIcon className="size-3" />
            {fixPending ? gt`Preparing...` : (fixLabel ?? gt`Fix in a thread`)}
          </Button>
        ) : null}
        {onAddToChat && comments.some((comment) => visibleBody(comment.body) !== null) ? (
          <Button
            size="compact"
            variant="ghost"
            className={onFix ? undefined : "ml-auto"}
            onClick={() => onAddToChat({ ...thread, comments })}
          >
            <MessageSquarePlusIcon className="size-3" />
            <T>Add to chat</T>
          </Button>
        ) : null}
        {canResolve && !resolveBesideReply ? (
          <Button
            size="compact"
            variant="ghost"
            className={onFix || onAddToChat ? undefined : "ml-auto"}
            disabled={pending}
            onClick={onToggleResolved}
          >
            {thread.isResolved ? gt`Unresolve` : gt`Resolve`}
          </Button>
        ) : null}
      </div>

      {expanded ? (
        <>
          <div className="mt-2 space-y-3">
            {comments.map((comment) => (
              <article key={comment.id} className="group min-w-0">
                <div className="flex flex-wrap items-center gap-2 text-meta text-muted-foreground">
                  <PullRequestActorLabel actor={comment.author} />
                  <span>
                    <RelativeTime timestamp={comment.createdAt} />
                  </span>
                </div>
                {editingId === comment.id ? (
                  <PullRequestMarkdownEditor
                    className="mt-1"
                    value={edit?.text ?? comment.body}
                    onDraftChange={(text) => setEdit({ id: comment.id, text })}
                    cwd={workspaceRoot}
                    environmentId={environmentId}
                    completionScope={completionScope}
                    label={gt`Edit comment`}
                    saving={savingEdit}
                    onSave={(body) => void saveEdit(comment.id, body)}
                    onCancel={() => setEdit(null)}
                  />
                ) : (
                  <div className="mt-1 flex items-start gap-1">
                    <PullRequestCommentBody
                      className="min-w-0 flex-1 text-body"
                      expandedKey={`${environmentId}:${comment.id}`}
                      text={comment.body}
                      cwd={workspaceRoot}
                      environmentId={environmentId}
                    />
                    {canEditComment(comment) ? (
                      <PullRequestEditButton
                        aria-label={gt`Edit comment`}
                        onClick={() => setEdit({ id: comment.id, text: comment.body })}
                      />
                    ) : null}
                  </div>
                )}
                <PullRequestReactionBar
                  className="mt-2"
                  reactions={comment.reactions ?? []}
                  canReact={canReact}
                  subjectId={comment.id}
                  environmentId={environmentId}
                  reference={reference}
                  onRefresh={onReacted}
                />
              </article>
            ))}
          </div>
          {nextCommentsCursor !== null ? (
            <div className="mt-2">
              <Button
                size="xs"
                variant="ghost"
                disabled={loadingMore}
                onClick={() => void loadMore()}
              >
                {loadingMore ? gt`Loading...` : gt`Load more comments`}
              </Button>
            </div>
          ) : null}

          {canReply ? (
            // A reply field sits under every open conversation, with Resolve beside it. Focusing
            // it opens the full editor; Cancel or Escape folds it back, keeping what was written.
            replying ? (
              <SpeechTextField
                environmentId={environmentId}
                projectId={reference.projectId}
                ownerKey={JSON.stringify(["pr-reply", environmentId, reference, thread.id])}
                text={reply}
                textareaRef={replyRef}
                onTextChange={setReply}
                disabled={pending}
              >
                {(speech) => (
                  <div className="mt-2 border-t border-border pt-2">
                    <PullRequestMarkdownTextarea
                      ref={replyRef}
                      readOnly={speech.freezesEditor}
                      autoFocus
                      size="sm"
                      completionScope={completionScope}
                      value={speech.displayText}
                      placeholder={gt({ context: "noun, placeholder" })`Reply…`}
                      aria-label={gt`Reply to this conversation`}
                      onValueChange={setReply}
                      onKeyDown={submitKeys({
                        value: reply,
                        pending,
                        allowEmpty: speech.blocksSubmission,
                        onSubmit: () => speech.submitAfterDictation((text) => void send(text)),
                        onCancel: () =>
                          speech.state.phase === "idle" ? setReplying(false) : speech.cancel(),
                      })}
                    />
                    <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
                      <TextFieldSpeechControls speech={speech} disabled={pending} />
                      <Button size="xs" variant="ghost" onClick={() => setReplying(false)}>
                        <T>Cancel</T>
                      </Button>
                      <Button
                        size="xs"
                        disabled={
                          speech.preparing ||
                          pending ||
                          (!speech.blocksSubmission && reply.trim().length === 0)
                        }
                        onClick={() => speech.submitAfterDictation((text) => void send(text))}
                      >
                        <T context="verb, button">Reply</T>
                      </Button>
                      {canResolve ? resolveButton : null}
                    </div>
                  </div>
                )}
              </SpeechTextField>
            ) : (
              <div className="mt-2 flex items-center gap-1.5 border-t border-border pt-2">
                <Input
                  className="min-w-0 flex-1"
                  size="compact"
                  readOnly
                  value={reply}
                  placeholder={gt({ context: "noun, placeholder" })`Reply…`}
                  aria-label={gt`Reply to this conversation`}
                  onFocus={() => setReplying(true)}
                />
                {canResolve ? resolveButton : null}
              </div>
            )
          ) : null}
        </>
      ) : null}
    </div>
  );
}
