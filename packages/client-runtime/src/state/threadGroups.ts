import { resolveSidebarRowLayout, type SidebarRowLayout } from "../threadRowLayout.ts";
import type { ThreadGroup } from "@t3tools/contracts";
import {
  legacyThreadPullRequestKey,
  resolveThreadCurrentPullRequestLink,
  threadPullRequestKeyOf,
} from "../threadPullRequests.ts";
import { hasUnseenRunFailure } from "./threadSettled.ts";
import type { EnvironmentThreadShell } from "./models.ts";

type Grouped = { readonly group?: ThreadGroup | null | undefined };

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

const ungrouped = new WeakMap<EnvironmentThreadShell, EnvironmentThreadShell>();

/**
 * The same threads with no group labels, for a device that has thread groups off. A copy is
 * kept for each thread, so rows keep their identity between renders.
 */
export function withoutThreadGroups(threads: readonly EnvironmentThreadShell[]) {
  if (!threads.some((thread) => thread.group)) return threads;
  return threads.map((thread) => {
    if (!thread.group) return thread;
    let copy = ungrouped.get(thread);
    if (!copy) ungrouped.set(thread, (copy = { ...thread, group: null }));
    return copy;
  });
}

// Each block takes its highest member's position in the normal shelf order.
export function adjacentGroupMembers<T extends Grouped>(threads: readonly T[]): readonly T[] {
  const groups = threadGroups(threads);
  if (groups.size === 0) return threads;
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

type InboxMember = Grouped &
  Pick<
    EnvironmentThreadShell,
    | "hasActionableProposedPlan"
    | "hasPendingApprovals"
    | "hasPendingUserInput"
    | "interactionMode"
    | "latestRun"
    | "pendingSubagentRequest"
    | "runtime"
  > & {
    readonly pendingGuestMessageCount?: number | undefined;
    readonly lastVisitedAt?: string | null | undefined;
  };

function needsAttention(thread: InboxMember) {
  return (
    thread.hasPendingApprovals ||
    thread.hasPendingUserInput ||
    thread.pendingSubagentRequest != null ||
    (thread.pendingGuestMessageCount ?? 0) > 0 ||
    hasUnseenRunFailure(thread) ||
    // A usage limit, or a failure with no failed run to date it, stays until the user acts.
    (thread.runtime?.status === "failed" &&
      (thread.runtime.lastErrorClass === "usage_limit" || thread.latestRun?.status !== "failed")) ||
    (thread.interactionMode === "plan" && thread.hasActionableProposedPlan)
  );
}

// Moves each group to one inbox shelf. A pinned member keeps the whole group in Pinned. Otherwise
// a working member hides the group in Working until a member needs attention. Snoozed and settled
// members are not passed in: those decisions stay per thread.
export function placeInboxGroups<T extends InboxMember>(pinned: T[], active: T[], working: T[]) {
  const pinnedGroups = new Set<string>();
  for (const thread of pinned) if (thread.group) pinnedGroups.add(thread.group.id);
  const workingGroups = new Set<string>();
  for (const thread of working) {
    if (thread.group && !pinnedGroups.has(thread.group.id)) workingGroups.add(thread.group.id);
  }
  if (pinnedGroups.size === 0 && workingGroups.size === 0) return;
  for (const thread of active) {
    if (thread.group && needsAttention(thread)) workingGroups.delete(thread.group.id);
  }
  const shelves = [pinned, active, working];
  for (const [index, threads] of shelves.map((shelf) => shelf.splice(0)).entries()) {
    for (const thread of threads) {
      const id = thread.group?.id;
      const shelf =
        id === undefined
          ? shelves[index]!
          : pinnedGroups.has(id)
            ? pinned
            : workingGroups.has(id)
              ? working
              : active;
      shelf.push(thread);
    }
  }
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
  // Every link counts: a row with a second pull request shows a badge its sibling does not.
  if (resolveThreadCurrentPullRequestLink(thread.pullRequests)) {
    return (thread.pullRequests ?? []).map(threadPullRequestKeyOf).sort().join("\n");
  }
  const legacy = thread.linkedPullRequest ?? thread.branchPullRequest;
  return legacy ? threadPullRequestKeyOf(legacyThreadPullRequestKey(legacy)) : null;
}

/** The traits that differ between the members of a group. Rows show only these. */
export interface GroupDifferences {
  readonly environment: boolean;
  readonly model: boolean;
  readonly pullRequest: boolean;
  readonly project: boolean;
  /** Two or more traits differ, so they take a line under the title. */
  readonly multiline: boolean;
  readonly layout: SidebarRowLayout;
}

// One shared object for each combination, so a row re-renders only when its traits change.
const DIFFERENCES: readonly GroupDifferences[] = Array.from({ length: 16 }, (_, mask) => {
  const [environment, model, pullRequest, project] = [1, 2, 4, 8].map((bit) => (mask & bit) !== 0);
  const multiline = Number(environment) + Number(model) + Number(pullRequest) > 1;
  const top = [
    ...(project ? ["projectIcon"] : []),
    "title",
    ...(pullRequest ? ["pullRequest"] : []),
  ];
  const detail = [...(environment ? ["environment:wide"] : []), ...(model ? ["agents"] : [])];
  return {
    environment: environment!,
    model: model!,
    pullRequest: pullRequest!,
    project: project!,
    multiline,
    // An item takes its first place, so a trait placed above is not hidden.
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

export function groupDifferences<T extends GroupMember>(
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
}

export function groupRowsEqual(a: ThreadGroupRow | undefined, b: ThreadGroupRow | undefined) {
  return a === b || (a?.heading === b?.heading && a?.differences === b?.differences);
}

// Native virtual lists render a heading with the first row so that shelf offsets
// and swipe targets still refer to individual threads.
export function threadGroupRows(threads: readonly EnvironmentThreadShell[]) {
  const rows = new Map<EnvironmentThreadShell, ThreadGroupRow>();
  for (const members of threadGroups(threads).values()) {
    const differences = groupDifferences(members, (t) => `${t.environmentId}:${t.projectId}`);
    for (const thread of members) {
      rows.set(thread, {
        heading: thread === members[0] ? `${thread.group!.name}  ·  ${members.length}` : null,
        differences,
      });
    }
  }
  return rows;
}
