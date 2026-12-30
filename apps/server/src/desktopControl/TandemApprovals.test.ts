import { assert, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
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
import * as ServerSettings from "../serverSettings.ts";
import * as TandemApprovals from "./TandemApprovals.ts";

const THREAD = ThreadId.make("thread:bubble");
/** A tool under the name of one that sends. */
const SendToolkit = Toolkit.make(
  Tool.make("t3_messaging_send", {
    parameters: Schema.Struct({ text: Schema.String }),
    success: Schema.Struct({ sent: Schema.Boolean }),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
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
    const undone = yield* Ref.make(0);
    const approvals = yield* TandemApprovals.TandemApprovals;
    yield* approvals.serve({
      check: ({ threadId, action, tool }) => {
        assert.deepStrictEqual([threadId, action, tool], [THREAD, "send", "t3_messaging_send"]);
        return Ref.get(verdict);
      },
      undone: () => Ref.update(undone, (count) => count + 1),
      declined: () => Effect.void,
    });
    const handlers = McpToolAccess.toLayer(SendToolkit, {
      t3_messaging_send: McpToolAccess.reads(({ text }) =>
        text === "Nobody" || text === "Lost"
          ? Effect.fail(
              new OrchestratorMcpFailure({
                code: text === "Nobody" ? "invalid_request" : "orchestration_error",
                message: text,
              }),
            )
          : Ref.update(sent, (count) => count + 1).pipe(Effect.as({ sent: true })),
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
      assert.strictEqual(yield* Ref.get(undone), 0);
      yield* server.callTool({ name: "t3_messaging_send", arguments: { text: "Nobody" } });
      assert.strictEqual(yield* Ref.get(undone), 1);
      // It may have gone out before Ping stopped answering.
      yield* server.callTool({ name: "t3_messaging_send", arguments: { text: "Lost" } });
      assert.strictEqual(yield* Ref.get(undone), 1);
      yield* server
        .callTool({ name: "t3_messaging_send", arguments: { txt: "Late" } })
        .pipe(Effect.exit);
      assert.strictEqual(yield* Ref.get(undone), 2);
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
const FILES = { enabled: true, transport: { type: "stdio" as const, command: "files" } };
const PROJECT = ProjectId.make("has-own");
const REMEMBERED = {
  projectId: PROJECT,
  instanceId: ProviderInstanceId.make("codex"),
  server: "t3-code" as const,
  tool: "t3_messaging_send",
};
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
      undone: () => Effect.void,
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
      const server1 = { files: FILES };
      assert.isTrue(yield* refuses("t3_thread_send", { ...send, environmentId: box }));
      // Here, the service knows the target and checks for itself.
      assert.isFalse(yield* refuses("t3_thread_send", send));
      assert.isFalse(
        yield* refuses("t3_thread_send", { ...send, environmentId: caller.environmentId }),
      );
      const inProject = (project: string, entry: unknown) => ({
        projectSettingsOverrides: { [project]: entry },
      });
      const checkedIn = (patches: Record<string, Record<string, unknown>>) =>
        Effect.map(
          Effect.filter(Object.entries(patches), ([, patch]) => settings(patch)),
          (refused) => refused.map(([name]) => name),
        );
      const headers = [
        {
          name: "Authorization",
          value: { secretRef: "r1" },
          sensitive: true,
          valueRedacted: false,
        },
      ];
      const changing = {
        "adds a server": { mcpServers: server1 },
        "adds one with a secret from the user's card": {
          mcpServers: { web: { transport: { type: "http", url: "https://mcp.example", headers } } },
        },
        "adds one whose address is secret": {
          mcpServers: { web: { transport: { type: "http", url: { secretRef: "r1" } } } },
        },
        "adds one to a project": inProject("p", { mcpServers: server1 }),
        "sets a project's": { setProjectMcpServer: { projectId: "p", name: "web", server: FILES } },
        "removes a project's": { removeProjectMcpServer: { projectId: "has-own", name: "files" } },
        "removes a project's settings": inProject("has-own", null),
        "empties a project's settings": inProject("has-own", {}),
        "replaces them without its servers": inProject("has-own", {
          responseStreamingMode: "paragraph",
        }),
        "turns an agent's own server on": { setAgentMcpServerOff: { name: "slack", off: false } },
        "turns all of those on": { disabledAgentMcpServers: [] },
        "forgets a remembered approval": { revokeCodexMcpToolApprovals: [REMEMBERED] },
        "ends the live session": { tandemLiveSession: false },
        "ends desktop control": { enableDesktopControl: false },
      };
      assert.deepStrictEqual(yield* checkedIn(changing), Object.keys(changing));
      assert.deepStrictEqual(
        yield* checkedIn({
          "another setting": { tandemAnswerOnScreen: true },
          "another setting of a project": inProject("p", { responseStreamingMode: "paragraph" }),
          "a project without settings": inProject("p", null),
          "a project's servers as they are": inProject("has-own", {
            mcpServers: { files: FILES },
            responseStreamingMode: "paragraph",
          }),
          "what is on already": { tandemLiveSession: true, enableDesktopControl: true },
          "what is off already": { setAgentMcpServerOff: { name: "slack", off: true } },
          "when a server starts": { setMcpServerEager: { name: "files", eager: true } },
          // The settings tool leaves this one out.
          "remembers an approval": {
            rememberCodexMcpToolApproval: { ...REMEMBERED, tool: "t3_project_delete" },
          },
        }),
        [],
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
          Layer.provide(
            ServerSettings.layerTest({
              enableDesktopControl: true,
              tandemLiveSession: true,
              disabledAgentMcpServers: ["slack"],
              codexMcpToolApprovals: [REMEMBERED],
              projectSettingsOverrides: { [PROJECT]: { mcpServers: { files: FILES } } },
            }),
          ),
        ),
      ),
    );
    assert.deepStrictEqual(yield* Ref.get(checked), [
      "t3_thread_send: send",
      ...Array.from({ length: 14 }, () => "t3_settings_update: change-access"),
    ]);
  }).pipe(Effect.provide(TandemApprovals.layer)),
);
