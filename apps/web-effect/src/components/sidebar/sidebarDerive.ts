import { groupIconsOf, type SectionEntry, sectionEntries } from "./sidebarGroups.ts";
import { adjacentGroupMembers } from "@t3tools/client-runtime/state/thread-groups";
import { projectKey, threadKey } from "@t3tools/client-runtime/state/entities";
import { folderExpanded, inProjectOrder } from "./appsWebSidebar.ts";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { foldSearchQuery } from "@t3tools/shared/paletteSearch";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { canLeadThreadList } from "@t3tools/client-runtime/state/thread-list";
import { insertLead, leadFor } from "@t3tools/client-runtime/state/thread-search";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";

import { sameThreadRef } from "../../model.ts";
import type { ThreadSearchResults } from "../../services/SidebarApi.ts";
import {
  groupThreadsByProject,
  sortProjectsByActivity,
  inProjectScope,
  includesProject,
  partitionThreads,
  type FolderPage,
  folderPage,
  isSearchableThread,
  searchThreads,
  type SidebarPartition,
  type SidebarProject,
  type SidebarSection,
  type SidebarThread,
  sidebarThreadOf,
  threadSearchSubjectOf,
} from "./sidebarLogic.ts";
import { type MessageOrder, nextMessageOrder, rankMessageKeys } from "./messageOrder.ts";
import type { SidebarModel, SidebarProps } from "./sidebarSchema.ts";

interface MessageResult {
  readonly thread: SidebarThread;
  readonly snippet: string;
  readonly source: "user" | "assistant" | undefined;
  readonly messageId?: string | undefined;
  readonly quality?: number | undefined;
}

export interface SidebarDerived {
  readonly now: string;
  /** By `projectKey`; `projectOf` reads it. */
  readonly projectByKey: ReadonlyMap<string, SidebarProject>;
  /** The props' project rows by `projectKey`, without their icon files. */
  readonly projectRowByKey: ReadonlyMap<string, SidebarProject>;
  readonly scratchRoots: ScratchRoots;
  /** By `threadKey`; `threadOf` reads it. */
  readonly threadByKey: ReadonlyMap<string, SidebarThread>;
  readonly partition: SidebarPartition;
  readonly folders: ReadonlyArray<FolderPage> | null;
  /** Each shelf's rows on screen: all of them while open, else only the open thread. */
  readonly shownSettled: ReadonlyArray<SidebarThread>;
  readonly shownWorking: ReadonlyArray<SidebarThread>;
  readonly shownSnoozed: ReadonlyArray<SidebarThread>;
  readonly searching: boolean;
  readonly searchResults: ReadonlyArray<SidebarThread>;
  /** The message results' order now, which the sidebar keeps to hold the rows in place. */
  readonly messageOrder: MessageOrder;
  readonly messageResults: ReadonlyArray<MessageResult>;
  /** apps/web's lead: the message match `searchResults` moved above name-only matches. */
  readonly leadMatch: MessageResult | null;
  /** Each section's rows with its thread groups' headings; folders list `active` themselves. */
  readonly entries: {
    readonly pinned: ReadonlyArray<SectionEntry>;
    readonly active: ReadonlyArray<SectionEntry>;
    readonly working: ReadonlyArray<SectionEntry>;
    readonly snoozed: ReadonlyArray<SectionEntry>;
    readonly settled: ReadonlyArray<SectionEntry>;
  };
  /** Rows in on-screen order, for keyboard traversal, jumps and settle-and-advance. */
  readonly visibleThreads: ReadonlyArray<ScopedThreadRef>;
  /** Settled threads past the shown ones, loaded or still on the server. */
  readonly hiddenSettledCount: number;
  /** Settled threads in the shell plus the older ones it left out, as the shelf header counts them. */
  readonly settledCount: number;
  /** An environment's older settled page is loading, or its last read failed. */
  readonly olderLoading: boolean;
  readonly olderFailed: boolean;
  /** The environments whose next page the shelf needs to fill what it shows. */
  readonly olderToLoad: ReadonlyArray<OlderSettledRead>;
  readonly scopedProjects: ReadonlyArray<SidebarProject>;
  /** Every project in the `sidebarProjectSortOrder` order, as apps/web orders its project lists. */
  readonly orderedProjects: ReadonlyArray<SidebarProject>;
}

/** The next older settled page of one environment: below `settledAt` (and `threadId` on a tie). */
export interface OlderSettledRead {
  readonly environmentId: EnvironmentId;
  readonly settledAt: string;
  readonly threadId?: ScopedThreadRef["threadId"];
}

type Cursor = Omit<OlderSettledRead, "environmentId">;

/** client-runtime's settledShelfFrontier order: later first; on a tie an id over none, smaller first. */
const above = (left: Cursor, right: Cursor) =>
  left.settledAt > right.settledAt ||
  (left.settledAt === right.settledAt &&
    left.threadId !== undefined &&
    (right.threadId === undefined || left.threadId < right.threadId));

/** client-runtime's isListedSettledThread: a row at or above the shelf's frontier. */
const listedAt = (thread: SidebarThread, frontier: Cursor | null) =>
  frontier === null ||
  thread.settledAt == null ||
  !(
    thread.settledAt < frontier.settledAt ||
    (frontier.threadId !== undefined &&
      thread.settledAt === frontier.settledAt &&
      thread.ref.threadId > frontier.threadId)
  );

/** The environments the Settled shelf pages: all, or those holding a project in the filter. */
export const olderSettledScopes = (props: SidebarProps, model: SidebarModel) =>
  (props.olderSettledCuts ?? []).filter(
    ({ environmentId }) =>
      model.projectScope.length === 0 ||
      model.projectScope.some((ref) => ref.environmentId === environmentId),
  );

/** apps/web's sidebar caps title matches; message matches past the cap still list. */
const SEARCH_TITLE_LIMIT = 50;

/** Each machine's scratch "No project" folder by environment id, from its server config. */
export type ScratchRoots = ReadonlyMap<string, string | null>;

/**
 * What the sidebar's search matches a thread's project and machine by, as apps/web: the project
 * unless it is its machine's scratch "No project" home, and the machine's name only when there
 * are two or more machines.
 */
export function searchLabelsOf(
  model: SidebarModel,
  props: SidebarProps,
  scratchRoots: ScratchRoots,
) {
  const projectByKey = new Map(props.projects.map((project) => [projectKey(project.ref), project]));
  const labels = searchEnvironmentLabels(model);
  return {
    projectTitleOf: (thread: SidebarThread) => {
      const project = projectByKey.get(projectKey(thread.groupProject));
      if (
        project === undefined ||
        isScratchProject(project, scratchRoots.get(project.environmentId))
      )
        return null;
      // The name the row shows: a subfolder checkout's own, not its repository group's.
      return thread.memberProject?.subfolder === true ? thread.memberProject.title : project.title;
    },
    environmentLabelOf: (thread: SidebarThread) =>
      labels === null ? null : (labels[thread.ref.environmentId] ?? null),
  };
}

/** apps/web's environment names for search: every saved machine's, only when there are several. */
export const searchEnvironmentLabels = (model: SidebarModel) =>
  Object.keys(model.environmentLabels).length > 1 ? model.environmentLabels : null;

/**
 * `messageSearch` is the server's answer for the search as typed now, or `null` while there is
 * none (too short, still waiting, or failed).
 */

/**
 * The project with its folder's icon file, else a group member's icon or icon file, as apps/web's
 * ProjectFavicon falls back through the group.
 */
const withGroupIcon = (
  project: SidebarProject,
  favicons: Readonly<Record<string, string | null>>,
): SidebarProject => {
  const own = favicons[projectKey(project.ref)];
  if (own) return { ...project, faviconUrl: own };
  if (project.icon != null) return project;
  for (const member of project.groupIconFallbacks ?? []) {
    if (member.icon != null) return { ...project, icon: member.icon };
    const url = favicons[projectKey({ environmentId: member.environmentId, projectId: member.id })];
    if (url) return { ...project, faviconUrl: url };
  }
  return project;
};

export function deriveSidebar(
  props: SidebarProps,
  model: SidebarModel,
  messageSearch: ThreadSearchResults | null,
  now: string,
  expanded: {
    readonly settledExpanded: boolean;
    readonly snoozedExpanded: boolean;
    readonly workingExpanded: boolean;
    /** apps/web's collapsed thread groups, by `collapseKey`. */
    readonly collapsedGroups?: ReadonlyArray<string> | undefined;
  },
  scratchRoots: ScratchRoots = new Map(),
): SidebarDerived {
  const projectRowByKey = new Map(
    props.projects.map((project) => [projectKey(project.ref), project] as const),
  );
  const projectByKey = new Map(
    props.projects.map(
      (project) => [projectKey(project.ref), withGroupIcon(project, model.favicons)] as const,
    ),
  );
  const orderedProjects = sortProjectsByActivity(
    model.settings.projectSortOrder === "manual"
      ? inProjectOrder([...projectByKey.values()], model.projectOrder)
      : [...projectByKey.values()],
    props.threads,
    model.settings.projectSortOrder,
  );
  const shellKeys = new Set(props.threads.map((thread) => threadKey(thread.ref)));
  // Pages of older settled threads the shell left out sit after the shell's own rows.
  const threads = [
    ...props.threads,
    ...model.olderSettled.threads.filter((thread) => !shellKeys.has(threadKey(thread.ref))),
  ];
  const threadByKey = new Map(threads.map((thread) => [threadKey(thread.ref), thread]));
  const partition = partitionThreads({
    threads,
    projectScope: model.projectScope,
    workingShelf: props.workingShelf === true && props.projectFolders !== true,
    projectFolders: props.projectFolders === true,
    now,
    held:
      model.renaming?.section === undefined
        ? null
        : { key: threadKey(model.renaming.thread), section: model.renaming.section },
  });
  const selected = props.selectedThread;
  const folders =
    props.projectFolders === true
      ? groupThreadsByProject(orderedProjects, partition.active, model.projectScope).map((folder) =>
          folderPage(folder, {
            collapsed: !folderExpanded(model.projectExpandedById, folder.project),
            showAll: includesProject(model.foldersShowingAll, folder.project.ref),
            selected,
          }),
        )
      : null;
  const isSelected = (thread: SidebarThread) => sameThreadRef(thread.ref, selected);
  // apps/web docks the open thread under its shelf's header while the shelf is closed.
  const shelfRows = (rows: ReadonlyArray<SidebarThread>, expanded: boolean) =>
    expanded ? rows : rows.filter(isSelected);
  const scoped = model.projectScope.length > 0;
  // apps/web's older settled shelf: each environment's shell cuts settled threads at its own
  // time and pages below it. Rows list down to the highest of those frontiers, so a row older
  // than another environment's unread pages waits for them and the order holds.
  const older = olderSettledScopes(props, model).map(({ environmentId, cut }) => {
    const state = model.olderSettled.environments[environmentId];
    const loaded = model.olderSettled.threads.filter(
      (thread) => thread.ref.environmentId === environmentId,
    );
    const last = loaded.at(-1);
    const frontier: Cursor | null =
      state?.remaining === 0
        ? null
        : last === undefined
          ? { settledAt: cut.before }
          : { settledAt: last.settledAt ?? cut.before, threadId: last.ref.threadId };
    const count =
      !scoped || cut.byProject === undefined
        ? cut.count
        : model.projectScope.reduce(
            (sum, ref) =>
              ref.environmentId === environmentId
                ? sum + (cut.byProject?.[projectKey(ref)] ?? 0)
                : sum,
            0,
          );
    const loadedInScope = scoped
      ? loaded.filter((thread) => inProjectScope(model.projectScope, thread.groupProject)).length
      : loaded.length;
    return {
      environmentId,
      frontier,
      loading: state?.loading === true,
      failed: state?.failed === true,
      unloaded: state?.remaining ?? Math.max(0, count - loadedInScope),
    };
  });
  const frontier = older.reduce<Cursor | null>(
    (highest, env) =>
      env.frontier === null || env.failed || (highest !== null && !above(env.frontier, highest))
        ? highest
        : env.frontier,
    null,
  );
  const listedSettledAll = partition.settled.filter((thread) => listedAt(thread, frontier));
  const firstSettled = listedSettledAll.slice(0, model.settledVisibleCount);
  const openSettled = partition.settled.find(isSelected);
  const listedSettled =
    openSettled === undefined || firstSettled.includes(openSettled)
      ? firstSettled
      : [...firstSettled, openSettled];
  // Settled pages by thread, then gathers each page's groups, as apps/web.
  const shownSettled = adjacentGroupMembers(shelfRows(listedSettled, expanded.settledExpanded));
  const shownWorking = shelfRows(partition.working, expanded.workingExpanded);
  const shownSnoozed = shelfRows(partition.snoozed, expanded.snoozedExpanded);
  const searching = model.search.trim().length > 0;
  const answer = searching ? messageSearch : null;
  const searchedOlderThreads = answer === null ? [] : answer.threads.map(sidebarThreadOf);
  const searchedThreads =
    answer === null
      ? threads
      : [
          ...threads,
          ...searchedOlderThreads.filter((thread) => !threadByKey.has(threadKey(thread.ref))),
        ];
  if (answer !== null) {
    for (const thread of searchedOlderThreads) {
      const key = threadKey(thread.ref);
      if (!threadByKey.has(key)) threadByKey.set(key, thread);
    }
  }
  const labels = searchLabelsOf(model, props, scratchRoots);
  const nowMs = Date.parse(now);
  const titleResults = searching
    ? searchThreads({
        threads: searchedThreads,
        query: model.search,
        projectScope: model.projectScope,
        now: nowMs,
        ...labels,
        limit: SEARCH_TITLE_LIMIT,
      })
    : [];
  // Ranked across machines as the palette ranks them; rows hold their places once the order
  // locks (the arrow keys moved, or every machine answered), as apps/web.
  const matchByKey = new Map<string, ThreadSearchResults["matches"][number]>();
  for (const match of answer?.matches ?? []) {
    const key = threadKey(match.thread);
    const thread = threadByKey.get(key);
    if (thread && isSearchableThread(thread) && !matchByKey.has(key)) matchByKey.set(key, match);
  }
  const rankedKeys = rankMessageKeys(
    [...matchByKey].flatMap(([key, match]) => {
      const thread = threadByKey.get(key);
      return thread === undefined
        ? []
        : [
            {
              key,
              match,
              subject: threadSearchSubjectOf(
                thread,
                labels.projectTitleOf(thread),
                labels.environmentLabelOf(thread),
              ),
            },
          ];
    }),
    foldSearchQuery(model.search.trim()),
    nowMs,
    // A list filter: a pick would move rows unexplained.
    { picks: false },
  );
  const openThreadKey = selected === null ? null : scopedThreadKey(selected);
  const messageOrder = nextMessageOrder(
    model.messageOrder,
    model.search.trim(),
    rankedKeys,
    Number.POSITIVE_INFINITY,
    (key) => {
      const match = matchByKey.get(key);
      const thread = threadByKey.get(key);
      return canLeadThreadList({
        match:
          match === undefined
            ? undefined
            : {
                environmentId: match.thread.environmentId,
                threadId: match.thread.threadId,
                ...(match.quality === undefined ? {} : { quality: match.quality }),
              },
        subject:
          thread === undefined
            ? undefined
            : threadSearchSubjectOf(
                thread,
                labels.projectTitleOf(thread),
                labels.environmentLabelOf(thread),
              ),
        openThreadKey,
        query: model.search,
        now: nowMs,
      });
    },
  );
  const messageResultOf = (key: string) => {
    const match = matchByKey.get(key);
    const thread = threadByKey.get(key);
    return match === undefined || thread === undefined
      ? undefined
      : {
          thread,
          snippet: match.snippet,
          source: match.source,
          messageId: match.messageId,
          quality: match.quality,
        };
  };
  // apps/web searchThreadList: the leading message match goes above threads matched only by
  // project or machine name, and shows its message there.
  const leadKey = answer === null ? null : leadFor(messageOrder, model.search);
  const lead = leadKey === null ? undefined : messageResultOf(leadKey);
  const titleThreads = titleResults.map((result) => result.thread);
  const searchResults =
    lead === undefined
      ? titleThreads
      : insertLead(titleThreads, lead.thread, (thread) =>
          titleResults.some((result) => result.thread === thread && result.contextOnly),
        );
  const leadMatch = lead !== undefined && searchResults !== titleThreads ? lead : null;
  const listed = new Set(searchResults.map((thread) => threadKey(thread.ref)));
  const messageResults = answer
    ? messageOrder.keys.flatMap((key) => {
        const result = messageResultOf(key);
        if (result === undefined || listed.has(key)) return [];
        listed.add(key);
        return [result];
      })
    : [];
  const refOf = (thread: SidebarThread) => thread.ref;
  const collapsed = expanded.collapsedGroups ?? [];
  const groupIcons = groupIconsOf(threads);
  const entriesOf = (
    rows: ReadonlyArray<SidebarThread>,
    section: SidebarSection,
    loaded: ReadonlyArray<SidebarThread> = rows,
  ) => sectionEntries(rows, section, collapsed, selected, loaded, groupIcons);
  const entries = {
    pinned: entriesOf(partition.pinned, "pinned"),
    active: folders === null ? entriesOf(partition.active, "active") : [],
    working: entriesOf(shownWorking, "working"),
    snoozed: entriesOf(shownSnoozed, "snoozed"),
    settled: entriesOf(shownSettled, "settled", partition.settled),
  };
  const shownRefs = (rows: ReadonlyArray<SectionEntry>) =>
    rows.flatMap((entry) => (entry._tag === "thread" ? [entry.thread.ref] : []));
  const activeThreads =
    folders === null
      ? shownRefs(entries.active)
      : folders.flatMap((folder) => folder.shown.map(refOf));
  const visibleThreads = searching
    ? [...searchResults, ...messageResults.map((result) => result.thread)].map(refOf)
    : [
        ...shownRefs(entries.pinned),
        ...activeThreads,
        ...shownRefs(entries.working),
        ...shownRefs(entries.snoozed),
        ...shownRefs(entries.settled),
      ];
  const olderHidden = older.reduce((sum, env) => sum + env.unloaded, 0);
  // apps/web's wantedOlderSettledPages: while the shelf lists fewer rows than it shows, the
  // environments at the shelf's frontier read their next page.
  const olderToLoad =
    frontier === null || listedSettledAll.length >= model.settledVisibleCount
      ? []
      : older.flatMap((env) =>
          env.frontier === null ||
          env.loading ||
          env.failed ||
          env.frontier.settledAt !== frontier.settledAt ||
          env.frontier.threadId !== frontier.threadId
            ? []
            : [{ environmentId: env.environmentId, ...env.frontier }],
        );
  return {
    now,
    projectByKey,
    projectRowByKey,
    scratchRoots,
    threadByKey,
    partition,
    folders,
    entries,
    shownSettled,
    searching,
    searchResults,
    leadMatch,
    messageResults,
    messageOrder,
    visibleThreads,
    shownWorking,
    shownSnoozed,
    hiddenSettledCount: Math.max(0, partition.settled.length - firstSettled.length) + olderHidden,
    settledCount: partition.settled.length + olderHidden,
    olderLoading: older.some((env) => env.loading),
    // A failed page blocks Show more only while it leaves the shelf short; other environments'
    // loaded rows still reveal, as apps/web.
    olderFailed:
      older.some((env) => env.failed) && listedSettledAll.length < model.settledVisibleCount,
    olderToLoad,
    orderedProjects,
    scopedProjects: props.projects.filter(
      (project) => scoped && includesProject(model.projectScope, project.ref),
    ),
  };
}

export const threadOf = (derived: SidebarDerived, ref: ScopedThreadRef) =>
  derived.threadByKey.get(threadKey(ref));

export const projectOf = (derived: SidebarDerived, ref: ScopedProjectRef) =>
  derived.projectByKey.get(projectKey(ref));

export function sectionOfThread(derived: SidebarDerived, ref: ScopedThreadRef): string | null {
  const { partition } = derived;
  const holds = (threads: ReadonlyArray<SidebarThread>) =>
    threads.some((thread) => sameThreadRef(thread.ref, ref));
  if (holds(partition.pinned)) return "pinned";
  if (holds(partition.active)) return "active";
  if (holds(partition.working)) return "working";
  if (holds(partition.snoozed)) return "snoozed";
  if (holds(partition.settled)) return "settled";
  return null;
}
