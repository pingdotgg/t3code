import {
  EnvironmentId,
  isListedThreadLineage,
  OrchestrationSearchThreadsInput,
  ProjectId,
  type OrchestrationThreadSearchMatch,
  type OrchestrationV2SearchThreadsInput,
  type OrchestrationV2SearchThreadsResult,
  type OrchestrationV2ThreadFamily,
  type OrchestrationV2ThreadShell,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import {
  foldSearchQuery,
  foldWords,
  messageSearchTokens,
  THREAD_OPEN_DEDUPE_MS,
  type ThreadSearchSubject,
} from "@t3tools/shared/paletteSearch";
import { foldLatinDiacritics } from "@t3tools/shared/path";
import { threadSearchPullRequests } from "@t3tools/shared/threadPullRequests";

import { scopeThreadRef } from "../environment/scoped.ts";
import { threadKey } from "./entities.ts";
import { presentThreadShell, type EnvironmentThreadShell } from "./models.ts";
import { getThreadSortTimestamp } from "./threadSort.ts";
import { hiddenThreadKeys, type TagFilteredEnvironment } from "./threadTagFilter.ts";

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
  readonly archivedMatches: ReadonlyArray<EnvironmentThreadSearchMatch>;
  readonly archivedThreads: ReadonlyArray<EnvironmentThreadShell>;
  /** Threads past these match too. Searching with `expanded` brings them, or most of them. */
  readonly hasMore: boolean;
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

/**
 * Filters a thread list to top-level searchable conversations: excludes archived
 * threads, subagents, remote delegates (`delegatedFrom`), side chats, workflow
 * steps, and departed handoff copies.
 */
export function filterSearchableThreads<
  T extends Pick<EnvironmentThreadShell, "archivedAt" | "lineage"> & {
    readonly delegatedFrom?: EnvironmentThreadShell["delegatedFrom"] | undefined;
    readonly handoff?: EnvironmentThreadShell["handoff"] | undefined;
  },
>(threads: ReadonlyArray<T>): T[] {
  return threads.filter(
    (thread) =>
      thread.archivedAt === null &&
      thread.handoff?.state !== "departed" &&
      thread.delegatedFrom == null &&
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
  includeArchived: Schema.optionalKey(Schema.Boolean),
  archivedOnly: Schema.optionalKey(Schema.Boolean),
  /** Asks each environment that cut its results for the rest, showing the cut ones meanwhile. */
  expanded: Schema.optionalKey(Schema.Boolean),
});
export type ThreadSearchScope = typeof ThreadSearchScope.Type;

export function groupProjectIdsByEnvironment(
  refs: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly projectId: ProjectId }>,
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
const EMPTY_SEARCH_MATCHES: ReadonlyArray<EnvironmentThreadSearchMatch> = Object.freeze([]);
const EMPTY_ARCHIVED_THREADS: ReadonlyArray<EnvironmentThreadShell> = Object.freeze([]);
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

/** Whose text the snippet is, for the label before it. A command reads the same whoever ran it. */
export function threadSearchMatchAuthor(match: {
  readonly source: EnvironmentThreadSearchMatch["source"];
  readonly subagentThreadId?: ThreadId | undefined;
}): "command" | "subagent" | "user" | "agent" {
  if (match.source === "command") return "command";
  if (match.subagentThreadId !== undefined) return "subagent";
  return match.source === "user" ? "user" : "agent";
}

/** The thread a match opens: the subagent that holds the message, else the listed thread. */
export function threadSearchMatchThread(
  match: Pick<EnvironmentThreadSearchMatch, "environmentId" | "threadId" | "subagentThreadId">,
): ScopedThreadRef {
  return scopeThreadRef(match.environmentId, match.subagentThreadId ?? match.threadId);
}

/**
 * What the end of a search's results says about the threads left out: "more" offers them,
 * "loading" while they arrive, and "narrow" when only a longer query can reach the rest.
 */
export type ThreadSearchRemainder = "more" | "loading" | "narrow" | null;

/** `listCut` is whether the caller's own row limits left matches out. */
export function threadSearchRemainder(
  search: { readonly isPending: boolean; readonly hasMore: boolean; readonly isExpanded: boolean },
  listCut = false,
): ThreadSearchRemainder {
  if (search.isExpanded && search.isPending) return "loading";
  if (!search.hasMore && !listCut) return null;
  return search.isExpanded ? "narrow" : "more";
}

const resultsAreCut = (result: OrchestrationV2SearchThreadsResult) =>
  result.hasMore === true || result.hasMoreArchived === true;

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
  readonly supportsArchivedSearch?: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
  readonly archivedTagFilter?: {
    readonly hiddenThreadTagsAtom: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<ReadonlyArray<string> | null>;
    readonly hiddenThreadKeysAtom: Atom.Atom<ReadonlySet<string>>;
    readonly liveThreadRefsAtom: Atom.Atom<ReadonlyArray<ScopedThreadRef>>;
    readonly anyEnvironmentHidingAtom: Atom.Atom<boolean>;
  };
  readonly labelPrefix: string;
}) {
  const results = Atom.family((key: string) =>
    Atom.make((get): ThreadSearchResultsState => {
      const parsedKey = parseThreadSearchKey(key);
      if (Option.isNone(parsedKey)) {
        return {
          matches: EMPTY_SEARCH_MATCHES,
          isLoading: false,
          failed: false,
          rows: EMPTY_SEARCH_ROWS,
          archivedMatches: EMPTY_SEARCH_MATCHES,
          archivedThreads: EMPTY_ARCHIVED_THREADS,
          hasMore: false,
        };
      }

      const [environmentIds, query, scope = {}] = parsedKey.value;
      // The server needs a word of three or more letters to match messages.
      const searchMessages =
        scope.titlesOnly !== true && messageSearchTokens(query).long.length > 0;
      const matches: EnvironmentThreadSearchMatch[] = [];
      let archivedMatches: EnvironmentThreadSearchMatch[] = [];
      let archivedThreads: EnvironmentThreadShell[] = [];
      const rawArchivedByEnv = new Map<EnvironmentId, OrchestrationV2ThreadShell[]>();
      const rows: Array<ThreadSearchResultsState["rows"][number]> = [];
      let isLoading = false;
      let hasMore = false;
      let asked = 0;
      let failures = 0;

      for (const environmentId of environmentIds) {
        const supportsArchived = options.supportsArchivedSearch
          ? get(options.supportsArchivedSearch(environmentId))
          : false;
        const envProjectIds = scope.projectIdsByEnvironment?.[environmentId];
        if (scope.projectIdsByEnvironment !== undefined && (envProjectIds?.length ?? 0) === 0) {
          continue;
        }
        let input: OrchestrationV2SearchThreadsInput;
        if (scope.archivedOnly === true) {
          if (!supportsArchived || !searchMessages) continue;
          input = {
            query,
            archivedOnly: true,
            includeSubagents: true,
            includeCommands: true,
            ...(envProjectIds === undefined ? {} : { projectIds: envProjectIds }),
          };
        } else {
          const before = options.olderSettledBefore
            ? get(options.olderSettledBefore(environmentId))
            : null;
          const wantArchived = scope.includeArchived === true && supportsArchived;
          if (!searchMessages && before === null && !(wantArchived && query.length >= 2)) {
            continue;
          }
          const label = scope.environmentLabels?.[environmentId];
          input = {
            query,
            ...(envProjectIds === undefined ? {} : { projectIds: envProjectIds }),
            ...(before === null
              ? {}
              : {
                  olderSettledBefore: before,
                }),
            ...((before !== null || wantArchived) && label !== undefined
              ? { environmentLabel: label }
              : {}),
            ...(searchMessages
              ? { includeSubagents: true, includeCommands: true }
              : { titlesOnly: true }),
            ...(wantArchived ? { includeArchived: true } : {}),
          };
        }
        const result = get(options.getSearchAtom(environmentId, input));
        isLoading ||= result.waiting;
        asked += 1;
        if (AsyncResult.isFailure(result)) failures += 1;
        let value = AsyncResult.getOrElse(result, () => null);
        // Only a server that reports a cut knows how to read on past it.
        if (scope.expanded === true && value !== null && resultsAreCut(value)) {
          const cut = value;
          const rest = get(options.getSearchAtom(environmentId, { ...input, expanded: true }));
          isLoading ||= rest.waiting;
          value = AsyncResult.getOrElse(rest, () => cut);
        }
        if (value !== null) {
          hasMore ||= resultsAreCut(value);
          matches.push(...value.matches.map((match) => ({ ...match, environmentId })));
          if (value.threads !== undefined && value.threads.length > 0) {
            rows.push({
              environmentId,
              read: { snapshotSequence: value.snapshotSequence ?? 0, threads: value.threads },
            });
          }
          if (value.archivedMatches !== undefined && value.archivedMatches.length > 0) {
            archivedMatches.push(
              ...value.archivedMatches.map((match) => ({ ...match, environmentId })),
            );
          }
          if (value.archivedThreads !== undefined && value.archivedThreads.length > 0) {
            const list = rawArchivedByEnv.get(environmentId) ?? [];
            list.push(...value.archivedThreads);
            rawArchivedByEnv.set(environmentId, list);
            archivedThreads.push(
              ...value.archivedThreads.map((thread) => presentThreadShell(environmentId, thread)),
            );
          }
        }
      }

      const tagFilter = options.archivedTagFilter;
      if (tagFilter !== undefined && archivedThreads.length > 0) {
        const environments: TagFilteredEnvironment[] = environmentIds.map((environmentId) => ({
          environmentId,
          threads: rawArchivedByEnv.get(environmentId) ?? [],
          hiddenTags: get(tagFilter.hiddenThreadTagsAtom(environmentId)),
        }));
        const hidingAnywhere = get(tagFilter.anyEnvironmentHidingAtom);
        const live = new Set(get(tagFilter.liveThreadRefsAtom).map(threadKey));
        const hidden = hiddenThreadKeys(
          environments,
          get(tagFilter.hiddenThreadKeysAtom),
          hidingAnywhere ? live : undefined,
          hidingAnywhere,
        );
        if (hidden.size > 0) {
          archivedThreads = archivedThreads.filter(
            (thread) =>
              !hidden.has(threadKey({ environmentId: thread.environmentId, threadId: thread.id })),
          );
          const survivingKeys = new Set(
            archivedThreads.map((thread) =>
              threadKey({ environmentId: thread.environmentId, threadId: thread.id }),
            ),
          );
          archivedMatches = archivedMatches.filter((match) =>
            survivingKeys.has(
              threadKey({ environmentId: match.environmentId, threadId: match.threadId }),
            ),
          );
        }
      }

      return {
        matches,
        isLoading,
        failed: asked > 0 && failures === asked,
        rows: rows.length === 0 ? EMPTY_SEARCH_ROWS : rows,
        archivedMatches: archivedMatches.length === 0 ? EMPTY_SEARCH_MATCHES : archivedMatches,
        archivedThreads: archivedThreads.length === 0 ? EMPTY_ARCHIVED_THREADS : archivedThreads,
        hasMore,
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
}

// Rows past the limit a slower environment's best matches may take.
const LATE_ROOM = 3;

/**
 * How long multi-environment message results may freely re-rank after the first
 * environment responds (until the user navigates/hovers into results).
 */
export const THREAD_SEARCH_SETTLE_MS = 250;

/**
 * Keep shown rows in place once `locked` (after user interaction or the settle
 * window) so late results cannot move the pointer or keyboard target. While
 * unlocked, re-rank freely so faster environments never lock out slower ones.
 * Reuse `previous` when unchanged to avoid a React state update.
 */
export function nextShownOrder(
  previous: ShownOrder | null,
  query: string,
  ranked: ReadonlyArray<string>,
  limit: number,
  options?: { readonly locked?: boolean },
): ShownOrder {
  if (previous?.query !== query || options?.locked === false) {
    const shown = Math.min(limit, ranked.length);
    if (
      previous?.query === query &&
      shown === previous.shown &&
      ranked.length === previous.keys.length &&
      ranked.every((key, index) => key === previous.keys[index])
    ) {
      return previous;
    }
    return { query, keys: ranked, shown };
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
    keys.length === previous.keys.length &&
    keys.every((key, index) => key === previous.keys[index]);
  return unchanged ? previous : { query, keys, shown };
}

export interface SettledThreadSearch {
  readonly scopeKey?: string;
  readonly query: string;
  readonly matches: ReadonlyArray<EnvironmentThreadSearchMatch>;
  readonly archivedMatches?: ReadonlyArray<EnvironmentThreadSearchMatch>;
  readonly archivedThreads?: ReadonlyArray<EnvironmentThreadShell>;
}

/**
 * What a search box shows for `query`: its own results once they arrive
 * (`ready`), else the previous results if `scopeKey` matches and `query` refines
 * or widens their query, so result rows do not blink out and back on every keystroke.
 * Results for a different scope or an unrelated query clear.
 */
export function visibleThreadSearch(
  query: string,
  ready: SettledThreadSearch | null,
  previous: SettledThreadSearch | null,
  scopeKey?: string,
): SettledThreadSearch {
  if (ready !== null) return ready;
  const current = foldSearchQuery(query);
  const before = foldSearchQuery(previous?.query ?? "");
  const sameScope = scopeKey === undefined || previous?.scopeKey === scopeKey;
  return previous !== null &&
    sameScope &&
    current.length > 0 &&
    before.length > 0 &&
    (current.startsWith(before) || before.startsWith(current))
    ? previous
    : {
        query: "",
        matches: EMPTY_SEARCH_MATCHES,
        archivedMatches: EMPTY_SEARCH_MATCHES,
        archivedThreads: EMPTY_ARCHIVED_THREADS,
      };
}
