import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  IssueListCursors,
  IssueListEntry,
  IssueListProjectError,
  IssueListResult,
  IssueListSort,
  IssueScopeRef,
  IssueTrackerSummary,
} from "@t3tools/contracts/issue";
import type { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";

import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { foldSearchText } from "@t3tools/shared/path";
import { pullRequestFilterProjects } from "./pullRequestProjectFilter.ts";
import { mergeIssueListPage } from "./state/issues.ts";
import { sourceControlClients } from "./sourceControlClients.ts";
import type { EnvironmentProject } from "./state/shell.ts";

export interface EnvironmentIssueEntry extends IssueListEntry {
  readonly environmentId: EnvironmentId;
}

/** Rows from every environment that answered, with any continuation pages laid over them. */
export interface HeldIssuePage {
  /** Which listing (its filters) the pages belong to; another listing starts over. */
  readonly list: string;
  readonly answer: IssueListResult;
  readonly entries: ReadonlyArray<IssueListEntry>;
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

type IssueListKeys = string | ReadonlyMap<EnvironmentId, string>;

/**
 * Continuations are laid over the first page they continue. A new first page of the same list
 * (`list` names its filters) keeps showing the pages held, marked `rereading`, until
 * `rereadIssuePage` has read as deep again under it; another list starts over.
 */
export function holdIssuePages(
  answers: ReadonlyArray<readonly [EnvironmentId, IssueListResult]>,
  pages: ReadonlyMap<EnvironmentId, HeldIssuePage>,
  keys: IssueListKeys = "",
): ReadonlyMap<EnvironmentId, HeldIssuePage> {
  const next = new Map<EnvironmentId, HeldIssuePage>();
  for (const [environmentId, answer] of answers) {
    const list = typeof keys === "string" ? keys : (keys.get(environmentId) ?? "");
    const previous = pages.get(environmentId);
    next.set(
      environmentId,
      previous?.list !== list
        ? freshIssuePage(answer, list)
        : previous.answer === answer
          ? previous
          : Object.keys(previous.depth).length > 0
            ? { ...previous, rereading: answer }
            : freshIssuePage(answer, list),
    );
  }
  return next;
}

/** Applies settled continuations against the first pages available at the time of the write. */
export function applyIssueContinuations(
  pages: ReadonlyMap<EnvironmentId, HeldIssuePage>,
  answers: ReadonlyArray<readonly [EnvironmentId, IssueListResult]>,
  keys: IssueListKeys,
  continuations: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly page: HeldIssuePage;
    readonly result: IssueListResult | { readonly failure: string };
    readonly cursors?: IssueListCursors;
  }>,
): ReadonlyMap<EnvironmentId, HeldIssuePage> {
  const held = holdIssuePages(answers, pages, keys);
  let updated: Map<EnvironmentId, HeldIssuePage> | undefined;
  for (const { environmentId, page, result, cursors } of continuations) {
    const current = held.get(environmentId);
    if (
      current?.list === page.list &&
      current.answer === page.answer &&
      current.rereading === null &&
      current.nextCursors === page.nextCursors
    ) {
      updated ??= new Map(pages);
      updated.set(environmentId, continueIssuePage(current, result, cursors));
    } else if (
      current?.list === page.list &&
      current.answer !== page.answer &&
      current.rereading === null &&
      !("failure" in result)
    ) {
      // A refresh replaced the first page before "Load more" answered: keep the page under the
      // first page it continued, so `holdIssuePages` reads as deep again under the new one.
      updated ??= new Map(pages);
      updated.set(environmentId, continueIssuePage(page, result, cursors));
    }
  }
  return updated ?? pages;
}

/** Reads the pages "Load more" had reached again under the newer first page, so they show what changed. */
export async function rereadIssuePage(
  page: HeldIssuePage & { readonly rereading: IssueListResult },
  load: (cursors: IssueListCursors) => Promise<IssueListResult | { readonly failure: string }>,
): Promise<HeldIssuePage> {
  let next = freshIssuePage(page.rereading, page.list);
  for (;;) {
    const asked = Object.fromEntries(
      Object.entries(next.nextCursors).filter(
        ([key]) => (next.depth[key] ?? 0) < (page.depth[key] ?? 0),
      ),
    );
    if (Object.keys(asked).length === 0) return next;
    next = continueIssuePage(next, await load(asked), asked);
    if (next.moreFailure !== null) return next;
  }
}

/**
 * Starts one reread per newer first page an environment shows. Only the reread of the first page
 * it shows last is committed, so an older one that answers later cannot overwrite it.
 */
export function createIssuePageRereader() {
  const latest = new Map<EnvironmentId, IssueListResult>();
  return (
    held: ReadonlyMap<EnvironmentId, HeldIssuePage>,
    load: (
      environmentId: EnvironmentId,
      cursors: IssueListCursors,
    ) => Promise<IssueListResult | { readonly failure: string }>,
    commit: (environmentId: EnvironmentId, page: HeldIssuePage) => void,
  ) => {
    for (const [environmentId, page] of held) {
      const rereading = page.rereading;
      if (rereading === null) latest.delete(environmentId);
      if (rereading === null || latest.get(environmentId) === rereading) continue;
      latest.set(environmentId, rereading);
      void rereadIssuePage({ ...page, rereading }, (cursors) => load(environmentId, cursors)).then(
        (next) => {
          if (latest.get(environmentId) === rereading) commit(environmentId, next);
        },
      );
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
  const moreErrors = page.moreErrors.filter((more) => !more.asked.some((key) => key in asked));
  if (next.errors.length > 0) moreErrors.push({ asked: Object.keys(asked), errors: next.errors });
  return {
    list: page.list,
    answer: page.answer,
    entries: mergeIssueListPage(page.entries, next.entries),
    errors: [...page.answer.errors, ...moreErrors.flatMap((more) => more.errors)],
    moreErrors,
    nextCursors: {
      ...Object.fromEntries(Object.entries(page.nextCursors).filter(([key]) => !(key in asked))),
      ...next.nextCursors,
    },
    moreFailure: null,
    moreFailures: Object.fromEntries(
      Object.entries(page.moreFailures).filter(([key]) => !(key in asked)),
    ),
    // A scope that failed keeps its cursor, so the page failed even though the request answered.
    moreFailed: next.errors.length > 0,
    depth: {
      ...page.depth,
      ...Object.fromEntries(Object.keys(asked).map((key) => [key, (page.depth[key] ?? 0) + 1])),
    },
    rereading: page.rereading,
  };
}

/** Newest first by the date the trackers were asked to sort on, so merged rows keep that order. */
export function issueOrder(sort: IssueListSort) {
  const date = (issue: IssueListEntry) =>
    Date.parse(sort === "created" ? issue.createdAt : issue.updatedAt);
  return (left: IssueListEntry, right: IssueListEntry) => date(right) - date(left);
}

const issueScopeKey = ({ host, scope }: Pick<IssueScopeRef, "host" | "scope">) =>
  `${host} ${scope}`.toLowerCase();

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
  // A saved list can be weeks old, so it adds nothing to a scope that another environment answered.
  const answered = new Set(
    [...held.values()].flatMap(({ answer }) =>
      "saved" in answer ? [] : (answer.scopes ?? answer.entries).map(issueScopeKey),
    ),
  );
  const reported = new Map<string, EnvironmentId>();
  const needle = foldSearchText(query);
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
      if (!group || ("saved" in page.answer && answered.has(issueScopeKey(entry)))) continue;
      // A tracker that cannot search is narrowed here instead.
      if (
        needle.length > 0 &&
        group.tracker.capabilities?.search !== true &&
        !foldSearchText(entry.title).includes(needle) &&
        !foldSearchText(entry.displayKey).includes(needle)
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
      const group =
        (host ? byTracker.get(`${kind} ${host.toLowerCase()}`) : undefined) ??
        [...byTracker.values()][0];
      const repository = project?.repositoryIdentity?.canonicalKey ?? error.projectTitle;
      const reportedKey = `${repository}\n${error.message}`;
      const reportedBy = reported.get(reportedKey) ?? environmentId;
      // One environment can fail a repository's scopes separately (a fork and its upstream).
      if (!group || reportedBy !== environmentId) continue;
      reported.set(reportedKey, environmentId);
      group.errors.push({ ...error, environmentId });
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
    // Offering a saved scope would ask its tracker before the list has answered.
    if ("saved" in page.answer) continue;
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

/** The issue list's label and assignee filters, shared by the list and its filter pickers. */
export interface IssueListFilters {
  readonly labels: ReadonlyArray<string>;
  /** Kept with the name the picker showed, so the chip can say who without the candidates. */
  readonly assignee: { readonly login: string; readonly name: string | null } | null;
}

export interface IssueLabelChoice {
  readonly name: string;
  readonly description?: string | null;
  readonly color: string | null;
}

export interface IssueAssigneeChoice {
  readonly login: string;
  readonly name: string | null;
}

export const ISSUE_FILTER_MAX_LABELS = 20;

export function sameIssueFilterValue(
  left: string | null | undefined,
  right: string | null | undefined,
): boolean {
  return left != null && right != null && left.toLowerCase() === right.toLowerCase();
}

export function hasIssueFilterLabel(selected: ReadonlyArray<string>, label: string): boolean {
  const key = label.toLowerCase();
  return selected.some((name) => name.toLowerCase() === key);
}

/** Keeps the first spelling of each label when saved or URL filters repeat one in another case. */
export function distinctIssueFilterLabels(labels: ReadonlyArray<string>): ReadonlyArray<string> {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const label of labels) {
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(label);
  }
  return unique;
}

/** Toggles a label filter case-insensitively so spelling changes reconcile instead of duplicating. */
export function toggleIssueFilterLabel(
  selected: ReadonlyArray<string>,
  label: string,
  checked?: boolean,
): ReadonlyArray<string> {
  const key = label.toLowerCase();
  const shouldSelect = checked ?? !selected.some((name) => name.toLowerCase() === key);
  const remaining = distinctIssueFilterLabels(
    selected.filter((name) => name.toLowerCase() !== key),
  );
  return shouldSelect ? [...remaining, label].slice(0, ISSUE_FILTER_MAX_LABELS) : remaining;
}

/** Toggles an assignee filter case-insensitively, clearing when the current person or an unoffered pick is tapped. */
export function toggleIssueFilterAssignee(
  current: IssueListFilters["assignee"],
  login: string,
  offered: ReadonlyArray<IssueAssigneeChoice>,
): IssueListFilters["assignee"] {
  if (sameIssueFilterValue(current?.login, login)) return null;
  const actor = offered.find((candidate) => sameIssueFilterValue(candidate.login, login));
  return actor ? { login: actor.login, name: actor.name } : null;
}

export function matchesIssueFilterQuery(
  needle: string,
  ...fields: ReadonlyArray<string | null | undefined>
): boolean {
  if (needle.length === 0) return true;
  const folded = foldSearchText(needle);
  return fields.some((field) => field != null && foldSearchText(field).includes(folded));
}

export function issueFilterLabelChoices(
  known: ReadonlyArray<IssueLabelChoice>,
  selected: ReadonlyArray<string>,
  query: string,
): ReadonlyArray<IssueLabelChoice> {
  const needle = query.trim().toLowerCase();
  const dedupedKnown = new Map<string, IssueLabelChoice>();
  for (const label of known) {
    const key = label.name.toLowerCase();
    const existing = dedupedKnown.get(key);
    if (existing === undefined) {
      dedupedKnown.set(key, label);
    } else if (
      (existing.color === null && label.color !== null) ||
      (existing.description == null && label.description != null)
    ) {
      const description = existing.description ?? label.description;
      dedupedKnown.set(key, {
        ...existing,
        color: existing.color ?? label.color,
        ...(description === undefined ? {} : { description }),
      });
    }
  }
  // Unoffered picks lead so one the tracker's first page lacks can still be seen and cleared.
  const combined: ReadonlyArray<IssueLabelChoice> = [
    ...distinctIssueFilterLabels(selected)
      .filter((name) => !dedupedKnown.has(name.toLowerCase()))
      .map((name) => ({ name, description: null, color: null })),
    ...dedupedKnown.values(),
  ];
  return combined.filter((label) => matchesIssueFilterQuery(needle, label.name, label.description));
}

/** People the tracker's own search found match whatever the query reads, such as an email. */
export function issueFilterAssigneeChoices(
  known: ReadonlyArray<IssueAssigneeChoice>,
  selected: string | undefined,
  query: string,
  searched: ReadonlyArray<IssueAssigneeChoice> = [],
): ReadonlyArray<IssueAssigneeChoice> {
  const needle = query.trim().toLowerCase();
  const found = new Set(searched.map((actor) => actor.login.toLowerCase()));
  const deduped = new Map<string, IssueAssigneeChoice>();
  for (const actor of [...known, ...searched]) {
    const key = actor.login.toLowerCase();
    const existing = deduped.get(key);
    if (existing === undefined) {
      deduped.set(key, actor);
    } else if (existing.name === null && actor.name !== null) {
      deduped.set(key, { ...existing, name: actor.name });
    }
  }
  const combined: ReadonlyArray<IssueAssigneeChoice> = [
    ...(selected !== undefined && !deduped.has(selected.toLowerCase())
      ? [{ login: selected, name: null }]
      : []),
    ...deduped.values(),
  ];
  return combined.filter(
    (actor) =>
      found.has(actor.login.toLowerCase()) ||
      matchesIssueFilterQuery(needle, actor.login, actor.name),
  );
}

/** The picks the listed scopes no longer offer, which a picker still lists so they can be removed. */
export function unofferedIssueFilters(
  filters: IssueListFilters,
  offered: {
    readonly labels: ReadonlyArray<{ readonly name: string }>;
    readonly assignees: ReadonlyArray<{ readonly login: string }>;
  },
): IssueListFilters {
  const login = filters.assignee?.login;
  return {
    labels: distinctIssueFilterLabels(filters.labels).filter(
      (name) => !offered.labels.some((label) => sameIssueFilterValue(label.name, name)),
    ),
    assignee: offered.assignees.some((actor) => sameIssueFilterValue(actor.login, login))
      ? null
      : filters.assignee,
  };
}

/** A single project selected in an issue list's project filter. */
export interface IssueProjectFilter {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}

type IssueFilterProject = Parameters<typeof pullRequestFilterProjects>[0][number];

export function issueProjectChoiceKey(environmentId: EnvironmentId, projectId: ProjectId): string {
  return JSON.stringify([environmentId, projectId]);
}

/**
 * One choice per project on an issues-capable environment: projects on one repository can read
 * different Linear or Jira bindings, and scratch projects stay since Settings can bind one.
 */
export function issueProjectChoices<Project extends IssueFilterProject>(
  projects: ReadonlyArray<Project>,
  input: {
    readonly environmentLabels: ReadonlyMap<EnvironmentId, string>;
    readonly servesIssues: (environmentId: EnvironmentId) => boolean;
    readonly selected?: IssueProjectFilter | null | undefined;
  },
) {
  const isSelected = (project: Project) =>
    project.id === input.selected?.projectId &&
    project.environmentId === input.selected?.environmentId;
  return pullRequestFilterProjects(
    projects
      .filter((project) => input.servesIssues(project.environmentId) || isSelected(project))
      .map((project) => ({ ...project, repositoryIdentity: null })),
    input.environmentLabels,
  );
}

/** A pasted wall of text searches by its start rather than failing the server's 200-unit limit. */
export function issueSearchQuery(typed: string): string {
  const trimmed = typed.trim();
  return trimmed.slice(0, splitsSurrogatePair(trimmed, 200) ? 199 : 200).trim();
}
