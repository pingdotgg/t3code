// @effect-diagnostics nodeBuiltinImport:off -- tests create isolated temporary state directories with deterministic filesystem fixtures.
import type { BotId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import type { BotMcpLazyToolDescriptor, BotMcpToolCallResult } from "./BotMcpConnectionsService.ts";
import {
  handleBotMcpRequest,
  mintBotMcpToken,
  verifyBotMcpToken,
  type BotSystemMcpRuntime,
} from "./BotSystemMcp.ts";

const botId = "bot-1" as BotId;
const masterSecret = "test-master-secret";

const runtime = (calls: Array<string>): BotSystemMcpRuntime => ({
  memoryRecall: (input) =>
    Effect.sync(() => (calls.push(`recall:${input.botId}`), [{ id: "fact" }])),
  memorySave: (input) => Effect.sync(() => (calls.push(`save:${input.text}`), { ok: true })),
  memoryForget: (input) => Effect.sync(() => (calls.push(`forget:${input.factId}`), { ok: true })),
  historySearch: () => Effect.succeed([]),
  about: () => Effect.succeed({ botId }),
  connectionList: () => Effect.succeed([]),
  connectionAdd: () => Effect.succeed({}),
  connectionSignIn: () => Effect.succeed({}),
  connectionRemove: () => Effect.succeed({}),
});

const descriptors: Array<BotMcpLazyToolDescriptor> = [
  {
    serviceKey: "notion",
    toolName: "lookup",
    description: "Lookup a page",
    inputSchema: { type: "object" },
  },
];
const serviceCall: BotMcpToolCallResult = {
  status: "ok",
  serviceKey: "notion",
  toolName: "lookup",
  text: '<outside-service-output service="notion" tool="lookup">safe</outside-service-output>',
  result: null,
};
const connections = {
  searchToolsForBot: () => Effect.succeed(descriptors),
  callToolForBot: () => Effect.succeed(serviceCall),
};

const request = (
  body: unknown,
  options?: {
    readonly token?: string;
    readonly grant?: "full" | "review";
    readonly knownBotIds?: ReadonlyArray<string>;
    readonly calls?: Array<string>;
  },
) =>
  handleBotMcpRequest({
    masterSecret,
    authorization: `Bearer ${options?.token ?? mintBotMcpToken(masterSecret, botId)}`,
    knownBotIds: options?.knownBotIds ?? [botId],
    grant: options?.grant,
    body,
    runtime: runtime(options?.calls ?? []),
    connections,
  });

describe("BotSystemMcp", () => {
  it.effect("mints and verifies per-bot tokens without accepting deleted bots", () =>
    Effect.gen(function* () {
      const token = mintBotMcpToken(masterSecret, botId);
      assert.strictEqual(verifyBotMcpToken(masterSecret, token, [botId]), botId);
      assert.strictEqual(verifyBotMcpToken(masterSecret, token, []), null);
      const deleted = yield* request(
        { jsonrpc: "2.0", id: 1, method: "ping" },
        { token, knownBotIds: ["other-bot"] },
      );
      assert.strictEqual(deleted.status, 401);
    }),
  );

  it.effect("handles initialize, ping, and lean full tools/list", () =>
    Effect.gen(function* () {
      const initialize = yield* request({ jsonrpc: "2.0", id: 1, method: "initialize" });
      assert.strictEqual(initialize.status, 200);
      const ping = yield* request({ jsonrpc: "2.0", id: 2, method: "ping" });
      assert.strictEqual((ping.body as { result: unknown }).result && true, true);
      const list = yield* request({ jsonrpc: "2.0", id: 3, method: "tools/list" });
      const tools = (list.body as { result: { tools: Array<{ name: string }> } }).result.tools;
      assert.deepStrictEqual(
        tools.map((tool) => tool.name),
        [
          "bot_memory_recall",
          "bot_memory_save",
          "bot_memory_forget",
          "bot_history_search",
          "bot_about",
          "bot_work_context",
          "bot_connection",
          "bot_service_search",
          "bot_service_call",
        ],
      );
    }),
  );

  it.effect("restricts review grants to memory tools", () =>
    Effect.gen(function* () {
      const list = yield* request(
        { jsonrpc: "2.0", id: 1, method: "tools/list" },
        { grant: "review" },
      );
      const tools = (list.body as { result: { tools: Array<{ name: string }> } }).result.tools;
      assert.deepStrictEqual(
        tools.map((tool) => tool.name),
        ["bot_memory_recall", "bot_memory_save", "bot_memory_forget"],
      );
      const denied = yield* request(
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "bot_service_search", arguments: {} },
        },
        { grant: "review" },
      );
      assert.strictEqual((denied.body as { error: { code: number } }).error.code, -32601);
    }),
  );

  it.effect("calls memory, service search, and fenced service call tools", () =>
    Effect.gen(function* () {
      const calls: Array<string> = [];
      const memory = yield* handleBotMcpRequest({
        masterSecret,
        authorization: `Bearer ${mintBotMcpToken(masterSecret, botId)}`,
        knownBotIds: [botId],
        body: {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "bot_memory_recall", arguments: { query: "oscar" } },
        },
        runtime: runtime(calls),
        connections,
      });
      assert.strictEqual(memory.status, 200);
      assert.deepStrictEqual(calls, [`recall:${botId}`]);

      const search = yield* request({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "bot_service_search", arguments: { query: "page" } },
      });
      assert.strictEqual(search.status, 200);

      const called = yield* request({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "bot_service_call",
          arguments: { serviceKey: "notion", toolName: "lookup" },
        },
      });
      const result = (called.body as { result: { content: Array<{ text: string }> } }).result;
      assert.isTrue(result.content[0]!.text.includes("<outside-service-output"));
      assert.isFalse(
        JSON.stringify(
          (called.body as { result: { structuredContent: unknown } }).result.structuredContent,
        ).includes("safe"),
      );
    }),
  );

  it.effect("accepts notifications without a response body", () =>
    Effect.gen(function* () {
      const reply = yield* request({ jsonrpc: "2.0", method: "notifications/initialized" });
      assert.strictEqual(reply.status, 202);
      assert.strictEqual(reply.body, undefined);
    }),
  );
});
