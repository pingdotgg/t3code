import { usePullRequestReviewScope } from "./usePullRequestReviewKey";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { useEnvironmentQuery } from "~/state/query";
import { useReviewThreadActions } from "./useReviewThreadActions";
import type { PullRequestDetail } from "@t3tools/contracts";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { formatRelativeTimeLabel } from "~/timestampFormat";

import { PullRequestAttachments } from "./PullRequestAttachments";
import { usePendingReviewCommentActions } from "./usePendingReviewCommentActions";
import { PullRequestCommentActions } from "./PullRequestCommentActions";
/**
 * Pull-request-specific annotations: conversations already on the host and comments queued for
 * the review being written. New comment composition uses the shared diff annotation.
 */
import type {
  EnvironmentId,
  PullRequestActor,
  PullRequestDiffSide,
  PullRequestRef,
  PullRequestReviewPosition,
  PullRequestReviewThread,
  PullRequestThreadCommentsResult,
  PullRequestThreadComment,
} from "@t3tools/contracts";
import {
  CheckIcon,
  ClockIcon,
  HammerIcon,
  MessageSquarePlusIcon,
  Trash2Icon,
  CircleCheckIcon,
  CircleIcon,
} from "lucide-react";
import { type M, msg, T, useGT, plural, part } from "gt-react";
import { type ReactNode, useEffect, useRef, useState, useSyncExternalStore } from "react";

import { cn } from "~/lib/utils";
import { markdownProseDirection } from "~/textDirection";
import {
  SpeechTextField,
  TextFieldDictationCover,
  TextFieldSpeechControls,
} from "~/speech/useTextFieldSpeech";

import { Button } from "../ui/button";
import { Badge } from "../ui/badge";
import { toastManager } from "../ui/toast";
import { isCommentSubmitShortcut } from "../diffs/commentSubmitShortcut";
import {
  editPullRequestThreadComment,
  mergePullRequestThreadComments,
  trimCommentBody,
  visibleBody,
} from "./pullRequestDetail.logic";
import { PullRequestActorAvatar, PullRequestActorLabel } from "./pullRequestPresentation";
import { PullRequestMarkdown } from "./PullRequestMarkdown";
import { PullRequestMarkdownEditor } from "./PullRequestMarkdownEditor";
import { PullRequestReactionBar } from "./PullRequestReactions";
import {
  pendingReviewDiscardTargets,
  usePendingReviewComments,
  usePullRequestReviewStore,
  type PendingReviewComment,
} from "./pullRequestReviewStore";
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

const CARD_CLASS =
  "mx-3 my-2 rounded-xl border border-border/70 bg-background p-3 text-sm shadow-sm";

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

export function explainUnanchoredReviewSelection(m: M) {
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
  environmentId,
  reference,
  canCopyLink,
  onAddToComposer,
}: {
  comment: PendingReviewComment;
  environmentId: EnvironmentId;
  reference: PullRequestRef;
  canCopyLink: boolean;
  onAddToComposer?: (() => void) | undefined;
}) {
  const gt = useGT();
  const [replyCommentId, setReplyCommentId] = useState<string | null>(null);
  const { busy, canSave, canDiscard, saveDraft, copyLink, discard } =
    usePendingReviewCommentActions(environmentId, reference);
  if (replyCommentId)
    return (
      <HostedReviewThreadCard
        environmentId={environmentId}
        reference={reference}
        commentId={replyCommentId}
      />
    );
  return (
    <div
      className={cn(CARD_CLASS, "border-dashed")}
      contentEditable={false}
      onPointerDown={(event) => event.stopPropagation()}
    >
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <Badge variant="warning" size="sm">
          <ClockIcon className="size-3" />
          <T>Pending</T>
        </Badge>
        <span>
          {comment.hostedComment
            ? gt`Saved on GitHub · private until submitted`
            : canCopyLink
              ? busy
                ? gt`Saving to GitHub…`
                : gt`Only saved in T3`
              : gt`Sent when you submit the review`}
        </span>
        {canCopyLink && canSave && !comment.hostedComment && !busy ? (
          <Button size="xs" variant="ghost" onClick={() => void saveDraft(comment)}>
            <T>Retry save</T>
          </Button>
        ) : null}
        <div className="ml-auto flex items-center gap-1">
          <PullRequestCommentActions
            body={comment.body}
            url={comment.hostedComment?.url ?? null}
            onCopyLink={canCopyLink && canSave ? () => copyLink(comment) : undefined}
            disabled={busy}
            onAddToComposer={onAddToComposer}
          />
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Discard this comment`}
            disabled={busy || (comment.hostedComment !== undefined && !canDiscard)}
            onClick={() => void discard(comment)}
          >
            <Trash2Icon className="size-3.5" />
          </Button>
        </div>
      </div>
      <p
        className="mt-2 whitespace-pre-wrap leading-relaxed"
        dir={markdownProseDirection(comment.body)}
      >
        {comment.body}
      </p>
      {canCopyLink && canSave ? (
        <Button
          size="xs"
          variant="ghost"
          disabled={busy}
          onClick={() => {
            void (async () => {
              const hosted = comment.hostedComment ?? (await saveDraft(comment));
              if (hosted) setReplyCommentId(hosted.commentId);
            })();
          }}
        >
          <T>Reply to conversation</T>
        </Button>
      ) : null}
    </div>
  );
}

/** The conversations on one diff line. Resolved ones hide behind their authors' avatars. */
export function InlineReviewThreads({
  threads,
  renderThread,
  revealedThreadId,
}: {
  threads: ReadonlyArray<PullRequestReviewThread>;
  renderThread: (thread: PullRequestReviewThread, hidden: boolean) => ReactNode;
  revealedThreadId?: string | undefined;
}) {
  const gt = useGT();
  const [shown, setShown] = useState<ReadonlySet<string>>(() => new Set());
  // A conversation seen open stays shown once resolved, so it does not vanish under the reader.
  const open = threads.filter((thread) => !thread.isResolved);
  const visible = threads.filter((thread) => !thread.isResolved || thread.id === revealedThreadId);
  if (visible.some((thread) => !shown.has(thread.id))) {
    setShown(new Set([...shown, ...visible.map((thread) => thread.id)]));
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
  workspaceRoot,
  canReply,
  canResolve,
  canReact,
  environmentId,
  reference,
  completionScope = null,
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
  onAddToComposer,
  revealRequest,
}: {
  thread: PullRequestReviewThread;
  workspaceRoot: string;
  canReply: boolean;
  canResolve: boolean;
  canReact: boolean;
  environmentId: EnvironmentId;
  reference: PullRequestRef;
  completionScope?: PullRequestCompletionScope | null;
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
  hidden?: boolean;
  revealRequest?: number | undefined;
  onAddToComposer?: ((comment: PullRequestThreadComment) => void) | undefined;
}) {
  const gt = useGT();
  // A resolved thread is finished work, so it opens collapsed and stays one line until asked for.
  const pendingActions = usePendingReviewCommentActions(environmentId, reference);
  const [expanded, setExpanded] = useState(
    hidden !== undefined || revealRequest !== undefined || !thread.isResolved,
  );
  const [lastRevealRequest, setLastRevealRequest] = useState(revealRequest);
  if (lastRevealRequest !== revealRequest) {
    setLastRevealRequest(revealRequest);
    if (revealRequest !== undefined) setExpanded(true);
  }
  const [uploading, setUploading] = useState(false);
  const [lastResolved, setLastResolved] = useState(thread.isResolved);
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
  const receivedComments = mergePullRequestThreadComments(
    thread.comments,
    currentPage?.comments ?? [],
  );
  const { key: reviewKey, ready: reviewReady } = usePullRequestReviewScope(
    environmentId,
    reference,
  );
  const storedComments = usePendingReviewComments(reviewKey, [
    { ...thread, comments: receivedComments },
  ]);
  const pendingComments = reviewReady ? storedComments : [];
  const removedIds = usePullRequestReviewStore((store) => store.removedHostComments[reviewKey]);
  const discardById = new Map(
    pendingReviewDiscardTargets(
      pendingComments,
      [{ ...thread, comments: receivedComments }],
      removedIds,
    ).flatMap((comment) =>
      comment.hostedComment ? [[comment.hostedComment.commentId, comment] as const] : [],
    ),
  );
  const pendingById = new Map(
    pendingComments.flatMap((comment) =>
      comment.hostedComment ? [[comment.hostedComment.commentId, comment] as const] : [],
    ),
  );
  const comments = receivedComments.filter(
    (comment) =>
      !comment.pendingReviewId ||
      (reviewReady &&
        (thread.line === null ? !removedIds?.includes(comment.id) : pendingById.has(comment.id))),
  );
  const nextCommentsCursor =
    currentPage === null ? (thread.nextCommentsCursor ?? null) : currentPage.nextCursor;
  const commentCount = thread.commentCount ?? comments.length;

  // Follow resolution changes from this client or GitHub while allowing a finished thread to
  // be opened manually. Failed resolve requests leave the current view and draft intact.
  if (lastResolved !== thread.isResolved) {
    setLastResolved(thread.isResolved);
    if (hidden === undefined) setExpanded(!thread.isResolved);
  }

  const saveEdit = async (commentId: string, body: string) => {
    if (savingEdit) return;
    setSavingEdit(true);
    const saved = await onEditComment(commentId, body);
    setSavingEdit(false);
    if (saved) {
      usePullRequestReviewStore.getState().updateHostedCommentBody(reviewKey, commentId, body);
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
    if (trimmed.length === 0 || pending || uploading || sendingRef.current) return;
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
    // Text typed while the reply was in flight was not sent; keep it open.
    if (unsentReplies.get(replyKey)?.text !== text) return;
    setReply("");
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

  return (
    <div
      className={cn(CARD_CLASS, !expanded && "py-1")}
      contentEditable={false}
      onPointerDown={(event) => event.stopPropagation()}
    >
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        {thread.isResolved ? (
          <CircleCheckIcon className="size-3.5 text-success-foreground" />
        ) : (
          <CircleIcon className="size-3.5" />
        )}
        <button
          type="button"
          className="hover:text-foreground"
          aria-expanded={expanded}
          onClick={() => setExpanded((current) => !current)}
        >
          {thread.isResolved
            ? gt({ context: "review thread state" })`Resolved`
            : gt({ context: "review thread state" })`Open`}{" "}
          ·{" "}
          {gt`${plural(
            { count: commentCount },
            {
              one: part`${{ count: commentCount }} comment`,
              other: part`${{ count: commentCount }} comments`,
            },
          )}`}
        </button>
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
        {canResolve ? (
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
          <div className="divide-y divide-border/70">
            {comments.map((comment, index) => (
              <article key={comment.id} className="group min-w-0 px-3 py-3">
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <PullRequestActorLabel actor={comment.author} />
                  <span>{formatRelativeTimeLabel(comment.createdAt)}</span>
                  {comment.pendingReviewId ? (
                    <Badge variant="warning" size="sm">
                      <ClockIcon className="size-3" />
                      <T>Pending</T>
                    </Badge>
                  ) : null}
                  {index === 0 && thread.isOutdated ? (
                    <Badge variant="warning" size="sm">
                      <T>Outdated</T>
                    </Badge>
                  ) : null}
                  <div className="ml-auto flex shrink-0 items-center gap-1">
                    <PullRequestReactionBar
                      reactions={comment.reactions ?? []}
                      canReact={canReact}
                      subjectId={comment.id}
                      environmentId={environmentId}
                      reference={reference}
                      onRefresh={onReacted}
                    />
                    {index === 0 && canResolve && !thread.isResolved && !comment.pendingReviewId ? (
                      <Button
                        size="icon-xs"
                        variant="ghost-muted"
                        aria-label={gt`Resolve conversation`}
                        title={gt`Resolve conversation`}
                        disabled={pending}
                        onClick={onToggleResolved}
                      >
                        <CheckIcon className="size-4" />
                      </Button>
                    ) : null}
                    {comment.pendingReviewId &&
                    discardById.has(comment.id) &&
                    pendingActions.canDiscard ? (
                      <Button
                        size="icon-xs"
                        variant="ghost-muted"
                        aria-label={gt`Discard this comment`}
                        disabled={pendingActions.busy}
                        onClick={() => void pendingActions.discard(discardById.get(comment.id)!)}
                      >
                        <Trash2Icon className="size-3.5" />
                      </Button>
                    ) : null}
                    <PullRequestCommentActions
                      body={comment.body}
                      url={comment.url ?? null}
                      onEdit={
                        canEditComment(comment)
                          ? () => setEdit({ id: comment.id, text: comment.body })
                          : undefined
                      }
                      onAddToComposer={onAddToComposer ? () => onAddToComposer(comment) : undefined}
                      resolution={
                        canResolve && !thread.comments.some((entry) => entry.pendingReviewId)
                          ? { resolved: thread.isResolved, pending, onToggle: onToggleResolved }
                          : undefined
                      }
                    />
                  </div>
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
                  <div className="mt-2">
                    <PullRequestMarkdown
                      className="min-w-0 flex-1 text-sm"
                      text={comment.body}
                      cwd={workspaceRoot}
                      environmentId={environmentId}
                    />
                  </div>
                )}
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
            replying ? (
              <SpeechTextField
                environmentId={environmentId}
                projectId={reference.projectId}
                ownerKey={JSON.stringify(["pr-reply", environmentId, reference, thread.id])}
                text={reply}
                textareaRef={replyRef}
                onTextChange={setReply}
                disabled={pending || uploading}
              >
                {(speech) => (
                  <div data-review-reply-composer data-review-attachment-composer className="mt-2">
                    <TextFieldDictationCover speech={speech}>
                      <PullRequestMarkdownTextarea
                        ref={replyRef}
                        readOnly={speech.freezesEditor}
                        autoFocus
                        size="sm"
                        completionScope={completionScope}
                        value={reply}
                        placeholder={gt({ context: "noun, placeholder" })`Reply`}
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
                    </TextFieldDictationCover>
                    <PullRequestAttachments
                      environmentId={environmentId}
                      reference={reference}
                      disabled={pending || uploading}
                      onBusyChange={setUploading}
                      textareaRef={replyRef}
                      onTextChange={setReply}
                    />
                    <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
                      <TextFieldSpeechControls speech={speech} disabled={pending || uploading} />
                      <Button size="xs" variant="ghost" onClick={() => setReplying(false)}>
                        <T>Cancel</T>
                      </Button>
                      <Button
                        size="xs"
                        disabled={
                          speech.preparing ||
                          uploading ||
                          pending ||
                          (!speech.blocksSubmission && reply.trim().length === 0)
                        }
                        onClick={() => speech.submitAfterDictation((text) => void send(text))}
                      >
                        <T context="verb, button">Reply</T>
                      </Button>
                    </div>
                  </div>
                )}
              </SpeechTextField>
            ) : (
              <Button
                size="xs"
                variant="ghost"
                data-review-reply-composer
                data-review-attachment-composer
                className="mt-2"
                onClick={() => setReplying(true)}
              >
                <T context="verb, button">Reply</T>
              </Button>
            )
          ) : null}
        </>
      ) : null}
    </div>
  );
}

/** Shared cached queries keep a Guide or pending-comment conversation live after a reply. */
export function HostedReviewThreadCard({
  environmentId,
  reference,
  threadId,
  commentId,
}: {
  environmentId: EnvironmentId;
  reference: PullRequestRef;
  threadId?: string | undefined;
  commentId?: string | undefined;
}) {
  const gt = useGT();
  const target = { environmentId, input: reference };
  const detail = useEnvironmentQuery(
    pullRequestEnvironment.detail({ ...target, input: { ...reference, allowStale: false } }),
  );
  const viewer = !detail.isPending && !detail.error ? detail.data?.viewer?.trim() : null;
  const activity = useEnvironmentQuery(
    viewer ? pullRequestEnvironment.activity({ ...target, viewer }) : null,
  );
  const thread = activity.data?.reviewThreads.find((entry) =>
    threadId ? entry.id === threadId : entry.comments.some((comment) => comment.id === commentId),
  );
  const refreshActivity = activity.refresh;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Re-read hosted activity when opening a newly saved comment's conversation.
  useEffect(() => {
    if (commentId) refreshActivity();
  }, [commentId, refreshActivity]);
  if (!thread || !detail.data)
    return (
      <div className="p-3 text-sm" role="status">
        {activity.error ??
          detail.error ??
          (activity.isPending || detail.isPending
            ? gt`Loading conversation…`
            : gt`This conversation is not available yet. Refresh to check again.`)}
        <Button
          size="xs"
          variant="ghost"
          onClick={() => {
            activity.refresh();
            detail.refresh();
          }}
        >
          <T>Refresh conversation</T>
        </Button>
      </div>
    );
  return (
    <HostedReviewThreadContent
      environmentId={environmentId}
      reference={reference}
      detail={detail.data}
      thread={thread}
      onRefresh={activity.refresh}
    />
  );
}

function HostedReviewThreadContent({
  environmentId,
  reference,
  detail,
  thread,
  onRefresh,
}: {
  environmentId: EnvironmentId;
  reference: PullRequestRef;
  detail: PullRequestDetail;
  thread: PullRequestReviewThread;
  onRefresh: () => void;
}) {
  const actions = useReviewThreadActions(environmentId, reference, detail, onRefresh);
  return (
    <ReviewThreadCard
      {...actions(thread)}
      thread={thread}
      environmentId={environmentId}
      reference={reference}
      workspaceRoot={detail.workspaceRoot}
      canReact={detail.capabilities.reactions === true}
      onReacted={onRefresh}
    />
  );
}
