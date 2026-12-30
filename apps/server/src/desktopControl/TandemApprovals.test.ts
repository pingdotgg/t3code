import { assert, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import * as TandemApprovals from "./TandemApprovals.ts";

const THREAD = ThreadId.make("thread:bubble");
/** A tool under the name of one that sends. */
const SendToolkit = Toolkit.make(
  Tool.make("t3_messaging_send", {
    parameters: Schema.Struct({ text: Schema.String }),
    success: Schema.Struct({ sent: Schema.Boolean }),
  }),
);
const caller: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: "bubble",
  thread: {
    threadId: THREAD,
    providerSessionId: "session",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
};
const clientInfo = { name: "bubble", version: "1" };
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo,
  initializePayload: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo },
  getClient: Effect.die("unused"),
});

it.effect("keeps a sending tool from running until the session says it is approved", () =>
  Effect.gen(function* () {
    const sent = yield* Ref.make(0);
    const verdict = yield* Ref.make<TandemApprovals.Verdict>("refused");
    const approvals = yield* TandemApprovals.TandemApprovals;
    yield* approvals.serve({
      check: ({ threadId, action, tool }) => {
        assert.deepStrictEqual([threadId, action, tool], [THREAD, "send", "t3_messaging_send"]);
        return Ref.get(verdict);
      },
      declined: () => Effect.void,
    });
    const handlers = McpToolAccess.toLayer(SendToolkit, {
      t3_messaging_send: McpToolAccess.reads(() =>
        Ref.update(sent, (count) => count + 1).pipe(Effect.as({ sent: true })),
      ),
    });
    yield* Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const call = server.callTool({ name: "t3_messaging_send", arguments: { text: "Late" } });
      const refused = yield* call;
      assert.isTrue("isError" in refused && refused.isError);
      assert.strictEqual(yield* Ref.get(sent), 0);
      yield* Ref.set(verdict, "approved");
      yield* call;
      assert.strictEqual(yield* Ref.get(sent), 1);
    }).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, caller),
      Effect.provideService(McpSchema.McpServerClient, client),
      Effect.provide(
        McpHttpServer.toolkitRegistration(SendToolkit, handlers).pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        ),
      ),
    );
  }).pipe(Effect.provide(TandemApprovals.layer)),
);

const box = EnvironmentId.make("environment-box");
const CallsToolkit = Toolkit.make(
  Tool.make("t3_thread_send", {
    parameters: Schema.Struct({
      environmentId: OrchestratorMcpEnvironmentTarget,
      message: Schema.String,
    }),
    success: Schema.Struct({ in: Schema.String }),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
  }),
  Tool.make("t3_settings_update", {
    parameters: Schema.Struct({ patch: Schema.Record(Schema.String, Schema.Unknown) }),
    success: Schema.Struct({ in: Schema.String }),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
  }),
);
const here = () => Effect.succeed({ in: "here" });

it.effect("checks a send to a linked machine, and only the settings that change access", () =>
  Effect.gen(function* () {
    const checked = yield* Ref.make<ReadonlyArray<string>>([]);
    const approvals = yield* TandemApprovals.TandemApprovals;
    yield* approvals.serve({
      check: ({ action, tool }) =>
        Ref.update(checked, (all) => [...all, `${tool}: ${action}`]).pipe(
          Effect.as("refused" as const),
        ),
      declined: () => Effect.void,
    });
    yield* Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const refuses = (name: string, input: Record<string, unknown>) =>
        Effect.map(
          server.callTool({ name, arguments: input }),
          (result) => "isError" in result && result.isError === true,
        );
      const send = { message: "Fix it" };
      const settings = (patch: Record<string, unknown>) => refuses("t3_settings_update", { patch });
      const server1 = { files: { transport: { type: "stdio", command: "files" } } };
      assert.isTrue(yield* refuses("t3_thread_send", { ...send, environmentId: box }));
      // Here, the service knows the target and checks for itself.
      assert.isFalse(yield* refuses("t3_thread_send", send));
      assert.isFalse(
        yield* refuses("t3_thread_send", { ...send, environmentId: caller.environmentId }),
      );
      assert.isTrue(yield* settings({ mcpServers: server1 }));
      assert.isTrue(yield* settings({ projectSettingsOverrides: { p: { mcpServers: server1 } } }));
      assert.isTrue(yield* settings({ tandemLiveSession: false }));
      assert.isTrue(yield* settings({ enableDesktopControl: false }));
      assert.isFalse(yield* settings({ tandemAnswerOnScreen: true }));
      assert.isFalse(
        yield* settings({ projectSettingsOverrides: { p: { responseStreamingMode: "off" } } }),
      );
    }).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, caller),
      Effect.provideService(McpSchema.McpServerClient, client),
      Effect.provide(
        McpHttpServer.toolkitRegistration(
          CallsToolkit,
          McpToolAccess.toLayer(CallsToolkit, {
            t3_thread_send: McpToolAccess.reads(here),
            t3_settings_update: McpToolAccess.reads(here),
          }),
        ).pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        ),
      ),
    );
    assert.deepStrictEqual(yield* Ref.get(checked), [
      "t3_thread_send: send",
      "t3_settings_update: change-access",
      "t3_settings_update: change-access",
      "t3_settings_update: change-access",
      "t3_settings_update: change-access",
    ]);
  }).pipe(Effect.provide(TandemApprovals.layer)),
);
