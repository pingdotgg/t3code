import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  COMPOSER_CONTEXT_MAX_RECORDS,
  ReviewCommentContextRecord,
  type ComposerContextId,
  type OrchestrationMessageContext,
} from "@t3tools/contracts/composerContext";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  formatComposerContextReference,
  reidentifyComposerContext,
} from "@t3tools/shared/composerContextReferences";
import {
  buildReviewCommentContextRecord,
  relocateReviewComment,
  type ReviewCommentTarget,
} from "@t3tools/shared/reviewCommentFormat";
import * as Atom from "effect/reactivity/Atom";
import * as Schema from "effect/Schema";

import { clearWhenEnvironmentRemoved } from "../connection/environmentOwnedData.ts";
import { readDocumentFileMovedFromCache } from "../platform/documentFile.ts";
import { randomUUID, t3Platform } from "../platform/native.ts";
import { appAtomRegistry } from "./registry.ts";

/** A review comment waiting in the thread's draft: its chip and the record the chip names. */
export interface PendingReviewComment {
  readonly reference: string;
  readonly record: ReviewCommentContextRecord;
}

const COMMENTS_FILE = "review-comments.json";
const EMPTY: ReadonlyArray<PendingReviewComment> = [];

const ReviewCommentsDocument = Schema.Struct({
  version: Schema.Literal(1),
  comments: Schema.Record(Schema.String, Schema.Array(Schema.Unknown)),
});
const decodeDocument = Schema.decodeUnknownOption(Schema.fromJsonString(ReviewCommentsDocument));
const encodeDocument = Schema.encodeUnknownSync(Schema.fromJsonString(ReviewCommentsDocument));
const decodeRecord = Schema.decodeUnknownOption(ReviewCommentContextRecord);
const encodeRecord = Schema.encodeSync(ReviewCommentContextRecord);

const ThreadKey = Schema.Tuple([EnvironmentId, ThreadId]);
const decodeThreadKey = Schema.decodeUnknownOption(Schema.fromJsonString(ThreadKey));

const threadKey = (ref: ScopedThreadRef) => JSON.stringify([ref.environmentId, ref.threadId]);
const belongsToEnvironment = (key: string, environmentId: string) =>
  key.startsWith(`[${JSON.stringify(environmentId)},`);

const stateAtom = Atom.make<Readonly<Record<string, ReadonlyArray<PendingReviewComment>>>>({}).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:review-comments"),
);
const readyAtom = Atom.make(false).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:review-comments-ready"),
);

export const reviewCommentsReadyAtom = Atom.map(readyAtom, (ready) => ready);
export const reviewCommentThreadKeysAtom = Atom.map(stateAtom, (byThread) =>
  Object.entries(byThread).flatMap(([key, comments]) => {
    if (comments.length === 0) return [];
    const parsed = decodeThreadKey(key);
    if (parsed._tag === "None") return [];
    const [environmentId, threadId] = parsed.value;
    return [scopedThreadKey({ environmentId, threadId })];
  }),
);

const pendingFamily = Atom.family((key: string) =>
  Atom.map(stateAtom, (byThread) => byThread[key] ?? EMPTY).pipe(
    Atom.withLabel(`nitro:review-comments:${key}`),
  ),
);

// Comments this build cannot read, by thread. They are written back as they were read.
let unreadableRecords: Readonly<Record<string, ReadonlyArray<unknown>>> = {};
let loading: Promise<void> | undefined;
let readFailed = false;
let loaded = false;
const clearedBeforeLoad = new Set<string>();
const inFlight = new Map<string, { count: number }>();
let writes: Promise<void> = Promise.resolve();

function mergePendingComments(
  saved: ReadonlyArray<PendingReviewComment>,
  current: ReadonlyArray<PendingReviewComment>,
): ReadonlyArray<PendingReviewComment> {
  if (saved.length === 0) return current;
  if (current.length === 0) return saved;
  const merged = [...saved];
  for (const item of current) {
    const duplicate = saved.some(
      ({ record }) =>
        record.contextId === item.record.contextId ||
        (item.record.pullRequest !== undefined &&
          record.pullRequest?.url === item.record.pullRequest.url &&
          record.filePath === item.record.filePath),
    );
    if (!duplicate) merged.push(item);
  }
  return merged;
}

/** Rejects when the file could not be read, so no save replaces it. The next call reads again. */
function load(): Promise<void> {
  loading ??= Promise.resolve()
    .then(() => readDocumentFileMovedFromCache(t3Platform(), COMMENTS_FILE))
    .then((raw) => {
      const document = raw === undefined ? undefined : decodeDocument(raw);
      const current = appAtomRegistry.get(stateAtom);
      const next: Record<string, ReadonlyArray<PendingReviewComment>> = { ...current };
      let changed = false;
      if (document?._tag === "Some") {
        const unreadable: Record<string, ReadonlyArray<unknown>> = {};
        for (const [key, records] of Object.entries(document.value.comments)) {
          if (clearedBeforeLoad.has(key)) continue;
          const saved: PendingReviewComment[] = [];
          const unread: unknown[] = [];
          for (const value of records) {
            const decoded = decodeRecord(value);
            if (decoded._tag === "None") unread.push(value);
            else {
              const record = decoded.value;
              saved.push({ reference: formatComposerContextReference(record), record });
            }
          }
          if (unread.length > 0) unreadable[key] = unread;
          if (saved.length === 0) continue;
          next[key] = mergePendingComments(saved, current[key] ?? EMPTY);
          changed = true;
        }
        unreadableRecords = unreadable;
      }
      loaded = true;
      clearedBeforeLoad.clear();
      Atom.batch(() => {
        if (changed) appAtomRegistry.set(stateAtom, next);
        appAtomRegistry.set(readyAtom, true);
      });
      // Comments added since the failed read have not been written.
      if (readFailed && Object.keys(current).length > 0) void save();
    })
    .catch((cause: unknown) => {
      loading = undefined;
      readFailed = true;
      throw cause;
    });
  return loading;
}

function startLoad() {
  void load().catch(() => undefined);
}

function save(): Promise<void> {
  // After the read, so a save never drops comments the file holds.
  writes = writes
    .then(load)
    .then(() => {
      const comments: Record<string, ReadonlyArray<unknown>> = { ...unreadableRecords };
      for (const [key, items] of Object.entries(appAtomRegistry.get(stateAtom))) {
        if (items.length === 0) continue;
        comments[key] = [
          ...items.map((item) => encodeRecord(item.record)),
          ...(unreadableRecords[key] ?? []),
        ];
      }
      return t3Platform().writeDocumentFile(
        COMMENTS_FILE,
        encodeDocument({ version: 1, comments }),
      );
    })
    // A failed read or write leaves the comments in memory; the next edit tries again.
    .catch(() => undefined);
  return writes;
}

function readPending(key: string): ReadonlyArray<PendingReviewComment> {
  return appAtomRegistry.get(stateAtom)[key] ?? EMPTY;
}

function setPending(key: string, next: ReadonlyArray<PendingReviewComment>): void {
  startLoad();
  const current = appAtomRegistry.get(stateAtom);
  if (next.length === 0) {
    if (!(key in current)) return;
    const { [key]: _removed, ...rest } = current;
    appAtomRegistry.set(stateAtom, rest);
  } else {
    appAtomRegistry.set(stateAtom, { ...current, [key]: next });
  }
  void save();
}

/** Resolves once saved review comments have been read into memory, and rejects if they cannot be. */
export function waitForReviewCommentsLoaded(): Promise<void> {
  return load();
}

export function readPendingReviewComments(
  ref: ScopedThreadRef,
): ReadonlyArray<PendingReviewComment> {
  return readPending(threadKey(ref));
}

/** Moves `from`'s pending review comments onto an empty `to`, e.g. when a thread moves to another machine. */
export function moveReviewComments(from: ScopedThreadRef, to: ScopedThreadRef): void {
  const fromKey = threadKey(from);
  const toKey = threadKey(to);
  if (fromKey === toKey) return;
  const comments = readPending(fromKey);
  if (comments.length === 0) return;
  const current = appAtomRegistry.get(stateAtom);
  const { [fromKey]: _removed, ...rest } = current;
  appAtomRegistry.set(stateAtom, { ...rest, [toKey]: comments });
  void save();
}

/** The review comments the thread's next message carries, as apps/mobile adds them to its draft. */
export function pendingReviewCommentsAtom(ref: ScopedThreadRef) {
  startLoad();
  return pendingFamily(threadKey(ref));
}

const isReviewCommentContextRecord = Schema.is(ReviewCommentContextRecord);

/** Adds a comment on `target`; false when the draft already holds as many records as a message can. */
export function addReviewComment(
  ref: ScopedThreadRef,
  target: ReviewCommentTarget,
  comment: string,
): boolean {
  const key = threadKey(ref);
  const current = readPending(key);
  if (current.length + (inFlight.get(key)?.count ?? 0) >= COMPOSER_CONTEXT_MAX_RECORDS) {
    return false;
  }
  const baseRecord = buildReviewCommentContextRecord(target, comment);
  if (!isReviewCommentContextRecord(baseRecord)) return false;
  const { text, context } = reidentifyComposerContext(
    formatComposerContextReference(baseRecord),
    [baseRecord],
    randomUUID,
  );
  const record = context.records[0];
  if (!record || !isReviewCommentContextRecord(record)) return false;
  setPending(key, [...current, { reference: text.trim(), record }]);
  return true;
}

/** Adds a pull request's context chip once; false when the draft already holds as many as it can. */
export function addPullRequestContext(
  ref: ScopedThreadRef,
  record: ReviewCommentContextRecord,
): boolean {
  const key = threadKey(ref);
  const current = readPending(key);
  const attached = current.some(
    ({ record: existing }) =>
      existing.pullRequest?.url === record.pullRequest?.url &&
      existing.filePath === record.filePath,
  );
  if (attached) return true;
  if (current.length + (inFlight.get(key)?.count ?? 0) >= COMPOSER_CONTEXT_MAX_RECORDS) {
    return false;
  }
  setPending(key, [...current, { reference: formatComposerContextReference(record), record }]);
  return true;
}

/** Moves pending comments on `sectionId` onto the lines they quote in refreshed `files`. */
export function relocateReviewComments(
  ref: ScopedThreadRef,
  sectionId: string,
  files: ReadonlyArray<{
    readonly path: string;
    readonly rows: Parameters<typeof relocateReviewComment>[1];
  }>,
): void {
  const key = threadKey(ref);
  const current = readPending(key);
  let moved = false;
  const next = current.map((comment) => {
    if (comment.record.sectionId !== sectionId || comment.record.pullRequest !== undefined) {
      return comment;
    }
    const file = files.find((candidate) => candidate.path === comment.record.filePath);
    const record = file && relocateReviewComment(comment.record, file.rows);
    if (!record) return comment;
    moved = true;
    return { reference: formatComposerContextReference(record), record };
  });
  if (moved) setPending(key, next);
}

export function removeReviewComment(ref: ScopedThreadRef, contextId: string): void {
  const key = threadKey(ref);
  const current = readPending(key);
  const next = current.filter((comment) => comment.record.contextId !== contextId);
  if (next.length === current.length) return;
  setPending(key, next);
}

export function clearReviewComments(ref: ScopedThreadRef): void {
  const key = threadKey(ref);
  inFlight.delete(key);
  if (!loaded) {
    clearedBeforeLoad.add(key);
    void save();
  }
  setPending(key, EMPTY);
}

/**
 * Takes the pending comments for a send: the text with their chips after it, and their records.
 * When `contextIds` is given, only those captured comments are taken and newer ones stay pending.
 * `restore` puts them back when the send fails.
 */
export function takeReviewComments(
  ref: ScopedThreadRef,
  text: string,
  contextIds?: ReadonlySet<ComposerContextId>,
  otherRecordCount = 0,
) {
  const key = threadKey(ref);
  const current = readPending(key);
  // Loading the saved draft can uncover more accepted comments than one message can hold.
  const available = COMPOSER_CONTEXT_MAX_RECORDS - otherRecordCount;
  const comments: PendingReviewComment[] = [];
  const remaining: PendingReviewComment[] = [];
  for (const item of current) {
    if (comments.length < available && (!contextIds || contextIds.has(item.record.contextId))) {
      comments.push(item);
    } else {
      remaining.push(item);
    }
  }
  if (comments.length === 0) {
    return { text, context: undefined, restore: () => {}, commit: () => {} };
  }
  const reservation = inFlight.get(key) ?? { count: 0 };
  reservation.count += comments.length;
  inFlight.set(key, reservation);
  let settled = false;
  const finish = () => {
    if (settled || inFlight.get(key) !== reservation) return false;
    settled = true;
    reservation.count -= comments.length;
    if (reservation.count === 0) inFlight.delete(key);
    return true;
  };
  setPending(key, remaining);
  const context: OrchestrationMessageContext = {
    version: 1,
    records: comments.map((comment) => comment.record),
  };
  return {
    text: [text, ...comments.map((comment) => comment.reference)]
      .filter((part) => part.length > 0)
      .join("\n\n"),
    context,
    restore: () => {
      if (!finish()) return;
      const merged = [...comments, ...readPending(key)];
      const byId = new Map(merged.map((item) => [item.record.contextId, item]));
      setPending(key, [...byId.values()]);
    },
    commit: finish,
  };
}

clearWhenEnvironmentRemoved(async (environmentId) => {
  await load().catch(() => undefined);
  for (const key of inFlight.keys()) {
    if (belongsToEnvironment(key, environmentId)) inFlight.delete(key);
  }
  const current = appAtomRegistry.get(stateAtom);
  const next: Record<string, ReadonlyArray<PendingReviewComment>> = {};
  let changed = false;
  for (const [key, comments] of Object.entries(current)) {
    if (belongsToEnvironment(key, environmentId)) {
      changed = true;
      continue;
    }
    next[key] = comments;
  }
  const unreadable = Object.entries(unreadableRecords);
  const kept = unreadable.filter(([key]) => !belongsToEnvironment(key, environmentId));
  if (kept.length < unreadable.length) {
    unreadableRecords = Object.fromEntries(kept);
    changed = true;
  }
  if (!changed) return;
  appAtomRegistry.set(stateAtom, next);
  await save();
});
