import { assert, describe, it } from "@effect/vitest";
import type { BotId, BotProfile, ThreadId } from "@t3tools/contracts";

import {
  buildBotSessionIsolationConfig,
  workerMilestoneStateFromRunStatus,
} from "./BotPlatformShared.ts";

const bot: BotProfile = {
  id: "bot-a" as BotId,
  name: "Test Bot",
  description: "A test bot.",
  instructions: "Be helpful.",
  avatar: { shape: "circle", coverColor: "gray", faceColor: "gray" },
  modelSelection: null,
  workspacePath: "/tmp/bot-workspace",
  sectionId: null,
  isPrimary: false,
  pinnedAt: null,
  hidden: false,
  unread: false,
  createdAt: "1970-01-01T00:00:00.000Z",
  updatedAt: "1970-01-01T00:00:00.000Z",
  deletedAt: null,
};

const build = (engine: "claude" | "antigravity" | "pi" | "acp") =>
  buildBotSessionIsolationConfig({
    bot,
    threadId: "thread-a" as ThreadId,
    engine,
    masterSecret: "secret".repeat(12),
    loopbackPort: 3360,
    stateDir: "/tmp/bot-state",
  });

describe("buildBotSessionIsolationConfig", () => {
  it("builds a claude isolation config with auto-memory disabled", () => {
    const config = build("claude");
    assert.strictEqual(config.engine, "claude");
    assert.strictEqual(config.botId, bot.id);
    assert.strictEqual(config.threadId, "thread-a" as ThreadId);
    assert.deepEqual(config.environment, { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" });
    assert.strictEqual(config.strictMcpConfig, true);
    assert.deepEqual(config.settingSources, []);
    assert.include(config.systemPromptAppend, "Test Bot");
    assert.include(config.systemPromptAppend, "Be helpful.");
    assert.strictEqual(config.mcpServer.name, "t3-bot-platform");
    assert.strictEqual(config.mcpServer.type, "http");
    assert.strictEqual(config.mcpServer.url, "http://127.0.0.1:3360/bot/mcp");
    assert.match(config.mcpServer.headers.authorization ?? "", /^Bearer /);
  });

  it("builds an antigravity isolation config with strict mcp config", () => {
    const config = build("antigravity");
    assert.strictEqual(config.engine, "antigravity");
    assert.strictEqual(config.botId, bot.id);
    assert.strictEqual(config.threadId, "thread-a" as ThreadId);
    assert.deepEqual(config.environment, {});
    assert.strictEqual(config.strictMcpConfig, true);
    assert.deepEqual(config.settingSources, []);
    assert.include(config.systemPromptAppend, "Test Bot");
    assert.include(config.systemPromptAppend, "Be helpful.");
    assert.strictEqual(config.mcpServer.name, "t3-bot-platform");
    assert.strictEqual(config.mcpServer.type, "http");
    assert.strictEqual(config.mcpServer.url, "http://127.0.0.1:3360/bot/mcp");
    assert.match(config.mcpServer.headers.authorization ?? "", /^Bearer /);
  });

  it("builds an acp isolation config pointing strictly at /bot/mcp", () => {
    const config = build("acp");
    assert.strictEqual(config.engine, "acp");
    assert.strictEqual(config.botId, bot.id);
    assert.strictEqual(config.threadId, "thread-a" as ThreadId);
    assert.deepEqual(config.environment, {});
    assert.strictEqual(config.strictMcpConfig, true);
    assert.deepEqual(config.settingSources, []);
    assert.include(config.systemPromptAppend, "Test Bot");
    assert.include(config.systemPromptAppend, "Be helpful.");
    assert.strictEqual(config.mcpServer.name, "t3-bot-platform");
    assert.strictEqual(config.mcpServer.type, "http");
    assert.strictEqual(config.mcpServer.url, "http://127.0.0.1:3360/bot/mcp");
    assert.match(config.mcpServer.headers.authorization ?? "", /^Bearer /);
  });
});

describe("workerMilestoneStateFromRunStatus", () => {
  it("maps waiting runs to waiting_approval and passes terminal states through", () => {
    assert.strictEqual(workerMilestoneStateFromRunStatus("waiting"), "waiting_approval");
    assert.strictEqual(workerMilestoneStateFromRunStatus("completed"), "completed");
    assert.strictEqual(workerMilestoneStateFromRunStatus("failed"), "failed");
    assert.strictEqual(workerMilestoneStateFromRunStatus("cancelled"), "cancelled");
    assert.isNull(workerMilestoneStateFromRunStatus("running"));
    assert.isNull(workerMilestoneStateFromRunStatus("interrupted"));
    assert.isNull(workerMilestoneStateFromRunStatus("rolled_back"));
  });
});
