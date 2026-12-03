import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeStream from "@effect/platform-node/NodeStream";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as DesktopBrowserChannel from "./DesktopBrowserChannel.ts";

vi.mock("@effect/platform-node/NodeStream", () => ({ fromReadable: vi.fn() }));
const openControl = vi.fn();
const writeControl = vi.fn((_line: string, done: (error?: Error) => void) => done());
vi.mock("node:net", () => ({
  Socket: class {
    constructor(options: { writable: boolean }) {
      if (options.writable) openControl();
    }
    on() {
      return this;
    }
    write(line: string, done: (error?: Error) => void) {
      writeControl(line, done);
    }
    destroy() {}
  },
}));

it.effect("protects unknown desktop visibility until an explicit hidden report arrives", () =>
  Effect.gen(function* () {
    const input = yield* Queue.unbounded<Uint8Array>();
    vi.mocked(NodeStream.fromReadable).mockReturnValue(Stream.fromQueue(input));
    const config = yield* ServerConfig.ServerConfig;
    yield* Effect.gen(function* () {
      const channel = yield* DesktopBrowserChannel.DesktopBrowserChannel;
      const key = { threadId: "thread-1", tabId: "tab-1" };
      const send = (event: object) =>
        Queue.offer(input, new TextEncoder().encode(`${JSON.stringify(event)}\n`));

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
      yield* send({ type: "detached", ...key });
      yield* send({ type: "attached", threadId: key.threadId, tabId: "sentinel-3" });
      yield* channel.awaitAttached({ threadId: key.threadId, tabId: "sentinel-3" }, "5 seconds");
      expect(channel.isShown(key)).toBe(true);
    }).pipe(
      Effect.provide(
        DesktopBrowserChannel.layer.pipe(
          Layer.provide(
            ServerConfig.layer({ ...config, desktopBrowserFd: 41, desktopBrowserControlFd: 42 }),
          ),
        ),
      ),
    );
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "desktop-browser-channel-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
);

it.live("closes a tab's relay connection when the desktop detaches the tab", () =>
  Effect.gen(function* () {
    const input = yield* Queue.unbounded<Uint8Array>();
    vi.mocked(NodeStream.fromReadable).mockReturnValue(Stream.fromQueue(input));
    const config = yield* ServerConfig.ServerConfig;
    yield* Effect.gen(function* () {
      const channel = yield* DesktopBrowserChannel.DesktopBrowserChannel;
      const key = { threadId: "thread-1", tabId: "tab-1" };
      const send = (event: object) =>
        Queue.offer(input, new TextEncoder().encode(`${JSON.stringify(event)}\n`));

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

      // Playwright waits on this socket for CDP replies; it must learn the tab is gone.
      yield* send({ type: "detached", ...key });
      yield* Effect.promise(() => closed).pipe(Effect.timeout("2 seconds"));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        DesktopBrowserChannel.layer.pipe(
          Layer.provide(
            ServerConfig.layer({ ...config, desktopBrowserFd: 41, desktopBrowserControlFd: 42 }),
          ),
        ),
      ),
    );
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "desktop-browser-channel-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
);

it.live.each(["failed write", "unavailable control fd"] as const)(
  "closes the relay on %s",
  (reason) =>
    Effect.gen(function* () {
      if (reason === "unavailable control fd") {
        openControl.mockImplementationOnce(() => {
          throw new Error("Control descriptor is closed");
        });
      } else {
        writeControl.mockImplementationOnce((_line, done) => done(new Error("Socket closed")));
      }
      const input = yield* Queue.unbounded<Uint8Array>();
      vi.mocked(NodeStream.fromReadable).mockReturnValue(Stream.fromQueue(input));
      const config = yield* ServerConfig.ServerConfig;
      yield* Effect.gen(function* () {
        const channel = yield* DesktopBrowserChannel.DesktopBrowserChannel;
        const key = { threadId: "thread-1", tabId: "tab-1" };
        const send = (event: object) =>
          Queue.offer(input, new TextEncoder().encode(`${JSON.stringify(event)}\n`));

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

        socket.send(JSON.stringify({ id: 1, method: "Page.getFrameTree" }));
        yield* Effect.promise(() => closed).pipe(Effect.timeout("2 seconds"));
      }).pipe(
        Effect.scoped,
        Effect.provide(
          DesktopBrowserChannel.layer.pipe(
            Layer.provide(
              ServerConfig.layer({
                ...config,
                desktopBrowserFd: 41,
                // Also fail the legacy fs.write path without touching a live process fd.
                desktopBrowserControlFd: 1_000_000,
              }),
            ),
          ),
        ),
      );
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "desktop-browser-channel-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
      ),
    ),
);
