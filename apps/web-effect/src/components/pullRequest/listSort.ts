import type { PullRequestInvolvement, PullRequestListEntry } from "@t3tools/contracts/pullRequest";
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

// Parsed update times, newest first; an unreadable time sorts last.
const byRecency = (l: number | null, r: number | null) => {
  const measured = Number(l === null) - Number(r === null);
  if (measured !== 0 || l === null || r === null) return measured;
  return r - l;
};

const size = (entry: PullRequestListEntry) => entry.additions + entry.deletions;
const measuredSize = (entry: PullRequestListEntry) => size(entry) > 0;

/** Sorts by keys read once per row rather than once per comparison. */
const sortByKeys = <K>(
  entries: ReadonlyArray<PullRequestListEntry>,
  keysOf: (entry: PullRequestListEntry) => K,
  compare: (left: K, right: K) => number,
) =>
  entries
    .map((entry) => ({ entry, keys: keysOf(entry) }))
    .sort((left, right) => compare(left.keys, right.keys))
    .map(({ entry }) => entry);

const byTierThenRecency =
  (tier: (entry: PullRequestListEntry) => number) =>
  (entries: ReadonlyArray<PullRequestListEntry>) =>
    sortByKeys(
      entries,
      (entry) => ({ tier: tier(entry), updated: time(entry.updatedAt) }),
      (left, right) => left.tier - right.tier || byRecency(left.updated, right.updated),
    );

const mergeReadiness = (entries: ReadonlyArray<PullRequestListEntry>) => {
  const tier = (entry: PullRequestListEntry) => {
    if (entry.mergeability === "conflicting") return 4;
    if (entry.state !== "open") return 3;
    if (entry.isDraft) return 2;
    if (entry.checksState === "passing" && entry.reviewDecision === "approved") return 0;
    if (entry.checksState === "passing") return 1;
    return 2;
  };
  return sortByKeys(
    entries,
    (entry) => ({
      tier: tier(entry),
      measured: Number(measuredSize(entry)),
      size: size(entry),
      updated: time(entry.updatedAt),
    }),
    (left, right) =>
      left.tier - right.tier ||
      right.measured - left.measured ||
      left.size - right.size ||
      byRecency(left.updated, right.updated),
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
  // Both modes rank by whether a row has a value, then the value; missing values go last.
  const byDate = sort === "newest" || sort === "oldest";
  const direction = sort === "newest" || sort === "largest" ? -1 : 1;
  return within((entries) =>
    sortByKeys(
      entries,
      (entry) => {
        const stamp = time(entry.updatedAt) ?? time(entry.createdAt) ?? 0;
        if (!byDate) return { known: Number(measuredSize(entry)), value: size(entry), stamp };
        const created = time(entry.createdAt);
        return { known: Number(created !== null), value: created ?? 0, stamp };
      },
      (left, right) =>
        right.known - left.known ||
        direction * (left.value - right.value) ||
        right.stamp - left.stamp,
    ),
  );
}
