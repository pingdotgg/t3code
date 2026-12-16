// oxlint-disable effecttsgo/node-builtin-import -- Exercises Node pipe backpressure and closure.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { describe, vi } from "vite-plus/test";
import { EnvironmentId, DEFAULT_BROWSER_PROFILE_ID } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as NodeReadline from "node:readline";
import * as NodeStream from "node:stream";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BrowserCookieReader from "./BrowserCookieReader.ts";
import * as DesktopBrowserChannel from "./DesktopBrowserChannel.ts";

const configLayer = ServerConfig.layerTest(process.cwd(), {
  prefix: "desktop-browser-channel-",
}).pipe(Layer.provide(NodeServices.layer));

function desktopPipes(config: ServerConfig.ServerConfig["Service"], brokenFd?: number) {
  const input = new NodeStream.PassThrough();
  const [control, peer] = NodeStream.duplexPair({ highWaterMark: 1024 });
  const openSocket = ({ fd, writable }: { readonly fd: number; readonly writable: boolean }) => {
    if (fd === brokenFd) throw new Error("invalid descriptor");
    return (writable ? control : input) as unknown as ReturnType<
      typeof DesktopBrowserChannel.PipeSocket.defaultValue extends () => infer F
        ? F extends (...args: never[]) => infer R
          ? () => R
          : never
        : never
    >;
  };
  return {
    control,
    peer,
    input,
    send: (event: object) => Effect.sync(() => input.write(`${JSON.stringify(event)}\n`)),
    layer: DesktopBrowserChannel.layer.pipe(
      Layer.provide(
        ServerConfig.layer({
          ...config,
          desktopBrowserFd: 41,
          desktopBrowserControlFd: 42,
        }),
      ),
      Layer.provide(Layer.succeed(DesktopBrowserChannel.PipeSocket, openSocket)),
    ),
  };
}

it.effect.each([41, 42])("keeps the server usable when desktop pipe %d cannot open", (fd) =>
  Effect.gen(function* () {
    const { layer, input, control } = desktopPipes(yield* ServerConfig.ServerConfig, fd);
    yield* Effect.gen(function* () {
      const channel = yield* DesktopBrowserChannel.DesktopBrowserChannel;
      expect(channel.available).toBe(false);
      expect((fd === 41 ? control : input).destroyed).toBe(true);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(configLayer)),
);

it.effect("protects unknown desktop visibility until an explicit hidden report arrives", () =>
  Effect.gen(function* () {
    const { send, layer } = desktopPipes(yield* ServerConfig.ServerConfig);
    yield* Effect.gen(function* () {
      const channel = yield* DesktopBrowserChannel.DesktopBrowserChannel;
      const key = { threadId: "thread-1", tabId: "tab-1" };

      expect(channel.isShown(key)).toBe(true);
      yield* send({ type: "attached", ...key });
      yield* channel.awaitAttached(key, "5 seconds");
      expect(channel.isShown(key)).toBe(true);

      yield* send({ type: "shown", ...key, shown: false });
      yield* send({ type: "attached", threadId: key.threadId, tabId: "sentinel-1" });
      yield* channel.awaitAttached({ threadId: key.threadId, tabId: "sentinel-1" }, "5 seconds");
      expect(channel.isShown(key)).toBe(false);

      const shown = yield* channel.awaitShown(key, "5 seconds").pipe(Effect.forkChild);
      yield* send({ type: "shown", ...key, shown: true });
      expect(yield* Fiber.join(shown)).toBe(true);
      expect(channel.isShown(key)).toBe(true);

      yield* send({ type: "shown", ...key, shown: false });
      yield* send({ type: "humanInput", ...key });
      yield* send({ type: "detached", ...key });
      yield* send({ type: "attached", threadId: key.threadId, tabId: "sentinel-3" });
      yield* channel.awaitAttached({ threadId: key.threadId, tabId: "sentinel-3" }, "5 seconds");
      expect(channel.isShown(key)).toBe(true);
      expect(channel.hasHumanInput(key)).toBe(true);
      channel.clearHumanInput(key);
      expect(channel.hasHumanInput(key)).toBe(false);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(configLayer)),
);

it.effect("reads cookies from the desktop browser over the control pipe", () =>
  Effect.gen(function* () {
    const { peer, input, layer } = desktopPipes(yield* ServerConfig.ServerConfig);
    const lines = NodeReadline.createInterface({ input: peer });
    let seenSyncConfig: unknown;
    lines.on("line", (line) => {
      const command = JSON.parse(line) as {
        type: string;
        requestId?: string;
        urls?: Array<string>;
        zenCookieAutoSync?: unknown;
      };
      if (command.type === "readCookies" && command.requestId) {
        seenSyncConfig = command.zenCookieAutoSync;
        input.write(
          `${JSON.stringify({
            type: "cookies",
            requestId: command.requestId,
            cookies: {
              "https://console.catpaw.sankuai.com/": "ssoid=catpaw",
            },
          })}\n`,
        );
      }
    });
    yield* Effect.gen(function* () {
      const channel = yield* DesktopBrowserChannel.DesktopBrowserChannel;
      const zenCookieAutoSync = {
        enabled: true,
        mappings: [
          {
            sourceId: "zen" as const,
            sourceProfileDirectory: "default.release",
            sourceContainerId: 0,
            targetProfileId: DEFAULT_BROWSER_PROFILE_ID,
          },
        ],
      };
      const cookies = yield* channel.readCookies({
        environmentId: "env-local",
        urls: ["https://console.catpaw.sankuai.com/"],
        zenCookieAutoSync,
      });
      expect(cookies).toEqual({
        "https://console.catpaw.sankuai.com/": "ssoid=catpaw",
      });
      expect(seenSyncConfig).toEqual(zenCookieAutoSync);
    }).pipe(Effect.ensuring(Effect.sync(() => lines.close())), Effect.provide(layer));
  }).pipe(Effect.provide(configLayer)),
);

it.live.each([
  "tab detaches",
  "control write fails",
  "control peer closes",
  "event pipe ends",
] as const)("closes the relay when the %s", (reason) =>
  Effect.gen(function* () {
    const { control, peer, input, send, layer } = desktopPipes(yield* ServerConfig.ServerConfig);
    yield* Effect.gen(function* () {
      const channel = yield* DesktopBrowserChannel.DesktopBrowserChannel;
      const key = { threadId: "thread-1", tabId: "tab-1" };

      yield* send({ type: "attached", ...key });
      yield* channel.awaitAttached(key, "5 seconds");
      const url = yield* channel.endpoint(key);
      const socket = new WebSocket(url);
      yield* Effect.addFinalizer(() => Effect.sync(() => socket.close()));
      const closed = new Promise<void>((resolve) =>
        socket.addEventListener("close", () => resolve()),
      );
      yield* Effect.promise(
        () => new Promise<void>((resolve) => socket.addEventListener("open", () => resolve())),
      );

      const next = JSON.stringify({ id: 2, method: "Page.getFrameTree" });
      const waitForWrite = () => new Promise<void>((resolve) => peer.once("readable", resolve));
      const hidden = { ...key, tabId: "hidden" };
      yield* send({ type: "shown", ...hidden, shown: false });
      yield* send({ type: "attached", ...hidden });
      expect(yield* channel.awaitAttached(hidden, "5 seconds")).toBe(true);
      const waitingForAttach = yield* channel
        .awaitAttached({ ...key, tabId: "new" }, Infinity)
        .pipe(Effect.forkChild({ startImmediately: true }));
      const waitingForShow = yield* channel
        .awaitShown(hidden, Infinity)
        .pipe(Effect.forkChild({ startImmediately: true }));
      if (reason === "event pipe ends") {
        input.end();
      } else if (reason === "control write fails" || reason === "control peer closes") {
        const writing = waitForWrite();
        socket.send(next);
        yield* Effect.promise(() => writing);
        if (reason === "control peer closes") peer.end();
        else control.destroy(new Error("broken desktop pipe"));
      } else {
        const large = JSON.stringify({
          id: 1,
          method: "Runtime.evaluate",
          params: { expression: "x".repeat(360_000) },
        });
        const backpressured = waitForWrite();
        socket.send(large);
        yield* Effect.promise(() => backpressured).pipe(Effect.timeout("2 seconds"));
        const pendingBytes = control.writableLength;
        expect(pendingBytes).toBeGreaterThan(0);
        const second = yield* channel
          .turn(key.threadId, true)
          .pipe(Effect.forkChild({ startImmediately: true }));
        expect(control.writableLength).toBe(pendingBytes);
        const lines = NodeReadline.createInterface({ input: peer });
        yield* Effect.addFinalizer(() => Effect.sync(() => lines.close()));
        const reader = lines[Symbol.asyncIterator]();
        for (const expected of [
          { type: "cdp", ...key, message: large },
          { type: "turn", threadId: key.threadId, active: true },
        ]) {
          const line = yield* Effect.promise(() => reader.next()).pipe(Effect.timeout("2 seconds"));
          if (line.done)
            throw new Error("Desktop control pipe ended before both commands arrived.");
          expect(JSON.parse(line.value)).toEqual(expected);
        }
        yield* Fiber.join(second);
        yield* send({ type: "detached", ...key });
      }
      yield* Effect.promise(() => closed).pipe(Effect.timeout("2 seconds"));
      if (reason === "tab detaches") {
        expect(channel.available).toBe(true);
        expect(yield* channel.isAttached(hidden)).toBe(true);
      } else {
        expect(channel.available).toBe(false);
        expect(yield* Fiber.join(waitingForAttach)).toBe(false);
        expect(yield* Fiber.join(waitingForShow)).toBe(false);
        expect(yield* channel.isAttached(hidden)).toBe(false);
      }
    }).pipe(Effect.scoped, Effect.provide(layer));
  }).pipe(Effect.provide(configLayer)),
);

const cookieEnvironment = Layer.effect(
  ServerEnvironment.ServerEnvironment,
  Effect.map(ServerEnvironment.ServerEnvironment, (real) =>
    ServerEnvironment.ServerEnvironment.of({
      ...real,
      getEnvironmentId: Effect.succeed(EnvironmentId.make("env-local")),
    }),
  ),
).pipe(
  Layer.provide(ServerEnvironment.layer),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(configLayer),
  Layer.provide(NodeCrypto.layer),
  Layer.provide(NodeServices.layer),
);

const desktopWithCookies = (available: boolean, cookies: Readonly<Record<string, string>>) =>
  Layer.succeed(DesktopBrowserChannel.DesktopBrowserChannel, {
    available,
    readCookies: () => Effect.succeed(cookies),
  } as never);

const cookieReaderLayer = (available: boolean, cookies: Readonly<Record<string, string>>) =>
  BrowserCookieReader.layer.pipe(
    Layer.provide(desktopWithCookies(available, cookies)),
    Layer.provide(cookieEnvironment),
  );

describe("BrowserCookieReader", () => {
  it.effect("does not launch the Playwright profile while the desktop browser is attached", () =>
    Effect.gen(function* () {
      const fallback = vi.fn(() => Effect.succeed({ "https://friday.example/": "f=1" }));
      const reader = yield* BrowserCookieReader.BrowserCookieReader;
      yield* reader.registerFallback(fallback);

      const cookies = yield* reader.readCookies([
        "https://catpaw.example/",
        "https://friday.example/",
      ]);

      expect(cookies).toEqual({ "https://catpaw.example/": "c=1" });
      expect(fallback).not.toHaveBeenCalled();
    }).pipe(Effect.provide(cookieReaderLayer(true, { "https://catpaw.example/": "c=1" }))),
  );

  it.effect("uses the Playwright profile when no desktop browser is attached", () =>
    Effect.gen(function* () {
      const fallback = vi.fn((urls: ReadonlyArray<string>) =>
        Effect.succeed(Object.fromEntries(urls.map((url) => [url, "server=1"]))),
      );
      const reader = yield* BrowserCookieReader.BrowserCookieReader;
      yield* reader.registerFallback(fallback);

      const urls = ["https://catpaw.example/", "https://friday.example/"];
      const cookies = yield* reader.readCookies(urls);

      expect(cookies).toEqual({
        "https://catpaw.example/": "server=1",
        "https://friday.example/": "server=1",
      });
      expect(fallback).toHaveBeenCalledWith(urls, undefined);
      expect(reader.isDesktopAvailable?.()).toBe(false);
    }).pipe(Effect.provide(cookieReaderLayer(false, {}))),
  );

  it.effect("never launches Playwright for desktop-only reads when desktop is detached", () =>
    Effect.gen(function* () {
      const fallback = vi.fn(() => Effect.succeed({ "https://catpaw.example/": "server=1" }));
      const reader = yield* BrowserCookieReader.BrowserCookieReader;
      yield* reader.registerFallback(fallback);

      const cookies = yield* reader.readCookies(["https://catpaw.example/"], "work", "desktop");

      expect(cookies).toEqual({});
      expect(fallback).not.toHaveBeenCalled();
    }).pipe(Effect.provide(cookieReaderLayer(false, {}))),
  );
});
