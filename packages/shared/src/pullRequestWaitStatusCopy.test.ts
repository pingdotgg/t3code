import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { resolvePullRequestWaitStatus } from "./pullRequestWaitStatus.ts";
import { pullRequestWaitEvidence } from "./pullRequestWaitStatusCopy.ts";

const NOW = Date.parse("2026-10-02T12:10:00.000Z");

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

type WatchFacts = Parameters<typeof resolvePullRequestWaitStatus>[0]["watch"];

const watch = (overrides: Partial<WatchFacts> = {}): WatchFacts => ({
  failedChecks: [],
  passed: false,
  conflicting: false,
  awaitingApproval: [],
  checksPending: undefined,
  checksAwaitedSince: undefined,
  lastCheckedAt: iso(NOW - 60_000),
  lastChangedAt: iso(NOW - 60_000),
  wake: undefined,
  ...overrides,
});

describe("pullRequestWaitEvidence", () => {
  it("counts the checks and says how long ago the host was read", () => {
    const evidence = pullRequestWaitEvidence(
      resolvePullRequestWaitStatus({
        watch: watch({
          checks: { total: 3, passed: 2, failed: 1, pending: 0 },
          lastCheckedAt: iso(NOW - 120_000),
          lastChangedAt: iso(NOW - 600_000),
        }),
        now: NOW,
      }),
      { formatAge: () => "2m ago" },
    );
    expect(evidence).toBe("CI: 2 of 3 passed · checked 2m ago · changed 2m ago");
  });

  it("says nothing when there is no evidence", () => {
    const evidence = pullRequestWaitEvidence(
      resolvePullRequestWaitStatus({
        watch: watch({ lastCheckedAt: undefined, lastChangedAt: undefined }),
        now: NOW,
      }),
      { formatAge: () => "2m ago" },
    );
    expect(evidence).toBeNull();
  });
});
