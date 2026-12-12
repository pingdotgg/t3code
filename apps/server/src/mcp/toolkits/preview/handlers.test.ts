import { describe, expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  MessageId,
  PREVIEW_AUTOMATION_SERVER_OPERATIONS,
  PreviewTabId,
  ProviderInstanceId,
  CommandId,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
  type PreviewAutomationOperation,
  type PreviewAutomationRequest,
} from "@t3tools/contracts";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { flow } from "effect/Function";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import {
  createPendingAttachmentId,
  parseThreadSegmentFromAttachmentId,
} from "../../../attachmentStore.ts";
import * as ServerConfig from "../../../config.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadsLayer } from "../../McpToolAccess.testkit.ts";
import * as CommandReceiptStore from "../../../orchestration-v2/CommandReceiptStore.ts";
import * as Calls from "../../../orchestration-v2/story/Calls.ts";
import * as StubAdapter from "../../../orchestration-v2/story/StubAdapter.ts";
import * as ProviderReplayHarness from "../../../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PreviewAutomationBroker from "../../PreviewAutomationBroker.ts";
import { claimPreviewRecording, layerStandard } from "./handlers.ts";
import { PreviewStandardToolkit } from "./tools.ts";

const withInvocation = Effect.provideService(McpInvocationContext.McpInvocationContext, {
  environmentId: EnvironmentId.make("environment-1"),
  requestNamespace: "provider-session-1",
  thread: {
    threadId: ThreadId.make("thread-1"),
    providerSessionId: "provider-session-1",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["preview"] as const),
  issuedAt: 1,
});

const withPreviewScope = flow(
  withInvocation,
  Effect.provide(
    Layer.mergeAll(
      PreviewAutomationBroker.layer,
      liveThreadsLayer,
      ServerSettings.ServerSettingsService.layerTest(),
    ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  ),
);

it.effect("preview_open navigates the opened tab to a dev server in one tool call", () =>
  Effect.gen(function* () {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
    const connected = yield* Deferred.make<void>();
    const tabId = PreviewTabId.make("opened-tab");
    const target = {
      kind: "environment-port" as const,
      port: 3000,
      path: "/settings?tab=account",
    };
    const requests: PreviewAutomationRequest[] = [];
    const status = {
      available: true,
      visible: false,
      tabId,
      url: "http://localhost:3000/settings?tab=account",
      title: "Settings",
      loading: false,
    };
    const events = yield* broker.connect({
      clientId: "client-1",
      environmentId: scope.environmentId,
    });
    yield* Stream.runForEach(events, (event) => {
      if (event.type === "connected") return Deferred.succeed(connected, undefined);
      requests.push(event.request);
      return broker.respond({
        clientId: "client-1",
        connectionId: event.connectionId,
        requestId: event.request.requestId,
        ok: true,
        result: event.request.operation === "open" ? { ...status, url: "about:blank" } : status,
      });
    }).pipe(Effect.forkScoped);
    yield* Deferred.await(connected);
    const toolkit = yield* PreviewStandardToolkit.pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(layerStandard)),
    );
    const results = yield* toolkit
      .handle("preview_open", {
        url: "http://localhost:3000",
        target,
        open: false,
        reuseExistingTab: false,
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(results.at(-1)?.result).toEqual(status);
    expect(requests.map(({ operation, input }) => ({ operation, input }))).toEqual([
      { operation: "open", input: { open: false, show: false, reuseExistingTab: false } },
      { operation: "navigate", input: { target } },
    ]);
    expect(requests[1]?.tabId).toBe(tabId);
    expect(requests[1]?.tabIdExplicit).toBe(true);
  }).pipe(withPreviewScope),
);

/** Connects a host that records every request it gets and answers each with `result`. */
const connectRecordingHost = Effect.fn(function* (
  clientId: string,
  options: PreviewAutomationBroker.PreviewAutomationConnectOptions,
  supportedOperations?: ReadonlyArray<PreviewAutomationOperation>,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  const connected = yield* Deferred.make<void>();
  const requests: PreviewAutomationRequest[] = [];
  const events = yield* broker.connect(
    {
      clientId,
      environmentId: scope.environmentId,
      ...(supportedOperations ? { supportedOperations: [...supportedOperations] } : {}),
    },
    options,
  );
  yield* Stream.runForEach(events, (event) => {
    if (event.type === "connected") return Deferred.succeed(connected, undefined);
    requests.push(event.request);
    return broker.respond({
      clientId,
      connectionId: event.connectionId,
      requestId: event.request.requestId,
      ok: true,
      result: {
        available: true,
        visible: false,
        tabId: PreviewTabId.make(options.explicitOnly ? "ext:tab-1" : "tab-1"),
        url: "https://example.com/",
        title: "Example",
        loading: false,
      },
    });
  }).pipe(Effect.forkScoped);
  yield* Deferred.await(connected);
  return requests;
});

const previewToolkit = PreviewStandardToolkit.pipe(
  Effect.provide(McpToolAccess.HandlersLayer.layer(layerStandard)),
);

const externalHostOptions = {
  explicitOnly: true,
  evictOnTimeout: false,
  hostMeta: {
    label: "Chrome on laptop",
    browserName: "Chrome",
    os: "mac",
    loopbackShared: false,
    paused: false,
  },
} satisfies PreviewAutomationBroker.PreviewAutomationConnectOptions;

// Commit a real run without starting a provider. The gateway must distinguish a
// scheduled user message from an interactive one using the persisted projection.
const database = SqlitePersistence.layerMemory;
const previewThreads = ThreadManagementService.layer.pipe(
  Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(database))),
  Layer.provide(
    ProviderReplayHarness.layerWithRegistry(
      { name: "preview-origin" },
      ProviderAdapterRegistry.layerSingle(
        StubAdapter.make({
          key: "codex",
          config: {},
          calls: Calls.make(Quiescence.makeController().tracker),
          turns: new Map(),
        }),
      ),
      { databaseLayer: database, runEffectWorker: false },
    ),
  ),
);
const withThreadRun = (
  scheduledTaskId: ScheduledTaskId | undefined,
  runtimeMode: "full-access" | "approval-required" = "full-access",
) =>
  flow(
    Effect.provide(
      Layer.merge(
        PreviewAutomationBroker.layer,
        Layer.effectDiscard(
          Effect.gen(function* () {
            const threads = yield* ThreadManagementService.ThreadManagementService;
            const threadId = ThreadId.make("thread-1");
            yield* threads.dispatch({
              type: "thread.create",
              commandId: CommandId.make("create"),
              threadId,
              projectId: ProjectId.make("preview"),
              title: "Preview",
              modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
              runtimeMode,
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });
            yield* threads.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("send"),
              threadId,
              messageId: MessageId.make("message-1"),
              text: "Open the preview",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
              ...(scheduledTaskId === undefined ? {} : { scheduledTaskId }),
            });
          }),
        ),
      ).pipe(
        Layer.provideMerge(previewThreads),
        Layer.provideMerge(ServerSettings.layerTest()),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    withInvocation,
  );

it.effect("a thread bound to an offline browser names it instead of using the built-in one", () =>
  Effect.gen(function* () {
    const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
    const builtIn = yield* connectRecordingHost("client-1", {});
    yield* broker.bindThread(ThreadId.make("thread-1"), "chrome-laptop");
    const toolkit = yield* previewToolkit;

    const navigate = yield* toolkit
      .handle("preview_navigate", { url: "https://example.com" })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.flip);
    expect(navigate.message).toContain("Thread is bound to chrome-laptop, which is offline");

    const status = yield* toolkit
      .handle("preview_status", {})
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(status.at(-1)?.result).toMatchObject({
      tabId: null,
      boundBrowserHostId: "chrome-laptop",
    });
    expect(builtIn).toEqual([]);
  }).pipe(withThreadRun(undefined)),
);

const openInExternalBrowser = Effect.gen(function* () {
  const builtIn = yield* connectRecordingHost("client-1", {});
  const external = yield* connectRecordingHost("chrome-laptop", externalHostOptions, [
    "status",
    "open",
  ]);
  const toolkit = yield* previewToolkit;
  const status = yield* toolkit.handle("preview_status", {}).pipe(Stream.unwrap, Stream.runCollect);
  const open = yield* toolkit
    .handle("preview_open", { url: "https://example.com", browserHostId: "chrome-laptop" })
    .pipe(Stream.unwrap, Stream.runCollect, Effect.result);
  return { builtIn, external, status: status.at(-1)?.result, open };
});

it.effect("a run a person started can open a tab in their external browser", () =>
  Effect.gen(function* () {
    const { external, status, open } = yield* openInExternalBrowser;
    expect(status).toMatchObject({ externalHosts: [{ clientId: "chrome-laptop" }] });
    expect(open._tag).toBe("Success");
    expect(external.map((request) => request.operation)).toContain("open");
  }).pipe(withThreadRun(undefined)),
);

it.effect("a scheduled run cannot drive the user's external browser", () =>
  Effect.gen(function* () {
    const { builtIn, external, status, open } = yield* openInExternalBrowser;
    expect(status).not.toHaveProperty("externalHosts");
    expect(open._tag).toBe("Failure");
    expect([...builtIn, ...external].map((request) => request.operation)).not.toContain("open");
  }).pipe(withThreadRun(ScheduledTaskId.make("task-1"))),
);

it.effect("handoff is refused in the built-in preview", () =>
  Effect.gen(function* () {
    const builtIn = yield* connectRecordingHost("client-1", {});
    const toolkit = yield* previewToolkit;
    const handoff = yield* toolkit
      .handle("preview_act", { action: "handoff", reason: "Sign in to GitHub" })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.flip);
    expect(handoff.message).toContain("ask the user in chat");
    expect(builtIn).toEqual([]);
  }).pipe(withPreviewScope),
);

it.effect(
  "preferExternalBrowser routes web opens to a connected external host and keeps remote dev servers built-in",
  () =>
    Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({ preferExternalBrowser: true });
      const builtIn = yield* connectRecordingHost("client-1", {});
      const external = yield* connectRecordingHost("chrome-laptop", {
        explicitOnly: true,
        hostMeta: {
          label: "Chrome",
          browserName: "Chrome",
          os: "macOS",
          loopbackShared: false,
          paused: false,
        },
      });
      const toolkit = yield* previewToolkit;
      // Remote dev server target stays on the built-in preview so localhost reaches the server host.
      yield* toolkit
        .handle("preview_open", {
          target: { kind: "environment-port", port: 3000 },
          reuseExistingTab: false,
        })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(builtIn.map((request) => request.operation)).toContain("open");
      expect(external).toEqual([]);

      // Regular web URL routes automatically to the connected external browser.
      yield* toolkit
        .handle("preview_open", { url: "https://example.com" })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(external.map((request) => request.operation)).toContain("open");
    }).pipe(withThreadRun(undefined)),
);

it.effect(
  "when multiple external browsers are connected, preview_open asks which one to start instead of guessing",
  () =>
    Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({ preferExternalBrowser: true });
      const builtIn = yield* connectRecordingHost("client-1", {});
      const chrome = yield* connectRecordingHost("chrome-mac", {
        explicitOnly: true,
        hostMeta: {
          label: "Chrome on Mac",
          browserName: "Chrome",
          os: "macOS",
          loopbackShared: true,
          paused: false,
        },
      });
      const firefox = yield* connectRecordingHost("firefox-mac", {
        explicitOnly: true,
        hostMeta: {
          label: "Firefox on Mac",
          browserName: "Firefox",
          os: "macOS",
          loopbackShared: true,
          paused: false,
        },
      });
      const toolkit = yield* previewToolkit;
      const ambiguity = yield* toolkit
        .handle("preview_open", { url: "https://example.com" })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.flip);
      expect(ambiguity._tag).toBe("OrchestratorMcpFailure");
      expect(ambiguity.message).toContain("Multiple external browsers are connected");
      expect(ambiguity.message).toContain("chrome-mac");
      expect(ambiguity.message).toContain("firefox-mac");
      expect(chrome).toEqual([]);
      expect(firefox).toEqual([]);
      expect(builtIn).toEqual([]);

      // Explicit "builtin" escapes back to T3's built-in preview even when already bound to an external host.
      const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
      yield* broker.bindThread(ThreadId.make("thread-1"), "chrome-mac");
      yield* toolkit
        .handle("preview_open", { url: "https://example.com", browserHostId: "builtin" })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(builtIn.map((request) => request.operation)).toContain("open");
      expect(yield* broker.getThreadBinding(ThreadId.make("thread-1"))).toBeNull();
    }).pipe(withThreadRun(undefined)),
);

it.effect(
  "keeps preview_status read-only when device 1 goes offline and restores synced tab on preview_open",
  () =>
    Effect.gen(function* () {
      const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
      const device2 = yield* connectRecordingHost("firefox-mac", {
        explicitOnly: true,
        hostMeta: {
          label: "Firefox on Mac",
          browserName: "Firefox",
          os: "macOS",
          loopbackShared: true,
          paused: false,
        },
      });
      const syncedThreadId = ThreadId.make("thread-1");
      yield* broker.bindThread(syncedThreadId, "chrome-offline");
      yield* broker.recordSyncedThread({
        threadId: syncedThreadId,
        sourceClientId: "chrome-offline",
        sourceLabel: "Chrome on Mac",
        updatedAt: "2026-12-09T06:00:00.000Z",
        tabs: [
          {
            url: "https://github.com/t3tools/t3code",
            title: "T3 Code",
            origin: "https://github.com",
            active: true,
            scrollY: 240,
          },
        ],
      });
      const toolkit = yield* previewToolkit;
      // Status stays observational and does not rebind or mutate device 2.
      yield* toolkit.handle("preview_status", {}).pipe(Stream.unwrap, Stream.runCollect);
      expect(yield* broker.getThreadBinding(syncedThreadId)).toBe("chrome-offline");
      expect(device2).toEqual([]);

      // Explicit preview_open restores device 1's synced URL + scroll on device 2 and updates the binding.
      yield* toolkit.handle("preview_open", {}).pipe(Stream.unwrap, Stream.runCollect);
      expect(yield* broker.getThreadBinding(syncedThreadId)).toBe("firefox-mac");
      expect(device2.map((r) => r.operation)).toEqual(["open", "scroll"]);
      expect(device2[0]?.autoAllowOrigins).toBe(false);
    }).pipe(withThreadRun(undefined, "approval-required")),
);

it.effect(
  "preview_open snapshot=true and batched preview_act run sequentially, strip cursor noise, and close on success",
  () =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
      const connected = yield* Deferred.make<void>();
      const ops: string[] = [];
      const events = yield* broker.connect({
        clientId: "client-batch",
        environmentId: scope.environmentId,
        supportedOperations: [...PREVIEW_AUTOMATION_SERVER_OPERATIONS],
      });
      yield* Stream.runForEach(events, (event) => {
        if (event.type === "connected") return Deferred.succeed(connected, undefined);
        ops.push(event.request.operation);
        const result =
          event.request.operation === "select"
            ? { selected: ["pro"] }
            : event.request.operation === "snapshot"
              ? {
                  url: "https://example.com/done",
                  title: "Done",
                  loading: false,
                  visibleText: "Duplicate visible text",
                  accessibilityTree: '- button "Submit" [ref=t3-1-e1] [cursor=pointer]',
                  consoleEntries: [
                    { level: "log", text: "noisy info", timestamp: "t1" },
                    { level: "error", text: "real error", timestamp: "t2" },
                  ],
                  networkEntries: [
                    {
                      url: "https://example.com/app.js",
                      method: "GET",
                      status: 200,
                      failed: false,
                      timestamp: "t1",
                    },
                    {
                      url: "https://example.com/api",
                      method: "POST",
                      status: 500,
                      failed: true,
                      timestamp: "t2",
                    },
                  ],
                  actionTimeline: [],
                  screenshot: { width: 1280, height: 800 },
                }
              : event.request.operation === "evaluate"
                ? { total: 111 }
                : {
                    available: true,
                    visible: true,
                    tabId: PreviewTabId.make("tab-1"),
                    url: "https://example.com/",
                    title: "Example",
                    loading: false,
                  };
        return broker.respond({
          clientId: "client-batch",
          connectionId: event.connectionId,
          requestId: event.request.requestId,
          ok: true,
          result,
        });
      }).pipe(Effect.forkScoped);
      yield* Deferred.await(connected);

      const toolkit = yield* previewToolkit;
      const opened = yield* toolkit
        .handle("preview_open", { url: "https://example.com", snapshot: true })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(opened.at(-1)?.result).toMatchObject({
        snapshot: {
          accessibilityTree: '- button "Submit" [ref=t3-1-e1]',
          consoleErrors: [{ text: "real error" }],
          failedRequests: [{ status: 500 }],
        },
      });
      expect(opened.at(-1)?.result).not.toHaveProperty("snapshot.visibleText");

      const interrupted = yield* toolkit
        .handle("preview_act", {
          actions: [
            { action: "select", locator: "aria-ref=t3-1-e1", values: ["pro"] },
            { action: "click", locator: "aria-ref=t3-1-e1", modifiers: ["Shift"] },
            { action: "press", key: "Enter" },
          ],
          close: true,
        })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(interrupted.at(-1)?.result).toMatchObject({
        ok: false,
        completedCount: 1,
        failedIndex: 1,
        failedAction: "click",
        results: [{ index: 0, action: "select", selectedValues: ["pro"] }],
      });
      expect(ops.filter((op) => op !== "status")).toEqual(["open", "snapshot", "select"]);
      ops.length = 0;

      const acted = yield* toolkit
        .handle("preview_act", {
          actions: [
            { action: "type", locator: "aria-ref=t3-1-e1", text: "hello", clear: true },
            { action: "click", locator: "aria-ref=t3-1-e1" },
            { action: "waitFor", text: "Done" },
            { action: "evaluate", expression: "({ total: 111 })" },
          ],
          snapshot: true,
          close: true,
        })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(acted.at(-1)?.result).toMatchObject({
        ok: true,
        completedCount: 4,
        results: [{ index: 3, action: "evaluate", value: { total: 111 } }],
        snapshot: { url: "https://example.com/done" },
        closed: true,
      });
      expect(ops.filter((op) => op !== "status")).toEqual([
        "type",
        "click",
        "waitFor",
        "evaluate",
        "snapshot",
        "close",
      ]);
    }).pipe(withPreviewScope),
);

it.effect(
  "batched preview_act works on an external browser host and rewrites environment-port navigate steps when loopbackShared",
  () =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
      const connected = yield* Deferred.make<void>();
      const received: PreviewAutomationRequest[] = [];
      const events = yield* broker.connect(
        {
          clientId: "ext-chrome-1",
          environmentId: scope.environmentId,
          supportedOperations: [...PREVIEW_AUTOMATION_SERVER_OPERATIONS],
        },
        {
          ...externalHostOptions,
          hostMeta: { ...externalHostOptions.hostMeta, loopbackShared: true },
        },
      );
      yield* Stream.runForEach(events, (event) => {
        if (event.type === "connected") return Deferred.succeed(connected, undefined);
        received.push(event.request);
        const result =
          event.request.operation === "snapshot"
            ? {
                url: "http://localhost:4891/checkout",
                title: "Checkout",
                loading: false,
                visibleText: "Checkout",
                accessibilityTree: '- button "Place Order" [ref=ext-1] [cursor=pointer]',
                consoleEntries: [],
                networkEntries: [],
                actionTimeline: [],
                screenshot: { width: 1280, height: 800 },
              }
            : {
                available: true,
                visible: true,
                tabId: PreviewTabId.make("ext:tab-1"),
                url: "http://localhost:4891/checkout",
                title: "Checkout",
                loading: false,
              };
        return broker.respond({
          clientId: "ext-chrome-1",
          connectionId: event.connectionId,
          requestId: event.request.requestId,
          ok: true,
          result,
        });
      }).pipe(Effect.forkScoped);
      yield* Deferred.await(connected);

      const toolkit = yield* previewToolkit;
      yield* toolkit
        .handle("preview_open", {
          url: "http://localhost:4891/recipes",
          browserHostId: "ext-chrome-1",
          snapshot: true,
        })
        .pipe(Stream.unwrap, Stream.runCollect);

      const acted = yield* toolkit
        .handle("preview_act", {
          actions: [
            {
              action: "navigate",
              target: { kind: "environment-port", port: 4891, path: "/checkout" },
            },
            { action: "click", locator: "aria-ref=ext-1" },
          ],
          snapshot: true,
          close: true,
        })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(acted.at(-1)?.result).toMatchObject({
        ok: true,
        completedCount: 2,
        closed: true,
        snapshot: { accessibilityTree: '- button "Place Order" [ref=ext-1]' },
      });
      const navReq = received.find((req) => req.operation === "navigate");
      expect(navReq?.input).toMatchObject({ url: "http://localhost:4891/checkout" });
    }).pipe(withThreadRun(undefined)),
);

describe("claimPreviewRecording", () => {
  it.effect("overlapping and repeated claims return the same retained recording", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const uploadedAttachmentId = createPendingAttachmentId(".webm");
      const pendingPath = path.join(config.attachmentsDir, `${uploadedAttachmentId}.webm`);
      yield* fileSystem.makeDirectory(config.attachmentsDir, { recursive: true });
      yield* fileSystem.writeFileString(pendingPath, "video!");
      const response = {
        id: "desktop-recording",
        tabId: "tab-1",
        path: "/desktop/recording.webm",
        mimeType: "video/webm",
        sizeBytes: 6,
        createdAt: "2026-09-07T00:00:00.000Z",
        uploadedAttachmentId,
      };
      const claim = claimPreviewRecording(ThreadId.make("thread-1"), response);
      const [first, second] = yield* Effect.all([claim, claim], { concurrency: "unbounded" });
      expect(first).toEqual(second);
      expect(yield* claim).toEqual(first);
      expect(yield* fileSystem.readFileString(first.path)).toBe("video!");
      expect(yield* fileSystem.exists(pendingPath)).toBe(false);
      const wrongThread = yield* claimPreviewRecording(ThreadId.make("thread-2"), response).pipe(
        Effect.result,
      );
      expect(wrongThread._tag).toBe("Failure");
      const wrongPath = yield* claimPreviewRecording(ThreadId.make("thread-1"), {
        ...response,
        uploadedAttachmentId: `../${uploadedAttachmentId}`,
      }).pipe(Effect.result);
      expect(wrongPath._tag).toBe("Failure");
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-preview-recording-" }).pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );

  it.effect.each([5])(
    "claims only a complete uploaded recording (reported bytes: %s)",
    (sizeBytes) =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const uploadedAttachmentId = createPendingAttachmentId(".webm");
        const pendingPath = path.join(config.attachmentsDir, `${uploadedAttachmentId}.webm`);
        yield* fileSystem.makeDirectory(config.attachmentsDir, { recursive: true });
        yield* fileSystem.writeFileString(pendingPath, "video!");
        const response = {
          id: "desktop-recording",
          tabId: "tab-1",
          path: "/desktop/recording.webm",
          mimeType: "video/webm",
          sizeBytes,
          createdAt: "2026-09-07T00:00:00.000Z",
          uploadedAttachmentId,
        };
        const result = yield* claimPreviewRecording(ThreadId.make("thread-1"), response).pipe(
          Effect.result,
        );
        if (sizeBytes === 6) {
          expect(result._tag).toBe("Success");
          if (result._tag !== "Success") return;
          expect(result.success.path).not.toBe(response.path);
          expect(parseThreadSegmentFromAttachmentId(result.success.id)).toBe("thread-1");
          expect(yield* fileSystem.readFileString(result.success.path)).toBe("video!");
          expect(yield* fileSystem.exists(pendingPath)).toBe(false);
        } else {
          expect(result._tag).toBe("Failure");
          if (result._tag !== "Failure") return;
          expect(result.failure._tag).toBe("PreviewAutomationRecordingTransferError");
          expect(yield* fileSystem.exists(pendingPath)).toBe(true);
        }
      }).pipe(
        Effect.provide(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-preview-recording-" }).pipe(
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      ),
  );
});
