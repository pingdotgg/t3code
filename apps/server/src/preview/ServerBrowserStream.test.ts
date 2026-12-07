import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthPreviewOperateScope,
  AuthSessionId,
  EnvironmentId,
  PREVIEW_STREAM_HOST_SETUP_CLOSE_CODE,
  PreviewStreamHostSetup,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse, HttpRouter, HttpServer } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as CliTokenManager from "../cloud/CliTokenManager.ts";
import * as CloudLink from "../cloud/CloudLink.ts";
import * as ConnectReachability from "../cloud/ConnectReachability.ts";
import * as EnvironmentKeys from "../cloud/environmentKeys.ts";
import * as ManagedEndpointRuntime from "../cloud/ManagedEndpointRuntime.ts";
import {
  CLOUD_LINKED_USER_ID,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_URL_SECRET,
} from "../cloud/config.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as AgentAwarenessRelay from "../relay/AgentAwarenessRelay.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PreviewBrowserHost from "./PreviewBrowserHost.ts";
import * as ServerBrowser from "./ServerBrowser.ts";
import { routeLayer } from "./ServerBrowserStream.ts";

const platformLayer = NodeHttpPlatform.layer.pipe(Layer.provideMerge(NodeServices.layer));

const makeAuth = (
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  error?: EnvironmentAuth.ServerAuthCredentialError,
  awaitInvalidation: SessionStore.SessionStore["Service"]["awaitInvalidation"] = () => Effect.never,
) => {
  const requests: string[] = [];
  const layer = Layer.mock(EnvironmentAuth.EnvironmentAuth, {
    authenticateWebSocketUpgrade: (request) => {
      requests.push(request.url);
      return error
        ? Effect.fail(error)
        : Effect.succeed({
            sessionId: AuthSessionId.make("stream-test"),
            subject: "stream-test",
            method: "bearer-access-token",
            scopes,
          });
    },
  });
  return {
    layer: Layer.merge(
      layer,
      Layer.mock(SessionStore.SessionStore, {
        cookieName: "test",
        legacyCookieName: undefined,
        awaitInvalidation,
      }),
    ),
    requests,
  };
};

const mutations = [
  { type: "resize", width: 390, height: 844 },
  { type: "mouse", action: "down", x: 10, y: 10, button: "left", buttons: 1 },
  { type: "key", action: "down", key: "Enter" },
  { type: "text", text: "reader must not type" },
  { type: "wheel", deltaY: 100 },
  { type: "navigate", url: "https://example.com" },
  { type: "history", delta: -1 },
  { type: "reload" },
  { type: "stopLoading" },
  { type: "probe", x: 10, y: 10 },
  { type: "takeControl" },
  { type: "releaseControl" },
  { type: "dialog", accept: true },
  { type: "viewport", setting: { _tag: "fill" } },
];

it.effect.each([
  { hasOperateScope: false, interactive: true },
  { hasOperateScope: true, interactive: true },
  { hasOperateScope: true, interactive: false },
])("streams frames and acks while gating page mutations (%s)", ({ hasOperateScope, interactive }) =>
  Effect.gen(function* () {
    const canOperate = hasOperateScope && interactive;
    const scopes = hasOperateScope
      ? [AuthOrchestrationReadScope, AuthPreviewOperateScope]
      : [AuthOrchestrationReadScope];
    const auth = makeAuth(scopes);
    const inputs: unknown[] = [];
    const attachments: Parameters<ServerBrowser.ServerBrowser["Service"]["attachViewer"]>[0][] = [];
    const delivered = Promise.withResolvers<void>();
    const frame = new Uint8Array([255, 216, 255, 217]);
    const output = yield* Queue.make<ServerBrowser.ServerBrowserViewerOutput>();
    yield* Queue.offer(output, { _tag: "viewport", width: 1280, height: 800 });
    yield* Queue.offerAll(output, [
      { _tag: "frame", data: frame, ack: Effect.void },
      { _tag: "frame", data: frame, ack: Effect.void },
    ]);
    const browser = ServerBrowser.ServerBrowser.of({
      clearProfile: () => Effect.void,
      profileReporter: Effect.succeed(() => Effect.void),
      openDownload: () => Effect.succeedNone,
      answerFileChooser: () => Effect.succeed(false),
      attachViewer: (input) =>
        Effect.sync(() => {
          attachments.push(input);
          return {
            output,
            setPaused: () => Effect.void,
            input: (message) =>
              Effect.sync(() => {
                if (inputs.push(message) > mutations.length) delivered.resolve();
              }),
          };
        }),
    });
    const services = yield* Layer.build(
      HttpRouter.serve(
        routeLayer.pipe(
          Layer.provide(Layer.succeed(ServerBrowser.ServerBrowser, browser)),
          Layer.provide(platformLayer),
        ),
        { disableListenLog: true },
      ).pipe(Layer.provideMerge(NodeHttpServer.layerTest), Layer.provide(auth.layer)),
    );
    const server = Context.get(services, HttpServer.HttpServer);
    const origin = HttpServer.formatAddress(server.address).replace(/^http/, "ws");
    const resource = `/api/preview-stream/ws?threadId=thread&tabId=tab&wsTicket=one-use-ticket${interactive ? "" : "&interactive=false"}`;
    const received = Promise.withResolvers<void>();
    const socket = yield* Effect.acquireRelease(
      Effect.sync(() => new WebSocket(`${origin}${resource}`)),
      (socket) => Effect.sync(() => socket.close()),
    );
    socket.binaryType = "arraybuffer";
    const viewports: unknown[] = [];
    const frames: Uint8Array[] = [];
    socket.addEventListener("error", () => received.reject(new Error("stream failed")));
    socket.addEventListener("message", (event) => {
      if (typeof event.data === "string") {
        viewports.push(JSON.parse(event.data));
        return;
      }
      const data = new Uint8Array(event.data as ArrayBuffer);
      // The empty message ahead of the first frame times the link; viewers only ack it.
      if (data.byteLength === 0) return socket.send(JSON.stringify({ type: "ack" }));
      frames.push(data);
      if (frames.length === 2) return received.resolve();
      for (const message of mutations) socket.send(JSON.stringify(message));
      socket.send("malformed input");
      socket.send(JSON.stringify({ type: "ack" }));
    });
    // The second frame waits for the ack that follows every mutation: a barrier without sleeps.
    yield* Effect.promise(() => received.promise);
    // Input is forked, so a viewer allowed to operate also waits for the last of it.
    if (canOperate) yield* Effect.promise(() => delivered.promise);
    expect(frames).toEqual([frame, frame]);
    expect(viewports).toEqual([{ type: "viewport", width: 1280, height: 800 }]);
    expect(inputs).toEqual(canOperate ? [...mutations, null] : []);
    expect(attachments).toEqual([
      {
        threadId: "thread",
        tabId: "tab",
        maxWidth: 1280,
        maxHeight: 800,
        quality: 70,
        canOperate,
      },
    ]);
    expect(auth.requests).toEqual([resource]);
  }),
);

it.effect("sends replies ahead of stale frames and only the newest frame after an ack", () =>
  Effect.gen(function* () {
    const output = yield* Queue.make<ServerBrowser.ServerBrowserViewerOutput>();
    const released: number[] = [];
    const invalidated = yield* Deferred.make<void>();
    const frame = (id: number): ServerBrowser.ServerBrowserViewerOutput => ({
      _tag: "frame",
      data: new Uint8Array([id]),
      ack: Effect.sync(() => {
        released.push(id);
        onRelease();
      }),
    });
    // Chromium acks are forked, so they can land after the viewer has the next message.
    let onRelease = () => {};
    const releasedCount = (count: number) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            onRelease = () => {
              if (released.length >= count) resolve();
            };
            onRelease();
          }),
      );
    const browser = ServerBrowser.ServerBrowser.of({
      clearProfile: () => Effect.void,
      profileReporter: Effect.succeed(() => Effect.void),
      openDownload: () => Effect.succeedNone,
      answerFileChooser: () => Effect.succeed(false),
      attachViewer: () =>
        Effect.succeed({ output, setPaused: () => Effect.void, input: () => Effect.void }),
    });
    const services = yield* Layer.build(
      HttpRouter.serve(
        routeLayer.pipe(
          Layer.provide(Layer.succeed(ServerBrowser.ServerBrowser, browser)),
          Layer.provide(platformLayer),
        ),
        { disableListenLog: true },
      ).pipe(
        Layer.provideMerge(NodeHttpServer.layerTest),
        Layer.provide(
          makeAuth([AuthOrchestrationReadScope], undefined, () => Deferred.await(invalidated))
            .layer,
        ),
      ),
    );
    const server = Context.get(services, HttpServer.HttpServer);
    const origin = HttpServer.formatAddress(server.address).replace(/^http/, "ws");
    const received: Array<number | string> = [];
    let next = Promise.withResolvers<void>();
    const socket = yield* Effect.acquireRelease(
      Effect.sync(
        () =>
          new WebSocket(
            `${origin}/api/preview-stream/ws?threadId=thread&tabId=tab&wsTicket=one-use-ticket`,
          ),
      ),
      (socket) => Effect.sync(() => socket.close()),
    );
    socket.binaryType = "arraybuffer";
    socket.addEventListener("message", (event) => {
      if (typeof event.data !== "string" && (event.data as ArrayBuffer).byteLength === 0) return;
      received.push(
        typeof event.data === "string"
          ? JSON.parse(event.data).type
          : new Uint8Array(event.data as ArrayBuffer)[0]!,
      );
      next.resolve();
    });

    yield* Queue.offer(output, frame(1));
    yield* Effect.promise(() => next.promise);
    next = Promise.withResolvers();
    yield* Queue.offerAll(output, [
      frame(2),
      frame(3),
      frame(4),
      { _tag: "probe", x: 0, y: 0, editable: false },
    ]);
    yield* Effect.promise(() => next.promise);
    expect(received).toEqual([1, "probe"]);
    yield* releasedCount(2);
    expect(released).toEqual([2, 3]);

    // The first ack answers the empty message sent ahead of frame 1 and gives the link's
    // latency; the second answers frame 1, and only then is Chromium released for it.
    const ackProbeAndFrame = () => {
      socket.send(JSON.stringify({ type: "ack" }));
      socket.send(JSON.stringify({ type: "ack" }));
    };
    next = Promise.withResolvers();
    ackProbeAndFrame();
    yield* Effect.promise(() => next.promise);
    expect(received).toEqual([1, "probe", 4]);
    yield* releasedCount(3);
    expect(released).toEqual([2, 3, 1]);

    // Two frames in a row came back as fast as the empty message ahead of them, so the
    // link takes up to six frames unacked and Chromium is released as each is sent. The
    // frame waiting behind them is replaced by a newer one, never sent after it.
    ackProbeAndFrame();
    yield* releasedCount(4);
    const receivedCount = (count: number) =>
      Effect.promise(async () => {
        while (received.length < count) {
          next = Promise.withResolvers();
          await next.promise;
        }
      });
    yield* Queue.offerAll(output, [
      ...[5, 6, 7, 8, 9, 10, 11, 12].map(frame),
      { _tag: "probe", x: 0, y: 0, editable: false },
    ]);
    yield* receivedCount(10);
    expect(received).toEqual([1, "probe", 4, 5, 6, 7, 8, 9, 10, "probe"]);
    yield* releasedCount(11);
    expect(released).toEqual([2, 3, 1, 4, 5, 6, 7, 8, 9, 10, 11]);
    ackProbeAndFrame();
    yield* receivedCount(11);
    expect(received).toEqual([1, "probe", 4, 5, 6, 7, 8, 9, 10, "probe", 12]);

    const closed = new Promise<void>((resolve) =>
      socket.addEventListener("close", () => resolve(), { once: true }),
    );
    yield* Deferred.succeed(invalidated, undefined);
    yield* Effect.promise(() => closed);
  }),
);

it.effect.each([
  { scopes: [], error: undefined, status: 403 },
  { scopes: [], error: new EnvironmentAuth.ServerAuthMissingCredentialError({}), status: 401 },
])("rejects unauthorized stream connections before attaching a viewer (%s)", (testCase) =>
  Effect.gen(function* () {
    const auth = makeAuth(testCase.scopes, testCase.error);
    let attachments = 0;
    const browser = ServerBrowser.ServerBrowser.of({
      clearProfile: () => Effect.void,
      profileReporter: Effect.succeed(() => Effect.void),
      openDownload: () => Effect.succeedNone,
      answerFileChooser: () => Effect.succeed(false),
      attachViewer: () => {
        attachments++;
        return Effect.die("unauthorized viewer must not attach");
      },
    });
    const handler = yield* Effect.acquireRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(
          routeLayer.pipe(
            Layer.provide(Layer.succeed(ServerBrowser.ServerBrowser, browser)),
            Layer.provide(platformLayer),
            Layer.provideMerge(auth.layer),
          ),
          { disableLogger: true },
        ),
      ),
      ({ dispose }) => Effect.promise(dispose),
    );
    const response = yield* Effect.promise(() =>
      handler.handler(
        new Request("http://t3.test/api/preview-stream/ws?threadId=thread&tabId=tab", {
          headers: { upgrade: "websocket" },
        }),
      ),
    );
    expect(response.status).toBe(testCase.status);
    expect(attachments).toBe(0);
  }),
);

it.effect("serves a tab's download only to an authorized session", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = `${yield* fs.makeTempDirectoryScoped({ prefix: "t3-download-" })}/file`;
    yield* fs.writeFileString(path, "report contents");
    const requests: Array<unknown> = [];
    const browser = ServerBrowser.ServerBrowser.of({
      clearProfile: () => Effect.void,
      profileReporter: Effect.succeed(() => Effect.void),
      openDownload: (input) =>
        Effect.sync(() => {
          requests.push(input);
          return input.downloadId === "download-1"
            ? Option.some({ path, fileName: "Q3 report.csv" })
            : Option.none();
        }),
      answerFileChooser: () => Effect.succeed(false),
      attachViewer: () => Effect.die("unused"),
    });
    const serve = (scopes: ReadonlyArray<AuthEnvironmentScope>, url: string) =>
      Effect.gen(function* () {
        const handler = yield* Effect.acquireRelease(
          Effect.sync(() =>
            HttpRouter.toWebHandler(
              routeLayer.pipe(
                Layer.provide(Layer.succeed(ServerBrowser.ServerBrowser, browser)),
                Layer.provide(platformLayer),
                Layer.provideMerge(makeAuth(scopes, undefined).layer),
              ),
              { disableLogger: true },
            ),
          ),
          ({ dispose }) => Effect.promise(dispose),
        );
        return yield* Effect.promise(() => handler.handler(new Request(url)));
      });
    const base = "http://t3.test/api/preview-stream/download?threadId=thread&tabId=tab";
    const denied = yield* serve([], `${base}&id=download-1`);
    expect(denied.status).toBe(403);
    expect(requests).toEqual([]);
    const response = yield* serve([AuthOrchestrationReadScope], `${base}&id=download-1`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-disposition")).toBe(
      'attachment; filename="Q3 report.csv"',
    );
    expect(yield* Effect.promise(() => response.text())).toBe("report contents");
    const missing = yield* serve([AuthOrchestrationReadScope], `${base}&id=other`);
    expect(missing.status).toBe(404);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("passes uploaded files to the page's open picker and needs operate scope", () =>
  Effect.gen(function* () {
    const answers: Array<{
      chooserId: string;
      files: Array<{ name: string; mimeType: string; text: string }>;
    }> = [];
    const browser = ServerBrowser.ServerBrowser.of({
      clearProfile: () => Effect.void,
      profileReporter: Effect.succeed(() => Effect.void),
      openDownload: () => Effect.succeedNone,
      answerFileChooser: (input) =>
        Effect.sync(() => {
          answers.push({
            chooserId: input.chooserId,
            files: input.files.map((file) => ({
              name: file.name,
              mimeType: file.mimeType,
              text: file.buffer.toString(),
            })),
          });
          return input.chooserId === "chooser-1";
        }),
      attachViewer: () => Effect.die("unused"),
    });
    const upload = (
      scopes: ReadonlyArray<AuthEnvironmentScope>,
      chooser: string,
      files: ReadonlyArray<File> = [new File(["hello"], "notes.txt", { type: "text/plain" })],
    ) =>
      Effect.gen(function* () {
        const handler = yield* Effect.acquireRelease(
          Effect.sync(() =>
            HttpRouter.toWebHandler(
              routeLayer.pipe(
                Layer.provide(Layer.succeed(ServerBrowser.ServerBrowser, browser)),
                Layer.provide(platformLayer),
                Layer.provideMerge(makeAuth(scopes, undefined).layer),
              ),
              { disableLogger: true },
            ),
          ),
          ({ dispose }) => Effect.promise(dispose),
        );
        const body = new FormData();
        for (const file of files) body.append("file", file);
        return yield* Effect.promise(() =>
          handler.handler(
            new Request(
              `http://t3.test/api/preview-stream/upload?threadId=thread&tabId=tab&chooser=${chooser}`,
              { method: "POST", body },
            ),
          ),
        );
      });
    expect((yield* upload([AuthOrchestrationReadScope], "chooser-1")).status).toBe(403);
    expect(answers).toEqual([]);
    expect((yield* upload([AuthOrchestrationOperateScope], "chooser-1")).status).toBe(403);
    expect((yield* upload([AuthPreviewOperateScope], "chooser-1")).status).toBe(204);
    expect(
      (yield* upload([AuthPreviewOperateScope], "chooser-1", [
        new File(['{"ok":true}'], "config.json", { type: "application/json" }),
      ])).status,
    ).toBe(204);
    expect(answers).toEqual([
      {
        chooserId: "chooser-1",
        files: [{ name: "notes.txt", mimeType: "text/plain", text: "hello" }],
      },
      {
        chooserId: "chooser-1",
        files: [{ name: "config.json", mimeType: "application/json", text: '{"ok":true}' }],
      },
    ]);
    expect((yield* upload([AuthPreviewOperateScope], "stale")).status).toBe(409);
  }),
);

const decodeHostSetup = Schema.decodeUnknownEffect(Schema.fromJsonString(PreviewStreamHostSetup));

it.effect.each([
  {
    error: new PreviewBrowserHost.PreviewBrowserSandboxError({
      setupCommand: "sudo t3 browser setup",
    }),
    need: "sandbox",
  },
  {
    error: new PreviewBrowserHost.PreviewBrowserLibrariesError({
      setupCommand: "sudo t3 browser setup",
      libraries: ["libnss3.so"],
    }),
    need: "libraries",
  },
  {
    error: new PreviewBrowserHost.PreviewBrowserLibrariesError({
      setupCommand:
        "sudo /home/a-long-username/.local/share/t3code/bin/t3 browser setup --base-dir /home/a-long-username/.t3",
      libraries: ["libnss3.so"],
    }),
    need: "libraries",
    command: "sudo npx t3 browser setup",
  },
])("tells viewers the command that sets up the host ($need)", ({ error, need, command }) =>
  Effect.gen(function* () {
    const browser = ServerBrowser.ServerBrowser.of({
      clearProfile: () => Effect.void,
      profileReporter: Effect.succeed(() => Effect.void),
      openDownload: () => Effect.succeedNone,
      answerFileChooser: () => Effect.succeed(false),
      attachViewer: () => Effect.fail(new ServerBrowser.ServerBrowserLaunchError({ cause: error })),
    });
    const services = yield* Layer.build(
      HttpRouter.serve(
        routeLayer.pipe(
          Layer.provide(Layer.succeed(ServerBrowser.ServerBrowser, browser)),
          Layer.provide(platformLayer),
        ),
        { disableListenLog: true },
      ).pipe(
        Layer.provideMerge(NodeHttpServer.layerTest),
        Layer.provide(makeAuth([AuthOrchestrationReadScope]).layer),
      ),
    );
    const server = Context.get(services, HttpServer.HttpServer);
    const origin = HttpServer.formatAddress(server.address).replace(/^http/, "ws");
    const closed = Promise.withResolvers<{ code: number; reason: string }>();
    const messages: string[] = [];
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const socket = new WebSocket(
          `${origin}/api/preview-stream/ws?threadId=thread&tabId=tab&wsTicket=one-use-ticket`,
        );
        socket.addEventListener("message", (event) => messages.push(String(event.data)));
        socket.addEventListener("close", (event) =>
          closed.resolve({ code: event.code, reason: event.reason }),
        );
        return socket;
      }),
      (socket) => Effect.sync(() => socket.close()),
    );
    const { code, reason } = yield* Effect.promise(() => closed.promise);
    expect(code).toBe(PREVIEW_STREAM_HOST_SETUP_CLOSE_CODE);
    expect(yield* decodeHostSetup(reason)).toEqual({
      need,
      command: command ?? "sudo t3 browser setup",
    });
    expect(messages.map((message) => JSON.parse(message))).toEqual([
      { type: "hostSetup", need, command: error.setupCommand },
    ]);
  }),
);

it.effect.each(["relay-revoke", "cli-out-of-band-disconnect"] as const)(
  "terminates a stream-only cloud-connect preview WebSocket immediately on %s without any RPC socket",
  (mode) =>
    Effect.gen(function* () {
      const linkStateLock = yield* Semaphore.make(1);
      const output = yield* Queue.make<ServerBrowser.ServerBrowserViewerOutput>();
      yield* Queue.offer(output, { _tag: "viewport", width: 1280, height: 800 });
      const browser = ServerBrowser.ServerBrowser.of({
        clearProfile: () => Effect.void,
        profileReporter: Effect.succeed(() => Effect.void),
        openDownload: () => Effect.succeedNone,
        answerFileChooser: () => Effect.succeed(false),
        attachViewer: () =>
          Effect.succeed({ output, setPaused: () => Effect.void, input: () => Effect.void }),
      });

      const baseStorage = Layer.mergeAll(
        SqlitePersistence.layerMemory,
        ServerSecretStore.layer,
        ServerEnvironment.layerIdentity,
        ManagedPolicy.layerTest(),
        ServerSettings.ServerSettingsService.layerTest(),
      ).pipe(
        Layer.provideMerge(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-stream-revoke-test-" }),
        ),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );

      const authLayer = EnvironmentAuth.layer.pipe(Layer.provideMerge(baseStorage));

      const cloudLinkLayer = CloudLink.layer.pipe(
        Layer.provide(EnvironmentKeys.layer),
        Layer.provide(
          Layer.mock(ConnectReachability.ConnectReachability)({ latest: Effect.succeedNone }),
        ),
        Layer.provide(Layer.mock(AgentAwarenessRelay.AgentAwarenessRelay)({})),
        Layer.provide(Layer.mock(CliTokenManager.CloudCliTokenManager)({})),
        Layer.provide(
          Layer.mock(ServerEnvironment.ServerEnvironment)({
            getEnvironmentId: Effect.succeed(EnvironmentId.make("env_stream")),
          }),
        ),
        Layer.provide(
          Layer.mock(ManagedEndpointRuntime.CloudManagedEndpointRuntime)({
            applyConfig: () => Effect.succeed({ status: "disabled" as const }),
            recoveryRequests: Stream.empty,
            requestRecovery: () => Effect.void,
            restartConnector: () => Effect.succeed(false),
            tunnelConnected: Stream.empty,
            inspectConnector: Effect.succeed(null),
            readinessChanged: Stream.empty,
            withLinkStateLock: linkStateLock.withPermits(1),
          }),
        ),
        Layer.provide(
          Layer.mock(HttpServer.HttpServer)({
            address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 3773),
          }),
        ),
        Layer.provide(
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  Response.json(
                    {
                      _tag: "RelayAuthInvalidError",
                      code: "auth_invalid",
                      reason: "invalid_bearer",
                      traceId: "trace-stream-revoked",
                    },
                    { status: 401 },
                  ),
                ),
              ),
            ),
          ),
        ),
        Layer.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({ env: { T3CODE_RELAY_URL: "https://relay.example.test" } }),
          ),
        ),
      );

      const httpLayer = HttpRouter.serve(
        routeLayer.pipe(
          Layer.provide(Layer.succeed(ServerBrowser.ServerBrowser, browser)),
          Layer.provide(NodeHttpPlatform.layer),
        ),
        { disableListenLog: true },
      ).pipe(Layer.provideMerge(NodeHttpServer.layerTest));

      const services = yield* Layer.build(
        cloudLinkLayer.pipe(Layer.provideMerge(httpLayer), Layer.provideMerge(authLayer)),
      );

      const server = Context.get(services, HttpServer.HttpServer);
      const sessions = Context.get(services, SessionStore.SessionStore);
      const secrets = Context.get(services, ServerSecretStore.ServerSecretStore);
      const cloudLink = Context.get(services, CloudLink.CloudLink);
      const sql = Context.get(services, SqlClient.SqlClient);

      const encode = (value: string) => new TextEncoder().encode(value);
      yield* secrets.set(RELAY_URL_SECRET, encode("https://relay.example.test"));
      yield* secrets.set(CLOUD_LINKED_USER_ID, encode("user-1"));
      yield* secrets.set(RELAY_ENVIRONMENT_CREDENTIAL_SECRET, encode("env-cred-1"));

      // Issue a cloud-connect session and open ONLY a preview stream (no RPC WebSocket, no markConnected).
      const cloudSession = yield* sessions.issue({
        subject: EnvironmentAuth.CLOUD_CONNECT_SUBJECT,
        method: "dpop-access-token",
        scopes: [AuthOrchestrationReadScope],
        proofKeyThumbprint: "stream-only-device-jkt",
        ttl: Duration.hours(1),
      });
      const mediaTicket = yield* sessions.issueWebSocketToken(cloudSession.sessionId, {
        audience: "media",
      });

      const origin = HttpServer.formatAddress(server.address).replace(/^http/, "ws");
      const receivedViewport = Promise.withResolvers<void>();
      const closed = Promise.withResolvers<void>();
      const socket = yield* Effect.acquireRelease(
        Effect.sync(
          () =>
            new WebSocket(
              `${origin}/api/preview-stream/ws?threadId=thread&tabId=tab&wsTicket=${encodeURIComponent(mediaTicket.token)}`,
            ),
        ),
        (ws) => Effect.sync(() => ws.close()),
      );
      socket.addEventListener("message", () => receivedViewport.resolve(), { once: true });
      socket.addEventListener("close", () => closed.resolve(), { once: true });
      yield* Effect.promise(() => receivedViewport.promise);

      if (mode === "relay-revoke") {
        expect(yield* cloudLink.checkLinkStatus()).toEqual({ status: "revoked" });
      } else {
        // Simulate CLI disconnectCloud revoking SQLite and removing link secrets out-of-band.
        const revokedAtIso = DateTime.formatIso(yield* DateTime.now);
        yield* sql`
          UPDATE auth_sessions
          SET revoked_at = ${revokedAtIso}
          WHERE session_id = ${cloudSession.sessionId}
        `;
        yield* secrets.remove(CLOUD_LINKED_USER_ID);
        yield* secrets.remove(RELAY_ENVIRONMENT_CREDENTIAL_SECRET);
        expect(yield* cloudLink.checkLinkStatus()).toEqual({ status: "not_linked" });
      }

      yield* Effect.promise(() => closed.promise);
    }),
);

it.effect("pauses and resumes frame streaming over the wire for read-only viewers", () =>
  Effect.gen(function* () {
    const output = yield* Queue.make<ServerBrowser.ServerBrowserViewerOutput>();
    const attachments: Parameters<ServerBrowser.ServerBrowser["Service"]["attachViewer"]>[0][] = [];
    const pausedCalls: boolean[] = [];
    const pauseEvents = yield* Queue.unbounded<boolean>();
    const ackedFrames = yield* Queue.unbounded<number>();
    const frame = (id: number): ServerBrowser.ServerBrowserViewerOutput => ({
      _tag: "frame",
      data: new Uint8Array([id]),
      ack: Queue.offer(ackedFrames, id).pipe(Effect.asVoid),
    });
    const browser = ServerBrowser.ServerBrowser.of({
      clearProfile: () => Effect.void,
      profileReporter: Effect.succeed(() => Effect.void),
      openDownload: () => Effect.succeedNone,
      answerFileChooser: () => Effect.succeed(false),
      attachViewer: (input) =>
        Effect.sync(() => {
          attachments.push(input);
          return {
            output,
            setPaused: (paused) =>
              Effect.sync(() => {
                pausedCalls.push(paused);
              }).pipe(Effect.andThen(Queue.offer(pauseEvents, paused)), Effect.asVoid),
            input: () => Effect.die("read-only viewer must not forward page input"),
          };
        }),
    });
    const services = yield* Layer.build(
      HttpRouter.serve(
        routeLayer.pipe(
          Layer.provide(Layer.succeed(ServerBrowser.ServerBrowser, browser)),
          Layer.provide(platformLayer),
        ),
        { disableListenLog: true },
      ).pipe(
        Layer.provideMerge(NodeHttpServer.layerTest),
        Layer.provide(makeAuth([AuthOrchestrationReadScope]).layer),
      ),
    );
    const server = Context.get(services, HttpServer.HttpServer);
    const origin = HttpServer.formatAddress(server.address).replace(/^http/, "ws");
    const receivedFrames: number[] = [];
    const receivedControl: string[] = [];
    let nextMessage = Promise.withResolvers<void>();
    const socket = yield* Effect.acquireRelease(
      Effect.sync(
        () =>
          new WebSocket(
            `${origin}/api/preview-stream/ws?threadId=thread&tabId=tab&paused=true&wsTicket=one-use-ticket`,
          ),
      ),
      (socket) => Effect.sync(() => socket.close()),
    );
    socket.binaryType = "arraybuffer";
    const opened = Promise.withResolvers<void>();
    socket.addEventListener("open", () => opened.resolve(), { once: true });
    socket.addEventListener("message", (event) => {
      if (typeof event.data === "string") {
        receivedControl.push(JSON.parse(event.data).type);
        nextMessage.resolve();
        return;
      }
      const data = new Uint8Array(event.data as ArrayBuffer);
      socket.send(JSON.stringify({ type: "ack" }));
      if (data.byteLength > 0) {
        receivedFrames.push(data[0]!);
        nextMessage.resolve();
      }
    });

    yield* Effect.promise(() => opened.promise);
    expect(attachments).toEqual([
      {
        threadId: "thread",
        tabId: "tab",
        maxWidth: 1280,
        maxHeight: 800,
        quality: 70,
        canOperate: false,
        paused: true,
      },
    ]);

    // Frames offered while paused are acked and never written to the WebSocket.
    yield* Queue.offerAll(output, [frame(1), { _tag: "probe", x: 1, y: 2, editable: false }]);
    yield* Effect.promise(() => nextMessage.promise);
    expect(yield* Queue.take(ackedFrames)).toBe(1);
    expect(receivedFrames).toEqual([]);
    expect(receivedControl).toEqual(["probe"]);

    // Resuming delivers frames again, even without operate scope.
    socket.send(JSON.stringify({ type: "resume" }));
    expect(yield* Queue.take(pauseEvents)).toBe(false);
    nextMessage = Promise.withResolvers();
    yield* Queue.offer(output, frame(2));
    yield* Effect.promise(() => nextMessage.promise);
    expect(yield* Queue.take(ackedFrames)).toBe(2);
    expect(receivedFrames).toEqual([2]);

    // Pausing again suppresses subsequent frames on the wire.
    socket.send(JSON.stringify({ type: "pause" }));
    expect(yield* Queue.take(pauseEvents)).toBe(true);
    nextMessage = Promise.withResolvers();
    yield* Queue.offerAll(output, [frame(3), { _tag: "probe", x: 3, y: 4, editable: true }]);
    yield* Effect.promise(() => nextMessage.promise);
    expect(yield* Queue.take(ackedFrames)).toBe(3);
    expect(receivedFrames).toEqual([2]);
    expect(pausedCalls).toEqual([false, true]);
  }),
);
