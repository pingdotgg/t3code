import { msg } from "gt-i18n";
import { MarkedText, translatableMessage } from "../errors/translatable.ts";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { VcsStatusResult } from "@t3tools/contracts/git";
import {
  PullRequestActivity,
  PullRequestDetail as PullRequestDetailSchema,
  PullRequestPreview,
  PullRequestStack,
  PullRequestListResult,
  PullRequestChecks,
  PullRequestDiffResult,
  PullRequestChangeBreakdown,
  PullRequestFilesViewedResult,
  PullRequestLinkedThreadsResult,
  PullRequestOperationError,
  PullRequestSummary,
  pullRequestConversationThreads,
  type PullRequestActor,
  type PullRequestActionInput,
  type PullRequestCommentInput,
  type PullRequestConversationThread,
  type PullRequestListInput,
  type PullRequestListStatsInput,
  type PullRequestListStatsResult,
  type PullRequestUpdateInput,
  type PullRequestDetail,
  type PullRequestDiffInput,
  type PullRequestListEntry,
  type PullRequestRef,
  type PullRequestMergeMethod,
  type PullRequestLabel,
  type PullRequestLabelCandidateList,
  type PullRequestReviewerCandidate,
  type PullRequestReviewerCandidateList,
  type PullRequestReviewerRequestInput,
  type PullRequestThreadComment,
  type PullRequestThreadReplyInput,
  type PullRequestThreadResolutionInput,
  type PullRequestRefreshEvent,
  type PullRequestRefreshRepository,
  type PullRequestRefreshScope,
  type PullRequestState,
  type PullRequestSubscribeRefreshesInput,
} from "@t3tools/contracts/pullRequest";
import { PullRequestReviewGuideResult } from "@t3tools/contracts/pullRequestReviewGuide";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { persistPullRequestStats } from "./pullRequestStatsPersistence.ts";
import { persistQuery, type QueryPersistence } from "./queryPersistence.ts";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  type AtomCommand,
  awaitAtomResult,
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentQueryAtomFamily,
  queryPersistenceKey,
  type QueryAnswerHandler,
  revalidateOnMount,
} from "./runtime.ts";
import { createPullRequestRouter } from "./pullRequestRouting.ts";
import { resendAfterSocketLoss } from "../operations/commands.ts";
import * as PullRequestDiffLoader from "./pullRequestDiffHttp.ts";
import * as PullRequestRefreshes from "./pullRequestRefreshes.ts";
import type { PullRequestRefreshLog } from "./pullRequestRefreshes.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { canPerformPullRequestAction } from "../pullRequestActions.ts";
import {
  isSendingPullRequestComment,
  type LocalPullRequestComment,
} from "../pullRequestEditing.ts";
import { isStalePullRequestReply } from "../pullRequestReply.ts";
import { sourceControlClients } from "../sourceControlClients.ts";
import { reuseUnchanged } from "./serverConfigProjection.ts";
import { sameData } from "./sameData.ts";
import { createEnvironmentSessionAtoms } from "./session.ts";

export {
  type PullRequestDiffLoadError,
  PullRequestDiffCredentialRejectedError,
} from "./pullRequestDiffHttp.ts";
export * as PullRequestDiffLoader from "./pullRequestDiffHttp.ts";
export {
  appendPullRequestRefreshLog,
  EMPTY_PULL_REQUEST_REFRESH_LOG,
  type LinkedThreadRefreshError,
  type PullRequestRefreshError,
  type PullRequestRefreshLog,
} from "./pullRequestRefreshes.ts";
export * as PullRequestRefreshes from "./pullRequestRefreshes.ts";

/** @public Required to name the error in consumers' inferred pull request results. */
export class EnvironmentHttpConnectionNotReadyError extends Schema.TaggedError<EnvironmentHttpConnectionNotReadyError>()(
  "EnvironmentHttpConnectionNotReadyError",
  { message: Schema.String, i18nMessage: Schema.optionalKey(MarkedText) },
) {}

const LINKED_PULL_REQUEST_IDLE_TTL_MS = 5_000;
export const PULL_REQUEST_ACTIVITY_STALE_TIME_MS = 60_000;

function normalizePullRequestQuery<A>(
  query: (target: { readonly environmentId: EnvironmentId; readonly input: PullRequestRef }) => A,
) {
  return ({
    environmentId,
    input: { projectId, host, repository, number, allowStale, expectedAccountId },
  }: Parameters<typeof query>[0]) =>
    query({
      environmentId,
      input: {
        projectId,
        ...(host === undefined ? {} : { host }),
        repository,
        number,
        ...(allowStale === undefined ? {} : { allowStale }),
        ...(expectedAccountId === undefined ? {} : { expectedAccountId }),
      },
    });
}

function writableQuery<A, E>(
  source: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
  idleTtlMs = 5 * 60_000,
) {
  return Atom.writable(
    (get) => {
      const result = get(source);
      if (result._tag === "Success" && !result.waiting) return result;
      const previous = get.self<AsyncResult.AsyncResult<A, E>>();
      const value = Option.flatMap(previous, AsyncResult.value);
      if (Option.isNone(value)) return result;
      return result._tag === "Failure"
        ? AsyncResult.failureWithPrevious(result.cause, { previous, waiting: result.waiting })
        : AsyncResult.success<A, E>(value.value, result);
    },
    (context, value: AsyncResult.AsyncResult<A, E>) => context.setSelf(value),
    (refresh) => refresh(source),
  ).pipe(Atom.setIdleTTL(idleTtlMs));
}

function writableQueryFamily<A, E>(
  family: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: PullRequestRef;
  }) => Atom.Atom<AsyncResult.AsyncResult<A, E>>,
) {
  const writable = Atom.family((source: Atom.Atom<AsyncResult.AsyncResult<A, E>>) =>
    writableQuery(source),
  );
  return normalizePullRequestQuery((target) => writable(family(target)));
}

interface ActionReplyPatch {
  /** The read this reader is waiting on, if any. */
  readonly pendingRead: (registry: AtomRegistry.AtomRegistry) => object | undefined;
  readonly apply: (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    reference: PullRequestRef,
    reply: PullRequestSummary | undefined,
    readsBeforeSend: ReadonlySet<object>,
  ) => Effect.Effect<void>;
}

// Module-wide so readers built by separate factories, such as linked summaries, are patched too.
const actionReplyPatches = new WeakMap<object, ActionReplyPatch>();
// Readers that take a detail answer's merge verdict, applied when any client reads detail.
const detailObservers = new WeakMap<
  object,
  (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    reference: PullRequestRef,
    detail: PullRequestSummary,
  ) => void
>();

/** What a write in flight will change, shown by every reader until the host answers. */
export interface PullRequestPendingEdit {
  readonly reference: PullRequestRef;
  readonly state?: PullRequestState;
  readonly isDraft?: boolean;
  readonly autoMergeEnabled?: boolean;
  readonly title?: string;
  readonly body?: string;
  readonly labels?: {
    readonly applied: boolean;
    readonly labels: ReadonlyArray<PullRequestLabel>;
  };
  readonly thread?: { readonly id: string; readonly resolved: boolean };
  readonly reviewers?: {
    readonly requested: boolean;
    readonly people: ReadonlyArray<PullRequestReviewerCandidate>;
  };
  readonly comment?: {
    readonly threadId: string | undefined;
    readonly entry: LocalPullRequestComment | null;
    readonly known: Set<string>;
    /** Sent from a view that loaded later pages. The activity has only the first, so the view shows it. */
    readonly paged?: boolean;
  };
}

type EditedField = "state" | "isDraft" | "autoMergeEnabled" | "title" | "body";

interface EditableReader {
  readonly environmentId: EnvironmentId;
  readonly concerns: (reference: PullRequestRef) => boolean;
  readonly showsComments?: boolean;
  readonly refreshedByServer?: boolean;
  readonly rereads?: (value: never, edit: PullRequestPendingEdit) => boolean;
  readonly edit: (
    value: never,
    edits: ReadonlyArray<PullRequestPendingEdit>,
    pending?: ReadonlyArray<PullRequestPendingEdit>,
  ) => unknown;
}

// Module-wide like the reply patches, so separately built readers see the same writes.
export const pullRequestPendingEditsAtom = Atom.family((_environmentId: EnvironmentId | null) =>
  Atom.make<ReadonlyArray<PullRequestPendingEdit>>([]).pipe(Atom.keepAlive),
);
/** Apart from the other edits: only the activity shows comments, so lists and details skip them. */
export const pullRequestPendingCommentsAtom = Atom.family((_environmentId: EnvironmentId) =>
  Atom.make<ReadonlyArray<PullRequestPendingEdit>>([]).pipe(Atom.keepAlive),
);
const editableReaders = new WeakMap<object, EditableReader>();
const editedReaders = new WeakMap<object, object>();
const uneditedReaders = new WeakMap<object, object>();

const sameEdits = (
  previous: ReadonlyArray<PullRequestPendingEdit>,
  next: ReadonlyArray<PullRequestPendingEdit>,
) => previous.length === next.length && previous.every((edit, index) => edit === next[index]);

const pendingEditsByPullRequest = Atom.family((key: string) => {
  const [environmentId, reference] = JSON.parse(key) as [EnvironmentId, PullRequestRef];
  return Atom.make((get) =>
    get(pullRequestPendingEditsAtom(environmentId)).filter((edit) =>
      samePullRequest(reference, edit.reference),
    ),
  ).pipe(Atom.withEquality(sameEdits));
});
const noPendingEdits = Atom.make<ReadonlyArray<PullRequestPendingEdit>>([]);

export function pullRequestPendingEditsFor(
  environmentId: EnvironmentId | null,
  reference: PullRequestRef | null,
): Atom.Atom<ReadonlyArray<PullRequestPendingEdit>> {
  return environmentId === null || reference === null
    ? noPendingEdits
    : pendingEditsByPullRequest(JSON.stringify([environmentId, pullRequestReference(reference)]));
}

const commentsInFlight = Atom.family((key: string) => {
  const [environmentId, reference, threadId]: [EnvironmentId, PullRequestRef, string | null] =
    JSON.parse(key);
  return Atom.make(
    (get) =>
      get(pullRequestPendingCommentsAtom(environmentId)).find(
        ({ reference: commented, comment }) =>
          comment &&
          samePullRequest(reference, commented) &&
          (comment.threadId ?? null) === threadId &&
          (comment.entry === null || isSendingPullRequestComment(comment.entry)),
      )?.comment,
  );
});

export const pullRequestCommentInFlight = (
  { environmentId, input }: { environmentId: EnvironmentId; input: PullRequestRef },
  threadId?: string,
) => commentsInFlight(JSON.stringify([environmentId, pullRequestReference(input), threadId]));

const pagedReplies = Atom.family((key: string) => {
  const [environmentId, reference, threadId]: [EnvironmentId, PullRequestRef, string] =
    JSON.parse(key);
  return Atom.make((get) =>
    get(pullRequestPendingCommentsAtom(environmentId)).filter(
      ({ reference: commented, comment }) =>
        comment?.paged === true &&
        comment.threadId === threadId &&
        samePullRequest(reference, commented),
    ),
  ).pipe(Atom.withEquality(sameEdits));
});

/** Replies sent with `loadedComments`, for `withPagedReplies`. */
export const pullRequestPagedReplies = (
  { environmentId, input }: { environmentId: EnvironmentId; input: PullRequestRef },
  threadId: string,
) => pagedReplies(JSON.stringify([environmentId, pullRequestReference(input), threadId]));

export function pullRequestHostAnswer<A>(reader: Atom.Atom<A>): Atom.Atom<A> {
  return (uneditedReaders.get(reader) ?? reader) as Atom.Atom<A>;
}

function loadedValue<A>(registry: AtomRegistry.AtomRegistry, atom: Atom.Atom<unknown>) {
  return Option.flatMap(registry.getNodes().get(atom)?.valueOption() ?? Option.none(), (result) =>
    AsyncResult.value(result as AsyncResult.AsyncResult<A, unknown>),
  );
}

function clearDisabledAutoMerge<
  T extends Pick<PullRequestSummary, "autoMergeEnabled" | "autoMergeMethod" | "mergeQueue">,
>(value: T) {
  if (value.autoMergeEnabled !== false) return value;
  const { autoMergeMethod: _disarmed, mergeQueue: _dequeued, ...rest } = value;
  return rest;
}

function withEdit<T extends object>(
  value: T,
  edit: PullRequestPendingEdit,
  fields: ReadonlyArray<EditedField>,
): T {
  const held = value as Record<string, unknown>;
  const changed = fields.filter(
    (field) => edit[field] !== undefined && held[field] !== edit[field],
  );
  let next =
    changed.length === 0
      ? held
      : { ...held, ...Object.fromEntries(changed.map((field) => [field, edit[field]])) };
  if (
    edit.autoMergeEnabled === false &&
    (next.autoMergeMethod !== undefined || next.mergeQueue !== undefined)
  ) {
    const { autoMergeMethod: _disarmed, mergeQueue: _dequeued, ...withoutAutoMerge } = next;
    next = withoutAutoMerge;
  }
  return next as T;
}

function withLabelEdit<T extends { readonly labels: ReadonlyArray<PullRequestLabel> }>(
  value: T,
  edit: PullRequestPendingEdit,
): T {
  if (edit.labels === undefined) return value;
  const { applied, labels: changed } = edit.labels;
  const names = new Set(changed.map((label) => label.name));
  const labels = applied
    ? [
        ...value.labels,
        ...changed.filter((label) => !value.labels.some((held) => held.name === label.name)),
      ]
    : value.labels.filter((label) => !names.has(label.name));
  return labels.length === value.labels.length ? value : { ...value, labels };
}

function withLabelCandidateEdit(
  value: PullRequestLabelCandidateList,
  edit: PullRequestPendingEdit,
): PullRequestLabelCandidateList {
  if (edit.labels === undefined) return value;
  const { applied, labels } = edit.labels;
  let changed = false;
  const candidates = value.candidates.map((candidate) => {
    if (candidate.isApplied === applied || !labels.some((label) => label.name === candidate.name))
      return candidate;
    changed = true;
    return { ...candidate, isApplied: applied };
  });
  return changed ? { ...value, candidates } : value;
}

function withChangedThread(
  value: PullRequestActivity,
  changes: (thread: PullRequestConversationThread) => boolean,
  change: (
    thread: PullRequestConversationThread,
  ) => Partial<Pick<PullRequestConversationThread, "isResolved" | "comments" | "commentCount">>,
): PullRequestActivity {
  const apply = <T extends PullRequestConversationThread>(threads: ReadonlyArray<T>) =>
    threads.map((thread) => (changes(thread) ? { ...thread, ...change(thread) } : thread));
  if (!pullRequestConversationThreads(value).some(changes)) return value;
  return {
    ...value,
    reviewThreads: apply(value.reviewThreads),
    ...(value.overviewThreads === undefined
      ? {}
      : { overviewThreads: apply(value.overviewThreads) }),
  };
}

function withThreadEdit(
  value: PullRequestActivity,
  edit: PullRequestPendingEdit,
): PullRequestActivity {
  if (edit.thread === undefined) return value;
  const { id, resolved } = edit.thread;
  return withChangedThread(
    value,
    (thread) => thread.id === id && thread.isResolved !== resolved,
    () => ({ isResolved: resolved }),
  );
}

const sameLogin = (left: PullRequestActor, right: PullRequestActor) =>
  left.login.toLowerCase() === right.login.toLowerCase();

const commentText = (body: string) => body.trim().replace(/\s+/g, " ");

/** Host comment id to the id its pending copy was shown under, so the row does not remount. */
const sentPullRequestCommentIds = new Map<string, string>();
const SENT_COMMENT_IDS_KEPT = 100;

function keepSentCommentId(hostId: string, localId: string) {
  sentPullRequestCommentIds.set(hostId, localId);
  for (const oldest of sentPullRequestCommentIds.keys()) {
    if (sentPullRequestCommentIds.size <= SENT_COMMENT_IDS_KEPT) return;
    sentPullRequestCommentIds.delete(oldest);
  }
}

export const pullRequestCommentKey = (id: string) => sentPullRequestCommentIds.get(id) ?? id;

function commentsBeside(
  value: PullRequestActivity,
  threadId: string | undefined,
): ReadonlyArray<PullRequestThreadComment> {
  if (threadId === undefined) {
    const overview = (value.overviewThreads ?? []).map((thread) => thread.comments);
    const replies = new Set(overview.flatMap((comments) => comments.slice(1).map(({ id }) => id)));
    return [
      ...value.comments.filter(({ id, kind }) => kind === "issue-comment" && !replies.has(id)),
      ...overview.flatMap((comments) => comments.slice(0, 1)),
    ];
  }
  const threads = pullRequestConversationThreads(value);
  const thread = threads.find(({ id }) => id === threadId);
  if (thread === undefined) return [];
  const ids = new Set(thread.comments.map(({ id }) => id));
  if (!value.comments.some(({ id }) => ids.has(id))) return thread.comments;
  const threaded = new Set(threads.flatMap(({ comments }) => comments.map(({ id }) => id)));
  const replyKind = thread.path === null ? "issue-comment" : "review-comment";
  return [
    ...thread.comments,
    ...value.comments.filter(({ id, kind }) => kind === replyKind && !threaded.has(id)),
  ];
}

/**
 * Which host comment stands for which sent one. Commands return no id, hosts rewrite the text, and a
 * GitHub app comments under another login than the viewer's, so accepted comments match more loosely.
 */
function hostCopies(
  edits: ReadonlyArray<PullRequestPendingEdit>,
  beside: (threadId: string | undefined) => ReadonlyArray<PullRequestThreadComment>,
) {
  const copies = new Map<PullRequestPendingEdit, string>();
  const taken = new Set<string>();
  const unknown = new Map(
    edits.flatMap((edit) => {
      const { entry, known, threadId } = edit.comment ?? {};
      if (!entry) return [];
      return [[edit, beside(threadId).filter(({ id }) => !known?.has(id))] as const];
    }),
  );
  for (const { anyText = false, anyAuthor = false } of [
    {},
    { anyText: true },
    { anyAuthor: true },
  ]) {
    for (const [edit, comments] of unknown) {
      const entry = edit.comment?.entry;
      if (!entry || copies.has(edit) || ((anyText || anyAuthor) && entry.sending)) continue;
      const copy = comments.find(
        ({ id, author, body }) =>
          !taken.has(id) &&
          (anyAuthor || (author !== null && sameLogin(author, entry.author))) &&
          (anyText || commentText(body) === commentText(entry.body)),
      );
      if (copy === undefined) continue;
      copies.set(edit, copy.id);
      taken.add(copy.id);
    }
  }
  return copies;
}

/** Adds the replies in flight behind a thread's loaded comments, until those hold the host's copy. */
export function withPagedReplies(
  comments: ReadonlyArray<PullRequestThreadComment>,
  replies: ReadonlyArray<PullRequestPendingEdit>,
): ReadonlyArray<PullRequestThreadComment> {
  if (replies.length === 0) return comments;
  const copies = hostCopies(replies, () => comments);
  const added = replies.flatMap((reply) => {
    const entry = reply.comment?.entry;
    return !entry || copies.has(reply) ? [] : [entry];
  });
  return [...comments, ...added];
}

function withCommentEdit(
  value: PullRequestActivity,
  { comment }: PullRequestPendingEdit,
): PullRequestActivity {
  if (!comment?.entry) return value;
  const { threadId, entry } = comment;
  const commentCount = value.commentCount + 1;
  if (threadId === undefined)
    return { ...value, commentCount, comments: [...value.comments, entry] };
  const next = withChangedThread(
    value,
    (thread) => thread.id === threadId && !thread.nextCommentsCursor,
    (thread) => ({
      comments: [...thread.comments, entry],
      ...(thread.commentCount === undefined ? {} : { commentCount: thread.commentCount + 1 }),
    }),
  );
  return next === value ? value : { ...next, commentCount };
}

function withReviewerEdit<
  T extends { readonly reviewers?: ReadonlyArray<PullRequestActor> | undefined },
>(
  value: T,
  edit: PullRequestPendingEdit,
  keeps: (actor: PullRequestActor) => boolean = () => false,
): T {
  const held = value.reviewers;
  if (edit.reviewers === undefined || held === undefined) return value;
  const { requested, people } = edit.reviewers;
  const reviewers = requested
    ? [
        ...held,
        ...people
          .filter((person) => !held.some((actor) => sameLogin(actor, person)))
          .map(({ id: _id, kind: _kind, isRequested: _isRequested, ...actor }) => actor),
      ]
    : held.filter((actor) => !people.some((person) => sameLogin(actor, person)) || keeps(actor));
  return reviewers.length === held.length ? value : { ...value, reviewers };
}

const sameCandidate = (left: PullRequestReviewerCandidate, right: PullRequestReviewerCandidate) =>
  left.id === right.id && left.kind === right.kind;

function withReviewerCandidateEdit(
  value: PullRequestReviewerCandidateList,
  edit: PullRequestPendingEdit,
): PullRequestReviewerCandidateList {
  if (edit.reviewers === undefined) return value;
  const { requested, people } = edit.reviewers;
  const changes = (candidate: PullRequestReviewerCandidate) =>
    candidate.isRequested !== requested &&
    people.some((person) => sameCandidate(person, candidate));
  const added = requested
    ? people.filter(
        (person) => !value.candidates.some((candidate) => sameCandidate(person, candidate)),
      )
    : [];
  if (added.length === 0 && !value.candidates.some(changes)) return value;
  return {
    ...value,
    candidates: [
      ...added.map((person) => ({ ...person, isRequested: true })),
      ...value.candidates.map((candidate) =>
        changes(candidate) ? { ...candidate, isRequested: requested } : candidate,
      ),
    ],
  };
}

/**
 * The reader with every write in flight for its pull request applied. Writes go to the reader
 * underneath, so a refused edit never stays behind in what the host said.
 */
function editedQuery<A, E>(
  inner: Atom.Writable<AsyncResult.AsyncResult<A, E>>,
  reader: Omit<EditableReader, "edit"> & {
    readonly edit: (
      value: A,
      edits: ReadonlyArray<PullRequestPendingEdit>,
      pending?: ReadonlyArray<PullRequestPendingEdit>,
    ) => A;
  },
  idleTtlMs = 5 * 60_000,
): Atom.Writable<AsyncResult.AsyncResult<A, E>> {
  const existing = editedReaders.get(inner);
  if (existing !== undefined) return existing as Atom.Writable<AsyncResult.AsyncResult<A, E>>;
  const shown = Atom.writable(
    (get) => {
      const result = get(inner);
      const edits = [
        ...get(pullRequestPendingEditsAtom(reader.environmentId)),
        ...(reader.showsComments ? get(pullRequestPendingCommentsAtom(reader.environmentId)) : []),
      ].filter((edit) => !edit.comment?.paged && reader.concerns(edit.reference));
      const value = AsyncResult.value(result);
      if (Option.isNone(value)) return result;
      const next = reader.edit(value.value, edits);
      return next === value.value ? result : AsyncResult.map(result, () => next);
    },
    (context, value: AsyncResult.AsyncResult<A, E>) => context.set(inner, value),
    (refresh) => refresh(inner),
  ).pipe(Atom.setIdleTTL(idleTtlMs));
  editableReaders.set(inner, reader as EditableReader);
  editedReaders.set(inner, shown);
  uneditedReaders.set(shown, inner);
  return shown;
}

/** Shows the command's edit from the click until it settles, queued behind others or not. */
function showWhileInFlight<Target extends { readonly environmentId: EnvironmentId }, A, E, C>(
  command: C & AtomCommand<Target, A, E>,
  editOf: (registry: AtomRegistry.AtomRegistry, target: Target) => PullRequestPendingEdit | null,
): C {
  return {
    ...command,
    run: (registry, target) =>
      Effect.suspend(() => {
        const edit = editOf(registry, target);
        if (edit === null) return command.run(registry, target);
        const edits = (edit.comment ? pullRequestPendingCommentsAtom : pullRequestPendingEditsAtom)(
          target.environmentId,
        );
        const replace = (
          held: PullRequestPendingEdit,
          next: ReadonlyArray<PullRequestPendingEdit> = [],
        ) =>
          Effect.sync(() =>
            registry.update(edits, (current) =>
              current.includes(held)
                ? current.flatMap((entry) => (entry === held ? next : [entry]))
                : current,
            ),
          );
        return Effect.acquireUseRelease(
          Effect.sync(() => registry.update(edits, (current) => [...current, edit])),
          () => command.run(registry, target),
          (_edits, exit) => {
            const { comment } = edit;
            if (!comment?.entry || Exit.isFailure(exit)) return replace(edit);
            const entry = { ...comment.entry, sending: false };
            const accepted = { ...edit, comment: { ...comment, entry } };
            return replace(edit, [accepted]).pipe(
              Effect.andThen(Effect.forkDetach(Effect.delay(replace(accepted), "1 minute"))),
              Effect.asVoid,
            );
          },
        );
      }),
  } satisfies AtomCommand<Target, A, E>;
}

/** Keeps an accepted edit in loaded readers once it stops being in flight. */
function settleEdit(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  edit: PullRequestPendingEdit | null,
  readsAfterWrite = false,
  committed = false,
) {
  if (edit === null) return;
  const pending = registry.get(pullRequestPendingEditsAtom(environmentId));
  for (const atom of registry.getNodes().keys()) {
    const reader = typeof atom === "string" ? undefined : editableReaders.get(atom);
    if (reader?.environmentId !== environmentId || !reader.concerns(edit.reference)) continue;
    const shown = loadedValue<never>(registry, atom as Atom.Atom<unknown>);
    const writable = atom as Atom.Writable<AsyncResult.AsyncResult<never, unknown>>;
    const unchanged =
      Option.isSome(shown) && reader.edit(shown.value, [edit], pending) === shown.value;
    const lacking = Option.isSome(shown) && reader.rereads?.(shown.value, edit) === true;
    if (unchanged && !lacking) continue;
    const { waiting } = registry.get(writable);
    // A read still waiting may predate the write, unless the caller started it after the commit.
    const announced = committed && reader.refreshedByServer === true;
    if (lacking || (announced ? !waiting : !readsAfterWrite && waiting)) registry.refresh(writable);
    if (Option.isNone(shown)) continue;
    registry.update(
      writable,
      AsyncResult.map((value) => reader.edit(value, [edit], pending) as never),
    );
  }
}

type CommentTarget = {
  readonly environmentId: EnvironmentId;
  readonly input: PullRequestCommentInput & {
    readonly threadId?: string;
    readonly loadedComments?: ReadonlyArray<PullRequestThreadComment> | undefined;
  };
};

function settleComments(
  registry: AtomRegistry.AtomRegistry,
  target: { readonly environmentId: EnvironmentId; readonly input: PullRequestRef },
  shown: Option.Option<PullRequestActivity>,
  answer: PullRequestActivity,
) {
  const pending = pullRequestPendingCommentsAtom(target.environmentId);
  const sent = registry
    .get(pending)
    .filter((edit) => !edit.comment?.paged && samePullRequest(target.input, edit.reference));
  if (sent.length === 0) return;
  const answered = new Set<PullRequestPendingEdit>();
  for (const [edit] of Option.isSome(shown)
    ? hostCopies(sent, (threadId) => commentsBeside(shown.value, threadId))
    : [])
    if (edit.comment?.entry?.sending === false) answered.add(edit);
  if (answered.size > 0)
    registry.update(pending, (edits) => edits.filter((edit) => !answered.has(edit)));
  const unanswered = sent.filter((edit) => !answered.has(edit));
  for (const [edit, copy] of hostCopies(unanswered, (threadId) =>
    commentsBeside(answer, threadId),
  )) {
    if (edit.comment?.entry) keepSentCommentId(copy, edit.comment.entry.id);
    for (const other of unanswered) if (other !== edit) other.comment?.known.add(copy);
  }
}

export type PullRequestArtifactSelection = {
  readonly revision: string;
  readonly page: number;
  readonly expanded: number | null;
};

export function pullRequestArtifactPage(
  target: { readonly environmentId: EnvironmentId; readonly input: PullRequestRef },
  pr: PullRequestDetail | null,
  selection: PullRequestArtifactSelection | null,
) {
  if (!pr?.capabilities.artifacts) return null;
  const url = sourceControlClients.get(pr.provider).changeRequestArtifactsUrl?.(pr.url);
  if (!url) return null;
  const revision = `${url}:${pr.headSha}`;
  const current = selection?.revision === revision ? selection : null;
  return {
    url,
    provider: pr.provider,
    revision,
    expanded: current?.expanded ?? null,
    target: {
      environmentId: target.environmentId,
      input: { ...target.input, headSha: pr.headSha, page: current?.page ?? 1 },
    },
  };
}

export type PullRequestArtifactPage = NonNullable<ReturnType<typeof pullRequestArtifactPage>>;

function pullRequestReference(input: PullRequestRef): PullRequestRef {
  const { projectId, host, repository, number, expectedAccountId } = input;
  return {
    projectId,
    ...(host === undefined ? {} : { host }),
    repository,
    number,
    ...(expectedAccountId === undefined ? {} : { expectedAccountId }),
  };
}

/** What an action changes, left out where only the host knows, as when a queue takes a merge. */
function actionEdit(input: PullRequestActionInput): PullRequestPendingEdit | null {
  if (input.stackNumber !== undefined) return null;
  const reference = pullRequestReference(input);
  switch (input.action) {
    case "close":
      return { reference, state: "closed" };
    case "reopen":
      return { reference, state: "open" };
    case "ready":
      return { reference, isDraft: false };
    case "draft":
      return { reference, isDraft: true };
    case "enable-auto-merge":
      return { reference, autoMergeEnabled: true };
    case "disable-auto-merge":
      return { reference, autoMergeEnabled: false };
    default:
      return null;
  }
}

function updateEdit(input: PullRequestUpdateInput): PullRequestPendingEdit | null {
  if (input.title === undefined && input.body === undefined) return null;
  return {
    reference: pullRequestReference(input),
    ...(input.title === undefined ? {} : { title: input.title }),
    ...(input.body === undefined ? {} : { body: input.body }),
  };
}

function threadEdit(input: PullRequestThreadResolutionInput): PullRequestPendingEdit {
  return {
    reference: pullRequestReference(input),
    thread: { id: input.threadId, resolved: input.resolved },
  };
}

type ReviewerRequestInput = Omit<PullRequestReviewerRequestInput, "reviewers"> & {
  readonly reviewers: ReadonlyArray<
    PullRequestReviewerRequestInput["reviewers"][number] | PullRequestReviewerCandidate
  >;
};

/** A typed reviewer has only an id: the login of somebody shown, or a stand-in until the host answers. */
function reviewerEdit(
  input: ReviewerRequestInput,
  shown: ReadonlyArray<PullRequestActor>,
): PullRequestPendingEdit | null {
  const people = input.reviewers.flatMap(
    (reviewer): ReadonlyArray<PullRequestReviewerCandidate> => {
      if ("login" in reviewer) return [reviewer];
      const actor =
        shown.find(({ login }) => login.toLowerCase() === reviewer.id.toLowerCase()) ??
        (input.requested ? { login: reviewer.id, name: null, avatarUrl: null } : undefined);
      return actor === undefined ? [] : [{ ...actor, ...reviewer, isRequested: input.requested }];
    },
  );
  return people.length === 0
    ? null
    : {
        reference: pullRequestReference(input),
        reviewers: { requested: input.requested, people },
      };
}

function samePullRequest(reader: PullRequestRef, acted: PullRequestRef) {
  return (
    reader.projectId === acted.projectId &&
    // A missing host is not a wildcard: one project can reach the same repository on two hosts.
    reader.host?.toLowerCase() === acted.host?.toLowerCase() &&
    reader.repository.toLowerCase() === acted.repository.toLowerCase() &&
    reader.number === acted.number &&
    reader.expectedAccountId === acted.expectedAccountId
  );
}

type PullRequestStatusOrder = Pick<PullRequestSummary, "state" | "updatedAt" | "observedAt">;

/** Positive when `incoming` is the newer answer: merged is final, then the host's date, then arrival. */
export function comparePullRequestSummaries(
  current: PullRequestStatusOrder,
  incoming: PullRequestStatusOrder,
): number {
  const merged = Number(incoming.state === "merged") - Number(current.state === "merged");
  if (merged !== 0) return merged;
  const updated = Date.parse(incoming.updatedAt) - Date.parse(current.updatedAt);
  if (updated !== 0) return updated;
  if (current.observedAt === undefined && incoming.observedAt === undefined) return 0;
  return (incoming.observedAt ?? -Infinity) - (current.observedAt ?? -Infinity);
}

export function newestPullRequestSummary(
  current: PullRequestSummary | null,
  observed: PullRequestSummary | null,
): PullRequestSummary | null {
  if (current === null) return observed;
  if (observed === null) return current;
  return comparePullRequestSummaries(current, observed) >= 0 ? observed : current;
}

export type ObservedPullRequestStatus = Pick<
  PullRequestSummary,
  "state" | "isDraft" | "title" | "updatedAt"
>;

/**
 * Overlays each saved link snapshot with a host answer at least as new, so a pull request that
 * merged since the thread last synced its links shows it. Returns `links` when nothing changes.
 */
export function reconcileThreadPullRequestSnapshots(
  links: ReadonlyArray<ThreadPullRequestLink>,
  observed: (link: ThreadPullRequestLink) => ObservedPullRequestStatus | undefined,
): ReadonlyArray<ThreadPullRequestLink> {
  let changed = false;
  const next = links.map((link) => {
    const snapshot = link.snapshot;
    const answer = observed(link);
    if (snapshot === null || answer === undefined) return link;
    // Undated snapshots still count, so a saved merged state is never replaced by an open one.
    const saved = {
      state: snapshot.state,
      updatedAt: snapshot.updatedAt ?? "1970-01-01T00:00:00.000Z",
    };
    if (comparePullRequestSummaries(saved, answer) < 0) return link;
    const isDraft = answer.isDraft ?? snapshot.isDraft;
    if (
      answer.state === snapshot.state &&
      isDraft === snapshot.isDraft &&
      answer.title === snapshot.title
    )
      return link;
    changed = true;
    return {
      ...link,
      snapshot: {
        ...snapshot,
        state: answer.state,
        isDraft,
        title: answer.title,
        updatedAt: answer.updatedAt,
      },
    };
  });
  return changed ? next : links;
}

export function applyPullRequestSummaryEdits(
  reference: PullRequestRef | null,
  summary: PullRequestSummary | null,
  edits: ReadonlyArray<PullRequestPendingEdit>,
): PullRequestSummary | null {
  if (reference === null || summary === null) return summary;
  return edits.reduce(
    (current, edit) =>
      samePullRequest(reference, edit.reference)
        ? withEdit(current, edit, ["state", "isDraft", "autoMergeEnabled", "title"])
        : current,
    summary,
  );
}

function pickDefined<T extends object, K extends keyof T>(
  source: T,
  keys: ReadonlyArray<K>,
): { [P in K]?: Exclude<T[P], undefined> } {
  const picked: { [P in K]?: T[P] } = {};
  for (const key of keys) if (source[key] !== undefined) picked[key] = source[key];
  return picked as { [P in K]?: Exclude<T[P], undefined> };
}

function listAccepts(input: PullRequestListInput, state: string, isDraft: boolean | undefined) {
  const draft = input.filters?.draft;
  return (
    (input.state === "all" || input.state === state) &&
    (draft !== "only" || isDraft !== false) &&
    (draft !== "hide" || isDraft !== true)
  );
}

function listKeeps(
  input: PullRequestListInput,
  entry: PullRequestListEntry,
  pending: ReadonlyArray<PullRequestPendingEdit>,
) {
  if (listAccepts(input, entry.state, entry.isDraft)) return true;
  const edited = pending.reduce(
    (current, edit) =>
      samePullRequest(entry, edit.reference)
        ? withEdit(current, edit, ["state", "isDraft"])
        : current,
    entry,
  );
  return edited !== entry && listAccepts(input, edited.state, edited.isDraft);
}

/**
 * Listing rows with an action's reply applied, the same array when it changes none, and `refresh`
 * when the reply adds the pull request to a listing, which only a read can place.
 */
export function patchPullRequestListEntries<Entry extends PullRequestListEntry>(
  input: PullRequestListInput,
  entries: ReadonlyArray<Entry>,
  reference: PullRequestRef,
  reply: PullRequestSummary,
  pending: ReadonlyArray<PullRequestPendingEdit> = [],
): ReadonlyArray<Entry> | "refresh" {
  let found = false;
  let changed = false;
  const patched = entries.flatMap((entry): Entry[] => {
    if (!samePullRequest(entry, reference)) return [entry];
    found = true;
    if (isStalePullRequestReply(entry, reply)) return [entry];
    changed = true;
    const next = {
      ...entry,
      ...pickDefined(reply, [
        "title",
        "url",
        "author",
        "headBranch",
        "baseBranch",
        "state",
        "isDraft",
        "mergeability",
        "updatedAt",
      ]),
    };
    return listKeeps(input, next, pending) ? [next] : [];
  });
  if (!found) {
    return input.cursors === undefined && listAccepts(input, reply.state, reply.isDraft)
      ? "refresh"
      : entries;
  }
  return changed
    ? patched.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    : entries;
}

/**
 * Whether a row should take a detail read's merge verdict: hosts calculate it lazily, so a list
 * read can say unknown while a later detail read of the same open pull request knows.
 */
export function acceptsObservedMergeability(
  entry: PullRequestListEntry,
  observed: Pick<
    PullRequestSummary,
    "state" | "mergeability" | "headBranch" | "baseBranch" | "updatedAt" | "observedAt"
  >,
): boolean {
  if (
    entry.state !== "open" ||
    observed.state !== "open" ||
    observed.mergeability === undefined ||
    observed.mergeability === "unknown" ||
    observed.mergeability === entry.mergeability ||
    observed.headBranch !== entry.headBranch ||
    observed.baseBranch !== entry.baseBranch
  )
    return false;
  // Without server timestamps the observation is the later arrival.
  const order = comparePullRequestSummaries(entry, observed);
  return order > 0 || (order === 0 && entry.observedAt === undefined);
}

/** Listing rows with a detail read's newer merge verdict; the same array when none change. */
export function withObservedPullRequestMergeability<Entry extends PullRequestListEntry>(
  entries: ReadonlyArray<Entry>,
  reference: PullRequestRef,
  observed: PullRequestSummary,
): ReadonlyArray<Entry> {
  let changed = false;
  const next = entries.map((entry) => {
    if (
      !samePullRequest(entry, reference) ||
      observed.mergeability === undefined ||
      !acceptsObservedMergeability(entry, observed)
    )
      return entry;
    changed = true;
    return { ...entry, mergeability: observed.mergeability };
  });
  return changed ? next : entries;
}

function editPullRequestListEntries<Entry extends PullRequestListEntry>(
  input: PullRequestListInput,
  entries: ReadonlyArray<Entry>,
  edits: ReadonlyArray<PullRequestPendingEdit>,
  pending = edits,
): ReadonlyArray<Entry> {
  let changed = false;
  const edited = entries.flatMap((entry): Entry[] => {
    const next = edits.reduce(
      (current, edit) =>
        samePullRequest(entry, edit.reference)
          ? withLabelEdit(withEdit(current, edit, ["state", "isDraft", "title"]), edit)
          : current,
      entry,
    );
    if (next === entry && listAccepts(input, next.state, next.isDraft)) return [entry];
    changed = true;
    return listKeeps(input, next, pending) ? [next] : [];
  });
  return changed ? edited : entries;
}

export function editHeldPullRequestListEntries<Entry extends PullRequestListEntry>(
  input: PullRequestListInput,
  entries: ReadonlyArray<Entry>,
  editsOf: (entry: Entry) => ReadonlyArray<PullRequestPendingEdit>,
  pending?: ReadonlyArray<PullRequestPendingEdit>,
): ReadonlyArray<Entry> {
  let changed = false;
  const shown = entries.flatMap((entry) => {
    const edits = editsOf(entry);
    const next = editPullRequestListEntries(input, [entry], edits, pending);
    if (next[0] !== entry) changed = true;
    return next;
  });
  return changed ? shown : entries;
}

export function heldPullRequestListEntriesAtom<Entry extends PullRequestListEntry>(
  environmentId: EnvironmentId,
  input: PullRequestListInput,
  entries: ReadonlyArray<Entry>,
) {
  return actionPatchedQuery(() => Atom.make(AsyncResult.success(entries)), {
    label: "pull-requests:held-list-entries",
    concerns: (_input: PullRequestListInput, reference) =>
      entries.some((entry) => samePullRequest(entry, reference)),
    edit: editPullRequestListEntries<Entry>,
    patch: patchPullRequestListEntries<Entry>,
  })({ environmentId, input });
}

function patchListWithReply(
  input: PullRequestListInput,
  value: PullRequestListResult,
  reference: PullRequestRef,
  reply: PullRequestSummary,
  pending: ReadonlyArray<PullRequestPendingEdit>,
): PullRequestListResult | "refresh" {
  const entries = patchPullRequestListEntries(input, value.entries, reference, reply, pending);
  if (entries === "refresh") return entries;
  return entries === value.entries ? value : { ...value, entries };
}

/**
 * The query atom for one target, writable so an action's reply can replace what it shows. The
 * patch is saved and announced the way an answer would be, so cold starts and snapshots see it.
 */
function actionPatchedQuery<Input, A, E>(
  source: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: Input;
  }) => Atom.Atom<AsyncResult.AsyncResult<A, E>>,
  options: {
    readonly label: string;
    readonly persistence?: QueryPersistence<A> | undefined;
    readonly onAnswer?: QueryAnswerHandler<Input, A> | undefined;
    readonly idleTtlMs?: number | undefined;
    readonly concerns: (input: Input, reference: PullRequestRef) => boolean;
    readonly patch: (
      input: Input,
      value: A,
      reference: PullRequestRef,
      reply: PullRequestSummary,
      pending: ReadonlyArray<PullRequestPendingEdit>,
    ) => A | "refresh";
    /** Applies a server detail answer of a pull request this reader concerns. */
    readonly observeDetail?: (value: A, reference: PullRequestRef, detail: PullRequestSummary) => A;
    /** Fields the reply lacks also changed, so the patched value shows while a read fetches them. */
    readonly rereads?: (value: A, reply: PullRequestSummary) => boolean;
    /** Re-read when the host's reply did not carry the pull request. */
    readonly rereadWithoutReply?: boolean;
    /** False for reads the refresh stream does not restart; defaults to true. */
    readonly refreshedByServer?: (input: Input) => boolean;
    /** Shows a write in flight; absent where the reader holds nothing such a write changes. */
    readonly edit?: (
      input: Input,
      value: A,
      edits: ReadonlyArray<PullRequestPendingEdit>,
      pending?: ReadonlyArray<PullRequestPendingEdit>,
    ) => A;
  },
) {
  const writable = Atom.family((atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>) =>
    writableQuery(atom, options.idleTtlMs),
  );
  return (target: { readonly environmentId: EnvironmentId; readonly input: Input }) => {
    const query = source(target);
    const atom = writable(query);
    const edit = options.edit;
    const reader =
      edit === undefined
        ? atom
        : editedQuery(
            atom,
            {
              environmentId: target.environmentId,
              concerns: (reference) => options.concerns(target.input, reference),
              refreshedByServer: options.refreshedByServer?.(target.input) !== false,
              edit: (value, edits, pending) => edit(target.input, value, edits, pending),
            },
            options.idleTtlMs,
          );
    if (actionReplyPatches.has(atom)) return reader;
    const observeDetail = options.observeDetail;
    if (observeDetail !== undefined) {
      detailObservers.set(atom, (registry, environmentId, reference, detail) => {
        if (environmentId !== target.environmentId || !options.concerns(target.input, reference))
          return;
        const shown = loadedValue<A>(registry, atom);
        if (Option.isNone(shown)) return;
        const next = observeDetail(shown.value, reference, detail);
        if (next !== shown.value)
          registry.update(
            atom,
            AsyncResult.map(() => next),
          );
      });
    }
    const pendingRead = (registry: AtomRegistry.AtomRegistry) => {
      const result = Option.getOrUndefined(
        registry.getNodes().get(query)?.valueOption() ?? Option.none(),
      ) as AsyncResult.AsyncResult<A, E> | undefined;
      return result?.waiting === true ? result : undefined;
    };
    actionReplyPatches.set(atom, {
      pendingRead,
      apply: Effect.fnUntraced(
        function* (registry, environmentId, reference, reply, readsBeforeSend) {
          if (environmentId !== target.environmentId || !options.concerns(target.input, reference))
            return;
          const pending = pendingRead(registry);
          // A read sent before the action may miss its result, and so may one sent before the host
          // committed. The server's post-commit refresh restarts that one, but not a read outside
          // its stream, whose re-read need not even show as waiting, so a mounted one the reply
          // changes restarts here.
          const unrefreshed = options.refreshedByServer?.(target.input) === false;
          const freshRead = pending !== undefined && !unrefreshed && !readsBeforeSend.has(pending);
          const reread = () => (freshRead ? undefined : registry.refresh(atom));
          if (reply === undefined) {
            return options.rereadWithoutReply === true ? reread() : undefined;
          }
          const shown = Option.flatMap(
            registry.getNodes().get(atom)?.valueOption() ?? Option.none(),
            (current: AsyncResult.AsyncResult<A, E>) => AsyncResult.value(current),
          );
          if (Option.isNone(shown)) return reread();
          const patched = options.patch(
            target.input,
            shown.value,
            reference,
            reply,
            registry.get(pullRequestPendingEditsAtom(environmentId)),
          );
          if (patched === "refresh") return reread();
          const lacking = options.rereads?.(shown.value, reply) === true;
          const next = reuseUnchanged(shown.value, patched);
          if (next === shown.value)
            return lacking || (unrefreshed && pending !== undefined) ? reread() : undefined;
          yield* options.onAnswer?.(target, next, registry) ?? Effect.void;
          const mounted = [atom, reader].some(
            (shownBy) => (registry.getNodes().get(shownBy)?.listeners.size ?? 0) > 0,
          );
          if (!freshRead && (pending !== undefined || lacking || (unrefreshed && mounted)))
            registry.refresh(atom);
          registry.update(
            atom,
            AsyncResult.map(() => next),
          );
          if (options.persistence !== undefined) {
            yield* options.persistence.save(
              environmentId,
              queryPersistenceKey(options.label, target.input),
              next,
            );
          }
        },
      ),
    });
    return reader;
  };
}

type PullRequestRefreshRuntime<R, E> = Atom.AtomRuntime<
  EnvironmentRegistry | PullRequestRefreshes.PullRequestRefreshes | R,
  E
>;

export interface ScopedPullRequestRefreshState {
  readonly scannedRevision: number;
  readonly matchingRevision: number;
}

export function advanceScopedPullRequestRefreshState(
  previous: ScopedPullRequestRefreshState | undefined,
  log: PullRequestRefreshLog,
  matches: (event: PullRequestRefreshEvent) => boolean,
): ScopedPullRequestRefreshState {
  if (log.latestRevision === 0) {
    return previous ?? { scannedRevision: 0, matchingRevision: 0 };
  }
  if (previous === undefined) {
    let matching = 0;
    for (const event of log.events) {
      if (matches(event)) matching = event.revision;
    }
    return {
      scannedRevision: log.latestRevision,
      matchingRevision: matching === 0 ? log.evictedRevision : matching,
    };
  }
  if (log.latestRevision <= previous.scannedRevision) {
    return previous;
  }
  if (log.evictedRevision > previous.scannedRevision) {
    return {
      scannedRevision: log.latestRevision,
      matchingRevision: log.latestRevision,
    };
  }
  let matching = previous.matchingRevision;
  for (const event of log.events) {
    if (event.revision > previous.scannedRevision && matches(event)) {
      matching = event.revision;
    }
  }
  return {
    scannedRevision: log.latestRevision,
    matchingRevision: matching,
  };
}

function samePullRequestRepository(
  left: Pick<PullRequestRef, "host" | "repository">,
  right: Pick<PullRequestRef, "host" | "repository">,
): boolean {
  const leftRepo = left.repository.toLowerCase();
  const rightRepo = right.repository.toLowerCase();
  const leftHost = left.host?.toLowerCase();
  const rightHost = right.host?.toLowerCase();
  if (
    leftRepo === rightRepo &&
    (leftHost === undefined || rightHost === undefined || leftHost === rightHost)
  ) {
    return true;
  }
  if (leftHost !== undefined && rightHost !== undefined) {
    return (
      sourceControlClients.canonicalRepositoryKey(`${leftHost}/${leftRepo}`) ===
      sourceControlClients.canonicalRepositoryKey(`${rightHost}/${rightRepo}`)
    );
  }
  return false;
}

function scopeMatchesRepository(
  repositories: ReadonlyArray<PullRequestRefreshRepository>,
  target: Pick<PullRequestRef, "host" | "repository">,
): boolean {
  return repositories.some((entry) => samePullRequestRepository(entry, target));
}

function scopeMatchesProject(
  scope: PullRequestRefreshScope,
  projectId: ProjectId,
  resolvedProjectId?: ProjectId,
): boolean {
  if (scope.projectIds !== undefined) {
    return (
      scope.projectIds.includes(projectId) ||
      (resolvedProjectId !== undefined && scope.projectIds.includes(resolvedProjectId))
    );
  }
  if (scope.projectId !== undefined) {
    return (
      scope.projectId === projectId ||
      (resolvedProjectId !== undefined && scope.projectId === resolvedProjectId)
    );
  }
  return true;
}

function scopeMatchesUnknownServingHost(
  scope: PullRequestRefreshScope,
  target: Pick<PullRequestRef, "host">,
): boolean {
  if (target.host === undefined) return false;
  if (scope.repositories === undefined || scope.repositories.length === 0) {
    return true;
  }
  const targetHost = target.host.toLowerCase();
  return scope.repositories.some((entry) => entry.host.toLowerCase() === targetHost);
}

export function pullRequestRefreshMatchesRef(
  event: PullRequestRefreshEvent,
  target: PullRequestRef,
  resolvedProjectId?: ProjectId,
): boolean {
  const scope = event.scope;
  if (scope === undefined) return true;
  if (scope.reference !== undefined) {
    if (scope.reference.number !== target.number) return false;
    if (samePullRequestRepository(scope.reference, target)) {
      return true;
    }
    return scope.repositories !== undefined && scopeMatchesRepository(scope.repositories, target);
  }
  if (scope.repositories !== undefined && scopeMatchesRepository(scope.repositories, target)) {
    return true;
  }
  if (scope.projectIds !== undefined || scope.projectId !== undefined) {
    if (scopeMatchesProject(scope, target.projectId, resolvedProjectId)) {
      return true;
    }
    // Without a known serving project, cross-project reads can route through any same-host checkout.
    if (resolvedProjectId === undefined) {
      return scopeMatchesUnknownServingHost(scope, target);
    }
    return false;
  }
  return true;
}

export function pullRequestRefreshMatchesStack(
  event: PullRequestRefreshEvent,
  target: PullRequestRef,
  resolvedProjectId?: ProjectId,
): boolean {
  const scope = event.scope;
  if (scope === undefined) return true;
  if (scope.reference !== undefined) {
    if (
      samePullRequestRepository(scope.reference, target) ||
      (scope.repositories !== undefined && scopeMatchesRepository(scope.repositories, target))
    ) {
      return true;
    }
    if (scope.projectIds !== undefined) {
      return (
        scope.projectIds.includes(target.projectId) ||
        (resolvedProjectId !== undefined && scope.projectIds.includes(resolvedProjectId))
      );
    }
    return (
      scope.reference.projectId === target.projectId ||
      (resolvedProjectId !== undefined && scope.reference.projectId === resolvedProjectId)
    );
  }
  if (scope.repositories !== undefined && scopeMatchesRepository(scope.repositories, target)) {
    return true;
  }
  if (scope.projectIds !== undefined || scope.projectId !== undefined) {
    if (scopeMatchesProject(scope, target.projectId, resolvedProjectId)) {
      return true;
    }
    // Without a known serving project, cross-project reads can route through any same-host checkout.
    if (resolvedProjectId === undefined) {
      return scopeMatchesUnknownServingHost(scope, target);
    }
    return false;
  }
  return true;
}

export function pullRequestRefreshMatchesList(
  event: PullRequestRefreshEvent,
  input: Pick<PullRequestListInput, "projectId" | "projectIds" | "host">,
): boolean {
  // Plain non-push turns leave server `listingsEpoch` untouched, so re-reading lists only re-transfers cached bytes.
  if (event.reason === "turn") return false;
  const scope = event.scope;
  if (scope === undefined) return true;
  if (input.host !== undefined) {
    const inputHost = input.host.toLowerCase();
    if (scope.repositories !== undefined && scope.repositories.length > 0) {
      if (!scope.repositories.some((repo) => repo.host.toLowerCase() === inputHost)) {
        return false;
      }
    } else if (
      scope.reference?.host !== undefined &&
      scope.reference.host.toLowerCase() !== inputHost
    ) {
      return false;
    }
  }
  if (scope.projectIds !== undefined) {
    if (input.projectId !== undefined && !scope.projectIds.includes(input.projectId)) {
      return false;
    }
    if (
      input.projectIds !== undefined &&
      !input.projectIds.some((id) => scope.projectIds!.includes(id))
    ) {
      return false;
    }
    return true;
  }
  // Without full repository membership from the server, another checkout may share this reference's repo.
  if (scope.reference !== undefined) {
    return true;
  }
  const projectId = scope.projectId;
  if (projectId === undefined) return true;
  if (input.projectId !== undefined && input.projectId !== projectId) {
    return false;
  }
  if (input.projectIds !== undefined && !input.projectIds.includes(projectId)) {
    return false;
  }
  return true;
}

export function pullRequestRefreshMatchesListStats(
  event: PullRequestRefreshEvent,
  input: Pick<PullRequestListStatsInput, "refs">,
  resolveProjectId?: (ref: PullRequestRef) => ProjectId | undefined,
): boolean {
  if (input.refs.length === 0) return false;
  if (event.scope === undefined) return true;
  return input.refs.some((ref) =>
    // listStats only queries each ref's own project checkout, never cross-project host fallback.
    pullRequestRefreshMatchesRef(event, ref, resolveProjectId?.(ref) ?? ref.projectId),
  );
}

type PullRequestRefreshLogFamily = (target: {
  readonly environmentId: EnvironmentId;
  readonly input: PullRequestSubscribeRefreshesInput;
}) => Atom.Atom<AsyncResult.AsyncResult<PullRequestRefreshLog, unknown>>;

type PullRequestRefreshRevisionFamily = (target: {
  readonly environmentId: EnvironmentId;
  readonly input: PullRequestSubscribeRefreshesInput;
}) => Atom.Atom<AsyncResult.AsyncResult<number, unknown>>;

const refreshLogsByFamily = new WeakMap<object, PullRequestRefreshLogFamily>();
const servingProjectsByFamily = new WeakMap<object, Map<string, ProjectId>>();
const SERVING_PROJECT_CACHE_LIMIT = 512;

function servingProjectsFor(refreshes: PullRequestRefreshRevisionFamily): Map<string, ProjectId> {
  let map = servingProjectsByFamily.get(refreshes);
  if (map === undefined) {
    map = new Map<string, ProjectId>();
    servingProjectsByFamily.set(refreshes, map);
  }
  return map;
}

function recordServingProject(
  refreshes: PullRequestRefreshRevisionFamily,
  environmentId: EnvironmentId,
  input: PullRequestRef,
  resolvedProjectId: ProjectId | undefined,
): void {
  const map = servingProjectsFor(refreshes);
  const key = refRefreshKey(environmentId, input);
  map.delete(key);
  if (resolvedProjectId === undefined) return;
  map.set(key, resolvedProjectId);
  if (map.size > SERVING_PROJECT_CACHE_LIMIT) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

function refRefreshKey(environmentId: EnvironmentId, input: PullRequestRef): string {
  return JSON.stringify([
    environmentId,
    {
      projectId: input.projectId,
      ...(input.host === undefined ? {} : { host: input.host.toLowerCase() }),
      repository: input.repository.toLowerCase(),
      number: input.number,
    },
  ]);
}

function listRefreshKey(environmentId: EnvironmentId, input: PullRequestListInput): string {
  return JSON.stringify([
    environmentId,
    {
      ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
      ...(input.projectIds === undefined ? {} : { projectIds: input.projectIds }),
      ...(input.host === undefined ? {} : { host: input.host.toLowerCase() }),
    },
  ]);
}

function listStatsRefreshKey(
  environmentId: EnvironmentId,
  input: PullRequestListStatsInput,
): string {
  return JSON.stringify([
    environmentId,
    {
      refs: input.refs.map((ref) => ({
        projectId: ref.projectId,
        ...(ref.host === undefined ? {} : { host: ref.host.toLowerCase() }),
        repository: ref.repository.toLowerCase(),
        number: ref.number,
      })),
    },
  ]);
}

function createScopedRefreshAtom<Input>(
  refreshes: PullRequestRefreshRevisionFamily,
  label: string,
  keyOf: (environmentId: EnvironmentId, input: Input) => string,
  matches: (environmentId: EnvironmentId, input: Input, event: PullRequestRefreshEvent) => boolean,
): (target: { readonly environmentId: EnvironmentId; readonly input: Input }) => Atom.Atom<number> {
  const refreshLog = refreshLogsByFamily.get(refreshes);
  if (refreshLog === undefined) {
    const fallback = Atom.family((environmentId: EnvironmentId) =>
      Atom.make((get) =>
        AsyncResult.getOrElse(get(refreshes({ environmentId, input: {} })), () => 0),
      ).pipe(Atom.setIdleTTL(5 * 60_000)),
    );
    return ({ environmentId }) => fallback(environmentId);
  }
  const states = Atom.family((key: string) => {
    const [environmentId, input] = JSON.parse(key) as [EnvironmentId, Input];
    const logAtom = refreshLog({ environmentId, input: { scoped: true } });
    return Atom.make((get): ScopedPullRequestRefreshState => {
      const previous = Option.getOrUndefined(get.self<ScopedPullRequestRefreshState>());
      const result = get(logAtom);
      if (result._tag !== "Success") {
        return previous ?? { scannedRevision: 0, matchingRevision: 0 };
      }
      return advanceScopedPullRequestRefreshState(previous, result.value, (event) =>
        matches(environmentId, input, event),
      );
    }).pipe(Atom.setIdleTTL(5 * 60_000));
  });
  const revisions = Atom.family((key: string) => {
    const stateAtom = states(key);
    return Atom.make((get) => get(stateAtom).matchingRevision).pipe(
      Atom.setIdleTTL(5 * 60_000),
      Atom.withLabel(`${label}:${key}`),
    );
  });
  return (target) => revisions(keyOf(target.environmentId, target.input));
}

function refRefreshTriggerFor(refreshes: PullRequestRefreshRevisionFamily) {
  const servingProjects = servingProjectsFor(refreshes);
  return createScopedRefreshAtom<PullRequestRef>(
    refreshes,
    "environment-data:pull-requests:refresh:ref",
    refRefreshKey,
    (environmentId, target, event) =>
      pullRequestRefreshMatchesRef(
        event,
        target,
        servingProjects.get(refRefreshKey(environmentId, target)),
      ),
  );
}

function stackRefreshTriggerFor(refreshes: PullRequestRefreshRevisionFamily) {
  const servingProjects = servingProjectsFor(refreshes);
  return createScopedRefreshAtom<PullRequestRef>(
    refreshes,
    "environment-data:pull-requests:refresh:stack",
    refRefreshKey,
    (environmentId, target, event) =>
      pullRequestRefreshMatchesStack(
        event,
        target,
        servingProjects.get(refRefreshKey(environmentId, target)),
      ),
  );
}

function listRefreshTriggerFor(refreshes: PullRequestRefreshRevisionFamily) {
  return createScopedRefreshAtom<PullRequestListInput>(
    refreshes,
    "environment-data:pull-requests:refresh:list",
    listRefreshKey,
    (_environmentId, input, event) => pullRequestRefreshMatchesList(event, input),
  );
}

function listStatsRefreshTriggerFor(refreshes: PullRequestRefreshRevisionFamily) {
  const servingProjects = servingProjectsFor(refreshes);
  return createScopedRefreshAtom<PullRequestListStatsInput>(
    refreshes,
    "environment-data:pull-requests:refresh:list-stats",
    listStatsRefreshKey,
    (environmentId, input, event) =>
      pullRequestRefreshMatchesListStats(event, input, (ref) =>
        servingProjects.get(refRefreshKey(environmentId, ref)),
      ),
  );
}

const PULL_REQUEST_REFRESH_IDLE_TTL_MS = 5 * 60_000;

function makePullRequestRefreshAtomFamily<R, E>(runtime: PullRequestRefreshRuntime<R, E>) {
  const logsByEnvironment = Atom.family((environmentId: EnvironmentId) =>
    runtime
      .atom(
        Stream.unwrap(
          Effect.map(PullRequestRefreshes.PullRequestRefreshes, (refreshes) =>
            refreshes.logs(environmentId),
          ),
        ),
      )
      .pipe(
        // A query rebuilt on a fresh signal result reads it as a change, so the signal outlives them.
        Atom.setIdleTTL(PULL_REQUEST_REFRESH_IDLE_TTL_MS),
        Atom.withLabel(
          `environment-data:pull-requests:turn-refreshes:${JSON.stringify([environmentId, {}])}`,
        ),
      ),
  );
  const refreshLog: PullRequestRefreshLogFamily = ({ environmentId }) =>
    logsByEnvironment(environmentId);
  const revisionsByEnvironment = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      AsyncResult.map(get(logsByEnvironment(environmentId)), (log) => log.latestRevision),
    ).pipe(Atom.setIdleTTL(PULL_REQUEST_REFRESH_IDLE_TTL_MS)),
  );
  const refreshes = (target: {
    readonly environmentId: EnvironmentId;
    readonly input: PullRequestSubscribeRefreshesInput;
  }) => revisionsByEnvironment(target.environmentId);
  refreshLogsByFamily.set(refreshes, refreshLog);
  return refreshes;
}

const refreshFamiliesByRuntime = new WeakMap<
  object,
  ReturnType<typeof makePullRequestRefreshAtomFamily>
>();

function createPullRequestRefreshAtomFamily<R, E>(
  runtime: PullRequestRefreshRuntime<R, E>,
): ReturnType<typeof makePullRequestRefreshAtomFamily<R, E>> {
  const existing = refreshFamiliesByRuntime.get(runtime);
  if (existing) return existing as ReturnType<typeof makePullRequestRefreshAtomFamily<R, E>>;
  const refreshes = makePullRequestRefreshAtomFamily(runtime);
  refreshFamiliesByRuntime.set(runtime, refreshes);
  return refreshes;
}

function makeLinkedThreadRefreshesAtomFamily<R, E>(runtime: PullRequestRefreshRuntime<R, E>) {
  const changes = Atom.family((environmentId: EnvironmentId) =>
    runtime
      .atom(
        Stream.unwrap(
          Effect.map(PullRequestRefreshes.PullRequestRefreshes, (refreshes) =>
            refreshes.linkedThreadChanges(environmentId),
          ),
        ),
      )
      .pipe(
        Atom.setIdleTTL(PULL_REQUEST_REFRESH_IDLE_TTL_MS),
        Atom.withLabel(`environment-data:linked-thread-refreshes:${environmentId}`),
      ),
  );
  const revision = Atom.family((environmentId: EnvironmentId) =>
    Atom.map(changes(environmentId), (result) => AsyncResult.getOrElse(result, () => null)).pipe(
      Atom.withLabel(`environment-data:linked-thread-refreshes:revision:${environmentId}`),
    ),
  );
  return (environmentId: EnvironmentId) => revision(environmentId);
}

const linkedThreadRefreshFamiliesByRuntime = new WeakMap<
  object,
  ReturnType<typeof makeLinkedThreadRefreshesAtomFamily>
>();

export function createLinkedThreadRefreshesAtomFamily<R, E>(
  runtime: PullRequestRefreshRuntime<R, E>,
): ReturnType<typeof makeLinkedThreadRefreshesAtomFamily<R, E>> {
  const existing = linkedThreadRefreshFamiliesByRuntime.get(runtime);
  if (existing) {
    return existing as ReturnType<typeof makeLinkedThreadRefreshesAtomFamily<R, E>>;
  }
  const family = makeLinkedThreadRefreshesAtomFamily(runtime);
  linkedThreadRefreshFamiliesByRuntime.set(runtime, family);
  return family;
}

export function createLinkedPullRequestSummaryAtomFamily<R, E>(
  runtime: PullRequestRefreshRuntime<R, E>,
  refreshes = createPullRequestRefreshAtomFamily(runtime),
  onAnswer?: QueryAnswerHandler<PullRequestRef, PullRequestSummary>,
) {
  const routedRequest = createPullRequestRouter({
    onServingProject: (environmentId, reference, projectId) =>
      recordServingProject(refreshes, environmentId, reference, projectId),
  });
  const refRefreshTrigger = refRefreshTriggerFor(refreshes);
  const label = "environment-data:pull-requests:linked-summary";
  const persistence = persistQuery(PullRequestSummary);
  return actionPatchedQuery(
    createEnvironmentRpcQueryAtomFamily(runtime, {
      label,
      persistence,
      tag: WS_METHODS.pullRequestsSummary,
      execute: (input) => routedRequest(WS_METHODS.pullRequestsSummary, input),
      staleTimeMs: 60_000,
      refreshIntervalMs: 60_000,
      idleTtlMs: LINKED_PULL_REQUEST_IDLE_TTL_MS,
      refreshTrigger: refRefreshTrigger,
      isFinal: (summary) => summary.state === "merged",
      ...(onAnswer === undefined ? {} : { onAnswer }),
    }),
    {
      label,
      persistence,
      onAnswer,
      idleTtlMs: LINKED_PULL_REQUEST_IDLE_TTL_MS,
      concerns: samePullRequest,
      // A routed action replies with the destination's project and repository names.
      patch: (_input, value, _reference, reply) =>
        isStalePullRequestReply(value, reply)
          ? value
          : clearDisabledAutoMerge({
              ...value,
              ...reply,
              projectId: value.projectId,
              repository: value.repository,
              number: value.number,
              ...(value.observedAt === undefined ? {} : { observedAt: value.observedAt }),
            }),
      edit: (_input, value, edits) =>
        edits.reduce(
          (current, edit) =>
            withEdit(current, edit, ["state", "isDraft", "autoMergeEnabled", "title"]),
          value,
        ),
    },
  );
}

/** Lets a client record what each answer says where it lands, rather than watching the data. */
export interface PullRequestAnswerHandlers {
  readonly list?: QueryAnswerHandler<PullRequestListInput, PullRequestListResult>;
  readonly listStats?: QueryAnswerHandler<PullRequestListStatsInput, PullRequestListStatsResult>;
  readonly detail?: QueryAnswerHandler<PullRequestRef, PullRequestDetail>;
  readonly filesViewed?: QueryAnswerHandler<PullRequestRef, PullRequestFilesViewedResult>;
  readonly checks?: QueryAnswerHandler<PullRequestRef, PullRequestChecks | null>;
  readonly reviewGuide?: QueryAnswerHandler<PullRequestRef, PullRequestReviewGuideResult>;
  /** Once per action reply, after the loaded readers show it; unscoped references only. */
  readonly actionReply?: QueryAnswerHandler<PullRequestRef, PullRequestSummary>;
  readonly acceptedEdit?: QueryAnswerHandler<PullRequestRef, PullRequestPendingEdit>;
}

export function createPullRequestStackAtomFamily<R, E>(
  runtime: PullRequestRefreshRuntime<R, E>,
  refreshes = createPullRequestRefreshAtomFamily(runtime),
) {
  const routedRequest = createPullRequestRouter();
  const stackRefreshTrigger = stackRefreshTriggerFor(refreshes);
  const hostAnswers = Atom.family((_key: string) =>
    Atom.make(false).pipe(Atom.setIdleTTL(5 * 60_000)),
  );
  const answeredKey = (target: {
    readonly environmentId: EnvironmentId;
    readonly input: PullRequestRef;
  }) => JSON.stringify([target.environmentId, target.input]);
  const stack = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:pull-requests:stack",
    // A saved answer paints at once; `answered` stays false until the host answers.
    persistence: persistQuery(Schema.NullOr(PullRequestStack)),
    tag: WS_METHODS.pullRequestsStack,
    execute: (input) => routedRequest(WS_METHODS.pullRequestsStack, input),
    staleTimeMs: 60_000,
    idleTtlMs: LINKED_PULL_REQUEST_IDLE_TTL_MS,
    refreshTrigger: stackRefreshTrigger,
    onAnswer: (target, _value, registry) =>
      Effect.sync(() => registry.set(hostAnswers(answeredKey(target)), true)),
  });
  /** Whether this session has the host's own answer, which is what merging one layer alone needs. */
  const answered = (target: {
    readonly environmentId: EnvironmentId;
    readonly input: PullRequestRef;
  }) => hostAnswers(answeredKey(target));
  return Object.assign(stack, { answered });
}

export function pullRequestDetailToVcsStatus(
  detail: PullRequestDetail | PullRequestSummary,
): NonNullable<VcsStatusResult["pr"]> {
  return {
    number: detail.number,
    title: detail.title,
    url: detail.url,
    baseRef: detail.baseBranch,
    headRef: detail.headBranch,
    state: detail.state,
    ...(detail.isDraft === true ? { isDraft: true } : {}),
    updatedAt: detail.updatedAt,
  };
}

export function createPullRequestEnvironmentAtoms<R, E>(
  runtime: PullRequestRefreshRuntime<PullRequestDiffLoader.PullRequestDiffLoader | R, E>,
  onAnswer: PullRequestAnswerHandlers = {},
) {
  const refreshes = createPullRequestRefreshAtomFamily(runtime);
  const refRefreshTrigger = refRefreshTriggerFor(refreshes);
  const listRefreshTrigger = listRefreshTriggerFor(refreshes);
  const listStatsRefreshTrigger = listStatsRefreshTriggerFor(refreshes);
  const refreshesForRefFamily = Atom.family((key: string) => {
    const [environmentId, input] = JSON.parse(key) as [EnvironmentId, PullRequestRef];
    const trigger = refRefreshTrigger({ environmentId, input });
    const base = refreshes({ environmentId, input: {} });
    return Atom.make((get) => {
      const revision = get(trigger);
      const current = get(base);
      if (revision === 0) {
        return current._tag === "Failure" ? current : AsyncResult.initial(true);
      }
      return AsyncResult.map(current, () => revision);
    }).pipe(Atom.setIdleTTL(5 * 60_000));
  });
  const refreshesForRef = normalizePullRequestQuery((target) =>
    refreshesForRefFamily(refRefreshKey(target.environmentId, target.input)),
  );
  const sessions = createEnvironmentSessionAtoms(runtime);
  const linkedThreadSignals = createLinkedThreadRefreshesAtomFamily(runtime);
  // Servers without `linkedThreadRefreshes` never signal link changes, so poll them instead.
  const linkedThreadsRefreshes = Atom.family((key: string) => {
    const [environmentId, input] = JSON.parse(key) as [EnvironmentId, PullRequestRef];
    const refRefresh = refRefreshTrigger({ environmentId, input });
    let legacyPollTick = 0;
    return Atom.make((get): unknown => {
      const signal = get(refRefresh);
      const config = get(sessions.initialConfigValueAtom(environmentId));
      if (config?.environment.capabilities.linkedThreadRefreshes === true) {
        return [signal, get(linkedThreadSignals(environmentId))];
      }
      // oxlint-disable-next-line effecttsgo/global-timers -- Mirrors `Atom.withRefresh`, outside an Effect runtime.
      const handle = setTimeout(() => get.refreshSelf(), 10_000);
      get.addFinalizer(() => clearTimeout(handle));
      return (legacyPollTick += 1);
    }).pipe(Atom.withEquality(sameData));
  });
  const commandScheduler = createAtomCommandScheduler();
  const routedRequest = createPullRequestRouter({
    onServingProject: (environmentId, reference, projectId) =>
      recordServingProject(refreshes, environmentId, reference, projectId),
  });
  const serialPerEnvironment = {
    mode: "serial",
    key: ({ environmentId }: { readonly environmentId: string }) => environmentId,
  } as const;
  const heldActivity = writableQueryFamily(
    createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:pull-requests:activity",
      persistence: persistQuery(PullRequestActivity),
      tag: WS_METHODS.pullRequestsActivity,
      execute: (input) => routedRequest(WS_METHODS.pullRequestsActivity, input),
      staleTimeMs: PULL_REQUEST_ACTIVITY_STALE_TIME_MS,
      refreshTrigger: refRefreshTrigger,
      onAnswer: (target, answer, registry) =>
        Effect.sync(() => {
          const shown = loadedValue<PullRequestActivity>(registry, heldActivity(target));
          settleComments(registry, target, shown, answer);
        }),
    }),
  );
  // The held reader keeps the query built for its idle TTL, so the query's own check on mount
  // does not run when a view returns. Nothing polls activity: without this layer a returning
  // view shows the comments it left with until a refresh event arrives.
  const activityReaders = Atom.family(
    (held: ReturnType<typeof heldActivity>) =>
      // `Atom.transform` forwards writes to a writable source; the layer's signature drops that.
      held.pipe(revalidateOnMount(PULL_REQUEST_ACTIVITY_STALE_TIME_MS)) as typeof held,
  );
  const activity = (target: Parameters<typeof heldActivity>[0]) =>
    activityReaders(
      editedQuery(heldActivity(target), {
        environmentId: target.environmentId,
        concerns: (reference) => samePullRequest(target.input, reference),
        showsComments: true,
        refreshedByServer: true,
        edit: (value, edits) => {
          const copies = hostCopies(edits, (threadId) => commentsBeside(value, threadId));
          return edits.reduce(
            (current, edit) =>
              withReviewerEdit(
                withThreadEdit(copies.has(edit) ? current : withCommentEdit(current, edit), edit),
                edit,
                (actor) =>
                  current.comments.some(
                    ({ kind, author }) =>
                      kind !== "issue-comment" && author !== null && sameLogin(author, actor),
                  ),
              ),
            value,
          );
        },
      }),
    );
  const detailAnswerAtoms = Atom.family((_key: string) =>
    Atom.make<{ readonly value: PullRequestDetail; readonly version: number } | null>(null).pipe(
      Atom.setIdleTTL(5 * 60_000),
    ),
  );
  const detailAnswers = normalizePullRequestQuery((target) =>
    detailAnswerAtoms(JSON.stringify(target)),
  );
  const detailLabel = "environment-data:pull-requests:detail";
  const detailPersistence = persistQuery(PullRequestDetailSchema);
  const detail = normalizePullRequestQuery(
    actionPatchedQuery(
      createEnvironmentRpcQueryAtomFamily(runtime, {
        label: detailLabel,
        persistence: detailPersistence,
        tag: WS_METHODS.pullRequestsDetail,
        execute: (input) => routedRequest(WS_METHODS.pullRequestsDetail, input),
        staleTimeMs: 60_000,
        // No server event reports an edit made on the host, and never final: a merged pull
        // request's title and description stay editable. Longer than the server's 60 s detail
        // cache: at 60 s a re-read races that cache's expiry and can get the old answer again.
        refreshIntervalMs: 65_000,
        refreshTrigger: refRefreshTrigger,
        onAnswer: (target, value, registry) =>
          Effect.sync(() => {
            // Cache reads bypass onAnswer, and server freshness stays separate from local readbacks.
            registry.update(detailAnswers(target), (previous) => ({
              value,
              version: (previous?.version ?? 0) + 1,
            }));
            for (const node of registry.getNodes().keys()) {
              if (typeof node !== "string")
                detailObservers.get(node)?.(registry, target.environmentId, target.input, value);
            }
          }).pipe(Effect.andThen(() => onAnswer.detail?.(target, value, registry) ?? Effect.void)),
      }),
      {
        label: detailLabel,
        persistence: detailPersistence,
        onAnswer: onAnswer.detail,
        concerns: samePullRequest,
        rereadWithoutReply: true,
        // Reopening or a new head changes branch data and permissions the reply lacks.
        rereads: (value, reply) =>
          !isStalePullRequestReply(value, reply) &&
          ((value.state === "closed" && reply.state === "open") ||
            (reply.headSha !== undefined && reply.headSha !== value.headSha)),
        patch: (_input, value, _reference, reply) => {
          if (isStalePullRequestReply(value, reply)) return value;
          const patched = {
            ...value,
            ...pickDefined(reply, [
              "title",
              "url",
              "author",
              "state",
              "isDraft",
              "mergeability",
              "additions",
              "deletions",
              "changedFiles",
              "headBranch",
              "baseBranch",
              "updatedAt",
              "mergedAt",
              "closedAt",
              "autoMergeEnabled",
              "autoMergeMethod",
              "mergeQueue",
            ]),
          };
          return clearDisabledAutoMerge(patched);
        },
        edit: (_input, value, edits) =>
          edits.reduce(
            (current, edit) =>
              withReviewerEdit(
                withLabelEdit(
                  withEdit(current, edit, [
                    "state",
                    "isDraft",
                    "autoMergeEnabled",
                    "title",
                    "body",
                  ]),
                  edit,
                ),
                edit,
              ),
            value,
          ),
      },
    ),
  );
  // Pages read the strict detail and other surfaces the default one; patch whichever is loaded
  // without starting a read of the other.
  const loadedDetails = (
    registry: AtomRegistry.AtomRegistry,
    target: { readonly environmentId: EnvironmentId; readonly input: PullRequestRef },
  ) =>
    [
      detail({ ...target, input: { ...target.input, allowStale: undefined } }),
      detail({ ...target, input: { ...target.input, allowStale: false } }),
    ].filter((atom) => registry.getNodes().has(atom));
  /** What is there before the write is accepted and is not this comment never stands for it. */
  const passOverOtherComments = (target: CommentTarget, registry: AtomRegistry.AtomRegistry) =>
    Effect.sync(() => {
      const { threadId } = target.input;
      const comment = registry.get(pullRequestCommentInFlight(target, threadId));
      const shown = loadedValue<PullRequestActivity>(registry, heldActivity(target));
      if (!comment?.entry || Option.isNone(shown)) return;
      const { author: viewer, body: sent } = comment.entry;
      for (const { id, author, body } of commentsBeside(shown.value, threadId))
        if (
          !comment.known.has(id) &&
          (!author || !sameLogin(author, viewer) || commentText(body) !== commentText(sent))
        )
          comment.known.add(id);
    });
  let commentsSent = 0;
  const commentEdit = (
    registry: AtomRegistry.AtomRegistry,
    target: CommentTarget,
  ): PullRequestPendingEdit => {
    const { body, threadId, loadedComments } = target.input;
    const shown = Option.getOrUndefined(
      loadedValue<PullRequestActivity>(registry, activity(target)),
    );
    const details = loadedDetails(registry, target).flatMap((atom) =>
      Option.toArray(loadedValue<PullRequestDetail>(registry, atom)),
    );
    const login = details.find(({ viewer }) => viewer !== undefined)?.viewer;
    const threads = shown === undefined ? [] : pullRequestConversationThreads(shown);
    const thread = threads.find(({ id }) => id === threadId);
    const viewer = login === undefined ? null : { login, name: null, avatarUrl: null };
    let author: PullRequestActor | null = null;
    const known = new Set<string>();
    const lists = [shown?.comments, ...threads.map(({ comments }) => comments), loadedComments];
    for (const list of lists) {
      for (const comment of list ?? []) {
        known.add(comment.id);
        if (author === null && viewer !== null && comment.author !== null)
          author = sameLogin(comment.author, viewer) ? comment.author : null;
      }
    }
    const endIsLoaded =
      threadId === undefined
        ? shown !== undefined && !(shown.topLevelCommentsTruncated ?? shown.commentsTruncated)
        : thread !== undefined && (loadedComments !== undefined || !thread.nextCommentsCursor);
    // Behind the last comment even when this device's clock is slow.
    const last = (
      threadId === undefined ? shown?.comments : (loadedComments ?? thread?.comments)
    )?.at(-1);
    const at = Math.max(
      DateTime.nowUnsafe().epochMilliseconds,
      Date.parse(last?.createdAt ?? "") || 0,
    );
    return {
      reference: pullRequestReference(target.input),
      comment: {
        threadId,
        known,
        ...(loadedComments === undefined ? {} : { paged: true }),
        entry:
          viewer === null || !endIsLoaded
            ? null
            : {
                id: `local:${++commentsSent}`,
                kind: threadId === undefined ? "issue-comment" : "review-comment",
                author:
                  author ??
                  details
                    .map((detail) => detail.author)
                    .find((opener) => opener !== null && sameLogin(opener, viewer)) ??
                  viewer,
                body,
                createdAt: DateTime.formatIso(DateTime.makeUnsafe(at)),
                url: null,
                path: null,
                reviewState: null,
                canEdit: false,
                sending: true,
              },
      },
    };
  };
  // The host's own answers, since a removal in flight is already gone from what readers show.
  const hostReviewers = (
    registry: AtomRegistry.AtomRegistry,
    target: { readonly environmentId: EnvironmentId; readonly input: PullRequestRef },
  ) =>
    [...loadedDetails(registry, target), activity(target)].flatMap((atom) =>
      Option.match(
        loadedValue<{ readonly reviewers?: ReadonlyArray<PullRequestActor> }>(
          registry,
          pullRequestHostAnswer<unknown>(atom),
        ),
        { onNone: () => [], onSome: ({ reviewers }) => reviewers ?? [] },
      ),
    );
  const detailReadVersions = Atom.family((source: ReturnType<typeof detail>) =>
    Atom.family((answer: ReturnType<typeof detailAnswers>) =>
      Atom.make((get) => {
        const result = get(source);
        const latest = get(answer);
        return result._tag === "Success" && !result.waiting && result.value === latest?.value
          ? latest.version
          : Option.getOrElse(get.self<number>(), () => 0);
      }).pipe(Atom.setIdleTTL(5 * 60_000)),
    ),
  );
  const detailReadVersion = normalizePullRequestQuery((target) =>
    detailReadVersions(detail(target))(detailAnswers(target)),
  );
  const previewPersistence = persistQuery(PullRequestPreview);
  const previewQuery = (label: string) =>
    normalizePullRequestQuery(
      actionPatchedQuery(
        createEnvironmentRpcQueryAtomFamily(runtime, {
          label,
          persistence: previewPersistence,
          tag: WS_METHODS.pullRequestsPreview,
          execute: (input) => routedRequest(WS_METHODS.pullRequestsPreview, input),
          staleTimeMs: 60_000,
          refreshTrigger: refRefreshTrigger,
        }),
        {
          label,
          persistence: previewPersistence,
          concerns: samePullRequest,
          rereadWithoutReply: true,
          // Servers before action replies send unstamped previews, which only a read can order.
          patch: (_input, value, _reference, reply) =>
            value.updatedAt === undefined && value.observedAt === undefined
              ? "refresh"
              : isStalePullRequestReply(value, reply)
                ? value
                : {
                    ...value,
                    ...pickDefined(reply, [
                      "title",
                      "url",
                      "author",
                      "state",
                      "isDraft",
                      "updatedAt",
                      "observedAt",
                    ]),
                  },
          edit: (_input, value, edits) =>
            edits.reduce(
              (current, edit) => withEdit(current, edit, ["state", "isDraft", "title"]),
              value,
            ),
        },
      ),
    );
  const preview = previewQuery("environment-data:pull-requests:preview");
  // Hover cards read their own atoms, so a pending or failed hover read never decides where a
  // click on the same link goes.
  const previewCard = previewQuery("environment-data:pull-requests:preview-card");
  const labelCandidateQueries = writableQueryFamily(
    createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:pull-requests:label-candidates",
      tag: WS_METHODS.pullRequestsLabelCandidates,
      execute: (input) => routedRequest(WS_METHODS.pullRequestsLabelCandidates, input),
      staleTimeMs: 60_000,
    }),
  );
  const labelCandidates = normalizePullRequestQuery((target) =>
    editedQuery(labelCandidateQueries(target), {
      environmentId: target.environmentId,
      concerns: (reference) => samePullRequest(target.input, reference),
      edit: (value, edits) => edits.reduce(withLabelCandidateEdit, value),
    }),
  );
  const labelEdit = (
    registry: AtomRegistry.AtomRegistry,
    target: {
      readonly environmentId: EnvironmentId;
      readonly input: PullRequestRef & {
        readonly labels: ReadonlyArray<string>;
        readonly applied: boolean;
      };
    },
  ): PullRequestPendingEdit => {
    const candidates = Option.getOrUndefined(
      loadedValue<PullRequestLabelCandidateList>(registry, labelCandidates(target)),
    )?.candidates;
    return {
      reference: pullRequestReference(target.input),
      labels: {
        applied: target.input.applied,
        labels: target.input.labels.map((name) => ({
          name,
          color: candidates?.find((candidate) => candidate.name === name)?.color ?? null,
        })),
      },
    };
  };
  const reviewGuide = writableQueryFamily(
    createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:pull-requests:review-guide",
      persistence: persistQuery(PullRequestReviewGuideResult),
      tag: WS_METHODS.pullRequestsReviewGuide,
      execute: (input) => routedRequest(WS_METHODS.pullRequestsReviewGuide, input),
      staleTimeMs: 60_000,
      refreshTrigger: refRefreshTrigger,
      ...(onAnswer.reviewGuide === undefined ? {} : { onAnswer: onAnswer.reviewGuide }),
    }),
  );
  const reviewerCandidateQueries = writableQueryFamily(
    createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:pull-requests:reviewer-candidates",
      tag: WS_METHODS.pullRequestsReviewerCandidates,
      execute: (input) => routedRequest(WS_METHODS.pullRequestsReviewerCandidates, input),
      staleTimeMs: 60_000,
    }),
  );
  const reviewerCandidates = normalizePullRequestQuery((target) =>
    editedQuery(reviewerCandidateQueries(target), {
      environmentId: target.environmentId,
      concerns: (reference) => samePullRequest(target.input, reference),
      edit: (value, edits) => edits.reduce(withReviewerCandidateEdit, value),
      rereads: ({ candidates }: PullRequestReviewerCandidateList, { reviewers }) =>
        reviewers?.people.some(
          (person) => !candidates.some((candidate) => sameCandidate(person, candidate)),
        ) === true,
    }),
  );
  // Asked only when the menu's first page is not everybody, so a query cannot be answered from it.
  const reviewerSearch = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:pull-requests:reviewer-search",
    tag: WS_METHODS.pullRequestsReviewerCandidates,
    execute: (input) => routedRequest(WS_METHODS.pullRequestsReviewerCandidates, input),
    staleTimeMs: 60_000,
  });
  const loadDiff = Effect.fn("PullRequests.loadDiff")(function* (input: PullRequestDiffInput) {
    const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    const loader = yield* PullRequestDiffLoader.PullRequestDiffLoader;
    const prepared = yield* SubscriptionRef.get(supervisor.prepared);
    if (Option.isNone(prepared)) {
      return yield* new EnvironmentHttpConnectionNotReadyError({
        ...translatableMessage(msg("The environment HTTP connection is not ready.")),
      });
    }
    return yield* loader.load(prepared.value, input);
  });

  const runAction = Effect.fn("PullRequests.runAction")(function* (
    input: PullRequestActionInput & {
      readonly resolveMergeMethod?: (detail: PullRequestDetail) => PullRequestMergeMethod;
    },
  ) {
    const { resolveMergeMethod, ...actionInput } = input;
    let preparedInput = actionInput;
    if (actionInput.action === "merge" && resolveMergeMethod !== undefined) {
      const { projectId, host, repository, number } = actionInput;
      const reference = { projectId, host, repository, number, allowStale: false };
      const detail = yield* routedRequest(WS_METHODS.pullRequestsDetail, reference);
      if (!canPerformPullRequestAction(detail, "merge")) {
        return yield* new PullRequestOperationError({
          operation: "runAction",
          detail: "This pull request cannot be merged.",
        });
      }
      if (detail.capabilities.stackActions) {
        const stack = yield* routedRequest(WS_METHODS.pullRequestsStack, reference);
        if (stack !== null) {
          return yield* new PullRequestOperationError({
            operation: "runAction",
            detail: "Open this pull request to merge its stack.",
          });
        }
      }
      const mergeMethod = yield* Effect.try({
        try: () => resolveMergeMethod(detail),
        catch: (cause) =>
          new PullRequestOperationError({
            operation: "runAction",
            detail: cause instanceof Error ? cause.message : "Could not choose a merge method.",
          }),
      });
      // Without a head the caller showed, pin to the one this read judged mergeable.
      preparedInput = {
        ...actionInput,
        mergeMethod,
        ...(actionInput.expectedHeadSha === undefined && detail.headSha !== undefined
          ? { expectedHeadSha: detail.headSha }
          : {}),
      };
    }
    return yield* routedRequest(WS_METHODS.pullRequestsRunAction, {
      ...preparedInput,
      replyWithSummary: true,
    });
  });
  const actionReplyReaders = (registry: AtomRegistry.AtomRegistry) =>
    Array.from(registry.getNodes().keys()).flatMap((atom) => {
      const patch = typeof atom === "string" ? undefined : actionReplyPatches.get(atom);
      return patch === undefined ? [] : [patch];
    });
  const readsInFlight = (registry: AtomRegistry.AtomRegistry): ReadonlySet<object> =>
    new Set(actionReplyReaders(registry).flatMap((reader) => reader.pendingRead(registry) ?? []));
  const applyActionReply = Effect.fn("PullRequests.applyActionReply")(function* (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    reference: PullRequestRef,
    reply: PullRequestSummary | undefined,
    readsBeforeSend: ReadonlySet<object>,
  ) {
    for (const reader of actionReplyReaders(registry)) {
      yield* reader.apply(registry, environmentId, reference, reply, readsBeforeSend);
    }
    if (reply !== undefined && reference.expectedAccountId === undefined) {
      yield* (
        onAnswer.actionReply?.({ environmentId, input: reference }, reply, registry) ?? Effect.void
      );
    }
  });
  const checksLabel = "environment-data:pull-requests:checks";
  const checksPersistence = persistQuery(Schema.NullOr(PullRequestChecks));
  // Panels take the state from the newest of detail and checks, so checks show writes too.
  const checks = normalizePullRequestQuery(
    actionPatchedQuery(
      createEnvironmentRpcQueryAtomFamily(runtime, {
        label: checksLabel,
        persistence: checksPersistence,
        tag: WS_METHODS.pullRequestsChecks,
        execute: (input) => routedRequest(WS_METHODS.pullRequestsChecks, input),
        staleTimeMs: 45_000,
        refreshTrigger: refRefreshTrigger,
        ...(onAnswer.checks === undefined ? {} : { onAnswer: onAnswer.checks }),
      }),
      {
        label: checksLabel,
        persistence: checksPersistence,
        onAnswer: onAnswer.checks,
        concerns: samePullRequest,
        patch: (_input, value, _reference, reply) =>
          value === null || value.state === reply.state || isStalePullRequestReply(value, reply)
            ? value
            : { ...value, state: reply.state },
        edit: (_input, value, edits) => {
          const state = edits.findLast((edit) => edit.state !== undefined)?.state;
          return value === null || state === undefined || value.state === state
            ? value
            : { ...value, state };
        },
      },
    ),
  );
  const acceptEdit = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    edit: PullRequestPendingEdit | null,
    readsAfterWrite = false,
  ) =>
    Effect.sync(() => settleEdit(registry, environmentId, edit, readsAfterWrite)).pipe(
      Effect.andThen(() =>
        edit === null
          ? Effect.void
          : (onAnswer.acceptedEdit?.({ environmentId, input: edit.reference }, edit, registry) ??
            Effect.void),
      ),
    );
  const listLabel = "environment-data:pull-requests:list";
  const listPersistence = persistQuery(PullRequestListResult);

  return {
    refreshes,
    refreshesForRef,
    linkedThreads: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:pull-requests:linked-threads",
      persistence: persistQuery(PullRequestLinkedThreadsResult),
      tag: WS_METHODS.pullRequestsLinkedThreads,
      staleTimeMs: 0,
      refreshTrigger: ({ environmentId, input }) =>
        linkedThreadsRefreshes(refRefreshKey(environmentId, input)),
    }),
    // For callers that open a thread from the answer: a persisted one reads as final before
    // the connection is known, and a kept one can predate the thread.
    linkedThreadsUncached: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:pull-requests:linked-threads-uncached",
      tag: WS_METHODS.pullRequestsLinkedThreads,
      staleTimeMs: 0,
      idleTtlMs: 0,
    }),
    list: actionPatchedQuery(
      createEnvironmentRpcQueryAtomFamily(runtime, {
        label: listLabel,
        persistence: listPersistence,
        tag: WS_METHODS.pullRequestsList,
        staleTimeMs: 30_000,
        refreshTrigger: ({ environmentId, input }) =>
          input.cursors === undefined ? listRefreshTrigger({ environmentId, input }) : undefined,
        ...(onAnswer.list === undefined ? {} : { onAnswer: onAnswer.list }),
      }),
      {
        label: listLabel,
        persistence: listPersistence,
        onAnswer: onAnswer.list,
        // Rows carry no account scope, so a reply read through another account leaves them alone.
        concerns: (input, reference) =>
          reference.expectedAccountId === undefined &&
          (input.projectId === undefined || input.projectId === reference.projectId) &&
          (input.projectIds === undefined || input.projectIds.includes(reference.projectId)) &&
          (input.host === undefined ||
            reference.host === undefined ||
            input.host.toLowerCase() === reference.host.toLowerCase()),
        refreshedByServer: (input) => input.cursors === undefined,
        patch: patchListWithReply,
        observeDetail: (value, reference, detail) => {
          const entries = withObservedPullRequestMergeability(value.entries, reference, detail);
          return entries === value.entries ? value : { ...value, entries };
        },
        edit: (input, value, edits, pending) => {
          const entries = editPullRequestListEntries(input, value.entries, edits, pending);
          return entries === value.entries ? value : { ...value, entries };
        },
      },
    ),
    /**
     * Its own query because the listing is quicker without them — measured over twelve
     * repositories, ~4.0s against ~7.1s — so the rows arrive first and their stats a moment
     * later.
     */
    listStats: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:pull-requests:list-stats",
      persistence: persistPullRequestStats(),
      tag: WS_METHODS.pullRequestsListStats,
      staleTimeMs: 60_000,
      refreshTrigger: listStatsRefreshTrigger,
      ...(onAnswer.listStats === undefined ? {} : { onAnswer: onAnswer.listStats }),
    }),
    filterOptions: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:pull-requests:filter-options",
      tag: WS_METHODS.pullRequestsFilterOptions,
      staleTimeMs: 5 * 60_000,
    }),
    detail,
    detailReadVersion,
    preview,
    previewCard,
    checks,
    activity,
    artifacts: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:pull-requests:artifacts",
      tag: WS_METHODS.pullRequestsArtifacts,
      execute: (input) => routedRequest(WS_METHODS.pullRequestsArtifacts, input),
      staleTimeMs: 60_000,
    }),
    threadComments: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:pull-requests:thread-comments",
      tag: WS_METHODS.pullRequestsThreadComments,
      execute: (input) => routedRequest(WS_METHODS.pullRequestsThreadComments, input),
      scheduler: commandScheduler,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.threadId, input.cursor]),
      },
    }),
    diff: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:pull-requests:diff",
      persistence: persistQuery(PullRequestDiffResult),
      staleTimeMs: 60_000,
      // A guide tied to a commit must not reuse another push's cached pages.
      execute: ({
        cacheHeadSha: _cacheHeadSha,
        ...input
      }: PullRequestDiffInput & {
        readonly cacheHeadSha?: string;
      }) => loadDiff(input),
    }),
    diffFileContents: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:pull-requests:diff-file-contents",
      tag: WS_METHODS.pullRequestsDiffFileContents,
      // A read is safe to resend, and the viewer keeps a failed load, so a line link would stop.
      execute: (input) =>
        resendAfterSocketLoss(
          routedRequest(WS_METHODS.pullRequestsDiffFileContents, input),
          "read",
        ),
      scheduler: commandScheduler,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          JSON.stringify([
            environmentId,
            input.projectId,
            input.host?.toLowerCase() ?? null,
            input.repository,
            input.number,
            input.commit ?? null,
            input.changeType,
            input.oldPath,
            input.newPath,
          ]),
      },
    }),
    // Normalized like `detail`, whose answer handlers refresh this query when the head moves:
    // queries are keyed by the serialized input, so another field order is another query.
    filesViewed: normalizePullRequestQuery(
      createEnvironmentRpcQueryAtomFamily(runtime, {
        label: "environment-data:pull-requests:files-viewed",
        ...(onAnswer.filesViewed === undefined ? {} : { onAnswer: onAnswer.filesViewed }),
        persistence: persistQuery(PullRequestFilesViewedResult),
        tag: WS_METHODS.pullRequestsFilesViewed,
        execute: (input) => routedRequest(WS_METHODS.pullRequestsFilesViewed, input),
        staleTimeMs: 15_000,
      }),
    ),
    changeBreakdown: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:pull-requests:change-breakdown",
      persistence: persistQuery(PullRequestChangeBreakdown),
      tag: WS_METHODS.pullRequestsChangeBreakdown,
      execute: (input) => routedRequest(WS_METHODS.pullRequestsChangeBreakdown, input),
      staleTimeMs: 60_000,
      refreshTrigger: refRefreshTrigger,
    }),
    /**
     * One write in flight per change request: the host applies these in order, and a reader
     * ticking down a file list faster than the round trip would otherwise race their own presses.
     */
    setFilesViewed: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:pull-requests:set-files-viewed",
      tag: WS_METHODS.pullRequestsSetFilesViewed,
      execute: (input) => routedRequest(WS_METHODS.pullRequestsSetFilesViewed, input),
      scheduler: commandScheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.projectId, input.repository, input.number]),
      },
    }),
    runAction: showWhileInFlight(
      createEnvironmentRpcCommand(runtime, {
        tag: WS_METHODS.pullRequestsRunAction,
        label: "environment-data:pull-requests:run-action",
        // Preparation belongs to the write's lane. Refreshable queries would restart it after
        // every preceding action, and preparing outside the lane could reorder the clicks.
        execute: runAction,
        onStart: (_target, registry) => readsInFlight(registry),
        // Loaded readers show the reply, or re-read when the host's reply lacked the pull request.
        onSuccess: Effect.fnUntraced(function* (
          { environmentId, input },
          registry,
          reply,
          readsBeforeSend: ReadonlySet<object> | undefined,
        ) {
          const reference = pullRequestReference(input);
          yield* applyActionReply(
            registry,
            environmentId,
            reference,
            reply,
            readsBeforeSend ?? new Set(),
          );
          // The re-read a bare reply starts would otherwise show the old state until it answers.
          if (reply === undefined)
            yield* acceptEdit(registry, environmentId, actionEdit(input), true);
          if (input.action !== "approve-workflows") return;
          const query = checks({ environmentId, input: reference });
          if (!registry.getNodes().get(query)?.listeners.size) return;
          if (
            Option.getOrUndefined(loadedValue<PullRequestChecks | null>(registry, query)) === null
          )
            return;
          // A pending read may have started before GitHub applied the approval.
          if (registry.get(query).waiting) registry.refresh(query);
          yield* awaitAtomResult(registry, query, { refresh: true }).pipe(Effect.ignore);
        }),
        scheduler: commandScheduler,
        concurrency: serialPerEnvironment,
      }),
      (_registry, { input }) => actionEdit(input),
    ),
    update: showWhileInFlight(
      createEnvironmentRpcCommand(runtime, {
        label: "environment-data:pull-requests:update",
        tag: WS_METHODS.pullRequestsUpdate,
        execute: (input) => routedRequest(WS_METHODS.pullRequestsUpdate, input),
        onSuccess: (target, registry) =>
          acceptEdit(registry, target.environmentId, updateEdit(target.input)),
        scheduler: commandScheduler,
        concurrency: serialPerEnvironment,
      }),
      (_registry, { input }) => updateEdit(input),
    ),
    comment: showWhileInFlight(
      createEnvironmentRpcCommand(runtime, {
        label: "environment-data:pull-requests:comment",
        tag: WS_METHODS.pullRequestsComment,
        execute: (input) => routedRequest(WS_METHODS.pullRequestsComment, input),
        scheduler: commandScheduler,
        concurrency: serialPerEnvironment,
        onSuccess: passOverOtherComments,
      }),
      commentEdit,
    ),
    updateComment: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:pull-requests:update-comment",
      tag: WS_METHODS.pullRequestsUpdateComment,
      execute: (input) => routedRequest(WS_METHODS.pullRequestsUpdateComment, input),
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSuccess: ({ environmentId, input: { projectId, host, repository, number } }, registry) =>
        Effect.sync(() =>
          registry.refresh(
            activity({
              environmentId,
              input: { projectId, ...(host === undefined ? {} : { host }), repository, number },
            }),
          ),
        ),
    }),
    submitReview: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:pull-requests:submit-review",
      tag: WS_METHODS.pullRequestsSubmitReview,
      execute: (input) => routedRequest(WS_METHODS.pullRequestsSubmitReview, input),
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
    }),
    replyToThread: showWhileInFlight(
      createEnvironmentRpcCommand(runtime, {
        label: "environment-data:pull-requests:reply-to-thread",
        tag: WS_METHODS.pullRequestsReplyToThread,
        execute: ({
          loadedComments: _loadedComments,
          ...input
        }: PullRequestThreadReplyInput & Pick<CommentTarget["input"], "loadedComments">) =>
          routedRequest(WS_METHODS.pullRequestsReplyToThread, input),
        scheduler: commandScheduler,
        concurrency: serialPerEnvironment,
        onSuccess: passOverOtherComments,
      }),
      commentEdit,
    ),
    reviewerCandidates,
    /** The host's search for reviewers past the first page, keyed by what was typed. */
    reviewerSearch,
    requestReviewers: showWhileInFlight(
      createEnvironmentRpcCommand(runtime, {
        label: "environment-data:pull-requests:request-reviewers",
        tag: WS_METHODS.pullRequestsRequestReviewers,
        execute: ({ reviewers, ...input }: ReviewerRequestInput) =>
          routedRequest(WS_METHODS.pullRequestsRequestReviewers, {
            ...input,
            reviewers: reviewers.map(({ id, kind }) => ({ id, kind })),
          }),
        scheduler: commandScheduler,
        concurrency: serialPerEnvironment,
        onStart: (target, registry) => registry.get(refRefreshTrigger(target)),
        onSuccess: (target, registry, _result, revision) =>
          Effect.sync(() => {
            const edit = reviewerEdit(target.input, hostReviewers(registry, target));
            // Only the host knows who a typed id is, so its answer has to replace what is shown.
            const typed = target.input.reviewers.some((reviewer) => !("login" in reviewer));
            if (typed) {
              for (const atom of loadedDetails(registry, target)) registry.refresh(atom);
              registry.refresh(activity(target));
            }
            const committed = !typed && registry.get(refRefreshTrigger(target)) !== revision;
            settleEdit(registry, target.environmentId, edit, typed, committed);
          }),
      }),
      (registry, target) => reviewerEdit(target.input, hostReviewers(registry, target)),
    ),
    reviewGuide,
    generateReviewGuide: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:pull-requests:generate-review-guide",
      tag: WS_METHODS.pullRequestsGenerateReviewGuide,
      execute: (input) => routedRequest(WS_METHODS.pullRequestsGenerateReviewGuide, input),
      onSuccess: (target, registry, result) =>
        Effect.sync(() => {
          const guide = reviewGuide(target);
          registry.refresh(guide);
          registry.update(
            guide,
            AsyncResult.map(() => result),
          );
        }),
    }),
    labelCandidates,
    setLabels: showWhileInFlight(
      createEnvironmentRpcCommand(runtime, {
        label: "environment-data:pull-requests:set-labels",
        tag: WS_METHODS.pullRequestsSetLabels,
        execute: (input) => routedRequest(WS_METHODS.pullRequestsSetLabels, input),
        scheduler: commandScheduler,
        concurrency: serialPerEnvironment,
        onSuccess: (target, registry) =>
          acceptEdit(registry, target.environmentId, labelEdit(registry, target)),
        // The host may have applied part of a change it then rejected.
        onSettled: (target, registry, exit) =>
          Effect.sync(() => {
            if (Exit.isFailure(exit)) registry.refresh(labelCandidates(target));
          }),
      }),
      labelEdit,
    ),
    setThreadResolution: showWhileInFlight(
      createEnvironmentRpcCommand(runtime, {
        label: "environment-data:pull-requests:set-thread-resolution",
        tag: WS_METHODS.pullRequestsSetThreadResolution,
        execute: (input) => routedRequest(WS_METHODS.pullRequestsSetThreadResolution, input),
        scheduler: commandScheduler,
        concurrency: serialPerEnvironment,
        onSuccess: ({ environmentId, input }, registry) =>
          Effect.sync(() => settleEdit(registry, environmentId, threadEdit(input), true)),
      }),
      (_registry, { input }) => threadEdit(input),
    ),
    setReaction: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:pull-requests:set-reaction",
      tag: WS_METHODS.pullRequestsSetReaction,
      execute: (input) => routedRequest(WS_METHODS.pullRequestsSetReaction, input),
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
    }),
    /**
     * A separate request rather than a flag on a read, so only a person's refresh spends
     * host requests while every silent re-read shares the cache.
     */
    invalidate: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:pull-requests:invalidate",
      tag: WS_METHODS.pullRequestsInvalidate,
      execute: (input) => routedRequest(WS_METHODS.pullRequestsInvalidate, input),
      onSuccess: ({ environmentId, input }, registry) =>
        Effect.sync(() => {
          if (input.reference !== undefined) {
            registry.refresh(preview({ environmentId, input: input.reference }));
            registry.refresh(previewCard({ environmentId, input: input.reference }));
          }
        }),
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
    }),
  };
}
