// oxlint-disable effecttsgo/node-builtin-import -- Installs a fake ffmpeg so the proof encodes without libx264.
import { describe, expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  MessageId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { externalBrowserStreamId } from "@t3tools/contracts/externalBrowser";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { PreviewTabId } from "@t3tools/contracts/preview";
import {
  PREVIEW_AUTOMATION_SERVER_OPERATIONS,
  PREVIEW_AUTOMATION_V1_OPERATIONS,
  type PreviewAutomationRequest,
  type PreviewAutomationStreamEvent,
} from "@t3tools/contracts/previewAutomation";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Function from "effect/Function";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as NodeFS from "node:fs";

import { createPendingAttachmentId } from "../../../attachmentStore.ts";
import * as ServerConfig from "../../../config.ts";
import * as PreviewActions from "../../../preview/PreviewActions.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as SurfaceMediaHub from "../../../surface/SurfaceMediaHub.ts";
import * as SurfaceProofRecorder from "../../../surface/SurfaceProofRecorder.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { withFakeFfmpeg } from "../../../../testkit/fakeFfmpeg.ts";
import { liveThreadsLayer, threadRunLayer } from "../../McpToolAccess.testkit.ts";
import * as PreviewAutomationBroker from "../../PreviewAutomationBroker.ts";
import { claimPreviewRecording, layerStandard } from "./handlers.ts";
import { PreviewStandardToolkit } from "./tools.ts";

const layerHandlers = McpToolAccess.HandlersLayer.layer(layerStandard).pipe(
  Layer.provide(PreviewActions.layer),
);

const layerPlatform = ServerConfig.layerTest(process.cwd(), { prefix: "t3-preview-test-" }).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const withPreviewScope = Function.flow(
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
    ).pipe(Layer.provide(layerPlatform)),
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
    const toolkit = yield* PreviewStandardToolkit.pipe(Effect.provide(layerHandlers));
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

const threadId = ThreadId.make("thread-1");
const runId = RunId.make("run-1");
const userMessageId = MessageId.make("message-1");

/** A thread whose active run came from `origin`; a person started it unless `scheduledTaskId` is set. */
const withThreadRun = (origin: {
  readonly runtimeMode?: RuntimeMode;
  readonly scheduledTaskId?: ScheduledTaskId;
  readonly shell?: Partial<OrchestrationV2ThreadShell>;
}) =>
  Function.flow(
    Effect.provideService(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("environment-1"),
      requestNamespace: "provider-session-1",
      thread: {
        threadId,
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
        ServerSettings.ServerSettingsService.layerTest({ externalBrowsersEnabled: true }),
        threadRunLayer({
          runId,
          userMessageId,
          runtimeMode: origin.runtimeMode ?? "approval-required",
          ...(origin.scheduledTaskId === undefined
            ? {}
            : { scheduledTaskId: origin.scheduledTaskId }),
          ...(origin.shell === undefined ? {} : { shell: origin.shell }),
        }),
      ).pipe(Layer.provide(layerPlatform)),
    ),
  );

/** Connects a host that records every request and answers it with an open tab. */
const connectRecordingHost = Effect.fn(function* (
  clientId: string,
  options: PreviewAutomationBroker.PreviewAutomationConnectOptions = {},
  beforeResponding: Effect.Effect<void> = Effect.void,
  /** Tabs the browser reports, by the thread that has each; handed over by the user unless `handedOver` is false. */
  tabs: Readonly<Record<string, string | null>> = {},
  handedOver = true,
  controller: "agent" | "you" = "agent",
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  const connected = yield* Deferred.make<PreviewAutomationStreamEvent["connectionId"]>();
  const requests: PreviewAutomationRequest[] = [];
  const events = yield* broker.connect(
    {
      clientId,
      environmentId: scope.environmentId,
      supportedOperations: [...PREVIEW_AUTOMATION_V1_OPERATIONS, "handoff", "close"],
    },
    options,
  );
  yield* Stream.runForEach(events, (event) => {
    if (event.type === "connected") return Deferred.succeed(connected, event.connectionId);
    requests.push(event.request);
    return Effect.andThen(
      beforeResponding,
      broker.respond({
        clientId,
        connectionId: event.connectionId,
        requestId: event.request.requestId,
        ok: true,
        result: {
          available: true,
          visible: false,
          tabId: PreviewTabId.make(options.external ? `ext:${clientId}` : "tab-1"),
          url: "https://example.com/",
          title: "Example",
          loading: false,
        },
      }),
    );
  }).pipe(Effect.forkScoped);
  const connectionId = yield* Deferred.await(connected);
  yield* broker.setTabs(
    { clientId, connectionId },
    Object.entries(tabs).map(([tabId, owner]) => ({
      tabId: PreviewTabId.make(tabId),
      threadId: owner === null ? null : ThreadId.make(owner),
      handedOver,
      controller,
      url: "https://shop.example/cart",
      title: "Cart",
      active: true,
      visible: true,
    })),
  );
  return requests;
});

const externalBrowser = (label: string, browserName = "Chrome", loopbackShared = false) =>
  ({
    external: { sessionId: "session-1", label, browserName, os: "mac", loopbackShared },
  }) satisfies PreviewAutomationBroker.PreviewAutomationConnectOptions;

/** Connects a browser of the user's and closes it again, which leaves it paired but offline. */
const connectThenClose = Effect.fn(function* (
  clientId: string,
  options: PreviewAutomationBroker.PreviewAutomationConnectOptions,
) {
  const session = yield* Scope.make();
  yield* connectRecordingHost(clientId, options).pipe(Scope.provide(session));
  yield* Scope.close(session, Exit.void);
});

const operations = (requests: ReadonlyArray<PreviewAutomationRequest>) =>
  requests.map((request) => request.operation);

const callTool = Effect.fn(function* (
  name: "preview_open" | "preview_navigate" | "preview_status" | "preview_act" | "preview_resize",
  input: object,
) {
  const toolkit = yield* PreviewStandardToolkit.pipe(Effect.provide(layerHandlers));
  const results = yield* toolkit
    .handle(name, input as never)
    .pipe(Stream.unwrap, Stream.runCollect);
  return results.at(-1)?.result;
});

it.effect(
  "preview_open uses the user's browser only when the choice is theirs or unambiguous",
  () =>
    Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
      const builtIn = yield* connectRecordingHost("client-1");
      const chrome = yield* connectRecordingHost("chrome-mac", externalBrowser("Chrome on Mac"));
      const work = yield* connectRecordingHost("chrome-work", externalBrowser("Chrome at work"));
      const url = "https://example.com";

      // A connected browser gets no agent work until the user prefers or picks it.
      yield* callTool("preview_open", { url });
      expect(operations(builtIn)).toEqual(["open"]);

      yield* settings.updateSettings({ preferExternalBrowser: true });
      const ambiguous = yield* callTool("preview_open", { url }).pipe(Effect.flip);
      expect(ambiguous.message).toContain("chrome-mac");
      expect(ambiguous.message).toContain("chrome-work");
      expect([...operations(builtIn), ...operations(chrome), ...operations(work)]).toEqual([
        "open",
      ]);

      // Picking one binds the thread, so later calls follow it without naming it again. The
      // user's browser takes a plain URL, whichever way the agent wrote the page.
      yield* callTool("preview_open", { url, browserHostId: "chrome-mac" });
      yield* callTool("preview_navigate", { target: { kind: "url", url: `${url}/next` } });
      expect(operations(chrome)).toEqual(["open", "navigate"]);
      expect(chrome[1]?.input).toEqual({ url: `${url}/next` });
      expect(yield* broker.getThreadBinding(threadId)).toBe("chrome-mac");

      // Only a browser with a person at it is handed a tab, and it gets time to wait for them.
      yield* callTool("preview_act", { action: "handoff", reason: "Sign in.", close: true });
      expect(chrome[2]).toMatchObject({ operation: "handoff", input: { reason: "Sign in." } });
      expect(chrome[2]?.timeoutMs).toBeGreaterThan(60_000);
      // While they have it, nothing after the handoff runs, and the tab stays open.
      yield* callTool("preview_act", {
        actions: [
          { action: "handoff", reason: "Sign in." },
          { action: "press", key: "Enter" },
        ],
        close: true,
      });
      expect(operations(chrome)).toEqual(["open", "navigate", "handoff", "handoff"]);

      // "builtin" overrides both the binding and the preference, and the thread stays there:
      // the preferred browser is for a thread that has not chosen.
      yield* callTool("preview_open", { url, browserHostId: "builtin" });
      yield* callTool("preview_open", { url });
      const noOneThere = yield* callTool("preview_act", {
        action: "handoff",
        reason: "Sign in.",
      }).pipe(Effect.flip);
      expect(noOneThere.message).toContain("built-in preview has no one there");
      expect(operations(builtIn)).toEqual(["open", "open", "open"]);
      expect(operations(chrome)).toEqual(["open", "navigate", "handoff", "handoff"]);
      expect(yield* broker.listThreadBindings).toEqual([]);

      // A thread bound to a browser that went away names it instead of quietly using built-in.
      yield* broker.bindThread(threadId, "chrome-offline");
      const offline = yield* callTool("preview_navigate", { url }).pipe(Effect.flip);
      expect(offline.message).toContain("chrome-offline");
      expect(operations(builtIn)).toEqual(["open", "open", "open"]);
      expect(work).toEqual([]);

      // The user choosing the built-in preview while a browser opens the page keeps their choice.
      yield* broker.bindThread(threadId, null);
      yield* connectRecordingHost(
        "chrome-slow",
        externalBrowser("Slow Chrome"),
        broker.bindThread(threadId, "builtin"),
      );
      yield* callTool("preview_open", { url, browserHostId: "chrome-slow" });
      expect(yield* broker.getThreadBinding(threadId)).toBe("builtin");
    }).pipe(withThreadRun({})),
);

it.effect("with the user's browsers off in Labs, agents see none and reach none", () =>
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
    const builtIn = yield* connectRecordingHost("client-1");
    const chrome = yield* connectRecordingHost(
      "chrome-mac",
      externalBrowser("Chrome on Mac"),
      Effect.void,
      { "ext:handed": null },
    );
    const url = "https://example.com";
    yield* broker.bindThread(threadId, "chrome-mac");
    yield* settings.updateSettings({ externalBrowsersEnabled: false, preferExternalBrowser: true });

    expect(yield* callTool("preview_status", {})).not.toHaveProperty("externalHosts");
    yield* callTool("preview_open", { url });
    yield* callTool("preview_open", { url, browserHostId: "builtin" });
    yield* callTool("preview_navigate", { url, tabId: "ext:handed" });
    const named = yield* callTool("preview_open", { url, browserHostId: "chrome-mac" }).pipe(
      Effect.flip,
    );
    expect(named.message).toContain("turned off in this environment");
    expect(named.message).toContain("Settings → Labs");
    expect(operations(builtIn)).toEqual(["status", "open", "open", "navigate"]);
    expect(chrome).toEqual([]);

    // The thread kept its browser for when they are back.
    yield* settings.updateSettings({ externalBrowsersEnabled: true });
    yield* callTool("preview_navigate", { url });
    expect(operations(chrome)).toEqual(["navigate"]);
  }).pipe(withThreadRun({})),
);

it.effect(
  "a thread keeps every tab it opened across the user's browsers, and hears which operations one lacks",
  () =>
    Effect.gen(function* () {
      const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
      yield* connectRecordingHost("client-1");
      const chrome = yield* connectRecordingHost(
        "chrome-mac",
        externalBrowser("Chrome on Mac"),
        Effect.void,
        { "ext:chrome-mac": "thread-1" },
        false,
      );
      const firefox = yield* connectRecordingHost(
        "firefox-mac",
        externalBrowser("Firefox on Mac", "Firefox"),
        Effect.void,
        { "ext:firefox-mac": "thread-1" },
        false,
        "you",
      );
      const url = "https://example.com";
      yield* callTool("preview_open", { url, browserHostId: "chrome-mac" });
      yield* callTool("preview_open", { url, browserHostId: "firefox-mac" });
      expect(yield* broker.getThreadBinding(threadId)).toBe("firefox-mac");

      // The binding moved to Firefox, and the Chrome tab is still reached, and closed, by its id.
      yield* callTool("preview_act", {
        tabId: "ext:chrome-mac",
        action: "press",
        key: "Enter",
        close: true,
      });
      expect(operations(chrome)).toEqual(["open", "press", "close"]);
      expect(chrome[2]?.tabId).toBe("ext:chrome-mac");
      expect(operations(firefox)).toEqual(["open"]);
      expect(yield* callTool("preview_status", {})).toMatchObject({
        externalHosts: [
          { tabs: [{ tabId: "ext:chrome-mac", url: "https://shop.example/cart" }] },
          // The user has this one, as to sign in, so the agent is not told where they are.
          { tabs: [{ tabId: "ext:firefox-mac", url: null, title: null }] },
        ],
      });

      // A connected browser without the operation says so instead of asking for a retry.
      const unsupported = yield* callTool("preview_resize", { mode: "fill" }).pipe(Effect.flip);
      expect(unsupported.message).toContain("Firefox does not support resize");
      expect(unsupported.message).toContain('browserHostId="builtin"');
      expect(unsupported.message).not.toContain("reconnecting");
    }).pipe(withThreadRun({})),
);

const callRecordingTool = Effect.fn(function* (
  name: "preview_recording_start" | "preview_recording_checkpoint" | "preview_recording_stop",
  input: object,
) {
  const toolkit = yield* PreviewStandardToolkit.pipe(Effect.provide(layerHandlers));
  const results = yield* toolkit
    .handle(name, input as never)
    .pipe(Stream.unwrap, Stream.runCollect);
  return results.at(-1)?.result;
});

it.effect("a tab in the user's browser is recorded here from its live view", () =>
  withFakeFfmpeg(
    Effect.gen(function* () {
      const hub = yield* SurfaceMediaHub.SurfaceMediaHub;
      const firefox = yield* connectRecordingHost(
        "firefox-mac",
        externalBrowser("Firefox on Mac", "Firefox"),
        Effect.void,
        { "ext:firefox-mac": "thread-1" },
        false,
      );
      yield* callTool("preview_open", {
        url: "https://example.com",
        browserHostId: "firefox-mac",
      });
      const streamId = externalBrowserStreamId("firefox-mac", "ext:firefox-mac");
      // A picture the browser sent before the recording started, as the live view keeps one.
      yield* hub.publishImageFrame(
        streamId,
        { version: 1, surface: "browser", streamId, codec: "jpeg", width: 640, height: 400 },
        new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      );
      const viewers: number[] = [];
      const released = yield* Deferred.make<void>();
      yield* hub.onSubscribers(streamId, (count) => {
        viewers.push(count);
        if (count === 0) Deferred.doneUnsafe(released, Exit.void);
      });

      const started = yield* callRecordingTool("preview_recording_start", { title: "Checkout" });
      expect(started).toMatchObject({ tabId: "ext:firefox-mac", recording: true });
      expect(started).toHaveProperty("note");
      yield* TestClock.adjust("2 seconds");
      yield* callRecordingTool("preview_recording_checkpoint", { title: "Cart shows one item" });
      yield* TestClock.adjust("1 second");
      // The tab closes: the recording keeps what it has and stops watching.
      yield* hub.endStream(streamId);
      yield* Deferred.await(released);
      expect(viewers).toEqual([1, 0]);
      yield* TestClock.adjust("10 seconds");

      const stopped = yield* callRecordingTool("preview_recording_stop", {});
      expect(stopped).toMatchObject({
        tabId: "ext:firefox-mac",
        mimeType: "video/mp4",
        recordingProof: {
          surface: "browser",
          title: "Checkout",
          width: 640,
          height: 400,
          durationMs: 3000,
          checkpoints: [{ title: "Cart shows one item", status: "passed", offsetMs: 2000 }],
        },
      });
      const frames = NodeFS.readFileSync((stopped as { readonly path: string }).path, "utf8");
      expect(frames).toContain("f_00000.jpg");
      // The browser was only asked which tab is current; the video is made here.
      expect(operations(firefox)).toEqual(["open", "status"]);
    }).pipe(
      Effect.provide(
        SurfaceProofRecorder.layer.pipe(
          Layer.provideMerge(SurfaceMediaHub.layer),
          Layer.provideMerge(layerPlatform),
        ),
      ),
      withThreadRun({}),
    ),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "a paired browser that is not running is named so, and Safari gets a minute to wake up",
  () =>
    Effect.gen(function* () {
      yield* connectRecordingHost("client-1");
      yield* connectThenClose("helium-mac", externalBrowser("Helium on mac", "Helium", true));
      yield* connectThenClose("chrome-work", externalBrowser("Chrome on Work laptop"));
      yield* connectThenClose("safari-mac", externalBrowser("Safari on mac", "Safari", true));

      expect(yield* callTool("preview_status", {})).toMatchObject({
        externalHosts: [
          { clientId: "helium-mac", connected: false },
          { clientId: "chrome-work", connected: false },
          { clientId: "safari-mac", connected: false, beta: true },
        ],
      });
      const url = "https://example.com";
      const closed = yield* callTool("preview_open", { url, browserHostId: "helium-mac" }).pipe(
        Effect.flip,
      );
      expect(closed.message).toBe(
        "Helium is not running on this computer. Ask the user to open it, then retry.",
      );
      const elsewhere = yield* callTool("preview_open", { url, browserHostId: "chrome-work" }).pipe(
        Effect.flip,
      );
      expect(elsewhere.message).toBe("Chrome on Work laptop is offline. Ask the user to open it.");

      // Safari unloads its extension when idle and its alarm reconnects it within a minute.
      const open = callTool("preview_open", { url, browserHostId: "safari-mac" });
      const timedOut = yield* Effect.forkChild(open, { startImmediately: true });
      yield* TestClock.adjust("71 seconds");
      expect((yield* Fiber.join(timedOut).pipe(Effect.flip)).message).toContain(
        "Safari is not running on this computer.",
      );
      const waiting = yield* Effect.forkChild(open, { startImmediately: true });
      yield* TestClock.adjust("30 seconds");
      expect(waiting.pollUnsafe()).toBeUndefined();
      const safari = yield* connectRecordingHost(
        "safari-mac",
        externalBrowser("Safari on mac", "Safari", true),
      );
      yield* Fiber.join(waiting);
      expect(operations(safari)).toEqual(["open"]);
    }).pipe(withThreadRun({})),
);

it.effect("a turn that waited for Safari is judged again before it gets the browser", () => {
  const shell: { runtimeMode: RuntimeMode; activeRunId?: null } = { runtimeMode: "full-access" };
  return Effect.gen(function* () {
    const options = externalBrowser("Safari on mac", "Safari", true);
    const openAfterWait = Effect.fnUntraced(function* (meanwhile: () => void) {
      yield* connectThenClose("safari-mac", options);
      const waiting = yield* Effect.forkChild(
        callTool("preview_open", { url: "https://example.com", browserHostId: "safari-mac" }).pipe(
          Effect.result,
        ),
        { startImmediately: true },
      );
      yield* TestClock.adjust("30 seconds");
      meanwhile();
      const session = yield* Scope.make();
      const requests = yield* connectRecordingHost("safari-mac", options).pipe(
        Scope.provide(session),
      );
      const result = yield* Fiber.join(waiting);
      yield* Scope.close(session, Exit.void);
      return { result, requests };
    });

    const lowered = yield* openAfterWait(() => {
      shell.runtimeMode = "approval-required";
    });
    expect(lowered.requests.map((request) => request.autoAllowOrigins)).toEqual([false]);
    const ended = yield* openAfterWait(() => {
      shell.activeRunId = null;
    });
    expect(ended.result).toMatchObject({
      _tag: "Failure",
      failure: { code: "capability_denied" },
    });
    expect(ended.requests).toEqual([]);
  }).pipe(withThreadRun({ shell }));
});

it.effect.each([
  {
    caller: "a person in an approval-required thread",
    runtimeMode: "approval-required",
    allowed: true,
    autoAllowOrigins: false,
  },
  {
    caller: "a person in a full-access thread",
    runtimeMode: "full-access",
    allowed: true,
    autoAllowOrigins: true,
  },
  { caller: "a scheduled run", scheduledTaskId: ScheduledTaskId.make("task-1"), allowed: false },
  {
    caller: "a peer-linked thread",
    shell: { linkOrigin: { sessionId: "session-laptop", label: "Laptop" } },
    allowed: false,
  },
  {
    caller: "a workflow step",
    shell: {
      workflowRun: {
        environmentId: EnvironmentId.make("environment-1"),
        runId: "workflow-run-1",
        workflow: "release",
        step: "verify",
      },
    },
    allowed: false,
  },
] as const)("external browser access for $caller", (row) =>
  Effect.gen(function* () {
    const builtIn = yield* connectRecordingHost("client-1");
    const chrome = yield* connectRecordingHost(
      "chrome-mac",
      externalBrowser("Chrome on Mac"),
      Effect.void,
      { "ext:offered": null, "ext:taken": "thread-other" },
    );

    const status = yield* callTool("preview_status", {});
    // A tab the user handed over is found by its id alone, by a thread that may use their
    // browser and unless another thread took it first.
    const taken = yield* callTool("preview_navigate", {
      tabId: "ext:taken",
      url: "https://shop.example/",
    }).pipe(Effect.result);
    const offered = yield* callTool("preview_navigate", {
      tabId: "ext:offered",
      url: "https://shop.example/",
    }).pipe(Effect.result);
    expect(taken._tag).toBe("Success");
    expect(chrome.map((request) => request.tabId)).toEqual(row.allowed ? ["ext:offered"] : []);
    if (!row.allowed) {
      expect(offered).toMatchObject({ _tag: "Failure", failure: { code: "capability_denied" } });
    }
    const opened = yield* callTool("preview_open", {
      url: "https://example.com",
      browserHostId: "chrome-mac",
    }).pipe(Effect.result);

    if (row.allowed) {
      expect(status).toMatchObject({
        externalHosts: [{ clientId: "chrome-mac", handedTabs: [{ tabId: "ext:offered" }] }],
      });
      expect(opened._tag).toBe("Success");
      expect(operations(chrome)).toEqual(["navigate", "open"]);
      // Approval-required threads leave each new origin to the user; full access allows it.
      expect(chrome[1]?.autoAllowOrigins).toBe(row.autoAllowOrigins);
    } else {
      expect(status).not.toHaveProperty("externalHosts");
      expect(opened).toMatchObject({ _tag: "Failure", failure: { code: "capability_denied" } });
      expect(chrome).toEqual([]);
      expect(operations(builtIn)).not.toContain("open");

      // It may use the built-in preview for a call, which leaves the user's choice for the
      // thread as it was.
      const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
      yield* broker.bindThread(threadId, "chrome-mac");
      yield* callTool("preview_open", { url: "https://example.com", browserHostId: "builtin" });
      expect(operations(builtIn)).toContain("open");
      expect(yield* broker.getThreadBinding(threadId)).toBe("chrome-mac");
    }
  }).pipe(
    withThreadRun({
      ...("runtimeMode" in row ? { runtimeMode: row.runtimeMode } : {}),
      ...("scheduledTaskId" in row ? { scheduledTaskId: row.scheduledTaskId } : {}),
      ...("shell" in row ? { shell: row.shell } : {}),
    }),
  ),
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

      const toolkit = yield* PreviewStandardToolkit.pipe(Effect.provide(layerHandlers));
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

  it.effect("rejects an incomplete uploaded recording and keeps the pending file", () =>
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
        sizeBytes: 5,
        createdAt: "2026-09-07T00:00:00.000Z",
        uploadedAttachmentId,
      };
      const failure = yield* claimPreviewRecording(ThreadId.make("thread-1"), response).pipe(
        Effect.flip,
      );
      expect(failure._tag).toBe("PreviewAutomationRecordingTransferError");
      expect(yield* fileSystem.exists(pendingPath)).toBe(true);
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-preview-recording-" }).pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );
});
