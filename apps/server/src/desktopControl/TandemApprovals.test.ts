import { assert, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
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
