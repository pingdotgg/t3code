import { projectKey, threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts";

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
  searchThreads,
  type SidebarPartition,
  type SidebarProject,
  type SidebarThread,
  sidebarThreadOf,
} from "./sidebarLogic.ts";
import type { SidebarModel, SidebarProps } from "./sidebarSchema.ts";

export interface SidebarDerived {
  readonly now: string;
  /** By `projectKey`; `projectOf` reads it. */
  readonly projectByKey: ReadonlyMap<string, SidebarProject>;
  /** The props' project rows by `projectKey`, without their icon files. */
  readonly projectRowByKey: ReadonlyMap<string, SidebarProject>;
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
  readonly messageResults: ReadonlyArray<{
    readonly thread: SidebarThread;
    readonly snippet: string;
    readonly source: "user" | "assistant" | undefined;
  }>;
  /** Rows in on-screen order, for keyboard traversal, jumps and settle-and-advance. */
  readonly visibleThreads: ReadonlyArray<ScopedThreadRef>;
  /** Settled threads past the shown ones, loaded or still on the server. */
  readonly hiddenSettledCount: number;
  /** Settled threads in the shell plus the older ones it left out, as the shelf header counts them. */
  readonly settledCount: number;
  readonly scopedProjects: ReadonlyArray<SidebarProject>;
  /** Every project in the `sidebarProjectSortOrder` order, as apps/web orders its project lists. */
  readonly orderedProjects: ReadonlyArray<SidebarProject>;
}

/**
 * `messageSearch` is the server's answer for the search as typed now, or `null` while there is
 * none (too short, still waiting, or failed).
 */
export function deriveSidebar(
  props: SidebarProps,
  model: SidebarModel,
  messageSearch: ThreadSearchResults | null,
  now: string,
  expanded: {
    readonly settledExpanded: boolean;
    readonly snoozedExpanded: boolean;
    readonly workingExpanded: boolean;
  },
): SidebarDerived {
  const projectRowByKey = new Map(
    props.projects.map((project) => [projectKey(project.ref), project] as const),
  );
  const projectByKey = new Map(
    props.projects.map((project) => {
      const key = projectKey(project.ref);
      const faviconUrl = model.favicons[key];
      return [key, faviconUrl ? { ...project, faviconUrl } : project] as const;
    }),
  );
  const orderedProjects = sortProjectsByActivity(
    [...projectByKey.values()],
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
  });
  const selected = props.selectedThread;
  const folders =
    props.projectFolders === true
      ? groupThreadsByProject(orderedProjects, partition.active, model.projectScope).map((folder) =>
          folderPage(folder, {
            collapsed: includesProject(model.collapsedFolders, folder.project.ref),
            showAll: includesProject(model.foldersShowingAll, folder.project.ref),
            selected,
          }),
        )
      : null;
  const isSelected = (thread: SidebarThread) => sameThreadRef(thread.ref, selected);
  // apps/web docks the open thread under its shelf's header while the shelf is closed.
  const shelfRows = (rows: ReadonlyArray<SidebarThread>, expanded: boolean) =>
    expanded ? rows : rows.filter(isSelected);
  const firstSettled = partition.settled.slice(0, model.settledVisibleCount);
  const openSettled = partition.settled.find(isSelected);
  const listedSettled =
    openSettled === undefined || firstSettled.includes(openSettled)
      ? firstSettled
      : [...firstSettled, openSettled];
  const shownSettled = shelfRows(listedSettled, expanded.settledExpanded);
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
  const searchResults = searching
    ? searchThreads({
        threads: searchedThreads,
        projects: props.projects,
        query: model.search,
        projectScope: model.projectScope,
        now: Date.parse(now),
      })
    : [];
  const listed = new Set(searchResults.map((thread) => threadKey(thread.ref)));
  const messageResults = answer
    ? answer.matches.flatMap((match) => {
        const key = threadKey(match.thread);
        const thread = threadByKey.get(key);
        if (!thread || listed.has(key)) return [];
        listed.add(key);
        return [{ thread, snippet: match.snippet, source: match.source }];
      })
    : [];
  const refOf = (thread: SidebarThread) => thread.ref;
  const activeThreads =
    folders === null
      ? partition.active.map(refOf)
      : folders.flatMap((folder) => folder.shown.map(refOf));
  const visibleThreads = searching
    ? [...searchResults, ...messageResults.map((result) => result.thread)].map(refOf)
    : [
        ...partition.pinned.map(refOf),
        ...activeThreads,
        ...shownWorking.map(refOf),
        ...shownSnoozed.map(refOf),
        ...shownSettled.map(refOf),
      ];
  const scoped = model.projectScope.length > 0;
  const olderCount =
    !scoped || props.olderSettled?.byProject === undefined
      ? (props.olderSettled?.count ?? 0)
      : model.projectScope.reduce(
          (sum, ref) => sum + (props.olderSettled?.byProject?.[projectKey(ref)] ?? 0),
          0,
        );
  const loadedOlder = !scoped
    ? model.olderSettled.threads.length
    : model.olderSettled.threads.filter((thread) =>
        inProjectScope(model.projectScope, thread.groupProject),
      ).length;
  const olderHidden = model.olderSettled.remaining ?? Math.max(0, olderCount - loadedOlder);
  return {
    now,
    projectByKey,
    projectRowByKey,
    threadByKey,
    partition,
    folders,
    shownSettled,
    searching,
    searchResults,
    messageResults,
    visibleThreads,
    shownWorking,
    shownSnoozed,
    hiddenSettledCount: Math.max(0, partition.settled.length - firstSettled.length) + olderHidden,
    settledCount: partition.settled.length + olderHidden,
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
