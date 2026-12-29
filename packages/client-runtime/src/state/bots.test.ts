import { AuthSettingsWriteScope, EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import { BotError, type BotKillSwitchResult } from "@t3tools/contracts/bots";
import { BotId, EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { BotSecretRequestError, type BotSecretRequest } from "@t3tools/contracts/botLifecycle";
import { describe, expect, it } from "vite-plus/test";

import {
  botActivityLabel,
  botGroups,
  botKillSwitchRows,
  botKillSwitchSettled,
  botAllowsSendToUser,
  botSecretRequestFailure,
  botSecretRequestsFor,
  isBotChatVisibleUserMessage,
  selectBotChatFallbackEntries,
} from "./bots.ts";

const base: BotKillSwitchResult = {
  botId: BotId.make("bot-1"),
  auditId: 7,
  at: "2026-12-11T00:00:00.000Z",
  drill: false,
  botDisabled: { outcome: "done" },
  routinesPaused: { outcome: "done" },
  slackRevoked: { outcome: "not-applicable" },
  trusphereDisabled: { outcome: "failed", detail: "timeout" },
};

describe("botKillSwitchRows", () => {
  it("shows the four steps for servers without per-system cleanup", () => {
    const rows = botKillSwitchRows(base);
    expect(rows.map((row) => [row.system, row.status, row.retryable])).toEqual([
      ["botDisabled", "confirmed", false],
      ["routinesPaused", "confirmed", false],
      ["slackRevoked", "not_applicable", false],
      ["trusphereDisabled", "failed", true],
    ]);
    expect(botKillSwitchSettled(rows)).toBe(false);
  });

  it("orders known systems first and keeps ones this client doesn't know", () => {
    const rows = botKillSwitchRows({
      ...base,
      systems: {
        zeta: { status: "confirmed" },
        slack: { status: "failed", retryable: false },
        worker: { status: "confirmed" },
      },
    });
    expect(rows.map((row) => row.system)).toEqual(["worker", "slack", "zeta"]);
    expect(rows[1]?.retryable).toBe(false);
    expect(botKillSwitchSettled(rows.filter((row) => row.system !== "slack"))).toBe(true);
  });
});

const ENVIRONMENT_ID = EnvironmentId.make("laptop");
const BOT = BotId.make("grafana-helper");
const CHAT = ThreadId.make("thread-chat");

const secretRequest = (overrides: Partial<BotSecretRequest> = {}): BotSecretRequest => ({
  requestId: "bsr_1",
  actorPersonId: "owner",
  botRef: { _tag: "local", environmentId: ENVIRONMENT_ID, botId: BOT },
  environmentId: ENVIRONMENT_ID,
  keyName: "GRAFANA_API_KEY",
  serviceTitle: "Grafana",
  approvedHost: "grafana.example.com",
  accessRecipients: [],
  expiresAt: "2099-01-01T00:00:00.000Z",
  singleUse: true,
  state: "pending",
  threadId: CHAT,
  ...overrides,
});

describe("botSecretRequestsFor", () => {
  it("shows a chat its own requests and unplaced ones; settings shows all of the bot's", () => {
    const own = secretRequest({ requestId: "own" });
    const { threadId: _threadId, ...unplaced } = secretRequest({ requestId: "unplaced" });
    const otherChat = secretRequest({ requestId: "other-chat", threadId: ThreadId.make("t2") });
    const otherBot = secretRequest({
      requestId: "other-bot",
      botRef: { _tag: "local", environmentId: ENVIRONMENT_ID, botId: BotId.make("other") },
    });
    const answered = secretRequest({ requestId: "answered", state: "fulfilled" });
    const all = [own, unplaced, otherChat, otherBot, answered];
    const ids = (requests: ReadonlyArray<BotSecretRequest>) => requests.map((r) => r.requestId);
    expect(ids(botSecretRequestsFor(all, { botId: BOT, threadId: CHAT }))).toEqual([
      "own",
      "unplaced",
    ]);
    expect(ids(botSecretRequestsFor(all, { botId: BOT }))).toEqual([
      "own",
      "unplaced",
      "other-chat",
    ]);
  });
});

describe("botSecretRequestFailure", () => {
  it("words server refusals and never passes other failures' text through", () => {
    expect(
      botSecretRequestFailure(new BotSecretRequestError({ reason: "expired", requestId: "bsr_1" })),
    ).toBe("This secret request expired. Ask the bot to request it again.");
    expect(
      botSecretRequestFailure(
        new EnvironmentAuthorizationError({
          message: "Missing settings permission.",
          requiredScope: AuthSettingsWriteScope,
        }),
      ),
    ).toBe("Missing settings permission.");
    for (const failure of [
      new Error("Expected a string at value: hunter2"),
      new BotError({ reason: "failed", message: "hunter2" }),
      { _tag: "ParseError", message: "hunter2" },
    ]) {
      expect(botSecretRequestFailure(failure)).toBe("Could not save the secret. Try again.");
    }
  });
});

describe("botActivityLabel", () => {
  it("keeps credentials and internal tool names out of activity summaries", () => {
    expect(
      botActivityLabel({ kind: "admin", subject: "secret:GITHUB_SYNC_TOKEN", outcome: "used" }),
    ).toBe("Accessed a saved credential");
    expect(
      botActivityLabel({
        kind: "tool",
        subject: "dynamic_tool:mcp__t3-code__unwatch_pull_request",
        outcome: "completed",
      }),
    ).toBe("Stopped watching a pull request");
    expect(
      botActivityLabel({
        kind: "future_action",
        subject: "secret:PRIVATE",
        outcome: "private-path",
      }),
    ).toBe("Other bot activity");
  });

  it("only describes a successful operation when it completed", () => {
    const action = { kind: "tool", subject: "pull_request_create:162", outcome: "completed" };
    expect(botActivityLabel(action)).toBe("Opened PR #162");
    expect(botActivityLabel({ ...action, outcome: "failed" })).toBe("An action failed");
    expect(botActivityLabel({ ...action, subject: "dynamic_tool:mcp__git__sync_upstream" })).toBe(
      "Synced with upstream",
    );
    expect(botActivityLabel({ ...action, kind: "approval", outcome: "asked" })).toBe(
      "Asked for approval",
    );
  });
});

describe("botGroups", () => {
  const lists = [
    { environmentId: EnvironmentId.make("first"), bots: [{ id: BotId.make("a"), name: "Local" }] },
    { environmentId: EnvironmentId.make("second"), bots: [{ id: BotId.make("b"), name: "Build" }] },
  ];
  const overview = {
    me: "me",
    people: [
      { pubkey: "human", displayName: "Builder" },
      { pubkey: "team", displayName: "Build reports", bot: true, botCanJoinChannels: true },
      { pubkey: "local", displayName: " BUILD ", bot: true, botCanJoinChannels: true },
      { pubkey: "disabled", displayName: "Disabled", bot: true, botCanJoinChannels: false },
      { pubkey: "legacy", displayName: "Alpha", bot: true },
      { pubkey: "alias", sameAs: "team", displayName: "Alias", bot: true },
    ],
  } as const;

  it("shows live team and older host bots below owned bots without a search", () => {
    const groups = botGroups(lists, overview, "");
    expect(groups.own).toHaveLength(2);
    expect(groups.team.map((person) => person.pubkey)).toEqual(["legacy", "team"]);
  });
  it("matches names and de-duplicates owned bots across machines", () => {
    const groups = botGroups(lists, overview, " BuILd ");
    expect(groups.own.map((group) => group.environmentId)).toEqual(["second"]);
    expect(groups.team.map((person) => person.pubkey)).toEqual(["team"]);
    expect(botGroups(lists, overview, "alias").empty).toBe(true);
  });
  it("handles team-only, disconnected and empty results", () => {
    expect(botGroups([], overview, "alpha").empty).toBe(false);
    expect(botGroups(lists, null, "Local").team).toEqual([]);
    expect(botGroups([], null, "").empty).toBe(true);
  });
});

describe("isBotChatVisibleUserMessage", () => {
  it("keeps human messages and hides synthetic bot wakes and agent dispatches", () => {
    expect(isBotChatVisibleUserMessage({ id: "msg-1", createdBy: "user" })).toBe(true);
    expect(isBotChatVisibleUserMessage({ id: "bot-wake:bot-1:event-42", createdBy: "user" })).toBe(
      true,
    );
    expect(isBotChatVisibleUserMessage({ id: "msg-2", createdBy: "agent" })).toBe(false);
    expect(isBotChatVisibleUserMessage({ id: "msg-3", senderThreadId: "thread-2" })).toBe(false);
    expect(isBotChatVisibleUserMessage({ id: "msg-4", scheduledTaskId: "task-1" })).toBe(false);
    expect(isBotChatVisibleUserMessage({ id: "bot-wake:bot-1:onboarding" })).toBe(false);
    expect(isBotChatVisibleUserMessage({ id: "bot-wake:bot:abc-123:onboarding" })).toBe(false);
    expect(isBotChatVisibleUserMessage({ id: "bot-wake:bot:abc-123:owner-msg:123" })).toBe(false);
    expect(isBotChatVisibleUserMessage({ id: "bot-wake:bot:abc-123:behaviour:proactive:1" })).toBe(
      false,
    );
    expect(isBotChatVisibleUserMessage({ id: "bot-wake:bot:abc-123:routine-proposal:1" })).toBe(
      false,
    );
    expect(
      isBotChatVisibleUserMessage({
        id: "msg-5",
        creationSource: "server",
        text: "[Action requested from background thread]:\n\nCheck status.",
      }),
    ).toBe(false);
    expect(
      isBotChatVisibleUserMessage({
        id: "msg-6",
        creationSource: "server",
        text: "[Reply from OpsBot (bot:ops)]:\n\nDone.",
      }),
    ).toBe(false);
    // Human-authored text that happens to start with a bracket prefix must stay visible.
    expect(
      isBotChatVisibleUserMessage({
        id: "msg-7",
        createdBy: "user",
        creationSource: "web",
        text: "[Reply from OpsBot]: why did it say this?",
      }),
    ).toBe(true);
  });

  it("checks whether a bot's tool policy allows send_to_user", () => {
    expect(botAllowsSendToUser({ deny: [] })).toBe(true);
    expect(botAllowsSendToUser({ deny: ["Bash"] })).toBe(true);
    expect(botAllowsSendToUser({ deny: ["mcp__t3-code__send_to_user"] })).toBe(false);
    expect(botAllowsSendToUser({ deny: ["mcp__t3-code__*"] })).toBe(false);
  });
});

describe("selectBotChatFallbackEntries (Option A)", () => {
  const at = "2026-06-20T00:00:00.000Z";

  it("falls back to the last non-empty assistant text on settled human and onboarding turns without send_to_user", () => {
    const result = selectBotChatFallbackEntries({
      entries: [
        { id: "bot-wake:bot:1:onboarding", runId: "r0", createdAt: at, kind: "user-onboarding" },
        { id: "a0", runId: "r0", createdAt: at, kind: "assistant", text: "Welcome!" },
        { id: "u1", runId: "r1", createdAt: at, kind: "user-human" },
        { id: "a1-draft", runId: "r1", createdAt: at, kind: "assistant", text: "Checking..." },
        { id: "a1-final", runId: "r1", createdAt: at, kind: "assistant", text: "All good." },
      ],
      activeRunId: null,
      isWorking: false,
    });
    expect([...result.fallbackAssistantIds]).toEqual(["a0", "a1-final"]);
    expect(result.emptyReplyAnchors.size).toBe(0);
  });

  it("skips fallback when send_to_user ran, while running, or on automated background wakes", () => {
    const result = selectBotChatFallbackEntries({
      entries: [
        { id: "u1", runId: "r1", createdAt: at, kind: "user-human" },
        { id: "s1", runId: "r1", createdAt: at, kind: "sent-message" },
        { id: "a1", runId: "r1", createdAt: at, kind: "assistant", text: "Internal notes." },
        { id: "wake", runId: "r2", createdAt: at, kind: "user-internal" },
        { id: "a2", runId: "r2", createdAt: at, kind: "assistant", text: "Silent check notes." },
        { id: "u3", runId: "r3", createdAt: at, kind: "user-human" },
        { id: "a3", runId: "r3", createdAt: at, kind: "assistant", text: "Still thinking..." },
      ],
      activeRunId: "r3",
      isWorking: true,
    });
    expect(result.fallbackAssistantIds.size).toBe(0);
    expect(result.emptyReplyAnchors.size).toBe(0);
  });

  it("records an empty reply anchor when a settled human turn finishes with NO_ACTION or no text", () => {
    const result = selectBotChatFallbackEntries({
      entries: [
        { id: "u1", runId: "r1", createdAt: at, kind: "user-human" },
        { id: "t1", runId: "r1", createdAt: at, kind: "other" },
        { id: "a1", runId: "r1", createdAt: at, kind: "assistant", text: "NO_ACTION: nothing new" },
      ],
      activeRunId: null,
      isWorking: false,
    });
    expect(result.fallbackAssistantIds.size).toBe(0);
    expect([...result.emptyReplyAnchors.keys()]).toEqual(["u1"]);
  });

  it("keeps same-run steers in the same segment so internal notes and false no-reply rows never appear", () => {
    const withInternalNote = selectBotChatFallbackEntries({
      entries: [
        { id: "u1", runId: "r1", createdAt: at, kind: "user-human" },
        { id: "a1", runId: "r1", createdAt: at, kind: "assistant", text: "Internal note." },
        { id: "u2", runId: "r1", createdAt: at, kind: "user-human" },
        { id: "s1", runId: "r1", createdAt: at, kind: "sent-message" },
      ],
      activeRunId: null,
      isWorking: false,
    });
    expect(withInternalNote.fallbackAssistantIds.size).toBe(0);
    expect(withInternalNote.emptyReplyAnchors.size).toBe(0);

    const withToolSteer = selectBotChatFallbackEntries({
      entries: [
        { id: "u1", runId: "r1", createdAt: at, kind: "user-human" },
        { id: "t1", runId: "r1", createdAt: at, kind: "other" },
        { id: "u2", runId: "r1", createdAt: at, kind: "user-human" },
        { id: "s1", runId: "r1", createdAt: at, kind: "sent-message" },
      ],
      activeRunId: null,
      isWorking: false,
    });
    expect(withToolSteer.fallbackAssistantIds.size).toBe(0);
    expect(withToolSteer.emptyReplyAnchors.size).toBe(0);

    const withInternalMessageAndPlainAnswer = selectBotChatFallbackEntries({
      entries: [
        { id: "u1", runId: "r1", createdAt: at, kind: "user-human" },
        { id: "t1", runId: "r1", createdAt: at, kind: "other" },
        { id: "w1", runId: "r1", createdAt: at, kind: "user-internal" },
        { id: "a1", runId: "r1", createdAt: at, kind: "assistant", text: "Plain final answer." },
      ],
      activeRunId: null,
      isWorking: false,
    });
    expect([...withInternalMessageAndPlainAnswer.fallbackAssistantIds]).toEqual(["a1"]);
    expect(withInternalMessageAndPlainAnswer.emptyReplyAnchors.size).toBe(0);
  });
});
