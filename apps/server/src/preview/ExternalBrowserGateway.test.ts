import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { AuthBrowserHostServeScope, AuthPreviewOperateScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  EXTERNAL_BROWSER_PROTOCOL_VERSION,
  EXTERNAL_BROWSER_WS_ROUTE,
  type ExternalBrowserWsClientMessage,
  ExternalBrowserWsServerMessage,
  encodeExternalBrowserFrame,
  externalBrowserStreamId,
} from "@t3tools/contracts/externalBrowser";
import { PreviewTabId } from "@t3tools/contracts/preview";
import { SERVER_BROWSER_AUTOMATION_CLIENT_ID } from "@t3tools/contracts/previewAutomation";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { SURFACE_MEDIA_RECORD_TYPE } from "@t3tools/contracts/surface";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Socket from "effect/socket/Socket";
import * as TestClock from "effect/testing/TestClock";
import * as HttpRouter from "effect/http/HttpRouter";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PreviewAutomationBroker from "../mcp/PreviewAutomationBroker.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SurfaceMediaHub from "../surface/SurfaceMediaHub.ts";
import * as ExternalBrowserGateway from "./ExternalBrowserGateway.ts";
import * as ExternalBrowserInstaller from "./ExternalBrowserInstaller.ts";
import * as LocalBrowserApp from "./LocalBrowserApp.ts";

const environmentId = EnvironmentId.make("environment-1");
const lateThreadId = ThreadId.make("thread-late");
const threadId = ThreadId.make("thread-1");
const tabId = PreviewTabId.make("ext:tab-1");

const agentScope = {
  environmentId,
  requestNamespace: "provider-session-1",
  thread: {
    threadId,
    providerSessionId: "provider-session-1",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["preview"] as const),
  issuedAt: 1,
};

const layerDependencies = Layer.mergeAll(
  ServerSettings.layerTest({ externalBrowsersEnabled: true }),
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-external-browser-" }),
  Layer.succeed(ServerEnvironment.ServerEnvironment, {
    getEnvironmentId: Effect.succeed(environmentId),
    getDescriptor: Effect.die("the gateway reads only the environment id"),
  }),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

/** Starts a broker and gateway in `scope`; closing that scope stands in for a server restart. */
const startGateway = Effect.fn(function* (scope: Scope.Scope) {
  const context = yield* Layer.buildWithScope(
    ExternalBrowserGateway.layer.pipe(
      Layer.provideMerge(PreviewAutomationBroker.layer),
      Layer.provideMerge(SurfaceMediaHub.layer),
      Layer.provide(ExternalBrowserInstaller.layer),
    ),
    scope,
  );
  return {
    mediaHub: Context.get(context, SurfaceMediaHub.SurfaceMediaHub),
    gateway: Context.get(context, ExternalBrowserGateway.ExternalBrowserGateway),
    broker: Context.get(context, PreviewAutomationBroker.PreviewAutomationBroker),
  };
});

const decodeServerFrame = Schema.decodeUnknownSync(
  Schema.fromJsonString(ExternalBrowserWsServerMessage),
);

/** Plays the browser extension's socket: `send` feeds the gateway, `next` reads what it wrote. */
const openSocket = Effect.fn(function* (
  gateway: ExternalBrowserGateway.ExternalBrowserGateway["Service"],
  sessionId: string,
) {
  const inbound = yield* Queue.unbounded<string | Uint8Array>();
  const sent = yield* Queue.unbounded<ExternalBrowserWsServerMessage>();
  const closed = yield* Queue.unbounded<number>();
  const socket = Socket.make({
    reader: Effect.succeed({
      pull: Queue.take(inbound).pipe(Effect.map((chunk) => [chunk] as const)),
      upgrade: () => Effect.void,
    }),
    writer: Effect.succeed({
      write: (chunk) => {
        if (Socket.isCloseEvent(chunk)) return Effect.asVoid(Queue.offer(closed, chunk.code));
        if (typeof chunk !== "string") return Effect.void;
        const frame = decodeServerFrame(chunk);
        // Heartbeat pings interleave with everything else, so the fake drops them.
        return frame.type === "ping" ? Effect.void : Queue.offer(sent, frame).pipe(Effect.asVoid);
      },
      writeAll: () => Effect.void,
    }),
  });
  const served = yield* gateway
    .serveSocket({ sessionId, socket, destroyTransport: () => undefined, writableLength: () => 0 })
    .pipe(Effect.forkScoped);
  const send = (message: ExternalBrowserWsClientMessage) =>
    Queue.offer(inbound, JSON.stringify(message)).pipe(Effect.asVoid);
  // Frames are handled in order, so a pong means everything sent before the ping was applied.
  const settle = send({ type: "ping" }).pipe(
    Effect.andThen(Queue.take(sent)),
    Effect.tap((frame) => Effect.sync(() => expect(frame.type).toBe("pong"))),
  );
  const hello = (clientId: string) =>
    send({
      type: "hello",
      protocolVersion: EXTERNAL_BROWSER_PROTOCOL_VERSION,
      clientId,
      label: "Chrome on laptop",
      browserName: "Chrome",
      os: "mac",
      supportedOperations: ["status", "open", "navigate"],
    });
  const sendBytes = (bytes: Uint8Array) => Queue.offer(inbound, bytes).pipe(Effect.asVoid);
  return { send, sendBytes, settle, hello, next: Queue.take(sent), sent, closed, served };
});

const connectExtension = Effect.fn(function* (
  gateway: ExternalBrowserGateway.ExternalBrowserGateway["Service"],
  clientId = "chrome-laptop",
  sessionId = "session-1",
) {
  const extension = yield* openSocket(gateway, sessionId);
  yield* extension.hello(clientId);
  expect(yield* extension.next).toMatchObject({ type: "welcome", environmentId, sessionId });
  const host = (yield* gateway.snapshot).hosts.find(
    (candidate) => candidate.sessionId === sessionId,
  );
  // The environment names the browser; what the browser calls itself is not its id here.
  return { ...extension, clientId: host?.clientId ?? "" };
});

it.effect("a paired browser that says hello serves the agent's preview requests", () =>
  Effect.gen(function* () {
    const { gateway, broker } = yield* startGateway(yield* Effect.scope);
    const extension = yield* connectExtension(gateway);

    expect(yield* broker.listExternalHosts(environmentId)).toEqual([
      expect.objectContaining({ clientId: extension.clientId, label: "Chrome on laptop" }),
    ]);

    const opened = yield* broker
      .invoke<{ readonly tabId: string; readonly url: string }>({
        scope: agentScope,
        operation: "open",
        input: { url: "https://example.com" },
        browserHostId: extension.clientId,
      })
      .pipe(Effect.forkScoped);
    const request = yield* extension.next;
    expect(request).toMatchObject({
      type: "request",
      request: { operation: "open", input: { url: "https://example.com" } },
    });
    if (request.type !== "request") return;
    yield* extension.send({
      type: "response",
      requestId: request.request.requestId,
      ok: true,
      result: { tabId },
      url: "https://example.com/",
    });
    expect(yield* Fiber.join(opened)).toEqual({ tabId, url: "https://example.com/" });
  }).pipe(Effect.provide(layerDependencies)),
);

it.effect("a tab is streamed only while someone watches it, and only its pictures pass", () =>
  Effect.gen(function* () {
    const { gateway, mediaHub } = yield* startGateway(yield* Effect.scope);
    const extension = yield* connectExtension(gateway);
    const unclaimed = PreviewTabId.make("ext:tab-2");
    const tab = { handedOver: false, url: null, title: null, active: true, visible: true };
    yield* extension.send({
      type: "state",
      tabs: [
        { ...tab, tabId, threadId },
        { ...tab, tabId: unclaimed, threadId: null, handedOver: true },
      ],
      pendingApprovals: [],
    });
    yield* extension.settle;
    const picture = (of: PreviewTabId) =>
      encodeExternalBrowserFrame({ tabId: of, width: 4, height: 2, jpeg: Uint8Array.of(9, 9) });

    // Nobody watches: the browser is asked for nothing, and what it sends anyway is dropped.
    yield* extension.sendBytes(picture(tabId));
    yield* extension.settle;

    const records = yield* Queue.unbounded<number>();
    const watch = (of: PreviewTabId) =>
      mediaHub.subscribe(externalBrowserStreamId(extension.clientId, of)).pipe(
        Stream.runForEach((record) => Queue.offer(records, record[4] ?? 0)),
        Effect.forkScoped,
      );
    // A tab of the user's own that no thread has taken is not shown to anyone.
    const stranger = yield* watch(unclaimed);
    yield* extension.sendBytes(picture(unclaimed));
    yield* extension.settle;
    expect(yield* Queue.size(records)).toBe(0);

    const viewer = yield* watch(tabId);
    expect(yield* extension.next).toEqual({ type: "stream", tabId, enabled: true });
    yield* extension.sendBytes(picture(tabId));
    expect(yield* extension.next).toEqual({ type: "frameAck", tabId });
    // The picture and the "live" status travel on separate queues, in either order.
    const seen = [
      yield* Queue.take(records),
      yield* Queue.take(records),
      yield* Queue.take(records),
    ];
    expect(seen.toSorted()).toEqual([
      SURFACE_MEDIA_RECORD_TYPE.config,
      SURFACE_MEDIA_RECORD_TYPE.image,
      SURFACE_MEDIA_RECORD_TYPE.status,
    ]);

    yield* Fiber.interrupt(viewer);
    expect(yield* extension.next).toEqual({ type: "stream", tabId, enabled: false });
    yield* Fiber.interrupt(stranger);
    yield* extension.settle;
  }).pipe(Effect.provide(layerDependencies)),
);

const layerAuth = EnvironmentAuth.layer.pipe(
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
);

it.effect.each([
  {
    session: "a preview operator without browser-host:serve",
    scopes: [AuthPreviewOperateScope],
    status: 403,
  },
  {
    session: "a browser host session that proved no key",
    scopes: [AuthBrowserHostServeScope],
    status: 401,
  },
  { session: "no credential", scopes: undefined, status: 401 },
])("refuses a browser host socket from $session", (testCase) =>
  Effect.gen(function* () {
    const { gateway } = yield* startGateway(yield* Effect.scope);
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const sessions = yield* SessionStore.SessionStore;
    const clock = yield* Clock.Clock;
    const settings = yield* ServerSettings.ServerSettingsService;
    // The socket opens with its own ticket only, so each session comes with one.
    let query = "";
    if (testCase.scopes !== undefined) {
      const { token } = yield* auth.issueSession({ scopes: testCase.scopes });
      const { ticket } = yield* auth.issueWebSocketTicket(yield* sessions.verify(token), {
        use: "browser-host",
      });
      query = `?wsTicket=${Redacted.value(ticket)}`;
    }
    const handler = yield* Effect.acquireRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(
          ExternalBrowserGateway.routeLayer.pipe(
            Layer.provide(Layer.succeed(ExternalBrowserGateway.ExternalBrowserGateway, gateway)),
            Layer.provide(NodeHttpPlatform.layer.pipe(Layer.provideMerge(NodeServices.layer))),
            Layer.provideMerge(
              Layer.mergeAll(
                Layer.succeed(EnvironmentAuth.EnvironmentAuth, auth),
                Layer.succeed(SessionStore.SessionStore, sessions),
                Layer.succeed(ServerSettings.ServerSettingsService, settings),
                LocalBrowserApp.layer.pipe(
                  Layer.provide(ProcessRunner.layer),
                  Layer.provide(NodeServices.layer),
                ),
                // The sessions were issued on the test clock, so the route reads the same one.
                Layer.succeed(Clock.Clock, clock),
              ),
            ),
          ),
          { disableLogger: true },
        ),
      ),
      ({ dispose }) => Effect.promise(dispose),
    );
    const response = yield* Effect.promise(() =>
      handler.handler(
        new Request(`http://t3.test${EXTERNAL_BROWSER_WS_ROUTE}${query}`, {
          headers: { upgrade: "websocket" },
        }),
      ),
    );
    expect(response.status).toBe(testCase.status);
    expect((yield* gateway.snapshot).hosts).toEqual([]);
  }).pipe(Effect.provide(layerAuth.pipe(Layer.provideMerge(layerDependencies)))),
);

it.effect("an extension newer than the environment is welcomed on the protocol both speak", () =>
  Effect.gen(function* () {
    const { gateway, broker } = yield* startGateway(yield* Effect.scope);
    const extension = yield* openSocket(gateway, "session-1");
    yield* extension.send({
      type: "hello",
      protocolVersion: EXTERNAL_BROWSER_PROTOCOL_VERSION + 1,
      clientId: "chrome-laptop",
      label: "Chrome on laptop",
      browserName: "Chrome",
      os: "mac",
      supportedOperations: ["open", "an-operation-from-the-future"],
    });
    expect(yield* extension.next).toMatchObject({
      type: "welcome",
      protocolVersion: EXTERNAL_BROWSER_PROTOCOL_VERSION,
    });
    const [host] = yield* broker.listExternalHosts(environmentId);
    expect(host).toBeDefined();
  }).pipe(Effect.provide(layerDependencies)),
);

it.effect("a browser cannot claim a built-in host's id or another session's browser", () =>
  Effect.gen(function* () {
    const { gateway, broker } = yield* startGateway(yield* Effect.scope);
    const owner = yield* connectExtension(gateway, "chrome-laptop", "session-owner");
    yield* gateway.bindThread({ threadId, clientId: owner.clientId });

    const posing = yield* connectExtension(
      gateway,
      SERVER_BROWSER_AUTOMATION_CLIENT_ID,
      "session-posing",
    );
    const intruder = yield* connectExtension(gateway, "chrome-laptop", "session-intruder");
    yield* owner.settle;

    // Each is its own host: the built-in one is not replaced, and the owner keeps its socket
    // and the thread bound to it.
    expect(posing.clientId).not.toBe(SERVER_BROWSER_AUTOMATION_CLIENT_ID);
    expect(new Set([owner.clientId, posing.clientId, intruder.clientId]).size).toBe(3);
    expect((yield* gateway.snapshot).hosts).toHaveLength(3);
    expect(yield* broker.getThreadBinding(threadId)).toBe(owner.clientId);
  }).pipe(Effect.provide(layerDependencies)),
);

it.effect(
  "a thread stays bound to its browser, which stays listed offline, across restarts until its session ends",
  () =>
    Effect.gen(function* () {
      const first = yield* Scope.make();
      const { gateway } = yield* startGateway(first);
      const { clientId } = yield* connectExtension(gateway).pipe(Scope.provide(first));
      yield* gateway.bindThread({ threadId, clientId });
      yield* Scope.close(first, Exit.void);

      // The browser is offline after the restart, yet the thread must not fall back to built-in,
      // and the browser is still known as paired rather than never seen.
      const restarted = yield* startGateway(yield* Effect.scope);
      expect(yield* restarted.broker.getThreadBinding(threadId)).toBe(clientId);
      expect(yield* restarted.gateway.snapshot).toMatchObject({
        hosts: [],
        offlineHosts: [
          {
            clientId,
            sessionId: "session-1",
            label: "Chrome on laptop",
            instanceId: "chrome-laptop",
            productName: "Chrome",
          },
        ],
      });
      // Another session ending changes nothing; the browser's own takes its bindings with it.
      yield* restarted.gateway.forgetEndedSessions(Effect.succeed(["session-1"]));
      expect(yield* restarted.broker.getThreadBinding(threadId)).toBe(clientId);
      // One that pairs while the sessions are being listed is not among them, and is not gone.
      yield* restarted.gateway.forgetEndedSessions(
        Effect.gen(function* () {
          const late = yield* Scope.make();
          const { clientId: lateId } = yield* connectExtension(
            restarted.gateway,
            "chrome-laptop",
            "session-late",
          ).pipe(Scope.provide(late));
          yield* restarted.gateway.bindThread({ threadId: lateThreadId, clientId: lateId });
          yield* Scope.close(late, Exit.void);
          return ["session-other"];
        }),
      );
      expect((yield* restarted.gateway.snapshot).offlineHosts).toMatchObject([
        { sessionId: "session-late" },
      ]);
      expect(yield* restarted.broker.getThreadBinding(lateThreadId)).not.toBeNull();
      expect(yield* restarted.broker.getThreadBinding(threadId)).toBeNull();
      yield* restarted.gateway.forgetEndedSessions(Effect.succeed(["session-other"]));
      expect(yield* restarted.broker.getThreadBinding(threadId)).toBeNull();
      expect((yield* restarted.gateway.snapshot).offlineHosts).toEqual([]);

      yield* restarted.gateway.bindThread({ threadId, clientId: null });
      yield* restarted.gateway.clearThread(threadId);

      const again = yield* startGateway(yield* Effect.scope);
      expect(yield* again.broker.getThreadBinding(threadId)).toBeNull();
      expect((yield* again.gateway.snapshot).offlineHosts).toEqual([]);
    }).pipe(Effect.provide(layerDependencies)),
);

it.effect("turning the user's browsers off closes their sockets and keeps their pairing", () =>
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const { gateway, broker } = yield* startGateway(yield* Effect.scope);
    const extension = yield* connectExtension(gateway);
    const { clientId } = extension;
    yield* gateway.bindThread({ threadId, clientId });

    yield* settings.updateSettings({ externalBrowsersEnabled: false });
    expect(yield* Queue.take(extension.closed)).toBe(1001);
    yield* TestClock.adjust("1 second");
    yield* Fiber.join(extension.served);
    expect(yield* gateway.snapshot).toEqual({ hosts: [], offlineHosts: [], threadBindings: [] });
    expect(yield* broker.listExternalHosts(environmentId)).toEqual([]);

    // One that dials anyway is closed as well, and nothing new can be bound to a browser.
    const again = yield* openSocket(gateway, "session-1");
    expect(yield* Queue.take(again.closed)).toBe(1001);
    const refused = yield* gateway
      .bindThread({ threadId: lateThreadId, clientId })
      .pipe(Effect.flip);
    expect(refused._tag).toBe("ExternalBrowsersDisabledError");
    yield* gateway.bindThread({ threadId: lateThreadId, clientId: null });

    yield* settings.updateSettings({ externalBrowsersEnabled: true });
    expect((yield* gateway.snapshot).threadBindings).toEqual([{ threadId, clientId }]);
    expect((yield* connectExtension(gateway)).clientId).toBe(clientId);
  }).pipe(Effect.provide(layerDependencies)),
);

it.effect("the user's decision on a new origin reaches the browser that asked", () =>
  Effect.gen(function* () {
    const { gateway } = yield* startGateway(yield* Effect.scope);
    const extension = yield* connectExtension(gateway);
    const approval = {
      approvalId: "approval-1",
      threadId,
      tabId,
      origin: "https://github.com",
      url: "https://github.com/login",
      requestedAt: "2026-12-08T00:00:00.000Z",
    };
    yield* extension.send({ type: "state", tabs: [], pendingApprovals: [approval] });
    yield* extension.settle;

    expect((yield* gateway.snapshot).hosts[0]?.pendingApprovals).toEqual([
      { ...approval, clientId: extension.clientId },
    ]);

    yield* gateway.resolveOriginApproval({
      clientId: extension.clientId,
      approvalId: "approval-1",
      decision: "deny",
    });
    expect(yield* extension.next).toEqual({
      type: "originDecision",
      approvalId: "approval-1",
      decision: "deny",
    });
  }).pipe(Effect.provide(layerDependencies)),
);
