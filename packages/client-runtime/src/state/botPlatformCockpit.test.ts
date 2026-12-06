import {
  BotDecisionId,
  BotId,
  BotLoopRunId,
  ThreadId,
  type BotAutonomyPolicy,
  type BotDecision,
  type BotLoopRun,
  type BotProfile,
  type BotStateEntry,
  type BotTrackedWorker,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  buildBotCeoInboxView,
  formatBotStateValue,
  isActionClassProtected,
  parseBotStateEntries,
  RECENT_BOT_RUN_LIMIT,
  selectPendingBotDecisions,
  summarizeBotAutonomyPosture,
} from "./botPlatformCockpit.ts";

const NOW_ISO = "2026-03-01T12:00:00.000Z";
const NOW = DateTime.toEpochMillis(DateTime.makeUnsafe(NOW_ISO));
const iso = (minutesFromNow: number) =>
  DateTime.formatIso(DateTime.add(DateTime.makeUnsafe(NOW_ISO), { minutes: minutesFromNow }));

function bot(id: string, overrides: Partial<BotProfile> = {}): BotProfile {
  return {
    id: BotId.make(id),
    name: id,
    description: "",
    instructions: "",
    avatar: { shape: "circle", coverColor: "blue", faceColor: "white" },
    modelSelection: null,
    workspacePath: `/bots/${id}`,
    sectionId: null,
    isPrimary: false,
    pinnedAt: null,
    hidden: false,
    unread: false,
    createdAt: iso(-600),
    updatedAt: iso(-600),
    deletedAt: null,
    ...overrides,
  };
}

function decision(id: string, overrides: Partial<BotDecision> = {}): BotDecision {
  return {
    id: BotDecisionId.make(id),
    botId: BotId.make("bot-1"),
    threadId: null,
    actionClass: "ui-copy-tweak",
    actionKind: "launch_thread",
    title: id,
    summary: "",
    evidence: [],
    proposedActionJson: "{}",
    risk: "low",
    state: "pending",
    resolutionNote: null,
    createdAt: iso(-10),
    expiresAt: null,
    resolvedAt: null,
    ...overrides,
  };
}

function worker(
  botId: string,
  threadId: string,
  state: BotTrackedWorker["state"],
): BotTrackedWorker {
  return {
    botId: BotId.make(botId),
    workerThreadId: ThreadId.make(threadId),
    projectId: null,
    purpose: threadId,
    state,
    callbackDeliveredAt: null,
    lastSummary: null,
    createdAt: iso(-30),
    updatedAt: iso(-5),
  };
}

function run(id: string, botId: string, startedMinutesAgo: number): BotLoopRun {
  return {
    id: BotLoopRunId.make(id),
    botId: BotId.make(botId),
    triggerId: null,
    workerThreadId: null,
    status: "completed",
    summary: null,
    notifiedUser: false,
    startedAt: iso(-startedMinutesAgo),
    finishedAt: null,
  };
}

describe("selectPendingBotDecisions", () => {
  it("keeps only pending, unexpired decisions", () => {
    const decisions = [
      decision("pending"),
      decision("approved", { state: "approved" }),
      decision("rejected", { state: "rejected" }),
      decision("expired-state", { state: "expired" }),
      decision("expired-time", { expiresAt: iso(-1) }),
      decision("expires-now", { expiresAt: iso(0) }),
      decision("still-open", { expiresAt: iso(5) }),
      decision("unreadable-expiry", { expiresAt: "not a date" }),
    ];
    expect(selectPendingBotDecisions(decisions, NOW).map((entry) => entry.id)).toEqual([
      "pending",
      "still-open",
      "unreadable-expiry",
    ]);
  });

  it("orders by risk, then newest first, then id", () => {
    const decisions = [
      decision("low-newest", { risk: "low", createdAt: iso(-1) }),
      decision("high-oldest", { risk: "high", createdAt: iso(-60) }),
      decision("medium", { risk: "medium", createdAt: iso(-30) }),
      decision("high-newest", { risk: "high", createdAt: iso(-2) }),
      decision("high-tie-b", { risk: "high", createdAt: iso(-2) }),
      decision("high-tie-a", { risk: "high", createdAt: iso(-2) }),
    ];
    expect(selectPendingBotDecisions(decisions, NOW).map((entry) => entry.id)).toEqual([
      "high-newest",
      "high-tie-a",
      "high-tie-b",
      "high-oldest",
      "medium",
      "low-newest",
    ]);
  });

  it("does not mutate the input order", () => {
    const decisions = [decision("low"), decision("high", { risk: "high" })];
    selectPendingBotDecisions(decisions, NOW);
    expect(decisions.map((entry) => entry.id)).toEqual(["low", "high"]);
  });
});

describe("isActionClassProtected", () => {
  it("matches protected domains as whole segments, case-insensitively", () => {
    expect(isActionClassProtected("billing.update")).toBe(true);
    expect(isActionClassProtected("Billing")).toBe(true);
    expect(isActionClassProtected("auth-rotate")).toBe(true);
    expect(isActionClassProtected("credentials.write")).toBe(true);
    expect(isActionClassProtected("billingAddress")).toBe(true);
    expect(isActionClassProtected("rotate.auth.tokens")).toBe(true);
  });

  it("leaves unrelated classes alone", () => {
    expect(isActionClassProtected("ui-copy-tweak")).toBe(false);
    expect(isActionClassProtected("authorBio")).toBe(false);
    expect(isActionClassProtected("")).toBe(false);
  });

  it("honours custom and multi-segment domains", () => {
    expect(isActionClassProtected("billing.update", ["spend"])).toBe(false);
    expect(isActionClassProtected("spend.increase", ["spend"])).toBe(true);
    expect(isActionClassProtected("auth.credentials.rotate", ["auth.credentials"])).toBe(true);
    expect(isActionClassProtected("auth.rotate", ["auth.credentials"])).toBe(false);
    expect(isActionClassProtected("billing.update", [])).toBe(false);
  });
});

describe("buildBotCeoInboxView", () => {
  const bots = [
    bot("bot-1", { name: "Growth" }),
    bot("bot-2", { name: "Support" }),
    bot("bot-3", { name: "Retired", deletedAt: iso(-1) }),
  ];
  const decisions = [
    decision("dec-low", { botId: BotId.make("bot-1"), risk: "low" }),
    decision("dec-high", { botId: BotId.make("bot-2"), risk: "high", createdAt: iso(-1) }),
    decision("dec-deleted", { botId: BotId.make("bot-3"), risk: "high" }),
    decision("dec-resolved", { botId: BotId.make("bot-1"), state: "approved" }),
  ];
  const workers = [
    worker("bot-1", "thread-1", "waiting_approval"),
    worker("bot-2", "thread-2", "running"),
    worker("bot-3", "thread-3", "waiting_approval"),
    worker("bot-1", "thread-4", "completed"),
  ];
  const runs = [
    run("run-old", "bot-1", 120),
    run("run-new", "bot-2", 5),
    run("run-deleted", "bot-3", 1),
    run("run-middle", "bot-1", 30),
  ];

  it("aggregates live bots with their profile attached", () => {
    const view = buildBotCeoInboxView({ bots, decisions, workers, runs, nowMs: NOW });
    expect(
      view.pendingDecisions.map(({ decision, bot: owner }) => [decision.id, owner.name]),
    ).toEqual([
      ["dec-high", "Support"],
      ["dec-low", "Growth"],
    ]);
    expect(view.blockedWorkers.map(({ worker: blocked }) => blocked.workerThreadId)).toEqual([
      "thread-1",
    ]);
    expect(view.activeWorkers.map(({ worker: active }) => active.workerThreadId)).toEqual([
      "thread-2",
    ]);
    expect(view.recentRuns.map(({ run: recent }) => recent.id)).toEqual([
      "run-new",
      "run-middle",
      "run-old",
    ]);
    expect(view.needsAttentionCount).toBe(3);
  });

  it("drops rows of deleted bots and caps recent runs", () => {
    const manyRuns = Array.from({ length: RECENT_BOT_RUN_LIMIT + 4 }, (_, index) =>
      run(`run-${index}`, "bot-1", index),
    );
    const view = buildBotCeoInboxView({
      bots: [bots[2]!],
      decisions,
      workers,
      runs: manyRuns,
      nowMs: NOW,
    });
    expect(view.pendingDecisions).toEqual([]);
    expect(view.blockedWorkers).toEqual([]);
    expect(view.activeWorkers).toEqual([]);
    expect(view.recentRuns).toEqual([]);
    expect(view.needsAttentionCount).toBe(0);

    const capped = buildBotCeoInboxView({
      bots: [bots[0]!],
      decisions: [],
      workers: [],
      runs: manyRuns,
      nowMs: NOW,
    });
    expect(capped.recentRuns).toHaveLength(RECENT_BOT_RUN_LIMIT);
    expect(capped.recentRuns[0]?.run.id).toBe("run-0");
  });

  it("counts nothing when every bot is quiet", () => {
    const view = buildBotCeoInboxView({
      bots: [bots[0]!],
      decisions: [],
      workers: [],
      runs: [],
      nowMs: NOW,
    });
    expect(view.needsAttentionCount).toBe(0);
  });
});

describe("summarizeBotAutonomyPosture", () => {
  it("summarizes the policy counts and guardrails", () => {
    const policy: BotAutonomyPolicy = {
      botId: BotId.make("bot-1"),
      level: "co-pilot",
      autoAllowedClasses: ["ui-copy-tweak", "docs-update"],
      protectedDomains: ["billing", "auth"],
      maxRunsPerDay: 8,
      requireVerificationBeforeShip: true,
      updatedAt: iso(-60),
    };
    expect(summarizeBotAutonomyPosture(policy)).toEqual({
      level: "co-pilot",
      autoCount: 2,
      protectedCount: 2,
      maxRunsPerDay: 8,
      requireVerificationBeforeShip: true,
    });
  });
});

describe("parseBotStateEntries", () => {
  const entry = (key: string, valueJson: string): BotStateEntry => ({
    botId: BotId.make("bot-1"),
    key,
    valueJson,
    updatedBy: "bot",
    updatedAt: iso(-5),
  });

  it("parses JSON values and keeps the raw text", () => {
    const views = parseBotStateEntries([
      entry("funnel.summary", '{"rate":0.42,"step":"signup"}'),
      entry("count", "12"),
      entry("flag", "true"),
      entry("list", '["a","b"]'),
    ]);
    expect(views.map((view) => [view.key, view.parsed, view.value])).toEqual([
      ["funnel.summary", true, { rate: 0.42, step: "signup" }],
      ["count", true, 12],
      ["flag", true, true],
      ["list", true, ["a", "b"]],
    ]);
    expect(views[0]?.raw).toBe('{"rate":0.42,"step":"signup"}');
    expect(views[0]?.updatedBy).toBe("bot");
    expect(views[0]?.updatedAt).toBe(iso(-5));
  });

  it("falls back to the raw string instead of throwing", () => {
    const views = parseBotStateEntries([
      entry("broken", "{not json"),
      entry("empty", ""),
      entry("null", "null"),
    ]);
    expect(views.map((view) => [view.key, view.parsed, view.value])).toEqual([
      ["broken", false, "{not json"],
      ["empty", false, ""],
      ["null", true, null],
    ]);
  });

  it("formats parsed values for a one-line card", () => {
    expect(formatBotStateValue({ rate: 0.42, step: "signup" })).toBe("rate: 0.42 · step: signup");
    expect(formatBotStateValue(["a", 1, true])).toBe("a, 1, true");
    expect(formatBotStateValue(null)).toBe("");
    expect(formatBotStateValue({})).toBe("");
    expect(formatBotStateValue("ready")).toBe("ready");
  });
});
