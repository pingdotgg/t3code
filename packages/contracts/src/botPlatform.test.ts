import { describe, expect, it } from "vite-plus/test";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import {
  BOT_PLATFORM_PUSH_CHANNELS,
  BOT_PLATFORM_WS_METHODS,
  BotAutonomyPolicy,
  BotCockpitAppSnapshot,
  BotDecision,
  BotId,
  BotLoopRun,
  BotMemoryCreateInput,
  BotMemoryFact,
  BotMemoryKind,
  BotMemoryScope,
  BotMemoryState,
  BotMemoryTier,
  BotMcpConnection,
  BotPlatformRpcSchemas,
  BotProfile,
  BotSignInCard,
  BotStateKey,
  BotTrackedWorker,
  BotTrigger,
  BotUsageEvent,
  BotUsageOutcome,
  BotUsageRecordInput,
  BotUsageSummary,
} from "./botPlatform.ts";

const decodeBotId = Schema.decodeUnknownExit(BotId);
const decodeBotProfile = Schema.decodeUnknownExit(BotProfile);
const decodeBotMemoryFact = Schema.decodeUnknownExit(BotMemoryFact);
const decodeBotMemoryCreateInput = Schema.decodeUnknownExit(BotMemoryCreateInput);
const decodeStateKey = Schema.decodeUnknownExit(BotStateKey);
const decodeCockpitSnapshot = Schema.decodeExit(BotCockpitAppSnapshot);
const decodeAutonomyPolicy = Schema.decodeExit(BotAutonomyPolicy);
const decodeDecision = Schema.decodeExit(BotDecision);
const decodeTrigger = Schema.decodeExit(BotTrigger);
const decodeTrackedWorker = Schema.decodeExit(BotTrackedWorker);
const decodeLoopRun = Schema.decodeExit(BotLoopRun);
const decodeUsageEvent = Schema.decodeExit(BotUsageEvent);
const decodeUsageRecordInput = Schema.decodeUnknownExit(BotUsageRecordInput);
const decodeUsageSummary = Schema.decodeExit(BotUsageSummary);
const isBotUsageOutcome = Schema.is(BotUsageOutcome);
const isBotMemoryKind = Schema.is(BotMemoryKind);
const isBotMemoryScope = Schema.is(BotMemoryScope);
const isBotMemoryTier = Schema.is(BotMemoryTier);
const isBotMemoryState = Schema.is(BotMemoryState);

const now = "2026-01-01T00:00:00.000Z";
const modelSelection = { instanceId: "claude", model: "claude-haiku" };

const botProfile = {
  id: "bot-1",
  name: "Lieu Bot",
  description: "Helps with LieuGroup work.",
  instructions: "Be concise.",
  avatar: { shape: "circle", coverColor: "blue", faceColor: "white" },
  modelSelection,
  workspacePath: "/userdata/bot-workspaces/bot-1",
  sectionId: null,
  isPrimary: true,
  pinnedAt: null,
  hidden: false,
  unread: false,
  createdAt: now,
  updatedAt: now,
  deletedAt: null,
};

const memoryFact = {
  id: "fact-1",
  botId: "bot-1",
  projectId: null,
  kind: "profile",
  scope: "bot",
  tier: "essential",
  state: "active",
  author: "user",
  via: "app",
  text: "The user prefers concise updates.",
  userLocked: true,
  expiresAt: null,
  createdAt: now,
  updatedAt: now,
  forgottenAt: null,
};

describe("bot platform contracts", () => {
  it("uses branded non-empty ids", () => {
    expect(Exit.isSuccess(decodeBotId("bot-1"))).toBe(true);
    expect(Exit.isFailure(decodeBotId(""))).toBe(true);
    expect(Exit.isFailure(decodeBotId("   "))).toBe(true);
  });

  it("decodes the core bot and memory shapes", () => {
    expect(Exit.isSuccess(decodeBotProfile(botProfile))).toBe(true);
    expect(Exit.isSuccess(decodeBotMemoryFact(memoryFact))).toBe(true);
  });

  it("guards memory enums", () => {
    expect(isBotMemoryKind("profile")).toBe(true);
    expect(isBotMemoryKind("note")).toBe(false);
    expect(isBotMemoryScope("project")).toBe(true);
    expect(isBotMemoryTier("essential")).toBe(true);
    expect(isBotMemoryState("forgotten")).toBe(true);
    expect(isBotMemoryState("deleted")).toBe(false);
  });

  it("rejects blank and over-long memory facts", () => {
    const input = {
      kind: "journal",
      scope: "bot",
      tier: "searchable",
      text: "A useful fact.",
    };

    expect(Exit.isSuccess(decodeBotMemoryCreateInput(input))).toBe(true);
    expect(Exit.isFailure(decodeBotMemoryCreateInput({ ...input, text: " " }))).toBe(true);
    expect(Exit.isFailure(decodeBotMemoryCreateInput({ ...input, text: "x".repeat(501) }))).toBe(
      true,
    );
  });

  it("keeps OAuth and token material out of client-visible schemas", () => {
    for (const field of [
      "accessToken",
      "refreshToken",
      "token",
      "secret",
      "pkceVerifier",
      "codeVerifier",
    ]) {
      expect(Object.hasOwn(BotMcpConnection.fields, field)).toBe(false);
      expect(Object.hasOwn(BotSignInCard.fields, field)).toBe(false);
    }
    for (const field of ["authorizationUrl", "oauthUrl", "oauthState", "pkceState"]) {
      expect(Object.hasOwn(BotSignInCard.fields, field)).toBe(false);
    }
  });

  it("namespaces every RPC method and covers every method with request and response schemas", () => {
    const methodNames = Object.values(BOT_PLATFORM_WS_METHODS);

    expect(new Set(methodNames).size).toBe(methodNames.length);
    for (const method of methodNames) {
      expect(method.startsWith("botPlatform.")).toBe(true);
    }
    expect(Object.keys(BotPlatformRpcSchemas).sort()).toEqual(
      Object.keys(BOT_PLATFORM_WS_METHODS).sort(),
    );
  });

  it("uses collision-safe push channel names", () => {
    expect(Object.values(BOT_PLATFORM_PUSH_CHANNELS)).toEqual([
      "botPlatform.bots.changed",
      "botPlatform.memory.changed",
      "botPlatform.connections.changed",
      "botPlatform.signInCard.changed",
      "botPlatform.cockpit.changed",
      "botPlatform.decisions.changed",
      "botPlatform.loops.changed",
    ]);
  });

  it("decodes Living Cockpit, Decision/Autonomy, and Closed-Loop contracts", () => {
    expect(Exit.isSuccess(decodeStateKey("metrics/conversion.daily"))).toBe(true);
    expect(Exit.isFailure(decodeStateKey("../escape"))).toBe(true);
    expect(Exit.isFailure(decodeStateKey(" "))).toBe(true);

    expect(
      Exit.isSuccess(
        decodeCockpitSnapshot({
          botId: "bot-1",
          hasApp: true,
          entryHtml: "<html></html>",
          versionHash: "sha256:abc",
          updatedAt: now,
          assets: [{ path: "index.html", sizeBytes: 13, mimeType: "text/html" }],
          state: [
            {
              botId: "bot-1",
              key: "funnel.summary",
              valueJson: '{"rate":0.42}',
              updatedBy: "bot",
              updatedAt: now,
            },
          ],
        }),
      ),
    ).toBe(true);

    expect(
      Exit.isSuccess(
        decodeAutonomyPolicy({
          botId: "bot-1",
          level: "co-pilot",
          autoAllowedClasses: ["ui-copy-tweak"],
          protectedDomains: ["billing", "auth"],
          maxRunsPerDay: 8,
          requireVerificationBeforeShip: true,
          updatedAt: now,
        }),
      ),
    ).toBe(true);

    expect(
      Exit.isSuccess(
        decodeDecision({
          id: "dec-1",
          botId: "bot-1",
          threadId: null,
          actionClass: "ui-copy-tweak",
          actionKind: "launch_thread",
          title: "Simplify onboarding step 2",
          summary: "Drop-off is 41% on mobile.",
          evidence: ["PostHog funnel: 41% drop-off"],
          proposedActionJson: '{"projectId":"proj-1"}',
          risk: "low",
          state: "pending",
          resolutionNote: null,
          createdAt: now,
          expiresAt: null,
          resolvedAt: null,
        }),
      ),
    ).toBe(true);

    expect(
      Exit.isSuccess(
        decodeTrigger({
          id: "trg-1",
          botId: "bot-1",
          name: "Morning metrics check",
          kind: "fixed_time",
          enabled: true,
          prompt: "Check conversion metrics and update Cockpit.",
          everyMinutes: null,
          timeOfDay: "08:30",
          weekdays: [1, 2, 3, 4, 5],
          webhookKey: null,
          cooldownSeconds: 300,
          lastTriggeredAt: null,
          nextRunAt: now,
          createdAt: now,
          updatedAt: now,
        }),
      ),
    ).toBe(true);

    expect(
      Exit.isSuccess(
        decodeTrackedWorker({
          botId: "bot-1",
          workerThreadId: "thread-1",
          projectId: "proj-1",
          purpose: "Fix onboarding drop-off",
          state: "running",
          callbackDeliveredAt: null,
          lastSummary: null,
          createdAt: now,
          updatedAt: now,
        }),
      ),
    ).toBe(true);

    expect(
      Exit.isSuccess(
        decodeLoopRun({
          id: "run-1",
          botId: "bot-1",
          triggerId: "trg-1",
          workerThreadId: null,
          status: "completed",
          summary: "Updated cockpit state.",
          notifiedUser: false,
          startedAt: now,
          finishedAt: now,
        }),
      ),
    ).toBe(true);
  });

  it("decodes usage telemetry contracts and bounds record batches", () => {
    expect(
      Exit.isSuccess(
        decodeUsageEvent({
          id: "evt-1",
          occurredAt: now,
          surface: "web",
          category: "cockpit",
          eventType: "cockpit.opened",
          botId: "bot-1",
          sessionId: null,
          threadId: null,
          durationMs: 12,
          outcome: "ok",
          payloadJson: '{"hasApp":true}',
        }),
      ),
    ).toBe(true);

    expect(isBotUsageOutcome("approval_required")).toBe(true);
    expect(isBotUsageOutcome("partial")).toBe(false);

    const recordItem = {
      surface: "server",
      category: "bot",
      eventType: "bot.created",
      botId: "bot-1",
      payload: { model: "claude-haiku-5-5" },
    };
    expect(Exit.isSuccess(decodeUsageRecordInput({ events: [recordItem] }))).toBe(true);
    expect(Exit.isFailure(decodeUsageRecordInput({ events: [] }))).toBe(true);
    expect(
      Exit.isFailure(
        decodeUsageRecordInput({ events: Array.from({ length: 51 }, () => ({ ...recordItem })) }),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(decodeUsageRecordInput({ events: [{ ...recordItem, surface: "cli" }] })),
    ).toBe(true);
    expect(
      Exit.isFailure(decodeUsageRecordInput({ events: [{ ...recordItem, eventType: " " }] })),
    ).toBe(true);
    expect(
      Exit.isFailure(decodeUsageRecordInput({ events: [{ ...recordItem, durationMs: -1 }] })),
    ).toBe(true);

    expect(
      Exit.isSuccess(
        decodeUsageSummary({
          sinceIso: null,
          totalEvents: 3,
          bySurface: [{ key: "web", count: 2 }],
          byCategory: [{ key: "cockpit", count: 2 }],
          byEventType: [{ key: "cockpit.opened", count: 2 }],
          byBot: [{ key: "bot-1", count: 3 }],
          byOutcome: [{ key: "ok", count: 3 }],
          avgDurationMs: 42,
          jsonlPath: "/state/bot-usage-events.jsonl",
        }),
      ),
    ).toBe(true);
  });
});
