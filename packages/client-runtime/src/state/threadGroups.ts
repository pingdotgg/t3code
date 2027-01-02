import { resolveSidebarRowLayout, type SidebarRowLayout } from "../threadRowLayout.ts";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import {
  normalizeThreadGroup,
  sameThreadGroup,
  threadGroupContainsId,
  threadGroupHasCycle,
  threadGroupPath,
  threadGroupRefOf,
  type ThreadGroup,
  type ThreadGroupRef,
} from "@t3tools/contracts/orchestrationV2";
import { foldSearchText } from "@t3tools/shared/path";
import {
  legacyThreadPullRequestKey,
  resolveThreadCurrentPullRequestLink,
  threadPullRequestKeyOf,
  visibleThreadPullRequests,
} from "../threadPullRequests.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import type { ThreadListSection } from "./threadList.ts";

type Grouped = { readonly group?: ThreadGroup | null | undefined };
type Archivable = Grouped & { readonly archivedAt: string | null };

export interface CanonicalThreadGroup {
  readonly group: ThreadGroup;
  readonly id: string;
  readonly name: string;
  readonly icon: ThreadGroup["icon"] | undefined;
  readonly parentId: string | null;
  readonly parents: readonly ThreadGroupRef[];
  readonly depth: number;
  readonly childIds: readonly string[];
  readonly breadcrumb: string;
}

export function threadGroupBreadcrumb(group: ThreadGroup): string {
  return threadGroupPath(group)
    .map((ref) => ref.name)
    .join(" / ");
}

export function canonicalThreadGroupForest(
  threads: readonly Grouped[],
): ReadonlyMap<string, CanonicalThreadGroup> {
  interface RawNode {
    id: string;
    name: string;
    icon: ThreadGroup["icon"] | undefined;
    parentId: string | null;
    fromDirect: boolean;
    iconFromDirect: boolean;
  }

  const nodes = new Map<string, RawNode>();
  for (const thread of threads) {
    if (!thread.group) continue;
    const rawPath = threadGroupPath(thread.group);
    const seenInPath = new Set<string>();
    const cleanPath: ThreadGroupRef[] = [];
    for (const ref of rawPath) {
      if (seenInPath.has(ref.id)) {
        const existing = cleanPath.find((entry) => entry.id === ref.id);
        if (existing && existing.icon === undefined && ref.icon !== undefined) {
          cleanPath[cleanPath.indexOf(existing)] = ref;
        }
        continue;
      }
      seenInPath.add(ref.id);
      cleanPath.push(ref);
    }
    for (let index = 0; index < cleanPath.length; index += 1) {
      const ref = cleanPath[index]!;
      const isDirect = index === cleanPath.length - 1;
      const parentId = index > 0 ? cleanPath[index - 1]!.id : null;
      const existing = nodes.get(ref.id);
      if (!existing) {
        nodes.set(ref.id, {
          id: ref.id,
          name: ref.name,
          icon: ref.icon,
          parentId,
          fromDirect: isDirect,
          iconFromDirect: isDirect && ref.icon !== undefined,
        });
        continue;
      }
      if (isDirect && !existing.fromDirect) {
        existing.name = ref.name;
        existing.parentId = parentId;
        existing.fromDirect = true;
      }
      if (ref.icon !== undefined) {
        if (isDirect && !existing.iconFromDirect) {
          existing.icon = ref.icon;
          existing.iconFromDirect = true;
        } else if (existing.icon === undefined) {
          existing.icon = ref.icon;
        }
      }
    }
  }

  if (nodes.size === 0) return new Map();

  // Break any cross-thread parent cycles before building ancestor paths and child lists.
  const effectiveParent = new Map<string, string | null>();
  const reaches = (start: string, target: string): boolean => {
    let cursor: string | null | undefined = start;
    const visited = new Set<string>();
    while (cursor != null && !visited.has(cursor)) {
      if (cursor === target) return true;
      visited.add(cursor);
      cursor = effectiveParent.get(cursor);
    }
    return false;
  };
  for (const [id, node] of nodes) {
    const candidate = node.parentId;
    const valid =
      candidate !== null && candidate !== id && nodes.has(candidate) && !reaches(candidate, id);
    effectiveParent.set(id, valid ? candidate : null);
  }

  const childrenByParent = new Map<string, string[]>();
  for (const [id, parentId] of effectiveParent) {
    if (parentId === null) continue;
    const children = childrenByParent.get(parentId);
    if (children) children.push(id);
    else childrenByParent.set(parentId, [id]);
  }

  const forest = new Map<string, CanonicalThreadGroup>();
  for (const [id, node] of nodes) {
    const ancestorIds: string[] = [];
    const visited = new Set<string>([id]);
    let cursor = effectiveParent.get(id) ?? null;
    while (cursor !== null && !visited.has(cursor)) {
      visited.add(cursor);
      ancestorIds.push(cursor);
      cursor = effectiveParent.get(cursor) ?? null;
    }
    ancestorIds.reverse();
    const parents: ThreadGroupRef[] = ancestorIds.map((ancestorId) => {
      const ancestor = nodes.get(ancestorId)!;
      return threadGroupRefOf({
        id: ancestor.id,
        name: ancestor.name,
        ...(ancestor.icon !== undefined ? { icon: ancestor.icon } : {}),
      });
    });
    const group = normalizeThreadGroup({
      id: node.id,
      name: node.name,
      ...(node.icon !== undefined ? { icon: node.icon } : {}),
      ...(parents.length > 0 ? { parents } : {}),
    });
    forest.set(id, {
      group,
      id: node.id,
      name: node.name,
      icon: node.icon,
      parentId: parents.at(-1)?.id ?? null,
      parents,
      depth: parents.length,
      childIds: childrenByParent.get(id) ?? [],
      breadcrumb: threadGroupBreadcrumb(group),
    });
  }

  return forest;
}

export function threadGroupAllMembers<T extends Grouped>(
  threads: readonly T[],
  groupId: string,
): T[] {
  const forest = canonicalThreadGroupForest(threads);
  return threads.filter((thread) => {
    if (!thread.group) return false;
    const canonical = forest.get(thread.group.id)?.group ?? thread.group;
    return threadGroupContainsId(canonical, groupId);
  });
}

export function canReparentThreadGroup(
  forest: ReadonlyMap<string, CanonicalThreadGroup>,
  groupId: string,
  targetParentId: string | null,
): boolean {
  if (targetParentId === null) return true;
  if (targetParentId === groupId) return false;
  const visited = new Set<string>();
  let cursor: string | null = targetParentId;
  while (cursor !== null && !visited.has(cursor)) {
    if (cursor === groupId) return false;
    visited.add(cursor);
    const node = forest.get(cursor);
    if (!node) break;
    if (node.parents.some((parent) => parent.id === groupId)) return false;
    cursor = node.parentId;
  }
  return true;
}

export function buildNewSubgroup(
  parent: ThreadGroup,
  child: {
    readonly id: string;
    readonly name: string;
    readonly icon?: ThreadGroup["icon"];
  },
): ThreadGroup {
  return normalizeThreadGroup({
    id: child.id,
    name: child.name,
    ...(child.icon !== undefined ? { icon: child.icon } : {}),
    parents: threadGroupPath(parent),
  });
}

export function buildThreadGroupEditChanges<T extends Archivable>(
  threads: readonly T[],
  groupId: string,
  next: {
    readonly name: string;
    readonly icon: ThreadGroup["icon"] | undefined;
    readonly parentGroup?: ThreadGroup | null | undefined;
  },
  options?: {
    readonly includeArchived?: boolean;
  },
): Array<{ readonly thread: T; readonly group: ThreadGroup }> {
  const liveThreads = threads.filter((thread) => thread.archivedAt === null);
  let nextParents: readonly ThreadGroupRef[] | undefined;
  if (next.parentGroup !== undefined) {
    if (next.parentGroup === null) {
      nextParents = [];
    } else {
      const forest = canonicalThreadGroupForest(liveThreads);
      const resolvedParent = forest.get(next.parentGroup.id)?.group;
      if (
        !resolvedParent ||
        threadGroupHasCycle(resolvedParent) ||
        threadGroupContainsId(resolvedParent, groupId) ||
        !canReparentThreadGroup(forest, groupId, resolvedParent.id)
      ) {
        return [];
      }
      nextParents = threadGroupPath(resolvedParent);
    }
  }

  const updatedRef = threadGroupRefOf({
    id: groupId,
    name: next.name,
    ...(next.icon !== undefined ? { icon: next.icon } : {}),
  });

  const targetThreads = options?.includeArchived ? threads : liveThreads;
  const changes: Array<{ readonly thread: T; readonly group: ThreadGroup }> = [];
  for (const thread of targetThreads) {
    const live = thread.group;
    if (!live || !threadGroupContainsId(live, groupId)) continue;
    let nextGroup: ThreadGroup;
    if (live.id === groupId) {
      const parents = nextParents !== undefined ? nextParents : (live.parents ?? []);
      nextGroup = normalizeThreadGroup({
        id: live.id,
        name: next.name,
        ...(next.icon !== undefined ? { icon: next.icon } : {}),
        ...(parents.length > 0 ? { parents } : {}),
      });
    } else {
      const liveParents = live.parents ?? [];
      const index = liveParents.findIndex((parent) => parent.id === groupId);
      if (index < 0) continue;
      const prefix = nextParents !== undefined ? nextParents : liveParents.slice(0, index);
      const suffix = liveParents.slice(index + 1);
      nextGroup = normalizeThreadGroup({
        ...live,
        parents: [...prefix, updatedRef, ...suffix],
      });
    }
    if (threadGroupHasCycle(nextGroup) || sameThreadGroup(live, nextGroup)) continue;
    changes.push({ thread, group: nextGroup });
  }
  return changes;
}

export function buildThreadGroupDissolveChanges<T extends Archivable>(
  threads: readonly T[],
  groupId: string,
  options?: {
    readonly includeArchived?: boolean;
  },
): Array<{ readonly thread: T; readonly group: ThreadGroup | null }> {
  const liveThreads = threads.filter((thread) => thread.archivedAt === null);
  const canonicalNode = canonicalThreadGroupForest(liveThreads).get(groupId);
  const canonicalPromotedParent: ThreadGroup | null | undefined =
    canonicalNode !== undefined
      ? canonicalNode.parents.length > 0
        ? normalizeThreadGroup({
            ...canonicalNode.parents.at(-1)!,
            parents: canonicalNode.parents.slice(0, -1),
          })
        : null
      : undefined;
  const changes: Array<{ readonly thread: T; readonly group: ThreadGroup | null }> = [];
  for (const thread of threads) {
    if (
      (!options?.includeArchived && thread.archivedAt !== null) ||
      !thread.group ||
      !threadGroupContainsId(thread.group, groupId)
    ) {
      continue;
    }
    const live = thread.group;
    if (live.id === groupId) {
      if (canonicalPromotedParent !== undefined) {
        changes.push({ thread, group: canonicalPromotedParent });
        continue;
      }
      const parents = live.parents ?? [];
      if (parents.length > 0) {
        const parent = parents.at(-1)!;
        changes.push({
          thread,
          group: normalizeThreadGroup({ ...parent, parents: parents.slice(0, -1) }),
        });
      } else {
        changes.push({ thread, group: null });
      }
      continue;
    }
    const liveParents = live.parents ?? [];
    const nextParents = liveParents.filter((parent) => parent.id !== groupId);
    changes.push({
      thread,
      group: normalizeThreadGroup({
        id: live.id,
        name: live.name,
        ...(live.icon !== undefined ? { icon: live.icon } : {}),
        ...(nextParents.length > 0 ? { parents: nextParents } : {}),
      }),
    });
  }
  return changes;
}

export function threadGroupIcons(threads: readonly Archivable[]) {
  const icons = new Map<string, NonNullable<ThreadGroup["icon"]>>();
  for (const { group, archivedAt } of threads) {
    if (archivedAt === null && group?.icon && !icons.has(group.id)) icons.set(group.id, group.icon);
  }
  for (const { group, archivedAt } of threads) {
    if (archivedAt !== null || !group?.parents) continue;
    for (const parent of group.parents) {
      if (parent.icon && !icons.has(parent.id)) icons.set(parent.id, parent.icon);
    }
  }
  return icons;
}

function threadGroups<T extends Grouped>(threads: readonly T[]) {
  const groups = new Map<string, T[]>();
  for (const thread of threads) {
    if (!thread.group) continue;
    const members = groups.get(thread.group.id);
    if (members) members.push(thread);
    else groups.set(thread.group.id, [thread]);
  }
  return groups;
}

// Each root group and nested subtree takes its highest member's position in shelf order. With
// `groupsFirst`, root subtrees keep that order but list before every ungrouped thread. Pinned
// keeps the order of its pins, and Settled the order it pages in, so neither asks for it.
export function adjacentGroupMembers<T extends Grouped>(
  threads: readonly T[],
  groupsFirst = false,
): readonly T[] {
  const forest = canonicalThreadGroupForest(threads);
  if (forest.size === 0) return threads;

  type DirectItem = { readonly kind: "thread"; readonly thread: T; readonly rank: number };
  type GroupItem = { readonly kind: "group"; readonly id: string; readonly rank: number };

  const ungrouped: DirectItem[] = [];
  const directItems = new Map<string, DirectItem[]>();
  const childGroups = new Map<string, Set<string>>();
  const minRank = new Map<string, number>();
  const rootGroups = new Set<string>();

  for (let rank = 0; rank < threads.length; rank += 1) {
    const thread = threads[rank]!;
    if (!thread.group) {
      ungrouped.push({ kind: "thread", thread, rank });
      continue;
    }
    const node = forest.get(thread.group.id);
    if (!node) {
      ungrouped.push({ kind: "thread", thread, rank });
      continue;
    }
    const list = directItems.get(node.id);
    const item: DirectItem = { kind: "thread", thread, rank };
    if (list) list.push(item);
    else directItems.set(node.id, [item]);

    const chain = [...node.parents.map((parent) => parent.id), node.id];
    for (let index = 0; index < chain.length; index += 1) {
      const id = chain[index]!;
      if (!minRank.has(id)) minRank.set(id, rank);
      if (index === 0) {
        rootGroups.add(id);
      } else {
        const parentId = chain[index - 1]!;
        let children = childGroups.get(parentId);
        if (!children) {
          children = new Set();
          childGroups.set(parentId, children);
        }
        children.add(id);
      }
    }
  }

  const result: T[] = [];
  const emitted = new Set<string>();
  const emitGroup = (groupId: string) => {
    if (emitted.has(groupId)) return;
    emitted.add(groupId);
    const entries: Array<DirectItem | GroupItem> = [...(directItems.get(groupId) ?? [])];
    for (const childId of childGroups.get(groupId) ?? []) {
      entries.push({ kind: "group", id: childId, rank: minRank.get(childId)! });
    }
    entries.sort((left, right) => left.rank - right.rank);
    for (const entry of entries) {
      if (entry.kind === "thread") result.push(entry.thread);
      else emitGroup(entry.id);
    }
  };

  if (groupsFirst) {
    const orderedRoots = [...rootGroups].sort(
      (left, right) => minRank.get(left)! - minRank.get(right)!,
    );
    for (const rootId of orderedRoots) emitGroup(rootId);
    for (const entry of ungrouped) result.push(entry.thread);
    return result;
  }

  const topEntries: Array<DirectItem | GroupItem> = [
    ...ungrouped,
    ...[...rootGroups].map((id): GroupItem => ({ kind: "group", id, rank: minRank.get(id)! })),
  ];
  topEntries.sort((left, right) => left.rank - right.rank);
  for (const entry of topEntries) {
    if (entry.kind === "thread") result.push(entry.thread);
    else emitGroup(entry.id);
  }
  return result;
}

// A pinned member keeps the whole group in Pinned. Snoozed and settled members are not passed in:
// those decisions stay per thread.
export function placePinnedGroups<T extends Grouped>(pinned: T[], active: T[]) {
  const pinnedGroups = new Set<string>();
  for (const thread of pinned) if (thread.group) pinnedGroups.add(thread.group.id);
  if (pinnedGroups.size === 0) return;
  const stay: T[] = [];
  for (const thread of active.splice(0)) {
    (thread.group && pinnedGroups.has(thread.group.id) ? pinned : stay).push(thread);
  }
  active.push(...stay);
}

type Pinnable = Grouped & {
  readonly archivedAt: string | null;
  readonly pinnedAt?: string | null | undefined;
};

const NO_PIN_TARGETS: readonly never[] = [];

/** Pinning promotes snoozed and settled threads, so those group headings do not offer it. */
export function threadGroupPinnable(section: ThreadListSection) {
  return section !== "snoozed" && section !== "settled";
}

/** Every unarchived pinned thread, indexed under every group id in its canonical ancestor path. */
export function pinnedThreadsByGroup<T extends Pinnable>(threads: readonly T[]) {
  const liveThreads = threads.filter((thread) => thread.archivedAt === null);
  const forest = canonicalThreadGroupForest(liveThreads);
  const groups = new Map<string, T[]>();
  for (const thread of liveThreads) {
    if (thread.pinnedAt == null || !thread.group) continue;
    const canonical = forest.get(thread.group.id)?.group ?? thread.group;
    const seen = new Set<string>();
    for (const ref of threadGroupPath(canonical)) {
      if (seen.has(ref.id)) continue;
      seen.add(ref.id);
      const members = groups.get(ref.id);
      if (members) members.push(thread);
      else groups.set(ref.id, [thread]);
    }
  }
  return groups;
}

/**
 * What a group heading's Pin group acts on: the threads under it. Under Pinned it unpins, and also
 * reaches pinned members the list hides (other projects, snoozed, settled), since any of them would
 * bring the group back to Pinned.
 */
export function threadGroupPinTargets<T extends Pinnable>(
  heading: { readonly section: ThreadListSection; readonly groupId: string },
  members: readonly T[],
  pinnedByGroup: ReadonlyMap<string, readonly T[]>,
): readonly T[] {
  return heading.section === "pinned"
    ? (pinnedByGroup.get(heading.groupId) ?? NO_PIN_TARGETS)
    : members;
}

type GroupMember = Pick<
  EnvironmentThreadShell,
  | "environmentId"
  | "projectId"
  | "modelSelection"
  | "pullRequests"
  | "linkedPullRequest"
  | "branchPullRequest"
>;

function pullRequestIdentity(thread: GroupMember) {
  // Every shown link counts: a row with a second pull request shows a badge its sibling does not.
  if (thread.pullRequests && resolveThreadCurrentPullRequestLink(thread.pullRequests)) {
    return visibleThreadPullRequests(thread.pullRequests)
      .map(threadPullRequestKeyOf)
      .sort()
      .join("\n");
  }
  const legacy = thread.linkedPullRequest ?? thread.branchPullRequest;
  return legacy ? threadPullRequestKeyOf(legacyThreadPullRequestKey(legacy)) : null;
}

/** The traits that differ between the members of a group. Mobile rows show only these. */
export interface GroupDifferences {
  readonly environment: boolean;
  readonly model: boolean;
  readonly pullRequest: boolean;
  readonly project: boolean;
  /** Two or more traits differ, so they take a line under the title. */
  readonly multiline: boolean;
  readonly layout: SidebarRowLayout;
}

const DIFFERENCES_WITH_SUBAGENTS = new WeakMap<GroupDifferences, SidebarRowLayout>();

// One shared object for each combination, so a row re-renders only when its traits change.
const DIFFERENCES: readonly GroupDifferences[] = Array.from({ length: 16 }, (_, mask) => {
  const [environment, model, pullRequest, project] = [1, 2, 4, 8].map((bit) => (mask & bit) !== 0);
  const multiline = Number(environment) + Number(model) + Number(pullRequest) > 1;
  const top = [
    ...(project ? ["projectIcon"] : []),
    "title",
    ...(pullRequest ? ["pullRequest"] : []),
  ];
  const layoutFor = (subagents: boolean) => {
    const detail = [
      ...(environment ? ["environment:wide"] : []),
      ...(subagents ? ["subagents"] : []),
      ...(model ? ["agents"] : []),
    ];
    // An item takes its first place, so a trait placed above is not hidden.
    return resolveSidebarRowLayout({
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
    });
  };
  const differences: GroupDifferences = {
    environment: environment!,
    model: model!,
    pullRequest: pullRequest!,
    project: project!,
    multiline,
    layout: layoutFor(false),
  };
  DIFFERENCES_WITH_SUBAGENTS.set(differences, layoutFor(true));
  return differences;
});

export function threadGroupRowLayout(
  differences: GroupDifferences,
  rowLayout: SidebarRowLayout,
): SidebarRowLayout {
  return rowLayout.hidden.some((token) => token.id === "subagents")
    ? differences.layout
    : (DIFFERENCES_WITH_SUBAGENTS.get(differences) ?? differences.layout);
}

function groupDifferences<T extends GroupMember>(
  members: readonly T[],
  projectKey: (thread: T) => string,
): GroupDifferences {
  const first = members[0]!;
  const pullRequest = pullRequestIdentity(first);
  const differs = (same: (thread: T) => boolean) => members.some((thread) => !same(thread));
  return DIFFERENCES[
    (differs((t) => t.environmentId === first.environmentId) ? 1 : 0) |
      (differs(
        (t) =>
          t.modelSelection.model === first.modelSelection.model &&
          t.modelSelection.instanceId === first.modelSelection.instanceId,
      )
        ? 2
        : 0) |
      (differs((t) => pullRequestIdentity(t) === pullRequest) ? 4 : 0) |
      (differs((t) => projectKey(t) === projectKey(first)) ? 8 : 0)
  ]!;
}

export interface ThreadGroupRow {
  /** The group name and member count, on the first row of the group only. */
  readonly heading: string | null;
  readonly differences: GroupDifferences;
  /** Nesting depth of the thread's direct group (0 for top-level, 1+ for nested subgroups). */
  readonly depth: number;
}

export function groupRowsEqual(a: ThreadGroupRow | undefined, b: ThreadGroupRow | undefined) {
  return (
    a === b ||
    (a?.heading === b?.heading && a?.differences === b?.differences && a?.depth === b?.depth)
  );
}

// Native virtual lists render a heading with the first row so that shelf offsets
// and swipe targets still refer to individual threads. `loaded` is every loaded thread of the
// shelf when `threads` is one page of it: a group with members below the page counts as "3+".
export function threadGroupRows(
  threads: readonly EnvironmentThreadShell[],
  loaded: readonly EnvironmentThreadShell[] = threads,
) {
  const rows = new Map<EnvironmentThreadShell, ThreadGroupRow>();
  const loadedGroups = loaded === threads ? null : threadGroups(loaded);
  for (const [id, members] of threadGroups(threads)) {
    const differences = groupDifferences(members, (t) => `${t.environmentId}:${t.projectId}`);
    const more = (loadedGroups?.get(id)?.length ?? 0) > members.length ? "+" : "";
    for (const thread of members) {
      rows.set(thread, {
        heading:
          thread === members[0] ? `${thread.group!.name}  ·  ${members.length}${more}` : null,
        differences,
        depth: thread.group!.parents?.length ?? 0,
      });
    }
  }
  return rows;
}

export function threadGroupPullRequestCount(members: readonly GroupMember[]) {
  // A fork keeps its source's pull requests, so count each one once.
  const keys = new Set<string>();
  for (const thread of members) {
    const visible = visibleThreadPullRequests(thread.pullRequests);
    for (const link of visible) keys.add(threadPullRequestKeyOf(link));
    const legacy = thread.linkedPullRequest ?? thread.branchPullRequest;
    if (visible.length === 0 && legacy) {
      keys.add(threadPullRequestKeyOf(legacyThreadPullRequestKey(legacy)));
    }
  }
  return keys.size;
}

// Snoozed and Settled hold threads set aside, so their groups start collapsed.
const threadGroupStartsCollapsed = (section: ThreadListSection) =>
  section === "snoozed" || section === "settled";

// A saved key is a group toggled away from how its section starts. Pinned and Active cannot
// list the same group together, so sharing the bare group id preserves the state across
// pin/unpin. Parked shelves keep section-scoped keys so toggling there never collapses or
// expands the same group above.
function threadGroupCollapseKey(section: ThreadListSection, groupId: string) {
  return threadGroupStartsCollapsed(section) ? `${section}:${groupId}` : groupId;
}

export function threadGroupCollapsed(
  section: ThreadListSection,
  groupId: string,
  toggled: ReadonlySet<string> | undefined,
) {
  return (
    (toggled?.has(threadGroupCollapseKey(section, groupId)) ?? false) !==
    threadGroupStartsCollapsed(section)
  );
}

const MAX_TOGGLED_THREAD_GROUPS = 200;

/** Flips a group's saved toggle. Ids the list does not show stay saved; the cap bounds storage. */
export function toggleThreadGroupCollapse(
  toggled: readonly string[],
  section: ThreadListSection,
  groupId: string,
): string[] {
  const key = threadGroupCollapseKey(section, groupId);
  return toggled.includes(key)
    ? toggled.filter((id) => id !== key)
    : [...toggled, key].slice(-MAX_TOGGLED_THREAD_GROUPS);
}

type Listed = Archivable & {
  readonly settledOverride: "settled" | "active" | null;
};

/**
 * The groups a thread can join: one per id among the unarchived `threads`, sorted by breadcrumb.
 * Includes parent-only intermediate groups with unsettled descendants; a group whose members and
 * descendants have all settled is left out.
 */
export function listedThreadGroups(threads: readonly Listed[]): ThreadGroup[] {
  const live = threads.filter((thread) => thread.archivedAt === null);
  const forest = canonicalThreadGroupForest(live);
  if (forest.size === 0) return [];
  const activeIds = new Set<string>();
  for (const thread of live) {
    if (thread.settledOverride === "settled" || !thread.group) continue;
    const node = forest.get(thread.group.id);
    if (!node) continue;
    activeIds.add(node.id);
    for (const parent of node.parents) activeIds.add(parent.id);
  }
  const groups: ThreadGroup[] = [];
  for (const id of activeIds) {
    const entry = forest.get(id);
    if (entry) groups.push(entry.group);
  }
  return groups.sort((a, b) => threadGroupBreadcrumb(a).localeCompare(threadGroupBreadcrumb(b)));
}

/**
 * `listedThreadGroups` that returns the previous array while the groups, their names, icons, and
 * ancestor chains stay the same, so list rows that take it re-render only when a group changes.
 */
export function createListedThreadGroupsCache() {
  let previous: ThreadGroup[] = [];
  let previousKey = "";
  return (threads: readonly Listed[]) => {
    const groups = listedThreadGroups(threads);
    const key = groups
      .map((group) =>
        [
          group.id,
          group.name,
          JSON.stringify(group.icon ?? null),
          JSON.stringify(group.parents ?? null),
        ].join("\u0000"),
      )
      .join("\n");
    if (key !== previousKey) {
      previous = groups;
      previousKey = key;
    }
    return previous;
  };
}

/** A rename or ungroup covers every direct and descendant member, including threads a filter hides. */
export function threadGroupEditTargets<T extends Archivable>(
  threads: readonly T[],
  groupId: string,
): T[] {
  return threads.filter(
    (thread) => thread.archivedAt === null && threadGroupContainsId(thread.group, groupId),
  );
}

/** A typed group name the contract accepts, or null when nothing is left. */
export function threadGroupName(raw: string) {
  const name = raw
    .replace(/\p{Cc}/gu, " ")
    .trim()
    .slice(0, 80)
    .replace(/\p{Surrogate}$/u, "")
    .trim();
  return name.length > 0 ? name : null;
}

/** Groups with their names and breadcrumbs prepared for `threadGroupSearch`, so typing does not fold them again. */
export function searchableThreadGroups(groups: readonly ThreadGroup[]) {
  return groups.map((group) => {
    const lowercaseName = group.name.toLowerCase();
    const foldedName = foldSearchText(group.name);
    const breadcrumb = threadGroupBreadcrumb(group);
    const lowercaseBreadcrumb = breadcrumb.toLowerCase();
    const foldedBreadcrumb = foldSearchText(breadcrumb);
    // Null when folding or breadcrumb adds nothing, so flat ASCII names need only one search.
    return {
      group,
      lowercaseName,
      foldedName: foldedName === lowercaseName ? null : foldedName,
      lowercaseBreadcrumb: lowercaseBreadcrumb === lowercaseName ? null : lowercaseBreadcrumb,
      foldedBreadcrumb:
        foldedBreadcrumb === lowercaseBreadcrumb || foldedBreadcrumb === foldedName
          ? null
          : foldedBreadcrumb,
    };
  });
}

/** Whether a group's name or breadcrumb contains `query`, as typed or without Latin accents, ignoring case. */
export function threadGroupSearch(query: string) {
  const lowercaseQuery = query.toLowerCase();
  const foldedQuery = foldSearchText(query);
  const matches = (lowercase: string, folded: string | null) =>
    folded === null
      ? lowercase.includes(foldedQuery)
      : // Folding composes か + U+3099 into が, which alone would hide it from か.
        lowercase.includes(lowercaseQuery) || folded.includes(foldedQuery);
  return ({
    lowercaseName,
    foldedName,
    lowercaseBreadcrumb,
    foldedBreadcrumb,
  }: ReturnType<typeof searchableThreadGroups>[number]): boolean =>
    matches(lowercaseName, foldedName) ||
    (lowercaseBreadcrumb !== null && matches(lowercaseBreadcrumb, foldedBreadcrumb));
}

export interface ThreadGroupDestination {
  readonly projectRef: ScopedProjectRef;
  readonly projectLabel: string;
  /** The machine's name, when the destinations are on more than one machine. */
  readonly environmentLabel: string | null;
}

/**
 * Where "New thread in group" can start a thread: each project and machine that holds a member
 * of the group, in member order. `projectLabel` returns null where a thread cannot start: the
 * project is gone or archived, or its machine is offline, has Thread groups off, or does not
 * let this client start threads.
 */
export function threadGroupDestinations(input: {
  readonly members: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  }>;
  readonly projectLabel: (projectRef: ScopedProjectRef) => string | null;
  readonly environmentLabel: (environmentId: EnvironmentId) => string | null;
}): ThreadGroupDestination[] {
  const seen = new Set<string>();
  const destinations: Array<Omit<ThreadGroupDestination, "environmentLabel">> = [];
  for (const { environmentId, projectId } of input.members) {
    const key = `${environmentId}:${projectId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const projectRef = { environmentId, projectId };
    const projectLabel = input.projectLabel(projectRef);
    if (projectLabel !== null) destinations.push({ projectRef, projectLabel });
  }
  const machines = new Set(destinations.map(({ projectRef }) => projectRef.environmentId));
  return destinations.map((destination) => ({
    ...destination,
    environmentLabel:
      machines.size > 1 ? input.environmentLabel(destination.projectRef.environmentId) : null,
  }));
}

/**
 * The canonical group a new thread joins under the group's current name, icon, and ancestor chain
 * from the forest, else `group` normalized as stored.
 */
export function currentThreadGroup(
  group: ThreadGroup,
  threads: readonly Archivable[],
): ThreadGroup {
  const live = threads.filter((thread) => thread.archivedAt === null);
  const forest = canonicalThreadGroupForest(live);
  const existing = forest.get(group.id)?.group;
  if (existing) return existing;
  const parentRef = group.parents?.at(-1);
  if (parentRef) {
    const liveParent = forest.get(parentRef.id)?.group;
    if (liveParent && !threadGroupContainsId(liveParent, group.id)) {
      return normalizeThreadGroup({
        id: group.id,
        name: group.name,
        ...(group.icon !== undefined ? { icon: group.icon } : {}),
        parents: threadGroupPath(liveParent),
      });
    }
  }
  return normalizeThreadGroup(group);
}

const NO_DESTINATIONS: readonly ThreadGroupDestination[] = [];

/**
 * `threadGroupDestinations` for every group, by group id. A group whose destinations stay the
 * same keeps its previous array, so a heading that takes it re-renders only when they change.
 */
export function createThreadGroupDestinationsCache() {
  let previous = new Map<string, { key: string; destinations: ThreadGroupDestination[] }>();
  return (input: {
    readonly threads: ReadonlyArray<{
      readonly group?: ThreadGroup | null | undefined;
      readonly archivedAt: string | null;
      readonly environmentId: EnvironmentId;
      readonly projectId: ProjectId;
    }>;
    readonly projectLabel: (projectRef: ScopedProjectRef) => string | null;
    readonly environmentLabel: (environmentId: EnvironmentId) => string | null;
  }) => {
    const next = new Map<string, { key: string; destinations: ThreadGroupDestination[] }>();
    const liveThreads = input.threads.filter((thread) => thread.archivedAt === null);
    const forest = canonicalThreadGroupForest(liveThreads);
    const membersByGroup = new Map<
      string,
      Array<{ readonly environmentId: EnvironmentId; readonly projectId: ProjectId }>
    >();
    for (const thread of liveThreads) {
      if (!thread.group) continue;
      const canonical = forest.get(thread.group.id)?.group ?? thread.group;
      const seen = new Set<string>();
      for (const ref of threadGroupPath(canonical)) {
        if (seen.has(ref.id)) continue;
        seen.add(ref.id);
        const members = membersByGroup.get(ref.id);
        if (members) members.push(thread);
        else membersByGroup.set(ref.id, [thread]);
      }
    }
    for (const [groupId, members] of membersByGroup) {
      const destinations = threadGroupDestinations({ ...input, members });
      const key = destinations
        .map(({ projectRef, projectLabel, environmentLabel }) =>
          [projectRef.environmentId, projectRef.projectId, projectLabel, environmentLabel].join(
            "\u0000",
          ),
        )
        .join("\n");
      const prior = previous.get(groupId);
      next.set(groupId, prior?.key === key ? prior : { key, destinations });
    }
    previous = next;
    return (groupId: string) => next.get(groupId)?.destinations ?? NO_DESTINATIONS;
  };
}
