import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthPreviewOperateScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import {
  PREVIEW_STREAM_HOST_SETUP_CLOSE_CODE,
  PreviewStreamHostSetup,
} from "@t3tools/contracts/preview";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as PreviewBrowserHost from "./PreviewBrowserHost.ts";
import * as ServerBrowser from "./ServerBrowser.ts";
import { routeLayer } from "./ServerBrowserStream.ts";
import { SessionControl } from "./SessionControl.ts";

const platformLayer = NodeHttpPlatform.layer.pipe(Layer.provideMerge(NodeServices.layer));

const makeRealAuthLayer = () => {
  const layerNode = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const layerConfig = ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-preview-stream-auth-",
  }).pipe(Layer.provide(layerNode));
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerSecretStore = ServerSecretStore.layer.pipe(
    Layer.provide(layerConfig),
    Layer.provide(layerNode),
  );
  return EnvironmentAuth.layer.pipe(
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provide(layerSecretStore),
    Layer.provide(ServerEnvironment.layerIdentity),
    Layer.provide(layerConfig),
    Layer.provideMerge(layerDatabase),
    Layer.provide(layerNode),
  );
};

const issueMediaTicket = (
  auth: EnvironmentAuth.EnvironmentAuth["Service"],
  scopes: ReadonlyArray<AuthEnvironmentScope>,
) =>
  Effect.gen(function* () {
    const session = yield* auth.issueSession({ scopes });
    const { ticket } = yield* auth.issueWebSocketTicket(session, { use: "media" });
    return { sessionId: session.sessionId, ticket: Redacted.value(ticket) };
  });

const makeWebHandler = (browser: ServerBrowser.ServerBrowser["Service"]) =>
  Effect.gen(function* () {
    const clock = yield* Clock.Clock;
    const authContext = yield* Layer.build(makeRealAuthLayer());
    const auth = Context.get(authContext, EnvironmentAuth.EnvironmentAuth);
    const { handler } = yield* Effect.acquireRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(
          routeLayer.pipe(
            Layer.provide(Layer.succeed(ServerBrowser.ServerBrowser, browser)),
            Layer.provide(platformLayer),
            Layer.provideMerge(Layer.succeedContext(authContext)),
            Layer.provideMerge(Layer.succeed(Clock.Clock, clock)),
          ),
          { disableLogger: true },
        ),
      ),
      ({ dispose }) => Effect.promise(dispose),
    );
    return { auth, handler };
  });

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
            setFrameCap: () => Effect.void,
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
      ).pipe(Layer.provideMerge(NodeHttpServer.layerTest), Layer.provideMerge(makeRealAuthLayer())),
    );
    const server = Context.get(services, HttpServer.HttpServer);
    const auth = Context.get(services, EnvironmentAuth.EnvironmentAuth);
    const { ticket } = yield* issueMediaTicket(auth, scopes);
    const origin = HttpServer.formatAddress(server.address).replace(/^http/, "ws");
    const resource = `/api/preview-stream/ws?threadId=thread&tabId=tab&wsTicket=${ticket}${interactive ? "" : "&interactive=false"}`;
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
    expect(viewports).toEqual([
      { type: "frameCapSupported" },
      { type: "viewport", width: 1280, height: 800 },
    ]);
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
  }),
);

it.effect("sends replies ahead of stale frames and only the newest frame after an ack", () =>
  Effect.gen(function* () {
    const output = yield* Queue.make<ServerBrowser.ServerBrowserViewerOutput>();
    const released: number[] = [];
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
        Effect.succeed({
          output,
          setPaused: () => Effect.void,
          setFrameCap: () => Effect.void,
          input: () => Effect.void,
        }),
    });
    const services = yield* Layer.build(
      HttpRouter.serve(
        routeLayer.pipe(
          Layer.provide(Layer.succeed(ServerBrowser.ServerBrowser, browser)),
          Layer.provide(platformLayer),
        ),
        { disableListenLog: true },
      ).pipe(Layer.provideMerge(NodeHttpServer.layerTest), Layer.provideMerge(makeRealAuthLayer())),
    );
    const server = Context.get(services, HttpServer.HttpServer);
    const auth = Context.get(services, EnvironmentAuth.EnvironmentAuth);
    const { sessionId, ticket } = yield* issueMediaTicket(auth, [AuthOrchestrationReadScope]);
    const origin = HttpServer.formatAddress(server.address).replace(/^http/, "ws");
    const received: Array<number | string> = [];
    let next = Promise.withResolvers<void>();
    const socket = yield* Effect.acquireRelease(
      Effect.sync(
        () =>
          new WebSocket(
            `${origin}/api/preview-stream/ws?threadId=thread&tabId=tab&wsTicket=${ticket}`,
          ),
      ),
      (socket) => Effect.sync(() => socket.close()),
    );
    socket.binaryType = "arraybuffer";
    socket.addEventListener("message", (event) => {
      if (typeof event.data !== "string" && (event.data as ArrayBuffer).byteLength === 0) return;
      if (event.data === '{"type":"frameCapSupported"}') return;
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
    yield* auth.revokeSession(sessionId);
    yield* Effect.promise(() => closed);
  }),
);

it.effect.each([
  { authenticated: true, status: 403 },
  { authenticated: false, status: 401 },
])("rejects unauthorized stream connections before attaching a viewer (%s)", (testCase) =>
  Effect.gen(function* () {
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
    const { auth, handler } = yield* makeWebHandler(browser);
    const ticketParam = testCase.authenticated
      ? `&wsTicket=${(yield* issueMediaTicket(auth, [])).ticket}`
      : "";
    const response = yield* Effect.promise(() =>
      handler(
        new Request(
          `http://t3.test/api/preview-stream/ws?threadId=thread&tabId=tab${ticketParam}`,
          {
            headers: { upgrade: "websocket" },
          },
        ),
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
    const { auth, handler } = yield* makeWebHandler(browser);
    const serve = (scopes: ReadonlyArray<AuthEnvironmentScope>, url: string) =>
      Effect.gen(function* () {
        const { ticket } = yield* issueMediaTicket(auth, scopes);
        return yield* Effect.promise(() => handler(new Request(`${url}&wsTicket=${ticket}`)));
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
    yield* fs.remove(path);
    const deleted = yield* serve([AuthOrchestrationReadScope], `${base}&id=download-1`);
    expect(deleted.status).toBe(404);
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
    const { auth, handler } = yield* makeWebHandler(browser);
    const upload = (
      scopes: ReadonlyArray<AuthEnvironmentScope>,
      chooser: string,
      files: ReadonlyArray<File> = [new File(["hello"], "notes.txt", { type: "text/plain" })],
    ) =>
      Effect.gen(function* () {
        const { ticket } = yield* issueMediaTicket(auth, scopes);
        const body = new FormData();
        for (const file of files) body.append("file", file);
        return yield* Effect.promise(() =>
          handler(
            new Request(
              `http://t3.test/api/preview-stream/upload?threadId=thread&tabId=tab&chooser=${chooser}&wsTicket=${ticket}`,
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
      ).pipe(Layer.provideMerge(NodeHttpServer.layerTest), Layer.provideMerge(makeRealAuthLayer())),
    );
    const server = Context.get(services, HttpServer.HttpServer);
    const auth = Context.get(services, EnvironmentAuth.EnvironmentAuth);
    const { ticket } = yield* issueMediaTicket(auth, [AuthOrchestrationReadScope]);
    const origin = HttpServer.formatAddress(server.address).replace(/^http/, "ws");
    const closed = Promise.withResolvers<{ code: number; reason: string }>();
    const messages: string[] = [];
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const socket = new WebSocket(
          `${origin}/api/preview-stream/ws?threadId=thread&tabId=tab&wsTicket=${ticket}`,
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

it.effect("pauses, resumes and resizes frame streaming over the wire for read-only viewers", () =>
  Effect.gen(function* () {
    const output = yield* Queue.make<ServerBrowser.ServerBrowserViewerOutput>();
    const attachments: Parameters<ServerBrowser.ServerBrowser["Service"]["attachViewer"]>[0][] = [];
    const pausedCalls: boolean[] = [];
    const pauseEvents = yield* Queue.unbounded<boolean>();
    const frameCaps = yield* Queue.unbounded<readonly [number, number]>();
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
            setFrameCap: (maxWidth, maxHeight) => Queue.offer(frameCaps, [maxWidth, maxHeight]),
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
      ).pipe(Layer.provideMerge(NodeHttpServer.layerTest), Layer.provideMerge(makeRealAuthLayer())),
    );
    const server = Context.get(services, HttpServer.HttpServer);
    const auth = Context.get(services, EnvironmentAuth.EnvironmentAuth);
    const { ticket } = yield* issueMediaTicket(auth, [AuthOrchestrationReadScope]);
    const origin = HttpServer.formatAddress(server.address).replace(/^http/, "ws");
    const receivedFrames: number[] = [];
    const receivedControl: string[] = [];
    let nextMessage = Promise.withResolvers<void>();
    const socket = yield* Effect.acquireRelease(
      Effect.sync(
        () =>
          new WebSocket(
            `${origin}/api/preview-stream/ws?threadId=thread&tabId=tab&paused=true&wsTicket=${ticket}`,
          ),
      ),
      (socket) => Effect.sync(() => socket.close()),
    );
    socket.binaryType = "arraybuffer";
    const opened = Promise.withResolvers<void>();
    socket.addEventListener("open", () => opened.resolve(), { once: true });
    const frameCapSupported = Promise.withResolvers<void>();
    socket.addEventListener("message", (event) => {
      if (typeof event.data === "string") {
        const { type } = JSON.parse(event.data);
        if (type === "frameCapSupported") return frameCapSupported.resolve();
        receivedControl.push(type);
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

    // The server says it changes the cap in place, then applies a new one, clamped,
    // to the attached viewer without attaching another.
    yield* Effect.promise(() => frameCapSupported.promise);
    socket.send(JSON.stringify({ type: "frameCap", maxWidth: 1600, maxHeight: 9000 }));
    expect(yield* Queue.take(frameCaps)).toEqual([1600, 4320]);
    expect(attachments).toHaveLength(1);
  }),
);

it.effect(
  "probes and drops unresponsive viewers without cutting off live or downloading ones",
  () =>
    Effect.gen(function* () {
      const tabs = new Map<
        string,
        {
          readonly control: SessionControl;
          readonly viewers: Set<{
            readonly id: string;
            readonly canOperate: boolean;
            readonly output: Queue.Queue<ServerBrowser.ServerBrowserViewerOutput>;
          }>;
        }
      >();
      const tabFor = (tabId: string) => {
        let tab = tabs.get(tabId);
        if (!tab) {
          tab = { control: new SessionControl("agent"), viewers: new Set() };
          tabs.set(tabId, tab);
        }
        return tab;
      };
      const broadcastControl = (tabId: string) => {
        const tab = tabFor(tabId);
        for (const viewer of tab.viewers) {
          Queue.offerUnsafe(viewer.output, {
            _tag: "control",
            canOperate: viewer.canOperate,
            controller:
              tab.control.controller === viewer.id
                ? "you"
                : tab.control.controller !== null
                  ? "another-viewer"
                  : "agent",
            generation: tab.control.generation,
            dialog: null,
          });
        }
      };
      const viewerOutputs = new Map<string, Queue.Queue<ServerBrowser.ServerBrowserViewerOutput>>();
      let nextViewer = 0;
      const browser = ServerBrowser.ServerBrowser.of({
        clearProfile: () => Effect.void,
        profileReporter: Effect.succeed(() => Effect.void),
        openDownload: () => Effect.succeedNone,
        answerFileChooser: () => Effect.succeed(false),
        attachViewer: (input) =>
          Effect.gen(function* () {
            const tab = tabFor(input.tabId);
            const output = yield* Queue.make<ServerBrowser.ServerBrowserViewerOutput>();
            const viewer = {
              id: `viewer-${++nextViewer}`,
              canOperate: input.canOperate,
              output,
            };
            viewerOutputs.set(viewer.id, output);
            yield* Effect.acquireRelease(
              Effect.sync(() => {
                tab.viewers.add(viewer);
              }),
              () =>
                Effect.promise(async () => {
                  tab.viewers.delete(viewer);
                  viewerOutputs.delete(viewer.id);
                  await tab.control.disconnect(viewer.id);
                  broadcastControl(input.tabId);
                }),
            );
            broadcastControl(input.tabId);
            return {
              output,
              setPaused: () => Effect.void,
              setFrameCap: () => Effect.void,
              input: (raw) =>
                Effect.promise(async () => {
                  const message = raw as { readonly type?: string } | null;
                  if (message?.type === "takeControl") {
                    await tab.control.take(viewer.id).catch(() => undefined);
                    broadcastControl(input.tabId);
                  }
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
        ).pipe(
          Layer.provideMerge(NodeHttpServer.layerTest),
          Layer.provideMerge(makeRealAuthLayer()),
        ),
      );
      const server = Context.get(services, HttpServer.HttpServer);
      const auth = Context.get(services, EnvironmentAuth.EnvironmentAuth);
      const origin = HttpServer.formatAddress(server.address).replace(/^http/, "ws");
      const scopes = [AuthOrchestrationReadScope, AuthPreviewOperateScope];
      const connect = (tabId: string, options: { readonly autoAck: boolean }) =>
        Effect.gen(function* () {
          const { ticket } = yield* issueMediaTicket(auth, scopes);
          const controls = yield* Queue.unbounded<string>();
          const probes = yield* Queue.unbounded<void>();
          const frames = yield* Queue.unbounded<number>();
          const closed = yield* Deferred.make<void>();
          const socket = yield* Effect.acquireRelease(
            Effect.sync(
              () =>
                new WebSocket(
                  `${origin}/api/preview-stream/ws?threadId=thread&tabId=${tabId}&wsTicket=${ticket}`,
                ),
            ),
            (ws) => Effect.sync(() => ws.close()),
          );
          socket.binaryType = "arraybuffer";
          socket.addEventListener("message", (event) => {
            if (typeof event.data !== "string") {
              const bytes = new Uint8Array(event.data as ArrayBuffer);
              if (options.autoAck) socket.send(JSON.stringify({ type: "ack" }));
              if (bytes.byteLength === 0) Queue.offerUnsafe(probes, undefined);
              else Queue.offerUnsafe(frames, bytes[0]!);
              return;
            }
            const message = JSON.parse(event.data) as {
              readonly type?: string;
              readonly controller?: string;
            };
            if (message.type === "control" && typeof message.controller === "string") {
              Queue.offerUnsafe(controls, message.controller);
            }
          });
          socket.addEventListener("close", () => {
            Deferred.doneUnsafe(closed, Exit.void);
          });
          return { socket, controls, probes, frames, closed };
        });

      // 1. An unresponsive idle controller is probed immediately on contention and dropped after 5s.
      const silent = yield* connect("tab", { autoAck: false });
      expect(yield* Queue.take(silent.controls)).toBe("agent");
      silent.socket.send(JSON.stringify({ type: "takeControl" }));
      expect(yield* Queue.take(silent.controls)).toBe("you");

      const second = yield* connect("tab", { autoAck: true });
      expect(yield* Queue.take(second.controls)).toBe("another-viewer");
      yield* Queue.take(silent.probes);
      yield* TestClock.adjust(Duration.seconds(5));
      yield* Deferred.await(silent.closed);
      expect(yield* Queue.take(second.controls)).toBe("agent");

      // 2. A responsive controller answering only with `ack` stays connected past the contention deadline.
      second.socket.send(JSON.stringify({ type: "takeControl" }));
      expect(yield* Queue.take(second.controls)).toBe("you");
      const secondOutput = viewerOutputs.get(tabFor("tab").control.controller!)!;
      const third = yield* connect("tab", { autoAck: true });
      expect(yield* Queue.take(third.controls)).toBe("another-viewer");
      yield* Queue.take(second.probes);
      // Offer a frame whose `onReceived` fires only after the server processes the client's `ack`s.
      const frameAcked = yield* Deferred.make<void>();
      yield* Queue.offer(secondOutput, {
        _tag: "frame",
        data: new Uint8Array([7]),
        ack: Effect.void,
        onReceived: () => Deferred.doneUnsafe(frameAcked, Exit.void),
      });
      yield* Deferred.await(frameAcked);
      yield* TestClock.adjust(Duration.seconds(5));
      expect(yield* Deferred.isDone(second.closed)).toBe(false);

      // 3. While a frame is still downloading, contention keeps the normal 10s budget instead of 5s.
      const slow = yield* connect("slow-tab", { autoAck: false });
      expect(yield* Queue.take(slow.controls)).toBe("agent");
      slow.socket.send(JSON.stringify({ type: "takeControl" }));
      expect(yield* Queue.take(slow.controls)).toBe("you");
      const slowOutput = viewerOutputs.get(tabFor("slow-tab").control.controller!)!;
      yield* Queue.offer(slowOutput, {
        _tag: "frame",
        data: new Uint8Array([9]),
        ack: Effect.void,
      });
      expect(yield* Queue.take(slow.frames)).toBe(9);
      const contender = yield* connect("slow-tab", { autoAck: true });
      expect(yield* Queue.take(contender.controls)).toBe("another-viewer");
      yield* TestClock.adjust(Duration.seconds(5));
      expect(yield* Deferred.isDone(slow.closed)).toBe(false);
      yield* TestClock.adjust(Duration.seconds(5));
      yield* Deferred.await(slow.closed);
      expect(yield* Queue.take(contender.controls)).toBe("agent");

      // 4. With no contention, an idle unresponsive viewer is probed at 20s and dropped at +10s.
      const idle = yield* connect("idle-tab", { autoAck: false });
      expect(yield* Queue.take(idle.controls)).toBe("agent");
      yield* TestClock.adjust(Duration.seconds(20));
      yield* Queue.take(idle.probes);
      expect(yield* Deferred.isDone(idle.closed)).toBe(false);
      yield* TestClock.adjust(Duration.seconds(10));
      yield* Deferred.await(idle.closed);
    }),
);
