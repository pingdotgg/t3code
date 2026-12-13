import { expect, it } from "@effect/vitest";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DeviceId,
  EnvironmentId,
  OrchestratorMcpFailure,
  PreviewTabId,
  ProjectId,
  ProviderInstanceId,
  ProviderInteractionMode,
  RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { McpSchema, McpServer, Tool, Toolkit } from "effect/ai";
import { HttpBody, HttpClient, HttpClientRequest, HttpRouter, HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";

import * as AssetSigner from "../assets/AssetSigner.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as McpOAuth from "../auth/McpOAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as DeviceService from "../device/DeviceService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { FEEDBACK_CLI_CLIENT_LABEL } from "../feedback/FeedbackReport.ts";
import * as Feedback from "../feedback/FeedbackService.ts";
import * as GitManager from "../git/GitManager.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as PullRequestReviewGuideService from "../pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import { advertisedJsonSchema } from "./advertisedJsonSchema.ts";
import * as McpClientInput from "./McpClientInput.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import * as PreviewAutomationBroker from "./PreviewAutomationBroker.ts";
import {
  makeClientScope,
  makeLiveThreadsLayer,
  makeMcpHttpClient,
  makeMcpTransportLayer,
  makeThreadScope,
  recordSpans,
  serveMcpHttp,
  serviceLayer,
} from "./mcpTestHarness.ts";
import * as FeedbackHandlers from "./toolkits/feedback/handlers.ts";
import { FeedbackToolkit } from "./toolkits/feedback/tools.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import { PreviewToolkit } from "./toolkits/preview/tools.ts";
import { PreviewControlsToolkit } from "./toolkits/previewControls/tools.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";

const environmentId = EnvironmentId.make("environment-mcp-test");
const threadId = ThreadId.make("thread-mcp-test");
const alternateTabId = PreviewTabId.make("tab-mcp-alternate");
const tinyPng =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
const decodeJsonText = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decodeModeLimitEnvelope = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      result: Schema.Struct({ content: Schema.Array(Schema.Struct({ text: Schema.String })) }),
    }),
  ),
);
const decodeModeLimitOutcome = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Union([Schema.Struct({ modes: Schema.String }), Schema.Struct({ code: Schema.String })]),
  ),
);

const invocation = makeThreadScope(threadId, {
  environmentId,
  requestNamespace: "provider-session-mcp-test",
  providerSessionId: "provider-session-mcp-test",
  capabilities: ["preview"],
});
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});
const layerTest = McpHttpServer.layerPreviewToolkit.pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provideMerge(makeLiveThreadsLayer()),
  Layer.provideMerge(PreviewAutomationBroker.layer),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-http-server-test-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const snapshotResult = {
  url: "http://example.test/",
  title: "Example",
  loading: false,
  visibleText: "Example",
  accessibilityTree: {},
  consoleEntries: [],
  networkEntries: [],
  actionTimeline: [],
  screenshot: {
    mimeType: "image/png",
    data: Buffer.from("png").toString("base64"),
    width: 10,
    height: 5,
  },
};

const serveSnapshots = Effect.fn("McpHttpServerTest.serveSnapshots")(function* (
  clientId: string,
  responder:
    | Record<string, unknown>
    | ((request: {
        readonly operation: string;
        readonly tabId?: unknown;
        readonly threadId: unknown;
        readonly input: unknown;
      }) => unknown),
) {
  const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  const connected = yield* Deferred.make<void>();
  const inputs: Array<unknown> = [];
  const events = yield* broker.connect({ clientId, environmentId });
  yield* Stream.runForEach(events, (event) => {
    if (event.type === "connected") return Deferred.succeed(connected, undefined);
    inputs.push(event.request.input);
    const result = typeof responder === "function" ? responder(event.request) : responder;
    return broker.respond({
      clientId,
      connectionId: event.connectionId,
      requestId: event.request.requestId,
      ok: true,
      result,
    });
  }).pipe(Effect.forkScoped);
  yield* Deferred.await(connected);
  return inputs;
});

const callTool = Effect.fn("McpHttpServerTest.callTool")(function* (
  name: string,
  args: Record<string, unknown>,
  scope: McpInvocationContext.McpInvocationScope = invocation,
) {
  const server = yield* McpServer.McpServer;
  return yield* server
    .callTool({ name, arguments: args })
    .pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      Effect.provideService(McpSchema.McpServerClient, client),
    );
});

const callSnapshot = (args: Record<string, unknown>) => callTool("preview_snapshot", args);

const layerRecordingTools = (calls: Array<unknown>) => {
  const RecordingToolkit = Toolkit.make(
    OrchestratorToolkit.tools.delegate_task,
    OrchestratorToolkit.tools.t3_thread_list,
    OrchestratorToolkit.tools.t3_thread_read,
    OrchestratorToolkit.tools.t3_thread_wait,
    ProjectToolkit.tools.t3_project_list,
    ProjectToolkit.tools.t3_project_update,
    ThreadToolkit.tools.t3_queue,
    PreviewControlsToolkit.tools.t3_preview_list,
    ProjectToolkit.tools.t3_thread_launch,
  );
  const record = McpToolAccess.reads((params: unknown) =>
    Effect.sync(() => calls.push(params)).pipe(
      Effect.andThen(
        Effect.fail(new OrchestratorMcpFailure({ code: "thread_not_found", message: "Recorded." })),
      ),
    ),
  );
  return McpHttpServer.toolkitRegistration(
    RecordingToolkit,
    McpToolAccess.toLayer(RecordingToolkit, {
      delegate_task: record,
      t3_thread_list: record,
      t3_thread_read: record,
      t3_thread_wait: record,
      t3_project_list: record,
      t3_project_update: record,
      t3_queue: record,
      t3_preview_list: record,
      t3_thread_launch: record,
    }),
  ).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(
      Layer.mergeAll(
        makeLiveThreadsLayer(),
        serviceLayer(OrchestratorMcpService.OrchestratorMcpService),
        serviceLayer(ProjectService.ProjectService),
        serviceLayer(PreviewManager.PreviewManager),
        PreviewAutomationBroker.layer.pipe(Layer.provide(NodeCrypto.layer)),
        serviceLayer(ThreadLaunchService.ThreadLaunchService),
        serviceLayer(ManagedProjectFolders.ManagedProjectFolders, {
          namedProjectsRoot: process.cwd(),
        }),
        serviceLayer(GitVcsDriver.GitVcsDriver),
        ServerSettings.layerTest(),
        DocumentText.layer,
        ProviderRegistry.layerEmpty,
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-http-server-test-" }),
        NodeCrypto.layer,
      ),
    ),
    Layer.provideMerge(NodeServices.layer),
  );
};

const pullRequestToolkitDeps = (
  servesProject: PullRequestService.PullRequestService["Service"]["servesProject"],
  getThreadShell: ProjectionStore.ProjectionStoreV2["Service"]["getThreadShell"],
) =>
  Layer.mergeAll(
    makeLiveThreadsLayer(),
    serviceLayer(ProjectService.ProjectService),
    serviceLayer(PullRequestReviewGuideService.PullRequestReviewGuideService),
    serviceLayer(PullRequestService.PullRequestService, { servesProject }),
    serviceLayer(GitManager.GitManager),
    serviceLayer(WorkspaceFolders.WorkspaceFolders),
    serviceLayer(Orchestrator.OrchestratorV2),
    serviceLayer(ProjectionStore.ProjectionStoreV2, { getThreadShell }),
    NodeServices.layer,
    NodeCrypto.layer,
  );

it.effect.each([
  { mode: "default", input: {}, images: false },
  { mode: "explicit image", input: { includeImage: true }, images: true },
])("returns fresh $mode snapshots on repeated MCP calls", ({ input, images }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const page = {
        url: "http://example.test/",
        loading: false,
        visibleText: "Save your changes",
        accessibilityTree: { role: "document", name: "Example" },
        consoleEntries: [],
        networkEntries: [],
        actionTimeline: [],
      };
      const screenshot = { mimeType: "image/png", width: 1, height: 1 };
      let requests = 0;
      yield* serveSnapshots("mcp-image-option-client", (request) => {
        requests += 1;
        expect(request).toMatchObject({ operation: "snapshot", tabId: alternateTabId, threadId });
        expect(request.input).toEqual(images && requests !== 7 ? {} : { pixelsRequired: false });
        return {
          ...page,
          title: `Snapshot ${requests}`,
          screenshot:
            images || requests === 7 ? { ...screenshot, data: tinyPng } : { width: 1, height: 1 },
        };
      });

      for (const call of [1, 2, 3, 4, 5, 6]) {
        const snapshot = yield* callSnapshot({ ...input, tabId: alternateTabId });
        const metadata = { ...page, title: `Snapshot ${call}`, screenshot };
        const { accessibilityTree: _tree, ...boundedMetadata } = metadata;
        expect(snapshot.isError).toBe(false);
        expect(snapshot.structuredContent).toEqual({
          ...boundedMetadata,
          omitted: ["accessibilityTree (use preview_evaluate)"],
        });
        const [identity, text, ...rest] = snapshot.content;
        expect(identity?.type === "text" ? decodeJsonText(identity.text) : null).toEqual({
          url: page.url,
        });
        expect(text?.type === "text" ? decodeJsonText(text.text) : null).toEqual(boundedMetadata);
        expect(rest).toEqual([
          {
            type: "text",
            text: "Snapshot text was bounded. Omitted: accessibilityTree (use preview_evaluate).",
          },
          ...(images
            ? [
                {
                  type: "image",
                  mimeType: "image/png",
                  data: new Uint8Array(Buffer.from(tinyPng, "base64")),
                },
              ]
            : []),
        ]);
      }

      const nextDefault = yield* callSnapshot({ tabId: alternateTabId });
      expect(nextDefault.content.map((content) => content.type)).toEqual(["text", "text", "text"]);
      expect(nextDefault.structuredContent).toMatchObject({ title: "Snapshot 7", screenshot });
      expect(nextDefault.structuredContent).not.toHaveProperty("accessibilityTree");
      expect(requests).toBe(7);
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("saves the uncapped screenshot while the agent sees the capped one", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const full =
        "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAAAAABX3VL4AAAADklEQVR4nGNgYGBgYAAAAAYAAXKCmeoAAAAASUVORK5CYII=";
      yield* serveSnapshots("mcp-save-client", (request) => {
        expect(request.input).toEqual({ fullScreenshot: true });
        return {
          ...snapshotResult,
          screenshot: { mimeType: "image/png", data: tinyPng, width: 1, height: 1 },
          fullScreenshot: { data: full, width: 2, height: 2 },
        };
      });

      const snapshot = yield* callSnapshot({
        tabId: alternateTabId,
        save: true,
        includeImage: true,
      });
      const { screenshotPath } = snapshot.structuredContent as { readonly screenshotPath: string };
      const saved = yield* (yield* FileSystem.FileSystem).readFile(screenshotPath);

      expect(Buffer.from(saved).toString("base64")).toBe(full);
      expect(snapshot.structuredContent).not.toHaveProperty("fullScreenshot");
      expect(snapshot.content.at(-1)).toEqual({
        type: "image",
        mimeType: "image/png",
        data: new Uint8Array(Buffer.from(tinyPng, "base64")),
      });
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("keeps screenshot results only for provider instances that recover them", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      yield* serveSnapshots("mcp-capture-client", {
        ...snapshotResult,
        screenshot: { mimeType: "image/png", data: tinyPng, width: 1, height: 1 },
      });
      const args = { tabId: alternateTabId, includeImage: true };

      yield* callSnapshot(args);
      expect(yield* sessions.takeToolResult(threadId, "preview_snapshot", args)).toBeUndefined();

      yield* sessions.recoversToolResultImages(invocation.thread.providerInstanceId);
      yield* callSnapshot(args);
      expect(yield* sessions.takeToolResult(threadId, "preview_snapshot", args)).toMatchObject({
        content: [{ type: "image", mimeType: "image/png", data: tinyPng }],
        structuredContent: {
          url: snapshotResult.url,
          screenshot: { mimeType: "image/png", width: 1, height: 1 },
        },
      });
    }),
  ).pipe(Effect.provide(layerTest.pipe(Layer.provideMerge(McpProviderSessions.layer)))),
);

it.effect("refuses preview tools to a client outside a thread before they run", () =>
  Effect.gen(function* () {
    const readOnly = makeClientScope("session-1", {
      environmentId,
      access: "read-only",
      capabilities: ["preview"],
    });
    const click = yield* callTool(
      "preview_act",
      { action: "click", locator: "text=Send" },
      readOnly,
    ).pipe(Effect.flip);
    expect(click.message).toContain("Tool 'preview_act' not found");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("advertises the compact input schema for every registered tool", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const tools: Record<string, Tool.Any> = PreviewToolkit.tools;
    expect(server.tools.length).toBe(Object.keys(tools).length);
    for (const { tool } of server.tools) {
      expect(tool.inputSchema, tool.name).toEqual(advertisedJsonSchema(tools[tool.name]!));
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("checks each preview_act action against that action's own input", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const inputs = yield* serveSnapshots("mcp-act-client", {});
      expect((yield* callTool("preview_act", { action: "press" })).isError).toBe(true);
      expect(inputs).toEqual([]);

      const click = yield* callTool("preview_act", {
        action: "click",
        locator: "text=Send",
        key: "Enter",
      });
      expect(click.isError).toBe(false);
      expect(inputs[0]).toEqual({ locator: "text=Send" });

      yield* callTool("preview_act", { action: "type", selector: "#name", text: "Ada" });
      expect(inputs.at(-2)).toEqual({ selector: "#name", text: "Ada" });
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("decodes null optional arguments the way it decodes omitted ones", () => {
  const calls: Array<unknown> = [];
  return Effect.gen(function* () {
    const thread = { threadId: "thread-null-arguments" };
    yield* callTool("t3_thread_read", thread);
    yield* callTool("t3_thread_read", { ...thread, afterPosition: null, view: null });
    yield* callTool("delegate_task", { task: "Inspect", target: {} });
    yield* callTool("delegate_task", { task: "Inspect", title: null, target: { model: null } });
    yield* callTool("t3_project_update", { projectId: "project-1", projectIcon: null });

    expect(calls).toHaveLength(5);
    expect(calls[1]).toEqual(calls[0]);
    expect(calls[3]).toEqual(calls[2]);
    expect(calls[4]).toStrictEqual({ projectId: "project-1", projectIcon: null });
  }).pipe(Effect.provide(layerRecordingTools(calls)));
});

it.effect("decodes a JSON-stringified delegate target as the same object", () => {
  const calls: Array<unknown> = [];
  return Effect.gen(function* () {
    const task = "Inspect";
    const target = {
      providerInstanceId: "codex",
      model: "gpt-6.2-sol",
      options: { reasoningEffort: "medium" },
    };
    yield* callTool("delegate_task", { task, target });
    yield* callTool("delegate_task", { task, target: JSON.stringify(target) });

    for (const invalidTarget of ["{model:", '{"model":42}']) {
      const error = yield* Effect.flip(callTool("delegate_task", { task, target: invalidTarget }));
      expect(error).toBeInstanceOf(McpSchema.InvalidParams);
    }
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual({
      task,
      target: { ...target, options: [{ id: "reasoningEffort", value: "medium" }] },
    });
    expect(calls[1]).toEqual(calls[0]);
  }).pipe(Effect.provide(layerRecordingTools(calls)));
});

it.effect("rejects arguments a tool does not declare instead of dropping them", () => {
  const calls: Array<unknown> = [];
  return Effect.gen(function* () {
    const launch = yield* Effect.flip(
      callTool("t3_thread_launch", { title: "Repro", scratch: true, prompt: "say hi" }),
    );
    const wait = yield* Effect.flip(
      callTool("t3_thread_wait", { threadId: "thread-excess-arguments", timeout: 5_000 }),
    );
    expect(calls).toEqual([]);
    expect(launch.message).toContain('Unknown argument "prompt"');
    expect(wait.message).toContain('Unknown argument "timeout"');
  }).pipe(Effect.provide(layerRecordingTools(calls)));
});

it.effect(
  "clamps t3_thread_read page sizes above their maximum instead of rejecting the call",
  () => {
    const calls: Array<unknown> = [];
    return Effect.gen(function* () {
      const thread = { threadId: "thread-clamped-arguments" };
      // Codex never shows the model these bounds, so an over-large page must still read.
      yield* callTool("t3_thread_read", {
        ...thread,
        limit: 150,
        runLimit: 80,
        maxCharsPerItem: 60_000,
      });
      yield* callTool("t3_thread_read", {
        ...thread,
        limit: 100,
        runLimit: 50,
        maxCharsPerItem: 20_000,
      });
      yield* callTool("t3_thread_read", { ...thread, limit: 7, runLimit: 1, maxCharsPerItem: 1 });
      expect(calls).toEqual([
        { ...thread, limit: 100, runLimit: 50, maxCharsPerItem: 20_000 },
        { ...thread, limit: 100, runLimit: 50, maxCharsPerItem: 20_000 },
        { ...thread, limit: 7, runLimit: 1, maxCharsPerItem: 1 },
      ]);
    }).pipe(Effect.provide(layerRecordingTools(calls)));
  },
);

it.effect("bounds large ARIA trees without dropping every server locator", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const accessibilityTree = Array.from(
        { length: 2_000 },
        (_, i) => `- button "删除 ${i}" [ref=t3-snapshot-e${i}]`,
      ).join("\n");
      const visibleText = Array.from({ length: 700 }, (_, i) => `Row ${i} value`).join("\n");
      yield* serveSnapshots("mcp-large-server-refs", {
        ...snapshotResult,
        visibleText,
        accessibilityTree,
      });
      const result = yield* callSnapshot({ includeImage: false });
      expect(result.isError).toBe(false);
      const metadata = result.structuredContent as {
        accessibilityTree: string;
        visibleText: string;
      };
      expect(metadata.visibleText.slice(0, 1_000)).toBe(visibleText.slice(0, 1_000));
      expect(metadata.accessibilityTree).toContain("[ref=t3-snapshot-e0]");
      expect(metadata.accessibilityTree.length).toBeLessThan(accessibilityTree.length);
      const body = result.content[1];
      expect(Buffer.byteLength(body?.type === "text" ? body.text : "", "utf8")).toBeLessThanOrEqual(
        McpHttpServer.MAX_SNAPSHOT_TEXT_BYTES,
      );
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("keeps the snapshot text under the agent's output ceiling", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const oversized = {
        ...snapshotResult,
        visibleText: "/Users/theo/Code/project\nClaude, Codex · 79 threads\n".repeat(600),
        accessibilityTree: { nodes: Array.from({ length: 2_000 }, (_, i) => ({ nodeId: `${i}` })) },
        consoleEntries: Array.from({ length: 100 }, (_, i) => ({
          level: "log",
          text: `entry ${i}`,
          timestamp: "t",
        })),
      };
      yield* serveSnapshots("mcp-bounded-client", oversized);
      const snapshot = yield* callSnapshot({ includeImage: false });

      expect(snapshot.isError).toBe(false);
      const [identity, text, notice] = snapshot.content;
      expect(identity?.type === "text" ? decodeJsonText(identity.text) : null).toEqual({
        url: oversized.url,
      });
      expect(text?.type).toBe("text");
      const body = text?.type === "text" ? text.text : "";
      expect(Buffer.byteLength(body, "utf8")).toBeLessThanOrEqual(
        McpHttpServer.MAX_SNAPSHOT_TEXT_BYTES,
      );
      const parsed = decodeJsonText(body) as {
        readonly accessibilityTree?: unknown;
        readonly visibleText: string;
        readonly consoleEntries: ReadonlyArray<{ readonly text: string }>;
      };
      expect(parsed.accessibilityTree).toBeUndefined();
      expect(parsed.visibleText.length).toBeLessThanOrEqual(8_001);
      expect(parsed.consoleEntries).toHaveLength(40);
      expect(parsed.consoleEntries[0]?.text).toBe("entry 60");
      expect(notice?.type === "text" ? notice.text : "").toContain("accessibilityTree");
      expect(notice?.type === "text" ? notice.text : "").toContain("60 older console entries");
      expect(snapshot.structuredContent).toEqual({
        ...parsed,
        omitted: expect.arrayContaining(["60 older console entries"]),
      });
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect(
  "a tool asks a sessionless client for approval and reads the answer on the next call",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const token = "providerTokenWithoutDots";
        const scope = makeThreadScope(ThreadId.make("thread-provider"), {
          environmentId,
          requestNamespace: "provider-session",
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        });
        const AskToolkit = Toolkit.make(
          Tool.make("ask", {
            description: "Asks for approval.",
            success: Schema.Struct({ answer: Schema.String }),
          }),
        );
        let runs = 0;
        const mcp = yield* serveMcpHttp(
          makeMcpTransportLayer(
            McpHttpServer.toolkitRegistration(
              AskToolkit,
              McpToolAccess.toLayer(AskToolkit, {
                ask: McpToolAccess.reads(() =>
                  Effect.sync(() => runs++).pipe(
                    Effect.andThen(
                      McpClientInput.askApproval({
                        key: "go",
                        state: "state-1",
                        message: "Run it?",
                      }),
                    ),
                    Effect.map((answer) => ({ answer })),
                  ),
                ),
              }),
            ),
            { threadTokens: new Map([[token, scope]]) },
          ),
        );
        const call = (clientCapabilities: object, continuation: object = {}) =>
          mcp
            .post2026(
              token,
              "tools/call",
              { name: "ask", arguments: {}, ...continuation },
              { clientCapabilities, headers: { "mcp-name": "ask" } },
            )
            .pipe(
              Effect.flatMap((response) => response.json),
              Effect.map((body) => (body as { readonly result: Record<string, unknown> }).result),
            );
        const canAsk = { elicitation: { form: {} } };
        const answer = (action: string, requestState: string) =>
          call(canAsk, { inputResponses: { go: { action } }, requestState });

        expect(yield* call(canAsk)).toMatchObject({
          resultType: "input_required",
          requestState: "state-1",
          inputRequests: {
            go: {
              method: "elicitation/create",
              params: {
                mode: "form",
                message: "Run it?",
                requestedSchema: { type: "object", properties: {} },
              },
            },
          },
        });
        expect(yield* answer("accept", "state-1")).toMatchObject({
          structuredContent: { answer: "accepted" },
        });
        expect(yield* answer("decline", "state-1")).toMatchObject({
          structuredContent: { answer: "declined" },
        });
        // An answer given for another state is not an answer to this question.
        expect(yield* answer("accept", "state-0")).toMatchObject({ resultType: "input_required" });
        expect(yield* call({})).toMatchObject({ structuredContent: { answer: "unavailable" } });
        // A client that takes only URL requests cannot show this one.
        expect(yield* call({ elicitation: { url: {} } })).toMatchObject({
          structuredContent: { answer: "unavailable" },
        });
        expect(runs).toBe(6);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("answers 2026-07-28 discovery and keeps 2025-06-18 as the initialize fallback", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const token = "providerTokenWithoutDots";
      const scope = makeThreadScope(ThreadId.make("thread-provider"), {
        environmentId,
        requestNamespace: "provider-session",
      });
      const ProbeToolkit = Toolkit.make(
        Tool.make("probe", {
          description: "Reports success.",
          success: Schema.Struct({ ok: Schema.Boolean }),
        }),
      );
      const mcp = yield* serveMcpHttp(
        makeMcpTransportLayer(
          McpHttpServer.toolkitRegistration(
            ProbeToolkit,
            McpToolAccess.toLayer(ProbeToolkit, {
              probe: McpToolAccess.reads(() => Effect.succeed({ ok: true })),
            }),
          ),
          { threadTokens: new Map([[token, scope]]) },
        ),
      );

      const discoverResponse = yield* mcp.post2026(token, "server/discover", {}, { id: 1 });
      expect(discoverResponse.status).toBe(200);
      expect(
        ((yield* discoverResponse.json) as { result: { supportedVersions: ReadonlyArray<string> } })
          .result.supportedVersions,
      ).toEqual(expect.arrayContaining(["2026-07-28", "2025-06-18"]));

      const toolsResponse = yield* mcp.post2026(token, "tools/list", {}, { id: 3 });
      expect(toolsResponse.status).toBe(200);
      const tools = (yield* toolsResponse.json) as {
        error?: unknown;
        result: { tools: ReadonlyArray<{ name: string }> };
      };
      expect(tools.error).toBeUndefined();
      expect(tools.result.tools).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: "probe" })]),
      );

      // The Go MCP SDK sends this without request metadata, though 2026-07-28 does not define it.
      const rootsChanged = (
        targetClient: HttpClient.HttpClient,
        message: object = {},
        headers: Record<string, string> = {},
      ) =>
        targetClient.post("/mcp", {
          headers: {
            accept: "application/json, text/event-stream",
            "mcp-method": "notifications/roots/list_changed",
            "mcp-protocol-version": "2026-07-28",
            ...headers,
          },
          body: HttpBody.text(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "notifications/roots/list_changed",
              params: {},
              ...message,
            }),
            "application/json",
          ),
        });
      const bearer = mcp.callBearer(token);
      const acknowledged = yield* rootsChanged(bearer);
      expect(acknowledged.status).toBe(202);
      expect(yield* acknowledged.text).toBe("");
      expect((yield* rootsChanged(mcp.httpClient)).status).toBe(401);
      expect((yield* rootsChanged(bearer, { id: 7 })).status).toBe(400);
      expect((yield* rootsChanged(bearer, {}, { origin: "https://example.com" })).status).toBe(403);

      const init = yield* mcp.initialize(token, {}, "2099-01-01");
      expect(init.status).toBe(200);
      expect(
        ((yield* init.json) as { result: { protocolVersion: string } }).result.protocolVersion,
      ).toBe("2025-06-18");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("admits provider and OAuth client credentials and points only clients at OAuth", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const providerToken = "providerTokenWithoutDots";
      const clientToken = "client-payload.client-signature";
      const providerScope = makeThreadScope(ThreadId.make("thread-provider"), {
        environmentId,
        requestNamespace: "provider-session",
      });
      const clientScope = makeClientScope("session-1", { environmentId, access: "auto" });
      const seen: Array<McpInvocationContext.McpInvocationScope> = [];
      const ProbeToolkit = Toolkit.make(
        Tool.make("probe", {
          description: "Reports the caller.",
          success: Schema.Struct({ ok: Schema.Boolean }),
          failure: OrchestratorMcpFailure,
          failureMode: "return",
          dependencies: [McpInvocationContext.McpInvocationContext],
        }),
      );
      const traced = recordSpans();
      const mcp = yield* serveMcpHttp(
        makeMcpTransportLayer(
          McpHttpServer.toolkitRegistration(
            ProbeToolkit,
            McpToolAccess.toLayer(ProbeToolkit, {
              probe: McpToolAccess.reads(() =>
                McpInvocationContext.McpInvocationContext.pipe(
                  Effect.tap((scope) => Effect.sync(() => seen.push(scope))),
                  Effect.as({ ok: true }),
                ),
              ),
            }),
          ),
          {
            threadTokens: new Map([[providerToken, providerScope]]),
            clientTokens: new Map([[clientToken, clientScope]]),
            cors: true,
          },
        ),
        traced.tracer,
      );
      const call = Effect.fn("McpHttpServerTest.callProbe")(function* (token: string | undefined) {
        const init = yield* mcp.initialize(token);
        if (init.status !== 200) return init;
        return yield* mcp.httpClient.post("/mcp", {
          headers: {
            accept: "application/json, text/event-stream",
            ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
            "mcp-session-id": init.headers["mcp-session-id"]!,
            "mcp-protocol-version": "2025-06-18",
          },
          body: HttpBody.text(
            `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"probe","arguments":{}}}`,
            "application/json",
          ),
        });
      });

      expect((yield* call(providerToken)).status).toBe(200);
      // The tool gets its own span, without its arguments, which starts once authentication has ended.
      const toolSpan = traced.spans.find((span) => span.name === "mcp.tool.probe");
      expect(Object.fromEntries(toolSpan?.attributes ?? [])).toEqual({
        "rpc.system": "mcp",
        "rpc.method": "tools/call",
        "mcp.tool.name": "probe",
      });
      const authSpan = traced.spans.find(
        (span) =>
          span.name === "McpHttpServer.authenticateRequest" && span.traceId === toolSpan?.traceId,
      );
      expect(authSpan).toBeDefined();
      expect(traced.order.slice(0, traced.order.indexOf(`start ${toolSpan?.spanId}`))).toContain(
        `end ${authSpan?.spanId}`,
      );
      expect((yield* call(clientToken)).status).toBe(200);
      expect(seen.map((scope) => scope.requestNamespace)).toEqual([
        "provider-session",
        "client:session-1",
      ]);

      const missing = yield* call(undefined);
      expect(missing.status).toBe(401);
      expect(missing.headers["www-authenticate"]).toMatch(
        /^Bearer resource_metadata="http:\/\/[^"]+\/\.well-known\/oauth-protected-resource\/mcp"$/,
      );

      const expiredClient = yield* call("stale-payload.stale-signature");
      expect(expiredClient.headers["www-authenticate"]).toContain("resource_metadata=");
      expect(expiredClient.headers["www-authenticate"]).toContain('error="invalid_token"');

      const spansBeforeRejection = traced.spans.length;
      const deadProvider = yield* call("deadProviderToken");
      expect(deadProvider.status).toBe(401);
      expect(deadProvider.headers["www-authenticate"]).toBe('Bearer error="invalid_token"');
      // A rejected credential is recorded on the auth span, and nothing is handled.
      const rejectedSpans = traced.spans.slice(spansBeforeRejection);
      expect(
        rejectedSpans
          .filter((span) => span.name === "McpHttpServer.authenticateRequest")
          .map((span) => span.events.map(([name]) => name)),
      ).toEqual([[expect.stringContaining("unknown_or_expired_token")]]);
      expect(
        rejectedSpans.filter(
          (span) => span.name.startsWith("mcp.tool.") || span.name.startsWith("McpServer."),
        ),
      ).toEqual([]);

      // A present, disallowed Origin is refused with 403 before credentials or CORS answer.
      const foreignOrigin = (method: "POST" | "OPTIONS", token: string | undefined) =>
        mcp.httpClient.execute(
          HttpClientRequest.make(method)("/mcp", {
            headers: {
              origin: "https://untrusted.invalid",
              accept: "application/json, text/event-stream",
              "access-control-request-method": "POST",
              ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
            },
            ...(method === "POST"
              ? {
                  body: HttpBody.text(
                    `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
                    "application/json",
                  ),
                }
              : {}),
          }),
        );
      expect((yield* foreignOrigin("POST", providerToken)).status).toBe(403);
      expect((yield* foreignOrigin("POST", undefined)).status).toBe(403);
      expect((yield* foreignOrigin("OPTIONS", undefined)).status).toBe(403);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("accepts case-insensitive MCP bearer schemes and diagnoses rejected credentials", () => {
  const messages: Array<unknown> = [];
  const logger = Logger.make(({ message }) => messages.push(message));
  const layerAuth = Layer.mergeAll(EnvironmentAuth.layer, McpSessionRegistry.layer).pipe(
    Layer.provideMerge(
      serviceLayer(ServerEnvironment.ServerEnvironment, {
        getEnvironmentId: Effect.succeed(environmentId),
      }),
    ),
    Layer.provideMerge(Sqlite.layerMemory),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provideMerge(ServerEnvironment.layerIdentity),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-auth-header-test-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return Effect.scoped(
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const registry = yield* McpSessionRegistry.McpSessionRegistry;
      const issued = yield* registry.issue({
        threadId,
        providerInstanceId: ProviderInstanceId.make("codex"),
      });
      const providerToken = issued.config.authorizationHeader.slice("Bearer ".length);
      const oauth = yield* auth.issueMcpClientSession({
        label: "MCP header test",
        access: "read-only",
        peerLink: false,
        client: { deviceType: "bot" },
      });
      yield* HttpRouter.serve(
        McpHttpServer.layerMcpTransport(Layer.empty).pipe(
          Layer.provide(McpOAuth.layerMcpClientAuthenticator),
          Layer.provide(ServerSettings.layerTest()),
        ),
        { disableListenLog: true, disableLogger: true },
      ).pipe(Layer.build);
      const mcp = makeMcpHttpClient(yield* HttpClient.HttpClient);
      const initialize = (authorization?: string) =>
        mcp.initialize(undefined, authorization === undefined ? {} : { authorization });

      for (const scheme of ["Bearer", "bearer", "bEaReR"]) {
        for (const [kind, token] of [
          ["provider", providerToken],
          ["OAuth", oauth.token],
        ]) {
          expect
            .soft((yield* initialize(`${scheme} ${token}`)).status, `${kind} ${scheme}`)
            .toBe(200);
        }
      }
      messages.length = 0;
      for (const [authorization, reason] of [
        [undefined, "missing_authorization_header"],
        [`Basic ${providerToken}`, "unsupported_scheme"],
        ["Bearer", "missing_bearer_token"],
        ["bEaReR ", "missing_bearer_token"],
        [`bearer ${providerToken.toUpperCase()}`, "unknown_or_expired_token"],
        [`bEaReR ${oauth.token.toUpperCase()}`, "unknown_or_expired_token"],
      ] as const) {
        const response = yield* initialize(authorization);
        expect(response.status).toBe(401);
        expect
          .soft(messages.at(-1))
          .toEqual(["rejected MCP request with an unusable credential", { reason }]);
        const body = yield* response.text;
        for (const secret of [providerToken, oauth.token]) {
          expect(body).not.toContain(secret);
          expect(JSON.stringify(response.headers)).not.toContain(secret);
        }
      }
      yield* registry.revokeThread(threadId);
      yield* auth.revokeSession(oauth.sessionId);
      for (const token of [providerToken, oauth.token]) {
        expect((yield* initialize(`bearer ${token}`)).status).toBe(401);
      }
      const serialized = JSON.stringify(messages);
      for (const secret of [
        providerToken,
        oauth.token,
        providerToken.toUpperCase(),
        oauth.token.toUpperCase(),
      ]) {
        expect(serialized).not.toContain(secret);
      }
    }),
  ).pipe(
    Effect.provide(
      layerAuth.pipe(
        Layer.provideMerge(NodeHttpServer.layerTest),
        Layer.provideMerge(Logger.layer([logger], { mergeWithExisting: false })),
      ),
    ),
  );
});

it.effect("gives outside clients an upload URL on the origin their request reached", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const token = "outsideClientToken";
      const scope = makeClientScope(token, {
        environmentId,
        label: "Hosted agent",
        access: "full-access",
      });
      const mcp = yield* serveMcpHttp(
        makeMcpTransportLayer(
          McpHttpServer.layerAttachmentToolkit.pipe(
            Layer.provide(
              AssetSigner.layer.pipe(
                Layer.provideMerge(ServerSecretStore.layer),
                Layer.provideMerge(
                  ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-upload-" }),
                ),
                Layer.provideMerge(DocumentText.layer),
                Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
              ),
            ),
          ),
          // Signs in the way an OAuth client such as a hosted ChatGPT app does.
          { clientTokens: new Map([[token, scope]]) },
        ),
      );
      const prepareUpload = Effect.fn("McpHttpServerTest.prepareUpload")(function* (
        proxyHeaders: Record<string, string>,
      ) {
        const body = yield* mcp.rpcOneShot(
          token,
          "tools/call",
          {
            name: "t3_attachment_prepare_upload",
            arguments: {
              upload: { type: "image", name: "shot.png", mimeType: "image/png", sizeBytes: 6 },
            },
          },
          proxyHeaders,
        );
        return body.result?.structuredContent as { uploadUrl: string };
      });

      const direct = yield* prepareUpload({});
      const { address } = yield* HttpServer.HttpServer;
      if (!NetAddress.isInetAddress(address)) throw new Error("Expected a TCP test server");
      expect(new URL(direct.uploadUrl).origin).toBe(`http://127.0.0.1:${address.port}`);

      const proxied = yield* prepareUpload({ "x-forwarded-proto": "https" });
      expect(new URL(proxied.uploadUrl).protocol).toBe("https:");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("offers agent feedback tools only while the setting is on, to every client", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const agentScope = makeThreadScope(ThreadId.make("thread-feedback"), {
        environmentId,
        requestNamespace: "agentToken",
      });
      // Any OAuth client can register under the label `t3 feedback` signs in with.
      const cliScope = makeClientScope("cli", {
        environmentId,
        requestNamespace: "cliToken",
        label: FEEDBACK_CLI_CLIENT_LABEL,
        access: "full-access",
      });
      const settingsContext = yield* Layer.build(ServerSettings.layerTest());
      const settings = Context.get(settingsContext, ServerSettings.ServerSettingsService);
      const mcp = yield* serveMcpHttp(
        makeMcpTransportLayer(
          Layer.mergeAll(
            McpHttpServer.toolkitRegistration(FeedbackToolkit, FeedbackHandlers.layer).pipe(
              Layer.provide(serviceLayer(Feedback.FeedbackService)),
            ),
            McpHttpServer.layerToolSearch,
          ),
          {
            settingsLayer: Layer.succeedContext(settingsContext),
            threadTokens: new Map([["agentToken", agentScope]]),
            clientTokens: new Map([["cliToken", cliScope]]),
          },
        ),
      );
      const listed = (token: string) =>
        mcp
          .rpcOneShot(token, "tools/list", {})
          .pipe(Effect.map((body) => body.result?.tools?.map((tool) => tool.name)));
      // Only provider sessions can search.
      const found = mcp
        .rpcOneShot("agentToken", "tools/call", {
          name: "tool_search",
          arguments: { query: "t3_feedback feedback report" },
        })
        .pipe(
          Effect.map((body) =>
            (
              body.result?.structuredContent as { readonly tools?: ReadonlyArray<{ name: string }> }
            )?.tools?.map((tool) => tool.name),
          ),
        );
      const report = (token: string) =>
        mcp.rpcOneShot(token, "tools/call", {
          name: "t3_feedback",
          arguments: { kind: "bug", subject: "", expected: "a", actual: "b", workaround: "" },
        });

      expect(yield* found).toEqual([]);
      for (const token of ["agentToken", "cliToken"]) {
        expect(yield* listed(token)).toEqual([]);
        // `t3 feedback` turns exactly this answer into the Labs message.
        expect(yield* report(token)).toMatchObject({
          error: { code: -32602, message: "Tool 't3_feedback' not found" },
        });
      }

      yield* settings.updateSettings({ agentFeedback: { mode: "on-request" } });
      expect(yield* found).toEqual(expect.arrayContaining(["t3_feedback"]));
      for (const token of ["agentToken", "cliToken"]) {
        expect(yield* listed(token)).toEqual(["t3_feedback"]);
      }
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "lists watch tools only to threads that are not delegated children, and forge tools only where the project has a forge",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const scopeFor = (token: string, subagent: boolean) =>
          makeThreadScope(ThreadId.make(`thread-${token}`), {
            environmentId,
            requestNamespace: token,
            subagent,
            capabilities: ["pull-requests"],
          });
        const mcp = yield* serveMcpHttp(
          makeMcpTransportLayer(McpHttpServer.layerPullRequestsToolkit, {
            threadTokens: new Map([
              ["parentToken", scopeFor("parentToken", false)],
              ["childToken", scopeFor("childToken", true)],
              ["noForgeToken", scopeFor("noForgeToken", false)],
            ]),
          }).pipe(
            Layer.provide(
              pullRequestToolkitDeps(
                (projectId) => Effect.succeed(projectId !== "project-noForgeToken"),
                (tid) =>
                  Effect.succeed({
                    projectId: ProjectId.make(tid.replace("thread-", "project-")),
                  } as never),
              ),
            ),
          ),
        );
        const listedTools = (token: string) =>
          mcp.openSession(token).pipe(Effect.flatMap((session) => session.listed));

        const parentTools = yield* listedTools("parentToken");
        const childTools = yield* listedTools("childToken");
        expect(parentTools).toEqual(
          expect.arrayContaining([
            "link_pull_request",
            "watch_pull_request",
            "unwatch_pull_request",
            "pull_request_read",
            "pull_request_review",
            "pull_request_merge",
            "ci_logs",
            "ci_rerun",
          ]),
        );
        expect(childTools).toContain("link_pull_request");
        expect(childTools).not.toContain("watch_pull_request");
        expect(childTools).not.toContain("unwatch_pull_request");

        const noForgeTools = (yield* listedTools("noForgeToken")) ?? [];
        expect(noForgeTools).toEqual(
          expect.arrayContaining(["link_pull_request", "watch_pull_request"]),
        );
        expect(
          noForgeTools.filter((name) => name.startsWith("pull_request_") || name.startsWith("ci_")),
        ).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

// Claude retries an MCP request after 5 seconds and gives up on the server after 30.
it.effect("admits an MCP request while the thread's forge lookup has not answered", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const lookupStarted = yield* Deferred.make<void>();
      const scope = makeThreadScope(ThreadId.make("thread-hungForge"), {
        environmentId,
        requestNamespace: "hungForgeToken",
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        subagent: false,
        capabilities: ["pull-requests"],
      });
      const mcp = yield* serveMcpHttp(
        makeMcpTransportLayer(McpHttpServer.layerPullRequestsToolkit, {
          threadTokens: new Map([["hungForgeToken", scope]]),
        }).pipe(
          Layer.provide(
            pullRequestToolkitDeps(
              // A `gh auth token` stuck on the secret service never hands back an answer in time.
              () => Deferred.succeed(lookupStarted, undefined).pipe(Effect.andThen(Effect.never)),
              () => Effect.succeed({ projectId: ProjectId.make("project-1") } as never),
            ),
          ),
        ),
      );
      const initialize = yield* mcp.initialize("hungForgeToken").pipe(Effect.forkChild);
      yield* Deferred.await(lookupStarted);
      yield* TestClock.adjust("1 second");
      expect((yield* Fiber.join(initialize)).status).toBe(200);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "narrows an OAuth client's modes to the T3-Mode-Limit it sends, and never widens them",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const clientToken = "client-payload.client-signature";
        const clientScope = makeClientScope("linked", {
          environmentId,
          label: "T3 Code · laptop",
          access: "auto",
        });
        // Starts a thread at the modes the gate hands it, so the outcome is those modes.
        const StartsToolkit = Toolkit.make(
          Tool.make("starts", {
            description: "Reports the modes a started thread would run with.",
            parameters: Schema.Struct({
              runtimeMode: Schema.optional(RuntimeMode),
              interactionMode: Schema.optional(ProviderInteractionMode),
            }),
            success: Schema.Struct({ modes: Schema.String }),
            failure: OrchestratorMcpFailure,
            failureMode: "return",
            dependencies: [
              McpInvocationContext.McpInvocationContext,
              ThreadManagementService.ThreadManagementService,
            ],
          }),
        );
        const mcp = yield* serveMcpHttp(
          makeMcpTransportLayer(
            McpHttpServer.toolkitRegistration(
              StartsToolkit,
              McpToolAccess.toLayer(StartsToolkit, {
                starts: McpToolAccess.startsThreads(
                  (input) => input,
                  (_, modes) =>
                    Effect.succeed({ modes: `${modes.runtimeMode}/${modes.interactionMode}` }),
                  "stamped",
                ),
              }),
            ),
            { clientTokens: new Map([[clientToken, clientScope]]) },
          ),
        );
        const start = Effect.fn("McpHttpServerTest.startWithLimit")(function* (
          limit: string | undefined,
          args: Record<string, string> = {},
        ) {
          const session = yield* mcp.openSession(
            clientToken,
            limit === undefined ? {} : { "t3-mode-limit": limit },
          );
          if (session.initResponse.status !== 200) return session.initResponse.status;
          const body = yield* decodeModeLimitEnvelope(yield* session.callRaw("starts", args));
          const outcome = yield* decodeModeLimitOutcome(
            body.result.content.map((part) => part.text).join(""),
          );
          return "code" in outcome ? outcome.code : outcome.modes;
        });

        // Approved for auto: without the header the client keeps its ceiling.
        expect(yield* start(undefined)).toBe("auto/default");
        // The header narrows both modes, and asking above it is refused.
        expect(yield* start("approval-required/plan")).toBe("approval-required/plan");
        expect(yield* start("approval-required/plan", { runtimeMode: "auto" })).toBe(
          "runtime_mode_escalation_denied",
        );
        expect(yield* start("auto-accept-edits/plan", { interactionMode: "default" })).toBe(
          "interaction_mode_escalation_denied",
        );
        // A broader header changes nothing: the approved ceiling still holds.
        expect(yield* start("full-access/default")).toBe("auto/default");
        expect(yield* start("full-access/default", { runtimeMode: "full-access" })).toBe(
          "runtime_mode_escalation_denied",
        );
        // A malformed header is refused before anything runs.
        expect(yield* start("auto")).toBe(400);
        expect(yield* start("auto/default/extra")).toBe(400);
        expect(yield* start("root/default")).toBe(400);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("lists optional tools to a deferring client only after tool_search loads them", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const scopeFor = (token: string) =>
        makeThreadScope(ThreadId.make(`thread-${token}`), {
          environmentId,
          requestNamespace: token,
          providerInstanceId: ProviderInstanceId.make("copilot"),
          capabilities: ["orchestration", "device"],
        });
      const urlTool = (name: string, description: string) =>
        Tool.make(name, {
          description,
          parameters: Schema.Struct({ url: Schema.optional(Schema.String) }),
          success: Schema.Struct({ ok: Schema.Boolean }),
          failure: OrchestratorMcpFailure,
          failureMode: "return",
        });
      const OptionalToolkit = Toolkit.make(
        urlTool("delegate_task", "Delegates a task."),
        urlTool("preview_open", "Opens a browser preview."),
        urlTool("schedule_task", "Schedules a task."),
        Tool.make("oversized_budget_tool", {
          description: "Budget boundary test tool with a giant schema.",
          parameters: Schema.Struct({
            payload: Schema.String.annotate({ description: "x".repeat(8_500) }),
          }),
          success: Schema.Struct({ ok: Schema.Boolean }),
          failure: OrchestratorMcpFailure,
          failureMode: "return",
        }),
        Tool.make("small_budget_tool", {
          description: "Budget boundary test tool with a small schema.",
          parameters: Schema.Struct({ flag: Schema.optional(Schema.Boolean) }),
          success: Schema.Struct({ ok: Schema.Boolean }),
          failure: OrchestratorMcpFailure,
          failureMode: "return",
        }),
        Tool.make("disabled_secret", {
          description: "Hidden browser tool.",
          success: Schema.Struct({ ok: Schema.Boolean }),
          failure: OrchestratorMcpFailure,
          failureMode: "return",
        }).annotate(McpSchema.EnabledWhen, () => false),
      );
      const reads = McpToolAccess.reads(() => Effect.succeed({ ok: true }));
      const pngBytes = new Uint8Array([
        137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1,
      ]);
      const mcp = yield* serveMcpHttp(
        makeMcpTransportLayer(
          Layer.mergeAll(
            McpHttpServer.toolkitRegistration(
              OptionalToolkit,
              McpToolAccess.toLayer(OptionalToolkit, {
                delegate_task: reads,
                preview_open: reads,
                schedule_task: reads,
                oversized_budget_tool: reads,
                small_budget_tool: reads,
                disabled_secret: reads,
              }),
            ),
            McpHttpServer.layerDeviceToolkit.pipe(
              Layer.provide(
                Layer.mergeAll(
                  serviceLayer(DeviceService.DeviceService, {
                    locateSession: () => Effect.succeedNone,
                    sessionsForThread: (tid) =>
                      Effect.succeed([
                        {
                          threadId: tid,
                          hostId: "local",
                          deviceId: DeviceId.make("phone"),
                          platform: "ios",
                          openedAt: "2026-10-23T00:00:00Z",
                        },
                      ]),
                    screenshot: () =>
                      Effect.succeed({
                        device: {
                          hostId: "local",
                          id: DeviceId.make("phone"),
                          platform: "ios" as const,
                          name: "iPhone",
                          version: "18.0",
                          booted: true,
                          physical: false,
                        },
                        png: pngBytes,
                      }),
                  }),
                  serviceLayer(ProjectService.ProjectService),
                  ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-proxy-test-" }),
                ),
              ),
              Layer.provide(NodeServices.layer),
            ),
            McpHttpServer.layerToolSearch,
          ),
          {
            threadTokens: new Map([
              ["deferringToken", scopeFor("deferringToken")],
              ["proxyToken", scopeFor("proxyToken")],
              ["otherToken", scopeFor("otherToken")],
            ]),
          },
        ),
      );
      const openExposure = (token: string, exposure?: "deferred" | "deferred-proxy") =>
        mcp.openSession(token, exposure === undefined ? {} : { "t3-tool-exposure": exposure });
      const sorted = (names: ReadonlyArray<string> | undefined) => [...(names ?? [])].sort();
      const allExpected = [
        "delegate_task",
        "device_close",
        "device_list",
        "device_open",
        "device_screenshot",
        "oversized_budget_tool",
        "preview_open",
        "schedule_task",
        "small_budget_tool",
      ];

      const deferring = yield* openExposure("deferringToken", "deferred");
      const proxying = yield* openExposure("proxyToken", "deferred-proxy");
      const other = yield* openExposure("otherToken");

      expect(sorted(yield* deferring.listed)).toEqual(["delegate_task", "tool_search"]);
      expect(sorted(yield* proxying.listed)).toEqual(["delegate_task", "tool_call", "tool_search"]);
      expect(sorted(yield* other.listed)).toEqual(allExpected);
      // Unlisted tools stay callable.
      expect((yield* deferring.call("schedule_task", {})).result?.structuredContent).toEqual({
        ok: true,
      });

      // Dynamic deferred mode (Copilot): omits inputSchema and adds matches to tools/list.
      expect(
        (yield* deferring.call("tool_search", { query: "browser" })).result?.structuredContent,
      ).toEqual({ tools: [{ name: "preview_open", description: "Opens a browser preview." }] });
      expect(sorted(yield* deferring.listed)).toEqual([
        "delegate_task",
        "preview_open",
        "tool_search",
      ]);

      // Proxy deferred mode (Antigravity): returns inputSchema, skips disabled tools and list_changed, keeps fixed list.
      expect(yield* proxying.callRaw("tool_search", { query: "browser" })).not.toContain(
        "notifications/tools/list_changed",
      );
      expect(
        (yield* proxying.call("tool_search", { query: "browser" })).result?.structuredContent,
      ).toEqual({
        tools: [
          {
            name: "preview_open",
            description: "Opens a browser preview.",
            inputSchema: expect.objectContaining({ type: "object" }),
          },
        ],
      });
      expect(sorted(yield* proxying.listed)).toEqual(["delegate_task", "tool_call", "tool_search"]);
      expect(
        (yield* proxying.call("tool_search", { query: "remind me tomorrow" })).result
          ?.structuredContent,
      ).toEqual({
        tools: [
          {
            name: "schedule_task",
            description: "Schedules a task.",
            inputSchema: expect.objectContaining({ type: "object" }),
          },
        ],
      });

      // An oversized schema falls back to name + description so the whole response stays <= 8 KB, while small matches keep schemas.
      const budgetPayload = (yield* proxying.call("tool_search", { query: "budget" })).result
        ?.structuredContent as {
        readonly tools: ReadonlyArray<{
          readonly name: string;
          readonly description: string;
          readonly inputSchema?: unknown;
        }>;
      };
      expect(Buffer.byteLength(JSON.stringify(budgetPayload), "utf8")).toBeLessThanOrEqual(8_000);
      expect(budgetPayload.tools).toEqual([
        {
          name: "oversized_budget_tool",
          description: "Budget boundary test tool with a giant schema.",
        },
        {
          name: "small_budget_tool",
          description: "Budget boundary test tool with a small schema.",
          inputSchema: expect.objectContaining({ type: "object" }),
        },
      ]);

      // tool_call invokes optional tools, preserves image content, blocks disabled/meta tools, and returns schema on bad args.
      for (const name of ["schedule_task", "delegate_task"]) {
        expect(
          (yield* proxying.call("tool_call", { name, arguments: {} })).result?.structuredContent,
        ).toEqual({ ok: true });
      }
      const imageCall = yield* proxying.call("tool_call", {
        name: "device_screenshot",
        arguments: {},
      });
      expect(imageCall.result?.content).toEqual(
        expect.arrayContaining([expect.objectContaining({ type: "image", mimeType: "image/png" })]),
      );
      expect(
        (yield* proxying.call("tool_call", { name: "tool_call", arguments: {} })).error?.message,
      ).toContain("Cannot invoke 'tool_call'");
      expect(
        (yield* proxying.call("tool_call", { name: "disabled_secret", arguments: {} })).error
          ?.message,
      ).toContain("Tool 'disabled_secret' not found");
      const badArgs = yield* proxying.call("tool_call", {
        name: "preview_open",
        arguments: { url: 123 },
      });
      expect(badArgs.result?.isError).toBe(true);
      expect(badArgs.result?.content?.[0]?.text).toContain("Expected inputSchema:");
      expect(sorted(yield* other.listed)).toEqual(allExpected);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
