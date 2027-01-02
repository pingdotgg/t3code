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
  PREVIEW_STREAM_UNAVAILABLE_CLOSE_CODE,
  PreviewStreamHostSetup,
} from "@t3tools/contracts/preview";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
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
        sessionId: expect.any(String),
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
  { error: new PreviewBrowserHost.PreviewBrowserSandboxError({}), need: "policy" },
  { error: new PreviewBrowserHost.PreviewBrowserRootError(), need: "nonroot" },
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
])("gives viewers recovery guidance ($need)", ({ error, need, command }) =>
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
    if (need === "policy" || need === "nonroot") {
      expect(code).toBe(PREVIEW_STREAM_UNAVAILABLE_CLOSE_CODE);
      expect(messages.map((message) => JSON.parse(message))).toEqual([
        { type: "unavailable", message: error.message },
      ]);
      return;
    }
    expect(code).toBe(PREVIEW_STREAM_HOST_SETUP_CLOSE_CODE);
    expect(yield* decodeHostSetup(reason)).toEqual({
      need,
      command: command ?? "sudo t3 browser setup",
    });
    expect(messages.map((message) => JSON.parse(message))).toEqual([
      {
        type: "hostSetup",
        need,
        command: "setupCommand" in error ? error.setupCommand : undefined,
      },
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
        sessionId: expect.any(String),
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

it.effect("hands a dead controller's tab to the next viewer but spares a slow live one", () =>
  Effect.gen(function* () {
    const attached = yield* Queue.unbounded<{
      readonly output: Queue.Queue<ServerBrowser.ServerBrowserViewerOutput>;
      readonly inputs: Queue.Queue<unknown>;
      readonly detached: Deferred.Deferred<void>;
    }>();
    const browser = ServerBrowser.ServerBrowser.of({
      clearProfile: () => Effect.void,
      profileReporter: Effect.succeed(() => Effect.void),
      openDownload: () => Effect.succeedNone,
      answerFileChooser: () => Effect.succeed(false),
      attachViewer: () =>
        Effect.gen(function* () {
          const output = yield* Queue.make<ServerBrowser.ServerBrowserViewerOutput>();
          const inputs = yield* Queue.unbounded<unknown>();
          const detached = yield* Deferred.make<void>();
          yield* Effect.addFinalizer(() => Deferred.succeed(detached, undefined));
          yield* Queue.offer(attached, { output, inputs, detached });
          return {
            output,
            setPaused: () => Effect.void,
            setFrameCap: () => Effect.void,
            input: (message) => Queue.offer(inputs, message).pipe(Effect.asVoid),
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
    const origin = HttpServer.formatAddress(server.address).replace(/^http/, "ws");
    const connect = Effect.fnUntraced(function* (
      tabId: string,
      onBinary: "ack" | "ignore" | "close",
    ) {
      const { ticket } = yield* issueMediaTicket(auth, [
        AuthOrchestrationReadScope,
        AuthPreviewOperateScope,
      ]);
      const binary = yield* Queue.unbounded<number>();
      const controls = yield* Queue.unbounded<void>();
      const socket = yield* Effect.acquireRelease(
        Effect.sync(
          () =>
            new WebSocket(
              `${origin}/api/preview-stream/ws?threadId=thread&tabId=${tabId}&wsTicket=${ticket}`,
            ),
        ),
        (socket) => Effect.sync(() => socket.close()),
      );
      socket.binaryType = "arraybuffer";
      socket.addEventListener("message", (event) => {
        if (typeof event.data === "string") {
          if (JSON.parse(event.data).type === "control") Queue.offerUnsafe(controls, undefined);
          return;
        }
        if (onBinary === "close") socket.close();
        if (onBinary === "ack") socket.send(JSON.stringify({ type: "ack" }));
        Queue.offerUnsafe(binary, (event.data as ArrayBuffer).byteLength);
      });
      return { ...(yield* Queue.take(attached)), socket, binary, controls };
    });
    // Resolves once the server has handled every ack the viewer owes it.
    const deliverFrame = Effect.fnUntraced(function* (
      output: Queue.Queue<ServerBrowser.ServerBrowserViewerOutput>,
    ) {
      const received = yield* Deferred.make<void>();
      yield* Queue.offer(output, {
        _tag: "frame",
        data: new Uint8Array([1]),
        ack: Effect.void,
        onReceived: () => Deferred.doneUnsafe(received, Exit.void),
      });
      yield* Deferred.await(received);
    });

    const control = (controller: "you" | "unclaimed"): ServerBrowser.ServerBrowserViewerOutput => ({
      _tag: "control",
      canOperate: true,
      controller,
      generation: 1,
      dialog: null,
    });

    const connectController = Effect.fnUntraced(function* (...input: Parameters<typeof connect>) {
      const viewer = yield* connect(...input);
      yield* Queue.offer(viewer.output, control("you"));
      yield* Queue.take(viewer.controls);
      return viewer;
    });

    const silent = yield* connectController("tab", "ignore");
    const rejoined = yield* connect("tab", "ack");
    expect(yield* Queue.take(silent.binary)).toBe(0);
    yield* TestClock.adjust("5 seconds");
    yield* Deferred.await(silent.detached);
    yield* Queue.offer(rejoined.output, control("unclaimed"));
    expect(yield* Queue.take(rejoined.inputs)).toEqual({ type: "takeControl" });

    // The probe can also make the dead link close before the timeout.
    const reset = yield* connectController("reset-tab", "close");
    const successor = yield* connect("reset-tab", "ack");
    yield* Deferred.await(reset.detached);
    yield* Queue.offer(successor.output, control("unclaimed"));
    expect(yield* Queue.take(successor.inputs)).toEqual({ type: "takeControl" });

    // 512 KiB takes 16 seconds at 256 kbit/s, and nothing can be acked before it is complete.
    const slow = yield* connectController("slow-tab", "ignore");
    const frameReceived = yield* Deferred.make<void>();
    yield* Queue.offer(slow.output, {
      _tag: "frame",
      data: new Uint8Array(512 * 1024),
      ack: Effect.void,
      onReceived: () => Deferred.doneUnsafe(frameReceived, Exit.void),
    });
    expect(yield* Queue.take(slow.binary)).toBe(0);
    slow.socket.send(JSON.stringify({ type: "ack" }));
    expect(yield* Queue.take(slow.binary)).toBe(512 * 1024);
    const waiting = yield* connect("slow-tab", "ack");
    yield* deliverFrame(waiting.output);
    yield* TestClock.adjust("16 seconds");
    slow.socket.send(JSON.stringify({ type: "ack" }));
    yield* Deferred.await(frameReceived);
    yield* TestClock.adjust("2 minutes");
    yield* Queue.offer(slow.output, control("you"));
    yield* Queue.take(slow.controls);

    // A link that died during a frame is still dropped.
    yield* Queue.offer(slow.output, { _tag: "frame", data: new Uint8Array(8), ack: Effect.void });
    expect(yield* Queue.take(slow.binary)).toBe(0);
    expect(yield* Queue.take(slow.binary)).toBe(8);
    const last = yield* connect("slow-tab", "ack");
    yield* deliverFrame(last.output);
    yield* TestClock.adjust("6 seconds");
    yield* Deferred.await(slow.detached);
  }),
);
