import { AuthSettingsWriteScope, EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import { BotError, type BotKillSwitchResult } from "@t3tools/contracts/bots";
import { BotId, EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { BotSecretRequestError, type BotSecretRequest } from "@t3tools/contracts/botLifecycle";
import { describe, expect, it } from "vite-plus/test";

import {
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
