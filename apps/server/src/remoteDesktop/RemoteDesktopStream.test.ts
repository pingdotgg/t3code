import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthTerminalOperateScope,
  mcpClientScopes,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import {
  DESKTOP_STREAM_SUPERSEDED_CLOSE_CODE,
  PREVIEW_STREAM_UNAVAILABLE_CLOSE_CODE,
} from "@t3tools/contracts/preview";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as TestClock from "effect/testing/TestClock";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as RemoteDesktopHost from "./RemoteDesktopHost.ts";
import { routeLayer } from "./RemoteDesktopStream.ts";

/** Wakes waiters whenever something observable happens, so tests wait without sleeping. */
const makeSignal = () => {
  const waiters: Array<() => void> = [];
  return {
    notify: () => {
      for (const wake of waiters.splice(0)) wake();
    },
    until: (ready: () => boolean) =>
      Effect.promise(async () => {
        while (!ready()) await new Promise<void>((resolve) => waiters.push(resolve));
      }),
  };
};

interface FakeDesktop {
  readonly frames: Queue.Queue<RemoteDesktopHost.RemoteDesktopFrame>;
  readonly ended: Deferred.Deferred<string | undefined>;
  readonly commands: Array<RemoteDesktopHost.RemoteDesktopCommand>;
}

/** Serves the route with real settings, auth and session store, and a helper the test drives. */
const serveDesktop = (options?: {
  readonly remoteDesktop?: boolean;
  readonly unavailable?: string;
  /** The helper takes until `letGo` to release its inputs and exit. */
  readonly slowToLetGo?: boolean;
}) =>
  Effect.gen(function* () {
    const signal = makeSignal();
    const letGo = yield* Deferred.make<void>();
    const desktops: Array<FakeDesktop> = [];
    // The order helpers started and stopped in, such as `open:1`, `close:1`.
    const events: Array<string> = [];
    const host = RemoteDesktopHost.RemoteDesktopHost.of({
      open: Effect.gen(function* () {
        if (options?.unavailable !== undefined) {
          return yield* new RemoteDesktopHost.RemoteDesktopUnavailableError({
            reason: options.unavailable,
          });
        }
        const id = desktops.length + 1;
        const desktop: FakeDesktop = {
          frames: yield* Queue.sliding<RemoteDesktopHost.RemoteDesktopFrame>(1),
          ended: yield* Deferred.make<string | undefined>(),
          commands: [],
        };
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            if (options?.slowToLetGo) {
              events.push(`stopping:${id}`);
              signal.notify();
              yield* Deferred.await(letGo);
            }
            events.push(`close:${id}`);
            signal.notify();
          }),
        );
        desktops.push(desktop);
        events.push(`open:${id}`);
        signal.notify();
        return {
          frames: desktop.frames,
          ended: Deferred.await(desktop.ended),
          send: (command) =>
            Effect.sync(() => {
              desktop.commands.push(command);
              signal.notify();
            }),
        };
      }),
    });
    const layerNode = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
    const layerConfig = ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-desktop-stream-",
    }).pipe(Layer.provide(layerNode));
    const layerSecretStore = ServerSecretStore.layer.pipe(
      Layer.provide(layerConfig),
      Layer.provide(layerNode),
    );
    const layerAuth = EnvironmentAuth.layer.pipe(
      Layer.provide(ManagedPolicy.layerTest()),
      Layer.provide(layerSecretStore),
      Layer.provide(ServerEnvironment.layerIdentity),
      Layer.provide(layerConfig),
      Layer.provideMerge(SqlitePersistence.layerMemory),
      Layer.provide(layerNode),
    );
    const services = yield* Layer.build(
      HttpRouter.serve(routeLayer, { disableListenLog: true }).pipe(
        Layer.provideMerge(NodeHttpServer.layerTest),
        Layer.provideMerge(Layer.succeed(RemoteDesktopHost.RemoteDesktopHost, host)),
        Layer.provideMerge(
          ServerSettings.layerTest({ remoteDesktop: options?.remoteDesktop ?? true }),
        ),
        Layer.provideMerge(layerAuth),
      ),
    );
    const auth = Context.get(services, EnvironmentAuth.EnvironmentAuth);
    const address = new URL(
      HttpServer.formatAddress(Context.get(services, HttpServer.HttpServer).address),
    );
    /** Connects a viewer that acks every binary message, as the clients do. */
    const connect = (input?: {
      readonly scopes?: ReadonlyArray<AuthEnvironmentScope>;
      readonly query?: string;
      readonly acks?: boolean;
    }) =>
      Effect.gen(function* () {
        const session = yield* auth.issueSession({
          scopes: input?.scopes ?? [AuthOrchestrationReadScope, AuthTerminalOperateScope],
        });
        const { ticket } = yield* auth.issueWebSocketTicket(session, { use: "media" });
        const socket = yield* Effect.acquireRelease(
          Effect.sync(
            () =>
              new NodeWS.WebSocket(
                `ws://${address.host}/api/desktop-stream/ws?wsTicket=${Redacted.value(ticket)}${input?.query ?? ""}`,
              ),
          ),
          (socket) => Effect.sync(() => socket.terminate()),
        );
        const viewer = {
          sessionId: session.sessionId,
          socket,
          messages: [] as Array<unknown>,
          frames: [] as Array<Uint8Array>,
          refused: undefined as number | undefined,
          closed: undefined as { readonly code: number; readonly reason: string } | undefined,
          send: (message: unknown) =>
            socket.send(typeof message === "string" ? message : JSON.stringify(message)),
        };
        socket.on("message", (data: Buffer, isBinary: boolean) => {
          if (!isBinary) {
            viewer.messages.push(JSON.parse(data.toString()));
          } else {
            if (input?.acks !== false) viewer.send({ type: "ack" });
            if (data.byteLength > 0) viewer.frames.push(new Uint8Array(data));
          }
          signal.notify();
        });
        socket.on("unexpected-response", (_request, response) => {
          viewer.refused = response.statusCode;
          signal.notify();
        });
        socket.on("close", (code, reason) => {
          viewer.closed = { code, reason: reason.toString() };
          signal.notify();
        });
        socket.on("error", () => signal.notify());
        return viewer;
      });
    return {
      auth,
      settings: Context.get(services, ServerSettings.ServerSettingsService),
      desktops,
      events,
      letGo: Deferred.succeed(letGo, undefined),
      until: signal.until,
      connect,
    };
  });

const CONTROL = {
  type: "control",
  canOperate: true,
  controller: "you",
  generation: 1,
  dialog: null,
};
const mouse = { type: "mouse", action: "down", x: 10.5, y: 20, button: "left", buttons: 1 };

it.effect("streams the screen and passes only well-formed input to the helper", () =>
  Effect.gen(function* () {
    const served = yield* serveDesktop();
    const viewer = yield* served.connect({ query: "&maxWidth=800&maxHeight=600" });
    yield* served.until(() => served.desktops.length === 1);
    const desktop = served.desktops[0]!;
    const jpeg = new Uint8Array([255, 216, 255, 217]);
    yield* Queue.offer(desktop.frames, { data: jpeg, width: 1920, height: 1080 });
    yield* served.until(() => viewer.frames.length === 1);
    expect(viewer.frames).toEqual([jpeg]);
    // Control comes with the connection, and the screen's size ahead of its first frame.
    expect(viewer.messages).toEqual([
      { type: "frameCapSupported" },
      CONTROL,
      { type: "viewport", width: 1920, height: 1080 },
    ]);

    const accepted = [
      { ...mouse, clickCount: 1, modifiers: 0 },
      { type: "wheel", x: 1, y: 2, deltaX: 0, deltaY: -120, modifiers: 8 },
      { type: "key", action: "down", key: "a", code: "KeyA", keyCode: 65, text: "a", modifiers: 0 },
      { type: "text", text: "hello" },
      { type: "pause" },
      { type: "resume" },
      { type: "frameCap", maxWidth: 1024, maxHeight: 768 },
      { type: "releaseControl" },
    ];
    for (const message of [
      // Fields the helper does not take are dropped, never passed on.
      { ...accepted[0], command: "xterm", args: ["-e", "sh"] },
      // The browser stream's other inputs mean nothing here.
      { type: "navigate", url: "https://example.com" },
      { type: "takeControl" },
      { type: "exec", command: "xterm" },
      { ...mouse, clickCount: 1, modifiers: 0, action: "drag" },
      { ...mouse, clickCount: 1, modifiers: 0, x: "10" },
      { type: "key", action: "down", key: "a".repeat(65), code: "KeyA", modifiers: 0 },
      "malformed input\n{}",
      // A cap that is no size is ignored, and the session carries on.
      { type: "frameCap", maxWidth: { toString: 0 }, maxHeight: 600 },
      { type: "frameCap", maxWidth: 0.1, maxHeight: 600 },
      ...accepted.slice(1),
    ]) {
      viewer.send(message);
    }
    yield* served.until(() => desktop.commands.at(-1)?.type === "releaseControl");
    expect(desktop.commands).toEqual([
      { type: "frameCap", maxWidth: 800, maxHeight: 600 },
      ...accepted,
    ]);
  }),
);

it.effect("pauses the helper ahead of the frame cap that starts its capture", () =>
  Effect.gen(function* () {
    const served = yield* serveDesktop();
    // A width that rounds to nothing falls back to the default.
    yield* served.connect({ query: "&paused=true&maxWidth=0.1&maxHeight=600" });
    yield* served.until(() => served.desktops[0]?.commands.length === 2);
    expect(served.desktops[0]!.commands).toEqual([
      { type: "pause" },
      { type: "frameCap", maxWidth: 1280, maxHeight: 600 },
    ]);
  }),
);

it.effect.each([
  // The scopes an agent session can hold at its highest level: no terminal, so no desktop.
  { case: "an agent's scopes", scopes: mcpClientScopes("full-access"), remoteDesktop: true },
  {
    case: "a client that cannot run commands",
    scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
    remoteDesktop: true,
  },
] as const)("refuses $case before any helper starts", ({ scopes, remoteDesktop }) =>
  Effect.gen(function* () {
    const served = yield* serveDesktop({ remoteDesktop });
    const viewer = yield* served.connect({ scopes });
    yield* served.until(() => viewer.refused !== undefined);
    expect(viewer.refused).toBe(403);
    expect(served.events).toEqual([]);
  }),
);

it.effect.each([
  {
    case: "the setting is off",
    options: { remoteDesktop: false },
    reason: "Remote desktop is turned off on this host.",
  },
  {
    case: "the host cannot share a desktop",
    options: { unavailable: "Remote desktop does not support Wayland sessions yet." },
    reason: "Remote desktop does not support Wayland sessions yet.",
  },
])("tells the viewer why and stops when $case", ({ options, reason }) =>
  Effect.gen(function* () {
    const served = yield* serveDesktop(options);
    const viewer = yield* served.connect();
    yield* served.until(() => viewer.closed !== undefined);
    expect(viewer.closed).toEqual({ code: PREVIEW_STREAM_UNAVAILABLE_CLOSE_CODE, reason });
    expect(viewer.messages).toEqual([{ type: "unavailable", message: reason }]);
    expect(served.events).toEqual([]);
  }),
);

it.effect("gives the desktop to the newest viewer once the last helper has let go", () =>
  Effect.gen(function* () {
    const served = yield* serveDesktop({ slowToLetGo: true });
    const first = yield* served.connect();
    yield* served.until(() => served.desktops.length === 1);
    const second = yield* served.connect();
    // The first viewer is told at once, while its helper is still releasing its inputs.
    yield* served.until(() => first.closed !== undefined && served.events.length === 2);
    expect(first.closed).toEqual({
      code: DESKTOP_STREAM_SUPERSEDED_CLOSE_CODE,
      reason: "superseded",
    });
    // Two helpers never drive the desktop at once.
    expect(served.events).toEqual(["open:1", "stopping:1"]);
    yield* served.letGo;
    yield* served.until(() => served.desktops.length === 2);
    expect(served.events).toEqual(["open:1", "stopping:1", "close:1", "open:2"]);
    yield* Queue.offer(served.desktops[1]!.frames, {
      data: new Uint8Array([1]),
      width: 800,
      height: 600,
    });
    yield* served.until(() => second.frames.length === 1);
    expect(second.closed).toBeUndefined();
  }),
);

it.effect.each([
  {
    case: "the setting is switched off",
    closed: {
      code: PREVIEW_STREAM_UNAVAILABLE_CLOSE_CODE,
      reason: "Remote desktop is turned off on this host.",
    },
  },
  // The session is gone, so there is nobody to explain it to.
  { case: "its session is revoked", closed: undefined },
])("stops the helper when $case", ({ case: stoppedBy, closed }) =>
  Effect.gen(function* () {
    const served = yield* serveDesktop();
    const viewer = yield* served.connect();
    yield* served.until(() => served.desktops.length === 1);
    yield* closed === undefined
      ? served.auth.revokeSession(viewer.sessionId)
      : served.settings.updateSettings({ remoteDesktop: false });
    yield* served.until(() => viewer.closed !== undefined && served.events.length === 2);
    expect(served.events, stoppedBy).toEqual(["open:1", "close:1"]);
    if (closed !== undefined) expect(viewer.closed).toEqual(closed);
  }),
);

const SCREEN_RECORDING =
  "Remote desktop needs Screen Recording access. In System Settings > Privacy & Security > Screen Recording, allow the app that starts T3 Code (the T3 Code app, or your terminal), then restart it.";

it.effect.each([
  {
    case: "before its first frame",
    frame: false,
    said: undefined,
    message: RemoteDesktopHost.NO_DESKTOP_SESSION,
    reason: RemoteDesktopHost.NO_DESKTOP_SESSION,
  },
  {
    case: "mid-session",
    frame: true,
    said: undefined,
    message: "The remote desktop helper stopped.",
    reason: "The remote desktop helper stopped.",
  },
  // Too long for a close reason, so the viewer reads it from the message ahead of the close.
  {
    case: "for want of a macOS permission",
    frame: false,
    said: SCREEN_RECORDING,
    message: SCREEN_RECORDING,
    reason: "Remote desktop is unavailable.",
  },
])("reports a helper that ends $case", ({ frame, said, message, reason }) =>
  Effect.gen(function* () {
    const served = yield* serveDesktop();
    const viewer = yield* served.connect();
    yield* served.until(() => served.desktops.length === 1);
    const desktop = served.desktops[0]!;
    if (frame) {
      yield* Queue.offer(desktop.frames, { data: new Uint8Array([1]), width: 800, height: 600 });
      yield* served.until(() => viewer.frames.length === 1);
    }
    yield* Deferred.succeed(desktop.ended, said);
    yield* served.until(() => viewer.closed !== undefined);
    expect(viewer.closed).toEqual({ code: PREVIEW_STREAM_UNAVAILABLE_CLOSE_CODE, reason });
    expect(viewer.messages.at(-1)).toEqual({ type: "unavailable", message });
    expect(served.events).toEqual(["open:1", "close:1"]);
  }),
);

it.effect.each([
  { case: "a frame", frame: true },
  // A still screen sends no frame, so the empty message in its place goes unanswered.
  { case: "a still screen", frame: false },
])("stops the helper within six seconds of a viewer going quiet on $case", ({ frame }) =>
  Effect.gen(function* () {
    const served = yield* serveDesktop();
    const viewer = yield* served.connect({ acks: false });
    yield* served.until(() => served.desktops.length === 1);
    if (frame) {
      yield* Queue.offer(served.desktops[0]!.frames, {
        data: new Uint8Array([1]),
        width: 800,
        height: 600,
      });
      yield* served.until(() => viewer.frames.length === 1);
    }
    yield* TestClock.adjust(Duration.seconds(6));
    yield* served.until(() => served.events.length === 2);
    expect(served.events).toEqual(["open:1", "close:1"]);
  }),
);
