import { threadGroups } from "@t3tools/client-runtime/state/thread-groups";
import {
  resolveSidebarRowLayout,
  type SidebarRowLayout,
} from "@t3tools/client-runtime/thread-row-layout";
import { projectKey, threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef, ThreadGroup } from "@t3tools/contracts";

import { sameThreadRef } from "../../model.ts";
import { currentPullRequestUrl, type SidebarSection, type SidebarThread } from "./sidebarLogic.ts";

// apps/web's thread groups in the sidebar (SidebarThreadGroup.tsx): each group's members list
// together under a heading that collapses them, with only what differs between them on each row.

const MAX_COLLAPSED_GROUPS = 200;

/**
 * Pinned and Active never list one group together, so they share the bare id and a pin keeps the
 * group's collapse. Parked shelves keep section-scoped keys, as apps/web.
 */
export const collapseKey = (section: SidebarSection, groupId: string) =>
  section === "pinned" || section === "active" ? groupId : `group:${section}:${groupId}`;

/** The stored keys once `key` is toggled; ids the list does not show stay saved, capped. */
export const toggledCollapse = (stored: ReadonlyArray<string>, key: string) =>
  stored.includes(key)
    ? stored.filter((id) => id !== key)
    : [...stored, key].slice(-MAX_COLLAPSED_GROUPS);

/** apps/web's GroupDifferences: the traits that differ between a group's members. */
export interface GroupDifferences {
  readonly environment: boolean;
  readonly model: boolean;
  readonly pullRequest: boolean;
  readonly project: boolean;
  readonly multiline: boolean;
  readonly layout: SidebarRowLayout;
}

// One shared object for each combination, so a row redraws only when its traits change.
const DIFFERENCES: ReadonlyArray<GroupDifferences> = Array.from({ length: 16 }, (_, mask) => {
  const environment = (mask & 1) !== 0;
  const model = (mask & 2) !== 0;
  const pullRequest = (mask & 4) !== 0;
  const project = (mask & 8) !== 0;
  const multiline = Number(environment) + Number(model) + Number(pullRequest) > 1;
  const top = [
    ...(project ? ["projectIcon"] : []),
    "title",
    ...(pullRequest ? ["pullRequest"] : []),
  ];
  const detail = [...(environment ? ["environment:wide"] : []), ...(model ? ["agents"] : [])];
  return {
    environment,
    model,
    pullRequest,
    project,
    multiline,
    layout: resolveSidebarRowLayout({
      top: multiline ? top : [...top, ...detail],
      bottom: multiline ? detail : [],
      keep: multiline ? ["bottom"] : [],
      hidden: [
        "projectIcon",
        "projectName",
        "environment",
        "branch",
        "terminals",
        "subagents",
        "pullRequest",
        "issues",
        "agents",
        "time",
      ],
    }),
  };
});

export function groupDifferences(members: ReadonlyArray<SidebarThread>): GroupDifferences {
  const first = members[0];
  if (first === undefined) return DIFFERENCES[0]!;
  const differs = (same: (thread: SidebarThread) => boolean) =>
    members.some((thread) => !same(thread));
  const pullRequest = currentPullRequestUrl(first);
  const project = projectKey(first.groupProject);
  return DIFFERENCES[
    (differs((t) => t.environmentId === first.environmentId) ? 1 : 0) |
      (differs((t) => t.model === first.model && t.provider === first.provider) ? 2 : 0) |
      (differs((t) => currentPullRequestUrl(t) === pullRequest) ? 4 : 0) |
      (differs((t) => projectKey(t.groupProject) === project) ? 8 : 0)
  ]!;
}

/** A group's heading, on the row before its first member. */
export interface GroupHeading {
  readonly _tag: "heading";
  /** `group:<section>:<group id>`, as apps/web names the heading row. */
  readonly id: string;
  readonly section: SidebarSection;
  readonly group: ThreadGroup;
  readonly members: ReadonlyArray<SidebarThread>;
  readonly collapsed: boolean;
  /** The open thread is one of its members. */
  readonly active: boolean;
  /** The Settled shelf lists only some of the group's loaded settled threads. */
  readonly partial: boolean;
}

/** A row of a section: a thread, as a group member (`outline`) or not, or a group's heading. */
export type SectionEntry =
  | GroupHeading
  | {
      readonly _tag: "thread";
      readonly thread: SidebarThread;
      readonly outline: {
        readonly last: boolean;
        readonly active: boolean;
        readonly differences: GroupDifferences;
      } | null;
    };

/**
 * A section's rows with each group's heading before its members. A collapsed group still shows
 * the open thread's row, so the user can see where they are.
 */
export function sectionEntries(
  threads: ReadonlyArray<SidebarThread>,
  section: SidebarSection,
  collapsed: ReadonlyArray<string>,
  selected: ScopedThreadRef | null,
  loaded: ReadonlyArray<SidebarThread> = threads,
): ReadonlyArray<SectionEntry> {
  const groups = threadGroups(threads);
  if (groups.size === 0) {
    return threads.map((thread) => ({ _tag: "thread", thread, outline: null }));
  }
  const loadedGroups = loaded === threads ? null : threadGroups(loaded);
  const entries: Array<SectionEntry> = [];
  const differencesOf = new Map<string, GroupDifferences>();
  for (const thread of threads) {
    const group = thread.group;
    const members = group === undefined ? undefined : groups.get(group.id);
    if (group === undefined || members === undefined) {
      entries.push({ _tag: "thread", thread, outline: null });
      continue;
    }
    const isCollapsed = collapsed.includes(collapseKey(section, group.id));
    const active = members.some((member) => sameThreadRef(member.ref, selected));
    let differences = differencesOf.get(group.id);
    if (differences === undefined) {
      differences = groupDifferences(members);
      differencesOf.set(group.id, differences);
      entries.push({
        _tag: "heading",
        id: `group:${section}:${group.id}`,
        section,
        group: members[0]?.group ?? group,
        members,
        collapsed: isCollapsed,
        active,
        partial: (loadedGroups?.get(group.id)?.length ?? 0) > members.length,
      });
    }
    if (isCollapsed && !sameThreadRef(thread.ref, selected)) continue;
    entries.push({
      _tag: "thread",
      thread,
      outline: {
        last: isCollapsed || members.at(-1) === thread,
        active,
        differences,
      },
    });
  }
  return entries;
}

/** The rows a section shows, by `threadKey`, for keyboard order once groups collapse. */
export const shownThreadKeys = (entries: ReadonlyArray<SectionEntry>) =>
  entries.flatMap((entry) => (entry._tag === "thread" ? [threadKey(entry.thread.ref)] : []));
