import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as DesktopBrowserChannel from "./DesktopBrowserChannel.ts";

it.effect("protects unknown desktop visibility until an explicit hidden report arrives", () =>
  Effect.gen(function* () {
    const input = yield* Queue.unbounded<Uint8Array>();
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
      yield* send({ type: "recording", ...key, recording: true });
      yield* send({ type: "attached", threadId: key.threadId, tabId: "sentinel-1" });
      yield* channel.awaitAttached({ threadId: key.threadId, tabId: "sentinel-1" }, "5 seconds");
      expect(channel.isShown(key)).toBe(false);
      expect(channel.isRecording(key)).toBe(true);

      const shown = yield* channel.awaitShown(key, "5 seconds").pipe(Effect.forkChild);
      yield* send({ type: "shown", ...key, shown: true });
      expect(yield* Fiber.join(shown)).toBe(true);
      expect(channel.isShown(key)).toBe(true);

      yield* send({ type: "shown", ...key, shown: false });
      yield* send({ type: "detached", ...key });
      yield* send({ type: "attached", threadId: key.threadId, tabId: "sentinel-3" });
      yield* channel.awaitAttached({ threadId: key.threadId, tabId: "sentinel-3" }, "5 seconds");
      expect(channel.isShown(key)).toBe(true);
      expect(channel.isRecording(key)).toBe(false);
    }).pipe(
      Effect.provideServiceEffect(
        DesktopBrowserChannel.DesktopBrowserChannel,
        DesktopBrowserChannel.makeFromInput(Stream.fromQueue(input), () => Effect.void),
      ),
    );
  }),
);

class SocketClosed extends Schema.TaggedError<SocketClosed>()("SocketClosed", {}) {}

it.live("closes the relay when a command write fails", () =>
  Effect.gen(function* () {
    const input = yield* Queue.unbounded<Uint8Array>();
    const channel = yield* DesktopBrowserChannel.makeFromInput(Stream.fromQueue(input), () =>
      Effect.fail(new SocketClosed()),
    );
    const key = { threadId: "thread-1", tabId: "tab-1" };
    yield* Queue.offer(
      input,
      new TextEncoder().encode(`${JSON.stringify({ type: "attached", ...key })}\n`),
    );
    yield* channel.awaitAttached(key, "5 seconds");
    const socket = new WebSocket(yield* channel.endpoint(key));
    yield* Effect.addFinalizer(() => Effect.sync(() => socket.close()));
    const closed = new Promise<void>((resolve) =>
      socket.addEventListener("close", () => resolve()),
    );
    yield* Effect.promise(
      () => new Promise<void>((resolve) => socket.addEventListener("open", () => resolve())),
    );

    // Playwright waits on this socket for the reply; a lost command must disconnect it.
    socket.send(JSON.stringify({ id: 1, method: "Page.getFrameTree" }));
    yield* Effect.promise(() => closed).pipe(Effect.timeout("2 seconds"));
  }).pipe(Effect.scoped),
);
