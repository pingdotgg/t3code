import { describe, expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  MessageId,
  PreviewTabId,
  ProviderInstanceId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  type PreviewAutomationOperation,
  type PreviewAutomationRequest,
} from "@t3tools/contracts";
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
import { liveThreadShell, liveThreadsLayer } from "../../McpToolAccess.testkit.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PreviewAutomationBroker from "../../PreviewAutomationBroker.ts";
import { claimPreviewRecording, layerStandard } from "./handlers.ts";
import { PreviewStandardToolkit } from "./tools.ts";

const withPreviewScope = flow(
  Effect.provideService(McpInvocationContext.McpInvocationContext, {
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
  }),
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

// Threads whose active run was started by `scheduledTaskId`, or by a person when undefined.
const withThreadRun = (
  scheduledTaskId: ScheduledTaskId | undefined,
  runtimeMode: "full-access" | "approval-required" = "full-access",
) =>
  flow(
    Effect.provideService(McpInvocationContext.McpInvocationContext, {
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
    }),
    Effect.provide(
      Layer.mergeAll(
        PreviewAutomationBroker.layer,
        ServerSettings.ServerSettingsService.layerTest(),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: (threadId) =>
            Effect.succeed(
              liveThreadShell(threadId, { activeRunId: RunId.make("run-1"), runtimeMode }),
            ),
          getThreadRecords: () =>
            Effect.succeed({
              runs: [{ id: RunId.make("run-1"), userMessageId: MessageId.make("message-1") }],
            } as never),
          getMessagesById: () =>
            Effect.succeed(new Map([[MessageId.make("message-1"), { scheduledTaskId }]]) as never),
        }),
      ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
    ),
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
