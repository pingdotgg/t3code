import { EnvironmentId, RunId, ThreadId } from "@dume/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  type AgentMood,
  type AgentMoodThread,
  sameAgentMood,
  summarizeAgentMood,
} from "./agentMood.ts";
import type { ThreadRunSummary, ThreadRuntimeSummary } from "./models.ts";

const NOW = "2026-12-31T12:00:00.000Z";
const LONG_AGO = "2026-12-30T12:00:00.000Z";
const LATER = "2027-01-01T12:00:00.000Z";
const LIVE = EnvironmentId.make("env-live");
const GONE = EnvironmentId.make("env-gone");

const minutesAgo = (minutes: number) =>
  DateTime.formatIso(DateTime.subtract(DateTime.makeUnsafe(NOW), { minutes }));

let nextId = 0;
function thread(overrides: Partial<AgentMoodThread> = {}): AgentMoodThread {
  const id = overrides.id ?? ThreadId.make(`thread-${nextId++}`);
  const base: Partial<AgentMoodThread> = {
    id,
    environmentId: LIVE,
    archivedAt: null,
    settledOverride: null,
    snoozedUntil: null,
    snoozedAt: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingBackgroundTasks: [],
    latestRun: null,
    runtime: null,
    lastVisitedAt: LONG_AGO,
  };
  return { ...base, ...overrides } as AgentMoodThread;
}

const run = (status: ThreadRunSummary["status"], completedAt: string | null) =>
  ({
    runId: RunId.make("run"),
    status,
    requestedAt: LONG_AGO,
    startedAt: LONG_AGO,
    completedAt,
  }) as unknown as ThreadRunSummary;
const runtime = (status: ThreadRuntimeSummary["status"], extra = {}) =>
  ({ status, activeRunId: null, ...extra }) as unknown as ThreadRuntimeSummary;

const approval = () => thread({ hasPendingApprovals: true });
const working = (overrides: Partial<AgentMoodThread> = {}) =>
  thread({ runtime: runtime("running"), ...overrides });
const failed = (overrides: Partial<AgentMoodThread> = {}) =>
  thread({ runtime: runtime("failed"), latestRun: run("failed", minutesAgo(5)), ...overrides });
const finished = (minutes: number, overrides: Partial<AgentMoodThread> = {}) =>
  thread({ latestRun: run("completed", minutesAgo(minutes)), ...overrides });
const limited = () =>
  thread({
    runtime: runtime("failed", { lastErrorClass: "usage_limit" }),
    latestRun: run("failed", minutesAgo(5)),
  });

describe("summarizeAgentMood", () => {
  const parentId = ThreadId.make("parent");
  const subagent = () =>
    working({
      lineage: {
        parentThreadId: parentId,
        relationshipToParent: "subagent",
        rootThreadId: parentId,
      },
    });
  interface Case {
    readonly name: string;
    readonly threads: ReadonlyArray<AgentMoodThread>;
    readonly expected: readonly [mood: AgentMood, count: number, asleepReason?: string];
    readonly live?: ReadonlyArray<EnvironmentId>;
  }
  const cases: ReadonlyArray<Case> = [
    {
      name: "approval beats failed and working",
      threads: [approval(), failed(), working(), working()],
      expected: ["needs-you", 1],
    },
    {
      name: "an answer and an action both need the user",
      threads: [
        thread({ hasPendingUserInput: true }),
        thread({
          hasPendingUserInput: true,
          pendingBackgroundTasks: [
            { needsUserAction: true },
          ] as unknown as AgentMoodThread["pendingBackgroundTasks"],
        }),
      ],
      expected: ["needs-you", 2],
    },
    {
      name: "an unseen failure beats working",
      threads: [failed(), working(), working()],
      expected: ["failed", 1],
    },
    {
      name: "an opened failure is over",
      threads: [failed({ lastVisitedAt: NOW })],
      expected: ["ready", 0],
    },
    {
      name: "preparing, working and waiting on a child all work",
      threads: [
        thread({ runtime: runtime("preparing") }),
        working(),
        working({ blockedOnThreadWait: true }),
      ],
      expected: ["working", 3],
    },
    {
      name: "working beats an unseen finish",
      threads: [working(), finished(5)],
      expected: ["working", 1],
    },
    { name: "unseen finishes", threads: [finished(5), finished(90)], expected: ["done", 2] },
    {
      name: "still awake after 29 minutes",
      threads: [finished(29, { lastVisitedAt: NOW })],
      expected: ["ready", 0],
    },
    {
      name: "asleep after 31 minutes",
      threads: [finished(31, { lastVisitedAt: NOW })],
      expected: ["asleep", 0, "idle"],
    },
    { name: "only a usage limit", threads: [limited()], expected: ["asleep", 1, "usage-limit"] },
    {
      name: "working beats a usage limit",
      threads: [limited(), working()],
      expected: ["working", 1],
    },
    {
      name: "an offline machine adds nothing",
      threads: [working({ environmentId: GONE })],
      expected: ["asleep", 0, "idle"],
    },
    {
      name: "no live machine",
      threads: [working()],
      expected: ["asleep", 0, "disconnected"],
      live: [],
    },
    {
      name: "archived, snoozed and settled threads are ignored",
      threads: [
        working({ archivedAt: LONG_AGO }),
        working({ snoozedUntil: LATER, snoozedAt: NOW }),
        working({ settledOverride: "settled" }),
      ],
      expected: ["asleep", 0, "idle"],
    },
    {
      name: "subagents count through their parent",
      threads: [working({ id: parentId }), subagent(), subagent()],
      expected: ["working", 1],
    },
    { name: "no threads", threads: [], expected: ["asleep", 0, "idle"] },
  ];

  it.each(cases)("$name", ({ threads, expected, live = [LIVE] }) => {
    const [mood, count, asleepReason = null] = expected;
    expect(
      summarizeAgentMood({ threads, liveEnvironmentIds: new Set(live), now: NOW }),
    ).toMatchObject({ mood, count, asleepReason });
  });

  it("tells a new thread that needs the user from an old one", () => {
    const summarize = (id: string) =>
      summarizeAgentMood({
        threads: [thread({ id: ThreadId.make(id), hasPendingApprovals: true })],
        liveEnvironmentIds: new Set([LIVE]),
        now: NOW,
      });
    expect(sameAgentMood(summarize("one"), summarize("one"))).toBe(true);
    expect(sameAgentMood(summarize("one"), summarize("two"))).toBe(false);
  });
});
