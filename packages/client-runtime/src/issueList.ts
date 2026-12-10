import type {
  EnvironmentId,
  IssueActor,
  IssueInvolvement,
  IssueListCursors,
  IssueListEntry,
  IssueListProjectError,
  IssueListResult,
  IssueListSort,
  IssueScopeRef,
  IssueState,
  IssueTrackerKind,
  IssueTrackerScope,
  IssueTrackerSummary,
  SourceControlProviderKind,
} from "@t3tools/contracts";

import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { mergeIssueListPage } from "./state/issues.ts";
import { sourceControlClients } from "./sourceControlClients.ts";
import type { EnvironmentProject } from "./state/shell.ts";

export const DEFAULT_ISSUE_INVOLVEMENT = "assigned" as const satisfies IssueInvolvement;

export type IssueListGroupBy = "tracker" | "project" | "status" | "assignee";

export interface IssueRowGroup {
  readonly key: string;
  readonly kind: Exclude<IssueListGroupBy, "tracker">;
  readonly label: string;
  /** Secondary identifier shown beside `label`, such as a Jira project key (`KAN`). */
  readonly sublabel?: string | undefined;
  readonly tracker?: IssueTrackerKind | undefined;
  readonly state?: IssueState | undefined;
  /** Null marks the unassigned group so the UI renders a localized label. */
  readonly assignee?: IssueActor | null | undefined;
  readonly rows: ReadonlyArray<EnvironmentIssueEntry>;
}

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
  list: string,
  continuations: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly page: HeldIssuePage;
    readonly result: IssueListResult | { readonly failure: string };
    readonly cursors?: IssueListCursors;
  }>,
): ReadonlyMap<EnvironmentId, HeldIssuePage> {
  const held = holdIssuePages(answers, pages, list);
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

function mergeTrackerSummaries(
  existing: IssueTrackerSummary,
  incoming: IssueTrackerSummary,
): IssueTrackerSummary {
  const base = !existing.configured && incoming.configured ? incoming : existing;
  const seen = new Set<string>();
  const availableScopes: IssueTrackerScope[] = [];
  for (const scope of [...(existing.availableScopes ?? []), ...(incoming.availableScopes ?? [])]) {
    const key = `${(scope.workspace ?? "").toLowerCase()}\u0000${scope.key.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    availableScopes.push(scope);
  }
  const scopeNoun = base.scopeNoun ?? existing.scopeNoun ?? incoming.scopeNoun;
  const workspace = base.workspace ?? existing.workspace ?? incoming.workspace;
  return {
    ...base,
    ...(availableScopes.length > 0 ? { availableScopes } : {}),
    ...(scopeNoun === undefined ? {} : { scopeNoun }),
    ...(workspace === undefined ? {} : { workspace }),
  };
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
  const reported = new Map<string, EnvironmentId>();
  const needle = query.toLowerCase();
  for (const [environmentId, page] of held) {
    for (const tracker of page.answer.trackers) {
      const key = issueTrackerKey(tracker);
      if (!byTracker.has(key)) byTracker.set(key, { tracker, rows: [], errors: [], more: [] });
      const group = byTracker.get(key)!;
      group.tracker = mergeTrackerSummaries(group.tracker, tracker);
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
      const directGroup =
        error.tracker && error.host
          ? byTracker.get(`${error.tracker} ${error.host.toLowerCase()}`)
          : undefined;
      const project =
        directGroup === undefined
          ? projects.find((p) => p.environmentId === environmentId && p.id === error.projectId)
          : undefined;
      const kind = project?.repositoryIdentity?.provider as SourceControlProviderKind | undefined;
      const host = kind
        ? sourceControlClients.changeRequestHost(project?.repositoryIdentity, kind)
        : null;
      const group =
        directGroup ??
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

const ACTIVE_STATUS_NAMES = new Set([
  "in progress",
  "in review",
  "review",
  "doing",
  "started",
  "active",
]);

function statusGroupRank(state: IssueState): number {
  if (state.category === "closed") return 2;
  return ACTIVE_STATUS_NAMES.has(state.name.trim().toLowerCase()) ? 0 : 1;
}

function rowWorkspaceIdentity(
  row: Pick<EnvironmentIssueEntry, "host" | "url" | "workspace" | "accountId">,
): string {
  if (row.workspace) return row.workspace.toLowerCase();
  try {
    const parsed = new URL(row.url);
    const hostname = parsed.hostname.toLowerCase();
    if (hostname === "linear.app") {
      const slug = parsed.pathname.split("/").filter(Boolean)[0];
      if (slug) return slug.toLowerCase();
    }
    if (hostname !== row.host.toLowerCase()) {
      return hostname;
    }
  } catch {
    // Ignore malformed URLs and fall back to accountId.
  }
  return row.accountId ? `account:${row.accountId.toLowerCase()}` : "";
}

/**
 * Regroups the already-filtered rows from `groupIssues` by project/scope, workflow status, or
 * assignee while keeping `sort` order inside every group.
 */
export function groupIssueRows(
  trackerGroups: ReadonlyArray<{
    readonly tracker: IssueTrackerSummary;
    readonly rows: ReadonlyArray<EnvironmentIssueEntry>;
  }>,
  groupBy: Exclude<IssueListGroupBy, "tracker">,
  sort: IssueListSort = "updated",
): ReadonlyArray<IssueRowGroup> {
  const scopeNames = new Map<string, string>();
  const fallbackScopeNames = new Map<string, string | null>();
  for (const group of trackerGroups) {
    const defaultWorkspace = group.tracker.workspace?.toLowerCase() ?? "";
    for (const scope of group.tracker.availableScopes ?? []) {
      const workspace = (scope.workspace ?? defaultWorkspace).toLowerCase();
      const qualifiedKey = `${group.tracker.tracker}\u0000${workspace}\u0000${scope.key.toLowerCase()}`;
      if (!scopeNames.has(qualifiedKey)) scopeNames.set(qualifiedKey, scope.name);
      const plainKey = `${group.tracker.tracker}\u0000${scope.key.toLowerCase()}`;
      const existingFallback = fallbackScopeNames.get(plainKey);
      if (existingFallback === undefined) fallbackScopeNames.set(plainKey, scope.name);
      else if (existingFallback !== scope.name) fallbackScopeNames.set(plainKey, null);
    }
  }
  const rows = trackerGroups.flatMap((group) => group.rows).sort(issueOrder(sort));
  const groups = new Map<
    string,
    {
      readonly key: string;
      readonly kind: Exclude<IssueListGroupBy, "tracker">;
      readonly label: string;
      readonly sublabel?: string | undefined;
      readonly tracker?: IssueTrackerKind | undefined;
      readonly state?: IssueState | undefined;
      readonly assignee?: IssueActor | null | undefined;
      /** A project group's workspace, named when two groups would otherwise read the same. */
      readonly workspace?: string | undefined;
      readonly rows: EnvironmentIssueEntry[];
    }
  >();

  for (const row of rows) {
    if (groupBy === "project") {
      const workspace = rowWorkspaceIdentity(row);
      const key = `${row.tracker}\u0000${row.host.toLowerCase()}\u0000${workspace}\u0000${row.scope.toLowerCase()}`;
      const existing = groups.get(key);
      if (existing) {
        existing.rows.push(row);
      } else {
        const knownName =
          scopeNames.get(`${row.tracker}\u0000${workspace}\u0000${row.scope.toLowerCase()}`) ??
          (workspace === ""
            ? (fallbackScopeNames.get(`${row.tracker}\u0000${row.scope.toLowerCase()}`) ??
              undefined)
            : scopeNames.get(`${row.tracker}\u0000\u0000${row.scope.toLowerCase()}`));
        const distinctName =
          knownName !== undefined && knownName.toLowerCase() !== row.scope.toLowerCase();
        groups.set(key, {
          key,
          kind: "project",
          label: knownName ?? row.scope,
          ...(distinctName ? { sublabel: row.scope } : {}),
          tracker: row.tracker,
          workspace: row.workspace ?? (workspace || undefined),
          rows: [row],
        });
      }
      continue;
    }
    if (groupBy === "status") {
      const key = `${row.state.category}\u0000${row.state.name.trim().toLowerCase()}`;
      const existing = groups.get(key);
      if (existing) {
        existing.rows.push(row);
      } else {
        groups.set(key, {
          key,
          kind: "status",
          label: row.state.name,
          state: row.state,
          rows: [row],
        });
      }
      continue;
    }
    const primary = row.assignees[0] ?? null;
    const key =
      primary === null
        ? "unassigned"
        : `assigned:${row.tracker}\u0000${row.host.toLowerCase()}\u0000${rowWorkspaceIdentity(row)}\u0000${primary.login.toLowerCase()}`;
    const existing = groups.get(key);
    if (existing) {
      existing.rows.push(row);
    } else {
      groups.set(key, {
        key,
        kind: "assignee",
        label: primary === null ? "" : primary.name?.trim() || primary.login,
        assignee: primary,
        rows: [row],
      });
    }
  }

  const ordered = [...groups.values()];
  if (groupBy === "project") {
    // Two workspaces' `Engineering · ENG` would read the same; name the workspace on both.
    const heading = (group: (typeof ordered)[number]) =>
      `${group.tracker}\u0000${group.label.toLowerCase()}\u0000${group.sublabel?.toLowerCase() ?? ""}`;
    const counts = new Map<string, number>();
    for (const group of ordered) counts.set(heading(group), (counts.get(heading(group)) ?? 0) + 1);
    return ordered.map((group) =>
      (counts.get(heading(group)) ?? 0) > 1 && group.workspace !== undefined
        ? {
            ...group,
            sublabel:
              group.sublabel === undefined
                ? group.workspace
                : `${group.sublabel} · ${group.workspace}`,
          }
        : group,
    );
  }
  if (groupBy === "status") {
    return [...ordered].sort(
      (left, right) => statusGroupRank(left.state!) - statusGroupRank(right.state!),
    );
  }
  if (groupBy === "assignee") {
    return [...ordered].sort(
      (left, right) => Number(left.assignee === null) - Number(right.assignee === null),
    );
  }
  return ordered;
}

/** Deduplicated standalone trackers across environments that expose scopes to browse directly. */
export function standaloneScopeTrackers(
  held: ReadonlyMap<EnvironmentId, HeldIssuePage>,
): ReadonlyArray<IssueTrackerSummary> {
  const byKey = new Map<string, IssueTrackerSummary>();
  for (const page of held.values()) {
    for (const tracker of page.answer.trackers) {
      if (!tracker.availableScopes?.length) continue;
      const key = issueTrackerKey(tracker);
      const existing = byKey.get(key);
      byKey.set(key, existing === undefined ? tracker : mergeTrackerSummaries(existing, tracker));
    }
  }
  return [...byKey.values()].sort((left, right) =>
    issueTrackerKey(left).localeCompare(issueTrackerKey(right)),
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
      page.entries.map(({ projectId, tracker, host, accountId, scope }) => ({
        projectId,
        tracker,
        host,
        ...(accountId === undefined ? {} : { accountId }),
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
    labels: filters.labels.filter((name) => !offered.labels.some((label) => label.name === name)),
    assignee: offered.assignees.some((actor) => actor.login === login) ? null : filters.assignee,
  };
}

/** A pasted wall of text searches by its start rather than failing the server's 200-unit limit. */
export function issueSearchQuery(typed: string): string {
  const trimmed = typed.trim();
  return trimmed.slice(0, splitsSurrogatePair(trimmed, 200) ? 199 : 200).trim();
}
