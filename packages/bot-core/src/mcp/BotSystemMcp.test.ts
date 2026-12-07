// @effect-diagnostics nodeBuiltinImport:off -- tests create isolated temporary state directories with deterministic filesystem fixtures.
import type { BotAutonomyPolicy, BotId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import type { BotMcpLazyToolDescriptor, BotMcpToolCallResult } from "./BotMcpConnectionsService.ts";
import type * as BotDecisionServiceModule from "../decisions/BotDecisionService.ts";
import { makeAuthorizeServiceCall } from "../server/BotPlatformShared.ts";
import {
  handleBotMcpRequest,
  mintBotMcpToken,
  verifyBotMcpToken,
  type BotSystemMcpRuntime,
  type BotSystemMcpToolCallReporter,
  type BotSystemMcpToolCallTelemetry,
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
          "bot_state",
          "bot_decision",
          "bot_trigger",
          "bot_worker_track",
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

  it.effect("routes cockpit tools to runtime handlers with bot-scoped inputs", () =>
    Effect.gen(function* () {
      const calls: Array<string> = [];
      const cockpitRuntime: BotSystemMcpRuntime = {
        ...runtime([]),
        stateList: (input) =>
          Effect.sync(() => (calls.push(`stateList:${input.botId}:${input.prefix ?? ""}`), [])),
        stateSet: (input) =>
          Effect.sync(
            () => (
              calls.push(`stateSet:${input.botId}:${input.key}:${input.valueJson}`),
              { ok: true }
            ),
          ),
        stateDelete: (input) => Effect.sync(() => (calls.push(`stateDelete:${input.key}`), true)),
        decisionPropose: (input) =>
          Effect.sync(
            () => (
              calls.push(`propose:${input.actionClass}:${input.risk ?? ""}`),
              { id: "decision-1", state: "pending" }
            ),
          ),
        decisionList: () => Effect.succeed({ decisions: [] }),
        triggerList: () =>
          Effect.succeed({
            triggers: [{ id: "trigger-1", webhookKey: "secret-webhook-key", kind: "webhook" }],
          }),
        triggerCreate: () => Effect.succeed({ id: "trigger-2", webhookKey: "generated-key" }),
        workerTrack: (input) =>
          Effect.sync(
            () => (calls.push(`track:${input.workerThreadId}:${input.purpose}`), { ok: true }),
          ),
        workerList: () => Effect.succeed([]),
      };
      const call = (id: number, name: string, args: Record<string, unknown>) =>
        handleBotMcpRequest({
          masterSecret,
          authorization: `Bearer ${mintBotMcpToken(masterSecret, botId)}`,
          knownBotIds: [botId],
          body: {
            jsonrpc: "2.0",
            id,
            method: "tools/call",
            params: { name, arguments: args },
          },
          runtime: cockpitRuntime,
          connections,
        });

      const state = yield* call(1, "bot_state", {
        action: "set",
        key: "focus",
        valueJson: '{"task":"x"}',
      });
      assert.strictEqual(state.status, 200);
      const decision = yield* call(2, "bot_decision", {
        action: "propose",
        actionClass: "launch_thread",
        title: "Ship it",
        proposedActionJson: "{}",
        risk: "low",
      });
      assert.strictEqual(decision.status, 200);
      const trigger = yield* call(3, "bot_trigger", {
        action: "create",
        name: "nightly",
        kind: "interval",
        prompt: "check",
        everyMinutes: 60,
      });
      assert.strictEqual(trigger.status, 200);
      const worker = yield* call(4, "bot_worker_track", {
        action: "track",
        workerThreadId: "thread-1",
        purpose: "build feature",
      });
      assert.strictEqual(worker.status, 200);
      assert.deepStrictEqual(calls, [
        `stateSet:${botId}:focus:{"task":"x"}`,
        "propose:launch_thread:low",
        `track:thread-1:build feature`,
      ]);

      const triggerRead = yield* call(5, "bot_trigger", { action: "list" });
      const payload = JSON.stringify(
        (triggerRead.body as { result: { structuredContent: unknown } }).result.structuredContent,
      );
      assert.isFalse(payload.includes("secret-webhook-key"));
      assert.isTrue(payload.includes('"webhookKey":null'));
    }),
  );

  it.effect("gates external service calls through the bot's autonomy policy", () =>
    Effect.gen(function* () {
      const policy = (
        level: BotAutonomyPolicy["level"],
        autoAllowedClasses: Array<string> = [],
      ): BotAutonomyPolicy => ({
        botId,
        level,
        autoAllowedClasses,
        protectedDomains: ["billing", "auth", "credentials"],
        maxRunsPerDay: 12,
        requireVerificationBeforeShip: true,
        updatedAt: "2026-01-05T09:00:00.000Z",
      });
      const proposed: Array<string> = [];
      const decisionsStub = (p: BotAutonomyPolicy) =>
        ({
          getAutonomyPolicy: () => Effect.succeed(p),
          consumeApprovedGrant: () => Effect.succeedNone,
          findPendingByActionClass: () => Effect.succeedNone,
          proposeDecision: (input: { actionClass: string }) =>
            Effect.sync(() => {
              proposed.push(input.actionClass);
              return { id: `dec-${proposed.length}` };
            }),
        }) as unknown as BotDecisionServiceModule.BotDecisionService["Service"];
      const serviceCalls: Array<string> = [];
      const gatedConnections = {
        searchToolsForBot: () => Effect.succeed(descriptors),
        callToolForBot: (input: { toolName: string }) =>
          Effect.sync(() => (serviceCalls.push(input.toolName), serviceCall)),
      };
      const callService = (p: BotAutonomyPolicy, toolName: string, serviceKey = "notion") =>
        handleBotMcpRequest({
          masterSecret,
          authorization: `Bearer ${mintBotMcpToken(masterSecret, botId)}`,
          knownBotIds: [botId],
          body: {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "bot_service_call",
              arguments: { serviceKey, toolName },
            },
          },
          runtime: {
            ...runtime([]),
            authorizeServiceCall: makeAuthorizeServiceCall(decisionsStub(p)),
          },
          connections: gatedConnections,
        });
      const structuredStatus = (reply: { body?: unknown }) =>
        (reply.body as { result: { structuredContent: { status: string } } }).result
          .structuredContent.status;

      // Mutating calls are blocked under co-build and co-pilot, auto-open a pending gate, and never reach the service.
      const coBuild = yield* callService(policy("co-build"), "update_page");
      assert.strictEqual(structuredStatus(coBuild), "approval_required");
      const coPilot = yield* callService(policy("co-pilot"), "update_page");
      assert.strictEqual(structuredStatus(coPilot), "approval_required");
      assert.deepStrictEqual(serviceCalls, []);
      const blockedText = (coPilot.body as { result: { content: Array<{ text: string }> } }).result
        .content[0]!.text;
      assert.include(blockedText, "Approval gate opened");
      const blockedDecisionId = (
        coPilot.body as {
          result: { structuredContent: { decisionId?: string } };
        }
      ).result.structuredContent.decisionId;
      assert.isString(blockedDecisionId);

      // Safe read-only lookups (including billing reads) are auto-allowed without nagging.
      const readOnly = yield* callService(policy("co-build"), "get_page");
      assert.strictEqual(structuredStatus(readOnly), "ok");
      const billingRead = yield* callService(policy("co-build"), "get_invoices", "billing");
      assert.strictEqual(structuredStatus(billingRead), "ok");
      assert.deepStrictEqual(serviceCalls, ["get_page", "get_invoices"]);

      // Autopilot blocks medium-risk mutating tools outside auto-allowed classes.
      const autopilotBlocked = yield* callService(policy("autopilot"), "update_page");
      assert.strictEqual(structuredStatus(autopilotBlocked), "approval_required");
      const autopilotAllowed = yield* callService(
        policy("autopilot", ["mcp:notion:update_page"]),
        "update_page",
      );
      assert.strictEqual(structuredStatus(autopilotAllowed), "ok");

      // High-risk and financial-spend tools always require approval, even when auto-allowed.
      const highRisk = yield* callService(
        policy("autopilot", ["mcp:notion:delete_page"]),
        "delete_page",
      );
      assert.strictEqual(structuredStatus(highRisk), "approval_required");
      const spendMoney = yield* callService(
        policy("autopilot", ["mcp:billing:charge_card"]),
        "charge_card",
        "billing",
      );
      assert.strictEqual(structuredStatus(spendMoney), "approval_required");

      // Sensitive secret/credential reads stay gated even when read-only.
      const secretRead = yield* callService(policy("autopilot"), "get_credentials", "auth");
      assert.strictEqual(structuredStatus(secretRead), "approval_required");
      assert.deepStrictEqual(serviceCalls, ["get_page", "get_invoices", "update_page"]);
      assert.include(proposed, "mcp:billing:charge_card");
      assert.include(proposed, "mcp:auth:get_credentials");
    }),
  );

  it.effect("rejects cockpit tools when the host does not support them", () =>
    Effect.gen(function* () {
      const reply = yield* request({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "bot_state", arguments: { action: "list" } },
      });
      assert.strictEqual((reply.body as { error: { code: number } }).error.code, -32000);
      const invalidAction = yield* request({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "bot_decision", arguments: { action: "resolve" } },
      });
      assert.strictEqual((invalidAction.body as { error: { code: number } }).error.code, -32602);
    }),
  );

  it.effect("reports metadata-only tool call telemetry through onToolCall", () =>
    Effect.gen(function* () {
      const telemetry: Array<BotSystemMcpToolCallTelemetry> = [];
      const onToolCall: BotSystemMcpToolCallReporter = (entry) =>
        Effect.sync(() => telemetry.push(entry));
      const telemetryRuntime: BotSystemMcpRuntime = {
        ...runtime([]),
        authorizeServiceCall: () => Effect.succeed({ allowed: false, reason: "needs approval" }),
      };
      const call = (id: number, name: string, args: Record<string, unknown>) =>
        handleBotMcpRequest({
          masterSecret,
          authorization: `Bearer ${mintBotMcpToken(masterSecret, botId)}`,
          knownBotIds: [botId],
          body: { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } },
          runtime: telemetryRuntime,
          connections,
          onToolCall,
        });

      yield* call(1, "bot_memory_recall", { query: "secret-query-text" });
      yield* call(2, "bot_memory_save", {});
      yield* call(3, "bot_service_call", {
        serviceKey: "notion",
        toolName: "refund_payment",
        arguments: { amount: 50 },
      });

      assert.strictEqual(telemetry.length, 3);
      const [recall, save, gated] = telemetry;
      assert.strictEqual(recall?.outcome, "ok");
      assert.strictEqual(recall?.toolName, "bot_memory_recall");
      assert.strictEqual(recall?.botId, botId);
      assert.strictEqual(typeof recall?.durationMs, "number");
      assert.strictEqual(save?.outcome, "error");
      assert.strictEqual(gated?.outcome, "approval_required");
      assert.strictEqual(gated?.serviceKey, "notion");
      assert.strictEqual(gated?.targetToolName, "refund_payment");
      // Raw tool arguments never leak into telemetry.
      assert.strictEqual(JSON.stringify(telemetry).includes("secret-query-text"), false);
      assert.strictEqual(JSON.stringify(telemetry).includes("amount"), false);
    }),
  );
});
