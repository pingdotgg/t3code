import {
  EnvironmentId,
  isListedThreadLineage,
  OrchestrationSearchThreadsInput,
  ProjectId,
  type OrchestrationThreadSearchMatch,
  type OrchestrationV2SearchThreadsInput,
  type OrchestrationV2SearchThreadsResult,
  type OrchestrationV2ThreadFamily,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import {
  foldSearchQuery,
  messageSearchTokens,
  THREAD_OPEN_DEDUPE_MS,
  type ThreadSearchSubject,
} from "@t3tools/shared/paletteSearch";
import { foldLatinDiacritics } from "@t3tools/shared/path";
import { threadSearchPullRequests } from "@t3tools/shared/threadPullRequests";

import type { EnvironmentThreadShell } from "./models.ts";
import { getThreadSortTimestamp } from "./threadSort.ts";

// When this client last sent an open per thread, by its own clock: a server
// timestamp would be off by any clock skew. Reopening the same active thread
// within THREAD_OPEN_DEDUPE_MS is deduped, while switching to another thread
// sends an open so the server persists the latest access order.
const sentThreadOpens = new Map<string, number>();
// When this client last opened each thread, sent or not, so recent threads
// update immediately before the server echo arrives.
const localThreadOpens = new Map<string, number>();
let localThreadOpensVersion = 0;
let lastOpenedThreadKey: string | null = null;

/**
 * Records that this client opened a thread, and says whether to send the open
 * to the server now.
 */
export function claimThreadOpen(environmentId: EnvironmentId, threadId: string, now: number) {
  const key = `${environmentId}:${threadId}`;
  if (now > (localThreadOpens.get(key) ?? Number.NEGATIVE_INFINITY)) {
    localThreadOpens.set(key, now);
    localThreadOpensVersion += 1;
  }
  if (
    key === lastOpenedThreadKey &&
    now - (sentThreadOpens.get(key) ?? Number.NEGATIVE_INFINITY) < THREAD_OPEN_DEDUPE_MS
  ) {
    return false;
  }
  lastOpenedThreadKey = key;
  sentThreadOpens.set(key, now);
  return true;
}

/** Clears the active-thread dedupe lock when leaving a thread so returning persists a new open. */
export function releaseThreadOpen(environmentId: EnvironmentId, threadId: string) {
  if (lastOpenedThreadKey === `${environmentId}:${threadId}`) {
    lastOpenedThreadKey = null;
  }
}

export interface EnvironmentThreadSearchMatch extends OrchestrationThreadSearchMatch {
  readonly environmentId: EnvironmentId;
}

export interface ThreadSearchResultsState {
  readonly matches: ReadonlyArray<EnvironmentThreadSearchMatch>;
  readonly isLoading: boolean;
  readonly archiveIndexing?: boolean;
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

// Locale-free like the server: Turkish casing would turn the folded "I" of "İ" into "ı".
const foldTitle = (text: string) => foldLatinDiacritics(text).toLowerCase();

/**
 * Local title filter for pickers that also show server title search results.
 * Folds accents like the server search, so it keeps the older threads that search returned.
 */
export function threadTitleMatchesQuery(title: string, query: string): boolean {
  const trimmed = query.trim();
  // An exact query ("fix sidebar") matches its words as typed, without its quotes.
  const needle = foldSearchQuery(trimmed).startsWith('"') ? trimmed.slice(1, -1).trim() : trimmed;
  return foldTitle(title).includes(foldTitle(needle));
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
  const archiveRound = Atom.family((_key: string) => Atom.make(1));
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
      let archiveIndexing = false;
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
        const request = {
          query,
          ...(envProjectIds === undefined ? {} : { projectIds: envProjectIds }),
          ...(before === null
            ? {}
            : {
                olderSettledBefore: before,
                ...(label === undefined ? {} : { environmentLabel: label }),
                ...(searchMessages ? {} : { titlesOnly: true }),
              }),
        };
        const result = get(options.getSearchAtom(environmentId, request));
        isLoading ||= result.waiting;
        asked += 1;
        if (AsyncResult.isFailure(result)) failures += 1;
        const value = AsyncResult.getOrElse(result, () => null);
        if (value !== null) {
          const native = new Set(value.matches.map((m) => m.threadId));
          matches.push(...value.matches.map((match) => ({ ...match, environmentId })));
          const appendRows = (v: OrchestrationV2SearchThreadsResult) => {
            if (v.threads?.length)
              rows.push({
                environmentId,
                read: { snapshotSequence: v.snapshotSequence ?? 0, threads: v.threads },
              });
          };
          appendRows(value);
          if (value.archiveAvailable && searchMessages) {
            const round = archiveRound(JSON.stringify([key, environmentId]));
            const generation = get(round);
            const pending = get(
              options.getSearchAtom(environmentId, { ...request, sessionArchive: generation }),
            );
            isLoading ||= pending.waiting;
            const archive = AsyncResult.getOrElse(pending, () => null);
            if (archive) {
              matches.push(
                ...archive.matches
                  .filter((m) => !native.has(m.threadId))
                  .map((match) => ({ ...match, environmentId })),
              );
              appendRows(archive);
              if (archive.archiveIndexing) {
                archiveIndexing = true;
                // @effect-diagnostics-next-line globalTimers:off - The mounted query atom owns this one-shot refresh.
                const timer = setTimeout(() => get.set(round, generation + 1), 2500);
                get.addFinalizer(() => clearTimeout(timer));
              }
            }
          }
        }
      }

      return {
        matches,
        isLoading,
        ...(archiveIndexing ? { archiveIndexing } : {}),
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
    >
  >;

/**
 * What the web and mobile palettes rank a thread shell by. Pass the
 * environment label only when there are two or more environments.
 */
export function threadSearchSubject(
  thread: ThreadSearchShell,
  projectTitle: string | null | undefined,
  environmentLabel?: string | null,
): ThreadSearchSubject {
  // A keystroke ranks the same shells again, so a subject is built once per shell.
  const cached = subjectCache.get(thread);
  if (
    cached !== undefined &&
    cached.projectTitle === projectTitle &&
    cached.environmentLabel === environmentLabel &&
    cached.opensVersion === localThreadOpensVersion
  ) {
    return cached.subject;
  }
  const subject = buildThreadSearchSubject(thread, projectTitle, environmentLabel);
  subjectCache.set(thread, {
    projectTitle,
    environmentLabel,
    opensVersion: localThreadOpensVersion,
    subject,
  });
  return subject;
}

const subjectCache = new WeakMap<
  ThreadSearchShell,
  {
    readonly projectTitle: string | null | undefined;
    readonly environmentLabel: string | null | undefined;
    readonly opensVersion: number;
    readonly subject: ThreadSearchSubject;
  }
>();

function buildThreadSearchSubject(
  thread: ThreadSearchShell,
  projectTitle: string | null | undefined,
  environmentLabel: string | null | undefined,
): ThreadSearchSubject {
  const activityAt = getThreadSortTimestamp(thread, "updated_at");
  const localOpenedAt = localThreadOpens.get(`${thread.environmentId}:${thread.id}`) ?? 0;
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
    activityAt: Number.isFinite(activityAt) ? activityAt : null,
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
