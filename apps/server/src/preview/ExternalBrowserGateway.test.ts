import { describe, expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EXTERNAL_BROWSER_PROTOCOL_VERSION,
  EnvironmentId,
  PreviewTabId,
  ThreadId,
  type ExternalBrowserEvent,
  type ExternalBrowserWsClientMessage,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Socket from "effect/socket/Socket";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PreviewAutomationBroker from "../mcp/PreviewAutomationBroker.ts";
import * as SurfaceMediaHub from "../surface/SurfaceMediaHub.ts";
import * as ExternalBrowserGateway from "./ExternalBrowserGateway.ts";

const threadId = ThreadId.make("thread-1");
const tabId = PreviewTabId.make("ext:tab-1");

const layerDependencies = Layer.mergeAll(
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-external-browser-" }),
  Layer.mock(ServerEnvironment.ServerEnvironment)({
    getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-1")),
  }),
  SurfaceMediaHub.layer,
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

/** Starts a gateway in its own scope, so closing that scope stands in for a server restart. */
const startGateway = Effect.fn(function* (scope: Scope.Scope) {
  const context = yield* Layer.buildWithScope(
    ExternalBrowserGateway.layer.pipe(Layer.provide(PreviewAutomationBroker.layer)),
    scope,
  );
  return Context.get(context, ExternalBrowserGateway.ExternalBrowserGateway);
});

/** Plays the browser extension: `send` feeds the gateway, `next` reads what it wrote back. */
const connectExtension = Effect.fn(function* (
  gateway: ExternalBrowserGateway.ExternalBrowserGateway["Service"],
  identity?: {
    readonly clientId?: string;
    readonly label?: string;
    readonly browserName?: string;
    readonly sessionId?: string;
  },
) {
  const clientId = identity?.clientId ?? "chrome-laptop";
  const label = identity?.label ?? "Chrome on laptop";
  const browserName = identity?.browserName ?? "Chrome";
  const sessionId = identity?.sessionId ?? "session-1";
  const inbound = yield* Queue.unbounded<string>();
  const sent = yield* Queue.unbounded<{ readonly type: string; readonly [key: string]: unknown }>();
  const socket = Socket.make({
    reader: Effect.succeed({
      pull: Queue.take(inbound).pipe(Effect.map((chunk) => [chunk] as const)),
      upgrade: () => Effect.void,
    }),
    writer: Effect.succeed({
      write: (chunk) => {
        if (typeof chunk !== "string") return Effect.void;
        const message = JSON.parse(chunk);
        // Heartbeat pings interleave with everything else, so the fake drops them.
        return message.type === "ping"
          ? Effect.void
          : Queue.offer(sent, message).pipe(Effect.asVoid);
      },
      writeAll: () => Effect.void,
    }),
  });
  const next = Queue.take(sent);
  const send = (message: ExternalBrowserWsClientMessage) =>
    Queue.offer(inbound, JSON.stringify(message)).pipe(Effect.asVoid);
  yield* gateway
    .serveSocket({
      sessionId,
      socket,
      destroyTransport: () => undefined,
      writableLength: () => 0,
    })
    .pipe(Effect.forkScoped);
  yield* send({
    type: "hello",
    protocolVersion: EXTERNAL_BROWSER_PROTOCOL_VERSION,
    clientId,
    label,
    browserName,
    os: "mac",
    supportedOperations: ["status", "open"],
  });
  expect((yield* next).type).toBe("welcome");
  const sendFrame = (frameTabId: PreviewTabId) =>
    send({
      type: "frame",
      threadId,
      tabId: frameTabId,
      dataBase64: "AA==",
      width: 1,
      height: 1,
      viewportWidth: 1,
      viewportHeight: 1,
    });
  const sendPointer = (pointerTabId: PreviewTabId) =>
    send({
      type: "pointer",
      threadId,
      tabId: pointerTabId,
      phase: "click",
      x: 10,
      y: 20,
      viewportWidth: 100,
      viewportHeight: 100,
    });
  return { send, next, sendFrame, sendPointer };
});

const pointerTabs = (events: Iterable<ExternalBrowserEvent>) =>
  Array.from(events).flatMap((event) => (event.type === "pointer" ? [event.event.tabId] : []));

describe("ExternalBrowserGateway", () => {
  it.effect(
    "captures while any socket holds a lease, sends pointers to watchers, and streams binary frames over SurfaceMediaHub",
    () =>
      Effect.gen(function* () {
        const mediaHub = yield* SurfaceMediaHub.SurfaceMediaHub;
        const gateway = yield* startGateway(yield* Effect.scope);
        const extension = yield* connectExtension(gateway);
        const screencast = { clientId: "chrome-laptop", threadId, tabId };

        yield* gateway.setScreencast({ ...screencast, enabled: true }, "viewer-a");
        expect(yield* extension.next).toEqual({
          type: "screencast",
          threadId,
          tabId,
          enabled: true,
          leaseMs: 30_000,
        });
        yield* gateway.setScreencast({ ...screencast, enabled: true }, "viewer-b");

        const mediaStreamId = `external-browser:chrome-laptop:${tabId}`;
        const mediaReady = yield* Deferred.make<void>();
        const unsubReady = yield* mediaHub.onSubscribers(mediaStreamId, (count) => {
          if (count > 0) Deferred.doneUnsafe(mediaReady, Exit.void);
        });
        const mediaFiber = yield* mediaHub
          .subscribe(mediaStreamId)
          .pipe(Stream.take(2), Stream.runCollect, Effect.forkScoped);
        yield* Deferred.await(mediaReady);
        unsubReady();

        // Wait until each stream emits its initial snapshot before sending events (no sleeps/yields).
        const watch = (viewerId: string) =>
          Effect.gen(function* () {
            const ready = yield* Deferred.make<void>();
            let sawInitial = false;
            const fiber = yield* gateway.events(viewerId).pipe(
              Stream.tap(() =>
                sawInitial
                  ? Effect.void
                  : ((sawInitial = true), Deferred.succeed(ready, undefined)),
              ),
              Stream.drop(1),
              Stream.takeUntil((event) => event.type === "snapshot"),
              Stream.runCollect,
              Effect.forkScoped,
            );
            yield* Deferred.await(ready);
            return fiber;
          });
        const [watcher, bystander] = [yield* watch("viewer-a"), yield* watch("viewer-c")];
        yield* extension.sendPointer(PreviewTabId.make("ext:unwatched"));
        yield* extension.sendPointer(tabId);
        yield* extension.sendFrame(tabId);
        yield* extension.send({ type: "state", paused: true, tabs: [], pendingApprovals: [] });
        expect(pointerTabs(yield* Fiber.join(watcher))).toEqual([tabId]);
        expect(pointerTabs(yield* Fiber.join(bystander))).toEqual([]);
        expect((yield* Fiber.join(mediaFiber)).length).toBe(2);

        // The host stops only when the last lease goes.
        yield* gateway.releaseViewer("viewer-a");
        yield* gateway.releaseViewer("viewer-b");
        expect(yield* extension.next).toEqual({
          type: "screencast",
          threadId,
          tabId,
          enabled: false,
        });
      }).pipe(Effect.provide(layerDependencies)),
  );

  it.effect("thread bindings survive a restart until the thread is cleared", () =>
    Effect.gen(function* () {
      const first = yield* Scope.make();
      const gateway = yield* startGateway(first);
      yield* connectExtension(gateway).pipe(Scope.provide(first));
      yield* gateway.bindThread({ threadId, clientId: "chrome-laptop" });
      yield* Scope.close(first, Exit.void);

      const restarted = yield* startGateway(yield* Effect.scope);
      expect((yield* restarted.snapshot).threadBindings).toEqual([
        { threadId, clientId: "chrome-laptop" },
      ]);
      yield* restarted.clearThread(threadId);

      const again = yield* startGateway(yield* Effect.scope);
      expect((yield* again.snapshot).threadBindings).toEqual([]);
    }).pipe(Effect.provide(layerDependencies)),
  );

  it.effect(
    "syncs thread tabs from device 1 to device 2, restores on switch, and blocks cross-session host hijack",
    () =>
      Effect.gen(function* () {
        const gateway = yield* startGateway(yield* Effect.scope);
        const chrome = yield* connectExtension(gateway, {
          clientId: "chrome-mac",
          label: "Chrome on Mac",
          browserName: "Chrome",
          sessionId: "session-chrome",
        });
        const firefox = yield* connectExtension(gateway, {
          clientId: "firefox-mac",
          label: "Firefox on Mac",
          browserName: "Firefox",
          sessionId: "session-firefox",
        });

        // A different session cannot steal an already-connected clientId.
        const hijackInbound = yield* Queue.unbounded<string>();
        const hijackSent = yield* Queue.unbounded<string>();
        let hijackDestroyed = false;
        const hijackFiber = yield* gateway
          .serveSocket({
            sessionId: "session-attacker",
            socket: Socket.make({
              reader: Effect.succeed({
                pull: Queue.take(hijackInbound).pipe(Effect.map((c) => [c] as const)),
                upgrade: () => Effect.void,
              }),
              writer: Effect.succeed({
                write: (c) =>
                  typeof c === "string"
                    ? Queue.offer(hijackSent, c).pipe(Effect.asVoid)
                    : Effect.void,
                writeAll: () => Effect.void,
              }),
            }),
            destroyTransport: () => {
              hijackDestroyed = true;
            },
            writableLength: () => 0,
          })
          .pipe(Effect.forkScoped);
        yield* Queue.offer(
          hijackInbound,
          JSON.stringify({
            type: "hello",
            protocolVersion: EXTERNAL_BROWSER_PROTOCOL_VERSION,
            clientId: "chrome-mac",
            label: "Spoofed Chrome",
            browserName: "Chrome",
            os: "mac",
            supportedOperations: ["status", "open"],
          }),
        );
        yield* Fiber.join(hijackFiber);
        expect(hijackDestroyed || (yield* Queue.size(hijackSent)) === 0).toBe(true);
        expect(
          (yield* gateway.snapshot).hosts.find((h) => h.clientId === "chrome-mac")?.sessionId,
        ).toBe("session-chrome");

        yield* chrome.send({
          type: "state",
          paused: false,
          tabs: [
            {
              tabId,
              threadId,
              url: "https://github.com/t3tools/t3code",
              title: "T3 Code",
              origin: "https://github.com",
              active: true,
              visible: true,
              paused: false,
              scrollY: 320,
            },
          ],
          pendingApprovals: [],
        });
        const tabSync = yield* firefox.next;
        expect(tabSync.type).toBe("syncState");
        expect(tabSync["threads"]).toEqual([
          expect.objectContaining({
            threadId,
            sourceClientId: "chrome-mac",
            tabs: [
              expect.objectContaining({
                url: "https://github.com/t3tools/t3code",
                scrollY: 320,
              }),
            ],
          }),
        ]);

        // Binding the thread to device 2 pushes syncRestore so Firefox opens Chrome's synced tab.
        yield* gateway.bindThread({ threadId, clientId: "firefox-mac" });
        const restore = yield* firefox.next;
        expect(restore).toEqual({
          type: "syncRestore",
          threadId,
          tabs: [
            expect.objectContaining({
              url: "https://github.com/t3tools/t3code",
              scrollY: 320,
            }),
          ],
        });
      }).pipe(Effect.provide(layerDependencies)),
  );
});
