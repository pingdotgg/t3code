import {
  IssueBoard,
  IssueCandidates,
  IssueChildren,
  IssueDetail,
  IssueListResult,
  WS_METHODS,
  type EnvironmentId,
  type IssueAssigneeCandidate,
  type IssueChildrenInput,
  type AzureDevOpsIssueFilterChoices,
  type AzureDevOpsIterationTeam,
  type AzureDevOpsTeamIteration,
  type IssueComment,
  type IssueCommentAudience,
  type IssueCommentsPage,
  type IssueLabelCandidate,
  type IssueListEntry,
  type IssueListInput,
  type IssueRef,
  type IssueScopeRef,
} from "@t3tools/contracts";
import { isStale, type AdoFreshnessKind } from "@t3tools/shared/adoFreshness";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import {
  type AtomCommandResult,
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentQueryAtomFamily,
  type QueryFreshness,
} from "./runtime.ts";
import { persistStampedQuery } from "./queryPersistence.ts";
import { createLinkedThreadRefreshesAtomFamily } from "./pullRequests.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { request } from "../rpc/client.ts";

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
  return [...byKey.values()].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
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
    const seed = detail?.commentsCursor ?? null;
    const older = current.older?.seed === seed ? current.older : null;
    const nextCursor = older ? older.nextCursor : seed;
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
      if (seed === null || nextCursor === null || unavailable) return;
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

/**
 * `manual` is the refresh button: it reads past every cache, the server's included. `write`
 * follows a change made here: the client reads again, and the server's own caches already know.
 * `background` reads again only an answer the freshness policy calls stale.
 */
type IssueListRefreshMode = "manual" | "write" | "background";

/**
 * Changes when the window comes back into focus or sight. Every shown issue query then reads
 * again if, and only if, its answer is older than the freshness window.
 */
export const issueFocusSignal = Atom.make(0).pipe(
  Atom.keepAlive,
  Atom.withLabel("issues:freshness:focus"),
);
/** Changes on the working-hours poll; lists, boards, sub-tasks and pickers follow both. */
export const issuePollSignal = Atom.make(0).pipe(
  Atom.keepAlive,
  Atom.withLabel("issues:freshness:poll"),
);
const issueFocusOrPollSignal = Atom.make((get) => [
  get(issueFocusSignal),
  get(issuePollSignal),
]).pipe(Atom.keepAlive, Atom.withLabel("issues:freshness:focus-or-poll"));

export function signalIssueFocus(registry: AtomRegistry.AtomRegistry) {
  registry.set(issueFocusSignal, registry.get(issueFocusSignal) + 1);
}

export function signalIssuePoll(registry: AtomRegistry.AtomRegistry) {
  registry.set(issuePollSignal, registry.get(issuePollSignal) + 1);
}

/** When a shown answer was read: a success's timestamp, or the one a failure still shows. */
export function issueResultFetchedAt(
  result: AsyncResult.AsyncResult<unknown, unknown>,
): number | null {
  if (result._tag === "Success") return result.timestamp;
  if (result._tag === "Initial") return null;
  return Option.match(result.previousSuccess, {
    onNone: () => null,
    onSome: (previous) => previous.timestamp,
  });
}

/**
 * Reads follow `@t3tools/shared/adoFreshness`: kept with their read time and re-read only once
 * stale. Mutations run serially per environment, since changes to one issue are order-sensitive;
 * each write re-reads the detail it touched, and the page refreshes the lists it shows.
 */
export function createIssueEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const commandScheduler = createAtomCommandScheduler();
  const serialPerEnvironment = {
    mode: "serial",
    key: ({ environmentId }: { readonly environmentId: string }) => environmentId,
  } as const;
  // Atoms owed a read past the freshness window; `server` also asks the server to skip what it
  // shares, for the refresh button.
  const pendingRefreshes = new WeakMap<
    AtomRegistry.AtomRegistry,
    WeakMap<Atom.Atom<unknown>, { readonly intent: symbol; readonly server: boolean }>
  >();
  const owe = (registry: AtomRegistry.AtomRegistry, atom: Atom.Atom<unknown>, server = true) => {
    let pending = pendingRefreshes.get(registry);
    if (pending === undefined) {
      pending = new WeakMap();
      pendingRefreshes.set(registry, pending);
    }
    // A refresh-button read still owed keeps its claim on the server's caches.
    pending.set(atom, { intent: Symbol(), server: server || pending.get(atom)?.server === true });
  };
  const isOwed = (registry: AtomRegistry.AtomRegistry, atom: Atom.Atom<unknown>) =>
    pendingRefreshes.get(registry)?.has(atom) === true;
  const readOwing = Effect.fn("IssueEnvironment.readOwing")(function* <A, E, R>(
    atom: Atom.Atom<unknown>,
    read: (refresh: boolean) => Effect.Effect<A, E, R>,
  ) {
    const pending = pendingRefreshes.get(yield* AtomRegistry.AtomRegistry);
    const owed = pending?.get(atom);
    if (pending === undefined || owed === undefined) return yield* read(false);
    return yield* read(owed.server).pipe(
      // Invalidation interrupts the read; its replacement still owes the explicit refresh.
      Effect.onExit((exit) =>
        Effect.sync(() => {
          if (!Exit.hasInterrupts(exit) && pending.get(atom)?.intent === owed.intent) {
            pending.delete(atom);
          }
        }),
      ),
    );
  });
  /** The policy for one kind of read; `query` names the atom a refresh is owed on. */
  const freshness = <Input, A>(
    kind: AdoFreshnessKind,
    schema: Schema.Codec<A, unknown>,
    query: (target: {
      readonly environmentId: EnvironmentId;
      readonly input: Input;
    }) => Atom.Atom<unknown>,
  ): QueryFreshness<Input, A> => ({
    isStale: (fetchedAt, now) => isStale(fetchedAt, now, kind),
    isForced: (target, registry) => isOwed(registry, query(target)),
    persistence: persistStampedQuery(schema),
  });
  // Queries the refresh button reads again alongside the listing, wherever they are shown.
  const refreshedWithList = new WeakMap<
    Atom.Atom<unknown>,
    (registry: AtomRegistry.AtomRegistry) => void
  >();
  const followsListRefresh =
    <T, Q extends Atom.Atom<unknown>>(family: (target: T, mountScope?: string) => Q) =>
    (target: T, mountScope?: string): Q => {
      const atom = family(target, mountScope);
      if (!refreshedWithList.has(atom)) {
        refreshedWithList.set(atom, (registry) => {
          const owedAtom = family(target);
          owe(registry, owedAtom);
          registry.refresh(owedAtom);
        });
      }
      return atom;
    };
  type DetailRequest = ReturnType<typeof request<typeof WS_METHODS.issuesDetail>>;
  const detail = createEnvironmentQueryAtomFamily(runtime, {
    label: "environment-data:issues:detail",
    freshness: freshness(
      "live",
      IssueDetail,
      (target: { environmentId: EnvironmentId; input: IssueRef }): Atom.Atom<unknown> =>
        detail(target),
    ),
    // No focus or poll trigger: the sidebar keeps a detail mounted per linked thread, and each
    // read is an `az` call. A detail re-reads when it mounts stale, after a write, or on refresh.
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
      return yield* readOwing(detail({ environmentId, input }), (refresh) =>
        request(WS_METHODS.issuesDetail, refresh ? { ...input, refresh } : input),
      );
    }),
  });
  const detailRef = ({ projectId, tracker, host, scope, key }: IssueRef): IssueRef => ({
    projectId,
    tracker,
    ...(host === undefined ? {} : { host }),
    scope,
    key,
  });
  // A write's own change must show at once, whatever the window says.
  const refreshDetail = (
    { environmentId, input }: { readonly environmentId: EnvironmentId; readonly input: IssueRef },
    registry: AtomRegistry.AtomRegistry,
  ) =>
    Effect.sync(() => {
      const atom = detail({ environmentId, input: detailRef(input) });
      owe(registry, atom, false);
      registry.refresh(atom);
    });
  const linkedThreadSignals = createLinkedThreadRefreshesAtomFamily(runtime);
  type ListRequest = ReturnType<typeof request<typeof WS_METHODS.issuesList>>;
  const listQuery = createEnvironmentQueryAtomFamily(runtime, {
    label: "environment-data:issues:list",
    freshness: freshness("live", IssueListResult, (target: IssueListTarget): Atom.Atom<unknown> =>
      list(target),
    ),
    refreshTrigger: () => issueFocusOrPollSignal,
    execute: Effect.fnUntraced(function* (
      input: IssueListInput,
    ): Effect.fn.Return<
      IssueListResult,
      Effect.Error<ListRequest>,
      Effect.Services<ListRequest> | AtomRegistry.AtomRegistry
    > {
      const {
        target: { environmentId },
      } = yield* EnvironmentSupervisor.EnvironmentSupervisor;
      return yield* readOwing(list({ environmentId, input }), (refresh) =>
        request(WS_METHODS.issuesList, refresh ? { ...input, refresh } : input),
      );
    }),
  });
  // An issue must carry every label asked for, so their order is not part of the listing's key.
  const list = ({ environmentId, input }: IssueListTarget) =>
    listQuery({
      environmentId,
      input: input.labels === undefined ? input : { ...input, labels: [...input.labels].sort() },
    });
  const childrenQuery = createEnvironmentQueryAtomFamily(runtime, {
    // v2: children persisted before test cases were read lack them.
    label: "environment-data:issues:children:v2",
    freshness: freshness(
      "live",
      Schema.Array(IssueChildren),
      (target: { environmentId: EnvironmentId; input: IssueChildrenInput }): Atom.Atom<unknown> =>
        childrenQuery(target),
    ),
    refreshTrigger: () => issueFocusOrPollSignal,
    // Nothing on the server keeps sub-tasks, so an owed read needs no flag.
    execute: (input: IssueChildrenInput) => request(WS_METHODS.issuesChildren, input),
  });
  type BoardRequest = ReturnType<typeof request<typeof WS_METHODS.issuesBoard>>;
  const boardQuery = createEnvironmentQueryAtomFamily(runtime, {
    // v2: a board persisted before every team was read held only the first team.
    label: "environment-data:issues:board:v2",
    freshness: freshness(
      "slow",
      IssueBoard,
      (target: { environmentId: EnvironmentId; input: IssueScopeRef }): Atom.Atom<unknown> =>
        boardQuery(target),
    ),
    refreshTrigger: () => issueFocusOrPollSignal,
    execute: Effect.fnUntraced(function* (
      input: IssueScopeRef,
    ): Effect.fn.Return<
      IssueBoard,
      Effect.Error<BoardRequest>,
      Effect.Services<BoardRequest> | AtomRegistry.AtomRegistry
    > {
      const {
        target: { environmentId },
      } = yield* EnvironmentSupervisor.EnvironmentSupervisor;
      return yield* readOwing(boardQuery({ environmentId, input }), (refresh) =>
        request(WS_METHODS.issuesBoard, refresh ? { ...input, refresh } : input),
      );
    }),
  });
  type CandidatesRequest = ReturnType<typeof request<typeof WS_METHODS.issuesCandidates>>;
  const candidatesQuery = createEnvironmentQueryAtomFamily(runtime, {
    label: "environment-data:issues:candidates",
    freshness: freshness(
      "slow",
      IssueCandidates,
      (target: {
        environmentId: EnvironmentId;
        input: IssueCandidatesInputRef;
      }): Atom.Atom<unknown> => candidatesQuery(target),
    ),
    refreshTrigger: () => issueFocusOrPollSignal,
    execute: Effect.fnUntraced(function* (
      input: IssueCandidatesInputRef,
    ): Effect.fn.Return<
      IssueCandidates,
      Effect.Error<CandidatesRequest>,
      Effect.Services<CandidatesRequest> | AtomRegistry.AtomRegistry
    > {
      const {
        target: { environmentId },
      } = yield* EnvironmentSupervisor.EnvironmentSupervisor;
      return yield* readOwing(candidatesQuery({ environmentId, input }), (refresh) =>
        request(WS_METHODS.issuesCandidates, refresh ? { ...input, refresh } : input),
      );
    }),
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
      if (mode === "background") {
        // A fresh answer stays: re-running it would only flash the list as loading.
        const fetchedAt = issueResultFetchedAt(registry.get(atom));
        // @effect-diagnostics-next-line globalDate:off - Compared with `AsyncResult` timestamps.
        if (fetchedAt !== null && !isStale(fetchedAt, Date.now(), "live")) return;
      } else owe(registry, atom, mode === "manual");
      registry.refresh(atom);
    },
    /** The boards, pickers and sub-tasks shown anywhere, read past every cache with the list. */
    refreshShownWithList(registry: AtomRegistry.AtomRegistry) {
      for (const node of registry.getNodes().values()) refreshedWithList.get(node.atom)?.(registry);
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
    detail,
    /** Marks a detail atom so its next read skips the window and the server's shared copy. */
    oweDetailRefresh: (registry: AtomRegistry.AtomRegistry, atom: Atom.Atom<unknown>) =>
      owe(registry, atom),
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
    /** Sub-tasks of a batch of parents; reused while fresh, so repeats make no request. */
    children: followsListRefresh(childrenQuery),
    /** Board columns and workflow states: slow data, kept for hours unless refreshed by hand. */
    board: followsListRefresh(boardQuery),
    /** A board's item histories, in fixed batches; the server keeps each until the item changes. */
    history: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:issues:history",
      tag: WS_METHODS.issuesHistory,
      staleTimeMs: 5 * 60_000,
    }),
    /** Read when the composer opens: what a scope offers a new issue changes with a commit. */
    templates: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:issues:templates",
      tag: WS_METHODS.issuesTemplates,
      staleTimeMs: 5 * 60_000,
    }),
    /** Labels, people, teams and sprints: slow data, kept for hours unless refreshed by hand. */
    candidates: followsListRefresh(candidatesQuery),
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
    update: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:issues:update",
      tag: WS_METHODS.issuesUpdate,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSuccess: refreshDetail,
    }),
    setState: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:issues:set-state",
      tag: WS_METHODS.issuesSetState,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSuccess: refreshDetail,
    }),
    react: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:issues:react",
      tag: WS_METHODS.issuesReact,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSuccess: refreshDetail,
    }),
  };
}

/** What the pickers ask for: a scope, and a people search where the tracker offers one. */
type IssueCandidatesInputRef = IssueScopeRef & { readonly query?: string | undefined };

export interface IssueListTarget {
  readonly environmentId: EnvironmentId;
  readonly input: IssueListInput;
}

export interface MergedIssueList {
  /** One answer per environment that has one, in target order. */
  readonly answers: ReadonlyArray<readonly [EnvironmentId, IssueListResult]>;
  /** The first environment that failed outright; the others may still have answered. */
  readonly error: string | null;
  readonly isPending: boolean;
  /** When the oldest answer shown was read; null until every environment has one. */
  readonly fetchedAt: number | null;
}

const NO_ISSUE_LISTS: MergedIssueList = {
  answers: [],
  error: null,
  isPending: false,
  fetchedAt: null,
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
export function createMergedIssueListAtoms<E>(
  {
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
  },
  formatError: (cause: Cause.Cause<E>) => string,
) {
  const empty = Atom.make(NO_ISSUE_LISTS).pipe(Atom.withLabel("issues:merged-list:empty"));
  const family = Atom.family((key: string) =>
    Atom.make((get): MergedIssueList => {
      const answers: Array<readonly [EnvironmentId, IssueListResult]> = [];
      let error: string | null = null;
      let isPending = false;
      let fetchedAt: number | null = null;
      let unread = false;
      for (const target of JSON.parse(key) as ReadonlyArray<IssueListTarget>) {
        const result = get(list(target));
        isPending ||= result.waiting;
        if (result._tag === "Failure" && error === null) error = formatError(result.cause);
        const value = Option.getOrNull(AsyncResult.value(result));
        if (value !== null) answers.push([target.environmentId, value]);
        const readAt = issueResultFetchedAt(result);
        if (readAt === null) unread = true;
        else fetchedAt = fetchedAt === null ? readAt : Math.min(fetchedAt, readAt);
      }
      return { answers, error, isPending, fetchedAt: unread ? null : fetchedAt };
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
          "write",
        );
      }
    },
  };
}

export interface IssueCandidatesTarget {
  readonly environmentId: EnvironmentId;
  readonly input: IssueScopeRef;
}

/** What a list filter can offer: the labels and people of every scope asked, each named once. */
export interface MergedIssueCandidates {
  readonly labels: ReadonlyArray<IssueLabelCandidate>;
  readonly assignees: ReadonlyArray<IssueAssigneeCandidate>;
  readonly azureDevOps?: AzureDevOpsIssueFilterChoices | undefined;
  readonly error: string | null;
  readonly isPending: boolean;
  readonly truncated: boolean;
}

const NO_ISSUE_CANDIDATES: MergedIssueCandidates = {
  labels: [],
  assignees: [],
  error: null,
  isPending: false,
  truncated: false,
};

/**
 * Fans out like the merged listing: a scope that fails leaves the others' answers in place.
 * Retry skips scopes that already answered or still have a request in flight.
 */
export function createMergedIssueCandidatesAtoms<E>(
  candidates: (
    target: IssueCandidatesTarget,
  ) => Atom.Atom<AsyncResult.AsyncResult<IssueCandidates, E>>,
  formatError: (cause: Cause.Cause<E>) => string,
) {
  const empty = Atom.make(NO_ISSUE_CANDIDATES).pipe(Atom.withLabel("issues:candidates:empty"));
  const family = Atom.family((key: string) =>
    Atom.make((get): MergedIssueCandidates => {
      const labels = new Map<string, IssueLabelCandidate>();
      const assignees = new Map<string, IssueAssigneeCandidate>();
      const iterations = new Set<string>();
      const iterationTeams = new Map<string, AzureDevOpsIterationTeam>();
      const teamIterations: Record<string, ReadonlyArray<AzureDevOpsTeamIteration>> = {};
      const areas = new Set<string>();
      const itemTypes = new Set<string>();
      let hasAzureDevOps = false;
      let error: string | null = null;
      let isPending = false;
      let truncated = false;
      for (const target of JSON.parse(key) as ReadonlyArray<IssueCandidatesTarget>) {
        const result = get(candidates(target));
        isPending ||= result.waiting;
        if (result._tag === "Failure" && error === null) error = formatError(result.cause);
        const value = Option.getOrNull(AsyncResult.value(result));
        if (value === null) continue;
        truncated ||= value.truncated;
        if (value.azureDevOps) {
          hasAzureDevOps = true;
          for (const path of value.azureDevOps.iterationPath) iterations.add(path);
          for (const team of value.azureDevOps.iterationTeams ?? []) {
            iterationTeams.set(team.id, team);
          }
          Object.assign(teamIterations, value.azureDevOps.teamIterations);
          for (const path of value.azureDevOps.areaPath) areas.add(path);
          for (const type of value.azureDevOps.workItemType) itemTypes.add(type);
        }
        for (const label of value.labels)
          if (!labels.has(label.name)) labels.set(label.name, label);
        for (const actor of value.assignees)
          if (!assignees.has(actor.login)) assignees.set(actor.login, actor);
      }
      return {
        ...(hasAzureDevOps
          ? {
              azureDevOps: {
                iterationPath: [...iterations].sort(),
                iterationTeams: [...iterationTeams.values()].sort((a, b) =>
                  a.name.localeCompare(b.name),
                ),
                teamIterations,
                workItemType: [...itemTypes].sort(),
                areaPath: [...areas].sort(),
              },
            }
          : {}),
        labels: [...labels.values()].sort((a, b) => a.name.localeCompare(b.name)),
        assignees: [...assignees.values()].sort((a, b) => a.login.localeCompare(b.login)),
        error,
        isPending,
        truncated,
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

export interface IssueChildrenTarget {
  readonly environmentId: EnvironmentId;
  readonly input: IssueChildrenInput;
}

export interface MergedIssueChildren {
  readonly byParent: ReadonlyMap<string, IssueChildren>;
  readonly isLoading: boolean;
  /** A batch failed, so some parents may have tasks the listing cannot show. */
  readonly failed: boolean;
}

const NO_ISSUE_CHILDREN: MergedIssueChildren = {
  byParent: new Map(),
  isLoading: false,
  failed: false,
};

/** Parents asked about per request: a listing that grows asks only about the rows it added. */
const ISSUE_CHILDREN_BATCH = 50;

/**
 * The sub-tasks of a listing's parents. Keys are cut into fixed batches by position, so a listing
 * that grows page by page leaves the earlier batches' queries as they were and requests only the
 * new rows. A batch that fails contributes nothing rather than blanking the others, and is
 * reported as `failed`.
 */
export function createIssueChildrenAtoms<E>(
  children: (
    target: IssueChildrenTarget,
  ) => Atom.Atom<AsyncResult.AsyncResult<ReadonlyArray<IssueChildren>, E>>,
) {
  const empty = Atom.make(NO_ISSUE_CHILDREN).pipe(Atom.withLabel("issues:children:empty"));
  const family = Atom.family((key: string) =>
    Atom.make((get): MergedIssueChildren => {
      const { environmentId, scope, batches } = JSON.parse(key) as {
        readonly environmentId: EnvironmentId;
        readonly scope: IssueScopeRef;
        readonly batches: ReadonlyArray<ReadonlyArray<string>>;
      };
      const byParent = new Map<string, IssueChildren>();
      let isLoading = false;
      let failed = false;
      for (const parentKeys of batches) {
        const result = get(children({ environmentId, input: { ...scope, parentKeys } }));
        isLoading ||= result.waiting;
        failed ||= AsyncResult.isFailure(result);
        for (const row of Option.getOrElse(AsyncResult.value(result), () => [])) {
          byParent.set(row.parentKey, row);
        }
      }
      return { byParent, isLoading, failed };
    }).pipe(Atom.withLabel(`issues:children:${key}`)),
  );
  return {
    atom: (
      { environmentId, ...scope }: IssueScopeRef & { readonly environmentId: EnvironmentId },
      parentKeys: ReadonlyArray<string>,
    ) => {
      const unique = [...new Set(parentKeys)];
      if (unique.length === 0) return empty;
      const batches: Array<ReadonlyArray<string>> = [];
      for (let index = 0; index < unique.length; index += ISSUE_CHILDREN_BATCH) {
        batches.push(unique.slice(index, index + ISSUE_CHILDREN_BATCH));
      }
      return family(JSON.stringify({ environmentId, scope, batches }));
    },
  };
}
