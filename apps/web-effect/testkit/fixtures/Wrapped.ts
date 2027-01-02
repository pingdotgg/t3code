import type { UsageSummary } from "@t3tools/contracts/usage";
import type { WrappedHistory } from "@t3tools/contracts/wrapped";
import * as DateTime from "effect/DateTime";

import { thread } from "./ServerData.ts";
import { USAGE_SUMMARY } from "./Usage.ts";
import { item, run, userMessage } from "./Timeline.ts";

const DAY_MS = 86_400_000;
const FIRST_DAY = Date.parse("2026-12-01T00:00:00.000Z");

/**
 * A year with one thread on one model: two prompts a day for two weeks of December, past
 * Wrapped's minimum, so the story has a start, its main model, its hours and a title.
 */
export const WRAPPED_HISTORY: WrappedHistory = {
  threads: ["thread-wrapped"],
  models: [{ name: "Claude Opus 5", family: "claude" }],
  prompts: Array.from({ length: 14 }, (_, day) => [
    { t: 0, at: FIRST_DAY + day * DAY_MS + 10 * 3_600_000, f: "claude" as const, m: 0 },
    { t: 0, at: FIRST_DAY + day * DAY_MS + 15 * 3_600_000, f: "claude" as const, m: 0 },
  ]).flat(),
  settled: [[0, FIRST_DAY + 14 * DAY_MS]],
  turns: [],
  tasks: [],
};

/** A year too short to tell: fewer prompts than Wrapped's minimum. */
export const SHORT_WRAPPED_HISTORY: WrappedHistory = {
  ...WRAPPED_HISTORY,
  prompts: WRAPPED_HISTORY.prompts.slice(0, 4),
};

/** A thread on a server from before Wrapped, written in during December. */
export const OLD_SERVER_THREAD = thread({
  id: "thread-old",
  projectId: "proj-1",
  title: "Port the importer",
  createdAt: DateTime.makeUnsafe("2026-12-01T09:00:00.000Z"),
  latestUserAuthoredMessageAt: DateTime.makeUnsafe("2026-12-12T15:00:00.000Z"),
});

/** Its runs: two prompts a day from December 1st, each from a client's own message id. */
export const OLD_SERVER_RUNS = Array.from({ length: 24 }, (_, day) => {
  const requestedAt = FIRST_DAY + day * (DAY_MS / 2) + 10 * 3_600_000;
  return run(
    OLD_SERVER_THREAD.id,
    `run-old-${day}`,
    day + 1,
    "completed",
    `${day.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`,
    {
      modelSelection: { instanceId: "codex", model: "gpt-5" },
      providerInstanceId: "codex",
      requestedAt: DateTime.makeUnsafe(requestedAt),
      startedAt: DateTime.makeUnsafe(requestedAt),
      completedAt: DateTime.makeUnsafe(requestedAt + 60_000),
    },
  );
});

/** What the user wrote in it, so its row says the user wrote this year. */
export const OLD_SERVER_MESSAGES = [
  userMessage(OLD_SERVER_THREAD.id, "message-old", "run-old-23", "Port the importer"),
];

/**
 * thread-1 on a server too old to send parts of a thread: asked for its runs, it sends the thread
 * itself, so its year cannot be told from its threads either.
 */
export const TOO_OLD_TIMELINES = {
  "thread-1": {
    projection: {
      runs: [run("thread-1", "run-1", 1, "completed", "msg-1")],
      messages: [userMessage("thread-1", "msg-1", "run-1", "Add a usage view")],
      visibleTurnItems: [
        item("thread-1", 1, {
          id: "user-1",
          type: "user_message",
          messageId: "msg-1",
          inputIntent: "turn_start",
          text: "Add a usage view",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        }),
      ],
    },
  },
};

/**
 * WRAPPED_HISTORY with $30 of Claude in T3 Code since its first day, past the Spend slide's
 * minimum, so the story compares it with what every tool on the machine spent.
 */
export const WRAPPED_SPEND_HISTORY: WrappedHistory = {
  ...WRAPPED_HISTORY,
  spend: { since: FIRST_DAY, items: [{ t: 0, m: 0, d: "claudeAgent", usd: 30 }] },
};

/** What every tool on the machine spent: $40 of Claude, T3 Code's included, and $20 of Codex. */
export const WRAPPED_USAGE_SUMMARY: UsageSummary = {
  ...USAGE_SUMMARY,
  buckets: [
    { ...USAGE_SUMMARY.buckets[0]!, costUsd: 40 },
    { ...USAGE_SUMMARY.buckets[1]!, costUsd: 20 },
  ],
};

/** The same scan still running, as a first scan of every agent's history does for minutes. */
export const WRAPPED_USAGE_SCANNING: UsageSummary = {
  ...WRAPPED_USAGE_SUMMARY,
  sources: WRAPPED_USAGE_SUMMARY.sources.map((source) => ({ ...source, refreshing: true })),
};

const at = (hour: number, minute = 0) => FIRST_DAY + hour * 3_600_000 + minute * 60_000;

/**
 * Two threads' agents at work through the afternoons' five hours without a prompt, so the story has
 * its away slide, for two whole days, so it has its workday, and three prompts a day in one
 * thread, so it has its longest thread.
 */
export const WRAPPED_AWAY_HISTORY: WrappedHistory = {
  ...WRAPPED_HISTORY,
  threads: ["thread-wrapped", "thread-away"],
  // A third prompt each evening makes thread-wrapped the year's longest thread.
  prompts: Array.from({ length: 14 }, (_, day) =>
    [10, 15, 18].map((hour) => ({
      t: 0,
      at: FIRST_DAY + day * DAY_MS + hour * 3_600_000,
      f: "claude" as const,
      m: 0,
    })),
  ).flat(),
  turns: [
    [0, at(10, 5), at(12, 55)],
    [0, at(13), at(14, 55)],
    [1, at(10, 10), at(12, 50)],
    [1, at(13), at(14, 50)],
    // Then both at work around the clock for two days, which makes a workday of any time zone.
    ...Array.from(
      { length: 16 },
      (_, run) => [0, at(24 + run * 3), at(24 + run * 3, 174)] as const,
    ),
    ...Array.from(
      { length: 15 },
      (_, run) => [1, at(24 + run * 3), at(24 + run * 3, 174)] as const,
    ),
  ],
};

/** The away slide's threads as the machine's shell names them. */
export const WRAPPED_AWAY_THREADS = [
  thread({ id: "thread-wrapped", projectId: "proj-1", title: "Port the importer" }),
  thread({ id: "thread-away", projectId: "proj-1", title: "Fix the flaky test" }),
];

const SEPTEMBER_20 = Date.parse("2026-09-20T10:00:00.000Z");
const OPUS_5_5_TRIED = Date.parse("2026-09-22T16:30:00.000Z");
const FABLE_5_2_TRIED = Date.parse("2026-11-10T19:00:00.000Z");

/**
 * WRAPPED_HISTORY with two models tried soon after their launch, so the story has its launches;
 * 60 tasks handed between three models, so it has its handoffs; and three agents at once on its
 * first morning, so it has its agents slide.
 */
export const WRAPPED_POINTED_HISTORY: WrappedHistory = {
  ...WRAPPED_HISTORY,
  models: [
    { name: "Claude Opus 5", family: "claude" },
    { name: "Opus 5.5", family: "claude" },
    { name: "Fable 5.2", family: "claude" },
  ],
  prompts: [
    // A prompt before the launches, so the launches are known to have been waited for.
    { t: 0, at: SEPTEMBER_20, f: "claude", m: 0 },
    { t: 0, at: OPUS_5_5_TRIED, f: "claude", m: 1 },
    { t: 0, at: FABLE_5_2_TRIED, f: "claude", m: 2 },
    ...WRAPPED_HISTORY.prompts,
  ],
  turns: [
    [0, at(10), at(10, 20)],
    [0, at(10, 5), at(10, 25)],
    [0, at(10, 10), at(10, 30)],
  ],
  tasks: [
    ...Array.from({ length: 50 }, (_, index) => ({ t: 0, at: at(11, index), from: 0, to: 1 })),
    ...Array.from({ length: 10 }, (_, index) => ({ t: 0, at: at(12, index), from: 1, to: 2 })),
  ],
};
