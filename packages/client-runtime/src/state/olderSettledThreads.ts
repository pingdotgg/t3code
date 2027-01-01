import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import {
  isListedThreadLineage,
  isOlderSettledDelegatedShell,
  isOlderSettledThreadShell,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2OlderSettledCursor,
  type OrchestrationV2OlderSettledThreads,
  type OrchestrationV2OlderSettledThreadsPage,
  type OrchestrationV2SearchThreadsInput,
  type OrchestrationV2ThreadFamily,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import * as EnvironmentRegistry from "../connection/registry.ts";
import { request } from "../rpc/client.ts";
import { enabledEnvironmentIds } from "./connections.ts";
import { arrayElementsEqual } from "./entities.ts";
import { createEnvironmentQueryAtomFamily, selectEnvironmentQueryData } from "./runtime.ts";
import type { EnvironmentShellState } from "./shell.ts";
import { getShellArrayReplacementIndex } from "./shellReducer.ts";
import { threadFamilyRead } from "./threadFamilies.ts";

// Rows per page of older settled threads: one "Show more" step of the Settled shelf.
const OLDER_SETTLED_PAGE_SIZE = 25;
// A burst of changes (a PR sync touching many old threads) costs one count read.
const COUNT_REREAD_DELAY = "500 millis";

/** Where an environment's shell cut settled threads, and how many are older per project. */
export interface OlderSettled {
  readonly before: string;
  readonly beforeMs: number;
  readonly counts: ReadonlyMap<ProjectId, number>;
  /**
   * Environments whose delegated tasks `counts` and pages include: the ones this client does not
   * have, so it lists those tasks on their own.
   */
  readonly delegatedFrom?: ReadonlyArray<EnvironmentId>;
}

type DelegatedCounts = NonNullable<OrchestrationV2OlderSettledThreads["delegatedCounts"]>;
const NO_DELEGATORS: ReadonlyArray<EnvironmentId> = [];

/** Whether `older.counts` include this row. */
function isCountedOlderSettled(thread: OlderSettledRow, older: OlderSettled): boolean {
  return thread.delegatedFrom == null
    ? isOlderSettledThreadShell(thread, older.beforeMs)
    : older.delegatedFrom?.includes(thread.delegatedFrom.environmentId) === true &&
        isOlderSettledDelegatedShell(thread, older.beforeMs);
}

/** `older` with the delegated tasks of `delegators` counted too. */
function withDelegatedCounts(
  older: OlderSettled,
  delegated: DelegatedCounts,
  delegators: ReadonlyArray<EnvironmentId>,
): OlderSettled {
  if (delegators.length === 0) return older;
  const counts = new Map(older.counts);
  for (const { environmentId, projectId, count } of delegated) {
    if (delegators.includes(environmentId)) {
      counts.set(projectId, (counts.get(projectId) ?? 0) + count);
    }
  }
  return { ...older, counts, delegatedFrom: delegators };
}

/** The scope's projects in one environment, or null for all of them. */
export interface OlderSettledScope {
  readonly environmentId: EnvironmentId;
  readonly projectIds: ReadonlyArray<ProjectId> | null;
}

/**
 * The pages read below an environment's cut. Everything at or above `frontier` is local: pages
 * hold the rows that were there when read, and shell deltas keep that range current. A null
 * frontier means no more can load: every older thread is loaded, or this session has no snapshot.
 */
export interface OlderSettledPages {
  readonly reads: ReadonlyArray<OrchestrationV2ThreadFamily>;
  readonly frontier: OrchestrationV2OlderSettledCursor | null;
  readonly status: "ready" | "pending" | "failed";
}

const NO_PAGES: OlderSettledPages = { reads: [], frontier: null, status: "ready" };

type OlderSettledRow = Pick<
  OrchestrationV2ThreadShell,
  "id" | "projectId" | "lineage" | "delegatedFrom" | "settledOverride" | "settledAt"
>;

export interface OlderSettledShelfEnvironment {
  readonly older: OlderSettled | null;
  readonly pages: OlderSettledPages;
}

/**
 * Scopes in one order, so a shelf keyed on them keeps its pages when the caller's project order
 * changes. Loading a page can reorder the sidebar's projects, which would otherwise drop the page.
 */
export function sortOlderSettledScopes(
  scopes: ReadonlyArray<OlderSettledScope>,
): ReadonlyArray<OlderSettledScope> {
  return scopes
    .map((scope) => ({
      environmentId: scope.environmentId,
      projectIds: scope.projectIds === null ? null : [...scope.projectIds].sort(),
    }))
    .sort((left, right) => left.environmentId.localeCompare(right.environmentId));
}

/** A row's part of the count key, or null when it cannot affect the older count. */
function olderSettledKeyRow(thread: OrchestrationV2ThreadShell, beforeMs: number): string | null {
  if (!isListedThreadLineage(thread.lineage)) return null;
  const older =
    isOlderSettledThreadShell(thread, beforeMs) || isOlderSettledDelegatedShell(thread, beforeMs);
  if (!older && DateTime.toEpochMillis(thread.createdAt) >= beforeMs) return null;
  return `${thread.id}:${thread.projectId}:${older ? 1 : 0}`;
}

/**
 * Changes whenever the older count can: any removal (by largest sequence, so a repeat counts), an
 * older row that arrives, changes or moves project, or an old row arriving outside the set
 * (unsettled). Threads created after the cut never enter it, as threads settle after creation.
 * Archived-thread events arrive as removals too, each costing one count read.
 */
function olderSettledCountKey(
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  beforeMs: number,
  removedAt: ReadonlyMap<ThreadId, number>,
): string {
  let lastRemoval = 0;
  for (const sequence of removedAt.values()) lastRemoval = Math.max(lastRemoval, sequence);
  const rows: string[] = [];
  for (const thread of threads) {
    const row = olderSettledKeyRow(thread, beforeMs);
    if (row !== null) rows.push(row);
  }
  return `${lastRemoval}|${rows.sort().join(",")}`;
}

/** Whether `next` replaced one row of `previous` without changing that row's part of the key. */
function sameOlderSettledKey(
  previous: ReadonlyArray<OrchestrationV2ThreadShell>,
  next: ReadonlyArray<OrchestrationV2ThreadShell>,
  beforeMs: number,
): boolean {
  const index = getShellArrayReplacementIndex(previous, next);
  return (
    index !== undefined &&
    olderSettledKeyRow(previous[index]!, beforeMs) === olderSettledKeyRow(next[index]!, beforeMs)
  );
}

/** Whether a row sits at or above a page cursor in the server's order (settle time desc, id asc). */
function atOrAboveCursor(
  thread: Pick<OrchestrationV2ThreadShell, "id" | "settledAt">,
  cursor: OrchestrationV2OlderSettledCursor,
): boolean {
  if (thread.settledAt === null) return true;
  const settledAt = DateTime.formatIso(thread.settledAt);
  return !(
    settledAt < cursor.settledAt ||
    (cursor.threadId !== undefined && settledAt === cursor.settledAt && thread.id > cursor.threadId)
  );
}

/**
 * Where a shelf over these environments stops listing: the highest frontier of any environment
 * that can still load older threads (its cut until its first page). Rows below it could sort under
 * rows not loaded yet, so the merged list is a correct prefix even while a page loads. A failed
 * environment holds no one back; its Retry rejoins it.
 */
export function settledShelfFrontier(
  environments: ReadonlyArray<OlderSettledShelfEnvironment>,
): OrchestrationV2OlderSettledCursor | null {
  let highest: OrchestrationV2OlderSettledCursor | null = null;
  for (const { older, pages } of environments) {
    if (older === null || pages.frontier === null || pages.status === "failed") continue;
    const frontier = pages.frontier;
    // On a settle-time tie, a cursor with an id stops above one without, and a smaller id higher.
    if (
      highest === null ||
      frontier.settledAt > highest.settledAt ||
      (frontier.settledAt === highest.settledAt &&
        frontier.threadId !== undefined &&
        (highest.threadId === undefined || frontier.threadId < highest.threadId))
    ) {
      highest = frontier;
    }
  }
  return highest;
}

/**
 * Whether the Settled shelf may list a row: at or above the shelf's frontier. So a row that turns
 * older mid-session (a backdated auto-settle, a snooze that ends, an unarchive) waits for the
 * range that holds it.
 */
export function isListedSettledThread(
  thread: Pick<OrchestrationV2ThreadShell, "id" | "settledAt">,
  frontier: OrchestrationV2OlderSettledCursor | null,
): boolean {
  return frontier === null || atOrAboveCursor(thread, frontier);
}

/**
 * Older settled threads in scope that this client does not hold: the server's counts minus the
 * older rows it has. Add it to the local rows for the Settled label or a project's thread count.
 */
export function unloadedOlderSettledCount(input: {
  readonly olderSettled: (environmentId: EnvironmentId) => OlderSettled | null;
  readonly scopes: ReadonlyArray<OlderSettledScope>;
  /** Every row the client holds in scope, in any section. */
  readonly threads: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly source: OlderSettledRow;
  }>;
}): number {
  let unloaded = 0;
  for (const scope of input.scopes) {
    const older = input.olderSettled(scope.environmentId);
    if (older === null) continue;
    if (scope.projectIds === null) {
      for (const count of older.counts.values()) unloaded += count;
    } else {
      for (const projectId of scope.projectIds) unloaded += older.counts.get(projectId) ?? 0;
    }
    for (const thread of input.threads) {
      if (
        thread.environmentId === scope.environmentId &&
        (scope.projectIds === null || scope.projectIds.includes(thread.source.projectId)) &&
        isCountedOlderSettled(thread.source, older)
      ) {
        unloaded -= 1;
      }
    }
  }
  return Math.max(0, unloaded);
}

/**
 * The pages each environment should read: while the shelf lists fewer than `visibleCount` rows,
 * one more for each environment whose frontier is the shelf's, once its pages have loaded. A
 * short page ends an environment's chain; counts can lag a backdated settle, so they do not gate.
 */
export function wantedOlderSettledPages(input: {
  readonly requested: ReadonlyMap<EnvironmentId, number>;
  readonly environments: ReadonlyMap<EnvironmentId, OlderSettledShelfEnvironment>;
  readonly listedCount: number;
  readonly visibleCount: number;
}): ReadonlyMap<EnvironmentId, number> {
  if (input.listedCount >= input.visibleCount) return input.requested;
  const frontier = settledShelfFrontier([...input.environments.values()]);
  if (frontier === null) return input.requested;
  let next: Map<EnvironmentId, number> | null = null;
  for (const [environmentId, { older, pages }] of input.environments) {
    if (older === null || pages.status !== "ready" || pages.frontier === null) continue;
    if (
      pages.frontier.settledAt !== frontier.settledAt ||
      pages.frontier.threadId !== frontier.threadId
    ) {
      continue;
    }
    next ??= new Map(input.requested);
    next.set(environmentId, (input.requested.get(environmentId) ?? 0) + 1);
  }
  return next ?? input.requested;
}

/**
 * Shells that omit older settled threads (`omitOlderSettled`) name the cut and count what they left
 * out. These atoms keep those counts current and read older threads in pages for the Settled shelf.
 */
export function createOlderSettledThreadAtoms<R, ER, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, ER>,
  shellStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<EnvironmentShellState, E>>,
) {
  const shellStateValue = (state: AsyncResult.AsyncResult<EnvironmentShellState, E>) =>
    AsyncResult.getOrElse(state, () => null);

  // Read only for a snapshot that left delegated tasks out.
  const enabledAtom = runtime.atom(
    Stream.unwrap(
      EnvironmentRegistry.EnvironmentRegistry.pipe(
        Effect.map((registry) =>
          SubscriptionRef.changes(registry.entries).pipe(
            Stream.map(
              (entries): ReadonlySet<EnvironmentId> =>
                new Set(enabledEnvironmentIds({ isReady: true, entries })),
            ),
          ),
        ),
      ),
    ),
  );
  /** Delegating environments this client does not have; none until it knows which it has. */
  const unlistedDelegatorsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): ReadonlyArray<EnvironmentId> => {
      const state = shellStateValue(get(shellStateAtom(environmentId)));
      const delegated =
        state === null
          ? undefined
          : Option.getOrNull(state.snapshot)?.olderSettled?.delegatedCounts;
      if (delegated === undefined || delegated.length === 0) return NO_DELEGATORS;
      const enabled = AsyncResult.getOrElse(get(enabledAtom), () => null);
      if (enabled === null) return NO_DELEGATORS;
      const unlisted = new Set(
        delegated.flatMap((entry) =>
          enabled.has(entry.environmentId) ? [] : [entry.environmentId],
        ),
      );
      return unlisted.size === 0 ? NO_DELEGATORS : [...unlisted].sort();
    }).pipe(
      Atom.withEquality(arrayElementsEqual<EnvironmentId>),
      Atom.withLabel(`environment-unlisted-delegators:${environmentId}`),
    ),
  );
  const delegatedInput = (delegators: ReadonlyArray<EnvironmentId>) =>
    delegators.length === 0 ? {} : { delegatedFromEnvironmentIds: delegators };

  const countReadAtom = createEnvironmentQueryAtomFamily(runtime, {
    label: "environment-data:orchestration:older-settled-counts",
    staleTimeMs: Number.POSITIVE_INFINITY,
    // A newer key unmounts this read; with no idle time its wait is interrupted before the RPC.
    idleTtlMs: 0,
    execute: Effect.fn("OlderSettledThreads.readCounts")(function* (input: {
      readonly generation: number;
      readonly before: string;
      readonly key: string;
      readonly delegators: ReadonlyArray<EnvironmentId>;
    }) {
      yield* Effect.sleep(COUNT_REREAD_DELAY);
      return yield* request(ORCHESTRATION_V2_WS_METHODS.getOlderSettledThreads, {
        before: { settledAt: input.before },
        ...delegatedInput(input.delegators),
        limit: 0,
      });
    }),
  });

  const pageReadAtom = createEnvironmentQueryAtomFamily(runtime, {
    label: "environment-data:orchestration:older-settled-page",
    staleTimeMs: Number.POSITIVE_INFINITY,
    // A collapsed shelf keeps no read alive, as an idle one runs again when a reconnect replaces
    // the session.
    idleTtlMs: 0,
    execute: Effect.fn("OlderSettledThreads.readPage")(function* (input: {
      readonly generation: number;
      readonly projectIds: ReadonlyArray<ProjectId> | null;
      readonly before: OrchestrationV2OlderSettledCursor;
      readonly delegators: ReadonlyArray<EnvironmentId>;
    }) {
      return yield* request(ORCHESTRATION_V2_WS_METHODS.getOlderSettledThreads, {
        before: input.before,
        ...(input.projectIds === null ? {} : { projectIds: input.projectIds }),
        ...delegatedInput(input.delegators),
        limit: OLDER_SETTLED_PAGE_SIZE,
        compactShell: true,
        compactIds: true,
      });
    }),
  });

  const countsOf = (source: {
    readonly counts: OrchestrationV2OlderSettledThreadsPage["counts"];
  }) => new Map(source.counts.map(({ projectId, count }) => [projectId, count] as const));

  const olderSettledAtom = Atom.family((environmentId: EnvironmentId) => {
    let generation = -1;
    // The key of the first state seen this generation, when that state is the snapshot itself.
    let snapshotKey: string | null = null;
    // What `key` was built from. A single-row patch that keeps the row's part advances `threads`.
    let keyInputs: {
      threads: ReadonlyArray<OrchestrationV2ThreadShell>;
      readonly removedAt: ReadonlyMap<ThreadId, number>;
      readonly beforeMs: number;
    } | null = null;
    let key = "";
    let fromSnapshot: OlderSettled | null = null;
    let countedDelegators = NO_DELEGATORS;
    let lastRead: OlderSettled | null = null;
    let lastReadPage: OrchestrationV2OlderSettledThreadsPage | null = null;
    return Atom.make((get): OlderSettled | null => {
      const state = shellStateValue(get(shellStateAtom(environmentId)));
      const snapshot = state === null ? null : Option.getOrNull(state.snapshot);
      const cut = snapshot?.olderSettled;
      if (state === null || snapshot === null || cut === undefined) return null;
      const delegators = get(unlistedDelegatorsAtom(environmentId));
      if (
        fromSnapshot?.before !== cut.before ||
        state.generation !== generation ||
        countedDelegators !== delegators
      ) {
        countedDelegators = delegators;
        lastRead = null;
        fromSnapshot = withDelegatedCounts(
          {
            before: cut.before,
            beforeMs: DateTime.toEpochMillis(DateTime.makeUnsafe(cut.before)),
            counts: countsOf(cut),
          },
          cut.delegatedCounts ?? [],
          delegators,
        );
      }
      // Most shell updates move only the cursor; the key needs new rows or removals.
      if (keyInputs?.threads !== snapshot.threads || keyInputs.removedAt !== state.removedAt) {
        const { beforeMs } = fromSnapshot;
        if (
          keyInputs?.removedAt === state.removedAt &&
          keyInputs.beforeMs === beforeMs &&
          sameOlderSettledKey(keyInputs.threads, snapshot.threads, beforeMs)
        ) {
          keyInputs.threads = snapshot.threads;
        } else {
          keyInputs = { threads: snapshot.threads, removedAt: state.removedAt, beforeMs };
          key = olderSettledCountKey(snapshot.threads, beforeMs, state.removedAt);
        }
      }
      if (state.generation !== generation) {
        generation = state.generation;
        snapshotKey = snapshot.snapshotSequence === cut.asOfSequence ? key : null;
        lastRead = null;
      }
      // Generation 0 is a cached shell: no reads until this session's first snapshot.
      if (key === snapshotKey || state.generation === 0) return fromSnapshot;
      const read = selectEnvironmentQueryData(
        get(
          countReadAtom({
            environmentId,
            input: { generation: state.generation, before: cut.before, key, delegators },
          }),
        ),
      );
      if (read !== null && read !== lastReadPage) {
        lastReadPage = read;
        lastRead = { ...fromSnapshot, counts: countsOf(read) };
      }
      return lastRead ?? fromSnapshot;
    }).pipe(Atom.withLabel(`environment-older-settled:${environmentId}`));
  });

  const withAllDelegatedAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): OlderSettled | null => {
      const older = get(olderSettledAtom(environmentId));
      const state = shellStateValue(get(shellStateAtom(environmentId)));
      const delegated =
        state === null
          ? undefined
          : Option.getOrNull(state.snapshot)?.olderSettled?.delegatedCounts;
      if (older === null || delegated === undefined || delegated.length === 0) return older;
      const counted = older.delegatedFrom ?? NO_DELEGATORS;
      const missing = [...new Set(delegated.map((entry) => entry.environmentId))].filter(
        (id) => !counted.includes(id),
      );
      if (missing.length === 0) return older;
      return {
        ...withDelegatedCounts(older, delegated, missing),
        delegatedFrom: [...counted, ...missing],
      };
    }).pipe(Atom.withLabel(`environment-older-settled-with-delegated:${environmentId}`)),
  );

  const pagesKey = (scope: OlderSettledScope, pages: number) =>
    JSON.stringify([
      scope.environmentId,
      scope.projectIds === null ? null : [...scope.projectIds].sort(),
      pages,
    ]);

  const pagesAtom = Atom.family((key: string) => {
    const [environmentId, projectIds, pages] = JSON.parse(key) as [
      EnvironmentId,
      ReadonlyArray<ProjectId> | null,
      number,
    ];
    let previous = NO_PAGES;
    const keep = (next: OlderSettledPages): OlderSettledPages => {
      const same =
        next.status === previous.status &&
        next.frontier?.settledAt === previous.frontier?.settledAt &&
        next.frontier?.threadId === previous.frontier?.threadId &&
        (next.frontier === null) === (previous.frontier === null) &&
        next.reads.length === previous.reads.length &&
        next.reads.every((read, index) => read === previous.reads[index]);
      if (!same) previous = next;
      return previous;
    };
    return Atom.make((get) => {
      const state = shellStateValue(get(shellStateAtom(environmentId)));
      const cut = state === null ? undefined : Option.getOrNull(state.snapshot)?.olderSettled;
      if (state === null || cut === undefined) return keep(NO_PAGES);
      const held = Option.getOrNull(get.self<OlderSettledPages>());
      // Growing another environment remounts all rows. Keep this shelf's pages while it is
      // paused, without a frontier that would hold the other environments back.
      if (state.generation === 0) {
        return keep(held === null ? NO_PAGES : { ...NO_PAGES, reads: held.reads });
      }
      let frontier: OrchestrationV2OlderSettledCursor = { settledAt: cut.before };
      if (pages === 0) return keep({ reads: [], frontier, status: "ready" });
      const delegators = get(unlistedDelegatorsAtom(environmentId));
      const reads: OrchestrationV2ThreadFamily[] = [];
      for (let index = 0; index < pages; index += 1) {
        const result = get(
          pageReadAtom({
            environmentId,
            input: { generation: state.generation, projectIds, before: frontier, delegators },
          }),
        );
        const page = selectEnvironmentQueryData(result);
        if (page === null) {
          const status = threadFamilyRead(result) === "failed" ? "failed" : "pending";
          // A cache resume keeps the pages it holds until all are read again. A pending frontier
          // would hide their rows; a failed one does not, and Retry reads from it.
          if (state.resumedFromCache && held !== null && held.reads.length > reads.length) {
            return keep({
              reads: held.reads,
              frontier: status === "failed" ? frontier : null,
              status,
            });
          }
          return keep({ reads, frontier, status });
        }
        reads.push(page);
        const last = page.threads.at(-1);
        if (page.threads.length < OLDER_SETTLED_PAGE_SIZE || last?.settledAt == null) {
          return keep({ reads, frontier: null, status: "ready" });
        }
        frontier = { settledAt: DateTime.formatIso(last.settledAt), threadId: last.id };
      }
      return keep({ reads, frontier, status: "ready" });
    }).pipe(Atom.withLabel(`environment-older-settled-pages:${key}`));
  });

  const pageRowsAtom = Atom.family((key: string) =>
    Atom.map(pagesAtom(key), (pages) => pages.reads).pipe(
      Atom.withLabel(`environment-older-settled-page-rows:${key}`),
    ),
  );

  const searchGenerationAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): number | "waiting" | "none" => {
      const state = shellStateValue(get(shellStateAtom(environmentId)));
      if (state !== null && state.generation > 0) return state.generation;
      return state?.status === "synchronizing" ? "waiting" : "none";
    }),
  );
  const searchReadAtom = createEnvironmentQueryAtomFamily(runtime, {
    label: "environment-data:orchestration:older-settled-search",
    staleTimeMs: 0,
    idleTtlMs: 0,
    execute: Effect.fn("OlderSettledThreads.search")(function* (input: {
      readonly generation: number;
      readonly search: OrchestrationV2SearchThreadsInput;
    }) {
      return yield* request(ORCHESTRATION_V2_WS_METHODS.searchThreads, input.search);
    }),
  });
  // Keyed by shell generation like pages: rows read before a new snapshot do not merge, so the
  // search reads them again.
  const searchAtom = Atom.family((key: string) => {
    const [environmentId, search] = JSON.parse(key) as [
      EnvironmentId,
      OrchestrationV2SearchThreadsInput,
    ];
    return Atom.make((get) => {
      const generation = get(searchGenerationAtom(environmentId));
      // Nothing is read before this session's first snapshot, which would drop the rows. It shows
      // as loading only while that snapshot is on its way, so an offline environment never spins.
      return typeof generation === "number"
        ? get(searchReadAtom({ environmentId, input: { generation, search } }))
        : AsyncResult.initial(generation === "waiting");
    }).pipe(Atom.withLabel(`environment-older-settled-search:${key}`));
  });

  // One read for a shelf that spans environments: each one's cut, counts and pages.
  const shelfAtom = Atom.family((key: string) => {
    const entries = JSON.parse(key) as ReadonlyArray<readonly [string, string]>;
    let previous: ReadonlyMap<EnvironmentId, OlderSettledShelfEnvironment> = new Map();
    return Atom.make((get): ReadonlyMap<EnvironmentId, OlderSettledShelfEnvironment> => {
      const shelf = new Map<EnvironmentId, OlderSettledShelfEnvironment>();
      let changed = previous.size !== entries.length;
      for (const [environmentId, pagesKey] of entries) {
        const older = get(olderSettledAtom(environmentId as EnvironmentId));
        const pages = get(pagesAtom(pagesKey));
        const prior = previous.get(environmentId as EnvironmentId);
        changed ||= prior?.older !== older || prior.pages !== pages;
        shelf.set(environmentId as EnvironmentId, { older, pages });
      }
      if (changed) previous = shelf;
      return previous;
    }).pipe(Atom.withLabel(`environment-older-settled-shelf:${key}`));
  });

  /** Reads a failed page again (a no-op when none failed); the pages after it follow. */
  const retryPages = (
    registry: AtomRegistry.AtomRegistry,
    scope: OlderSettledScope,
    pages: number,
  ) => {
    const state = shellStateValue(registry.get(shellStateAtom(scope.environmentId)));
    const result = registry.get(pagesAtom(pagesKey(scope, pages)));
    if (state === null || result.status !== "failed" || result.frontier === null) return;
    registry.refresh(
      pageReadAtom({
        environmentId: scope.environmentId,
        input: {
          generation: state.generation,
          projectIds: scope.projectIds === null ? null : [...scope.projectIds].sort(),
          before: result.frontier,
          delegators: registry.get(unlistedDelegatorsAtom(scope.environmentId)),
        },
      }),
    );
  };

  return {
    /** The environment's cut and current counts, or null when its shell keeps every settled thread. */
    olderSettledAtom,
    /**
     * The same, counting every delegated task the shell left out too. For what a project holds,
     * such as a removal confirm.
     */
    withAllDelegatedAtom,
    /** Each scope's cut, counts and first `pages` pages. */
    shelfAtom: (
      scopes: ReadonlyArray<{ readonly scope: OlderSettledScope; readonly pages: number }>,
    ) =>
      shelfAtom(
        JSON.stringify(
          scopes.map(({ scope, pages }) => [scope.environmentId, pagesKey(scope, pages)] as const),
        ),
      ),
    retryPages,
    /** The first `pages` pages below the cut for one scope, read in order. */
    pagesAtom: (scope: OlderSettledScope, pages: number) => pagesAtom(pagesKey(scope, pages)),
    /** Their rows, for `createThreadFamilyAtoms(...).mountRows`, under `rowsKey`. */
    pageRowsAtom: (scope: OlderSettledScope, pages: number) => pageRowsAtom(pagesKey(scope, pages)),
    rowsKey: (scope: OlderSettledScope, pages: number) => `older-settled:${pagesKey(scope, pages)}`,
    /** `orchestration.searchThreads` for a search that asks for older settled rows. */
    searchAtom: (environmentId: EnvironmentId, search: OrchestrationV2SearchThreadsInput) =>
      searchAtom(JSON.stringify([environmentId, search])),
  };
}

/**
 * Whether a project has any thread, loaded or only counted as older settled.
 * A per-project boolean, so readers update when it flips, not on every
 * thread-shell change (which is frequent while agents work).
 */
export function createProjectHasThreadsAtom(sources: {
  readonly threadRefsByProject: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<ReadonlyMap<ProjectId, ReadonlyArray<unknown>>>;
  readonly olderSettled: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<{ readonly counts: ReadonlyMap<ProjectId, number> } | null>;
}) {
  return Atom.family(({ environmentId, projectId }: ScopedProjectRef) =>
    Atom.make(
      (get) =>
        (get(sources.olderSettled(environmentId))?.counts.get(projectId) ?? 0) > 0 ||
        (get(sources.threadRefsByProject(environmentId)).get(projectId)?.length ?? 0) > 0,
    ).pipe(Atom.withLabel(`project-has-threads:${environmentId}:${projectId}`)),
  );
}
