import { describe, expect, it } from "vite-plus/test";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import {
  BOT_PLATFORM_PUSH_CHANNELS,
  BOT_PLATFORM_WS_METHODS,
  BotId,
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
} from "./botPlatform.ts";

const decodeBotId = Schema.decodeUnknownExit(BotId);
const decodeBotProfile = Schema.decodeUnknownExit(BotProfile);
const decodeBotMemoryFact = Schema.decodeUnknownExit(BotMemoryFact);
const decodeBotMemoryCreateInput = Schema.decodeUnknownExit(BotMemoryCreateInput);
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
    ]);
  });
});
