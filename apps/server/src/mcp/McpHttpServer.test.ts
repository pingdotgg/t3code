import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { expect, it } from "@effect/vitest";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DeviceId,
  DeviceOperationError,
  EnvironmentId,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  PreviewTabId,
  ProjectId,
  ProviderInstanceId,
  ProviderInteractionMode,
  RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import { TestClock } from "effect/testing";
import { McpSchema, McpServer, Tool, Toolkit } from "effect/ai";
import { HttpBody, HttpClient, HttpClientRequest, HttpRouter, HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";

import * as ProjectService from "../project/ProjectService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as AssetSigner from "../assets/AssetSigner.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as McpOAuth from "../auth/McpOAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as PreviewManager from "../preview/Manager.ts";

import * as DeviceService from "../device/DeviceService.ts";
import * as GitManager from "../git/GitManager.ts";
import * as PullRequestReviewGuideService from "../pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerConfig from "../config.ts";
import * as ServerHttp from "../http.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as AnalyticsService from "../telemetry/AnalyticsService.ts";
import * as ToolFailures from "./ToolFailures.ts";
import { advertisedJsonSchema } from "./advertisedJsonSchema.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import * as McpToolAccessTestkit from "./McpToolAccess.testkit.ts";
import * as McpClientInput from "./McpClientInput.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import * as BotService from "../bots/BotService.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import * as PreviewAutomationBroker from "./PreviewAutomationBroker.ts";
import { FEEDBACK_CLI_CLIENT_LABEL } from "../feedback/FeedbackReport.ts";
import * as Feedback from "../feedback/FeedbackService.ts";
import * as FeedbackHandlers from "./toolkits/feedback/handlers.ts";
import { FeedbackToolkit } from "./toolkits/feedback/tools.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import { PullRequestsToolkit } from "./toolkits/pullRequests/tools.ts";
import { PreviewToolkit } from "./toolkits/preview/tools.ts";
import { PreviewControlsToolkit } from "./toolkits/previewControls/tools.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";

const environmentId = EnvironmentId.make("environment-mcp-test");
const threadId = ThreadId.make("thread-mcp-test");
const alternateTabId = PreviewTabId.make("tab-mcp-alternate");
const decodeJsonText = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const invocation = {
  environmentId,
  requestNamespace: "provider-session-mcp-test",
  thread: {
    threadId,
    providerSessionId: "provider-session-mcp-test",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["preview"] as const),
  issuedAt: 1,
};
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
  Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
  Layer.provideMerge(PreviewAutomationBroker.layer),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-http-server-test-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const layerPullRequestsTest = McpHttpServer.layerPullRequestsToolkit.pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
  Layer.provide(
    Layer.mergeAll(
      Layer.mock(ProjectService.ProjectService)({}),
      Layer.mock(PullRequestReviewGuideService.PullRequestReviewGuideService)({}),
      Layer.mock(PullRequestService.PullRequestService)({}),
      Layer.mock(GitManager.GitManager)({}),
      Layer.mock(WorkspaceFolders.WorkspaceFolders)({}),
      Layer.mock(Orchestrator.OrchestratorV2)({}),
      Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
      ServerSettings.layerTest(),
      NodeServices.layer,
      NodeCrypto.layer,
    ),
  ),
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

const serveSnapshots = (clientId: string, result: unknown) =>
  Effect.gen(function* () {
    const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
    const connected = yield* Deferred.make<void>();
    const inputs: Array<unknown> = [];
    const events = yield* broker.connect({ clientId, environmentId });
    yield* Stream.runForEach(events, (event) => {
      if (event.type === "connected") return Deferred.succeed(connected, undefined);
      inputs.push(event.request.input);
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

/** Records every span and the order spans start and end in, by span ID. */
const recordSpans = () => {
  const spans: Array<Tracer.NativeSpan> = [];
  const order: Array<string> = [];
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      spans.push(span);
      order.push(`start ${span.spanId}`);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        end(endTime, exit);
        order.push(`end ${span.spanId}`);
      };
      return span;
    },
  });
  return { tracer, spans, order };
};

const callTool = (name: string, args: Record<string, unknown>) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    return yield* server
      .callTool({ name, arguments: args })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
  });

const callSnapshot = (args: Record<string, unknown>) => callTool("preview_snapshot", args);

it.effect.each([
  { input: {}, open: false, message: "No device is open in this thread. Call device_open first." },
  {
    input: { deviceId: "missing" },
    open: false,
    message: "Device missing is not open in this thread. Call device_open first.",
  },
  {
    input: {},
    open: true,
    message:
      "Device screenshot failed: Could not communicate with device support. Try refreshing devices.",
  },
  {
    input: {},
    open: true,
    rejected: true,
    message:
      "Device screenshot failed: The device hub could not complete the request. Call device_list to check the device state, and device_open if it needs to be reopened.",
  },
])(
  "preserves actionable screenshot failure text: $message",
  ({ input, open, message, ...options }) =>
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const traced = recordSpans();
      const result = yield* server.callTool({ name: "device_screenshot", arguments: input }).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          ...invocation,
          capabilities: new Set(["device"] as const),
        }),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.withTracer(traced.tracer),
      );
      expect(result.isError).toBe(true);
      expect(result.content).toEqual([{ type: "text", text: message }]);
      expect(result.structuredContent).toMatchObject({
        error: { message, operation: "screenshot" },
      });
      expect(JSON.stringify(result)).not.toContain("private hub output");
      // The tool's span names it, never its arguments.
      expect(
        traced.spans
          .filter((span) => span.name.startsWith("mcp.tool."))
          .map((span) => Object.fromEntries(span.attributes)),
      ).toEqual([
        { "rpc.system": "mcp", "rpc.method": "tools/call", "mcp.tool.name": "device_screenshot" },
      ]);
    }).pipe(
      Effect.provide(
        McpHttpServer.layerDeviceToolkit.pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
          Layer.provide(
            Layer.mock(DeviceService.DeviceService)({
              locateSession: () => Effect.succeedNone,
              sessionsForThread: () =>
                Effect.succeed(
                  open
                    ? [
                        {
                          threadId,
                          hostId: "local",
                          deviceId: DeviceId.make("phone"),
                          platform: "ios",
                          openedAt: "2026-10-23T00:00:00Z",
                        },
                      ]
                    : [],
                ),
              screenshot: () =>
                Effect.fail(
                  new DeviceOperationError({
                    operation: "screenshot",
                    reason:
                      "rejected" in options && options.rejected ? "hub_rejected" : "request_failed",
                    cause: new Error("private hub output"),
                  }),
                ),
            }),
          ),
          Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-device-mcp-test-" })),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
);

it.effect("rejects a metadata-only response when the screenshot is saved", () =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* serveSnapshots("mcp-missing-pixels", {
        ...snapshotResult,
        screenshot: { width: 10, height: 5 },
      });
      const result = yield* callSnapshot({ save: true });
      expect(result.isError).toBe(true);
      expect(result.content).toEqual([
        { type: "text", text: expect.stringContaining("did not contain requested PNG pixels") },
      ]);
    }),
  ).pipe(Effect.provide(layerTest)),
);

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
        McpToolAccessTestkit.liveThreadsLayer,
        Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({}),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(PreviewManager.PreviewManager)({}),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: process.cwd(),
        }),
        Layer.mock(GitVcsDriver.GitVcsDriver)({}),
        Layer.mock(ServerSettings.ServerSettingsService)({}),
        Layer.mock(DocumentText.DocumentText)({}),
        Layer.mock(ProviderRegistry.ProviderRegistry)({}),
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-http-server-test-" }),
        NodeCrypto.layer,
      ),
    ),
    Layer.provideMerge(NodeServices.layer),
  );
};

it.effect.each([{}, { includeImage: false }])(
  "returns bounded structural preview snapshot failures %#",
  (input) =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
        const events = yield* broker.connect({
          clientId: "mcp-failure-client",
          environmentId,
        });
        yield* Stream.runForEach(events, (event) =>
          event.type === "connected"
            ? Effect.void
            : broker.respond({
                clientId: "mcp-failure-client",
                connectionId: event.connectionId,
                requestId: event.request.requestId,
                ok: false,
                error: {
                  _tag: "PreviewAutomationExecutionError",
                  message: "sensitive renderer failure",
                  detail: { consoleOutput: "sensitive browser output" },
                },
              }),
        ).pipe(Effect.forkScoped);
        yield* Effect.yieldNow;

        const snapshot = yield* server
          .callTool({ name: "preview_snapshot", arguments: input })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
            Effect.provideService(McpSchema.McpServerClient, client),
          );

        const message = "Preview automation snapshot failed on client mcp-failure-client.";
        expect(snapshot.isError).toBe(true);
        expect(snapshot.content).toEqual([
          { type: "text", text: `Preview snapshot failed: ${message}` },
        ]);
        expect(snapshot.structuredContent).toEqual({
          error: {
            _tag: "PreviewAutomationExecutionError",
            operation: "snapshot",
            failureCount: 1,
            message,
          },
        });
      }),
    ).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { mode: "default", input: {}, images: false },
  { mode: "explicit image", input: { includeImage: true }, images: true },
  { mode: "text only", input: { includeImage: false }, images: false },
])("returns fresh $mode snapshots on repeated MCP calls", ({ input, images }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
      const connected = yield* Deferred.make<void>();
      const png =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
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
      const events = yield* broker.connect({ clientId: "mcp-image-option-client", environmentId });
      yield* Stream.runForEach(events, (event) => {
        if (event.type === "connected") return Deferred.succeed(connected, undefined);
        requests += 1;
        expect(event.request).toMatchObject({
          operation: "snapshot",
          tabId: alternateTabId,
          threadId,
        });
        expect(event.request.input).toEqual(
          images && requests !== 7 ? {} : { pixelsRequired: false },
        );
        return broker.respond({
          clientId: "mcp-image-option-client",
          connectionId: event.connectionId,
          requestId: event.request.requestId,
          ok: true,
          result: {
            ...page,
            title: `Snapshot ${requests}`,
            screenshot:
              images || requests === 7 ? { ...screenshot, data: png } : { width: 1, height: 1 },
          },
        });
      }).pipe(Effect.forkScoped);
      yield* Deferred.await(connected);

      for (const call of [1, 2, 3, 4, 5, 6]) {
        const snapshot = yield* server
          .callTool({
            name: "preview_snapshot",
            arguments: { ...input, tabId: alternateTabId },
          })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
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
                  data: new Uint8Array(Buffer.from(png, "base64")),
                },
              ]
            : []),
        ]);
      }

      const nextDefault = yield* server
        .callTool({
          name: "preview_snapshot",
          arguments: { tabId: alternateTabId },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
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
      const server = yield* McpServer.McpServer;
      const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
      const connected = yield* Deferred.make<void>();
      const capped =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
      const full =
        "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAAAAABX3VL4AAAADklEQVR4nGNgYGBgYAAAAAYAAXKCmeoAAAAASUVORK5CYII=";
      const events = yield* broker.connect({ clientId: "mcp-save-client", environmentId });
      yield* Stream.runForEach(events, (event) => {
        if (event.type === "connected") return Deferred.succeed(connected, undefined);
        expect(event.request.input).toEqual({ fullScreenshot: true });
        return broker.respond({
          clientId: "mcp-save-client",
          connectionId: event.connectionId,
          requestId: event.request.requestId,
          ok: true,
          result: {
            ...snapshotResult,
            screenshot: { mimeType: "image/png", data: capped, width: 1, height: 1 },
            fullScreenshot: { data: full, width: 2, height: 2 },
          },
        });
      }).pipe(Effect.forkScoped);
      yield* Deferred.await(connected);

      const snapshot = yield* server
        .callTool({
          name: "preview_snapshot",
          arguments: { tabId: alternateTabId, save: true, includeImage: true },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      const { screenshotPath } = snapshot.structuredContent as { readonly screenshotPath: string };
      const saved = yield* (yield* FileSystem.FileSystem).readFile(screenshotPath);

      expect(Buffer.from(saved).toString("base64")).toBe(full);
      expect(snapshot.structuredContent).not.toHaveProperty("fullScreenshot");
      expect(snapshot.content.at(-1)).toEqual({
        type: "image",
        mimeType: "image/png",
        data: new Uint8Array(Buffer.from(capped, "base64")),
      });
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("keeps screenshot results only for provider instances that recover them", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const png =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
      yield* serveSnapshots("mcp-capture-client", {
        ...snapshotResult,
        screenshot: { mimeType: "image/png", data: png, width: 1, height: 1 },
      });
      const args = { tabId: alternateTabId, includeImage: true };

      yield* callSnapshot(args);
      expect(yield* sessions.takeToolResult(threadId, "preview_snapshot", args)).toBeUndefined();

      yield* sessions.recoversToolResultImages(invocation.thread.providerInstanceId);
      yield* callSnapshot(args);
      expect(yield* sessions.takeToolResult(threadId, "preview_snapshot", args)).toMatchObject({
        content: [{ type: "image", mimeType: "image/png", data: png }],
        structuredContent: {
          url: snapshotResult.url,
          screenshot: { mimeType: "image/png", width: 1, height: 1 },
        },
      });
    }),
  ).pipe(Effect.provide(layerTest.pipe(Layer.provideMerge(McpProviderSessions.layer)))),
);

it.effect("names the screenshot destination when saving it fails", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      yield* (yield* FileSystem.FileSystem).writeFileString(config.browserArtifactsDir, "occupied");
      const inputs = yield* serveSnapshots("mcp-save-failure-client", snapshotResult);

      const snapshot = yield* callSnapshot({ tabId: alternateTabId, save: true });
      const text = snapshot.content[0]?.type === "text" ? snapshot.content[0].text : "";

      expect(inputs).toEqual([{ fullScreenshot: true }]);
      expect(snapshot.isError).toBe(true);
      expect(text).toMatch(/^Preview snapshot failed: Could not save preview screenshot to /);
      expect(text).toContain(config.browserArtifactsDir);
      expect(snapshot.structuredContent).toMatchObject({
        error: { _tag: "PreviewScreenshotSaveError", message: text.slice(25) },
      });
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("refuses preview tools to a client outside a thread before they run", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const readOnly = {
      ...invocation,
      thread: undefined,
      requestNamespace: "client:session-1",
      client: { sessionId: "session-1", label: "Claude Code", access: "read-only" as const },
    };
    const click = yield* server
      .callTool({ name: "preview_act", arguments: { action: "click", locator: "text=Send" } })
      .pipe(
        Effect.flip,
        Effect.provideService(McpInvocationContext.McpInvocationContext, readOnly),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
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

      const missingKey = yield* callTool("preview_act", { action: "press" });
      expect(missingKey.isError).toBe(true);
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

it.effect("rejects a hand-registered tool's undeclared argument before asking the browser", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const inputs = yield* serveSnapshots("mcp-excess-argument-client", snapshotResult);

      const snapshot = yield* callSnapshot({ includeImages: true });

      expect(inputs).toEqual([]);
      expect(snapshot.isError).toBe(true);
      expect(snapshot.content).toEqual([
        { type: "text", text: expect.stringContaining('Unknown argument "includeImages"') },
      ]);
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
      target: {
        ...target,
        options: [{ id: "reasoningEffort", value: "medium" }],
      },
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

it.effect("records invalid_params for rejected arguments and notes it for feedback", () => {
  const recorded = Deferred.makeUnsafe<{ event: string; properties: object }>();
  const WaitToolkit = Toolkit.make(OrchestratorToolkit.tools.t3_thread_wait);
  const layerWait = McpHttpServer.toolkitRegistration(
    WaitToolkit,
    McpToolAccess.toLayer(WaitToolkit, {
      t3_thread_wait: McpToolAccess.reads(() => Effect.die("handler must not run")),
    }),
  ).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(ToolFailures.layer),
    Layer.provide(
      Layer.mergeAll(
        McpToolAccessTestkit.liveThreadsLayer,
        Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({}),
        Layer.succeed(
          AnalyticsService.AnalyticsService,
          AnalyticsService.AnalyticsService.of({
            record: (event, properties) =>
              Deferred.succeed(recorded, { event, properties: properties ?? {} }),
            flush: Effect.void,
            recordOwners: () => Effect.void,
          }),
        ),
      ),
    ),
  );
  return Effect.gen(function* () {
    const failures = yield* ToolFailures.ToolFailures;
    const error = yield* Effect.flip(
      callTool("t3_thread_wait", { threadId: "thread-invalid-params", timeout: 5_000 }),
    );
    expect(error).toBeInstanceOf(McpSchema.InvalidParams);
    expect(yield* Deferred.await(recorded)).toMatchObject({
      event: "mcp.tool.invoked",
      properties: { tool: "t3_thread_wait", outcome: "error", errorCode: "invalid_params" },
    });
    expect(failures.latest(threadId, "t3_thread_wait", yield* Clock.currentTimeMillis)).toBe(
      "invalid_params",
    );
  }).pipe(Effect.provide(layerWait));
});

it.effect("records cancelled for interrupted tool calls without noting a tool failure", () => {
  const entered = Deferred.makeUnsafe<void>();
  const recorded = Deferred.makeUnsafe<{ event: string; properties: object }>();
  const WaitToolkit = Toolkit.make(OrchestratorToolkit.tools.t3_thread_wait);
  const layerWait = McpHttpServer.toolkitRegistration(
    WaitToolkit,
    McpToolAccess.toLayer(WaitToolkit, {
      t3_thread_wait: McpToolAccess.reads(() =>
        Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
      ),
    }),
  ).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(ToolFailures.layer),
    Layer.provide(
      Layer.mergeAll(
        McpToolAccessTestkit.liveThreadsLayer,
        Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({}),
        Layer.succeed(
          AnalyticsService.AnalyticsService,
          AnalyticsService.AnalyticsService.of({
            record: (event, properties) =>
              Deferred.succeed(recorded, { event, properties: properties ?? {} }),
            flush: Effect.void,
            recordOwners: () => Effect.void,
          }),
        ),
      ),
    ),
  );
  return Effect.gen(function* () {
    const failures = yield* ToolFailures.ToolFailures;
    const fiber = yield* Effect.forkChild(
      callTool("t3_thread_wait", { threadId: "thread-interrupted" }),
    );
    yield* Deferred.await(entered);
    yield* Fiber.interrupt(fiber);
    expect(yield* Deferred.await(recorded)).toMatchObject({
      event: "mcp.tool.invoked",
      properties: { tool: "t3_thread_wait", outcome: "error", errorCode: "cancelled" },
    });
    expect(
      failures.latest(threadId, "t3_thread_wait", yield* Clock.currentTimeMillis),
    ).toBeUndefined();
  }).pipe(Effect.provide(layerWait));
});

it.effect("accepts a nested key the merged advertised schema shows", () => {
  const calls: Array<unknown> = [];
  return Effect.gen(function* () {
    yield* Effect.exit(
      callTool("t3_thread_launch", {
        title: "Root",
        projectId: "project-1",
        message: "say hi",
        workspaceStrategy: { type: "root", baseRef: "main" },
      }),
    );

    expect(calls).toHaveLength(1);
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

it.effect.each(["limit", "runLimit", "maxCharsPerItem"])(
  "still rejects a t3_thread_read %s below its minimum",
  (field) => {
    const calls: Array<unknown> = [];
    return Effect.gen(function* () {
      // Zero is a different request than one item, so it fails rather than answering another question.
      const rejected = yield* callTool("t3_thread_read", {
        threadId: "thread-below-minimum",
        [field]: 0,
      }).pipe(Effect.flip);

      expect(String(rejected)).toContain("greater than or equal to 1");
      expect(calls).toEqual([]);
    }).pipe(Effect.provide(layerRecordingTools(calls)));
  },
);

const clampedListLimits = [
  { tool: "t3_thread_list", input: { allProjects: true }, maximum: 100 },
  { tool: "t3_project_list", input: {}, maximum: 100 },
  { tool: "t3_queue", input: { action: "list" }, maximum: 100 },
  { tool: "t3_preview_list", input: {}, maximum: 50 },
];

it.effect.each(clampedListLimits)(
  "clamps a $tool limit above its maximum instead of rejecting the call",
  ({ tool, input, maximum }) => {
    const calls: Array<unknown> = [];
    return Effect.gen(function* () {
      yield* callTool(tool, { ...input, limit: maximum * 2 });
      yield* callTool(tool, { ...input, limit: 7 });

      expect(calls).toEqual([
        { ...input, limit: maximum },
        { ...input, limit: 7 },
      ]);
    }).pipe(Effect.provide(layerRecordingTools(calls)));
  },
);

it("keeps cross-tool routing out of the delegate_task description", () => {
  const description = OrchestratorToolkit.tools.delegate_task.description ?? "";
  expect(description).toContain("Start one child agent with only `task`");
  // Review rounds, follow-ups, and polling are routed in the system text.
  expect(description).not.toContain("t3_thread_send");
  expect(description).not.toContain("Do not poll");
  expect(description).not.toContain("Prefer native");
});

it("only promises settle-on-merge in link_pull_request when Auto-settle merged threads is on", () => {
  const description = PullRequestsToolkit.tools.link_pull_request.description ?? "";
  // With the setting off a merged PR leaves the thread active, and agents read this text literally.
  if (/settles? the thread on merge/i.test(description)) {
    expect(description).toMatch(/auto-settle merged threads/i);
  }
});

it.effect(
  "registers the pull request toolkit and surfaces a missing capability as a tool error",
  () =>
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const names = server.tools.map(({ tool }) => tool.name);
      expect(names).toEqual(
        expect.arrayContaining([
          "link_pull_request",
          "unlink_pull_request",
          "list_thread_pull_requests",
        ]),
      );
      const linkTool = server.tools.find(({ tool }) => tool.name === "link_pull_request");
      expect(linkTool?.tool.annotations?.idempotentHint).toBe(true);
      expect(linkTool?.tool.annotations?.openWorldHint).toBe(false);
      expect(linkTool?.tool.description).toContain("Link a PR to this thread");

      const denied = yield* server
        .callTool({ name: "list_thread_pull_requests", arguments: {} })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(denied.isError).toBe(true);
      expect(denied.content).toEqual([
        { type: "text", text: "MCP credential does not grant the pull-requests capability." },
      ]);
    }).pipe(Effect.provide(layerPullRequestsTest)),
);

it.effect("bounds large ARIA trees without dropping every server locator", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const accessibilityTree = Array.from(
        { length: 2_000 },
        (_, index) => `- button "删除 ${index}" [ref=t3-snapshot-e${index}]`,
      ).join("\n");
      const visibleText = Array.from({ length: 700 }, (_, index) => `Row ${index} value`).join(
        "\n",
      );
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
      const pageText = "/Users/theo/Code/project\nClaude, Codex · 79 threads\n".repeat(600);
      const oversized = {
        ...snapshotResult,
        visibleText: pageText,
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

// regression: #10501 keep preview snapshots usable by the agent
it.effect("bounds the snapshot text even when nothing but logs and the title are large", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const oversized = {
        ...snapshotResult,
        title: `t${"😀".repeat(35_000)}`,
        consoleEntries: [{ level: "log", text: `x${"😀".repeat(35_000)}`, timestamp: "t" }],
      };
      yield* serveSnapshots("mcp-bounded-logs-client", oversized);

      const snapshot = yield* callSnapshot({ includeImage: false });

      const [, text] = snapshot.content;
      const body = text?.type === "text" ? text.text : "";
      expect(Buffer.byteLength(body, "utf8")).toBeLessThanOrEqual(
        McpHttpServer.MAX_SNAPSHOT_TEXT_BYTES,
      );
      const parsed = decodeJsonText(body) as {
        readonly title: string;
        readonly consoleEntries: ReadonlyArray<{ readonly text: string }>;
      };
      expect(parsed.title.isWellFormed()).toBe(true);
      expect(parsed.title.length).toBe(2_048);
      expect(parsed.consoleEntries[0]?.text.isWellFormed()).toBe(true);
      expect(parsed.consoleEntries[0]?.text.length).toBe(500);
      const notice = snapshot.content[2];
      const noticeText = notice?.type === "text" ? notice.text : "";
      expect(noticeText).toContain("url or title after 2048 characters");
      expect(noticeText).toContain("console entries text after 500 characters");
    }),
  ).pipe(Effect.provide(layerTest)),
);

// regression: #13558 preview snapshots overflowed the agent's tool output
it.effect("bounds page text made of wide characters before dropping locators", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const accessibilityTree = Array.from(
        { length: 20 },
        (_, i) => `- button "Button ${i}" [ref=t3-1-e${i}]`,
      ).join("\n");
      yield* serveSnapshots("mcp-wide-text-client", {
        ...snapshotResult,
        visibleText: "界".repeat(9_000),
        accessibilityTree,
      });

      const snapshot = yield* callSnapshot({ includeImage: false });

      const [, text, notice] = snapshot.content;
      const body = text?.type === "text" ? text.text : "";
      expect(Buffer.byteLength(body, "utf8")).toBeLessThanOrEqual(
        McpHttpServer.MAX_SNAPSHOT_TEXT_BYTES,
      );
      const parsed = decodeJsonText(body) as {
        readonly visibleText: string;
        readonly accessibilityTree: string;
      };
      expect(parsed.visibleText).toMatch(/^界+…$/);
      expect(parsed.accessibilityTree).toBe(accessibilityTree);
      expect(notice?.type === "text" ? notice.text : "").toContain(
        "visibleText after 4000 characters",
      );
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("terminates HTTP MCP sessions with DELETE", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const token = "providerTokenWithoutDots";
      const scope: McpInvocationContext.McpInvocationScope = {
        environmentId,
        requestNamespace: "provider-session",
        thread: {
          threadId: ThreadId.make("thread-provider"),
          providerSessionId: "provider-session",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      const layerServer = McpHttpServer.layerMcpTransport(Layer.empty).pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (presented) =>
              Effect.succeed(
                presented === token
                  ? (scope as McpInvocationContext.McpThreadInvocationScope)
                  : undefined,
              ),
          }),
        ),
      );
      yield* HttpRouter.serve(layerServer, {
        disableListenLog: true,
        disableLogger: true,
      }).pipe(Layer.build);
      const httpClient = (yield* HttpClient.HttpClient).pipe(
        HttpClient.mapRequest(HttpClientRequest.bearerToken(token)),
      );

      const initializeResponse = yield* httpClient.post("/mcp", {
        headers: { accept: "application/json, text/event-stream" },
        body: HttpBody.text(
          `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"mcp-test","version":"1.0.0"}}}`,
          "application/json",
        ),
      });
      const sessionId = initializeResponse.headers["mcp-session-id"];
      expect(initializeResponse.status).toBe(200);
      expect(sessionId).not.toBeNull();

      const missingSessionResponse = yield* httpClient.del("/mcp");
      expect(missingSessionResponse.status).toBe(400);

      const unknownSessionResponse = yield* httpClient.del("/mcp", {
        headers: { "mcp-session-id": "unknown-session" },
      });
      expect(unknownSessionResponse.status).toBe(404);

      const terminateResponse = yield* httpClient.del("/mcp", {
        headers: { "mcp-session-id": sessionId! },
      });
      expect(terminateResponse.status).toBe(204);

      const reusedSessionResponse = yield* httpClient.post("/mcp", {
        headers: {
          accept: "application/json, text/event-stream",
          "mcp-session-id": sessionId!,
        },
        body: HttpBody.text(
          `{"jsonrpc":"2.0","id":2,"method":"ping","params":{}}`,
          "application/json",
        ),
      });
      expect(reusedSessionResponse.status).toBe(404);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "a tool asks a sessionless client for approval and reads the answer on the next call",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const token = "providerTokenWithoutDots";
        const scope: McpInvocationContext.McpInvocationScope = {
          environmentId,
          requestNamespace: "provider-session",
          thread: {
            threadId: ThreadId.make("thread-provider"),
            providerSessionId: "provider-session",
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        const AskToolkit = Toolkit.make(
          Tool.make("ask", {
            description: "Asks for approval.",
            success: Schema.Struct({ answer: Schema.String }),
          }),
        );
        let runs = 0;
        const layerServer = McpHttpServer.layerMcpTransport(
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
        ).pipe(
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(
            Layer.mock(McpSessionRegistry.McpSessionRegistry)({
              resolve: (presented) =>
                Effect.succeed(
                  presented === token
                    ? (scope as McpInvocationContext.McpThreadInvocationScope)
                    : undefined,
                ),
            }),
          ),
        );
        yield* HttpRouter.serve(layerServer, {
          disableListenLog: true,
          disableLogger: true,
        }).pipe(Layer.build);
        const httpClient = (yield* HttpClient.HttpClient).pipe(
          HttpClient.mapRequest(HttpClientRequest.bearerToken(token)),
        );
        const call = (clientCapabilities: object, continuation: object = {}) =>
          httpClient
            .post("/mcp", {
              headers: {
                accept: "application/json, text/event-stream",
                "mcp-method": "tools/call",
                "mcp-name": "ask",
                "mcp-protocol-version": "2026-07-28",
              },
              body: HttpBody.text(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: 1,
                  method: "tools/call",
                  params: {
                    name: "ask",
                    arguments: {},
                    ...continuation,
                    _meta: {
                      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                      "io.modelcontextprotocol/clientCapabilities": clientCapabilities,
                      "io.modelcontextprotocol/clientInfo": { name: "mcp-test", version: "1.0.0" },
                    },
                  },
                }),
                "application/json",
              ),
            })
            .pipe(
              Effect.flatMap((response) => response.json),
              Effect.map((body) => (body as { readonly result: Record<string, unknown> }).result),
            );
        const canAsk = { elicitation: { form: {} } };

        const asked = yield* call(canAsk);
        expect(asked).toMatchObject({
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
        const answer = (action: string, requestState: string) =>
          call(canAsk, { inputResponses: { go: { action } }, requestState });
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
      const scope: McpInvocationContext.McpInvocationScope = {
        environmentId,
        requestNamespace: "provider-session",
        thread: {
          threadId: ThreadId.make("thread-provider"),
          providerSessionId: "provider-session",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      const ProbeToolkit = Toolkit.make(
        Tool.make("probe", {
          description: "Reports success.",
          success: Schema.Struct({ ok: Schema.Boolean }),
        }),
      );
      const layerServer = McpHttpServer.layerMcpTransport(
        McpHttpServer.toolkitRegistration(
          ProbeToolkit,
          McpToolAccess.toLayer(ProbeToolkit, {
            probe: McpToolAccess.reads(() => Effect.succeed({ ok: true })),
          }),
        ),
      ).pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (presented) =>
              Effect.succeed(
                presented === token
                  ? (scope as McpInvocationContext.McpThreadInvocationScope)
                  : undefined,
              ),
          }),
        ),
      );
      yield* HttpRouter.serve(layerServer, {
        disableListenLog: true,
        disableLogger: true,
      }).pipe(Layer.build);
      const httpClient = (yield* HttpClient.HttpClient).pipe(
        HttpClient.mapRequest(HttpClientRequest.bearerToken(token)),
      );

      const discoverResponse = yield* httpClient.post("/mcp", {
        headers: {
          accept: "application/json, text/event-stream",
          "mcp-method": "server/discover",
          "mcp-protocol-version": "2026-07-28",
        },
        body: HttpBody.text(
          `{"jsonrpc":"2.0","id":1,"method":"server/discover","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{},"io.modelcontextprotocol/clientInfo":{"name":"mcp-test","version":"1.0.0"}}}}`,
          "application/json",
        ),
      });
      expect(discoverResponse.status).toBe(200);
      const discovered = (yield* discoverResponse.json) as {
        result: { supportedVersions: ReadonlyArray<string> };
      };
      expect(discovered.result.supportedVersions).toEqual(
        expect.arrayContaining(["2026-07-28", "2025-06-18"]),
      );

      const toolsResponse = yield* httpClient.post("/mcp", {
        headers: {
          accept: "application/json, text/event-stream",
          "mcp-method": "tools/list",
          "mcp-protocol-version": "2026-07-28",
        },
        body: HttpBody.text(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/list",
            params: {
              _meta: {
                "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                "io.modelcontextprotocol/clientCapabilities": {},
                "io.modelcontextprotocol/clientInfo": { name: "mcp-test", version: "1.0.0" },
              },
            },
          }),
          "application/json",
        ),
      });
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
        client: HttpClient.HttpClient,
        message: object = {},
        headers: Record<string, string> = {},
      ) =>
        client.post("/mcp", {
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
      const acknowledged = yield* rootsChanged(httpClient);
      expect(acknowledged.status).toBe(202);
      expect(yield* acknowledged.text).toBe("");
      expect((yield* rootsChanged(yield* HttpClient.HttpClient)).status).toBe(401);
      expect((yield* rootsChanged(httpClient, { id: 7 })).status).toBe(400);
      expect((yield* rootsChanged(httpClient, {}, { origin: "https://example.com" })).status).toBe(
        403,
      );

      const initializeResponse = yield* httpClient.post("/mcp", {
        headers: { accept: "application/json, text/event-stream" },
        body: HttpBody.text(
          `{"jsonrpc":"2.0","id":2,"method":"initialize","params":{"protocolVersion":"2099-01-01","capabilities":{},"clientInfo":{"name":"mcp-test","version":"1.0.0"}}}`,
          "application/json",
        ),
      });
      expect(initializeResponse.status).toBe(200);
      const initialized = (yield* initializeResponse.json) as {
        result: { protocolVersion: string };
      };
      expect(initialized.result.protocolVersion).toBe("2025-06-18");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("admits provider and OAuth client credentials and points only clients at OAuth", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const providerToken = "providerTokenWithoutDots";
      const clientToken = "client-payload.client-signature";
      const providerScope: McpInvocationContext.McpInvocationScope = {
        environmentId,
        requestNamespace: "provider-session",
        thread: {
          threadId: ThreadId.make("thread-provider"),
          providerSessionId: "provider-session",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      const clientScope: McpInvocationContext.McpInvocationScope = {
        environmentId,
        requestNamespace: "client:session-1",
        thread: undefined,
        client: { sessionId: "session-1", label: "Claude Code", access: "auto" },
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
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
      const serverLayer = McpHttpServer.layerMcpTransport(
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
      ).pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (token) =>
              Effect.succeed(
                token === providerToken
                  ? (providerScope as McpInvocationContext.McpThreadInvocationScope)
                  : undefined,
              ),
          }),
        ),
        Layer.provide(
          Layer.succeed(McpHttpServer.McpClientAuthenticator, {
            authenticate: (request) =>
              Effect.succeed(
                request.headers.authorization === `Bearer ${clientToken}` ? clientScope : undefined,
              ),
          }),
        ),
        Layer.provide(ServerHttp.layerBrowserApiCors),
        Layer.provide(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-origin-test-" }).pipe(
            Layer.provide(NodeServices.layer),
          ),
        ),
      );
      const traced = recordSpans();
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
        Effect.withTracer(traced.tracer),
      );
      const httpClient = yield* HttpClient.HttpClient;
      const call = (token: string | undefined) =>
        Effect.gen(function* () {
          const headers = {
            accept: "application/json, text/event-stream",
            ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
          };
          const initialize = yield* httpClient.post("/mcp", {
            headers,
            body: HttpBody.text(
              `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
              "application/json",
            ),
          });
          if (initialize.status !== 200) return initialize;
          return yield* httpClient.post("/mcp", {
            headers: {
              ...headers,
              "mcp-session-id": initialize.headers["mcp-session-id"]!,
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
        httpClient.execute(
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
      Layer.mock(ServerEnvironment.ServerEnvironment)({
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
      const httpClient = yield* HttpClient.HttpClient;
      const initialize = (authorization?: string) =>
        httpClient.post("/mcp", {
          headers: {
            accept: "application/json, text/event-stream",
            ...(authorization === undefined ? {} : { authorization }),
          },
          body: HttpBody.text(
            `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"mcp-header-test","version":"1.0.0"}}}`,
            "application/json",
          ),
        });

      for (const scheme of ["Bearer", "bearer", "bEaReR"]) {
        for (const [kind, token] of [
          ["provider", providerToken],
          ["OAuth", oauth.token],
        ]) {
          const response = yield* initialize(`${scheme} ${token}`);
          expect.soft(response.status, `${kind} ${scheme}`).toBe(200);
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
        expect(body).not.toContain(providerToken);
        expect(body).not.toContain(oauth.token);
        expect(JSON.stringify(response.headers)).not.toContain(providerToken);
        expect(JSON.stringify(response.headers)).not.toContain(oauth.token);
      }
      yield* registry.revokeThread(threadId);
      yield* auth.revokeSession(oauth.sessionId);
      for (const token of [providerToken, oauth.token]) {
        expect((yield* initialize(`bearer ${token}`)).status).toBe(401);
      }
      expect(JSON.stringify(messages)).not.toContain(providerToken);
      expect(JSON.stringify(messages)).not.toContain(oauth.token);
      expect(JSON.stringify(messages)).not.toContain(providerToken.toUpperCase());
      expect(JSON.stringify(messages)).not.toContain(oauth.token.toUpperCase());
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
      const scope: McpInvocationContext.McpInvocationScope = {
        environmentId,
        requestNamespace: `client:${token}`,
        thread: undefined,
        client: { sessionId: token, label: "Hosted agent", access: "full-access" },
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      const serverLayer = McpHttpServer.layerMcpTransport(
        McpHttpServer.layerAttachmentToolkit,
      ).pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: () => Effect.undefined,
          }),
        ),
        // Signs in the way an OAuth client such as a hosted ChatGPT app does.
        Layer.provide(
          Layer.succeed(McpHttpServer.McpClientAuthenticator)({
            authenticate: (request) =>
              Effect.succeed(
                request.headers.authorization === `Bearer ${token}` ? scope : undefined,
              ),
          }),
        ),
        Layer.provide(
          AssetSigner.layer.pipe(
            Layer.provideMerge(ServerSecretStore.layer),
            Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-upload-" })),
            Layer.provideMerge(DocumentText.layer),
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const httpClient = yield* HttpClient.HttpClient;
      const prepareUpload = (proxyHeaders: Record<string, string>) =>
        Effect.gen(function* () {
          const headers = {
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${token}`,
            ...proxyHeaders,
          };
          const initialize = yield* httpClient.post("/mcp", {
            headers,
            body: HttpBody.text(
              `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
              "application/json",
            ),
          });
          const response = yield* httpClient.post("/mcp", {
            headers: {
              ...headers,
              "mcp-session-id": initialize.headers["mcp-session-id"]!,
              "mcp-protocol-version": "2025-06-18",
            },
            body: HttpBody.text(
              JSON.stringify({
                jsonrpc: "2.0",
                id: 2,
                method: "tools/call",
                params: {
                  name: "t3_attachment_prepare_upload",
                  arguments: {
                    upload: {
                      type: "image",
                      name: "shot.png",
                      mimeType: "image/png",
                      sizeBytes: 6,
                    },
                  },
                },
              }),
              "application/json",
            ),
          });
          const body = (yield* response.json) as {
            result: { structuredContent: { uploadUrl: string } };
          };
          return body.result.structuredContent;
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

it.effect("hides tools for links and refuses another environment while the beta is off", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const token = "linksToken";
      const scope: McpInvocationContext.McpThreadInvocationScope = {
        environmentId,
        requestNamespace: token,
        thread: {
          threadId: ThreadId.make("thread-links"),
          providerSessionId: token,
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      const LinksToolkit = Toolkit.make(
        Tool.make("links", {
          description: "Lists links.",
          success: Schema.Struct({ links: Schema.Number }),
          failure: OrchestratorMcpFailure,
          failureMode: "return",
        }).annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileLinksOff),
        Tool.make("where", {
          description: "Says where it ran.",
          parameters: Schema.Struct({ environmentId: OrchestratorMcpEnvironmentTarget }),
          success: Schema.Struct({ ranIn: Schema.String }),
          failure: OrchestratorMcpFailure,
          failureMode: "return",
        }),
      );
      const settingsContext = yield* Layer.build(ServerSettings.layerTest());
      const settings = Context.get(settingsContext, ServerSettings.ServerSettingsService);
      const serverLayer = McpHttpServer.layerMcpTransport(
        McpHttpServer.toolkitRegistration(
          LinksToolkit,
          McpToolAccess.toLayer(LinksToolkit, {
            links: McpToolAccess.reads(() => Effect.succeed({ links: 0 })),
            where: McpToolAccess.reads(() => Effect.succeed({ ranIn: "here" })),
          }),
        ),
      ).pipe(
        Layer.provide(Layer.succeedContext(settingsContext)),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (presented) => Effect.succeed(presented === token ? scope : undefined),
          }),
        ),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const httpClient = yield* HttpClient.HttpClient;
      const headers = {
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
      };
      const initialize = yield* httpClient.post("/mcp", {
        headers,
        body: HttpBody.text(
          `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
          "application/json",
        ),
      });
      const rpc = (method: string, params: object) =>
        httpClient
          .post("/mcp", {
            headers: {
              ...headers,
              "mcp-session-id": initialize.headers["mcp-session-id"]!,
              "mcp-protocol-version": "2025-06-18",
            },
            body: HttpBody.text(
              JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
              "application/json",
            ),
          })
          .pipe(Effect.flatMap((response) => response.json));
      const listed = () =>
        rpc("tools/list", {}).pipe(
          Effect.map((body) =>
            (body as { result: { tools: ReadonlyArray<{ name: string }> } }).result.tools.map(
              (tool) => tool.name,
            ),
          ),
        );
      const ranIn = (where: EnvironmentId) =>
        rpc("tools/call", { name: "where", arguments: { environmentId: where } }).pipe(
          Effect.map(
            (body) =>
              (
                body as {
                  result: {
                    isError?: boolean;
                    structuredContent?: unknown;
                    content: ReadonlyArray<{ text: string }>;
                  };
                }
              ).result,
          ),
        );
      const elsewhere = EnvironmentId.make("environment-elsewhere");

      expect(yield* listed()).toEqual(["where"]);
      expect(yield* ranIn(elsewhere)).toMatchObject({
        isError: true,
        content: [{ text: expect.stringContaining("Linked environments is off on this machine") }],
      });
      expect((yield* ranIn(environmentId)).structuredContent).toEqual({ ranIn: "here" });

      yield* settings.updateSettings({ linkedEnvironmentsEnabled: true });
      expect(yield* listed()).toEqual(["links", "where"]);
      // On, the call goes on to the forwarding, which this server lacks.
      expect(yield* ranIn(elsewhere)).toMatchObject({
        isError: true,
        content: [{ text: expect.stringContaining("cannot reach linked environments") }],
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("offers agent feedback tools only while the setting is on, to every client", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const agentScope: McpInvocationContext.McpThreadInvocationScope = {
        environmentId,
        requestNamespace: "agentToken",
        thread: {
          threadId: ThreadId.make("thread-feedback"),
          providerSessionId: "agentToken",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      // Any OAuth client can register under the label `t3 feedback` signs in with.
      const cliScope: McpInvocationContext.McpInvocationScope = {
        environmentId,
        requestNamespace: "cliToken",
        thread: undefined,
        client: { sessionId: "cli", label: FEEDBACK_CLI_CLIENT_LABEL, access: "full-access" },
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      const settingsContext = yield* Layer.build(ServerSettings.layerTest());
      const settings = Context.get(settingsContext, ServerSettings.ServerSettingsService);
      const serverLayer = McpHttpServer.layerMcpTransport(
        Layer.mergeAll(
          McpHttpServer.toolkitRegistration(FeedbackToolkit, FeedbackHandlers.layer),
          McpHttpServer.layerToolSearch,
        ),
      ).pipe(
        Layer.provide(Layer.succeedContext(settingsContext)),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(Layer.mock(Feedback.FeedbackService)({})),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (token) => Effect.succeed(token === "agentToken" ? agentScope : undefined),
          }),
        ),
        Layer.provide(
          Layer.succeed(McpHttpServer.McpClientAuthenticator)({
            authenticate: (request) =>
              Effect.succeed(
                request.headers.authorization === "Bearer cliToken" ? cliScope : undefined,
              ),
          }),
        ),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const httpClient = yield* HttpClient.HttpClient;
      const rpc = (token: string, method: string, params: object) =>
        Effect.gen(function* () {
          const headers = {
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${token}`,
          };
          const initialize = yield* httpClient.post("/mcp", {
            headers,
            body: HttpBody.text(
              `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
              "application/json",
            ),
          });
          const response = yield* httpClient.post("/mcp", {
            headers: {
              ...headers,
              "mcp-session-id": initialize.headers["mcp-session-id"]!,
              "mcp-protocol-version": "2025-06-18",
            },
            body: HttpBody.text(
              JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
              "application/json",
            ),
          });
          // tool_search answers as a stream, its result after the list_changed notice.
          const text = yield* response.text;
          const messages = text.startsWith("data:")
            ? text
                .split("\n")
                .filter((line) => line.startsWith("data:"))
                .map((line) => JSON.parse(line.slice(5)) as { readonly id?: number })
            : [JSON.parse(text) as { readonly id?: number }];
          return messages.find((message) => message.id === 2) as {
            readonly result?: {
              readonly tools?: ReadonlyArray<{ readonly name: string }>;
              readonly structuredContent?: { readonly tools?: ReadonlyArray<{ name: string }> };
              readonly content?: ReadonlyArray<{ readonly text: string }>;
            };
            readonly error?: unknown;
          };
        });
      const listed = (token: string) =>
        rpc(token, "tools/list", {}).pipe(
          Effect.map((body) => body.result?.tools?.map((tool) => tool.name)),
        );
      // Only provider sessions can search.
      const found = rpc("agentToken", "tools/call", {
        name: "tool_search",
        arguments: { query: "t3_feedback feedback report" },
      }).pipe(
        Effect.map((body) => body.result?.structuredContent?.tools?.map((tool) => tool.name)),
      );
      const report = (token: string) =>
        rpc(token, "tools/call", {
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
        const scopeFor = (
          token: string,
          subagent: boolean,
        ): McpInvocationContext.McpThreadInvocationScope => ({
          environmentId,
          requestNamespace: token,
          thread: {
            threadId: ThreadId.make(`thread-${token}`),
            providerSessionId: token,
            providerInstanceId: ProviderInstanceId.make("codex"),
            subagent,
          },
          client: undefined,
          capabilities: new Set(["pull-requests"]),
          issuedAt: 1,
        });
        const scopes = new Map([
          ["parentToken", scopeFor("parentToken", false)],
          ["childToken", scopeFor("childToken", true)],
          ["noForgeToken", scopeFor("noForgeToken", false)],
        ]);
        const serverLayer = McpHttpServer.layerMcpTransport(
          McpHttpServer.layerPullRequestsToolkit,
        ).pipe(
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(
            Layer.mock(McpSessionRegistry.McpSessionRegistry)({
              resolve: (token) => Effect.succeed(scopes.get(token)),
            }),
          ),
          Layer.provide(
            Layer.mergeAll(
              McpToolAccessTestkit.liveThreadsLayer,
              Layer.mock(ProjectService.ProjectService)({}),
              Layer.mock(PullRequestReviewGuideService.PullRequestReviewGuideService)({}),
              Layer.mock(PullRequestService.PullRequestService)({
                servesProject: (projectId) => Effect.succeed(projectId !== "project-noForgeToken"),
              }),
              Layer.mock(GitManager.GitManager)({}),
              Layer.mock(WorkspaceFolders.WorkspaceFolders)({}),
              Layer.mock(Orchestrator.OrchestratorV2)({}),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThreadShell: (threadId) =>
                  Effect.succeed({
                    projectId: ProjectId.make(threadId.replace("thread-", "project-")),
                  } as never),
              }),
              NodeServices.layer,
              NodeCrypto.layer,
            ),
          ),
        );
        yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
          Layer.build,
        );
        const httpClient = yield* HttpClient.HttpClient;
        const listedTools = (token: string) =>
          Effect.gen(function* () {
            const headers = {
              accept: "application/json, text/event-stream",
              authorization: `Bearer ${token}`,
            };
            const initialize = yield* httpClient.post("/mcp", {
              headers,
              body: HttpBody.text(
                `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
                "application/json",
              ),
            });
            const listed = yield* httpClient.post("/mcp", {
              headers: {
                ...headers,
                "mcp-session-id": initialize.headers["mcp-session-id"]!,
                "mcp-protocol-version": "2025-06-18",
              },
              body: HttpBody.text(
                `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}`,
                "application/json",
              ),
            });
            const body = (yield* listed.json) as {
              readonly result: { readonly tools: ReadonlyArray<{ readonly name: string }> };
            };
            return body.result.tools.map((tool) => tool.name);
          });

        const parentTools = yield* listedTools("parentToken");
        const childTools = yield* listedTools("childToken");
        expect(parentTools).toEqual(
          expect.arrayContaining([
            "link_pull_request",
            "watch_pull_request",
            "unwatch_pull_request",
          ]),
        );
        expect(childTools).toContain("link_pull_request");
        expect(childTools).not.toContain("watch_pull_request");
        expect(childTools).not.toContain("unwatch_pull_request");
        expect(parentTools).toEqual(
          expect.arrayContaining([
            "pull_request_read",
            "pull_request_review",
            "pull_request_merge",
            "ci_logs",
            "ci_rerun",
          ]),
        );
        const noForgeTools = yield* listedTools("noForgeToken");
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
      const scope: McpInvocationContext.McpThreadInvocationScope = {
        environmentId,
        requestNamespace: "hungForgeToken",
        thread: {
          threadId: ThreadId.make("thread-hungForge"),
          providerSessionId: "hungForgeToken",
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          subagent: false,
        },
        client: undefined,
        capabilities: new Set(["pull-requests"]),
        issuedAt: 1,
      };
      const serverLayer = McpHttpServer.layerMcpTransport(
        McpHttpServer.layerPullRequestsToolkit,
      ).pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (token) => Effect.succeed(token === "hungForgeToken" ? scope : undefined),
          }),
        ),
        Layer.provide(
          Layer.mergeAll(
            McpToolAccessTestkit.liveThreadsLayer,
            Layer.mock(ProjectService.ProjectService)({}),
            Layer.mock(PullRequestReviewGuideService.PullRequestReviewGuideService)({}),
            // A `gh auth token` stuck on the secret service never hands back an answer in time.
            Layer.mock(PullRequestService.PullRequestService)({
              servesProject: () =>
                Deferred.succeed(lookupStarted, undefined).pipe(Effect.andThen(Effect.never)),
            }),
            Layer.mock(GitManager.GitManager)({}),
            Layer.mock(WorkspaceFolders.WorkspaceFolders)({}),
            Layer.mock(Orchestrator.OrchestratorV2)({}),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: () =>
                Effect.succeed({ projectId: ProjectId.make("project-1") } as never),
            }),
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const httpClient = yield* HttpClient.HttpClient;
      const initialize = yield* httpClient
        .post("/mcp", {
          headers: {
            accept: "application/json, text/event-stream",
            authorization: "Bearer hungForgeToken",
          },
          body: HttpBody.text(
            `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
            "application/json",
          ),
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(lookupStarted);
      yield* TestClock.adjust("1 second");
      const response = yield* Fiber.join(initialize);
      expect(response.status).toBe(200);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "narrows an OAuth client's modes to the T3-Mode-Limit it sends, and never widens them",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const clientToken = "client-payload.client-signature";
        const clientScope: McpInvocationContext.McpInvocationScope = {
          environmentId,
          requestNamespace: "client:linked",
          thread: undefined,
          client: { sessionId: "linked", label: "T3 Code · laptop", access: "auto" },
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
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
        const serverLayer = McpHttpServer.layerMcpTransport(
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
        ).pipe(
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
          Layer.provide(
            Layer.mock(McpSessionRegistry.McpSessionRegistry)({
              resolve: () => Effect.undefined,
            }),
          ),
          Layer.provide(
            Layer.succeed(McpHttpServer.McpClientAuthenticator, {
              authenticate: (request) =>
                Effect.succeed(
                  request.headers.authorization === `Bearer ${clientToken}`
                    ? clientScope
                    : undefined,
                ),
            }),
          ),
        );
        yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
          Layer.build,
        );
        const httpClient = yield* HttpClient.HttpClient;
        const decodeOutcome = Schema.decodeUnknownEffect(
          Schema.fromJsonString(
            Schema.Struct({
              result: Schema.Struct({
                content: Schema.Array(Schema.Struct({ text: Schema.String })),
              }),
            }),
          ),
        );
        const decodeText = Schema.decodeUnknownEffect(
          Schema.fromJsonString(
            Schema.Union([
              Schema.Struct({ modes: Schema.String }),
              Schema.Struct({ code: Schema.String }),
            ]),
          ),
        );
        /** Starts a thread as the client, with `limit` as T3-Mode-Limit; the HTTP status or the outcome. */
        const start = (limit: string | undefined, args: Record<string, string> = {}) =>
          Effect.gen(function* () {
            const headers = {
              accept: "application/json, text/event-stream",
              authorization: `Bearer ${clientToken}`,
              ...(limit === undefined ? {} : { "t3-mode-limit": limit }),
            };
            const initialize = yield* httpClient.post("/mcp", {
              headers,
              body: HttpBody.text(
                `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
                "application/json",
              ),
            });
            if (initialize.status !== 200) return initialize.status;
            const response = yield* httpClient.post("/mcp", {
              headers: {
                ...headers,
                "mcp-session-id": initialize.headers["mcp-session-id"]!,
                "mcp-protocol-version": "2025-06-18",
              },
              body: HttpBody.text(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: 2,
                  method: "tools/call",
                  params: { name: "starts", arguments: args },
                }),
                "application/json",
              ),
            });
            const body = yield* decodeOutcome(yield* response.text);
            const outcome = yield* decodeText(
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
      const scopeFor = (token: string): McpInvocationContext.McpThreadInvocationScope => ({
        environmentId,
        requestNamespace: token,
        thread: {
          threadId: ThreadId.make(`thread-${token}`),
          providerSessionId: token,
          providerInstanceId: ProviderInstanceId.make("copilot"),
          bot: token.startsWith("bot"),
        },
        client: undefined,
        capabilities: new Set(["orchestration", "device"]),
        issuedAt: 1,
      });
      const scopes = new Map([
        ["deferringToken", scopeFor("deferringToken")],
        ["proxyToken", scopeFor("proxyToken")],
        ["otherToken", scopeFor("otherToken")],
      ]);
      const tool = (name: string, description: string) =>
        Tool.make(name, {
          description,
          parameters: Schema.Struct({ url: Schema.optional(Schema.String) }),
          success: Schema.Struct({ ok: Schema.Boolean }),
          failure: OrchestratorMcpFailure,
          failureMode: "return",
        });
      const disabledTool = Tool.make("disabled_secret", {
        description: "Hidden browser tool.",
        success: Schema.Struct({ ok: Schema.Boolean }),
        failure: OrchestratorMcpFailure,
        failureMode: "return",
      }).annotate(McpSchema.EnabledWhen, () => false);
      const oversizedTool = Tool.make("oversized_budget_tool", {
        description: "Budget boundary test tool with a giant schema.",
        parameters: Schema.Struct({
          payload: Schema.String.annotate({ description: "x".repeat(8_500) }),
        }),
        success: Schema.Struct({ ok: Schema.Boolean }),
        failure: OrchestratorMcpFailure,
        failureMode: "return",
      });
      const smallBudgetTool = Tool.make("small_budget_tool", {
        description: "Budget boundary test tool with a small schema.",
        parameters: Schema.Struct({ flag: Schema.optional(Schema.Boolean) }),
        success: Schema.Struct({ ok: Schema.Boolean }),
        failure: OrchestratorMcpFailure,
        failureMode: "return",
      });
      const OptionalToolkit = Toolkit.make(
        tool("delegate_task", "Delegates a task."),
        tool("preview_open", "Opens a browser preview."),
        tool("schedule_task", "Schedules a task."),
        oversizedTool,
        smallBudgetTool,
        disabledTool,
      );
      const reads = McpToolAccess.reads(() => Effect.succeed({ ok: true }));
      const pngBytes = new Uint8Array([
        137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1,
      ]);
      const serverLayer = McpHttpServer.layerMcpTransport(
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
          McpHttpServer.layerDeviceToolkit,
          McpHttpServer.layerToolSearch,
        ),
      ).pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(
          Layer.mock(DeviceService.DeviceService)({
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
        ),
        Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-proxy-test-" })),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (token) => Effect.succeed(scopes.get(token)),
          }),
        ),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const httpClient = yield* HttpClient.HttpClient;
      const session = (token: string, exposure?: "deferred" | "deferred-proxy") =>
        Effect.gen(function* () {
          const headers = {
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${token}`,
            ...(exposure === undefined ? {} : { "t3-tool-exposure": exposure }),
          };
          const initialize = yield* httpClient.post("/mcp", {
            headers,
            body: HttpBody.text(
              `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
              "application/json",
            ),
          });
          const rpcRaw = (method: string, params: object) =>
            httpClient
              .post("/mcp", {
                headers: {
                  ...headers,
                  "mcp-session-id": initialize.headers["mcp-session-id"]!,
                  "mcp-protocol-version": "2025-06-18",
                },
                body: HttpBody.text(
                  JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
                  "application/json",
                ),
              })
              .pipe(Effect.flatMap((response) => response.text));
          const rpc = (method: string, params: object) =>
            rpcRaw(method, params).pipe(
              // tool_search answers over SSE, after its list_changed notification.
              Effect.map((text): unknown =>
                text
                  .split("\n")
                  .filter((line) => line.startsWith("data: ") || line.startsWith("{"))
                  .map((line) => JSON.parse(line.replace(/^data: /u, "")) as { id?: number })
                  .find((message) => message.id === 2),
              ),
            );
          return {
            listed: rpc("tools/list", {}).pipe(
              Effect.map((body) =>
                (body as { result: { tools: ReadonlyArray<{ name: string }> } }).result.tools
                  .map((listed) => listed.name)
                  .sort(),
              ),
            ),
            callRaw: (name: string, args: object) =>
              rpcRaw("tools/call", { name, arguments: args }),
            call: (name: string, args: object) =>
              rpc("tools/call", { name, arguments: args }).pipe(
                Effect.map(
                  (body) =>
                    body as {
                      readonly result?: {
                        readonly isError?: boolean;
                        readonly structuredContent?: unknown;
                        readonly content?: ReadonlyArray<{
                          readonly type: string;
                          readonly text?: string;
                          readonly mimeType?: string;
                        }>;
                      };
                      readonly error?: { readonly message: string };
                    },
                ),
              ),
          };
        });

      const deferring = yield* session("deferringToken", "deferred");
      const proxying = yield* session("proxyToken", "deferred-proxy");
      const other = yield* session("otherToken");
      expect(yield* deferring.listed).toEqual(["delegate_task", "tool_search"]);
      expect(yield* proxying.listed).toEqual(["delegate_task", "tool_call", "tool_search"]);
      expect(yield* other.listed).toEqual([
        "delegate_task",
        "device_close",
        "device_list",
        "device_open",
        "device_screenshot",
        "oversized_budget_tool",
        "preview_open",
        "schedule_task",
        "small_budget_tool",
      ]);
      // Unlisted tools stay callable.
      expect((yield* deferring.call("schedule_task", {})).result?.structuredContent).toEqual({
        ok: true,
      });

      // Dynamic deferred mode (Copilot): omits inputSchema and adds matches to tools/list.
      expect(
        (yield* deferring.call("tool_search", { query: "browser" })).result?.structuredContent,
      ).toEqual({ tools: [{ name: "preview_open", description: "Opens a browser preview." }] });
      expect(yield* deferring.listed).toEqual(["delegate_task", "preview_open", "tool_search"]);

      // Proxy deferred mode (Antigravity): returns inputSchema, skips disabled tools and list_changed, keeps fixed list.
      const proxySearchRaw = yield* proxying.callRaw("tool_search", { query: "browser" });
      expect(proxySearchRaw).not.toContain("notifications/tools/list_changed");
      const proxySearch = yield* proxying.call("tool_search", { query: "browser" });
      expect(proxySearch.result?.structuredContent).toEqual({
        tools: [
          {
            name: "preview_open",
            description: "Opens a browser preview.",
            inputSchema: expect.objectContaining({ type: "object" }),
          },
        ],
      });
      expect(yield* proxying.listed).toEqual(["delegate_task", "tool_call", "tool_search"]);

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
      const budgetSearch = yield* proxying.call("tool_search", { query: "budget" });
      const budgetPayload = budgetSearch.result?.structuredContent as {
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
      expect(
        (yield* proxying.call("tool_call", { name: "schedule_task", arguments: {} })).result
          ?.structuredContent,
      ).toEqual({ ok: true });
      // Core tools such as delegate_task also work through tool_call if the agent evicts them.
      expect(
        (yield* proxying.call("tool_call", { name: "delegate_task", arguments: {} })).result
          ?.structuredContent,
      ).toEqual({ ok: true });
      const imageCall = yield* proxying.call("tool_call", {
        name: "device_screenshot",
        arguments: {},
      });
      expect(imageCall.result?.content).toEqual(
        expect.arrayContaining([expect.objectContaining({ type: "image", mimeType: "image/png" })]),
      );
      const blockedMeta = yield* proxying.call("tool_call", { name: "tool_call", arguments: {} });
      expect(blockedMeta.error?.message).toContain("Cannot invoke 'tool_call'");
      const blockedDisabled = yield* proxying.call("tool_call", {
        name: "disabled_secret",
        arguments: {},
      });
      expect(blockedDisabled.error?.message).toContain("Tool 'disabled_secret' not found");
      const badArgs = yield* proxying.call("tool_call", {
        name: "preview_open",
        arguments: { url: 123 },
      });
      expect(badArgs.result?.isError).toBe(true);
      expect(badArgs.result?.content?.[0]?.text).toContain("Expected inputSchema:");
      expect(yield* other.listed).toEqual([
        "delegate_task",
        "device_close",
        "device_list",
        "device_open",
        "device_screenshot",
        "oversized_budget_tool",
        "preview_open",
        "schedule_task",
        "small_budget_tool",
      ]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("lists and runs Bot tools only for a Bot thread, deferred or not", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const scopeFor = (token: string): McpInvocationContext.McpThreadInvocationScope => ({
        environmentId,
        requestNamespace: token,
        thread: {
          threadId: ThreadId.make(`thread-${token}`),
          providerSessionId: token,
          providerInstanceId: ProviderInstanceId.make("copilot"),
          bot: token.startsWith("bot"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      });
      const tokens = ["bot", "botDeferred", "plain", "plainDeferred"];
      const scopes = new Map(tokens.map((token) => [token, scopeFor(token)]));
      const workerTool = (name: string) =>
        Tool.make(name, {
          description: name,
          success: Schema.Struct({ ok: Schema.Boolean }),
          failure: OrchestratorMcpFailure,
          failureMode: "return",
        });
      // A Bot launches workers but never does their work itself.
      const WorkerToolkit = Toolkit.make(
        workerTool("delegate_task"),
        workerTool("t3_thread_launch"),
      );
      const reads = McpToolAccess.reads(() => Effect.succeed({ ok: true }));
      const serverLayer = McpHttpServer.layerMcpTransport(
        Layer.mergeAll(
          McpHttpServer.layerBotTools,
          McpHttpServer.layerToolSearch,
          McpHttpServer.toolkitRegistration(
            WorkerToolkit,
            McpToolAccess.toLayer(WorkerToolkit, { delegate_task: reads, t3_thread_launch: reads }),
          ),
        ),
      ).pipe(
        Layer.provide(
          Layer.mock(BotService.BotService)({
            isBot: (threadId) => Effect.succeed(threadId.startsWith("thread-bot")),
            readFiles: () =>
              Effect.succeed({
                preferences: "",
                notes: [
                  {
                    slug: "release",
                    title: "Release",
                    summary: "Ship on Fridays.",
                    updatedAt: "2026-11-20T00:00:00.000Z",
                  },
                ],
              }),
            watches: () => Effect.succeed([]),
            otherBots: () =>
              Effect.succeed([
                { threadId: ThreadId.make("thread-bot-2"), name: "Release captain" },
              ]),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (token) => Effect.succeed(scopes.get(token)),
          }),
        ),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const httpClient = yield* HttpClient.HttpClient;
      const session = (token: string) =>
        Effect.gen(function* () {
          const headers = {
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${token}`,
            ...(token.endsWith("Deferred") ? { "t3-tool-exposure": "deferred" } : {}),
          };
          const initialize = yield* httpClient.post("/mcp", {
            headers,
            body: HttpBody.text(
              `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
              "application/json",
            ),
          });
          const rpc = (method: string, params: object) =>
            httpClient
              .post("/mcp", {
                headers: {
                  ...headers,
                  "mcp-session-id": initialize.headers["mcp-session-id"]!,
                  "mcp-protocol-version": "2025-06-18",
                },
                body: HttpBody.text(
                  JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
                  "application/json",
                ),
              })
              .pipe(
                Effect.flatMap((response) => response.text),
                Effect.map((text) =>
                  text
                    .split("\n")
                    .filter((line) => line.startsWith("data: ") || line.startsWith("{"))
                    .map(
                      (line) =>
                        JSON.parse(line.replace(/^data: /u, "")) as {
                          id?: number;
                          result?: {
                            tools?: ReadonlyArray<{ name: string }>;
                            structuredContent?: unknown;
                          };
                          error?: unknown;
                        },
                    )
                    .find((message) => message.id === 2)!,
                ),
              );
          return {
            listed: rpc("tools/list", {}).pipe(
              Effect.map((body) => body.result!.tools!.map((listed) => listed.name).sort()),
            ),
            call: (name: string, args: object) => rpc("tools/call", { name, arguments: args }),
          };
        });

      const botTools = [
        "t3_bot_avatar_set",
        "t3_bot_memory_read",
        "t3_bot_note_delete",
        "t3_bot_note_read",
        "t3_bot_note_search",
        "t3_bot_note_write",
        "t3_bot_preferences_append",
        "t3_bot_tool_switch",
        "t3_bot_watch_add",
        "t3_bot_watch_remove",
      ];
      const bot = yield* session("bot");
      const botDeferred = yield* session("botDeferred");
      const plain = yield* session("plain");
      const plainDeferred = yield* session("plainDeferred");
      expect(yield* bot.listed).toEqual([...botTools, "t3_thread_launch"]);
      expect(yield* botDeferred.listed).toEqual([...botTools, "tool_search"]);
      expect(yield* plain.listed).toEqual(["delegate_task", "t3_thread_launch"]);
      expect(yield* plainDeferred.listed).toEqual(["delegate_task", "tool_search"]);
      expect((yield* bot.call("delegate_task", {})).result?.structuredContent).toBeUndefined();
      expect((yield* plain.call("delegate_task", {})).result?.structuredContent).toEqual({
        ok: true,
      });
      expect(
        (yield* plainDeferred.call("tool_search", { query: "bot notes" })).result
          ?.structuredContent,
      ).toEqual({ tools: [] });

      expect((yield* bot.call("t3_bot_memory_read", {})).result?.structuredContent).toEqual({
        instructions: "",
        notes: [
          {
            slug: "release",
            title: "Release",
            summary: "Ship on Fridays.",
            updatedAt: "2026-11-20T00:00:00.000Z",
          },
        ],
        watches: [],
        bots: [{ threadId: "thread-bot-2", name: "Release captain" }],
      });
      const refused = yield* plain.call("t3_bot_memory_read", {});
      expect(refused.result?.structuredContent).toBeUndefined();
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
