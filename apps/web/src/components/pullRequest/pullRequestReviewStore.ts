import { type PullRequestRef, PullRequestReviewCommentDraft } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { subscribeLocalStorageKey } from "../../hooks/useLocalStorage";
import { resolveStorage } from "../../lib/storage";
import { randomUUID } from "../../lib/utils";

// A saved comment's lines index into one diff of its file. Both fields are written once and never
// moved: windows pinned to different heads share this storage and would rewrite each other forever.
const PendingReviewComment = Schema.Struct({
  ...PullRequestReviewCommentDraft.fields,
  id: Schema.String,
  /** The head on screen when the comment was written. Absent on a host that reports none. */
  headSha: Schema.optional(Schema.String),
  /** Fingerprint of the file's diff the positions index into. */
  fileVersion: Schema.optional(Schema.Number),
});
export type PendingReviewComment = typeof PendingReviewComment.Type;

/** Whether a comment's file, as the Code tab has it loaded under `headSha`, is the diff it was written on. */
export interface PendingReviewCommentCheck {
  readonly headSha: string | undefined;
  readonly matches: boolean;
}
export type PendingReviewCommentChecks = Readonly<Record<string, PendingReviewCommentCheck>>;

/**
 * Checks the comments whose file is loaded. `fileVersions` lists the loaded diffs of a path, empty
 * when none is. A comment saved without a fingerprint has nothing to compare and gets no check.
 */
export function checkPendingReviewComments(
  comments: ReadonlyArray<PendingReviewComment>,
  fileVersions: (path: string) => ReadonlyArray<number>,
  shownHeadSha: string | undefined,
): PendingReviewCommentChecks {
  const checks: Record<string, PendingReviewCommentCheck> = {};
  for (const comment of comments) {
    if (comment.fileVersion === undefined) continue;
    const versions = fileVersions(comment.path);
    if (versions.length === 0) continue;
    checks[comment.id] = {
      headSha: shownHeadSha,
      matches: versions.includes(comment.fileVersion),
    };
  }
  return checks;
}

/**
 * A comment is outdated when its lines may no longer be the code it was written on. The loaded
 * diff decides while it speaks for the head on screen, so a push that leaves the file alone keeps
 * the comment; otherwise any head other than the comment's own counts as changed.
 */
export function isPendingReviewCommentOutdated(
  comment: PendingReviewComment,
  shownHeadSha: string | undefined,
  check: PendingReviewCommentCheck | undefined,
): boolean {
  if (check !== undefined && check.headSha === shownHeadSha) return !check.matches;
  return (
    comment.headSha !== undefined && shownHeadSha !== undefined && comment.headSha !== shownHeadSha
  );
}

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
  /** Per review, what the Code tab last found. In memory only: each window loads its own diff. */
  readonly checks: Readonly<Record<string, PendingReviewCommentChecks>>;
  readonly setChecks: (key: string, checks: PendingReviewCommentChecks) => void;
  /** Anchors a comment saved without a fingerprint to the diff it is first seen on, once. */
  readonly anchorComment: (
    key: string,
    commentId: string,
    anchor: { readonly headSha: string | undefined; readonly fileVersion: number },
  ) => void;
  readonly addComment: (key: string, comment: PendingReviewComment) => void;
  readonly removeComment: (key: string, commentId: string) => void;
  readonly removeComments: (key: string, commentIds: ReadonlyArray<string>) => void;
  readonly clear: (key: string) => void;
  readonly setCommentBody: (key: string, body: string) => void;
  readonly clearCommentBody: (key: string, submittedBody: string) => void;
  readonly setSummary: (key: string, body: string) => void;
  readonly clearSummary: (key: string, submittedBody: string) => void;
}

const EMPTY: ReadonlyArray<PendingReviewComment> = [];

const NO_CHECKS: PendingReviewCommentChecks = {};

const isPendingComment = Schema.is(PendingReviewComment);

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
      checks: {},
      setChecks: (key, checks) => set((state) => ({ checks: { ...state.checks, [key]: checks } })),
      anchorComment: (key, commentId, anchor) =>
        set((state) => {
          const comments = state.drafts[key] ?? EMPTY;
          if (!comments.some((entry) => entry.id === commentId && entry.fileVersion === undefined))
            return state;
          return {
            drafts: {
              ...state.drafts,
              [key]: comments.map((entry) =>
                entry.id === commentId
                  ? {
                      ...entry,
                      fileVersion: anchor.fileVersion,
                      ...(entry.headSha === undefined && anchor.headSha !== undefined
                        ? { headSha: anchor.headSha }
                        : {}),
                    }
                  : entry,
              ),
            },
          };
        }),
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

export function usePendingReviewCommentChecks(
  reference: PullRequestRef,
): PendingReviewCommentChecks {
  return usePullRequestReviewStore(
    (store) => store.checks[pullRequestReviewKey(reference)] ?? NO_CHECKS,
  );
}

export function usePendingReviewComments(
  reference: PullRequestRef,
): ReadonlyArray<PendingReviewComment> {
  return usePullRequestReviewStore(
    (store) => store.drafts[pullRequestReviewKey(reference)] ?? EMPTY,
  );
}
