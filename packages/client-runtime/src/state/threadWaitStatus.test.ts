import type { ThreadPullRequestLink, ThreadPullRequestWatch } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { resolveThreadWaitStatus } from "./threadWaitStatus.ts";

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const STARTED = "2026-10-02T12:00:00.000Z";
const NOW = Date.parse("2026-10-02T12:01:00.000Z");

const watch = (overrides: Partial<ThreadPullRequestWatch> = {}): ThreadPullRequestWatch => ({
  startedAt: STARTED,
  headSha: "abc123",
  failedChecks: [],
  passed: false,
  passedChecks: [],
  remarksThrough: STARTED,
  remarkIds: [],
  conflicting: false,
  wakes: 0,
  lastCheckedAt: iso(NOW - 30_000),
  lastChangedAt: iso(NOW - 30_000),
  ...overrides,
});

const link = (overrides: Partial<ThreadPullRequestLink> = {}): ThreadPullRequestLink => ({
  host: "github.com",
  repository: "acme/web",
  number: 1,
  url: "https://github.com/acme/web/pull/1",
  source: "manual",
  linkedAt: STARTED,
  snapshot: null,
  stack: null,
  ...overrides,
});

describe("resolveThreadWaitStatus", () => {
  it("shows the wait of a watched pull request", () => {
    const result = resolveThreadWaitStatus({
      pullRequests: [link({ watch: watch({ checksPending: true }) })],
      now: NOW,
    });
    expect(result?.reason).toBe("checks-running");
    expect(result?.number).toBe(1);
  });

  it("shows the most actionable wait when a thread watches several pull requests", () => {
    const result = resolveThreadWaitStatus({
      pullRequests: [
        link({ number: 1, watch: watch({ checksPending: true }) }),
        link({
          number: 2,
          watch: watch({ wake: { key: "k2", messageId: "m2", queuedAt: STARTED } }),
        }),
      ],
      now: NOW,
    });
    expect(result?.number).toBe(2);
    expect(result?.reason).toBe("wake-queued");
  });

  it("has nothing to show when no pull request is watched", () => {
    expect(resolveThreadWaitStatus({ pullRequests: [link()], now: NOW })).toBeNull();
  });

  it("has nothing to show when the watch has nothing pending", () => {
    const result = resolveThreadWaitStatus({
      pullRequests: [link({ watch: watch({ passed: true }) })],
      now: NOW,
    });
    expect(result).toBeNull();
  });

  it("skips a pull request the thread does not show", () => {
    const result = resolveThreadWaitStatus({
      pullRequests: [link({ source: "stack-dismissed", watch: watch({ checksPending: true }) })],
      now: NOW,
    });
    expect(result).toBeNull();
  });
});
