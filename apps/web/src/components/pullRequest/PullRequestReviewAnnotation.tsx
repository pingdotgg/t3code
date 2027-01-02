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
import {
  createContext,
  type ReactNode,
  useContext,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";

import { RelativeTime } from "~/components/RelativeTime";
import { cn } from "~/lib/utils";
import { markdownProseDirection } from "~/textDirection";
import {
  SpeechTextField,
  TextFieldDictationCover,
  TextFieldSpeechControls,
} from "~/speech/useTextFieldSpeech";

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
import { PullRequestActorAvatar, PullRequestActorLabel } from "./pullRequestPresentation";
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
      if (!event.repeat) input.onSubmit();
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

/**
 * Folded files nobody is opening. The viewer passes an annotation its file's new fold only after
 * measuring the open file, and comments added then make it lay the file out twice. Context arrives
 * before that.
 */
export const UnopenedReviewFilesContext = createContext<ReadonlySet<string>>(new Set());

/** The conversations on one diff line. Resolved ones hide behind their authors' avatars. */
export function InlineReviewThreads({
  threads,
  fileKey,
  renderThread,
}: {
  threads: ReadonlyArray<PullRequestReviewThread>;
  fileKey: string;
  renderThread: (
    thread: PullRequestReviewThread,
    hidden: boolean,
    awaitingFirstOpen: boolean,
  ) => ReactNode;
}) {
  const gt = useGT();
  const [shown, setShown] = useState<ReadonlySet<string>>(() => new Set());
  // A conversation seen open stays shown once resolved, so it does not vanish under the reader.
  const open = threads.filter((thread) => !thread.isResolved);
  if (open.some((thread) => !shown.has(thread.id))) {
    setShown(new Set([...shown, ...open.map((thread) => thread.id)]));
  }
  // The viewer mounts a folded file's annotations with no row to show, so they wait for it to open.
  // Stays set when the file folds again, so its cards keep loaded comments and open editors.
  const unopened = useContext(UnopenedReviewFilesContext).has(fileKey);
  const [hasOpened, setHasOpened] = useState(!unopened);
  if (!unopened && !hasOpened) setHasOpened(true);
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
      {hasOpened && resolved.length > 0 ? (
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
      {threads.map((thread) =>
        renderThread(thread, thread.isResolved && !shown.has(thread.id), !hasOpened),
      )}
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
  awaitingFirstOpen = false,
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
  onReply: (body: string) => Promise<boolean>;
  onLoadMore: (cursor: string) => Promise<PullRequestThreadCommentsResult | null>;
  canEditComment: (comment: PullRequestThreadComment) => boolean;
  onEditComment: (commentId: string, body: string) => Promise<boolean>;
  onToggleResolved: () => void;
  onReacted: () => void;
  /** Set on a diff line. Hidden draws nothing but stays mounted, so an unsent reply survives. */
  hidden?: boolean;
  /**
   * Set until a folded file first opens. The card draws nothing then, unless it has an open editor,
   * which would take focus if it mounted as the file opens.
   */
  awaitingFirstOpen?: boolean;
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
      const current = openEditors.get(replyKey)?.edit;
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
    // Text typed while the reply was in flight was not sent; keep it open.
    if (usePullRequestReviewStore.getState().commentBodies[replyKey] !== text) return;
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

  if (hidden || (awaitingFirstOpen && !replying && editingId === null)) return null;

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
          <div className="mt-2 space-y-3">
            {comments.map((comment) => (
              <article key={comment.id} className="group min-w-0">
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <PullRequestActorLabel actor={comment.author} />
                  <span>
                    <RelativeTime timestamp={comment.createdAt} />
                  </span>
                  <PullRequestReactionBar
                    className="ml-auto justify-end"
                    reactions={comment.reactions ?? []}
                    canReact={canReact}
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
                  <div className="mt-2">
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
              <Button size="xs" variant="ghost" className="mt-2" onClick={() => setReplying(true)}>
                <T context="verb, button">Reply</T>
              </Button>
            )
          ) : null}
        </>
      ) : null}
    </div>
  );
}
