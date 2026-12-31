import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentCapabilities } from "@t3tools/contracts/environment";
import {
  ISSUE_SUMMARY_BATCH_LIMIT,
  IssueListResult,
  type IssueAssigneeCandidate,
  type IssueCandidates,
  type IssueComment,
  type IssueCommentAudience,
  type IssueCommentsPage,
  type IssueDetail,
  type IssueLabelCandidate,
  type IssueListEntry,
  type IssueListInput,
  type IssueListState,
  type IssueRef,
  type IssueSetStateInput,
  type IssueState,
  type IssueSummary,
  type IssueCandidatesInput,
  type IssueUpdateInput,
  threadIssueKeyOf,
  type ThreadIssueLink,
} from "@t3tools/contracts/issue";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Arr from "effect/Array";
import type * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Request from "effect/Request";
import * as RequestResolver from "effect/RequestResolver";
import * as Struct from "effect/Struct";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  type AtomCommand,
  type AtomCommandResult,
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentQueryAtomFamily,
  isAwaitingAnswer,
  selectEnvironmentQueryData,
} from "./runtime.ts";
import { createLinkedThreadRefreshesAtomFamily } from "./pullRequests.ts";
import { persistQuery, type QueryPersistence } from "./queryPersistence.ts";
import { reuseUnchanged } from "./serverConfigProjection.ts";
import type { SelectionDraft } from "../pullRequestSelection.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import type { PullRequestRefreshes } from "./pullRequestRefreshes.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { currentSession, request, requestInSession } from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";

type IssueTarget = { readonly environmentId: EnvironmentId; readonly input: IssueRef };

class IssueSummaryRequest extends Request.Class<
  {
    ref: IssueRef;
    session: RpcSession;
    supervisor: EnvironmentSupervisor.EnvironmentSupervisor["Service"];
  },
  IssueSummary | null,
  | Effect.Error<RpcSession["initialConfig"]>
  | Effect.Error<ReturnType<typeof requestInSession<typeof WS_METHODS.issuesSummaries>>>
> {}

const savedList = persistQuery(IssueListResult);

/** A cold start shows this until the trackers answer, so it must not continue from an old cursor. */
export const issueListPersistence: QueryPersistence<IssueListResult> = {
  load: (environmentId, key) =>
    Effect.map(
      savedList.load(environmentId, key),
      Option.map((list) => ({ ...list, saved: true })),
    ),
  save: (environmentId, key, value) =>
    savedList.save(environmentId, key, { ...value, errors: [], nextCursors: {} }),
};

export interface IssueEdit {
  /** The write's own input: its object identity names the edit. */
  readonly write: object;
  /** The edited issue's `rowKeyOf`, so a list can pass over its other rows cheaply. */
  readonly rowKey: string;
  readonly changes: Partial<
    Pick<IssueDetail, "state" | "closedAt" | "title" | "body" | "labels" | "assignees">
  >;
  readonly wrote: IssueEdit["changes"];
  readonly before: IssueEdit["changes"];
  /** Set once the tracker took the write: the newest `updatedAt` known not to show it. */
  readonly acceptedAfter?: number;
  /** `updatedAt` of the read that saw the write. Only an answer newer than this replaces it. */
  readonly confirmedAt?: number;
}

type IssueEdits = ReadonlyMap<string, ReadonlyArray<IssueEdit>>;

export const issueEditsAtom = Atom.make<IssueEdits>(new Map()).pipe(Atom.keepAlive);

const noIssueEdits: ReadonlyArray<IssueEdit> = [];
// A reader of one issue stays as it is when another issue is edited.
const editsOfIssueFamily = Atom.family((issue: string) =>
  Atom.make((get) => get(issueEditsAtom).get(issue) ?? noIssueEdits),
);

function changeIssueEdit(
  registry: AtomRegistry.AtomRegistry,
  write: object,
  change: (edit: IssueEdit) => IssueEdit | null,
) {
  registry.update(issueEditsAtom, (current) => {
    for (const [issue, edits] of current) {
      if (!edits.some((edit) => edit.write === write)) continue;
      const kept = edits.flatMap((edit) => (edit.write === write ? (change(edit) ?? []) : [edit]));
      if (kept.length === edits.length && kept.every((edit, index) => edit === edits[index])) {
        return current;
      }
      const next = new Map(current);
      if (kept.length === 0) next.delete(issue);
      else next.set(issue, kept);
      return next;
    }
    return current;
  });
}

const editedIssueOf = (issue: IssueSummary) =>
  `${threadIssueKeyOf(issue)}\u0000${Date.parse(issue.createdAt)}`;

const rowKeyOf = ({ key }: IssueSummary) => key.toLowerCase();

function withIssueEdits<T extends IssueSummary>(issue: T, edits: ReadonlyArray<IssueEdit>): T {
  if (edits.length === 0) return issue;
  const updatedAt = Date.parse(issue.updatedAt);
  const shown = edits.filter((edit) => !(updatedAt > (edit.confirmedAt ?? Infinity)));
  if (shown.length === 0) return issue;
  const changes: IssueEdit["changes"] = Object.assign({}, ...shown.map((edit) => edit.changes));
  const { body, ...shared } = changes;
  return reuseUnchanged(issue, {
    ...issue,
    ...shared,
    ...(body !== undefined && "body" in issue ? { body } : {}),
  });
}

/** Pickers and trackers describe and order the same labels and people differently. */
const comparableChanges = ({ labels, assignees, ...changes }: IssueEdit["changes"]) => ({
  ...changes,
  ...(labels && { labels: labels.map(({ name }) => name).sort() }),
  ...(assignees && { assignees: assignees.map(({ login }) => login).sort() }),
});

/**
 * A tracker can answer from before a write it accepted, even under a newer date. An `accepted` edit
 * therefore ends only on a read that shows it, shows a later accepted edit of the same field, or
 * shows a value that is neither the one from before the write nor one an earlier edit wrote.
 */
function confirmIssueEdits(
  edits: ReadonlyArray<IssueEdit>,
  accepted: ReadonlySet<object>,
  issue: IssueDetail,
): ReadonlyArray<IssueEdit> {
  const updatedAt = Date.parse(issue.updatedAt);
  const shows = ({ wrote }: IssueEdit) => {
    // `closedAt` is this device's guess, so it never has to match.
    const own = comparableChanges({ ...wrote, closedAt: issue.closedAt });
    const read = comparableChanges(Struct.pick(issue, [...Struct.keys(wrote), "closedAt"]));
    return reuseUnchanged(own, read) === own;
  };
  let oldest = true;
  let settled = false;
  return edits.map((edit, index) => {
    if (edit.acceptedAfter === undefined) return edit;
    const confirmed = {
      ...edit,
      changes: Struct.pick(issue, Struct.keys(edit.changes)),
      confirmedAt: updatedAt,
    };
    const shown = shows(edit);
    const unchanged = reuseUnchanged(edit.before, confirmed.changes) === edit.before;
    const sameField = (other: IssueEdit) =>
      Struct.keys(edit.changes).some((key) => key in other.changes);
    const maybeOlder =
      unchanged || edits.slice(0, index).some((one) => sameField(one) && shows(one));
    if (edit.confirmedAt !== undefined) {
      const older =
        updatedAt < edit.confirmedAt || (updatedAt === edit.confirmedAt && maybeOlder && !shown);
      return older ? edit : confirmed;
    }
    const isOldest = oldest;
    oldest = false;
    const later = edits.slice(index + 1).filter(sameField);
    const taken = later.filter(({ acceptedAfter }) => acceptedAfter !== undefined);
    const showsLater = taken.some(shows);
    if (maybeOlder && !shown && !showsLater && taken.length < later.length) return edit;
    const seen =
      updatedAt > edit.acceptedAfter
        ? shown || showsLater || !maybeOlder
        : updatedAt === edit.acceptedAfter && (isOldest || settled) && shown;
    settled = accepted.has(edit.write) && seen;
    if (settled) return confirmed;
    return shown ? edit : { ...edit, acceptedAfter: Math.max(edit.acceptedAfter, updatedAt) };
  });
}

function loadedAnswer<A>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<A, unknown>>,
): A | null {
  const node = registry.getNodes().get(atom.initialValueTarget ?? atom);
  return Option.match(node?.valueOption() ?? Option.none(), {
    onNone: () => null,
    onSome: (result) => selectEnvironmentQueryData(result as AsyncResult.AsyncResult<A, unknown>),
  });
}

type IssueUpdateTarget = {
  readonly environmentId: EnvironmentId;
  readonly input: IssueUpdateInput;
  /** The picks behind `labels` and `assignees`, which name only a label or a tracker's own id. */
  readonly picked?: SelectionDraft<IssueLabelCandidate | IssueAssigneeCandidate>;
};

function updateChanges(
  { input, picked = new Map() }: IssueUpdateTarget,
  shown: IssueDetail,
): IssueEdit["changes"] {
  const picks = Array.from(picked.values(), ({ item }) => item);
  const labels = [...shown.labels, ...picks.filter((item) => "color" in item)];
  const people = [
    ...shown.assignees.map((actor) => ({ ...actor, id: actor.login })),
    ...picks.filter((item) => "login" in item),
  ];
  const assignees = input.assignees?.flatMap((name) => {
    const person = people.find(({ id }) => id === name);
    if (person === undefined) return [];
    const { id: _id, ...actor } = person;
    return [actor];
  });
  return {
    ...(input.title === undefined ? {} : { title: input.title }),
    ...(input.body === undefined ? {} : { body: input.body }),
    ...(input.labels === undefined
      ? {}
      : {
          labels: input.labels.map(
            (name) => labels.find((label) => label.name === name) ?? { name, color: null },
          ),
        }),
    ...(assignees === undefined || assignees.length !== input.assignees?.length
      ? {}
      : { assignees }),
  };
}

function stateChanges(
  { input }: { readonly input: IssueSetStateInput },
  shown: IssueDetail,
  now: string,
): IssueEdit["changes"] {
  const state = shown.states.find(({ name }) => name === input.state);
  if (state === undefined) return {};
  return { state, closedAt: state.category === "open" ? null : (shown.closedAt ?? now) };
}

/** For display only: a page continued from edited rows would keep an edit the tracker refused. */
export function editIssuePages<Page extends { readonly entries: ReadonlyArray<IssueListEntry> }>(
  pages: ReadonlyMap<EnvironmentId, Page>,
  edits: IssueEdits,
  state: IssueListState,
): ReadonlyMap<EnvironmentId, Page> {
  if (edits.size === 0) return pages;
  const rowKeys = new Set([...edits.values()].flatMap((each) => each.map(({ rowKey }) => rowKey)));
  let edited: Map<EnvironmentId, Page> | undefined;
  for (const [environmentId, page] of pages) {
    const rows = new Map<IssueListEntry, IssueListEntry>();
    for (const entry of page.entries) {
      if (!rowKeys.has(rowKeyOf(entry))) continue;
      const next = withIssueEdits(entry, edits.get(editedIssueOf(entry)) ?? noIssueEdits);
      if (next !== entry) rows.set(entry, next);
    }
    if (rows.size === 0) continue;
    const entries = page.entries.flatMap((entry) => {
      const next = rows.get(entry);
      if (next === undefined) return [entry];
      return state === "all" || next.state.category === state ? [next] : [];
    });
    edited ??= new Map(pages);
    edited.set(environmentId, { ...page, entries });
  }
  return edited ?? pages;
}

type IssueCommentDraft = {
  readonly body: string;
  readonly audience: IssueCommentAudience;
  readonly posting: boolean;
};

const emptyCommentDraft: IssueCommentDraft = { body: "", audience: "internal", posting: false };
const commentDrafts = Atom.make(new Map<string, IssueCommentDraft>()).pipe(Atom.keepAlive);
const commentDraftFamily = Atom.family((key: string) =>
  Atom.writable(
    (get) => get(commentDrafts).get(key) ?? emptyCommentDraft,
    (context, draft: IssueCommentDraft) => {
      const drafts = new Map(context.get(commentDrafts));
      if (draft.body === "" && draft.audience === "internal" && !draft.posting) {
        drafts.delete(key);
      } else {
        drafts.set(key, draft);
      }
      context.set(commentDrafts, drafts);
    },
  ),
);

function commentDraftEnvironmentPrefix(environmentId: EnvironmentId) {
  return `${JSON.stringify(environmentId)}:`;
}

export function issueCommentDraftAtom(environmentId: EnvironmentId, issueUrl: string) {
  return commentDraftFamily(commentDraftEnvironmentPrefix(environmentId) + issueUrl);
}

export function clearIssueCommentDraftsEnvironment(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
) {
  const prefix = commentDraftEnvironmentPrefix(environmentId);
  const drafts = registry.get(commentDrafts);
  const remaining = new Map([...drafts].filter(([key]) => !key.startsWith(prefix)));
  if (remaining.size !== drafts.size) registry.set(commentDrafts, remaining);
  registry.update(
    refusedIssueTextsAtom,
    (texts) => new Map([...texts].filter(([key]) => !key.startsWith(prefix))),
  );
}

export const refusedIssueTextsAtom = Atom.make<ReadonlyMap<string, string>>(new Map()).pipe(
  Atom.keepAlive,
);

export const issueTextKey = (
  environmentId: EnvironmentId,
  issueUrl: string,
  field: "title" | "body",
) => `${commentDraftEnvironmentPrefix(environmentId)}${issueUrl} ${field}`;

export function setRefusedIssueText(
  registry: AtomRegistry.AtomRegistry,
  key: string,
  text: string | null,
) {
  registry.update(refusedIssueTextsAtom, (current) => {
    const next = new Map(current);
    if (text === null) next.delete(key);
    else next.set(key, text);
    return next;
  });
}

type IssueCommentDraftAtom = ReturnType<typeof issueCommentDraftAtom>;

export function editIssueCommentDraft(
  registry: AtomRegistry.AtomRegistry,
  atom: IssueCommentDraftAtom,
  changes: Partial<Pick<IssueCommentDraft, "body" | "audience">>,
) {
  const draft = registry.get(atom);
  if (!draft.posting) registry.set(atom, { ...draft, ...changes });
}

export function beginIssueCommentPost(
  registry: AtomRegistry.AtomRegistry,
  atom: IssueCommentDraftAtom,
  dictatedBody?: string,
) {
  const draft = registry.get(atom);
  const body = dictatedBody ?? draft.body;
  if (draft.posting || body.trim().length === 0) return null;
  const pending = { ...draft, body, posting: true };
  registry.set(atom, pending);
  return pending;
}

export function finishIssueCommentPost(
  registry: AtomRegistry.AtomRegistry,
  atom: IssueCommentDraftAtom,
  pending: IssueCommentDraft,
  sent: boolean,
) {
  if (registry.get(atom) === pending) {
    registry.set(atom, sent ? emptyCommentDraft : { ...pending, posting: false });
  }
}

/** One row's identity across list pages and detail reads; hosts compare case-insensitively. */
export function issueEntryKey(
  entry: Pick<IssueListEntry, "projectId" | "host" | "scope" | "key">,
): string {
  return `${entry.projectId}\u0000${entry.host.toLowerCase()}\u0000${entry.scope.toLowerCase()}\u0000${entry.key}`;
}

/**
 * Lay a continuation page over the rows already held. A page only covers the scopes it was asked
 * to continue, so rows from other scopes stay; a row the page repeats replaces the held one, so a
 * title or state that moved between reads shows the newer words. Order stays newest-updated first,
 * which is how every tracker hands them over.
 */
export function mergeIssueListPage(
  held: ReadonlyArray<IssueListEntry>,
  page: ReadonlyArray<IssueListEntry>,
): ReadonlyArray<IssueListEntry> {
  if (held.length === 0) return page;
  if (page.length === 0) return held;
  const byKey = new Map<string, IssueListEntry>();
  for (const entry of held) byKey.set(issueEntryKey(entry), entry);
  for (const entry of page) byKey.set(issueEntryKey(entry), entry);
  if (byKey.size < 2) return [...byKey.values()];
  return Array.from(byKey.values(), (entry) => ({
    entry,
    updatedAt: Date.parse(entry.updatedAt),
  }))
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map(({ entry }) => entry);
}

/** Older comments go in front: the detail carries the newest page and pages walk backwards. */
function prependIssueComments(
  current: ReadonlyArray<IssueComment>,
  older: ReadonlyArray<IssueComment>,
): ReadonlyArray<IssueComment> {
  if (older.length === 0) return current;
  const seen = new Set(current.map((comment) => comment.id));
  return [...older.filter((comment) => !seen.has(comment.id)), ...current];
}

export function createIssueCommentPager<E>(
  detailAtom: Atom.Atom<
    AsyncResult.AsyncResult<Pick<IssueDetail, "comments" | "commentsCursor">, E>
  >,
) {
  const state = Atom.make<{
    readonly older: (IssueCommentsPage & { readonly seed: string }) | null;
    readonly loadingOlder: boolean;
    readonly refreshing: boolean;
    readonly refreshes: number;
  }>({ older: null, loadingOlder: false, refreshing: false, refreshes: 0 });
  const page = Atom.make((get) => {
    const detailResult = get(detailAtom);
    const detail = AsyncResult.getOrElse(detailResult, () => null);
    const current = get(state);
    const cursor = detail?.commentsCursor ?? null;
    const seed = JSON.stringify([cursor, detail?.comments[0]?.id]);
    const older = current.older?.seed === seed ? current.older : null;
    const nextCursor = older ? older.nextCursor : cursor;
    return {
      comments: detail?.comments ?? [],
      seed,
      older,
      nextCursor,
      loadingOlder: current.loadingOlder,
      unavailable: detailResult.waiting || current.refreshing || current.loadingOlder,
    };
  });
  const view = Atom.make((get) => {
    const { comments, older, nextCursor, loadingOlder, unavailable } = get(page);
    return {
      comments: prependIssueComments(comments, older?.comments ?? []),
      nextCursor,
      loadingOlder,
      canLoadOlder: nextCursor !== null && !unavailable,
    };
  });

  return {
    view,
    /** `read` settles once the detail has been read again, whether or not that read failed. */
    async refresh(registry: AtomRegistry.AtomRegistry, read: () => Promise<unknown>) {
      const current = registry.get(state);
      if (current.refreshing) return;
      registry.set(state, { ...current, refreshing: true });
      let succeeded = false;
      try {
        await read();
        const result = registry.get(detailAtom);
        succeeded = result._tag === "Success" && !result.waiting;
      } finally {
        const latest = registry.get(state);
        // A successful read invalidates older pages even when the query reuses unchanged detail.
        registry.set(
          state,
          succeeded
            ? { ...latest, older: null, refreshing: false, refreshes: latest.refreshes + 1 }
            : { ...latest, refreshing: false },
        );
      }
    },
    async loadOlder(
      registry: AtomRegistry.AtomRegistry,
      read: (cursor: string) => Promise<AtomCommandResult<IssueCommentsPage, unknown>>,
    ) {
      const { seed, older, nextCursor, unavailable } = registry.get(page);
      if (nextCursor === null || unavailable) return;
      const current = registry.get(state);
      registry.set(state, { ...current, loadingOlder: true });
      try {
        const result = await read(nextCursor);
        const latest = registry.get(state);
        if (latest.refreshes !== current.refreshes) return;
        if (result._tag === "Failure") return result;
        registry.set(state, {
          ...latest,
          older: {
            seed,
            comments: prependIssueComments(older?.comments ?? [], result.value.comments),
            nextCursor: result.value.nextCursor,
          },
        });
      } finally {
        registry.set(state, { ...registry.get(state), loadingOlder: false });
      }
    },
  };
}

const SIDEBAR_PENDING_DETAILS = 4;

const summaryCapabilities = {
  github: "gitHubIssueSummaries",
  gitlab: "gitLabIssueSummaries",
} as const;

export function linkedIssueSummaryTrackers(capabilities: ExecutionEnvironmentCapabilities) {
  return Object.entries(summaryCapabilities).flatMap(([tracker, capability]) =>
    capabilities[capability] === true ? [tracker] : [],
  );
}

type SummaryTrackers = ReadonlyArray<string>;

type IssueListRefreshMode = "manual" | "background";

/**
 * Every read goes to a tracker API over the environment, so results are reused for a short while
 * and refreshed explicitly. Mutations run serially per environment: changes to one issue are
 * order-sensitive. Each confirmed write refreshes the detail it touched; the list is refreshed by
 * the page, which knows which listings it is showing.
 */
export function createIssueEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | PullRequestRefreshes | R, E>,
) {
  const commandScheduler = createAtomCommandScheduler();
  const serialPerEnvironment = {
    mode: "serial",
    key: ({ environmentId }: { readonly environmentId: string }) => environmentId,
  } as const;
  // Atoms owed an explicit refresh: their next read asks the server to skip what it shares.
  const pendingRefreshes = new WeakMap<
    AtomRegistry.AtomRegistry,
    WeakMap<Atom.Atom<unknown>, symbol>
  >();
  const owe = (registry: AtomRegistry.AtomRegistry, atom: Atom.Atom<unknown>) => {
    let pending = pendingRefreshes.get(registry);
    if (pending === undefined) {
      pending = new WeakMap();
      pendingRefreshes.set(registry, pending);
    }
    pending.set(atom, Symbol());
  };
  const readOwing = Effect.fn("IssueEnvironment.readOwing")(function* <A, E, R>(
    atom: Atom.Atom<unknown>,
    read: (refresh: boolean) => Effect.Effect<A, E, R>,
  ) {
    const pending = pendingRefreshes.get(yield* AtomRegistry.AtomRegistry);
    const intent = pending?.get(atom);
    if (pending === undefined || intent === undefined) return yield* read(false);
    return yield* read(true).pipe(
      // Invalidation interrupts the read; its replacement still owes the explicit refresh.
      Effect.onExit((exit) =>
        Effect.sync(() => {
          if (!Exit.hasInterrupts(exit) && pending.get(atom) === intent) pending.delete(atom);
        }),
      ),
    );
  });
  // Links in different threads can mount in separate renders. Only share a read inside
  // one live session and project binding, even when two projects have the same issue keys.
  const resolver = RequestResolver.makeWith<IssueSummaryRequest>({
    batchKey: ({ request }) => request.session,
    delay: Effect.sleep("10 millis"),
    collectWhile: () => true,
    runAll: Effect.fnUntraced(function* (entries) {
      const { session, supervisor } = entries[0].request;
      // Mounted badges can reconnect before the sidebar sees the replacement server's config.
      const config = yield* Effect.exit(session.initialConfig);
      const supported = Exit.map(config, (value) =>
        linkedIssueSummaryTrackers(value.environment.capabilities),
      );
      const groups = Arr.groupBy(entries, ({ request: { ref } }) =>
        JSON.stringify([ref.projectId, ref.tracker, ref.host, ref.scope]),
      );
      yield* Effect.forEach(
        Object.values(groups).flatMap((group) => Arr.chunksOf(group, ISSUE_SUMMARY_BATCH_LIMIT)),
        Effect.fnUntraced(function* (batch) {
          const { key: _key, ...scope } = batch[0].request.ref;
          if (Exit.isFailure(supported) || !supported.value.includes(scope.tracker)) {
            const unavailable = Exit.map(supported, () => null);
            for (const entry of batch) entry.completeUnsafe(unavailable);
            return;
          }
          const result = yield* requestInSession(session, WS_METHODS.issuesSummaries, {
            ...scope,
            keys: [...new Set(batch.map(({ request }) => request.ref.key))],
          }).pipe(
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
            Effect.map((items) => new Map(items.map((item) => [item.key, item]))),
            Effect.exit,
          );
          for (const entry of batch) {
            entry.completeUnsafe(
              Exit.map(result, (items) => items.get(entry.request.ref.key) ?? null),
            );
          }
        }),
        { concurrency: 2, discard: true },
      );
    }),
  });
  const showingEdits = <A extends IssueSummary | null, E>(
    query: (target: IssueTarget, mountScope?: string) => Atom.Atom<AsyncResult.AsyncResult<A, E>>,
  ): typeof query => {
    const readers = new WeakMap<object, Atom.Atom<AsyncResult.AsyncResult<A, E>>>();
    return (target, mountScope) => {
      const source = query(target, mountScope);
      const existing = readers.get(source);
      if (existing !== undefined) return existing;
      const reader = Atom.transform(
        source,
        (get) => {
          const result = get(source);
          const issue = selectEnvironmentQueryData(result);
          if (issue === null) return result;
          const edited = withIssueEdits(issue, get(editsOfIssueFamily(editedIssueOf(issue))));
          if (edited === issue) return result;
          const shown = Option.map(
            get.self<AsyncResult.AsyncResult<A, E>>(),
            selectEnvironmentQueryData,
          );
          const next = reuseUnchanged(Option.getOrNull(shown), edited);
          return AsyncResult.map(result, () => next);
        },
        { initialValueTarget: source },
      );
      readers.set(source, reader);
      return reader;
    };
  };
  const summaryQuery = createEnvironmentQueryAtomFamily(runtime, {
    label: "environment-data:issues:summary",
    staleTimeMs: 30_000,
    execute: Effect.fnUntraced(function* (ref: IssueRef) {
      const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
      const session = yield* currentSession();
      return yield* Effect.request(new IssueSummaryRequest({ ref, session, supervisor }), resolver);
    }),
  });
  const summary = showingEdits(summaryQuery);
  type DetailRequest = ReturnType<typeof request<typeof WS_METHODS.issuesDetail>>;
  const detailQuery = createEnvironmentQueryAtomFamily(runtime, {
    label: "environment-data:issues:detail",
    onAnswer: (target: IssueTarget, issue: IssueDetail, registry) =>
      Effect.sync(() => {
        if (!Object.hasOwn(summaryCapabilities, target.input.tracker)) return;
        // Refresh an existing badge when the panel sees a change. A detail read alone
        // must not start a summary request (including on older environments).
        const linked = summaryQuery({
          environmentId: target.environmentId,
          input: detailRef(target.input),
        });
        const cache = linked.initialValueTarget ?? linked;
        if (!registry.getNodes().has(cache)) return;
        const current = AsyncResult.getOrElse(registry.get(cache), () => null);
        if (
          current?.updatedAt !== issue.updatedAt ||
          current.state.category !== issue.state.category ||
          current.state.closeReason !== issue.state.closeReason ||
          current.state.name !== issue.state.name ||
          current.commentCount !== issue.commentCount
        ) {
          registry.refresh(linked);
        }
      }),
    staleTimeMs: 30_000,
    execute: Effect.fnUntraced(function* (
      input: IssueRef,
    ): Effect.fn.Return<
      IssueDetail,
      Effect.Error<DetailRequest>,
      Effect.Services<DetailRequest> | AtomRegistry.AtomRegistry
    > {
      const {
        target: { environmentId },
      } = yield* EnvironmentSupervisor.EnvironmentSupervisor;
      const registry = yield* AtomRegistry.AtomRegistry;
      // Taken before the read: an answer already on its way cannot confirm a later write.
      const known = registry.get(issueEditsAtom);
      const issue = yield* readOwing(detail({ environmentId, input }), (refresh) =>
        request(WS_METHODS.issuesDetail, refresh ? { ...input, refresh } : input),
      );
      const edited = editedIssueOf(issue);
      const accepted = new Set(
        known
          .get(edited)
          ?.flatMap((edit) => (edit.acceptedAfter === undefined ? [] : [edit.write])),
      );
      if (accepted.size > 0) {
        registry.update(issueEditsAtom, (current) => {
          const edits = current.get(edited);
          if (edits === undefined) return current;
          const next = reuseUnchanged(edits, confirmIssueEdits(edits, accepted, issue));
          return next === edits ? current : new Map(current).set(edited, next);
        });
      }
      return issue;
    }),
  });
  const detail = showingEdits(detailQuery);
  const queryForLink = (input: IssueRef, trackers: SummaryTrackers) =>
    trackers.includes(input.tracker) ? summary : detail;

  const sidebarStates = Atom.family((key: string) => {
    const [environmentId, refs, trackers] = JSON.parse(key) as [
      EnvironmentId,
      IssueRef[],
      SummaryTrackers,
    ];
    const queries: Array<ReturnType<typeof summary | typeof detail>> = [];
    return Atom.make((get): IssueState | null => {
      let pending = 0;
      let missing = false;
      let first: IssueState | undefined;
      let incomplete: IssueState | undefined;
      // The first open link decides the badge. Stay subscribed through it so closing
      // it resumes the scan. Only full details need a window: summaries already batch.
      for (const [index, ref] of refs.entries()) {
        const query = queryForLink(ref, trackers);
        queries[index] ??= query({ environmentId, input: ref }, "sidebar");
        const result = get(queries[index]);
        const state = selectEnvironmentQueryData(result)?.state;
        if (state?.category === "open") return state;
        if (state === undefined) {
          missing = true;
          if (query === detail && AsyncResult.isInitial(result)) {
            pending++;
            if (pending === SIDEBAR_PENDING_DETAILS) return null;
          }
        } else {
          first ??= state;
          if (state.closeReason && state.closeReason !== "completed") incomplete ??= state;
        }
      }
      return missing ? null : (incomplete ?? first ?? null);
    });
  });
  const detailRef = ({ projectId, tracker, host, scope, key }: IssueRef): IssueRef => ({
    projectId,
    tracker,
    ...(host === undefined ? {} : { host }),
    scope,
    key,
  });
  const refreshDetail = (
    { environmentId, input }: IssueTarget,
    registry: AtomRegistry.AtomRegistry,
  ) =>
    Effect.sync(() => {
      const target = { environmentId, input: detailRef(input) };
      const known = loadedAnswer(registry, detailQuery(target));
      const acceptedAfter = known === null ? -Infinity : Date.parse(known.updatedAt);
      changeIssueEdit(registry, input, (edit) => ({ ...edit, acceptedAfter }));
      registry.refresh(detail(target));
      if (Object.hasOwn(summaryCapabilities, input.tracker)) registry.refresh(summary(target));
    });
  const showingWrite = <Target extends IssueTarget, Shown extends Target, A, E, C>(
    command: C & AtomCommand<Target, A, E>,
    changesOf: (target: Shown, shown: IssueDetail, now: string) => IssueEdit["changes"],
  ): Omit<C, "run"> & AtomCommand<Shown, A, E> => {
    const run: AtomCommand<Shown, A, E>["run"] = (registry, target) =>
      Effect.flatMap(DateTime.now, (now) => {
        const read = loadedAnswer(
          registry,
          detailQuery({ environmentId: target.environmentId, input: detailRef(target.input) }),
        );
        if (read === null) return command.run(registry, target);
        const edited = editedIssueOf(read);
        const edits = registry.get(issueEditsAtom).get(edited) ?? noIssueEdits;
        const shown = withIssueEdits(read, edits);
        const known = withIssueEdits(
          read,
          edits.filter(({ confirmedAt }) => confirmedAt !== undefined),
        );
        const sent = { ...target, input: { ...target.input } };
        const changes = changesOf(target, shown, DateTime.formatIso(now));
        const added: IssueEdit = {
          write: sent.input,
          rowKey: rowKeyOf(read),
          changes,
          wrote: changes,
          before: Struct.pick(known, Struct.keys(changes)),
        };
        const drop = (unless: (edit: IssueEdit) => boolean = () => false) =>
          Effect.sync(() =>
            changeIssueEdit(registry, sent.input, (edit) => (unless(edit) ? edit : null)),
          );
        // An edit no read has shown would hide later changes by others, so it ends early. A seen one
        // stays to cover lagging lists, but not forever: some trackers do not date their rows.
        const expire = drop((edit) => edit.confirmedAt !== undefined).pipe(
          Effect.delay("1 minute"),
          Effect.andThen(Effect.delay(drop(), "14 minutes")),
        );
        return Effect.acquireUseRelease(
          Effect.sync(() =>
            registry.update(issueEditsAtom, (current) =>
              new Map(current).set(edited, [...(current.get(edited) ?? []), added]),
            ),
          ),
          () => command.run(registry, sent),
          (_edits, exit) =>
            Exit.isSuccess(exit) ? Effect.asVoid(Effect.forkDetach(expire)) : drop(),
        );
      });
    return { ...command, run };
  };
  const linkedThreadSignals = createLinkedThreadRefreshesAtomFamily(runtime);
  type ListRequest = ReturnType<typeof request<typeof WS_METHODS.issuesList>>;
  const listQuery = createEnvironmentQueryAtomFamily(runtime, {
    label: "environment-data:issues:list",
    persistence: issueListPersistence,
    staleTimeMs: 30_000,
    execute: Effect.fnUntraced(function* (
      input: IssueListInput,
      _emit: unknown,
      previous: Option.Option<IssueListResult>,
    ): Effect.fn.Return<
      IssueListResult,
      Effect.Error<ListRequest>,
      Effect.Services<ListRequest> | AtomRegistry.AtomRegistry
    > {
      const {
        target: { environmentId },
      } = yield* EnvironmentSupervisor.EnvironmentSupervisor;
      const answer = yield* readOwing(list({ environmentId, input }), (refresh) =>
        request(WS_METHODS.issuesList, refresh ? { ...input, refresh } : input),
      );
      // An answer from between a close and a reopen lacks the row, so it stays while the reopen is
      // on its way. Every state change reads the list again when it ends.
      const returning = new Set<string>();
      const rowKeys = new Set<string>();
      for (const [issue, edits] of (yield* AtomRegistry.AtomRegistry).get(issueEditsAtom)) {
        const reopening = edits.find(
          ({ acceptedAfter, changes }) =>
            acceptedAfter === undefined && changes.state?.category === input.state,
        );
        if (reopening === undefined) continue;
        returning.add(issue);
        rowKeys.add(reopening.rowKey);
      }
      if (returning.size === 0 || Option.isNone(previous)) return answer;
      const isReturning = (entry: IssueListEntry) =>
        rowKeys.has(rowKeyOf(entry)) && returning.has(editedIssueOf(entry));
      const listed = new Set(answer.entries.filter(isReturning).map(editedIssueOf));
      const entries = [...answer.entries];
      previous.value.entries.forEach((entry, index) => {
        if (isReturning(entry) && !listed.has(editedIssueOf(entry)))
          entries.splice(index, 0, entry);
      });
      return entries.length === answer.entries.length ? answer : { ...answer, entries };
    }),
  });
  // An issue must carry every label asked for, so their order is not part of the listing's key.
  const list = ({ environmentId, input }: IssueListTarget) =>
    listQuery({
      environmentId,
      input: input.labels === undefined ? input : { ...input, labels: [...input.labels].sort() },
    });
  return {
    /** The threads an issue is linked to, reread when the server signals a link changed. */
    linkedThreads: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:issues:linked-threads",
      tag: WS_METHODS.issuesLinkedThreads,
      staleTimeMs: 0,
      refreshTrigger: ({ environmentId }) => linkedThreadSignals(environmentId),
    }),
    list,
    refreshList(
      registry: AtomRegistry.AtomRegistry,
      target: IssueListTarget,
      mode: IssueListRefreshMode,
    ) {
      const atom = list(target);
      if (mode === "manual") owe(registry, atom);
      registry.refresh(atom);
    },
    /**
     * A continuation of the listing, run as a command rather than read as a query: a page is
     * asked for once and laid over the rows held, and a refresh of the first page forgets it.
     */
    listPage: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:issues:list-page",
      tag: WS_METHODS.issuesList,
      scheduler: commandScheduler,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input]),
      },
    }),
    summary,
    detail,
    linked: (
      environmentId: EnvironmentId,
      link: ThreadIssueLink,
      trackers: SummaryTrackers,
      mountScope?: string,
    ) => queryForLink(link, trackers)({ environmentId, input: detailRef(link) }, mountScope),
    sidebarState: (
      environmentId: EnvironmentId,
      links: ReadonlyArray<ThreadIssueLink>,
      trackers: SummaryTrackers,
    ) => sidebarStates(JSON.stringify([environmentId, links.map(detailRef), trackers])),
    /** Marks a detail atom so its next read skips the server's shared copy of the issue. */
    oweDetailRefresh: owe,
    /** Older comments past the cursor the detail handed over; the panel prepends what arrives. */
    comments: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:issues:comments",
      tag: WS_METHODS.issuesComments,
      scheduler: commandScheduler,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.projectId, input.scope, input.key, input.cursor]),
      },
    }),
    /** Read when the composer opens: what a scope offers a new issue changes with a commit. */
    templates: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:issues:templates",
      tag: WS_METHODS.issuesTemplates,
      staleTimeMs: 5 * 60_000,
    }),
    /** Read when a label or assignee picker opens, not with every issue. */
    candidates: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:issues:candidates",
      tag: WS_METHODS.issuesCandidates,
      staleTimeMs: 60_000,
    }),
    create: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:issues:create",
      tag: WS_METHODS.issuesCreate,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
    }),
    comment: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:issues:comment",
      tag: WS_METHODS.issuesComment,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSuccess: refreshDetail,
    }),
    update: showingWrite(
      createEnvironmentRpcCommand(runtime, {
        label: "environment-data:issues:update",
        tag: WS_METHODS.issuesUpdate,
        scheduler: commandScheduler,
        concurrency: serialPerEnvironment,
        onSuccess: refreshDetail,
      }),
      updateChanges,
    ),
    setState: showingWrite(
      createEnvironmentRpcCommand(runtime, {
        label: "environment-data:issues:set-state",
        tag: WS_METHODS.issuesSetState,
        scheduler: commandScheduler,
        concurrency: serialPerEnvironment,
        onSuccess: refreshDetail,
      }),
      stateChanges,
    ),
    react: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:issues:react",
      tag: WS_METHODS.issuesReact,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSuccess: refreshDetail,
    }),
  };
}

export interface IssueListTarget {
  readonly environmentId: EnvironmentId;
  readonly input: IssueListInput;
}

export interface MergedIssueList {
  /** One answer per environment that has one, in target order. */
  readonly answers: ReadonlyArray<readonly [EnvironmentId, IssueListResult]>;
  /** The first environment that failed outright; the others may still have answered. */
  readonly failure: Cause.Cause<unknown> | null;
  readonly isPending: boolean;
  /** A target is reading and has not failed; a retry after a failure is pending but not this. */
  readonly awaitingFirstAnswer: boolean;
}

const NO_ISSUE_LISTS: MergedIssueList = {
  answers: [],
  failure: null,
  isPending: false,
  awaitingFirstAnswer: false,
};

function refreshFailed<Target, A, E>(
  registry: AtomRegistry.AtomRegistry,
  targets: ReadonlyArray<Target>,
  query: (target: Target) => Atom.Atom<AsyncResult.AsyncResult<A, E>>,
) {
  for (const target of targets) {
    const atom = query(target);
    const result = registry.get(atom);
    if (result._tag === "Failure" && !result.waiting) registry.refresh(atom);
  }
}

/**
 * One listing read across every environment at once: React cannot subscribe to a list of atoms
 * whose length changes, so the fan-out lives in one derived atom keyed by the targets. An
 * environment that fails contributes nothing rather than blanking the list. Retry reloads only
 * the environments that failed, so a read still in flight elsewhere is not restarted.
 */
export function createMergedIssueListAtoms<E>({
  list,
  refreshList,
}: {
  readonly list: (
    target: IssueListTarget,
  ) => Atom.Atom<AsyncResult.AsyncResult<IssueListResult, E>>;
  readonly refreshList: (
    registry: AtomRegistry.AtomRegistry,
    target: IssueListTarget,
    mode: IssueListRefreshMode,
  ) => void;
}) {
  const empty = Atom.make(NO_ISSUE_LISTS).pipe(Atom.withLabel("issues:merged-list:empty"));
  const family = Atom.family((key: string) =>
    Atom.make((get): MergedIssueList => {
      const answers: Array<readonly [EnvironmentId, IssueListResult]> = [];
      let failure: Cause.Cause<unknown> | null = null;
      let isPending = false;
      let awaitingFirstAnswer = false;
      for (const target of JSON.parse(key) as ReadonlyArray<IssueListTarget>) {
        const result = get(list(target));
        isPending ||= result.waiting;
        awaitingFirstAnswer ||= isAwaitingAnswer(result);
        if (result._tag === "Failure" && failure === null) failure = result.cause;
        const value = Option.getOrNull(AsyncResult.value(result));
        if (value !== null) answers.push([target.environmentId, value]);
      }
      return { answers, failure, isPending, awaitingFirstAnswer };
    }).pipe(Atom.withLabel(`issues:merged-list:${key}`)),
  );
  const refresh = (
    registry: AtomRegistry.AtomRegistry,
    targets: ReadonlyArray<IssueListTarget>,
    mode: IssueListRefreshMode,
  ) => {
    for (const target of targets) refreshList(registry, target, mode);
  };
  // The targets behind each listing atom, so a write made elsewhere can refresh the ones still
  // shown. Weak, so a closed search goes with its atom once the registry drops it.
  const targetsOf = new WeakMap<Atom.Atom<MergedIssueList>, ReadonlyArray<IssueListTarget>>();
  return {
    atom: (targets: ReadonlyArray<IssueListTarget>) => {
      if (targets.length === 0) return empty;
      const atom = family(JSON.stringify(targets));
      targetsOf.set(atom, targets);
      return atom;
    },
    refresh,
    retry: (registry: AtomRegistry.AtomRegistry, targets: ReadonlyArray<IssueListTarget>) =>
      refreshFailed(registry, targets, list),
    /** Refreshes each listing of `environmentId` that something still reads. */
    refreshEnvironment: (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) => {
      for (const node of registry.getNodes().values()) {
        const targets = targetsOf.get(node.atom);
        if (targets === undefined) continue;
        refresh(
          registry,
          targets.filter((target) => target.environmentId === environmentId),
          "background",
        );
      }
    },
  };
}

export interface IssueCandidatesTarget {
  readonly environmentId: EnvironmentId;
  readonly input: IssueCandidatesInput;
}

/** What a list filter can offer: the labels and people of every scope asked, each named once. */
export interface MergedIssueCandidates {
  readonly labels: ReadonlyArray<IssueLabelCandidate>;
  readonly assignees: ReadonlyArray<IssueAssigneeCandidate>;
  readonly failure: Cause.Cause<unknown> | null;
  readonly isPending: boolean;
  readonly truncated: boolean;
  /** The scopes whose tracker can search people past the listed ones, such as by email. */
  readonly assigneeSearch: ReadonlyArray<IssueCandidatesTarget>;
}

const NO_ISSUE_CANDIDATES: MergedIssueCandidates = {
  labels: [],
  assignees: [],
  failure: null,
  isPending: false,
  truncated: false,
  assigneeSearch: [],
};

/**
 * Fans out like the merged listing: a scope that fails leaves the others' answers in place.
 * Retry skips scopes that already answered or still have a request in flight.
 */
export function createMergedIssueCandidatesAtoms<E>(
  candidates: (
    target: IssueCandidatesTarget,
  ) => Atom.Atom<AsyncResult.AsyncResult<IssueCandidates, E>>,
) {
  const empty = Atom.make(NO_ISSUE_CANDIDATES).pipe(Atom.withLabel("issues:candidates:empty"));
  const family = Atom.family((key: string) =>
    Atom.make((get): MergedIssueCandidates => {
      const labels = new Map<string, IssueLabelCandidate>();
      const assignees = new Map<string, IssueAssigneeCandidate>();
      let failure: Cause.Cause<unknown> | null = null;
      let isPending = false;
      let truncated = false;
      const assigneeSearch: Array<IssueCandidatesTarget> = [];
      for (const target of JSON.parse(key) as ReadonlyArray<IssueCandidatesTarget>) {
        const result = get(candidates(target));
        isPending ||= result.waiting;
        if (result._tag === "Failure" && failure === null) failure = result.cause;
        const value = Option.getOrNull(AsyncResult.value(result));
        if (value === null) continue;
        truncated ||= value.truncated;
        if (value.assigneeSearch === true) assigneeSearch.push(target);
        for (const label of value.labels)
          if (!labels.has(label.name)) labels.set(label.name, label);
        for (const actor of value.assignees)
          if (!assignees.has(actor.login)) assignees.set(actor.login, actor);
      }
      return {
        labels: [...labels.values()].sort((a, b) => a.name.localeCompare(b.name)),
        assignees: [...assignees.values()].sort((a, b) => a.login.localeCompare(b.login)),
        failure,
        isPending,
        truncated,
        assigneeSearch,
      };
    }).pipe(Atom.withLabel(`issues:candidates:${key}`)),
  );
  return {
    atom: (targets: ReadonlyArray<IssueCandidatesTarget>) =>
      targets.length === 0 ? empty : family(JSON.stringify(targets)),
    retry: (registry: AtomRegistry.AtomRegistry, targets: ReadonlyArray<IssueCandidatesTarget>) =>
      refreshFailed(registry, targets, candidates),
  };
}
