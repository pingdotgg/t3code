import { threadGroups } from "@t3tools/client-runtime/state/thread-groups";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ProjectIconColor, ProjectIconOverride } from "@t3tools/contracts/project";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";

import { sameThreadRef } from "../../model.ts";
import type { SidebarSection, SidebarThread } from "./sidebarLogic.ts";

// apps/web's thread groups in the sidebar (SidebarThreadGroup.tsx): each group's members list
// together under a heading that collapses them.

const MAX_COLLAPSED_GROUPS = 200;

/** Snoozed and Settled hold threads set aside, so their groups start collapsed. */
const startsCollapsed = (section: SidebarSection) => section === "snoozed" || section === "settled";

/**
 * A saved key is a group toggled away from how its section starts. Pinned and Active never list
 * one group together, so they share the bare id and a pin keeps the group's state. Parked shelves
 * keep section-scoped keys, as apps/web.
 */
export const collapseKey = (section: SidebarSection, groupId: string) =>
  startsCollapsed(section) ? `${section}:${groupId}` : groupId;

/** The stored keys once `key` is toggled; ids the list does not show stay saved, capped. */
export const toggledCollapse = (stored: ReadonlyArray<string>, key: string) =>
  stored.includes(key)
    ? stored.filter((id) => id !== key)
    : [...stored, key].slice(-MAX_COLLAPSED_GROUPS);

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
  /** On the Snoozed shelf, the wake time all its members share. */
  readonly sharedWakeAt: string | null;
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
        /** The group's icon color, which the group tint draws behind the row. */
        readonly tint: ProjectIconColor | null;
        /** Its heading shows the wake time, so the row does not. */
        readonly sharedWake: boolean;
      } | null;
    };

/** apps/web's groupIconColor: the color behind a group; an emoji or no icon has none. */
export const groupIconColor = (icon: ProjectIconOverride | undefined): ProjectIconColor | null =>
  icon !== undefined && icon.kind !== "emoji" ? icon.color : null;

/**
 * Each group's icon, from the first loaded member that has one: a member that joined from an
 * older client may lack it, and a closed section still holds the icon its heading shows.
 */
export function groupIconsOf(
  threads: ReadonlyArray<SidebarThread>,
): ReadonlyMap<string, ProjectIconOverride> {
  const icons = new Map<string, ProjectIconOverride>();
  for (const thread of threads) {
    const group = thread.group;
    if (group?.icon !== undefined && !icons.has(group.id)) icons.set(group.id, group.icon);
  }
  return icons;
}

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
  groupIcons: ReadonlyMap<string, ProjectIconOverride> = groupIconsOf(loaded),
): ReadonlyArray<SectionEntry> {
  const groups = threadGroups(threads);
  if (groups.size === 0) {
    return threads.map((thread) => ({ _tag: "thread", thread, outline: null }));
  }
  const loadedGroups = loaded === threads ? null : threadGroups(loaded);
  const entries: Array<SectionEntry> = [];
  const headed = new Set<string>();
  for (const thread of threads) {
    const group = thread.group;
    const members = group === undefined ? undefined : groups.get(group.id);
    if (group === undefined || members === undefined) {
      entries.push({ _tag: "thread", thread, outline: null });
      continue;
    }
    const isCollapsed =
      collapsed.includes(collapseKey(section, group.id)) !== startsCollapsed(section);
    const active = members.some((member) => sameThreadRef(member.ref, selected));
    const wake = members[0]?.snoozedUntil ?? null;
    const sharedWakeAt =
      section === "snoozed" && members.every((member) => member.snoozedUntil === wake)
        ? wake
        : null;
    const icon = groupIcons.get(group.id);
    if (!headed.has(group.id)) {
      headed.add(group.id);
      const headingGroup = members[0]?.group ?? group;
      entries.push({
        _tag: "heading",
        id: `group:${section}:${group.id}`,
        section,
        group: icon === undefined ? headingGroup : { ...headingGroup, icon },
        members,
        collapsed: isCollapsed,
        active,
        partial: (loadedGroups?.get(group.id)?.length ?? 0) > members.length,
        sharedWakeAt,
      });
    }
    if (isCollapsed && !sameThreadRef(thread.ref, selected)) continue;
    entries.push({
      _tag: "thread",
      thread,
      outline: {
        last: isCollapsed || members.at(-1) === thread,
        active,
        tint: groupIconColor(icon),
        sharedWake: sharedWakeAt !== null,
      },
    });
  }
  return entries;
}

/** The rows a section shows, by `threadKey`, for keyboard order once groups collapse. */
export const shownThreadKeys = (entries: ReadonlyArray<SectionEntry>) =>
  entries.flatMap((entry) => (entry._tag === "thread" ? [threadKey(entry.thread.ref)] : []));
