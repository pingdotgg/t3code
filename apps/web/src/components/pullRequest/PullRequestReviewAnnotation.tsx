import { useAtomValue } from "@effect/atom-react";
import { isLocalPullRequestComment } from "@t3tools/client-runtime/pull-request-editing";
import {
  pullRequestCommentInFlight,
  pullRequestPagedReplies,
  withPagedReplies,
} from "@t3tools/client-runtime/state/pull-requests";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  PullRequestActor,
  PullRequestDiffSide,
  PullRequestRef,
  PullRequestReviewPosition,
  PullRequestReviewThread,
  PullRequestThreadCommentsResult,
  PullRequestThreadComment,
} from "@t3tools/contracts/pullRequest";
import {
  HammerIcon,
  MessageSquareIcon,
  MessageSquarePlusIcon,
  Trash2Icon,
  CircleCheckIcon,
  CircleIcon,
} from "lucide-react";
import { type M, msg, T, useGT, plural, part } from "gt-react";
import { type ReactNode, useRef, useState, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";

import { cn } from "~/lib/utils";
import { markdownProseDirection } from "~/textDirection";
import {
  SpeechTextField,
  TextFieldDictationCover,
  TextFieldSpeechControls,
} from "~/speech/useTextFieldSpeech";

import { isTrailingDoubleClick } from "../Sidebar.logic";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { PullRequestEditButton } from "./PullRequestEditButton";
import { isCommentCancelShortcut, isCommentSubmitShortcut } from "../diffs/commentSubmitShortcut";
import {
  editPullRequestThreadComment,
  mergePullRequestThreadComments,
  trimCommentBody,
  visibleBody,
} from "./pullRequestDetail.logic";
import {
  PullRequestActorAvatar,
  PullRequestActorLabel,
  PullRequestCommentTime,
} from "./pullRequestPresentation";
import { dropSecondSend } from "./dropSecondSend";
import { PullRequestMarkdown } from "./PullRequestMarkdown";
import { PullRequestMarkdownEditor } from "./PullRequestMarkdownEditor";
import { PullRequestReactionBar } from "./PullRequestReactions";
import { type PendingReviewComment, usePullRequestReviewStore } from "./pullRequestReviewStore";
import {
  PullRequestMarkdownTextarea,
  type PullRequestCompletionScope,
} from "./PullRequestMarkdownTextarea";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

interface OpenEditors {
  readonly open: boolean;
  readonly edit?: { readonly id: string; readonly text: string } | null;
}
const NO_EDITORS: OpenEditors = { open: false };
// The diff viewer remounts a file's conversations when a push re-keys it, so drafts live outside.
// A send that finishes after such a remount clears the reply the new card shows.
// The reply's text is in the review store, which also survives a reload.
const openEditors = new Map<string, OpenEditors>();
const openEditorListeners = new Set<() => void>();
const subscribeOpenEditors = (listener: () => void) => {
  openEditorListeners.add(listener);
  return () => {
    openEditorListeners.delete(listener);
  };
};
const keepOpenEditors = (key: string, change: Partial<OpenEditors>) => {
  const next = { ...(openEditors.get(key) ?? NO_EDITORS), ...change };
  if (!next.open && !next.edit) openEditors.delete(key);
  else openEditors.set(key, next);
  for (const listener of openEditorListeners) listener();
};

const CARD_CLASS =
  "mx-3 my-2 rounded-xl border border-border/70 bg-background p-3 text-sm shadow-sm";

function submitKeys(input: { readonly onSubmit: () => void; readonly onCancel: () => void }) {
  return (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // Unclaimed, an IME Escape would reach the pull requests page and leave it.
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      event.stopPropagation();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (isCommentCancelShortcut(event)) input.onCancel();
    }
    if (isCommentSubmitShortcut(event)) {
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      dropSecondSend(event);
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
  onRemove,
}: {
  comment: PendingReviewComment;
  onRemove: () => void;
}) {
  const gt = useGT();
  return (
    <div
      className={cn(CARD_CLASS, "border-dashed")}
      contentEditable={false}
      onPointerDown={(event) => event.stopPropagation()}
    >
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <MessageSquareIcon className="size-3.5" />
        <span>
          <T>Pending. Sent when you submit the review</T>
        </span>
        <Button
          size="icon-xs"
          variant="ghost"
          className="ml-auto"
          aria-label={gt`Discard this comment`}
          onClick={onRemove}
        >
          <Trash2Icon className="size-3.5" />
        </Button>
      </div>
      <p
        className="mt-2 wrap-anywhere whitespace-pre-wrap leading-relaxed"
        dir={markdownProseDirection(comment.body)}
      >
        {comment.body}
      </p>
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
  workspaceRoot,
  canReply,
  canResolve,
  canReact,
  environmentId,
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
  workspaceRoot: string;
  canReply: boolean;
  canResolve: boolean;
  canReact: boolean;
  environmentId: EnvironmentId;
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
  /** Handed the loaded comments when they reach past the thread's own first page to its end. */
  onReply: (
    body: string,
    loadedComments?: ReadonlyArray<PullRequestThreadComment>,
  ) => Promise<boolean>;
  onLoadMore: (cursor: string) => Promise<PullRequestThreadCommentsResult | null>;
  canEditComment: (comment: PullRequestThreadComment) => boolean;
  onEditComment: (commentId: string, body: string) => Promise<boolean>;
  onToggleResolved: () => void;
  onReacted: () => void;
  /** Set on a diff line. Hidden draws nothing but stays mounted, so an unsent reply survives. */
  hidden?: boolean;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(hidden !== undefined || !thread.isResolved);
  const replyKey = JSON.stringify([
    environmentId,
    reference.projectId,
    reference.host ?? null,
    reference.repository,
    reference.number,
    thread.id,
  ]);
  const { open: replying, edit } = useSyncExternalStore(
    subscribeOpenEditors,
    () => openEditors.get(replyKey) ?? NO_EDITORS,
  );
  const reply = usePullRequestReviewStore((store) => store.commentBodies[replyKey] ?? "");
  const setCommentBody = usePullRequestReviewStore((store) => store.setCommentBody);
  const setReply = (text: string) => setCommentBody(replyKey, text);
  const setReplying = (open: boolean) => keepOpenEditors(replyKey, { open });
  const editingId = edit?.id ?? null;
  const setEdit = (next: { id: string; text: string } | null) =>
    keepOpenEditors(replyKey, { edit: next });
  const [savingEdit, setSavingEdit] = useState(false);
  const sending = useAtomValue(
    pullRequestCommentInFlight({ environmentId, input: reference }, thread.id),
  );
  const [awaitingAnswer, setAwaitingAnswer] = useState(false);
  const shownAsSending = awaitingAnswer || Boolean(sending?.entry);
  const replyRef = useRef<HTMLTextAreaElement>(null);
  const replyFormRef = useRef<HTMLDivElement>(null);
  const openReplyRef = useRef<HTMLButtonElement>(null);
  const [loadedPage, setLoadedPage] = useState<
    (PullRequestThreadCommentsResult & { readonly threadId: string; readonly from: string }) | null
  >(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const currentPage = loadedPage?.threadId === thread.id ? loadedPage : null;
  const loaded = mergePullRequestThreadComments(thread.comments, currentPage?.comments ?? []);
  const nextCommentsCursor =
    currentPage === null ? (thread.nextCommentsCursor ?? null) : currentPage.nextCursor;
  const pagedReplies = useAtomValue(
    pullRequestPagedReplies({ environmentId, input: reference }, thread.id),
  );
  const comments = nextCommentsCursor === null ? withPagedReplies(loaded, pagedReplies) : loaded;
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
      const current = openEditors.get(replyKey)?.edit;
      if (current?.id === commentId && current.text === body) setEdit(null);
    }
  };

  const send = async (text: string) => {
    const trimmed = trimCommentBody(text);
    if (trimmed.length === 0 || pending || sending !== undefined) return;
    const page = replyFormRef.current?.ownerDocument;
    const paged = nextCommentsCursor === null && Boolean(thread.nextCommentsCursor);
    const hadFocus = replyFormRef.current?.contains(page?.activeElement ?? null);
    const answer = flushSync(() =>
      settlePromise(() => (paged ? onReply(trimmed, loaded) : onReply(trimmed))),
    );
    if (hadFocus) (openReplyRef.current ?? replyRef.current)?.focus({ preventScroll: true });
    setAwaitingAnswer(openReplyRef.current !== null);
    const result = await answer;
    // Text typed while the reply was in flight was not sent; keep it open.
    const finished =
      result._tag === "Success" &&
      result.value &&
      usePullRequestReviewStore.getState().commentBodies[replyKey] === text;
    const active = page?.activeElement;
    const stayed =
      hadFocus &&
      (active === page?.body || active === openReplyRef.current || active === replyRef.current);
    flushSync(() => {
      setAwaitingAnswer(false);
      if (!finished) return;
      setReply("");
      setReplying(false);
    });
    if (stayed) (finished ? openReplyRef : replyRef).current?.focus({ preventScroll: true });
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    if (!result.value) return;
    // Replies return no comment, so the last page is read again; without it, "Load more" returns.
    if (!paged || currentPage === null || (await loadPage(currentPage.from))) return;
    setLoadedPage((previous) =>
      previous?.threadId === thread.id
        ? { ...previous, nextCursor: previous.nextCursor ?? previous.from }
        : previous,
    );
  };
  const loadPage = async (from: string) => {
    const result = await settlePromise(() => onLoadMore(from));
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    const page = result.value;
    if (page === null) return false;
    setLoadedPage((previous) => ({
      threadId: thread.id,
      comments: mergePullRequestThreadComments(
        previous?.threadId === thread.id ? previous.comments : [],
        page.comments,
      ),
      nextCursor: page.nextCursor,
      from,
    }));
    return true;
  };
  const loadMore = async () => {
    if (nextCommentsCursor === null || loadingMore) return;
    setLoadingMore(true);
    const result = await settlePromise(() => loadPage(nextCommentsCursor));
    setLoadingMore(false);
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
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
            onKeyDown={(event) => {
              if (event.key === "Enter" && event.repeat) event.preventDefault();
            }}
            onClick={(event) => {
              if (!isTrailingDoubleClick(event.detail)) onToggleResolved();
            }}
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
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <PullRequestActorLabel actor={comment.author} />
                  <span>
                    <PullRequestCommentTime comment={comment} />
                  </span>
                  <PullRequestReactionBar
                    className="ml-auto justify-end"
                    reactions={comment.reactions ?? []}
                    canReact={canReact && !isLocalPullRequestComment(comment)}
                    subjectId={comment.id}
                    environmentId={environmentId}
                    reference={reference}
                    onRefresh={onReacted}
                  />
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
                    <PullRequestMarkdown
                      className="min-w-0 flex-1 text-sm"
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
                disabled={pending}
              >
                {(speech) => (
                  <div ref={replyFormRef} className="mt-2" hidden={shownAsSending}>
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
                          onSubmit: () => speech.submitAfterDictation((text) => void send(text)),
                          onCancel: () =>
                            speech.state.phase === "idle" ? setReplying(false) : speech.cancel(),
                        })}
                      />
                    </TextFieldDictationCover>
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
                          sending !== undefined ||
                          (!speech.blocksSubmission && reply.trim().length === 0)
                        }
                        onClick={(event) => {
                          dropSecondSend(event);
                          speech.submitAfterDictation((text) => void send(text));
                        }}
                      >
                        <T context="verb, button">Reply</T>
                      </Button>
                    </div>
                  </div>
                )}
              </SpeechTextField>
            ) : null
          ) : null}
          {canReply && (!replying || shownAsSending) ? (
            <Button
              ref={openReplyRef}
              size="xs"
              variant="ghost"
              className="mt-2"
              aria-disabled={shownAsSending || undefined}
              onClick={() => setReplying(true)}
            >
              <T context="verb, button">Reply</T>
            </Button>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
