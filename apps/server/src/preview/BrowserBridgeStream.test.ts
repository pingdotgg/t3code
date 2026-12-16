import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthBrowserBridgeConnectScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthPreviewOperateScope,
  AuthSessionId,
  EnvironmentId,
  sessionGrantsScope,
  type AuthEnvironmentScope,
  type BrowserBridgeClientMessage,
  type BrowserBridgeHello,
  type BrowserBridgeServerMessage,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Queue from "effect/Queue";
import { HttpRouter, HttpServer } from "effect/http";

import { ServerAuthInvalidCredentialError } from "../auth/EnvironmentAuth.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { routeLayer } from "./BrowserBridgeStream.ts";
import * as WebExtensionBackend from "./WebExtensionBackend.ts";

const platformLayer = NodeHttpPlatform.layer.pipe(Layer.provideMerge(NodeServices.layer));

const hello: BrowserBridgeHello = {
  bridgeId: "zen",
  browserName: "Zen",
  supportedOperations: ["status", "open", "snapshot", "run", "handoff"],
  containers: [{ id: "work", name: "Work" }],
};

interface FakeBridge {
  readonly layer: Layer.Layer<WebExtensionBackend.WebExtensionBackend>;
  readonly received: Array<BrowserBridgeClientMessage>;
  readonly receivedSignal: Promise<void>;
  readonly registrations: Array<{
    readonly hello: BrowserBridgeHello;
    readonly sessionId: string | undefined;
    readonly messages: Queue.Queue<BrowserBridgeServerMessage>;
  }>;
}

const makeBridge = (): FakeBridge => {
  const received: Array<BrowserBridgeClientMessage> = [];
  const registrations: FakeBridge["registrations"] = [];
  const firstReceived = Promise.withResolvers<void>();
  const service = WebExtensionBackend.WebExtensionBackend.of({
    register: (hello, options) =>
      Effect.gen(function* () {
        const messages = yield* Queue.unbounded<BrowserBridgeServerMessage>();
        registrations.push({ hello, sessionId: options?.sessionId, messages });
        return {
          connectionId: "bridge-connection",
          backendId: "ext:zen",
          environmentId: EnvironmentId.make("environment-1"),
          messages,
          handleMessage: (message) =>
            Effect.sync(() => {
              received.push(message);
              firstReceived.resolve();
            }),
        };
      }),
    isOnline: () => Effect.succeed(true),
    listBackends: Effect.succeed({ backends: [], defaultBackendId: null }),
    hasTab: () => Effect.succeed(false),
    latestTabId: () => Effect.sync(() => undefined as string | undefined),
    resolveOpenTarget: () => Effect.succeed(null),
    openTab: () => Effect.die("unexpected open"),
    status: () => Effect.succeed(null as never),
    runOperation: () => Effect.die("unexpected operation"),
    addViewer: () => Effect.die("unexpected viewer"),
    setViewerPaused: () => Effect.void,
    resolveHandoff: () => Effect.succeed(false),
    notifyTurn: () => Effect.void,
  });
  const layer: Layer.Layer<WebExtensionBackend.WebExtensionBackend> = Layer.succeed(
    WebExtensionBackend.WebExtensionBackend,
    service,
  );
  return { layer, received, receivedSignal: firstReceived.promise, registrations };
};

const makeRealSessionStoreLayer = (invalidation: Deferred.Deferred<void>) => {
  const layerNode = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const layerConfig = ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-browser-bridge-session-",
  }).pipe(Layer.provide(layerNode));
  const layerSecretStore = ServerSecretStore.layer.pipe(
    Layer.provide(layerConfig),
    Layer.provide(layerNode),
  );
  const layerRealSessionStore = SessionStore.layer.pipe(
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provide(layerSecretStore),
    Layer.provide(ServerEnvironment.layerIdentity),
    Layer.provide(layerConfig),
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.provide(layerNode),
  );
  return Layer.effect(
    SessionStore.SessionStore,
    Effect.map(SessionStore.SessionStore, (real) =>
      SessionStore.SessionStore.of({
        ...real,
        awaitInvalidation: () => Deferred.await(invalidation),
      }),
    ),
  ).pipe(Layer.provide(layerRealSessionStore), Layer.orDie);
};

const makeAuth = (
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  invalidation: Deferred.Deferred<void>,
  state: { revoked: boolean },
) =>
  Layer.merge(
    Layer.mock(EnvironmentAuth.EnvironmentAuth, {
      authenticateWebSocketUpgrade: () =>
        state.revoked
          ? Effect.fail(new ServerAuthInvalidCredentialError({}))
          : Effect.succeed({
              sessionId: AuthSessionId.make("bridge-test"),
              subject: "bridge-test",
              method: "bearer-access-token" as const,
              scopes,
            }),
    }),
    makeRealSessionStoreLayer(invalidation),
  );

const serve = (
  bridge: FakeBridge,
  auth: Layer.Layer<EnvironmentAuth.EnvironmentAuth | SessionStore.SessionStore>,
) =>
  Layer.build(
    HttpRouter.serve(routeLayer.pipe(Layer.provide(bridge.layer), Layer.provide(platformLayer)), {
      disableListenLog: true,
    }).pipe(Layer.provideMerge(NodeHttpServer.layerTest), Layer.provide(auth)),
  );

const openSocket = (origin: string, ticket = "one-use-ticket") =>
  new WebSocket(`${origin}/api/browser-bridge/ws?wsTicket=${ticket}`);

const sendJson = (socket: WebSocket, message: unknown) =>
  Effect.sync(() => socket.send(JSON.stringify(message)));

const nextMessage = (socket: WebSocket) =>
  Effect.promise(
    () =>
      new Promise<BrowserBridgeServerMessage>((resolve) => {
        const listener = (event: MessageEvent) => {
          socket.removeEventListener("message", listener);
          resolve(JSON.parse(String(event.data)) as BrowserBridgeServerMessage);
        };
        socket.addEventListener("message", listener);
      }),
  );

const nextOpen = (socket: WebSocket) =>
  Effect.promise(
    () =>
      new Promise<void>((resolve, reject) => {
        socket.addEventListener("open", () => resolve(), { once: true });
        socket.addEventListener("error", () => reject(new Error("socket failed")), { once: true });
      }),
  );

const nextClose = (socket: WebSocket) =>
  Effect.promise(
    () =>
      new Promise<CloseEvent>((resolve) => {
        socket.addEventListener("close", (event) => resolve(event), { once: true });
      }),
  );

const withServer = <A, E>(
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  run: (input: {
    readonly origin: string;
    readonly bridge: FakeBridge;
    readonly invalidation: Deferred.Deferred<void>;
    readonly state: { revoked: boolean };
  }) => Effect.Effect<A, E, Scope.Scope>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const invalidation = yield* Deferred.make<void>();
      const state = { revoked: false };
      const bridge = makeBridge();
      const services = yield* serve(bridge, makeAuth(scopes, invalidation, state));
      const server = Context.get(services, HttpServer.HttpServer);
      const origin = HttpServer.formatAddress(server.address).replace(/^http/, "ws");
      return yield* run({ origin, bridge, invalidation, state });
    }),
  );

it.effect("accepts a hello and exchanges bridge messages", () =>
  withServer([AuthBrowserBridgeConnectScope], ({ origin, bridge }) =>
    Effect.gen(function* () {
      const socket = yield* Effect.acquireRelease(
        Effect.sync(() => openSocket(origin)),
        (socket) => Effect.sync(() => socket.close()),
      );
      yield* nextOpen(socket);
      yield* sendJson(socket, { type: "bridge.hello", ...hello });
      expect(yield* nextMessage(socket)).toEqual({
        type: "bridge.welcome",
        backendId: "ext:zen",
        environmentId: "environment-1",
      });
      expect(bridge.registrations[0]?.hello).toMatchObject(hello);
      // The bridge forwards the authenticated session so revocation and status can identify it.
      expect(bridge.registrations[0]?.sessionId).toBe("bridge-test");

      yield* sendJson(socket, {
        type: "bridge.tabEvent",
        threadId: "thread-1",
        tabId: "tab-1",
        event: "navigated",
        url: "https://example.com",
      });
      yield* Effect.promise(() => bridge.receivedSignal);
      expect(bridge.received).toEqual([
        {
          type: "bridge.tabEvent",
          threadId: "thread-1",
          tabId: "tab-1",
          event: "navigated",
          url: "https://example.com",
        },
      ]);

      const messages = bridge.registrations[0]!.messages;
      yield* Queue.offer(messages, {
        type: "bridge.turn",
        threadId: "thread-1" as never,
        active: true,
      });
      expect(yield* nextMessage(socket)).toEqual({
        type: "bridge.turn",
        threadId: "thread-1",
        active: true,
      });
    }),
  ),
);

it.effect("rejects a bridge without the connect scope", () =>
  withServer([AuthOrchestrationReadScope], ({ origin }) =>
    Effect.gen(function* () {
      const socket = openSocket(origin);
      const failed = yield* Effect.promise(
        () =>
          new Promise<boolean>((resolve) => {
            socket.addEventListener("error", () => resolve(true), { once: true });
            socket.addEventListener("open", () => resolve(false), { once: true });
          }),
      );
      expect(failed).toBe(true);
    }),
  ),
);

it.effect("closes a connection whose first message is not a hello", () =>
  withServer([AuthBrowserBridgeConnectScope], ({ origin }) =>
    Effect.gen(function* () {
      const socket = yield* Effect.acquireRelease(
        Effect.sync(() => openSocket(origin)),
        (socket) => Effect.sync(() => socket.close()),
      );
      yield* nextOpen(socket);
      const closed = yield* nextClose(socket).pipe(Effect.forkChild);
      yield* sendJson(socket, { type: "bridge.pong" });
      expect((yield* Fiber.join(closed)).code).toBe(4400);
    }),
  ),
);

it.effect(
  "disconnects within a second when the session is revoked and refuses the old ticket",
  () =>
    withServer([AuthBrowserBridgeConnectScope], ({ origin, invalidation, state }) =>
      Effect.gen(function* () {
        const socket = yield* Effect.acquireRelease(
          Effect.sync(() => openSocket(origin)),
          (socket) => Effect.sync(() => socket.close()),
        );
        yield* nextOpen(socket);
        yield* sendJson(socket, { type: "bridge.hello", ...hello });
        yield* nextMessage(socket);
        const closed = yield* nextClose(socket).pipe(Effect.forkChild);
        // eslint-disable-next-line t3code/no-wall-clock-in-tests -- the requirement is a hard < 1s deadline.
        const startedAt = performance.now();
        yield* Deferred.succeed(invalidation, undefined);
        yield* Fiber.join(closed);
        // eslint-disable-next-line t3code/no-wall-clock-in-tests -- asserts the < 1s revocation deadline.
        expect(performance.now() - startedAt).toBeLessThan(1_000);

        state.revoked = true;
        const reconnect = openSocket(origin);
        const refused = yield* Effect.promise(
          () =>
            new Promise<boolean>((resolve) => {
              reconnect.addEventListener("error", () => resolve(true), { once: true });
              reconnect.addEventListener("open", () => resolve(false), { once: true });
            }),
        );
        expect(refused).toBe(true);
      }),
    ),
);

it("a browser-bridge-only session holds no other scope", () => {
  const session = {
    authenticated: true,
    permissions: [AuthBrowserBridgeConnectScope] as ReadonlyArray<AuthEnvironmentScope>,
  };
  expect(sessionGrantsScope(session, AuthBrowserBridgeConnectScope)).toBe(true);
  expect(sessionGrantsScope(session, AuthOrchestrationReadScope)).toBe(false);
  expect(sessionGrantsScope(session, AuthOrchestrationOperateScope)).toBe(false);
  expect(sessionGrantsScope(session, AuthPreviewOperateScope)).toBe(false);
});
