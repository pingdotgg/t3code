import { resolveSidebarRowLayout, type SidebarRowLayout } from "../threadRowLayout.ts";
import {
  threadGroupIconOf,
  type EnvironmentId,
  type ProjectIconColor,
  type ProjectId,
  type ThreadGroup,
  type ThreadGroupIcon,
} from "@t3tools/contracts";
import { foldSearchText } from "@t3tools/shared/path";
import {
  legacyThreadPullRequestKey,
  resolveThreadCurrentPullRequestLink,
  threadPullRequestKeyOf,
  visibleThreadPullRequests,
} from "../threadPullRequests.ts";
import type { EnvironmentProject, EnvironmentThreadShell } from "./models.ts";
import type { ThreadListSection } from "./threadList.ts";

type Grouped = { readonly group?: ThreadGroup | null | undefined };

export function threadGroupIcons(threads: readonly Listed[]) {
  const icons = new Map<string, ThreadGroupIcon>();
  for (const { group, archivedAt } of threads) {
    if (archivedAt !== null || !group) continue;
    const icon = threadGroupIconOf(group);
    if (!icon) continue;
    const existing = icons.get(group.id);
    // When a group spans old and new servers, only new servers can store `iconProject`.
    if (existing === undefined || (existing.kind !== "project" && icon.kind === "project")) {
      icons.set(group.id, icon);
    }
  }
  return icons;
}

type GroupProjectMember = Grouped &
  Pick<EnvironmentThreadShell, "environmentId" | "projectId" | "archivedAt">;

export function threadGroupActiveProjectKeys(
  threads: readonly GroupProjectMember[],
): Map<string, ReadonlySet<string>> {
  const keysByGroup = new Map<string, Set<string>>();
  for (const { group, archivedAt, environmentId, projectId } of threads) {
    if (archivedAt !== null || !group) continue;
    const key = `${environmentId}:${projectId}`;
    const keys = keysByGroup.get(group.id);
    if (keys) keys.add(key);
    else keysByGroup.set(group.id, new Set([key]));
  }
  return keysByGroup;
}

export interface ThreadGroupActiveProject {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly project: EnvironmentProject;
  /** The machine's name when the group's active projects span more than one machine. */
  readonly environmentLabel: string | null;
}

/**
 * Distinct projects that have at least one unarchived thread in `groupId`, resolved against
 * `projects`. Projects from unavailable environments or deleted projects are omitted.
 */
export function threadGroupActiveProjects(input: {
  readonly groupId: string;
  readonly threads: readonly GroupProjectMember[];
  readonly projects: ReadonlyMap<string, EnvironmentProject>;
  readonly environmentLabel?: ((environmentId: EnvironmentId) => string | null) | undefined;
}): ThreadGroupActiveProject[] {
  const seen = new Set<string>();
  const resolved: Array<{
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly project: EnvironmentProject;
  }> = [];
  for (const thread of input.threads) {
    if (thread.archivedAt !== null || thread.group?.id !== input.groupId) continue;
    const key = `${thread.environmentId}:${thread.projectId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const project = input.projects.get(key);
    if (!project) continue;
    resolved.push({
      environmentId: thread.environmentId,
      projectId: thread.projectId,
      project,
    });
  }
  const environments = new Set(resolved.map((entry) => entry.environmentId));
  const multiEnvironment = environments.size > 1;
  return resolved
    .map((entry) => ({
      ...entry,
      environmentLabel: multiEnvironment
        ? (input.environmentLabel?.(entry.environmentId) ?? null)
        : null,
    }))
    .sort(
      (a, b) =>
        a.project.title.localeCompare(b.project.title) ||
        (a.environmentLabel ?? "").localeCompare(b.environmentLabel ?? "") ||
        a.environmentId.localeCompare(b.environmentId) ||
        a.projectId.localeCompare(b.projectId),
    );
}

export interface ThreadGroupIconPresentation {
  readonly project: EnvironmentProject | null;
  readonly color: ProjectIconColor | undefined;
}

/**
 * Resolves a group icon's live project (if `kind: "project"`) and tint color in one pass.
 * Returns `{ project: null, color: undefined }` when a referenced project is no longer active in
 * the group or its environment is unavailable.
 */
export function resolveThreadGroupIconPresentation(input: {
  readonly icon: ThreadGroupIcon | undefined;
  readonly activeProjectKeys?: ReadonlySet<string> | undefined;
  readonly projects?: ReadonlyMap<string, EnvironmentProject> | undefined;
}): ThreadGroupIconPresentation {
  const { icon } = input;
  if (icon === undefined || icon.kind === "emoji") return { project: null, color: undefined };
  if (icon.kind === "project") {
    const key = `${icon.environmentId}:${icon.projectId}`;
    if (input.activeProjectKeys !== undefined && !input.activeProjectKeys.has(key)) {
      return { project: null, color: undefined };
    }
    const project = input.projects?.get(key) ?? null;
    const projectIcon = project?.projectIcon;
    return {
      project,
      color: projectIcon && projectIcon.kind !== "emoji" ? projectIcon.color : undefined,
    };
  }
  return { project: null, color: icon.color };
}

/**
 * Resolves a group's live project icon target, returning null when the icon is not a project
 * reference, the project is no longer active in the group, or its environment is unavailable.
 */
export function resolveThreadGroupProject(input: {
  readonly icon: ThreadGroupIcon | undefined;
  readonly activeProjectKeys?: ReadonlySet<string> | undefined;
  readonly projects?: ReadonlyMap<string, EnvironmentProject> | undefined;
}): EnvironmentProject | null {
  return resolveThreadGroupIconPresentation(input).project;
}

/**
 * The tint color for a group icon. A project icon inherits its explicit lucide/monogram color;
 * favicons, emojis, and unresolved/inactive project icons produce no tint.
 */
export function resolveThreadGroupIconColor(input: {
  readonly icon: ThreadGroupIcon | undefined;
  readonly activeProjectKeys?: ReadonlySet<string> | undefined;
  readonly projects?: ReadonlyMap<string, EnvironmentProject> | undefined;
}): ProjectIconColor | undefined {
  return resolveThreadGroupIconPresentation(input).color;
}

export function threadGroups<T extends Grouped>(threads: readonly T[]) {
  const groups = new Map<string, T[]>();
  for (const thread of threads) {
    if (!thread.group) continue;
    const members = groups.get(thread.group.id);
    if (members) members.push(thread);
    else groups.set(thread.group.id, [thread]);
  }
  return groups;
}

// Each block takes its highest member's position in the shelf order. With `groupsFirst`, the
// blocks keep that order but list before every ungrouped thread. Pinned keeps the order of its
// pins, and Settled the order it pages in, so neither asks for it.
export function adjacentGroupMembers<T extends Grouped>(
  threads: readonly T[],
  groupsFirst = false,
): readonly T[] {
  const groups = threadGroups(threads);
  if (groups.size === 0) return threads;
  if (groupsFirst)
    return [...groups.values()].flat().concat(threads.filter((thread) => !thread.group));
  const result: T[] = [];
  for (const thread of threads) {
    if (!thread.group) result.push(thread);
    else {
      const members = groups.get(thread.group.id);
      if (members) result.push(...members);
      groups.delete(thread.group.id);
    }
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

/** Every unarchived pinned thread, by group. */
export function pinnedThreadsByGroup<T extends Pinnable>(threads: readonly T[]) {
  return threadGroups(
    threads.filter((thread) => thread.archivedAt === null && thread.pinnedAt != null),
  );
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
  readonly color: ProjectIconColor | undefined;
}

export function groupRowsEqual(a: ThreadGroupRow | undefined, b: ThreadGroupRow | undefined) {
  return (
    a === b ||
    (a?.heading === b?.heading && a?.differences === b?.differences && a?.color === b?.color)
  );
}

// Native virtual lists render a heading with the first row so that shelf offsets
// and swipe targets still refer to individual threads. `loaded` is every loaded thread of the
// shelf when `threads` is one page of it: a group with members below the page counts as "3+".
export function threadGroupRows(
  threads: readonly EnvironmentThreadShell[],
  icons: ReturnType<typeof threadGroupIcons>,
  loaded: readonly EnvironmentThreadShell[] = threads,
  projects?: ReadonlyMap<string, EnvironmentProject>,
  activeProjectKeysByGroup?: ReadonlyMap<string, ReadonlySet<string>>,
) {
  const rows = new Map<EnvironmentThreadShell, ThreadGroupRow>();
  const loadedGroups = loaded === threads ? null : threadGroups(loaded);
  for (const [id, members] of threadGroups(threads)) {
    const icon = icons.get(id);
    const color = resolveThreadGroupIconColor({
      icon,
      activeProjectKeys: activeProjectKeysByGroup?.get(id),
      projects,
    });
    const differences = groupDifferences(members, (t) => `${t.environmentId}:${t.projectId}`);
    const more = (loadedGroups?.get(id)?.length ?? 0) > members.length ? "+" : "";
    for (const thread of members) {
      rows.set(thread, {
        heading:
          thread === members[0] ? `${thread.group!.name}  ·  ${members.length}${more}` : null,
        differences,
        color,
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

type Listed = Grouped & {
  readonly archivedAt: string | null;
  readonly settledOverride: "settled" | "active" | null;
};

/**
 * The groups a thread can join: one per id among the unarchived `threads`, by name. A group
 * whose members have all settled is left out; reopen it to add threads again.
 */
function listedThreadGroups(threads: readonly Listed[]): ThreadGroup[] {
  // A member on an older client/server may lack the icon or `iconProject`.
  return [...threadGroups(threads.filter((thread) => thread.archivedAt === null)).values()]
    .filter((members) => members.some((thread) => thread.settledOverride !== "settled"))
    .map(
      (members) =>
        (
          members.find((thread) => thread.group?.iconProject !== undefined) ??
          members.find((thread) => threadGroupIconOf(thread.group) !== undefined) ??
          members[0]!
        ).group!,
    )
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * `listedThreadGroups` that returns the previous array while the groups and their names stay
 * the same, so list rows that take it re-render only when a group changes.
 */
export function createListedThreadGroupsCache() {
  let previous: ThreadGroup[] = [];
  let previousKey = "";
  return (threads: readonly Listed[]) => {
    const groups = listedThreadGroups(threads);
    const key = groups
      .map(
        (group) =>
          `${group.id}\u0000${group.name}\u0000${JSON.stringify(threadGroupIconOf(group) ?? null)}`,
      )
      .join("\n");
    if (key !== previousKey) {
      previous = groups;
      previousKey = key;
    }
    return previous;
  };
}

/** A rename or ungroup covers every member, including threads a filter hides. */
export function threadGroupEditTargets<T extends Listed>(
  threads: readonly T[],
  groupId: string,
): T[] {
  return threads.filter((thread) => thread.group?.id === groupId && thread.archivedAt === null);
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

/** Groups with their names prepared for `threadGroupSearch`, so typing does not fold them again. */
export function searchableThreadGroups(groups: readonly ThreadGroup[]) {
  return groups.map((group) => {
    const lowercaseName = group.name.toLowerCase();
    const foldedName = foldSearchText(group.name);
    // Null when folding changes nothing, so most names need only one search.
    return { group, lowercaseName, foldedName: foldedName === lowercaseName ? null : foldedName };
  });
}

/** Whether a group's name contains `query`, as typed or without Latin accents, ignoring case. */
export function threadGroupSearch(query: string) {
  const lowercaseQuery = query.toLowerCase();
  const foldedQuery = foldSearchText(query);
  return ({
    lowercaseName,
    foldedName,
  }: ReturnType<typeof searchableThreadGroups>[number]): boolean =>
    foldedName === null
      ? lowercaseName.includes(foldedQuery)
      : // Folding composes か + U+3099 into が, which alone would hide it from か.
        lowercaseName.includes(lowercaseQuery) || foldedName.includes(foldedQuery);
}
