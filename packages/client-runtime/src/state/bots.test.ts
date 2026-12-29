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
  botSecretRequestFailure,
  botSecretRequestsFor,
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
