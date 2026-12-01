import type { PullRequestInvolvement, PullRequestListEntry } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import {
  CalendarArrowDown,
  CalendarArrowUp,
  Clock,
  ListChecks,
  Maximize2,
  Minimize2,
  UserLock,
} from "lucide";

import type { PullRequestListSort } from "./pullRequestsRoute.ts";

export { PullRequestListSort } from "./pullRequestsRoute.ts";

export const SORT_OPTIONS = [
  { value: "ready", label: msg("Merge readiness"), icon: ListChecks },
  { value: "blocked", label: msg("Blocked on me"), icon: UserLock },
  { value: "updated", label: msg("Recently updated"), icon: Clock },
  { value: "newest", label: msg("Newest shown"), icon: CalendarArrowDown },
  { value: "oldest", label: msg("Oldest shown"), icon: CalendarArrowUp },
  { value: "largest", label: msg("Largest shown"), icon: Maximize2 },
  { value: "smallest", label: msg("Smallest shown"), icon: Minimize2 },
] as const;

type GroupKey = "authored" | "reviewRequested" | "others";

const time = (iso: string | null | undefined) => {
  if (!iso) return null;
  const value = Date.parse(iso);
  return Number.isNaN(value) ? null : value;
};

const byRecency = (left: PullRequestListEntry, right: PullRequestListEntry) => {
  const l = time(left.updatedAt);
  const r = time(right.updatedAt);
  const measured = Number(l === null) - Number(r === null);
  if (measured !== 0 || l === null || r === null) return measured;
  return r - l;
};

const size = (entry: PullRequestListEntry) => entry.additions + entry.deletions;
const measuredSize = (entry: PullRequestListEntry) => size(entry) > 0;

const byTierThenRecency =
  (tier: (entry: PullRequestListEntry) => number) =>
  (entries: ReadonlyArray<PullRequestListEntry>) =>
    entries.toSorted((left, right) => tier(left) - tier(right) || byRecency(left, right));

const mergeReadiness = (entries: ReadonlyArray<PullRequestListEntry>) => {
  const tier = (entry: PullRequestListEntry) => {
    if (entry.mergeability === "conflicting") return 4;
    if (entry.state !== "open") return 3;
    if (entry.isDraft) return 2;
    if (entry.checksState === "passing" && entry.reviewDecision === "approved") return 0;
    if (entry.checksState === "passing") return 1;
    return 2;
  };
  return entries.toSorted(
    (left, right) =>
      tier(left) - tier(right) ||
      Number(measuredSize(right)) - Number(measuredSize(left)) ||
      size(left) - size(right) ||
      byRecency(left, right),
  );
};

const blockedOnAuthor = byTierThenRecency((entry) => {
  if (entry.state !== "open") return 6;
  if (entry.mergeability === "conflicting") return 0;
  if (entry.reviewDecision === "changes-requested") return 1;
  if (entry.checksState === "failing") return 2;
  if (entry.isDraft) return 3;
  if (entry.checksState === "passing" && entry.reviewDecision === "approved") return 5;
  return 4;
});

const blockedOnReviewer = byTierThenRecency((entry) => (entry.state === "open" ? 0 : 1));

/** apps/web's sortPullRequestGroups: reorders rows within each group, never across them. */
export function sortPullRequestGroups<
  G extends { readonly key: GroupKey; readonly entries: ReadonlyArray<PullRequestListEntry> },
>(
  groups: ReadonlyArray<G>,
  sort: PullRequestListSort,
  searchText: string,
  involvement: PullRequestInvolvement,
): ReadonlyArray<G> {
  const within = (
    rank: (entries: ReadonlyArray<PullRequestListEntry>) => ReadonlyArray<PullRequestListEntry>,
  ) => groups.map((group) => ({ ...group, entries: rank(group.entries) }));
  const searching = searchText.trim().length > 0;
  if (sort === "ready") return searching ? groups : within(mergeReadiness);
  if (sort === "blocked") {
    if (searching) return groups;
    return groups.map((group) => {
      const role =
        group.key === "others" ? involvement : group.key === "authored" ? "authored" : "reviewing";
      if (role === "all") return group;
      return {
        ...group,
        entries: (role === "authored" ? blockedOnAuthor : blockedOnReviewer)(group.entries),
      };
    });
  }
  if (sort === "updated") return groups;
  const stamp = (entry: PullRequestListEntry) =>
    time(entry.updatedAt) ?? time(entry.createdAt) ?? 0;
  return within((entries) =>
    entries.toSorted((left, right) => {
      if (sort === "newest" || sort === "oldest") {
        const l = time(left.createdAt);
        const r = time(right.createdAt);
        const measured = Number(r !== null) - Number(l !== null);
        const dated = (l ?? 0) - (r ?? 0);
        return measured || (sort === "newest" ? -dated : dated) || stamp(right) - stamp(left);
      }
      const measured = Number(measuredSize(right)) - Number(measuredSize(left));
      const sized = size(left) - size(right);
      return measured || (sort === "largest" ? -sized : sized) || stamp(right) - stamp(left);
    }),
  );
}
