import { type PullRequestRef, PullRequestReviewCommentDraft } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { subscribeLocalStorageKey } from "../../hooks/useLocalStorage";
import { resolveStorage } from "../../lib/storage";
import { randomUUID } from "../../lib/utils";

export type PendingReviewComment = PullRequestReviewCommentDraft & {
  readonly id: string;
  /** The head its positions point into; absent for hosts that report none. */
  readonly headSha?: string;
  /** Its file's diff when written; an unchanged diff keeps the positions valid at a later head. */
  readonly fileVersion?: number;
};

// Content-derived ids can collide across comments, and a counter restarts below persisted ids.
export function nextPendingReviewCommentId(): string {
  return `pending-review-comment-${randomUUID()}`;
}

export function pullRequestReviewKey(reference: PullRequestRef): string {
  return JSON.stringify([
    reference.projectId,
    reference.host?.toLowerCase() ?? null,
    reference.repository.toLowerCase(),
    reference.number,
  ]);
}

interface PullRequestReviewStoreState {
  readonly drafts: Readonly<Record<string, ReadonlyArray<PendingReviewComment>>>;
  readonly commentBodies: Readonly<Record<string, string>>;
  readonly summaries: Readonly<Record<string, string>>;
  readonly addComment: (key: string, comment: PendingReviewComment) => void;
  readonly removeComment: (key: string, commentId: string) => void;
  readonly removeComments: (key: string, commentIds: ReadonlyArray<string>) => void;
  readonly moveComments: (key: string, commentIds: ReadonlyArray<string>, headSha: string) => void;
  readonly clear: (key: string) => void;
  readonly setCommentBody: (key: string, body: string) => void;
  readonly clearCommentBody: (key: string, submittedBody: string) => void;
  readonly setSummary: (key: string, body: string) => void;
  readonly clearSummary: (key: string, submittedBody: string) => void;
}

const EMPTY: ReadonlyArray<PendingReviewComment> = [];

const isCommentDraft = Schema.is(PullRequestReviewCommentDraft);
const isPendingComment = (entry: unknown): entry is PendingReviewComment =>
  isCommentDraft(entry) &&
  typeof (entry as { id?: unknown }).id === "string" &&
  ["string", "undefined"].includes(typeof (entry as { headSha?: unknown }).headSha) &&
  ["number", "undefined"].includes(typeof (entry as { fileVersion?: unknown }).fileVersion);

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
    (set) => ({
      drafts: {},
      commentBodies: {},
      summaries: {},
      addComment: (key, comment) =>
        set((state) => ({
          drafts: { ...state.drafts, [key]: [...(state.drafts[key] ?? EMPTY), comment] },
        })),
      removeComment: (key, commentId) =>
        set((state) => {
          const remaining = (state.drafts[key] ?? EMPTY).filter((entry) => entry.id !== commentId);
          if (remaining.length > 0) return { drafts: { ...state.drafts, [key]: remaining } };
          const { [key]: _removed, ...rest } = state.drafts;
          return { drafts: rest };
        }),
      removeComments: (key, commentIds) =>
        set((state) => {
          const submitted = new Set(commentIds);
          const remaining = (state.drafts[key] ?? EMPTY).filter(
            (entry) => !submitted.has(entry.id),
          );
          if (remaining.length > 0) return { drafts: { ...state.drafts, [key]: remaining } };
          const { [key]: _removed, ...rest } = state.drafts;
          return { drafts: rest };
        }),
      moveComments: (key, commentIds, headSha) =>
        set((state) => {
          const moved = new Set(commentIds);
          const comments = state.drafts[key];
          if (comments === undefined) return state;
          return {
            drafts: {
              ...state.drafts,
              [key]: comments.map((entry) => (moved.has(entry.id) ? { ...entry, headSha } : entry)),
            },
          };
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

export function usePendingReviewComments(
  reference: PullRequestRef,
): ReadonlyArray<PendingReviewComment> {
  return usePullRequestReviewStore(
    (store) => store.drafts[pullRequestReviewKey(reference)] ?? EMPTY,
  );
}

/** Positions point into a head; after a push they may land on different code. */
export function isOutdatedReviewComment(
  comment: PendingReviewComment,
  headSha: string | undefined,
) {
  // Comments saved before heads were recorded, or on hosts that report none, are unknown, not outdated.
  return comment.headSha !== undefined && comment.headSha !== headSha;
}

/** Comments whose file diff is unchanged at a newer page head, grouped by the head they move to. */
export function unchangedCommentMoves(
  comments: ReadonlyArray<PendingReviewComment>,
  fileHeadShas: ReadonlyMap<string, string | undefined>,
  fileVersions: ReadonlyMap<string, number>,
): ReadonlyMap<string, ReadonlyArray<string>> {
  const moves = new Map<string, Array<string>>();
  for (const comment of comments) {
    const headSha = fileHeadShas.get(comment.path);
    const fileVersion = fileVersions.get(comment.path);
    if (comment.headSha === undefined || headSha === undefined || headSha === comment.headSha) {
      continue;
    }
    if (fileVersion === undefined || comment.fileVersion !== fileVersion) continue;
    moves.set(headSha, [...(moves.get(headSha) ?? []), comment.id]);
  }
  return moves;
}
