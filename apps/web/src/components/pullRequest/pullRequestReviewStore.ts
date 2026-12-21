import { type PullRequestRef, PullRequestReviewCommentDraft } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { create } from "zustand";
import { persist, type PersistStorage } from "zustand/middleware";

import { subscribeLocalStorageKey } from "../../hooks/useLocalStorage";
import { resolveStorage } from "../../lib/storage";
import { randomUUID } from "../../lib/utils";

export type PendingReviewComment = PullRequestReviewCommentDraft & { readonly id: string };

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

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

type Unrestored = Record<keyof PersistedReviewDrafts, Record<string, unknown>>;

function restoreReviewDrafts(persisted: unknown) {
  const candidate = isRecord(persisted) ? persisted : {};
  const collection = (field: keyof PersistedReviewDrafts) => {
    const value = candidate[field];
    return isRecord(value) ? value : {};
  };
  const unrestored: Unrestored = { drafts: {}, summaries: {}, commentBodies: {} };
  const drafts: Record<string, ReadonlyArray<PendingReviewComment>> = {};
  for (const [key, comments] of Object.entries(collection("drafts"))) {
    if (!Array.isArray(comments)) {
      unrestored.drafts[key] = comments;
      continue;
    }
    const valid = comments.filter(isPendingComment);
    if (valid.length > 0) drafts[key] = valid;
    if (valid.length < comments.length) {
      unrestored.drafts[key] = comments.filter((entry) => !isPendingComment(entry));
    }
  }
  const strings = (field: "summaries" | "commentBodies") => {
    const bodies: Record<string, string> = {};
    for (const [key, body] of Object.entries(collection(field))) {
      if (typeof body === "string") bodies[key] = body;
      else unrestored[field][key] = body;
    }
    return bodies;
  };
  const restored: PersistedReviewDrafts = {
    drafts,
    summaries: strings("summaries"),
    commentBodies: strings("commentBodies"),
  };
  return { restored, unrestored };
}

function browserStorage() {
  try {
    return typeof localStorage !== "undefined" ? localStorage : undefined;
  } catch {
    return undefined;
  }
}

const storage = resolveStorage(browserStorage());

// Drafts for every PR share one stored value, so whatever this build cannot restore from it is
// written back by each save in the same setItem: a save never erases it and needs no second key.
const NOTHING_CARRIED: {
  readonly envelope: Record<string, unknown>;
  readonly state: Partial<Unrestored>;
} = { envelope: {}, state: {} };
let carried = NOTHING_CARRIED;

function readReviewDrafts(raw: string | null) {
  carried = NOTHING_CARRIED;
  if (raw === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {}
  const state = isRecord(value) && value.version === 0 ? value.state : undefined;
  if (!isRecord(value) || !isRecord(state)) {
    carried = { envelope: { unrestored: raw }, state: {} };
    return null;
  }
  const { restored, unrestored } = restoreReviewDrafts(state);
  // A collection of the wrong shape is set aside by itself; its siblings restore as usual.
  const malformed = Object.fromEntries(
    Object.keys(unrestored)
      .filter((field) => state[field] !== undefined && !isRecord(state[field]))
      .map((field) => [field, state[field]]),
  );
  const setAside =
    Object.keys(malformed).length > 0
      ? { unrestored: { ...(isRecord(state.unrestored) ? state.unrestored : {}), ...malformed } }
      : {};
  carried = { envelope: value, state: { ...state, ...unrestored, ...setAside } };
  return { state: restored, version: 0 };
}

function writeReviewDrafts(state: PersistedReviewDrafts) {
  const kept = carried.state;
  const drafts: Record<string, unknown> = { ...kept.drafts, ...state.drafts };
  for (const [key, comments] of Object.entries(kept.drafts ?? {})) {
    if (Array.isArray(comments)) drafts[key] = [...(state.drafts[key] ?? EMPTY), ...comments];
  }
  return JSON.stringify({
    ...carried.envelope,
    state: {
      ...kept,
      drafts,
      summaries: { ...kept.summaries, ...state.summaries },
      commentBodies: { ...kept.commentBodies, ...state.commentBodies },
    },
    version: 0,
  });
}

const reviewDraftStorage: PersistStorage<PersistedReviewDrafts> = {
  getItem: (name) => {
    const raw = storage.getItem(name);
    return raw instanceof Promise ? raw.then(readReviewDrafts) : readReviewDrafts(raw);
  },
  setItem: (name, value) => storage.setItem(name, writeReviewDrafts(value.state)),
  removeItem: (name) => {
    carried = NOTHING_CARRIED;
    return storage.removeItem(name);
  },
};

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
      storage: reviewDraftStorage,
      partialize: ({ drafts, summaries, commentBodies }) => ({ drafts, summaries, commentBodies }),
      merge: (persisted, current) => ({ ...current, ...restoreReviewDrafts(persisted).restored }),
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
