/**
 * A review being written, held until it is sent.
 *
 * New comments save to the host's private pending review and retain their identity for later
 * discard or submission. Local drafts remain available if saving fails. Host
 * drafts are also read back from the detail, so reloading keeps saved pending comments.
 */
import { pendingReviewCommentsFromThreads } from "@t3tools/client-runtime/review-editing";
import type { EnvironmentId, PullRequestRef, PullRequestReviewThread } from "@t3tools/contracts";
import { PullRequestReviewCommentDraft } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { subscribeLocalStorageKey } from "../../hooks/useLocalStorage";
import { resolveStorage } from "../../lib/storage";
import { randomUUID } from "../../lib/utils";

export type PendingReviewComment = PullRequestReviewCommentDraft & { readonly id: string };
export type PendingReviewDiscardTarget = Pick<PendingReviewComment, "id" | "hostedComment">;

// Content-derived ids can collide across comments, and a counter restarts below persisted ids.
export function nextPendingReviewCommentId(): string {
  return `pending-review-comment-${randomUUID()}`;
}

export function pullRequestReviewKey(
  reference: PullRequestRef,
  scope?: { readonly environmentId: EnvironmentId; readonly viewer: string | null | undefined },
): string {
  return JSON.stringify([
    ...(scope ? [scope.environmentId, scope.viewer?.trim().toLowerCase() ?? null] : []),
    reference.projectId,
    reference.host?.toLowerCase() ?? null,
    reference.repository.toLowerCase(),
    reference.number,
  ]);
}

interface PullRequestReviewStoreState {
  readonly drafts: Readonly<Record<string, ReadonlyArray<PendingReviewComment>>>;
  readonly commentBodies: Readonly<Record<string, string>>;
  readonly removedHostComments: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly busyComments: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly setCommentBusy: (key: string, id: string, busy: boolean) => void;
  readonly setHostedComment: (
    key: string,
    id: string,
    hosted: NonNullable<PendingReviewComment["hostedComment"]>,
  ) => void;
  readonly updateHostedCommentBody: (key: string, commentId: string, body: string) => void;
  readonly summaries: Readonly<Record<string, string>>;
  readonly addComment: (key: string, comment: PendingReviewComment) => void;
  readonly removeComment: (key: string, commentId: string) => void;
  readonly removeComments: (
    key: string,
    commentIds: ReadonlyArray<string>,
    hostedIds?: ReadonlyArray<string>,
  ) => void;
  readonly clear: (key: string) => void;
  readonly setCommentBody: (key: string, body: string) => void;
  readonly clearCommentBody: (key: string, submittedBody: string) => void;
  readonly setSummary: (key: string, body: string) => void;
  readonly clearSummary: (key: string, submittedBody: string) => void;
}

const EMPTY: ReadonlyArray<PendingReviewComment> = [];

const isCommentDraft = Schema.is(PullRequestReviewCommentDraft);
const isPendingComment = (entry: unknown): entry is PendingReviewComment =>
  isCommentDraft(entry) && typeof (entry as { id?: unknown }).id === "string";

type PersistedReviewDrafts = Pick<
  PullRequestReviewStoreState,
  "drafts" | "summaries" | "commentBodies"
>;

function restoreReviewDrafts(persisted: unknown): PersistedReviewDrafts {
  const candidate = persisted as Partial<Record<keyof PersistedReviewDrafts, unknown>> | null;
  const drafts: Record<string, ReadonlyArray<PendingReviewComment>> = {};
  for (const [key, comments] of Object.entries(candidate?.drafts ?? {})) {
    const valid = Array.isArray(comments) ? comments.filter(isPendingComment) : [];
    if (valid.length > 0) drafts[key] = valid;
  }
  const summaries: Record<string, string> = {};
  for (const [key, body] of Object.entries(candidate?.summaries ?? {})) {
    if (typeof body === "string") summaries[key] = body;
  }
  const commentBodies: Record<string, string> = {};
  for (const [key, body] of Object.entries(candidate?.commentBodies ?? {})) {
    if (typeof body === "string") commentBodies[key] = body;
  }
  return { drafts, summaries, commentBodies };
}

export const usePullRequestReviewStore = create<PullRequestReviewStoreState>()(
  persist(
    (set, get) => ({
      drafts: {},
      commentBodies: {},
      removedHostComments: {},
      busyComments: {},
      setCommentBusy: (key, id, busy) =>
        set((state) => {
          const previous = state.busyComments[key] ?? [];
          return {
            busyComments: {
              ...state.busyComments,
              [key]: busy
                ? [...new Set([...previous, id])]
                : previous.filter((entry) => entry !== id),
            },
          };
        }),
      setHostedComment: (key, id, hostedComment) =>
        set((state) => ({
          drafts: {
            ...state.drafts,
            [key]: (state.drafts[key] ?? []).map((comment) =>
              comment.id === id ? { ...comment, hostedComment } : comment,
            ),
          },
        })),
      updateHostedCommentBody: (key, commentId, body) =>
        set((state) => ({
          drafts: {
            ...state.drafts,
            [key]: (state.drafts[key] ?? []).map((comment) =>
              comment.hostedComment?.commentId === commentId ? { ...comment, body } : comment,
            ),
          },
        })),
      summaries: {},
      addComment: (key, comment) =>
        set((state) => ({
          drafts: { ...state.drafts, [key]: [...(state.drafts[key] ?? EMPTY), comment] },
        })),
      removeComment: (key, commentId) => get().removeComments(key, [commentId]),
      removeComments: (key, commentIds, hostedIds = []) =>
        set((state) => {
          const submitted = new Set(commentIds);
          const previous = state.drafts[key] ?? EMPTY;
          const remaining = previous.filter((entry) => !submitted.has(entry.id));
          // A refresh can still contain the old host snapshot after a successful mutation.
          // Remember host identities so that snapshot cannot resurrect the removed cards.
          const removedHostComments = {
            ...state.removedHostComments,
            [key]: [
              ...new Set([
                ...(state.removedHostComments[key] ?? []),
                ...hostedIds,
                ...previous.flatMap((entry) =>
                  submitted.has(entry.id) && entry.hostedComment
                    ? [entry.hostedComment.commentId]
                    : [],
                ),
              ]),
            ],
          };
          if (remaining.length > 0)
            return { drafts: { ...state.drafts, [key]: remaining }, removedHostComments };
          const { [key]: _removed, ...rest } = state.drafts;
          return { drafts: rest, removedHostComments };
        }),
      clear: (key) =>
        set((state) => {
          const { [key]: _removed, ...rest } = state.drafts;
          return { drafts: rest };
        }),
      setCommentBody: (key, body) =>
        set((state) => {
          const { [key]: _removed, ...rest } = state.commentBodies;
          return { commentBodies: body.length > 0 ? { ...rest, [key]: body } : rest };
        }),
      clearCommentBody: (key, submittedBody) =>
        set((state) => {
          // A form opened again while the post was in flight is editable; keep its edits.
          if (state.commentBodies[key] !== submittedBody) return state;
          const { [key]: _removed, ...rest } = state.commentBodies;
          return { commentBodies: rest };
        }),
      setSummary: (key, body) =>
        set((state) => ({ summaries: { ...state.summaries, [key]: body } })),
      clearSummary: (key, submittedBody) =>
        set((state) => {
          // Keep summary edits made during submission; the textarea stays editable.
          if (state.summaries[key] !== submittedBody) return state;
          const { [key]: _removed, ...rest } = state.summaries;
          return { summaries: rest };
        }),
    }),
    {
      name: "t3code:pull-request-review-drafts:v1",
      storage: createJSONStorage(() =>
        resolveStorage(typeof localStorage !== "undefined" ? localStorage : undefined),
      ),
      partialize: ({ drafts, summaries, commentBodies }) => ({ drafts, summaries, commentBodies }),
      merge: (persisted, current) => ({ ...current, ...restoreReviewDrafts(persisted) }),
    },
  ),
);

const storageKey = usePullRequestReviewStore.persist?.getOptions().name;
if (typeof window !== "undefined" && storageKey) {
  const unsubscribe = subscribeLocalStorageKey(storageKey, () => {
    void usePullRequestReviewStore.persist?.rehydrate();
  });
  import.meta.hot?.dispose(unsubscribe);
}

/** Save once per local comment, keeping unsaved text available for retry after a failed request. */
export async function savePendingReviewComment(
  key: string,
  given: PendingReviewComment,
  save: (
    comment: PendingReviewComment,
  ) => Promise<NonNullable<PendingReviewComment["hostedComment"]>>,
) {
  const store = usePullRequestReviewStore.getState();
  const comment = store.drafts[key]?.find((entry) => entry.id === given.id) ?? given;
  if (comment.hostedComment) return comment.hostedComment;
  if (store.busyComments[key]?.includes(comment.id)) return null;
  store.setCommentBusy(key, comment.id, true);
  try {
    const hosted = await save(comment);
    store.setHostedComment(key, comment.id, hosted);
    return hosted;
  } finally {
    store.setCommentBusy(key, comment.id, false);
  }
}

/** The comments a pull request's draft holds, stable across renders while it is empty. */
export function usePendingReviewComments(
  key: string,
  threads?: ReadonlyArray<PullRequestReviewThread>,
): ReadonlyArray<PendingReviewComment> {
  const local = usePullRequestReviewStore((store) => store.drafts[key] ?? EMPTY);
  const removedIds = usePullRequestReviewStore((store) => store.removedHostComments[key]);
  return mergePendingReviewComments(local, threads ?? [], removedIds ?? []);
}

/** Reconcile a cached host snapshot with successful local removals and published comments. */
export function mergePendingReviewComments(
  local: ReadonlyArray<PendingReviewComment>,
  threads: ReadonlyArray<PullRequestReviewThread>,
  removedIds: ReadonlyArray<string>,
): ReadonlyArray<PendingReviewComment> {
  const retired = new Set(removedIds);
  for (const thread of threads ?? []) {
    for (const comment of thread.comments) {
      if (!comment.pendingReviewId || thread.line === null) retired.add(comment.id);
    }
  }
  const remaining = local.filter(
    (comment) => !comment.hostedComment || !retired.has(comment.hostedComment.commentId),
  );
  const localHostIds = new Set(remaining.map((comment) => comment.hostedComment?.commentId));
  const remote = pendingReviewCommentsFromThreads(threads ?? []).filter(
    (comment) => !retired.has(comment.id) && !localHostIds.has(comment.id),
  );
  return remote.length ? [...remaining, ...remote] : remaining;
}

export function pendingReviewDiscardTargets(
  comments: ReadonlyArray<PendingReviewComment>,
  threads: ReadonlyArray<PullRequestReviewThread>,
  removedIds: ReadonlyArray<string> = [],
): ReadonlyArray<PendingReviewDiscardTarget> {
  const represented = new Set([
    ...removedIds,
    ...comments.flatMap((comment) =>
      comment.hostedComment ? [comment.hostedComment.commentId] : [],
    ),
  ]);
  return [
    ...comments,
    ...threads.flatMap((thread) =>
      thread.comments.flatMap((comment) => {
        if (!comment.pendingReviewId || !comment.url || represented.has(comment.id)) return [];
        represented.add(comment.id);
        return [
          {
            id: comment.id,
            hostedComment: {
              reviewId: comment.pendingReviewId,
              commentId: comment.id,
              url: comment.url,
            },
          },
        ];
      }),
    ),
  ];
}
