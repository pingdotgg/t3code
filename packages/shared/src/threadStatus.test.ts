import { describe, expect, it } from "vite-plus/test";
import * as DateTime from "effect/DateTime";

import {
  formatThreadStatus,
  isCheckCommand,
  lastMessageLine,
  threadStatusDigest,
  threadBriefStale,
  threadStatusRowText,
  threadStatusState,
  threadStatusSummary,
  type ThreadStatusShell,
} from "./threadStatus.ts";

const NOW = Date.parse("2026-12-02T12:00:00.000Z");

const shell = (overrides: Partial<ThreadStatusShell> = {}): ThreadStatusShell => ({
  title: "Fix the sync stall",
  status: "completed",
  activityRunStatus: null,
  pendingRuntimeRequest: null,
  pendingBackgroundTasks: [],
  pullRequests: [],
  goal: null,
  brief: null,
  latestRunStartedAt: null,
  latestRunCompletedAt: null,
  ...overrides,
});

const pullRequest = (
  number: number,
  snapshot: Partial<{
    state: "open" | "closed" | "merged";
    checksState: "passing" | "failing" | "pending";
    reviewDecision: "approved" | "changes-requested" | "review-required";
  }>,
) =>
  ({
    host: "github.com",
    repository: "acme/app",
    number,
    url: `https://github.com/acme/app/pull/${number}`,
    source: "agent",
    linkedAt: "2026-12-02T10:00:00.000Z",
    stack: null,
    snapshot: {
      state: snapshot.state ?? "open",
      title: `PR ${number}`,
      headBranch: `branch-${number}`,
      baseBranch: "main",
      isDraft: false,
      updatedAt: "2026-12-02T11:00:00.000Z",
      syncedAt: "2026-12-02T11:00:00.000Z",
      ...(snapshot.checksState === undefined ? {} : { checksState: snapshot.checksState }),
      ...(snapshot.reviewDecision === undefined ? {} : { reviewDecision: snapshot.reviewDecision }),
    },
  }) as NonNullable<ThreadStatusShell["pullRequests"]>[number];

describe("threadStatusDigest", () => {
  it("answers a status poll from the brief, pull requests, children and background work", () => {
    const digest = threadStatusDigest({
      nowMs: NOW,
      shell: shell({
        status: "running",
        activityRunStatus: "running",
        brief: {
          goal: "Sync never stalls on a slow owner",
          next: "Land #12 once checks pass",
          updatedAt: DateTime.formatIso(DateTime.makeUnsafe(NOW - 5 * 60_000)),
        },
        pullRequests: [
          pullRequest(11, { state: "merged" }),
          pullRequest(12, { checksState: "failing", reviewDecision: "changes-requested" }),
        ],
        pendingBackgroundTasks: [
          { taskId: "t1", kind: "command", description: "vitest run", awaited: true },
        ],
      }),
      children: [
        {
          shell: shell({
            title: "Verify #12",
            status: "running",
            activityRunStatus: "running",
            brief: {
              goal: "Verify #12",
              next: "Reproduce the stall on main",
              updatedAt: DateTime.formatIso(DateTime.makeUnsafe(NOW)),
            },
          }),
        },
        { shell: shell({ title: "Docs pass" }), lastLine: "Docs updated." },
        { shell: shell({ title: "Bench", status: "failed" }) },
      ],
      extras: {
        lastCheck: { command: "vp test run src/sync.test.ts", exitCode: 1 },
        lastLine: "Waiting on CI.",
      },
    });

    expect(digest.state).toBe("working");
    expect(threadStatusSummary(digest)).toBe(
      "Next: Land #12 once checks pass · #12 open, checks failing, changes requested · #11 merged · 1 of 3 subagents running, 1 failed · 1 background",
    );
    expect(digest.children).toMatchObject({ running: 1, done: 1, failed: 1 });
    expect(formatThreadStatus(digest)).toBe(
      [
        "Fix the sync stall: working",
        "Goal: Sync never stalls on a slow owner",
        "Next: Land #12 once checks pass (set 5m ago)",
        "PRs: #12 open, checks failing, changes requested; #11 merged",
        "Subagents: 1 running, 1 done, 1 failed",
        "- Bench: failed",
        "- Verify #12: working. Reproduce the stall on main",
        "- Docs pass: idle. Docs updated.",
        "Background: vitest run",
        "Last check: vp test run src/sync.test.ts → exit 1",
        "Last said: Waiting on CI.",
      ].join("\n"),
    );
  });

  it("reads a thread whose turn ended while its subagents run as waiting, not idle", () => {
    const digest = threadStatusDigest({
      nowMs: NOW,
      shell: shell(),
      children: [{ shell: shell({ status: "running", activityRunStatus: "running" }) }],
    });
    expect(digest.state).toBe("waiting");
  });

  it("puts a blocking question first", () => {
    expect(
      threadStatusState(
        shell({
          status: "running",
          activityRunStatus: "running",
          pendingRuntimeRequest: {
            id: "request:1",
            kind: "user_input",
            createdAt: DateTime.makeUnsafe(NOW),
          } as unknown as ThreadStatusShell["pendingRuntimeRequest"],
        }),
      ),
    ).toBe("needs_you");
  });

  it("caps a long provider goal like the other fields", () => {
    const digest = threadStatusDigest({
      shell: shell({ goal: { objective: "x".repeat(500), status: "active" } }),
      nowMs: NOW,
    });
    expect(digest.goal?.length).toBeLessThanOrEqual(160);
  });

  it("falls back to the provider goal when the agent set no brief", () => {
    const digest = threadStatusDigest({
      nowMs: NOW,
      shell: shell({ goal: { objective: "Ship the importer", status: "active" } }),
    });
    expect(digest.goal).toBe("Ship the importer");
    expect(digest.next).toBeNull();
  });
});

describe("the agent's plain-language status", () => {
  const at = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
  const STATUS =
    "We are fixing the sync stall.\nTwo of three fixes are in.\nNothing for you to do.";
  const withBrief = (updatedAt: number, overrides: Partial<ThreadStatusShell> = {}) =>
    shell({
      brief: { goal: "Fix the stall", next: "Land #12", status: STATUS, updatedAt: at(updatedAt) },
      ...overrides,
    });

  it("leads a formatted status with the prose and its age, then T3's live facts", () => {
    const digest = threadStatusDigest({
      nowMs: NOW,
      shell: withBrief(NOW - 12 * 60_000, {
        pullRequests: [pullRequest(12, { checksState: "pending" })],
      }),
    });
    expect(digest.status).toBe(STATUS);
    expect(formatThreadStatus(digest).split("\n")).toEqual([
      "Fix the sync stall: idle",
      "Status (updated 12m ago):",
      ...STATUS.split("\n"),
      "Goal: Fix the stall",
      "Next: Land #12 (set 12m ago)",
      "PRs: #12 open, checks pending",
    ]);
    expect(formatThreadStatus(digest, { omitStatus: true })).not.toContain("Two of three");
  });

  it("shows the prose on a list row, and the digest summary when there is none", () => {
    const now = threadStatusDigest({ nowMs: NOW, shell: withBrief(NOW) });
    expect(threadStatusRowText(now)).toBe(STATUS.replace(/\n/g, " "));
    const without = threadStatusDigest({
      nowMs: NOW,
      shell: shell({ brief: { goal: "Fix the stall", next: "Land #12", updatedAt: at(NOW) } }),
    });
    expect(without.status).toBeNull();
    expect(threadStatusRowText(without)).toBe("Next: Land #12");
  });

  it("marks a brief stale once a turn that began after it has finished", () => {
    const briefAt = NOW - 30 * 60_000;
    const finishedTurn = {
      latestRunStartedAt: DateTime.makeUnsafe(NOW - 10 * 60_000),
      latestRunCompletedAt: DateTime.makeUnsafe(NOW - 5 * 60_000),
    };
    expect(threadBriefStale(withBrief(briefAt, finishedTurn))).toBe(true);
    const digest = threadStatusDigest({ nowMs: NOW, shell: withBrief(briefAt, finishedTurn) });
    expect(digest.briefStale).toBe(true);
    expect(formatThreadStatus(digest)).toContain(
      "Status (updated 30m ago; out of date: the agent finished a turn without updating it):",
    );
  });

  it("does not mark a brief stale when it was set during the latest turn or that turn is still running", () => {
    const run = {
      latestRunStartedAt: DateTime.makeUnsafe(NOW - 10 * 60_000),
      latestRunCompletedAt: DateTime.makeUnsafe(NOW - 5 * 60_000),
    };
    expect(threadBriefStale(withBrief(NOW - 7 * 60_000, run))).toBe(false);
    expect(
      threadBriefStale(withBrief(NOW - 30 * 60_000, { ...run, latestRunCompletedAt: null })),
    ).toBe(false);
    expect(
      threadBriefStale(withBrief(NOW - 30 * 60_000, { ...run, latestRunBackgroundWake: true })),
    ).toBe(false);
    expect(threadBriefStale(shell(run))).toBe(false);
  });

  it.each(["interrupted", "cancelled", "failed"] as const)(
    "does not mark a brief stale when the latest turn ended %s, before it could update it",
    (status) => {
      const run = {
        status,
        latestRunStartedAt: DateTime.makeUnsafe(NOW - 10 * 60_000),
        latestRunCompletedAt: DateTime.makeUnsafe(NOW - 5 * 60_000),
      };
      expect(threadBriefStale(withBrief(NOW - 30 * 60_000, run))).toBe(false);
      expect(threadBriefStale(withBrief(NOW - 30 * 60_000, { ...run, status: "completed" }))).toBe(
        true,
      );
    },
  );

  it("keeps the stale note when the brief has neither prose nor a next step", () => {
    const stale = {
      brief: { goal: "Fix the stall", next: null, updatedAt: at(NOW - 30 * 60_000) },
      status: "completed" as const,
      latestRunStartedAt: DateTime.makeUnsafe(NOW - 10 * 60_000),
      latestRunCompletedAt: DateTime.makeUnsafe(NOW - 5 * 60_000),
    };
    const digest = threadStatusDigest({ nowMs: NOW, shell: shell(stale) });
    expect(digest.briefStale).toBe(true);
    expect(formatThreadStatus(digest).split("\n")).toEqual([
      "Fix the sync stall: idle",
      "Goal: Fix the stall (set 30m ago; out of date: the agent finished a turn without updating it)",
    ]);
    expect(formatThreadStatus(digest, { omitStatus: true })).toContain("Goal: Fix the stall");
    expect(formatThreadStatus(digest, { omitStatus: true })).not.toContain("out of date");
  });
});

describe("lastMessageLine", () => {
  it("takes the last prose line and skips fences and markup", () => {
    expect(
      lastMessageLine("## Done\n\n- PR opened\n```\nlog\n```\n\n**Next:** wait for CI\n"),
    ).toBe("Next: wait for CI");
    expect(lastMessageLine("   \n")).toBeNull();
  });
});

describe("isCheckCommand", () => {
  it.each([
    ["vp test run src/a.test.ts", true],
    ["bun run test:changed", true],
    ["./verify", true],
    ["bun scripts/verify/precheck.ts", true],
    ["cargo test --locked", true],
    ["pnpm -r typecheck", true],
    ["git status", false],
    ["cat test.txt", false],
    ["ls tests-output", false],
  ])("%s → %s", (command, expected) => {
    expect(isCheckCommand(command)).toBe(expected);
  });
});
