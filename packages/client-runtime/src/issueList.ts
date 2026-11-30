import type {
  EnvironmentId,
  IssueListCursors,
  IssueListEntry,
  IssueListProjectError,
  IssueListResult,
  IssueListSort,
  IssueScopeRef,
  IssueTrackerSummary,
  SourceControlProviderKind,
} from "@t3tools/contracts";

import { issueEntryKey, mergeIssueListPage } from "./state/issues.ts";
import { sourceControlClients } from "./sourceControlClients.ts";
import type { EnvironmentProject } from "./state/shell.ts";

export interface EnvironmentIssueEntry extends IssueListEntry {
  readonly environmentId: EnvironmentId;
}

interface HeldIssueSlice {
  readonly target: number;
  readonly rows: ReadonlyArray<IssueListEntry>;
}

/** Rows from every environment that answered, with any continuation pages laid over them. */
export interface HeldIssuePage {
  /** Which listing (its filters) the pages belong to; another listing starts over. */
  readonly list: string;
  readonly answer: IssueListResult;
  readonly entries: ReadonlyArray<IssueListEntry>;
  readonly readEntries: ReadonlyArray<IssueListEntry>;
  /** Rows from older slices, removed as their scope is read to the previous depth. */
  readonly fallback: ReadonlyMap<string, HeldIssueSlice>;
  readonly errors: ReadonlyArray<IssueListProjectError>;
  /** What continuations reported, each beside the cursors it was asked to carry on. */
  readonly moreErrors: ReadonlyArray<{
    readonly asked: ReadonlyArray<string>;
    readonly errors: ReadonlyArray<IssueListProjectError>;
  }>;
  readonly nextCursors: IssueListCursors;
  /** Why the last "Load more" failed, until a retry succeeds or a new first page arrives. */
  readonly moreFailure: string | null;
  /** Why "Load more" last failed for each cursor it asked for, so only that tracker says so. */
  readonly moreFailures: Readonly<Record<string, string>>;
  /** The last "Load more" failed, whole or for a scope that keeps its cursor: only a retry asks again. */
  readonly moreFailed: boolean;
  /** How many pages "Load more" laid over the first page, per cursor. */
  readonly depth: Readonly<Record<string, number>>;
  /** A newer first page these rows are being read again under. */
  readonly rereading: IssueListResult | null;
}

export function issueTrackerKey(tracker: Pick<IssueTrackerSummary, "tracker" | "host">): string {
  return `${tracker.tracker} ${tracker.host.toLowerCase()}`;
}

function freshIssuePage(answer: IssueListResult, list: string): HeldIssuePage {
  return {
    list,
    answer,
    entries: answer.entries,
    readEntries: answer.entries,
    fallback: new Map(),
    errors: answer.errors,
    moreErrors: [],
    nextCursors: answer.nextCursors,
    moreFailure: null,
    moreFailures: {},
    moreFailed: false,
    depth: {},
    rereading: null,
  };
}

/**
 * Continuations are laid over the first page they continue. A new first page of the same list
 * (`list` names its filters) keeps showing the pages held, marked `rereading`, until
 * `rereadIssuePage` has read as deep again under it; another list starts over.
 */
export function holdIssuePages(
  answers: ReadonlyArray<readonly [EnvironmentId, IssueListResult]>,
  pages: ReadonlyMap<EnvironmentId, HeldIssuePage>,
  list = "",
): ReadonlyMap<EnvironmentId, HeldIssuePage> {
  const next = new Map<EnvironmentId, HeldIssuePage>();
  for (const [environmentId, answer] of answers) {
    const previous = pages.get(environmentId);
    next.set(
      environmentId,
      previous?.list !== list
        ? freshIssuePage(answer, list)
        : previous.answer === answer
          ? previous
          : Object.keys(previous.depth).length > 0 ||
              previous.fallback.size > 0 ||
              (answer.errors.length > 0 && previous.entries.length > 0)
            ? { ...previous, rereading: answer }
            : freshIssuePage(answer, list),
    );
  }
  return next;
}

function entryCursorKeys(
  entry: IssueListEntry,
  known: ReadonlyArray<string>,
): ReadonlyArray<string> {
  if (entry.cursorKey !== undefined) return [entry.cursorKey];
  const prefix = `${entry.host.toLowerCase()} `;
  const scope = entry.scope.toLowerCase();
  const matches = known.filter((key) => {
    const normalized = key.toLowerCase();
    if (!normalized.startsWith(prefix)) return false;
    const binding = normalized.slice(prefix.length);
    return binding === scope || binding.slice(binding.indexOf("/") + 1) === scope;
  });
  return matches.length > 0 ? matches : [`${prefix}${scope}`];
}

function entriesWithFallback(page: HeldIssuePage): HeldIssuePage {
  if (page.fallback.size === 0) return { ...page, entries: page.readEntries };
  const readKeys = new Set(page.readEntries.map(issueEntryKey));
  const retained = [];
  for (const { rows } of page.fallback.values()) {
    for (const entry of rows) {
      const key = issueEntryKey(entry);
      if (readKeys.has(key)) continue;
      readKeys.add(key);
      retained.push(entry);
    }
  }
  return { ...page, entries: mergeIssueListPage(page.readEntries, retained) };
}

type ReadIssuePage = (
  cursors: IssueListCursors,
) => Promise<IssueListResult | { readonly failure: string }>;

function failedIssueCursors(
  result: IssueListResult | { readonly failure: string },
  asked: IssueListCursors,
): ReadonlySet<string> {
  if ("failure" in result) return new Set(Object.keys(asked));
  const exact = new Set(result.errors.flatMap((error) => error.cursorKey ?? []));
  const legacy = result.errors.some((error) => error.cursorKey === undefined);
  return new Set(
    Object.keys(asked).filter(
      (key) => exact.has(key) || (legacy && result.nextCursors[key] === asked[key]),
    ),
  );
}

/** Reads one more page, or finishes replacing the held pages of a failed refresh. */
export async function loadIssuePage(
  page: HeldIssuePage,
  asked: IssueListCursors,
  load: ReadIssuePage,
): Promise<HeldIssuePage> {
  let next = page;
  while (Object.keys(asked).length > 0) {
    const result = await load(asked);
    const failed = failedIssueCursors(result, asked);
    next = continueIssuePage(next, result, asked);
    asked = Object.fromEntries(
      Object.entries(next.nextCursors).filter(
        ([key]) => key in asked && !failed.has(key) && next.fallback.has(key),
      ),
    );
  }
  return next;
}

/** Reads the pages "Load more" had reached again under the newer first page. */
export async function rereadIssuePage(
  page: HeldIssuePage & { readonly rereading: IssueListResult },
  load: ReadIssuePage,
): Promise<HeldIssuePage> {
  const next = freshIssuePage(page.rereading, page.list);
  const failedScopes = new Set(next.errors.flatMap((error) => error.cursorKey ?? []));
  const legacyFailures = new Set(
    next.errors.filter((error) => error.cursorKey === undefined).map((error) => error.projectId),
  );
  const knownKeys = [
    ...new Set([
      ...Object.keys(page.depth),
      ...Object.keys(page.nextCursors),
      ...page.fallback.keys(),
      ...Object.keys(next.nextCursors),
      ...failedScopes,
    ]),
  ];
  const projectScope = (entry: IssueListEntry, key: string) =>
    JSON.stringify([entry.projectId, key]);
  const answered = new Set(
    next.entries.flatMap((entry) => {
      const keys = entryCursorKeys(entry, knownKeys);
      return keys.length === 1 ? keys.map((key) => projectScope(entry, key)) : [];
    }),
  );
  const fallback = new Map<string, { target: number; rows: IssueListEntry[] }>();
  const target = (key: string) => page.fallback.get(key)?.target ?? page.depth[key] ?? 0;
  for (const key of new Set([...Object.keys(next.nextCursors), ...failedScopes])) {
    if (target(key) > 0) fallback.set(key, { target: target(key), rows: [] });
  }
  for (const entry of page.entries) {
    const candidates = entryCursorKeys(entry, knownKeys);
    const legacyFirstPageFailed =
      legacyFailures.has(entry.projectId) &&
      !candidates.some((key) => answered.has(projectScope(entry, key)));
    const failedCandidates = legacyFirstPageFailed
      ? candidates.filter((key) => !(key in next.nextCursors))
      : [];
    // An older server can return a cursor for a different account with the same team key.
    // A project-level fallback keeps those rows out of that account's continuation.
    const keys = legacyFirstPageFailed
      ? failedCandidates.length > 0
        ? failedCandidates
        : [projectScope(entry, `${entry.host.toLowerCase()} ${entry.scope.toLowerCase()}`)]
      : candidates;
    for (const key of keys) {
      const failedFirstPage = failedScopes.has(key) || legacyFirstPageFailed;
      const scope =
        fallback.get(key) ?? (failedFirstPage ? { target: target(key), rows: [] } : undefined);
      if (!scope) continue;
      scope.rows.push(entry);
      fallback.set(key, scope);
    }
  }
  return loadIssuePage(
    entriesWithFallback({ ...next, fallback }),
    Object.fromEntries(Object.entries(next.nextCursors).filter(([key]) => fallback.has(key))),
    load,
  );
}

/**
 * Remembers the first page shown, then rereads loaded scopes when a newer first page arrives.
 * Only the latest answer for each environment can commit.
 */
export function createIssuePageRereader() {
  const latest = new Map<EnvironmentId, { list: string; answer: IssueListResult }>();
  return (
    held: ReadonlyMap<EnvironmentId, HeldIssuePage>,
    load: (
      environmentId: EnvironmentId,
      cursors: IssueListCursors,
    ) => Promise<IssueListResult | { readonly failure: string }>,
    commit: (environmentId: EnvironmentId, page: HeldIssuePage) => void,
  ) => {
    for (const environmentId of latest.keys()) {
      if (!held.has(environmentId)) latest.delete(environmentId);
    }
    for (const [environmentId, page] of held) {
      const { list, rereading } = page;
      const answer = rereading ?? page.answer;
      const previous = latest.get(environmentId);
      if (previous?.answer === answer && previous.list === list) continue;
      const current = { list, answer };
      latest.set(environmentId, current);
      if (rereading === null) {
        commit(environmentId, page);
      } else {
        void rereadIssuePage({ ...page, rereading }, (cursors) =>
          load(environmentId, cursors),
        ).then((next) => {
          if (latest.get(environmentId) === current) commit(environmentId, next);
        });
      }
    }
  };
}

/** The cursors of one tracker host, so its "Load more" leaves the other trackers where they are. */
export function issueCursorsForHost(cursors: IssueListCursors, host: string): IssueListCursors {
  return Object.fromEntries(Object.entries(cursors).filter(([key]) => key.startsWith(`${host} `)));
}

export function issueMoreFailureForHost(page: HeldIssuePage, host: string): string | null {
  return Object.entries(issueCursorsForHost(page.moreFailures, host))[0]?.[1] ?? null;
}

/**
 * Lays the next page over the rows held; a failure keeps them and says why. `asked` is the
 * cursors the page was asked to carry on: only those move, and what an earlier continuation
 * reported for any of them is replaced, so a retry that works takes its error away.
 */
export function continueIssuePage(
  page: HeldIssuePage,
  next: IssueListResult | { readonly failure: string },
  asked: IssueListCursors = page.nextCursors,
): HeldIssuePage {
  if ("failure" in next) {
    const failed = Object.fromEntries(Object.keys(asked).map((key) => [key, next.failure]));
    const moreFailures = { ...page.moreFailures, ...failed };
    return { ...page, moreFailure: next.failure, moreFailures, moreFailed: true };
  }
  const failed = failedIssueCursors(next, asked);
  // An older server's error names no scope, so it may sit beside several cursors; any retry of
  // them clears it rather than leaving it under a tracker that has since answered.
  const moreErrors = page.moreErrors.filter((more) => !more.asked.some((key) => key in asked));
  for (const error of next.errors) {
    const keys = error.cursorKey === undefined ? [...failed] : [error.cursorKey];
    const retryKeys = keys.filter((key) => key in asked);
    moreErrors.push({
      asked: retryKeys.length > 0 ? retryKeys : Object.keys(asked),
      errors: [error],
    });
  }
  const moreFailures = Object.fromEntries(
    Object.entries(page.moreFailures).filter(([key]) => !(key in asked)),
  );
  const depth = { ...page.depth };
  const fallback = new Map(page.fallback);
  for (const key of Object.keys(asked)) {
    if (failed.has(key)) continue;
    const reached = (depth[key] ?? 0) + 1;
    depth[key] = reached;
    const target = fallback.get(key)?.target ?? 0;
    if (reached >= target || !(key in next.nextCursors)) fallback.delete(key);
  }
  return entriesWithFallback({
    ...page,
    readEntries: mergeIssueListPage(page.readEntries, next.entries),
    fallback,
    errors: [...page.answer.errors, ...moreErrors.flatMap((more) => more.errors)],
    moreErrors,
    nextCursors: {
      ...Object.fromEntries(Object.entries(page.nextCursors).filter(([key]) => !(key in asked))),
      ...next.nextCursors,
    },
    moreFailure: Object.values(moreFailures)[0] ?? null,
    moreFailures,
    moreFailed: moreErrors.length > 0 || Object.keys(moreFailures).length > 0,
    depth,
  });
}

/** Newest first by the date the trackers were asked to sort on, so merged rows keep that order. */
export function issueOrder(sort: IssueListSort) {
  const date = (issue: IssueListEntry) =>
    Date.parse(sort === "created" ? issue.createdAt : issue.updatedAt);
  return (left: IssueListEntry, right: IssueListEntry) => date(right) - date(left);
}

export function groupIssues(
  held: ReadonlyMap<EnvironmentId, HeldIssuePage>,
  query: string,
  projects: ReadonlyArray<EnvironmentProject>,
  sort: IssueListSort = "updated",
) {
  const byTracker = new Map<
    string,
    {
      tracker: IssueTrackerSummary;
      rows: EnvironmentIssueEntry[];
      errors: Array<{ projectTitle: string; message: string; environmentId: EnvironmentId }>;
      more: EnvironmentId[];
    }
  >();
  const listed = new Set<string>();
  const needle = query.toLowerCase();
  for (const [environmentId, page] of held) {
    for (const tracker of page.answer.trackers) {
      const key = issueTrackerKey(tracker);
      if (!byTracker.has(key)) byTracker.set(key, { tracker, rows: [], errors: [], more: [] });
      const group = byTracker.get(key)!;
      if (!group.tracker.configured && tracker.configured) group.tracker = tracker;
      if (Object.keys(page.nextCursors).some((c) => c.startsWith(`${tracker.host} `)))
        group.more.push(environmentId);
    }
    for (const entry of page.entries) {
      const key = issueTrackerKey(entry);
      const group = byTracker.get(key);
      if (!group) continue;
      // A tracker that cannot search is narrowed here instead.
      if (
        needle.length > 0 &&
        group.tracker.capabilities?.search !== true &&
        !entry.title.toLowerCase().includes(needle) &&
        !entry.displayKey.toLowerCase().includes(needle)
      )
        continue;
      // Environments holding the same repository answer the same issue; the first one keeps it.
      if (listed.has(entry.url)) continue;
      listed.add(entry.url);
      group.rows.push({ ...entry, environmentId });
    }
    for (const error of page.errors) {
      const project = projects.find(
        (p) => p.environmentId === environmentId && p.id === error.projectId,
      );
      const kind = project?.repositoryIdentity?.provider as SourceControlProviderKind | undefined;
      const host = kind
        ? sourceControlClients.changeRequestHost(project?.repositoryIdentity, kind)
        : null;
      const failedHost = error.cursorKey?.split(" ", 1)[0];
      const group =
        (failedHost
          ? [...byTracker.values()].find(({ tracker }) => tracker.host === failedHost)
          : undefined) ??
        (host ? byTracker.get(`${kind} ${host.toLowerCase()}`) : undefined) ??
        [...byTracker.values()][0];
      group?.errors.push({ ...error, environmentId });
    }
  }
  for (const group of byTracker.values()) group.rows.sort(issueOrder(sort));
  return [...byTracker.values()].sort((a, b) =>
    issueTrackerKey(a.tracker).localeCompare(issueTrackerKey(b.tracker)),
  );
}

/** The scopes whose labels and people a list filter offers, each reached through one project. */
export function issueFilterScopes(
  held: ReadonlyMap<EnvironmentId, HeldIssuePage>,
  projects: ReadonlyArray<EnvironmentProject>,
) {
  const scopes: Array<{ readonly environmentId: EnvironmentId; readonly input: IssueScopeRef }> =
    [];
  // A repository's scope is the same scope on every server. A bound tracker's scope is not: two
  // accounts, or two servers, may both have an ENG team, so those are deduplicated per server only.
  const fromRepository = new Set<IssueScopeRef>();
  for (const [environmentId, page] of held) {
    for (const project of projects) {
      if (project.environmentId !== environmentId) continue;
      for (const { tracker: kind, host, scope } of sourceControlClients.issueBindings(
        project.repositoryIdentity,
      )) {
        const tracker = page.answer.trackers.find(
          (t) => String(t.tracker) === kind && t.host.toLowerCase() === host.toLowerCase(),
        );
        if (!tracker?.configured || tracker.capabilities === null) continue;
        if (
          scopes.some(
            (s) => s.input.scope.toLowerCase() === scope.toLowerCase() && s.input.host === host,
          )
        )
          continue;
        const input = { projectId: project.id, tracker: tracker.tracker, host, scope };
        fromRepository.add(input);
        scopes.push({ environmentId, input });
      }
    }
    // A tracker bound in settings (a Linear team) is no repository's; the answer names its scope,
    // matched or not. Older servers do not, so their rows stand in.
    const covered: ReadonlyArray<IssueScopeRef> =
      page.answer.scopes ??
      page.entries.map(({ projectId, tracker, host, scope }) => ({
        projectId,
        tracker,
        host,
        scope,
      }));
    for (const input of covered) {
      const host = input.host?.toLowerCase();
      const tracker = page.answer.trackers.find(
        (t) => t.tracker === input.tracker && t.host.toLowerCase() === host,
      );
      if (!tracker?.configured) continue;
      if (!tracker.capabilities?.labels && !tracker.capabilities?.assignees) continue;
      // An answer names each scope once per account; rows standing in for one repeat.
      if (
        scopes.some(
          (s) =>
            (fromRepository.has(s.input) ||
              (page.answer.scopes === undefined && s.environmentId === environmentId)) &&
            s.input.scope.toLowerCase() === input.scope.toLowerCase() &&
            s.input.host?.toLowerCase() === host,
        )
      )
        continue;
      scopes.push({ environmentId, input });
    }
  }
  return scopes;
}
