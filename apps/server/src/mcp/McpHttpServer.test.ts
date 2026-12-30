import { type BotAsker } from "@t3tools/contracts/bots";
import { type OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { TeamRelayError } from "@t3tools/contracts/teamRelay";
import { expect, it } from "@effect/vitest";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  EventId,
  ProjectId,
  ThreadId,
  BotId,
  MessageId,
  RunId,
} from "@t3tools/contracts/baseSchemas";
import { DeviceId } from "@t3tools/contracts/device";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpCapabilitiesResult,
} from "@t3tools/contracts/orchestratorMcp";
import { PreviewTabId } from "@t3tools/contracts/preview";
import { ProviderInstanceId, ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as NetService from "@t3tools/shared/Net";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as NetAddress from "effect/net/NetAddress";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as BotThreads from "../bots/BotThreads.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as ThreadHandoff from "../peer/handoff/ThreadHandoff.ts";
import * as TeamRelay from "../teamRelay/TeamRelay.ts";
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
import * as ServerHttp from "../http.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as PullRequestSyncReactor from "../orchestration-v2/PullRequestSyncReactor.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as PullRequestFilesViewed from "../persistence/PullRequestFilesViewed.ts";
import * as PullRequestReviewGuides from "../persistence/PullRequestReviewGuides.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as PullRequestProviderRegistry from "../pullRequest/PullRequestProviderRegistry.ts";
import * as PullRequestReadCache from "../pullRequest/PullRequestReadCache.ts";
import * as PullRequestReviewGuideService from "../pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import { advertisedJsonSchema } from "./advertisedJsonSchema.ts";
import * as McpClientInput from "./McpClientInput.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import * as McpToolAccessTestkit from "./McpToolAccess.testkit.ts";
import * as McpToolExposure from "./McpToolExposure.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import * as ThreadMetadataMcpService from "./ThreadMetadataMcpService.ts";
import * as OrchestratorHandlers from "./toolkits/orchestrator/handlers.ts";
import * as PreviewAutomationBroker from "./PreviewAutomationBroker.ts";
import * as FeedbackHandlers from "./toolkits/feedback/handlers.ts";
import { FeedbackToolkit } from "./toolkits/feedback/tools.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import { PreviewToolkit } from "./toolkits/preview/tools.ts";
import { PreviewControlsToolkit } from "./toolkits/previewControls/tools.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";

const environmentId = EnvironmentId.make("environment-mcp-test");
const environmentDescriptor = descriptorOf(environmentId, "MCP HTTP server test");
const layerEnvironment = Layer.succeed(ServerEnvironment.ServerEnvironment, {
  getEnvironmentId: Effect.succeed(environmentDescriptor.environmentId),
  getDescriptor: Effect.succeed(environmentDescriptor),
});
const layerSessionRegistry = McpSessionRegistry.layer.pipe(
  Layer.provide(layerEnvironment),
  Layer.provide(NodeCrypto.layer),
);

const makeLayerMcpSupport = (prefix: string) =>
  Layer.mergeAll(
    OrchestratorMcpService.layer,
    PreviewManager.layer,
    PreviewAutomationBroker.layer,
    DocumentText.layer,
  ).pipe(
    Layer.provideMerge(
      McpToolkitSupport.makeMcpTestBaseLayer({
        prefix,
        name: prefix,
        environmentDescriptor,
      }),
    ),
  );

const layerLiveThreadShell = Layer.effect(
  ThreadManagementService.ThreadManagementService,
  Effect.map(ThreadManagementService.ThreadManagementService, (real) =>
    ThreadManagementService.ThreadManagementService.of({
      ...real,
      getThreadShell: (id) => Effect.succeed(McpToolAccessTestkit.liveThreadShell(id)),
    }),
  ),
);

const makeLayerPullRequestsSupport = (
  prefix: string,
  servesProject: PullRequestService.PullRequestService["Service"]["servesProject"],
) => {
  const layerSupport = makeLayerMcpSupport(prefix);
  const layerPullRequests = PullRequestService.layer.pipe(
    Layer.provide(PullRequestProviderRegistry.layer),
    Layer.provide(PullRequestFilesViewed.layer),
    Layer.provide(PullRequestReadCache.layer),
    Layer.provide(SourceControlRateLimit.layer),
  );
  const layerPullRequestsOverride = Layer.effect(
    PullRequestService.PullRequestService,
    Effect.map(PullRequestService.PullRequestService, (real) =>
      PullRequestService.PullRequestService.of({
        ...real,
        servesProject,
      }),
    ),
  ).pipe(Layer.provide(layerPullRequests));
  const layerGitManager = GitManager.layer.pipe(Layer.provide(layerPullRequestsOverride));
  return Layer.mergeAll(
    layerPullRequestsOverride,
    PullRequestReviewGuideService.layer.pipe(
      Layer.provide(PullRequestReviewGuides.layer),
      Layer.provide(layerPullRequestsOverride),
    ),
    layerGitManager,
    PullRequestSyncReactor.layer.pipe(
      Layer.provide(layerGitManager),
      Layer.provide(layerPullRequestsOverride),
    ),
    WorkspaceFolders.layer,
  ).pipe(Layer.provideMerge(layerSupport));
};

const seedThread = (
  eventSink: EventSink.EventSinkV2["Service"],
  threadId: ThreadId,
  projectId: ProjectId,
) =>
  eventSink.write({
    events: [
      {
        id: EventId.make(`seed:${threadId}`),
        type: "thread.created",
        threadId,
        occurredAt: DateTime.makeUnsafe(0),
        payload: McpToolAccessTestkit.idleThreadProjection({
          ...McpToolAccessTestkit.liveThreadShell(threadId),
          projectId,
        }).thread,
      },
    ],
  });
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
    Layer.provide(layerLiveThreadShell),
    Layer.provide(makeLayerMcpSupport("t3-mcp-http-server-test-")),
    Layer.provideMerge(NodeServices.layer),
  );
};

it.effect.each([
  { mode: "default", input: {}, images: false },
  { mode: "explicit image", input: { includeImage: true }, images: true },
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

it.effect("saves a screenshot from a host that returns only its URL and pixels", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
      const connected = yield* Deferred.make<void>();
      const png =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
      const events = yield* broker.connect({ clientId: "mcp-save-only-client", environmentId });
      yield* Stream.runForEach(events, (event) => {
        if (event.type === "connected") return Deferred.succeed(connected, undefined);
        expect(event.request.input).toEqual({ fullScreenshot: true, pageDetailsRequired: false });
        return broker.respond({
          clientId: "mcp-save-only-client",
          connectionId: event.connectionId,
          requestId: event.request.requestId,
          ok: true,
          result: {
            url: "http://example.test/",
            screenshot: { mimeType: "image/png", data: png, width: 1, height: 1 },
          },
        });
      }).pipe(Effect.forkScoped);
      yield* Deferred.await(connected);

      const snapshot = yield* callSnapshot({ tabId: alternateTabId, save: true });
      expect(snapshot.structuredContent).toEqual({
        url: "http://example.test/",
        screenshotPath: expect.any(String),
      });
      const { screenshotPath } = snapshot.structuredContent as { readonly screenshotPath: string };
      const saved = yield* (yield* FileSystem.FileSystem).readFile(screenshotPath);
      expect(Buffer.from(saved).toString("base64")).toBe(png);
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

it.effect.each([
  { name: "object", encode: (target: unknown) => target },
  { name: "JSON text", encode: (target: unknown) => JSON.stringify(target) },
])("rejects unknown delegate target keys: $name", ({ encode }) => {
  const calls: Array<unknown> = [];
  return Effect.gen(function* () {
    const target = encode({ providerInstanceId: "antigravity", modelName: "claude-opus-5-5" });
    const error = yield* Effect.flip(callTool("delegate_task", { task: "Inspect", target }));
    expect(error).toBeInstanceOf(McpSchema.InvalidParams);
    expect(error.message).toContain('Unknown argument "target.modelName"');
    expect(error.message).toContain("target.model,");
    expect(calls).toEqual([]);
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

it.effect(
  "a tool asks a sessionless client for approval and reads the answer on the next call",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const registryContext = yield* Layer.build(layerSessionRegistry);
        const registry = Context.get(registryContext, McpSessionRegistry.McpSessionRegistry);
        const issued = yield* registry.issue({
          threadId: ThreadId.make("thread-provider"),
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          capabilities: new Set(["orchestration"]),
        });
        const token = issued.config.authorizationHeader.slice("Bearer ".length);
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
          Layer.provide(Layer.succeedContext(registryContext)),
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
      const registryContext = yield* Layer.build(layerSessionRegistry);
      const registry = Context.get(registryContext, McpSessionRegistry.McpSessionRegistry);
      const issued = yield* registry.issue({
        threadId: ThreadId.make("thread-provider"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        capabilities: new Set(["orchestration"]),
      });
      const token = issued.config.authorizationHeader.slice("Bearer ".length);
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
        Layer.provide(Layer.succeedContext(registryContext)),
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

it.effect("runs work after a written tool reply, never after a cancelled call's empty 200", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const registryContext = yield* Layer.build(layerSessionRegistry);
      const registry = Context.get(registryContext, McpSessionRegistry.McpSessionRegistry);
      const issued = yield* registry.issue({
        threadId: ThreadId.make("thread-provider"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        capabilities: new Set(["orchestration"]),
      });
      const held = yield* Deferred.make<void>();
      const written = yield* Deferred.make<void>();
      const ran: Array<{ hold: boolean; replyWritten: boolean }> = [];
      const ProbeToolkit = Toolkit.make(
        Tool.make("probe", {
          description: "Defers work until its reply is written.",
          parameters: Schema.Struct({ hold: Schema.Boolean }),
          success: Schema.Struct({ ok: Schema.Boolean }),
          dependencies: [McpInvocationContext.McpInvocationContext],
        }),
      );
      const layerServer = McpHttpServer.layerMcpTransport(
        McpHttpServer.toolkitRegistration(
          ProbeToolkit,
          McpToolAccess.toLayer(ProbeToolkit, {
            probe: McpToolAccess.reads(({ hold }) =>
              Effect.gen(function* () {
                const scope = yield* McpInvocationContext.McpInvocationContext;
                const request = Option.getOrThrow(
                  yield* Effect.serviceOption(HttpServerRequest.HttpServerRequest),
                );
                const reply = NodeHttpServerRequest.toServerResponse(request);
                yield* scope.afterResponseSent!(
                  Effect.sync(() => ran.push({ hold, replyWritten: reply.writableFinished })).pipe(
                    Effect.andThen(Deferred.succeed(written, undefined)),
                    Effect.asVoid,
                  ),
                );
                if (hold) {
                  yield* Deferred.succeed(held, undefined);
                  return yield* Effect.never;
                }
                return { ok: true };
              }),
            ),
          }),
        ),
      ).pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(Layer.succeedContext(registryContext)),
      );
      yield* HttpRouter.serve(layerServer, {
        disableListenLog: true,
        disableLogger: true,
      }).pipe(Layer.build);
      const httpClient = yield* HttpClient.HttpClient;
      const post = (message: object, headers: Record<string, string> = {}) =>
        httpClient.post("/mcp", {
          headers: {
            accept: "application/json, text/event-stream",
            authorization: issued.config.authorizationHeader,
            ...headers,
          },
          body: HttpBody.text(JSON.stringify({ jsonrpc: "2.0", ...message }), "application/json"),
        });
      const initialize = yield* post({
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "mcp-test", version: "1.0.0" },
        },
      });
      const session = {
        "mcp-session-id": initialize.headers["mcp-session-id"]!,
        "mcp-protocol-version": "2025-06-18",
      };
      const call = (id: number, hold: boolean) =>
        post(
          { id, method: "tools/call", params: { name: "probe", arguments: { hold } } },
          session,
        ).pipe(
          Effect.flatMap((response) =>
            Effect.map(response.text, (text) => ({ status: response.status, text })),
          ),
        );

      const cancelled = yield* call(2, true).pipe(Effect.forkScoped);
      yield* Deferred.await(held);
      yield* post({ method: "notifications/cancelled", params: { requestId: 2 } }, session);
      expect(yield* Fiber.join(cancelled)).toEqual({ status: 200, text: "" });

      expect((yield* call(3, false)).text).toContain('"ok":true');
      yield* Deferred.await(written);
      expect(ran).toEqual([{ hold: false, replyWritten: true }]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("admits provider and OAuth client credentials and points only clients at OAuth", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const registryContext = yield* Layer.build(layerSessionRegistry);
      const registry = Context.get(registryContext, McpSessionRegistry.McpSessionRegistry);
      const providerIssued = yield* registry.issue({
        threadId: ThreadId.make("thread-provider"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        capabilities: new Set(["orchestration"]),
      });
      const providerToken = providerIssued.config.authorizationHeader.slice("Bearer ".length);
      const clientToken = "client-payload.client-signature";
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
        Layer.provide(Layer.succeedContext(registryContext)),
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
        providerIssued.config.providerSessionId,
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
    Layer.provideMerge(layerEnvironment),
    Layer.provideMerge(Sqlite.layerMemory),
    Layer.provide(ServerSecretStore.layer),
    Layer.provideMerge(ManagedPolicy.layerTest()),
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
        Layer.provide(layerSessionRegistry),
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

it.effect("offers agent feedback tools only while the setting is on, to every client", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const registryContext = yield* Layer.build(layerSessionRegistry);
      const registry = Context.get(registryContext, McpSessionRegistry.McpSessionRegistry);
      const agentIssued = yield* registry.issue({
        threadId: ThreadId.make("thread-feedback"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        capabilities: new Set(["orchestration"]),
      });
      const agentToken = agentIssued.config.authorizationHeader.slice("Bearer ".length);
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
        Layer.provide(
          Layer.succeed(
            Feedback.FeedbackService,
            Feedback.FeedbackService.of({
              submit: () => Effect.die("unused feedback"),
            }),
          ),
        ),
        Layer.provide(Layer.succeedContext(registryContext)),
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
      const found = rpc(agentToken, "tools/call", {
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

      expect((yield* settings.getSettings).agentFeedback.mode).toBe("on-request");
      expect(yield* found).toEqual(expect.arrayContaining(["t3_feedback"]));
      for (const token of [agentToken, "cliToken"]) {
        expect(yield* listed(token)).toEqual(["t3_feedback"]);
      }

      yield* settings.updateSettings({ agentFeedback: { mode: "off" } });
      expect(yield* found).toEqual([]);
      for (const token of [agentToken, "cliToken"]) {
        expect(yield* listed(token)).toEqual([]);
        // `t3 feedback` turns exactly this answer into the feedback-off message.
        expect(yield* report(token)).toMatchObject({
          error: { code: -32602, message: "Tool 't3_feedback' not found" },
        });
      }
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "lists watch tools only to threads that are not delegated children, and forge tools only where the project has a forge",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const registryContext = yield* Layer.build(layerSessionRegistry);
        const registry = Context.get(registryContext, McpSessionRegistry.McpSessionRegistry);
        const supportContext = yield* Layer.build(
          makeLayerPullRequestsSupport("t3-mcp-pr-list-", (projectId) =>
            Effect.succeed(projectId !== "project-noForgeToken"),
          ),
        );
        const eventSink = Context.get(supportContext, EventSink.EventSinkV2);
        const issueFor = (name: string, subagent: boolean) =>
          Effect.gen(function* () {
            const tid = ThreadId.make(`thread-${name}`);
            yield* seedThread(eventSink, tid, ProjectId.make(`project-${name}`));
            const issued = yield* registry.issue({
              threadId: tid,
              providerInstanceId: ProviderInstanceId.make("codex"),
              capabilities: new Set(["pull-requests"]),
              subagent,
            });
            return issued.config.authorizationHeader.slice("Bearer ".length);
          });
        const parentToken = yield* issueFor("parentToken", false);
        const childToken = yield* issueFor("childToken", true);
        const noForgeToken = yield* issueFor("noForgeToken", false);
        const serverLayer = McpHttpServer.layerMcpTransport(
          McpHttpServer.layerPullRequestsToolkit,
        ).pipe(
          Layer.provide(Layer.succeedContext(registryContext)),
          Layer.provide(Layer.succeedContext(supportContext)),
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

        const parentTools = yield* listedTools(parentToken);
        const childTools = yield* listedTools(childToken);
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
        const noForgeTools = yield* listedTools(noForgeToken);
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
it.effect("waits on a thread's unanswered forge lookup once, not once per MCP request", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const lookupStarted = yield* Deferred.make<void>();
      const firstAnswer = yield* Deferred.make<boolean>();
      let lookups = 0;
      const registryContext = yield* Layer.build(layerSessionRegistry);
      const registry = Context.get(registryContext, McpSessionRegistry.McpSessionRegistry);
      // A `gh auth token` stuck on the secret service never hands back an answer in time.
      const supportContext = yield* Layer.build(
        makeLayerPullRequestsSupport("t3-mcp-pr-hung-", () =>
          Effect.suspend(() => {
            lookups += 1;
            return lookups === 1
              ? Deferred.succeed(lookupStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(firstAnswer)),
                )
              : Effect.succeed(false);
          }),
        ),
      );
      const eventSink = Context.get(supportContext, EventSink.EventSinkV2);
      const hungThreadId = ThreadId.make("thread-hungForge");
      yield* seedThread(eventSink, hungThreadId, ProjectId.make("project-1"));
      const issued = yield* registry.issue({
        threadId: hungThreadId,
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        capabilities: new Set(["pull-requests"]),
        subagent: false,
      });
      const token = issued.config.authorizationHeader.slice("Bearer ".length);
      const serverLayer = McpHttpServer.layerMcpTransport(
        McpHttpServer.layerPullRequestsToolkit,
      ).pipe(
        Layer.provide(Layer.succeedContext(registryContext)),
        Layer.provide(Layer.succeedContext(supportContext)),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const httpClient = yield* HttpClient.HttpClient;
      const headers = {
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
      };
      const initialize = yield* httpClient
        .post("/mcp", {
          headers,
          body: HttpBody.text(
            `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
            "application/json",
          ),
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(lookupStarted);
      yield* TestClock.adjust("1 second");
      const initialized = yield* Fiber.join(initialize);
      expect(initialized.status).toBe(200);
      const listTools = httpClient
        .post("/mcp", {
          headers: {
            ...headers,
            "mcp-session-id": initialized.headers["mcp-session-id"]!,
            "mcp-protocol-version": "2025-06-18",
          },
          body: HttpBody.text(
            `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}`,
            "application/json",
          ),
        })
        .pipe(
          Effect.flatMap((response) => response.json),
          Effect.map((body) =>
            (
              body as {
                readonly result: { readonly tools: ReadonlyArray<{ readonly name: string }> };
              }
            ).result.tools.map((tool) => tool.name),
          ),
        );

      // The handshake's next request answers at once, with forge tools listed, while the
      // lookup is still out.
      expect(yield* listTools).toContain("pull_request_read");
      expect(lookups).toBe(1);

      // Once the cached answer expires, a new lookup gets its own wait.
      yield* Deferred.succeed(firstAnswer, true);
      yield* TestClock.adjust("1 millis");
      yield* TestClock.adjust("61 seconds");
      expect(yield* listTools).not.toContain("pull_request_read");
      expect(lookups).toBe(2);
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
          Layer.provide(layerSessionRegistry),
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

it.effect("tool_search for pull_request finds the tools that create and merge one", () =>
  Effect.gen(function* () {
    // Registration order in PullRequestsToolkit.
    const registered = [
      "link_pull_request",
      "link_pull_requests",
      "unlink_pull_request",
      "unlink_pull_requests",
      "list_thread_pull_requests",
      "watch_pull_request",
      "unwatch_pull_request",
      "write_pull_request_guides",
      "read_pull_request_guide",
      "pull_request_read",
      "pull_request_list",
      "pull_request_create",
      "pull_request_update",
      "pull_request_respond",
      "pull_request_review",
      "pull_request_merge",
    ].map((name) => ({ name, description: name, inputSchema: { type: "object" } }));
    const exposure = McpToolExposure.make(
      () => registered,
      () => Effect.void,
    );
    const found = yield* exposure.search("session", "pull_request", { mode: "deferred-proxy" });
    expect(found.tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(["pull_request_create", "pull_request_merge"]),
    );
    expect(found.notice).toContain("6 omitted");
  }),
);

// regression: #64624 Qwen Code's own tool_search answers for T3's and only finds listed tools.
it("lists t3_submit_output to a proxying client before any search", () => {
  const exposure = McpToolExposure.make(
    () => [],
    () => Effect.void,
  );
  expect(exposure.isListed("session", "t3_submit_output", "deferred-proxy")).toBe(true);
});

it.effect("lists optional tools to a deferring client only after tool_search loads them", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const registryContext = yield* Layer.build(layerSessionRegistry);
      const registry = Context.get(registryContext, McpSessionRegistry.McpSessionRegistry);
      const issueFor = (name: string) =>
        registry
          .issue({
            threadId: ThreadId.make(`thread-${name}`),
            providerInstanceId: ProviderInstanceId.make("copilot"),
            capabilities: new Set(["orchestration", "device"]),
          })
          .pipe(Effect.map((issued) => issued.config.authorizationHeader.slice("Bearer ".length)));
      const deferringToken = yield* issueFor("deferringToken");
      const proxyToken = yield* issueFor("proxyToken");
      const otherToken = yield* issueFor("otherToken");
      const bubbleToken = yield* issueFor("bubble");
      const layerBubble = Layer.effect(
        ProjectionStore.ProjectionStoreV2,
        Effect.map(ProjectionStore.ProjectionStoreV2, (real) => ({
          ...real,
          getThreadShell: (id: ThreadId) =>
            Effect.succeed({
              ...McpToolAccessTestkit.liveThreadShell(id),
              kind: id === "thread-bubble" ? ("bubble" as const) : ("thread" as const),
            }),
        })),
      );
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
        tool("desktop_observe", "Looks."),
        oversizedTool,
        smallBudgetTool,
        disabledTool,
      );
      const reads = McpToolAccess.reads(() => Effect.succeed({ ok: true }));
      const pngBytes = new Uint8Array([
        137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1,
      ]);
      const layerDevice = Layer.effect(
        DeviceService.DeviceService,
        Effect.map(DeviceService.DeviceService, (real) =>
          DeviceService.DeviceService.of({
            ...real,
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
      ).pipe(Layer.provide(DeviceService.layer.pipe(Layer.provide(NetService.layer))));
      const serverLayer = McpHttpServer.layerMcpTransport(
        Layer.mergeAll(
          McpHttpServer.toolkitRegistration(
            OptionalToolkit,
            McpToolAccess.toLayer(OptionalToolkit, {
              delegate_task: reads,
              preview_open: reads,
              schedule_task: reads,
              desktop_observe: reads,
              oversized_budget_tool: reads,
              small_budget_tool: reads,
              disabled_secret: reads,
            }),
          ),
          McpHttpServer.layerDeviceToolkit,
          McpHttpServer.layerToolSearch,
        ),
      ).pipe(
        Layer.provide(layerDevice),
        Layer.provide(layerLiveThreadShell),
        Layer.provide(layerBubble),
        Layer.provide(
          ServerSettings.layerTest({ enableDesktopControl: true, tandemLiveSession: true }),
        ),
        Layer.provide(makeLayerMcpSupport("t3-mcp-proxy-test-")),
        Layer.provide(Layer.succeedContext(registryContext)),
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
            loadedAtOnce: rpc("tools/list", {}).pipe(
              Effect.map((body) =>
                (
                  body as { result: { tools: ReadonlyArray<{ name: string; _meta?: object }> } }
                ).result.tools.flatMap(({ name, _meta }) =>
                  _meta !== undefined && "anthropic/alwaysLoad" in _meta ? [name] : [],
                ),
              ),
            ),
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

      const deferring = yield* session(deferringToken, "deferred");
      const proxying = yield* session(proxyToken, "deferred-proxy");
      const other = yield* session(otherToken);
      expect(yield* deferring.listed).toEqual(["delegate_task", "tool_search"]);
      expect(yield* proxying.listed).toEqual(["delegate_task", "tool_call", "tool_search"]);
      expect(yield* other.listed).toEqual([
        "delegate_task",
        "desktop_observe",
        "device_close",
        "device_list",
        "device_open",
        "device_screenshot",
        "oversized_budget_tool",
        "preview_open",
        "schedule_task",
        "small_budget_tool",
      ]);
      // A Tandem bubble has the same tools, and Claude loads its usual ones without a search.
      const bubble = yield* session(bubbleToken);
      expect(yield* bubble.listed).toEqual(yield* other.listed);
      expect(yield* bubble.loadedAtOnce).toEqual(["desktop_observe"]);
      expect(yield* other.loadedAtOnce).toEqual([]);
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
      // Antigravity models copy agy's display-only toolSummary into the proxied arguments.
      expect(
        (yield* proxying.call("tool_call", {
          name: "schedule_task",
          arguments: { toolSummary: "Schedule a task" },
        })).result?.structuredContent,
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
      const withToolSummary = yield* proxying.call("tool_call", {
        name: "delegate_task",
        arguments: {},
        toolSummary: "Delegate a child task",
      });
      expect(withToolSummary.result?.structuredContent).toEqual({ ok: true });
      const unknownToolCallArg = yield* proxying.call("tool_call", {
        name: "schedule_task",
        args: {},
      });
      expect(unknownToolCallArg.error?.message).toContain('Unknown argument "args"');
      expect(unknownToolCallArg.error?.message).toContain("Accepted arguments: name, arguments.");
      expect(yield* other.listed).toEqual([
        "delegate_task",
        "desktop_observe",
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

it.effect(
  "bot tool fence gates discovery, project reads, cross-project capabilities, and remote environment calls to personal owner turns",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const localEnv = EnvironmentId.make("env:local-fence");
        const remoteEnv = EnvironmentId.make("env:remote-fence");
        const ownProject = ProjectId.make("project:bots-fence");
        const otherProject = ProjectId.make("project:other-fence");
        const providerInstanceId = ProviderInstanceId.make("codex");
        const activeRunId = RunId.make("run:fence-1");
        const userMessageId = MessageId.make("msg:fence-1");

        const ownerThread = ThreadId.make("thread:fence-owner");
        const guestThread = ThreadId.make("thread:fence-guest");
        const siblingThread = ThreadId.make("thread:fence-sibling");
        const teamThread = ThreadId.make("thread:fence-team");
        const subagentThread = ThreadId.make("thread:fence-subagent");

        const scopeFor = (
          threadId: ThreadId,
          subagent?: boolean,
        ): McpInvocationContext.McpThreadInvocationScope => ({
          environmentId: localEnv,
          capabilities: new Set(["orchestration", "bot"] as const),
          issuedAt: 0,
          requestNamespace: `ns:${threadId}`,
          thread: {
            threadId,
            providerSessionId: `session:${threadId}`,
            providerInstanceId,
            ...(subagent ? { subagent: true } : {}),
          },
          client: undefined,
        });

        const scopes = new Map<string, McpInvocationContext.McpThreadInvocationScope>([
          ["tok-owner", scopeFor(ownerThread)],
          ["tok-guest", scopeFor(guestThread)],
          ["tok-sibling", scopeFor(siblingThread)],
          ["tok-team", scopeFor(teamThread)],
          ["tok-subagent", scopeFor(subagentThread, true)],
        ]);

        const okSchema = Schema.Struct({ ok: Schema.Boolean });
        const envParams = Schema.Struct({
          environmentId: Schema.optional(Schema.String),
          projectId: Schema.optional(Schema.String),
        });
        const FenceToolkit = Toolkit.make(
          Tool.make("bot_routines", {
            description: "Manage routines.",
            success: okSchema,
            failure: OrchestratorMcpFailure,
            failureMode: "return",
          }),
          Tool.make("t3_environment_links", {
            description: "List links.",
            success: okSchema,
            failure: OrchestratorMcpFailure,
            failureMode: "return",
          }),
          Tool.make("t3_project_list", {
            description: "List projects.",
            parameters: envParams,
            success: okSchema,
            failure: OrchestratorMcpFailure,
            failureMode: "return",
          }),
          Tool.make("t3_project_read", {
            description: "Read project.",
            parameters: envParams,
            success: okSchema,
            failure: OrchestratorMcpFailure,
            failureMode: "return",
          }),
          Tool.make("orchestrator_capabilities", {
            description: "Get capabilities.",
            parameters: envParams,
            success: okSchema,
            failure: OrchestratorMcpFailure,
            failureMode: "return",
          }),
          Tool.make("t3_thread_list", {
            description: "List threads.",
            parameters: envParams,
            success: okSchema,
            failure: OrchestratorMcpFailure,
            failureMode: "return",
          }),
        );
        const reads = McpToolAccess.reads(() => Effect.succeed({ ok: true }));

        const askers = new Map<ThreadId, BotAsker>([
          [ownerThread, BotThreads.T3_OWNER_ASKER],
          [guestThread, { channel: "slack", id: "guest-1", displayName: "Guest" }],
          [
            siblingThread,
            {
              channel: BotThreads.BOT_CHANNEL,
              id: BotThreads.formatBotAskerId("bot-other", 1),
              displayName: "Sibling",
              ownerRooted: true,
            },
          ],
          [teamThread, BotThreads.T3_OWNER_ASKER],
          [subagentThread, BotThreads.T3_OWNER_ASKER],
        ]);

        const serverLayer = McpHttpServer.layerMcpTransport(
          Layer.mergeAll(
            McpHttpServer.toolkitRegistration(
              FenceToolkit,
              McpToolAccess.toLayer(FenceToolkit, {
                bot_routines: reads,
                t3_environment_links: reads,
                t3_project_list: reads,
                t3_project_read: reads,
                orchestrator_capabilities: reads,
                t3_thread_list: reads,
              }),
            ),
            McpHttpServer.layerToolSearch,
          ),
        ).pipe(
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(
            // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: (tid) =>
                Effect.succeed({
                  ...McpToolAccessTestkit.liveThreadShell(tid, { activeRunId }),
                  projectId: ownProject,
                  providerInstanceId,
                  lineage: {
                    parentThreadId: tid === subagentThread ? ownerThread : null,
                    relationshipToParent: tid === subagentThread ? "subagent" : null,
                    rootThreadId: tid === subagentThread ? ownerThread : tid,
                  },
                }),
              getThreadRecords: () =>
                Effect.succeed({
                  runs: [{ id: activeRunId, providerInstanceId, userMessageId }],
                } as never),
            }),
          ),
          Layer.provide(
            // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
            Layer.mock(BotThreads.BotThreads)({
              forThread: (tid) =>
                Effect.succeed({
                  botId: BotId.make("bot-sevro"),
                  name: "Sevro",
                  kind: tid === teamThread ? ("team" as const) : ("personal" as const),
                  enabled: true,
                  toolPolicy: { mcpServers: [], allow: ["*"], deny: [] },
                  instructions: "",
                  rulesRev: 0,
                  runtimeMode: "approval-required" as const,
                }),
              askerForMessage: (tid) =>
                Effect.succeed(askers.get(tid) ?? BotThreads.T3_OWNER_ASKER),
            }),
          ),
          Layer.provide(
            // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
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
            };
            const init = yield* httpClient.post("/mcp", {
              headers,
              body: HttpBody.text(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: 1,
                  method: "initialize",
                  params: {
                    protocolVersion: "2025-03-26",
                    capabilities: {},
                    clientInfo: { name: "test", version: "1.0.0" },
                  },
                }),
                "application/json",
              ),
            });
            const sessionId = init.headers["mcp-session-id"]!;
            const rpc = (body: object) =>
              httpClient
                .post("/mcp", {
                  headers: { ...headers, "mcp-session-id": sessionId },
                  body: HttpBody.text(JSON.stringify(body), "application/json"),
                })
                .pipe(Effect.flatMap((response) => response.json));
            return {
              listed: rpc({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }).pipe(
                Effect.map((body) =>
                  (
                    (body as { result: { tools: ReadonlyArray<{ name: string }> } }).result.tools ??
                    []
                  )
                    .map((tool) => tool.name)
                    .toSorted(),
                ),
              ),
              call: (name: string, args: Record<string, unknown>) =>
                rpc({
                  jsonrpc: "2.0",
                  id: 3,
                  method: "tools/call",
                  params: { name, arguments: args },
                }).pipe(
                  Effect.map(
                    (body) =>
                      body as {
                        readonly result?: {
                          readonly isError?: boolean;
                          readonly structuredContent?: unknown;
                        };
                        readonly error?: { readonly message: string };
                      },
                  ),
                ),
            };
          });

        const owner = yield* session("tok-owner");
        const guest = yield* session("tok-guest");
        const sibling = yield* session("tok-sibling");
        const team = yield* session("tok-team");
        const subagent = yield* session("tok-subagent");

        // Team bots and helper subagents do not even list private discovery tools.
        expect(yield* owner.listed).toEqual([
          "bot_routines",
          "orchestrator_capabilities",
          "t3_environment_links",
          "t3_project_list",
          "t3_project_read",
          "t3_thread_list",
        ]);
        expect(yield* team.listed).toEqual([
          "bot_routines",
          "orchestrator_capabilities",
          "t3_thread_list",
        ]);
        expect((yield* owner.call("bot_routines", {})).result?.structuredContent).toEqual({
          ok: true,
        });
        const denied = yield* subagent.call("bot_routines", {});
        expect(denied.error !== undefined || denied.result?.isError === true).toBe(true);
        expect(yield* subagent.listed).toEqual(["orchestrator_capabilities", "t3_thread_list"]);

        // Owner calls succeed across discovery, cross-project capabilities, and remote environment targets.
        for (const [name, args] of [
          ["t3_environment_links", {}],
          ["t3_project_list", {}],
          ["t3_project_read", { projectId: otherProject }],
          ["orchestrator_capabilities", { environmentId: remoteEnv }],
          ["orchestrator_capabilities", { projectId: otherProject }],
          ["t3_thread_list", { environmentId: remoteEnv }],
        ] as const) {
          const ok = yield* owner.call(name, args);
          expect(ok.error, name).toBeUndefined();
          expect(ok.result?.structuredContent, name).toEqual({ ok: true });
        }

        // Guest, owner-rooted sibling bot, team bot, and helper subagent are blocked on every private/remote call,
        // while local capabilities on the bot's own project remain callable.
        for (const [label, caller] of [
          ["guest", guest],
          ["sibling", sibling],
          ["team", team],
          ["subagent", subagent],
        ] as const) {
          const ownCaps = yield* caller.call("orchestrator_capabilities", {
            projectId: ownProject,
          });
          expect(ownCaps.error, `${label} own caps`).toBeUndefined();
          expect(ownCaps.result?.structuredContent, `${label} own caps`).toEqual({ ok: true });
          for (const [name, args] of [
            ["t3_environment_links", {}],
            ["t3_project_list", {}],
            ["t3_project_read", { projectId: otherProject }],
            ["orchestrator_capabilities", { environmentId: remoteEnv }],
            ["orchestrator_capabilities", { projectId: otherProject }],
            ["t3_thread_list", { environmentId: remoteEnv }],
          ] as const) {
            const blocked = yield* caller.call(name, args);
            expect(
              blocked.error !== undefined || blocked.result?.isError === true,
              `${label} ${name}`,
            ).toBe(true);
          }
        }
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "t3_environment_links and remote orchestrator_capabilities report truthful bot readiness and block non-owner turns",
  () =>
    Effect.gen(function* () {
      const localEnv = EnvironmentId.make("env:local");
      const privateEnv = EnvironmentId.make("env:private-vm");
      const readOnlyEnv = EnvironmentId.make("env:readonly-box");
      const offlineEnv = EnvironmentId.make("env:offline-box");
      const expiredEnv = EnvironmentId.make("env:expired-box");
      const threadId = ThreadId.make("thread:bot-owner");
      const activeRunId = RunId.make("run:bot-1");
      const userMessageId = MessageId.make("msg:bot-1");
      const providerInstanceId = ProviderInstanceId.make("codex");
      const futureIso = "2030-01-01T00:00:00.000Z";
      const futureUtc = DateTime.makeUnsafe(futureIso);

      const remoteCaps: OrchestratorMcpCapabilitiesResult = {
        parentThreadId: null,
        inheritedProviderInstanceId: null,
        inheritedModel: null,
        runtimeMode: "full-access",
        interactionMode: "default",
        providers: [
          {
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
            driverKind: ProviderDriverKind.make("claudeAgent"),
            displayName: "Claude",
            models: [{ id: "claude-sonnet-4-6" }],
            authStatus: "authenticated",
            canRunChildTask: true,
            canRunCrossProviderChildTask: true,
            constraints: [],
          },
          {
            providerInstanceId: ProviderInstanceId.make("codex"),
            driverKind: ProviderDriverKind.make("codex"),
            displayName: "Codex",
            models: [{ id: "gpt-5.4" }],
            authStatus: "unknown",
            canRunChildTask: true,
            canRunCrossProviderChildTask: true,
            constraints: [],
          },
        ],
        features: {
          appOwnedSubagents: true,
          asyncPolling: true,
          cancellation: true,
          batchThreadCreation: true,
          threadManagement: true,
          incrementalThreadRead: true,
          scheduledTasks: true,
          maxBatchThreads: 20,
        },
      };

      const buildLayer = (options: {
        readonly personId?: string | undefined;
        readonly relayState?: Ref.Ref<
          | { readonly kind: "signed_in"; readonly personId: string }
          | { readonly kind: "signed_out" }
        >;
        readonly whoamiCalls?: Ref.Ref<number>;
        readonly forwardedLimits?: Ref.Ref<ReadonlyArray<PeerMcpClient.PeerCallLimits>>;
        readonly botRuntimeMode?: RuntimeMode;
        readonly maxRuntimeMode?: RuntimeMode;
        readonly kind?: "personal" | "team";
        readonly asker?: BotAsker;
        readonly subagent?: boolean;
      }) => {
        const shell = {
          id: threadId,
          projectId: ProjectId.make("project:bots"),
          providerInstanceId,
          runtimeMode: "full-access",
          interactionMode: "default",
          activeRunId,
          lineage: {
            parentThreadId: options.subagent ? ThreadId.make("thread:parent") : null,
            relationshipToParent: options.subagent ? "subagent" : null,
            rootThreadId: threadId,
          },
          deletedAt: null,
        } as unknown as OrchestrationV2ThreadShell;
        const baseServices = Layer.mergeAll(
          NodeCrypto.layer,
          Layer.succeed(McpInvocationContext.McpInvocationContext, {
            environmentId: localEnv,
            capabilities: new Set(["orchestration", "bot"] as const),
            issuedAt: 0,
            requestNamespace: "ns:bot-orch",
            thread: {
              threadId,
              providerSessionId: "session:bot-orch",
              providerInstanceId,
              ...(options.subagent ? { subagent: true } : {}),
            },
            client: undefined,
          }),
          // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: () => Effect.succeed(shell),
            getThreadRecords: () =>
              Effect.succeed({
                runs: [{ id: activeRunId, providerInstanceId, userMessageId }],
              } as never),
          }),
          // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
          Layer.mock(BotThreads.BotThreads)({
            forThread: () =>
              Effect.succeed({
                botId: BotId.make("bot-sevro"),
                name: "Sevro",
                kind: options.kind ?? "personal",
                enabled: true,
                toolPolicy: { mcpServers: [], allow: ["*"], deny: [] },
                instructions: "",
                rulesRev: 0,
                runtimeMode: options.botRuntimeMode ?? ("approval-required" as const),
              }),
            askerForMessage: () => Effect.succeed(options.asker ?? BotThreads.T3_OWNER_ASKER),
          }),
          ManagedPolicy.layerTest({
            schemaVersion: 1,
            organization: "Truly Free",
            ...(options.maxRuntimeMode === undefined
              ? {}
              : { limits: { maxRuntimeMode: options.maxRuntimeMode } }),
            privateBotEnvironment: { environmentId: privateEnv, ownerPersonId: "owner-1" },
          }),
          // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
          Layer.mock(TeamRelay.TeamRelay)({
            call: () =>
              Effect.gen(function* () {
                if (options.whoamiCalls !== undefined) {
                  yield* Ref.update(options.whoamiCalls, (count) => count + 1);
                }
                const state =
                  options.relayState !== undefined
                    ? yield* Ref.get(options.relayState)
                    : { kind: "signed_in" as const, personId: options.personId ?? "owner-1" };
                if (state.kind === "signed_out") {
                  return yield* new TeamRelayError({
                    reason: "refused",
                    status: 403,
                    detail: "signed out",
                  });
                }
                return {
                  personId: state.personId,
                  email: "owner@example.test",
                  displayName: "Owner",
                  orgRole: "member",
                };
              }),
          }),
          // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
          Layer.mock(PeerLinks.PeerLinks)({
            disabled: undefined,
            list: Effect.succeed([
              {
                environmentId: privateEnv,
                label: "Private VM",
                urls: ["https://vm.example.test"],
                access: "full-access" as const,
                linkedAt: futureUtc,
                expiresAt: futureUtc,
                lastReachedAt: futureUtc,
                lastError: null,
                status: "reachable" as const,
              },
              {
                environmentId: readOnlyEnv,
                label: "Read-only Box",
                urls: ["https://ro.example.test"],
                access: "read-only" as const,
                linkedAt: futureUtc,
                expiresAt: futureUtc,
                lastReachedAt: futureUtc,
                lastError: null,
                status: "reachable" as const,
              },
              {
                environmentId: offlineEnv,
                label: "Offline Box",
                urls: ["https://offline.example.test"],
                access: "full-access" as const,
                linkedAt: futureUtc,
                expiresAt: futureUtc,
                lastReachedAt: null,
                lastError: "timeout",
                status: "unreachable" as const,
              },
              {
                environmentId: expiredEnv,
                label: "Expired Box",
                urls: ["https://expired.example.test"],
                access: "full-access" as const,
                linkedAt: futureUtc,
                expiresAt: futureUtc,
                lastReachedAt: futureUtc,
                lastError: null,
                status: "expired" as const,
              },
            ]),
            get: (environmentId) =>
              Effect.succeed(
                environmentId === privateEnv
                  ? Option.some({
                      environmentId: privateEnv,
                      label: "Private VM",
                      urls: ["https://vm.example.test"],
                      access: "full-access" as const,
                      linkedAt: futureUtc,
                      expiresAt: futureUtc,
                      lastReachedAt: futureUtc,
                      lastError: null,
                    })
                  : environmentId === readOnlyEnv
                    ? Option.some({
                        environmentId: readOnlyEnv,
                        label: "Read-only Box",
                        urls: ["https://ro.example.test"],
                        access: "read-only" as const,
                        linkedAt: futureUtc,
                        expiresAt: futureUtc,
                        lastReachedAt: futureUtc,
                        lastError: null,
                      })
                    : Option.none(),
              ),
          }),
          // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
          Layer.mock(PeerMcpClient.PeerMcpClient)({
            call: (input) =>
              Effect.gen(function* () {
                if (options.forwardedLimits !== undefined) {
                  yield* Ref.update(options.forwardedLimits, (seen) => [...seen, input.limits]);
                }
                return remoteCaps as never;
              }),
          }),
          // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
          Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
          // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
          Layer.mock(ThreadHandoff.ThreadHandoff)({}),
          // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
          Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({}),
          // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
          Layer.mock(ThreadMetadataMcpService.ThreadMetadataMcpService)({}),
          layerEnvironment,
        );
        return PeerForwarding.layer.pipe(Layer.provideMerge(baseServices));
      };

      const callWith = <Name extends "t3_environment_links" | "orchestrator_capabilities">(
        deps: ReturnType<typeof buildLayer>,
        name: Name,
        params: Record<string, unknown>,
      ) =>
        Effect.gen(function* () {
          const toolkit = yield* OrchestratorToolkit.pipe(
            Effect.provide(
              McpToolAccess.HandlersLayer.layer(OrchestratorHandlers.layer).pipe(
                Layer.provide(deps),
              ),
            ),
          );
          const events = yield* toolkit
            .handle(name, params as never)
            .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(deps));
          return events.at(-1)?.result;
        });

      const ownerWhoamiCalls = yield* Ref.make(0);
      const ownerForwardedLimits = yield* Ref.make<ReadonlyArray<PeerMcpClient.PeerCallLimits>>([]);
      const ownerRelayState = yield* Ref.make<
        { readonly kind: "signed_in"; readonly personId: string } | { readonly kind: "signed_out" }
      >({ kind: "signed_in", personId: "owner-1" });
      const ownerDeps = buildLayer({
        relayState: ownerRelayState,
        whoamiCalls: ownerWhoamiCalls,
        forwardedLimits: ownerForwardedLimits,
      });
      const ownerLinks = (yield* callWith(ownerDeps, "t3_environment_links", {})) as {
        readonly links: ReadonlyArray<{
          readonly environmentId: EnvironmentId;
          readonly privateForOwner?: boolean;
          readonly canDelegate?: boolean;
          readonly delegationBlockers?: ReadonlyArray<string>;
        }>;
      };
      // One verified whoami decision populates both privateForOwner and delegationBlockers.
      expect(yield* Ref.get(ownerWhoamiCalls)).toBe(1);
      expect(ownerLinks.links).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            environmentId: privateEnv,
            privateForOwner: true,
            canDelegate: true,
          }),
          expect.objectContaining({
            environmentId: readOnlyEnv,
            privateForOwner: false,
            canDelegate: false,
            delegationBlockers: [expect.stringContaining("read-only")],
          }),
          expect.objectContaining({
            environmentId: offlineEnv,
            privateForOwner: false,
            canDelegate: false,
            delegationBlockers: [expect.stringContaining("unreachable")],
          }),
          expect.objectContaining({
            environmentId: expiredEnv,
            privateForOwner: false,
            canDelegate: false,
            delegationBlockers: [expect.stringContaining("expired")],
          }),
        ]),
      );

      for (const deniedState of [
        { kind: "signed_in" as const, personId: "owner-2" },
        { kind: "signed_out" as const },
      ]) {
        const deniedWhoamiCalls = yield* Ref.make(0);
        const deniedRelay = yield* Ref.make<
          | { readonly kind: "signed_in"; readonly personId: string }
          | { readonly kind: "signed_out" }
        >(deniedState);
        const deniedDeps = buildLayer({
          relayState: deniedRelay,
          whoamiCalls: deniedWhoamiCalls,
        });
        const deniedLinks = (yield* callWith(deniedDeps, "t3_environment_links", {})) as {
          readonly links: ReadonlyArray<{
            readonly environmentId: EnvironmentId;
            readonly privateForOwner?: boolean;
            readonly canDelegate?: boolean;
            readonly delegationBlockers?: ReadonlyArray<string>;
          }>;
        };
        expect(yield* Ref.get(deniedWhoamiCalls)).toBe(1);
        const privateLink = deniedLinks.links.find((link) => link.environmentId === privateEnv);
        expect(privateLink).toMatchObject({
          privateForOwner: false,
          canDelegate: false,
        });
        expect(privateLink?.delegationBlockers?.join(" ")).toContain("Unable to verify the owner");
        expect(JSON.stringify(deniedLinks)).not.toContain("owner-1");
      }

      const privateCaps = (yield* callWith(ownerDeps, "orchestrator_capabilities", {
        environmentId: privateEnv,
      })) as OrchestratorMcpCapabilitiesResult;
      expect(privateCaps.runtimeMode).toBe("approval-required");
      expect(yield* Ref.get(ownerForwardedLimits)).toEqual([
        { runtimeMode: "approval-required", interactionMode: "default" },
      ]);
      expect(privateCaps.features.batchThreadCreation).toBe(false);
      expect(privateCaps.features.scheduledTasks).toBe(false);
      expect(privateCaps.features.maxBatchThreads).toBe(0);
      expect(privateCaps.features.appOwnedSubagents).toBe(true);
      expect(
        privateCaps.providers.find((p) => p.providerInstanceId === "claudeAgent")?.canRunChildTask,
      ).toBe(true);
      const remoteCodex = privateCaps.providers.find((p) => p.providerInstanceId === "codex");
      expect(remoteCodex?.canRunChildTask).toBe(false);
      expect(remoteCodex?.constraints.join(" ")).toContain("sign-in is not confirmed");

      // Account switch after an earlier verified listing rechecks ownership on execution before forwarding.
      yield* Ref.set(ownerRelayState, { kind: "signed_in", personId: "owner-2" });
      yield* Ref.set(ownerForwardedLimits, []);
      const recheckedAfterSwitch = yield* callWith(ownerDeps, "orchestrator_capabilities", {
        environmentId: privateEnv,
      });
      expect(recheckedAfterSwitch).toMatchObject({
        code: "capability_denied",
      });
      expect(yield* Ref.get(ownerForwardedLimits)).toEqual([]);
      yield* Ref.set(ownerRelayState, { kind: "signed_in", personId: "owner-1" });

      // Managed ceiling caps a full-access bot on both forwarded T3-Mode-Limit and capabilities.
      const ceilingLimits = yield* Ref.make<ReadonlyArray<PeerMcpClient.PeerCallLimits>>([]);
      const ceilingDeps = buildLayer({
        personId: "owner-1",
        botRuntimeMode: "full-access",
        maxRuntimeMode: "auto",
        forwardedLimits: ceilingLimits,
      });
      const ceilingCaps = (yield* callWith(ceilingDeps, "orchestrator_capabilities", {
        environmentId: privateEnv,
      })) as OrchestratorMcpCapabilitiesResult;
      expect(ceilingCaps.runtimeMode).toBe("auto");
      expect(yield* Ref.get(ceilingLimits)).toEqual([
        { runtimeMode: "auto", interactionMode: "default" },
      ]);

      const readOnlyCaps = (yield* callWith(ownerDeps, "orchestrator_capabilities", {
        environmentId: readOnlyEnv,
      })) as OrchestratorMcpCapabilitiesResult;
      expect(readOnlyCaps.features.appOwnedSubagents).toBe(false);
      for (const provider of readOnlyCaps.providers) {
        expect(provider.canRunChildTask).toBe(false);
        expect(provider.constraints.join(" ")).toContain("read-only");
      }

      for (const restricted of [
        {
          personId: "owner-1",
          asker: { channel: "slack", id: "guest-1", displayName: "Guest" },
        },
        {
          personId: "owner-1",
          asker: {
            channel: BotThreads.BOT_CHANNEL,
            id: BotThreads.formatBotAskerId("bot-sibling", 1),
            displayName: "Sibling",
            ownerRooted: true as const,
          },
        },
        { personId: "owner-1", kind: "team" as const },
        { personId: "owner-1", subagent: true },
      ]) {
        const deps = buildLayer(restricted);
        expect(yield* callWith(deps, "t3_environment_links", {})).toMatchObject({
          code: "capability_denied",
        });
        expect(
          yield* callWith(deps, "orchestrator_capabilities", { environmentId: privateEnv }),
        ).toMatchObject({ code: "capability_denied" });
      }
    }),
);
