import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ThreadId,
  WEB_EXTENSION_SUPPORTED_OPERATIONS,
  type BrowserBridgeHello,
  type BrowserBridgeServerMessage,
  type PreviewAutomationStatus,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import { BrowserBackendRegistry, layer as registryLayer } from "./BrowserBackendRegistry.ts";
import * as PreviewManager from "./Manager.ts";
import * as WebExtensionBackend from "./WebExtensionBackend.ts";
import type { ServerBrowserOperationError } from "./ServerBrowserPage.ts";

const threadId = ThreadId.make("thread-1");

const hello = (overrides: Partial<BrowserBridgeHello> = {}): BrowserBridgeHello => ({
  bridgeId: "zen",
  browserName: "Zen",
  supportedOperations: [...WEB_EXTENSION_SUPPORTED_OPERATIONS, "upload", "resize"],
  containers: [{ id: "work", name: "Work" }],
  ...overrides,
});

const settings = (defaultBrowserBackendId: string | null = null) =>
  Layer.mock(ServerSettings.ServerSettingsService, {
    getSettings: Effect.succeed({ ...DEFAULT_SERVER_SETTINGS, defaultBrowserBackendId }),
  });

const environment = Layer.mock(ServerEnvironment.ServerEnvironment, {
  getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-1")),
});

let handoffStarted = Promise.withResolvers<void>();
const closedTabs: Array<{ readonly threadId: string; readonly tabId: string }> = [];

const manager = Layer.mock(PreviewManager.PreviewManager, {
  open: (input) =>
    Effect.succeed({
      threadId: input.threadId,
      tabId: "tab-1",
      navStatus: input.url
        ? { _tag: "Loading" as const, url: input.url, title: "" }
        : { _tag: "Idle" as const },
      canGoBack: false,
      canGoForward: false,
      updatedAt: "2026-01-01T00:00:00.000Z",
    }),
  markBackend: () => Effect.void,
  reportStatus: () => Effect.void,
  setHandoff: (input) =>
    Effect.sync(() => {
      if (input.handoff !== null) handoffStarted.resolve();
    }),
  close: (input) =>
    Effect.sync(() => {
      closedTabs.push({ threadId: input.threadId, tabId: input.tabId ?? "" });
    }),
  events: Stream.empty,
});

const dependencies = Layer.mergeAll(registryLayer, settings(), environment, manager);

const layer = WebExtensionBackend.layer.pipe(Layer.provideMerge(dependencies));

const layerWithDefault = (backendId: string | null) =>
  WebExtensionBackend.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(registryLayer, settings(backendId), environment, manager)),
  );

const program = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    WebExtensionBackend.WebExtensionBackend | BrowserBackendRegistry | Scope.Scope
  >,
) => effect.pipe(Effect.scoped, Effect.provide(layer));

const takeMessage = <T extends BrowserBridgeServerMessage["type"]>(
  registration: WebExtensionBackend.WebExtensionRegistration,
  type: T,
): Effect.Effect<Extract<BrowserBridgeServerMessage, { type: T }>> =>
  Effect.gen(function* () {
    for (;;) {
      const message = yield* Queue.take(registration.messages);
      if (message.type === type) return message as Extract<BrowserBridgeServerMessage, { type: T }>;
    }
  });

const respond = (
  registration: WebExtensionBackend.WebExtensionRegistration,
  requestId: string,
  result: unknown,
) =>
  registration.handleMessage({
    type: "bridge.response",
    requestId,
    ok: true,
    result,
  });

const openExtensionTab = Effect.gen(function* () {
  const backend = yield* WebExtensionBackend.WebExtensionBackend;
  const registration = yield* backend.register(hello());
  const opened = yield* backend
    .openTab({
      threadId,
      url: "https://example.com",
      profileId: "ext:zen/work",
      agentSessionId: "agent-1",
    })
    .pipe(Effect.forkChild);
  const request = yield* takeMessage(registration, "bridge.request");
  expect(request.operation).toBe("open");
  expect(request.input).toMatchObject({ tabId: "tab-1", profileId: "work" });
  yield* respond(registration, request.requestId, {
    tabId: "tab-1",
    url: "https://example.com",
    title: "Example",
  });
  const status = yield* Fiber.join(opened);
  return { backend, registration, status };
});

describe("WebExtensionBackend", () => {
  it.effect(
    "registers an extension backend with its containers and a filtered capability set",
    () =>
      program(
        Effect.gen(function* () {
          const backend = yield* WebExtensionBackend.WebExtensionBackend;
          const registry = yield* BrowserBackendRegistry;
          yield* backend.register(hello());
          const descriptors = yield* registry.descriptors;
          const extension = descriptors.find((descriptor) => descriptor.id === "ext:zen");
          expect(extension?.kind).toBe("extension");
          expect(extension?.capabilities.operations).toContain("snapshot");
          expect(extension?.capabilities.operations).not.toContain("upload");
          expect(extension?.capabilities.operations).not.toContain("resize");
          expect(yield* registry.profiles).toEqual([{ id: "ext:zen/work", name: "Zen · Work" }]);
          const listed = yield* backend.listBackends;
          expect(listed.backends.find((item) => item.id === "ext:zen")?.profiles).toEqual([
            { id: "ext:zen/work", name: "Zen · Work" },
          ]);
        }),
      ),
  );

  it.effect("unregisters the backend when the bridge disconnects", () =>
    program(
      Effect.gen(function* () {
        const backend = yield* WebExtensionBackend.WebExtensionBackend;
        const registry = yield* BrowserBackendRegistry;
        yield* Effect.scoped(backend.register(hello()));
        expect((yield* registry.descriptors).some((item) => item.id === "ext:zen")).toBe(false);
        expect(yield* backend.isOnline("ext:zen")).toBe(false);
      }),
    ),
  );

  it.effect("opens a tab, maps the container, and marks the manager session", () =>
    program(
      Effect.gen(function* () {
        const { status } = yield* openExtensionTab;
        expect(status.backendId).toBe("ext:zen");
        expect(status.backendKind).toBe("extension");
        expect(status.tabId).toBe("tab-1");
        expect(status.url).toBe("https://example.com");
        expect(status.profiles).toEqual([{ id: "ext:zen/work", name: "Zen · Work" }]);
        expect(status.tabs?.[0]?.profileId).toBe("ext:zen/work");
      }),
    ),
  );

  it.effect("script page.snapshot requests no pixels and returns the compacted tree", () =>
    program(
      Effect.gen(function* () {
        const { backend, registration } = yield* openExtensionTab;
        const pending = yield* backend
          .runOperation({
            threadId,
            tabId: "tab-1",
            operation: "run",
            input: {
              script:
                "const snap = await page.snapshot({ interactiveOnly: true }); return snap.accessibilityTree;",
            },
            agentSessionId: "agent-1",
            timeoutMs: 10_000,
          })
          .pipe(Effect.forkChild);
        const request = yield* takeMessage(registration, "bridge.request");
        expect(request.operation).toBe("snapshot");
        expect(request.input).toMatchObject({ interactiveOnly: true, pixelsRequired: false });
        yield* respond(registration, request.requestId, {
          url: "https://example.com",
          title: "Example",
          loading: false,
          visibleText: "",
          maskedValues: [],
          accessibilityTree: [
            "- generic:",
            '  - button "Save" [ref=e1]',
            "  - text: Long explanation copy.",
          ].join("\n"),
          consoleEntries: [],
          networkEntries: [],
          actionTimeline: [],
          screenshot: { mimeType: "image/png", data: "", width: 1, height: 1 },
        });
        const result = (yield* Fiber.join(pending)) as { value: string };
        expect(result.value).toContain('button "Save"');
        expect(result.value).not.toContain("Long explanation copy.");
      }),
    ),
  );

  it.effect("compacts, redacts, and diffs extension snapshots", () =>
    program(
      Effect.gen(function* () {
        const { backend, registration } = yield* openExtensionTab;
        const tree = [
          "- generic:",
          '  - button "Save" [ref=e1]',
          '- link "Docs" [ref=e2]: https://example.com',
          "- /url: data:text/html,<h1>secret</h1>",
        ].join("\n");
        const snapshot = (diff: boolean) =>
          Effect.gen(function* () {
            const operation = yield* backend
              .runOperation({
                threadId,
                tabId: "tab-1",
                operation: "snapshot",
                input: { diff },
                agentSessionId: "agent-1",
                timeoutMs: 2_000,
              })
              .pipe(Effect.forkChild);
            const request = yield* takeMessage(registration, "bridge.request");
            yield* respond(registration, request.requestId, {
              url: "https://example.com/data:payload",
              title: "Example",
              loading: false,
              visibleText: "Sign in as hunter2",
              maskedValues: ["hunter2"],
              accessibilityTree: tree,
              consoleEntries: [],
              networkEntries: [],
              actionTimeline: [],
              screenshot: { mimeType: "image/jpeg", data: "AA==", width: 640, height: 480 },
            });
            return (yield* Fiber.join(operation)) as PreviewAutomationStatus & {
              accessibilityTree: string;
              visibleText: string;
              isDiff?: boolean;
            };
          });
        const first = yield* snapshot(false);
        expect(first.accessibilityTree).not.toContain("generic");
        expect(first.accessibilityTree).toContain('button "Save"');
        expect(first.accessibilityTree).toContain("data:text/html,…");
        expect(first.accessibilityTree).not.toContain("<h1>secret</h1>");
        expect(first.visibleText).toBe("Sign in as ••••••••");
        const second = yield* snapshot(true);
        expect(second.isDiff).toBe(true);
      }),
    ),
  );

  it.effect("runs scripts through the extension bridge", () =>
    program(
      Effect.gen(function* () {
        const { backend } = yield* openExtensionTab;
        const result = yield* backend.runOperation({
          threadId,
          tabId: "tab-1",
          operation: "run",
          input: { script: "return 1 + 1;" },
          agentSessionId: "agent-1",
          timeoutMs: 5_000,
        });
        expect(result).toMatchObject({ value: 2, logs: [] });
      }),
    ),
  );

  it.effect("resolves a handoff through the bridge", () =>
    program(
      Effect.gen(function* () {
        const { backend } = yield* openExtensionTab;
        handoffStarted = Promise.withResolvers<void>();
        const pending = yield* backend
          .runOperation({
            threadId,
            tabId: "tab-1",
            operation: "handoff",
            input: { reason: "Sign in", kind: "login", timeoutMs: 5_000 },
            agentSessionId: "agent-1",
            timeoutMs: 6_000,
          })
          .pipe(Effect.forkChild);
        yield* Effect.promise(() => handoffStarted.promise);
        expect(yield* backend.resolveHandoff("thread-1", "tab-1", "resumed")).toBe(true);
        const result = yield* Fiber.join(pending);
        expect(result).toMatchObject({ resumed: true, outcome: "resumed" });
      }),
    ),
  );

  it.effect("returns control to the agent after a handoff where the human acted", () =>
    program(
      Effect.gen(function* () {
        const { backend, registration } = yield* openExtensionTab;
        handoffStarted = Promise.withResolvers<void>();
        const pending = yield* backend
          .runOperation({
            threadId,
            tabId: "tab-1",
            operation: "handoff",
            input: { reason: "Sign in", kind: "login", timeoutMs: 5_000 },
            agentSessionId: "agent-1",
            timeoutMs: 6_000,
          })
          .pipe(Effect.forkChild);
        yield* Effect.promise(() => handoffStarted.promise);
        yield* registration.handleMessage({
          type: "bridge.tabEvent",
          threadId,
          tabId: "tab-1",
          event: "humanInput",
        });
        expect(yield* backend.resolveHandoff("thread-1", "tab-1", "resumed")).toBe(true);
        yield* Fiber.join(pending);

        const next = yield* backend
          .runOperation({
            threadId,
            tabId: "tab-1",
            operation: "evaluate",
            input: { expression: "1 + 1" },
            agentSessionId: "agent-1",
            timeoutMs: 2_000,
          })
          .pipe(Effect.forkChild);
        const request = yield* takeMessage(registration, "bridge.request");
        expect(request.operation).toBe("evaluate");
        yield* respond(registration, request.requestId, 2);
        expect(yield* Fiber.join(next)).toBe(2);
      }),
    ),
  );

  it.effect("ignores bridge frames from a connection that does not own the tab", () =>
    program(
      Effect.gen(function* () {
        const { backend, registration } = yield* openExtensionTab;
        const frames: Array<{ readonly data: string }> = [];
        const viewerId = yield* backend.addViewer({
          threadId,
          tabId: "tab-1",
          paused: true,
          maxWidth: 800,
          maxHeight: 600,
          quality: 60,
          push: (frame) => frames.push(frame),
        });
        yield* backend.setViewerPaused(viewerId, false);
        const other = yield* backend.register(hello());
        yield* other.handleMessage({
          type: "bridge.frame",
          threadId,
          tabId: "tab-1",
          mimeType: "image/jpeg",
          data: "AA==",
          width: 1,
          height: 1,
        });
        expect(frames).toEqual([]);
        yield* registration.handleMessage({
          type: "bridge.frame",
          threadId,
          tabId: "tab-1",
          mimeType: "image/jpeg",
          data: "BB==",
          width: 1,
          height: 1,
        });
        expect(frames).toEqual([{ data: "BB==", width: 1, height: 1, mimeType: "image/jpeg" }]);
      }),
    ),
  );

  it.effect("aborts a running script when the user takes the browser", () =>
    program(
      Effect.gen(function* () {
        const { backend, registration } = yield* openExtensionTab;
        const pending = yield* backend
          .runOperation({
            threadId,
            tabId: "tab-1",
            operation: "run",
            input: { script: 'await page.eval("return 1");' },
            agentSessionId: "agent-1",
            timeoutMs: 10_000,
          })
          .pipe(Effect.forkChild);
        yield* takeMessage(registration, "bridge.request");
        yield* registration.handleMessage({
          type: "bridge.tabEvent",
          threadId,
          tabId: "tab-1",
          event: "humanInput",
        });
        const exit = yield* Fiber.await(pending);
        expect(Exit.isFailure(exit)).toBe(true);
      }),
    ),
  );

  it.effect("clears a script handoff and the human lock after the script times out", () =>
    program(
      Effect.gen(function* () {
        const { backend, registration } = yield* openExtensionTab;
        handoffStarted = Promise.withResolvers<void>();
        const pending = yield* backend
          .runOperation({
            threadId,
            tabId: "tab-1",
            operation: "run",
            input: {
              script: `
                const pending = page.handoff("Sign in", "login");
                await page.eval("return 1");
                return pending;
              `,
              timeoutMs: 500,
            },
            agentSessionId: "agent-1",
            timeoutMs: 10_000,
          })
          .pipe(Effect.forkChild);
        yield* Effect.promise(() => handoffStarted.promise);
        const scriptRequest = yield* takeMessage(registration, "bridge.request");
        expect(scriptRequest.operation).toBe("evaluate");
        yield* registration.handleMessage({
          type: "bridge.tabEvent",
          threadId,
          tabId: "tab-1",
          event: "humanInput",
        });
        const exit = yield* Fiber.await(pending);
        expect(Exit.isFailure(exit)).toBe(true);
        const status = yield* backend.status(threadId, "tab-1", "agent-1");
        expect(status.handoff).toBeNull();
        expect(status.control?.owner).toBe("agent");
        const next = yield* backend
          .runOperation({
            threadId,
            tabId: "tab-1",
            operation: "evaluate",
            input: { expression: "1 + 1" },
            agentSessionId: "agent-1",
            timeoutMs: 2_000,
          })
          .pipe(Effect.forkChild);
        const request = yield* takeMessage(registration, "bridge.request");
        expect(request.operation).toBe("evaluate");
        yield* respond(registration, request.requestId, 2);
        expect(yield* Fiber.join(next)).toBe(2);
      }),
    ),
  );

  it.effect("rejects operations the extension protocol does not carry", () =>
    program(
      Effect.gen(function* () {
        const { backend } = yield* openExtensionTab;
        const error = yield* backend
          .runOperation({
            threadId,
            tabId: "tab-1",
            operation: "upload",
            input: {},
            agentSessionId: "agent-1",
            timeoutMs: 1_000,
          })
          .pipe(
            Effect.as(null),
            Effect.catch((cause: ServerBrowserOperationError) => Effect.succeed(cause)),
          );
        expect(error?.tag).toBe("PreviewAutomationUnsupportedClientError");
      }),
    ),
  );

  it.effect("pauses frame delivery for zero active viewers", () =>
    program(
      Effect.gen(function* () {
        const { backend, registration } = yield* openExtensionTab;
        // The tab starts paused: opening it already sent the zero-FPS state.
        const initial = yield* takeMessage(registration, "bridge.viewerState");
        expect(initial).toMatchObject({ activeViewers: 0, paused: true });

        const frames: Array<{ width: number; height: number }> = [];
        const viewerId = yield* backend.addViewer({
          threadId,
          tabId: "tab-1",
          paused: true,
          maxWidth: 800,
          maxHeight: 600,
          quality: 60,
          push: (frame) => frames.push(frame),
        });
        expect(yield* takeMessage(registration, "bridge.viewerState")).toMatchObject({
          activeViewers: 0,
          paused: true,
        });
        yield* registration.handleMessage({
          type: "bridge.frame",
          threadId,
          tabId: "tab-1",
          mimeType: "image/jpeg",
          data: "AA==",
          width: 640,
          height: 480,
        });
        expect(frames).toEqual([]);

        yield* backend.setViewerPaused(viewerId, false);
        expect(yield* takeMessage(registration, "bridge.viewerState")).toMatchObject({
          activeViewers: 1,
          paused: false,
        });
        yield* registration.handleMessage({
          type: "bridge.frame",
          threadId,
          tabId: "tab-1",
          mimeType: "image/jpeg",
          data: "AA==",
          width: 640,
          height: 480,
        });
        expect(frames).toEqual([{ data: "AA==", width: 640, height: 480, mimeType: "image/jpeg" }]);
      }),
    ),
  );

  it.effect("disconnecting cancels a pending handoff and tells viewers the tab is gone", () =>
    program(
      Effect.gen(function* () {
        const backend = yield* WebExtensionBackend.WebExtensionBackend;
        const scope = yield* Scope.make();
        const registration = yield* backend
          .register(hello())
          .pipe(Effect.provideService(Scope.Scope, scope));
        const opened = yield* backend
          .openTab({
            threadId,
            url: "https://example.com",
            profileId: "ext:zen/work",
            agentSessionId: "agent-1",
          })
          .pipe(Effect.forkChild);
        const openRequest = yield* takeMessage(registration, "bridge.request");
        yield* respond(registration, openRequest.requestId, {
          tabId: "tab-1",
          url: "https://example.com",
          title: "Example",
        });
        yield* Fiber.join(opened);

        let gone = false;
        yield* backend.addViewer({
          threadId,
          tabId: "tab-1",
          paused: true,
          maxWidth: 800,
          maxHeight: 600,
          quality: 60,
          push: () => undefined,
          onGone: () => {
            gone = true;
          },
        });

        handoffStarted = Promise.withResolvers<void>();
        const pending = yield* backend
          .runOperation({
            threadId,
            tabId: "tab-1",
            operation: "handoff",
            input: { reason: "Sign in", kind: "login", timeoutMs: 60_000 },
            agentSessionId: "agent-1",
            timeoutMs: 60_000,
          })
          .pipe(Effect.forkChild);
        yield* Effect.promise(() => handoffStarted.promise);

        yield* Scope.close(scope, Exit.void);

        const result = yield* Fiber.join(pending);
        expect(result).toMatchObject({ resumed: false, outcome: "cancelled" });
        expect(gone).toBe(true);
      }),
    ),
  );

  it.effect("closes managed preview tabs when the bridge connection disconnects", () =>
    program(
      Effect.gen(function* () {
        const backend = yield* WebExtensionBackend.WebExtensionBackend;
        const scope = yield* Scope.make();
        const registration = yield* backend
          .register(hello())
          .pipe(Effect.provideService(Scope.Scope, scope));
        const opened = yield* backend
          .openTab({
            threadId,
            url: "https://example.com",
            profileId: "ext:zen/work",
            agentSessionId: "agent-1",
          })
          .pipe(Effect.forkChild);
        const openRequest = yield* takeMessage(registration, "bridge.request");
        yield* respond(registration, openRequest.requestId, {
          tabId: "tab-1",
          url: "https://example.com",
          title: "Example",
        });
        yield* Fiber.join(opened);
        closedTabs.length = 0;

        yield* Scope.close(scope, Exit.void);

        expect(yield* backend.hasTab(threadId, "tab-1")).toBe(false);
        expect(closedTabs).toContainEqual({ threadId: "thread-1", tabId: "tab-1" });
      }),
    ),
  );

  it.effect("old connection teardown does not close a reconnected bridge's tab", () =>
    program(
      Effect.gen(function* () {
        const backend = yield* WebExtensionBackend.WebExtensionBackend;
        const first = yield* Scope.make();
        yield* backend.register(hello()).pipe(Effect.provideService(Scope.Scope, first));
        const registration = yield* backend.register(hello());

        const opened = yield* backend
          .openTab({
            threadId,
            url: "https://example.com",
            profileId: "ext:zen/work",
            agentSessionId: "agent-1",
          })
          .pipe(Effect.forkChild);
        const openRequest = yield* takeMessage(registration, "bridge.request");
        yield* respond(registration, openRequest.requestId, {
          tabId: "tab-1",
          url: "https://example.com",
          title: "Example",
        });
        yield* Fiber.join(opened);

        yield* Scope.close(first, Exit.void);

        expect(yield* backend.hasTab(threadId, "tab-1")).toBe(true);
      }),
    ),
  );

  it.effect("keeps loopback URLs in the built-in browser under a default extension backend", () =>
    Effect.gen(function* () {
      const backend = yield* WebExtensionBackend.WebExtensionBackend;
      yield* backend.register(hello());
      const remote = yield* backend.resolveOpenTarget({ url: "https://example.com" });
      expect(remote?.connection.backendId).toBe("ext:zen");
      const loopback = yield* backend.resolveOpenTarget({ url: "http://localhost:3000" });
      expect(loopback).toBeNull();
      const loopbackIp = yield* backend.resolveOpenTarget({ url: "http://127.0.0.1:5173" });
      expect(loopbackIp).toBeNull();
    }).pipe(Effect.scoped, Effect.provide(layerWithDefault("ext:zen"))),
  );

  it.effect("exposes the authenticated session id instead of a forged connection id", () =>
    program(
      Effect.gen(function* () {
        const backend = yield* WebExtensionBackend.WebExtensionBackend;
        const summary = () =>
          backend.listBackends.pipe(
            Effect.map((listed) => listed.backends.find((item) => item.id === "ext:zen")),
          );

        yield* backend.register(hello(), { sessionId: "session-1" });
        expect((yield* summary())?.sessionId).toBe("session-1");

        yield* backend.register(hello());
        expect((yield* summary())?.sessionId).toBeUndefined();
      }),
    ),
  );
});
