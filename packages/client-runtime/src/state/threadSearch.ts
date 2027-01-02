import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import {
  isListedThreadLineage,
  type OrchestrationV2SearchThreadsInput,
  type OrchestrationV2SearchThreadsResult,
  type OrchestrationV2ThreadFamily,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestrationSearchThreadsInput,
  type OrchestrationThreadSearchMatch,
} from "@t3tools/contracts/threadSearch";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import {
  foldSearchQuery,
  foldWords,
  messageSearchTokens,
  THREAD_OPEN_DEDUPE_MS,
  type ThreadSearchSubject,
} from "@t3tools/shared/paletteSearch";
import { foldLatinDiacritics } from "@t3tools/shared/path";
import { threadSearchPullRequests } from "@t3tools/shared/threadPullRequests";

import { threadKey } from "./entities.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { getThreadSortTimestamp } from "./threadSort.ts";

/**
 * This client's own thread opens. Recents and palette ranking read them before the server echo
 * arrives, and they decide when an open is worth sending. One per client, shared by its palette and
 * its visit tracker.
 */
export interface ThreadOpenLedger {
  /** Records that this client opened a thread, and says whether to send the open now. */
  readonly claim: (environmentId: EnvironmentId, threadId: string, now: number) => boolean;
  /** Clears the active-thread dedupe lock when leaving a thread so returning persists a new open. */
  readonly release: (environmentId: EnvironmentId, threadId: string) => void;
  /**
   * What the web and mobile palettes rank a thread shell by. Pass the environment label only
   * when there are two or more environments.
   */
  readonly subject: (
    thread: ThreadSearchShell,
    projectTitle: string | null | undefined,
    environmentLabel?: string | null,
  ) => ThreadSearchSubject;
  /** A thread's recency alone, for callers that rank without searching. */
  readonly recency: (thread: ThreadSearchShell) => ThreadRecency;
}

export function makeThreadOpenLedger(): ThreadOpenLedger {
  // When this client last sent an open per thread, by its own clock: a server timestamp would be
  // off by any clock skew. Reopening the same active thread within THREAD_OPEN_DEDUPE_MS is
  // deduped, while switching to another thread sends an open so the server persists the latest
  // access order.
  const sentOpens = new Map<string, number>();
  // When this client last opened each thread, sent or not.
  const localOpens = new Map<EnvironmentId, Map<string, number>>();
  let lastOpenedKey: string | null = null;
  // A keystroke ranks the same shells again, so a subject is built once per shell.
  const subjects = new WeakMap<
    ThreadSearchShell,
    {
      readonly projectTitle: string | null | undefined;
      readonly environmentLabel: string | null | undefined;
      readonly localOpenedAt: number;
      readonly subject: ThreadSearchSubject;
    }
  >();
  return {
    claim: (environmentId, threadId, now) => {
      let byThread = localOpens.get(environmentId);
      if (byThread === undefined) {
        byThread = new Map();
        localOpens.set(environmentId, byThread);
      }
      if (now > (byThread.get(threadId) ?? Number.NEGATIVE_INFINITY)) byThread.set(threadId, now);
      const key = `${environmentId}:${threadId}`;
      if (
        key === lastOpenedKey &&
        now - (sentOpens.get(key) ?? Number.NEGATIVE_INFINITY) < THREAD_OPEN_DEDUPE_MS
      ) {
        return false;
      }
      lastOpenedKey = key;
      sentOpens.set(key, now);
      return true;
    },
    release: (environmentId, threadId) => {
      if (lastOpenedKey === `${environmentId}:${threadId}`) lastOpenedKey = null;
    },
    subject: (thread, projectTitle, environmentLabel) => {
      const cached = subjects.get(thread);
      const localOpenedAt = localOpens.get(thread.environmentId)?.get(thread.id) ?? 0;
      if (
        cached !== undefined &&
        cached.projectTitle === projectTitle &&
        cached.environmentLabel === environmentLabel &&
        cached.localOpenedAt === localOpenedAt
      ) {
        return cached.subject;
      }
      const subject = buildThreadSearchSubject(
        thread,
        projectTitle,
        environmentLabel,
        localOpenedAt,
      );
      subjects.set(thread, { projectTitle, environmentLabel, localOpenedAt, subject });
      return subject;
    },
    recency: (thread) =>
      threadRecency(thread, localOpens.get(thread.environmentId)?.get(thread.id) ?? 0),
  };
}

/**
 * The ledger apps/web and mobile record opens in. Their palettes and client-runtime's thread lists
 * rank by its subjects; web-effect provides its own through `ThreadOpens`.
 */
export const appThreadOpens = makeThreadOpenLedger();
export const threadSearchSubject = appThreadOpens.subject;
export const threadSearchRecency = appThreadOpens.recency;
export const claimThreadOpen = appThreadOpens.claim;

/** The client's open ledger, for clients that read client-runtime without atoms. */
export class ThreadOpens extends Context.Service<ThreadOpens, ThreadOpenLedger>()(
  "@t3tools/client-runtime/state/threadSearch/ThreadOpens",
) {
  static readonly layer = Layer.sync(ThreadOpens, makeThreadOpenLedger);
}

export interface EnvironmentThreadSearchMatch extends OrchestrationThreadSearchMatch {
  readonly environmentId: EnvironmentId;
}

export interface ThreadSearchResultsState {
  readonly matches: ReadonlyArray<EnvironmentThreadSearchMatch>;
  readonly isLoading: boolean;
  /**
   * Every environment asked failed to answer, so an empty result says nothing about matches. One
   * environment failing beside another that answered still counts as an answer.
   */
  readonly failed: boolean;
  /** Rows of matching older settled threads, which shells that omit them do not hold. */
  readonly rows: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly read: OrchestrationV2ThreadFamily;
  }>;
}

// Pickers test one query against every title, so the last query's words are kept (long pastes are not).
let lastTitleSearch: { readonly query: string; readonly words: ReadonlyArray<string> } | undefined;

function titleQueryWords(query: string): ReadonlyArray<string> {
  if (lastTitleSearch?.query === query) return lastTitleSearch.words;
  // Locale-free like the server: Turkish casing would turn the folded "I" of "İ" into "ı".
  const needle = foldSearchQuery(foldLatinDiacritics(query));
  // An exact query ("fix sidebar") matches its words together; otherwise each word matches anywhere.
  const words =
    needle.length === 0 ? [] : needle.startsWith('"') ? [needle.slice(1, -1)] : needle.split(" ");
  if (query.length <= 1024) lastTitleSearch = { query, words };
  return words;
}

/**
 * Local title filter for pickers that also show server title search results.
 * Folds like the server search, so it keeps the older threads that search returned.
 */
export function threadTitleMatchesQuery(title: string, query: string): boolean {
  const words = titleQueryWords(query);
  if (words.length === 0) return true;
  const folded = foldWords(foldLatinDiacritics(title));
  return words.every((word) => folded.includes(word));
}

export function isFoundUnderParent(thread: {
  readonly [Key in "delegatedFrom" | "parentMoved" | "settledOverride"]?:
    | EnvironmentThreadShell[Key]
    | undefined;
}): boolean {
  return (
    thread.delegatedFrom != null &&
    (thread.parentMoved !== true || thread.settledOverride === "settled")
  );
}

type MovableThread = Pick<EnvironmentThreadShell, "environmentId" | "id"> & {
  readonly handoff?: EnvironmentThreadShell["handoff"] | undefined;
  readonly movedFrom?: EnvironmentThreadShell["movedFrom"];
};

/**
 * The threads `keep` accepts, without the copies moved threads left behind. A copy whose machine
 * went offline before this client heard of the move is known only from its continuation.
 */
export function filterWithoutMovedCopies<T extends MovableThread>(
  threads: ReadonlyArray<T>,
  keep: (thread: T) => boolean,
): T[] {
  const copies = new Set<string>();
  const kept = threads.filter((thread) => {
    if (thread.movedFrom !== undefined) copies.add(threadKey(thread.movedFrom));
    return thread.handoff?.state !== "departed" && keep(thread);
  });
  if (copies.size === 0) return kept;
  return kept.filter(
    (thread) =>
      !copies.has(threadKey({ environmentId: thread.environmentId, threadId: thread.id })),
  );
}

// Sidebar rows are already filtered by lineage and pin, so pinned children stay searchable.
export function filterSearchableThreadRows(threads: readonly EnvironmentThreadShell[]) {
  return filterWithoutMovedCopies(threads, (thread) => !isFoundUnderParent(thread));
}

/**
 * Filters a thread list to top-level searchable conversations: excludes archived
 * threads, subagents, remote delegates (`delegatedFrom`), side chats, workflow
 * steps, and departed handoff copies. An unsettled delegate whose parent moved away
 * has no other place, so search finds it.
 */
export function filterSearchableThreads<
  T extends MovableThread &
    Pick<EnvironmentThreadShell, "archivedAt" | "lineage"> & {
      readonly delegatedFrom?: EnvironmentThreadShell["delegatedFrom"] | undefined;
      readonly parentMoved?: EnvironmentThreadShell["parentMoved"];
      readonly settledOverride?: EnvironmentThreadShell["settledOverride"] | undefined;
    },
>(threads: ReadonlyArray<T>): T[] {
  return filterWithoutMovedCopies(
    threads,
    (thread) =>
      thread.archivedAt === null &&
      !isFoundUnderParent(thread) &&
      isListedThreadLineage(thread.lineage),
  );
}

/**
 * The caller's project scope, which limits message hits on every environment, and how a search
 * reaches environments whose shells omit older settled threads (others ignore it): its names for
 * environments, which its own ranking matches, and whether to skip message search.
 */
export const ThreadSearchScope = Schema.Struct({
  /** Per-environment project filter; environments absent from this map are skipped. */
  projectIdsByEnvironment: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Array(ProjectId)),
  ),
  environmentLabels: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  titlesOnly: Schema.optionalKey(Schema.Boolean),
});
export type ThreadSearchScope = typeof ThreadSearchScope.Type;

export function groupProjectIdsByEnvironment(
  refs: ReadonlyArray<ScopedProjectRef>,
): Readonly<Record<string, ReadonlyArray<ProjectId>>> {
  const grouped = new Map<string, ProjectId[]>();
  for (const ref of refs) {
    let existing = grouped.get(ref.environmentId);
    if (existing === undefined) {
      existing = [];
      grouped.set(ref.environmentId, existing);
    }
    if (!existing.includes(ref.projectId)) existing.push(ref.projectId);
  }
  const sortedEntries = [...grouped.entries()].sort(([left], [right]) => left.localeCompare(right));
  const result: Record<string, ProjectId[]> = {};
  for (const [environmentId, ids] of sortedEntries) {
    ids.sort((left, right) => left.localeCompare(right));
    result[environmentId] = ids;
  }
  return result;
}

export function makeThreadListSearchScope(
  environmentIds: ReadonlyArray<EnvironmentId>,
  environmentLabelById: ReadonlyMap<EnvironmentId, string> | undefined,
  projectRefs: ReadonlyArray<ScopedProjectRef> | null,
): ThreadSearchScope {
  const projects =
    projectRefs === null
      ? {}
      : { projectIdsByEnvironment: groupProjectIdsByEnvironment(projectRefs) };
  if (environmentLabelById === undefined) return projects;

  const labels: Array<[EnvironmentId, string]> = [];
  for (const environmentId of environmentIds) {
    const label = environmentLabelById.get(environmentId);
    if (label !== undefined) labels.push([environmentId, label]);
  }
  return { ...projects, environmentLabels: Object.fromEntries(labels) };
}

const ThreadSearchKey = Schema.fromJsonString(
  Schema.Union([
    Schema.Tuple([Schema.Array(EnvironmentId), OrchestrationSearchThreadsInput.fields.query]),
    Schema.Tuple([
      Schema.Array(EnvironmentId),
      OrchestrationSearchThreadsInput.fields.query,
      ThreadSearchScope,
    ]),
  ]),
);
const decodeThreadSearchKey = Schema.decodeUnknownOption(ThreadSearchKey);
const EMPTY_SEARCH_ROWS: ThreadSearchResultsState["rows"] = [];
const EMPTY_READS: ReadonlyArray<OrchestrationV2ThreadFamily> = [];

export function makeThreadSearchKey(
  environmentIds: ReadonlyArray<EnvironmentId>,
  query: string,
  scope: ThreadSearchScope = {},
): string {
  const sorted = [...environmentIds].sort((left, right) => left.localeCompare(right));
  return JSON.stringify(Object.keys(scope).length === 0 ? [sorted, query] : [sorted, query, scope]);
}

function parseThreadSearchKey(key: string) {
  return decodeThreadSearchKey(key);
}

export function threadSearchMatchKey(
  match: Pick<EnvironmentThreadSearchMatch, "environmentId" | "threadId">,
): string {
  return JSON.stringify([match.environmentId, match.threadId]);
}

/**
 * Message matches from every environment, plus, from environments whose shells omit older settled
 * threads (`olderSettledBefore` is set), the rows of the best older matches. Callers mount those
 * rows (`rows`) so their own ranking sees them, as it sees shell rows.
 */
export function createThreadSearchResultsAtomFamily<E>(options: {
  readonly getSearchAtom: (
    environmentId: EnvironmentId,
    input: OrchestrationV2SearchThreadsInput,
  ) => Atom.Atom<AsyncResult.AsyncResult<OrchestrationV2SearchThreadsResult, E>>;
  readonly olderSettledBefore?: (environmentId: EnvironmentId) => Atom.Atom<string | null>;
  readonly labelPrefix: string;
}) {
  const results = Atom.family((key: string) =>
    Atom.make((get): ThreadSearchResultsState => {
      const parsedKey = parseThreadSearchKey(key);
      if (Option.isNone(parsedKey)) {
        return { matches: [], isLoading: false, failed: false, rows: EMPTY_SEARCH_ROWS };
      }

      const [environmentIds, query, scope = {}] = parsedKey.value;
      // The server needs a word of three or more letters to match messages.
      const searchMessages =
        scope.titlesOnly !== true && messageSearchTokens(query).long.length > 0;
      const matches: EnvironmentThreadSearchMatch[] = [];
      const rows: Array<ThreadSearchResultsState["rows"][number]> = [];
      let isLoading = false;
      let asked = 0;
      let failures = 0;

      for (const environmentId of environmentIds) {
        const before = options.olderSettledBefore
          ? get(options.olderSettledBefore(environmentId))
          : null;
        if (!searchMessages && before === null) continue;
        const label = scope.environmentLabels?.[environmentId];
        const envProjectIds = scope.projectIdsByEnvironment?.[environmentId];
        if (scope.projectIdsByEnvironment !== undefined && (envProjectIds?.length ?? 0) === 0) {
          continue;
        }
        const result = get(
          options.getSearchAtom(environmentId, {
            query,
            ...(envProjectIds === undefined ? {} : { projectIds: envProjectIds }),
            ...(before === null
              ? {}
              : {
                  olderSettledBefore: before,
                  ...(label === undefined ? {} : { environmentLabel: label }),
                  ...(searchMessages ? {} : { titlesOnly: true }),
                }),
          }),
        );
        isLoading ||= result.waiting;
        asked += 1;
        if (AsyncResult.isFailure(result)) failures += 1;
        const value = AsyncResult.getOrElse(result, () => null);
        if (value !== null) {
          matches.push(...value.matches.map((match) => ({ ...match, environmentId })));
          if (value.threads !== undefined && value.threads.length > 0) {
            rows.push({
              environmentId,
              read: { snapshotSequence: value.snapshotSequence ?? 0, threads: value.threads },
            });
          }
        }
      }

      return {
        matches,
        isLoading,
        failed: asked > 0 && failures === asked,
        rows: rows.length === 0 ? EMPTY_SEARCH_ROWS : rows,
      };
    }).pipe(Atom.withLabel(`${options.labelPrefix}:${key}`)),
  );
  const rowsAtom = Atom.family((rowsKey: string) => {
    const [key, environmentId] = JSON.parse(rowsKey) as [string, EnvironmentId];
    let previous = EMPTY_READS;
    return Atom.make((get) => {
      const next = get(results(key)).rows.flatMap((row) =>
        row.environmentId === environmentId ? [row.read] : [],
      );
      if (next.length === previous.length && next.every((read, index) => read === previous[index]))
        return previous;
      previous = next.length === 0 ? EMPTY_READS : next;
      return previous;
    }).pipe(Atom.withLabel(`${options.labelPrefix}-rows:${rowsKey}`));
  });
  return {
    results,
    /** One environment's older settled rows for a search key, for `mountRows`. */
    rows: (key: string, environmentId: EnvironmentId) =>
      rowsAtom(JSON.stringify([key, environmentId])),
  };
}

export type ThreadSearchShell = Pick<
  EnvironmentThreadShell,
  | "environmentId"
  | "id"
  | "title"
  | "branch"
  | "createdAt"
  | "updatedAt"
  | "latestUserMessageAt"
  | "latestUserAuthoredMessageAt"
  | "opens"
> &
  Partial<
    Pick<
      EnvironmentThreadShell,
      | "projectId"
      | "settledOverride"
      | "pinnedAt"
      | "pullRequests"
      | "linkedPullRequest"
      | "branchPullRequest"
      | "issues"
    >
  >;

type ThreadRecency = Required<Pick<ThreadSearchSubject, "activityAt" | "opens">>;

function threadRecency(thread: ThreadSearchShell, localOpenedAt: number): ThreadRecency {
  const activityAt = getThreadSortTimestamp(thread, "updated_at");
  // This client's own latest open counts too: the server merged it, or has
  // no record yet (an older server ignores opens).
  const opens =
    localOpenedAt > (thread.opens?.openedAt ?? 0)
      ? {
          score: 1,
          picks: [],
          ...thread.opens,
          ...(thread.opens && thread.opens.scoredAt === undefined
            ? { scoredAt: thread.opens.openedAt }
            : {}),
          openedAt: localOpenedAt,
        }
      : (thread.opens ?? null);
  return { activityAt: Number.isFinite(activityAt) ? activityAt : null, opens };
}

function buildThreadSearchSubject(
  thread: ThreadSearchShell,
  projectTitle: string | null | undefined,
  environmentLabel: string | null | undefined,
  localOpenedAt: number,
): ThreadSearchSubject {
  const { activityAt, opens } = threadRecency(thread, localOpenedAt);
  const untouchedAutomated =
    thread.latestUserMessageAt !== null &&
    thread.latestUserAuthoredMessageAt === null &&
    opens === null;
  return {
    id: thread.id,
    title: thread.title,
    branch: thread.branch,
    projectTitle: projectTitle ?? null,
    environmentLabel: environmentLabel ?? null,
    pullRequests: threadSearchPullRequests(thread),
    ...(thread.issues?.length ? { issues: thread.issues } : {}),
    activityAt,
    opens,
    ...(untouchedAutomated ? { untouchedAutomated: true } : {}),
    ...(thread.settledOverride === "settled" ? { settled: true } : {}),
    ...(thread.pinnedAt != null ? { pinned: true } : {}),
  };
}

/** Message result keys in the order a search box last showed them for `query`. */
export interface ShownOrder {
  readonly query: string;
  readonly keys: ReadonlyArray<string>;
  /** How many of `keys` are on screen; only those hold their places. */
  readonly shown: number;
  /** The match that leads; see `leadFor`. */
  readonly lead: string | null;
}

// Rows past the limit a slower environment's best matches may take.
const LATE_ROOM = 3;

/**
 * How long multi-environment message results may freely re-rank after the first environment
 * responds, unless the user touches the results first. A server with a large history takes about
 * a second to answer.
 */
export const THREAD_SEARCH_SETTLE_MS = 2_000;

/**
 * The message match to list above threads matched only by project or environment name, or null
 * while the results on screen are for another query than `typed`. Keeping it for a longer query
 * could drop it after the user has moved into the rows below, which would then move.
 */
export function leadFor(order: ShownOrder, typed: string): string | null {
  return order.query === typed.trim() ? order.lead : null;
}

/**
 * `rows` with `lead` directly above the first other one matched only by name, whether or not the
 * rows hold it already. Never moves it down, and returns `rows` itself when nothing changes.
 */
export function insertLead<T>(
  rows: ReadonlyArray<T>,
  lead: T,
  onlyByName: (row: T) => boolean,
): ReadonlyArray<T> {
  const to = rows.findIndex((row) => row !== lead && onlyByName(row));
  const from = rows.indexOf(lead);
  if (to === -1 || (from !== -1 && from < to)) return rows;
  const rest = rows.filter((row) => row !== lead);
  return [...rest.slice(0, to), lead, ...rest.slice(to)];
}

/**
 * Re-ranks freely until `locked` (the settle window or user interaction), so faster environments
 * never lock out slower ones. Then shown rows and the lead hold their places, since a late result
 * above them would move the pointer or keyboard target. Reuses `previous` when unchanged.
 */
export function nextShownOrder(
  previous: ShownOrder | null,
  query: string,
  ranked: ReadonlyArray<string>,
  limit: number,
  options?: {
    readonly locked?: boolean;
    /** Whether a match may lead: a word match in another thread than the open and listed ones. */
    readonly canLead?: (key: string) => boolean;
  },
): ShownOrder {
  const locked = options?.locked ?? previous?.query === query;
  const heldLead = previous?.query === query ? previous.lead : null;
  const lead =
    ranked.find((key) => (locked ? key === heldLead : options?.canLead?.(key) === true)) ?? null;
  if (previous?.query !== query || options?.locked === false) {
    const shown = Math.min(limit, ranked.length);
    if (
      previous?.query === query &&
      shown === previous.shown &&
      lead === previous.lead &&
      ranked.length === previous.keys.length &&
      ranked.every((key, index) => key === previous.keys[index])
    ) {
      return previous;
    }
    return { query, keys: ranked, shown, lead };
  }
  const listed = new Set(ranked);
  const kept = previous.keys.slice(0, previous.shown).filter((key) => listed.has(key));
  const held = new Set(kept);
  const seen = new Set(previous.keys);
  const rest = ranked.filter((key) => !held.has(key));
  const arrived = rest.filter((key) => !seen.has(key)).length;
  const keys = [...kept, ...rest];
  const shown = Math.min(
    keys.length,
    limit + LATE_ROOM,
    Math.max(limit, kept.length + Math.min(arrived, LATE_ROOM)),
  );
  const unchanged =
    shown === previous.shown &&
    lead === previous.lead &&
    keys.length === previous.keys.length &&
    keys.every((key, index) => key === previous.keys[index]);
  return unchanged ? previous : { query, keys, shown, lead };
}

export interface SettledThreadSearch {
  readonly query: string;
  readonly matches: ReadonlyArray<EnvironmentThreadSearchMatch>;
}

/**
 * What a search box shows for `query`: its own results once they arrive
 * (`ready`), else the previous results if `query` refines or widens their
 * query, so result rows do not blink out and back on every keystroke.
 * Results for an unrelated query clear.
 */
export function visibleThreadSearch(
  query: string,
  ready: SettledThreadSearch | null,
  previous: SettledThreadSearch | null,
): SettledThreadSearch {
  if (ready !== null) return ready;
  const current = foldSearchQuery(query);
  const before = foldSearchQuery(previous?.query ?? "");
  return previous !== null &&
    current.length > 0 &&
    before.length > 0 &&
    (current.startsWith(before) || before.startsWith(current))
    ? previous
    : { query: "", matches: [] };
}
