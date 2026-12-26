import type { PullRequestListEntry } from "@t3tools/contracts/pullRequest";
import { describe, expect, it, vi } from "vite-plus/test";

import { sortPullRequestGroups } from "./listSort.ts";

describe("sortPullRequestGroups on a large list", () => {
  const rows = Array.from(
    { length: 240 },
    (_, index) =>
      ({
        number: index + 1,
        mergeability: index % 11 === 0 ? "conflicting" : "mergeable",
        state: index % 13 === 0 ? "merged" : "open",
        isDraft: index % 7 === 0,
        checksState: index % 3 === 0 ? "passing" : "pending",
        reviewDecision: index % 2 === 0 ? "approved" : "review-required",
        additions: index % 5 === 0 ? 0 : index % 17,
        deletions: index % 4,
        createdAt: index % 9 === 0 ? "" : `2026-0${1 + (index % 6)}-0${1 + (index % 3)}T00:00:00Z`,
        updatedAt: index % 10 === 0 ? "" : `2026-07-0${1 + (index % 4)}T00:00:00Z`,
      }) as unknown as PullRequestListEntry,
  );
  const time = (iso: string) => (iso === "" ? null : Date.parse(iso));
  const recency = (left: PullRequestListEntry, right: PullRequestListEntry) => {
    const l = time(left.updatedAt);
    const r = time(right.updatedAt);
    return l === null || r === null ? Number(l === null) - Number(r === null) : r - l;
  };
  const stamp = (row: PullRequestListEntry) => time(row.updatedAt) ?? time(row.createdAt) ?? 0;
  const size = (row: PullRequestListEntry) => row.additions + row.deletions;
  const measured = (row: PullRequestListEntry) => Number(size(row) > 0);
  const created = (row: PullRequestListEntry) => time(row.createdAt);
  const tier = (row: PullRequestListEntry) =>
    row.mergeability === "conflicting"
      ? 4
      : row.state !== "open"
        ? 3
        : row.isDraft
          ? 2
          : row.checksState === "passing" && row.reviewDecision === "approved"
            ? 0
            : row.checksState === "passing"
              ? 1
              : 2;
  const expected = {
    ready: rows.toSorted(
      (left, right) =>
        tier(left) - tier(right) ||
        measured(right) - measured(left) ||
        size(left) - size(right) ||
        recency(left, right),
    ),
    largest: rows.toSorted(
      (left, right) =>
        measured(right) - measured(left) || size(right) - size(left) || stamp(right) - stamp(left),
    ),
    smallest: rows.toSorted(
      (left, right) =>
        measured(right) - measured(left) || size(left) - size(right) || stamp(right) - stamp(left),
    ),
    newest: rows.toSorted(
      (left, right) =>
        Number(created(right) !== null) - Number(created(left) !== null) ||
        (created(right) ?? 0) - (created(left) ?? 0) ||
        stamp(right) - stamp(left),
    ),
    oldest: rows.toSorted(
      (left, right) =>
        Number(created(right) !== null) - Number(created(left) !== null) ||
        (created(left) ?? 0) - (created(right) ?? 0) ||
        stamp(right) - stamp(left),
    ),
  };

  it("orders each sort like a pairwise comparison, parsing each row's times once, as apps/web (#61247)", () => {
    const parse = vi.spyOn(Date, "parse");
    try {
      for (const sort of ["ready", "largest", "smallest", "newest", "oldest"] as const) {
        parse.mockClear();
        const [group] = sortPullRequestGroups(
          [{ key: "others" as const, entries: rows }],
          sort,
          "",
          "all",
        );
        expect(parse.mock.calls.length, sort).toBeLessThanOrEqual(rows.length * 2);
        expect(
          group!.entries.every((row, index) => row === expected[sort][index]),
          sort,
        ).toBe(true);
      }
    } finally {
      parse.mockRestore();
    }
  });
});
