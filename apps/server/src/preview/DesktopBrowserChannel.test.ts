import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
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
      Effect.provideServiceEffect(
        DesktopBrowserChannel.DesktopBrowserChannel,
        DesktopBrowserChannel.makeFromInput(Stream.fromQueue(input), () => Effect.void),
      ),
    );
  }),
);

it.live("detaches remaining tabs and closes CDP relays when the desktop channel stops", () =>
  Effect.gen(function* () {
    const input = yield* Queue.unbounded<Uint8Array>();
    const channel = yield* DesktopBrowserChannel.makeFromInput(
      Stream.fromQueue(input),
      () => Effect.void,
    );
    const send = (event: object) =>
      Queue.offer(input, new TextEncoder().encode(`${JSON.stringify(event)}\n`));
    const detached = yield* Queue.unbounded<DesktopBrowserChannel.DesktopTabKey>();
    yield* channel.detached.pipe(
      Stream.runForEach((key) => Queue.offer(detached, key)),
      Effect.forkScoped,
    );

    const relayed = { threadId: "thread-1", tabId: "tab-1" };
    const idle = { threadId: "thread-1", tabId: "tab-2" };
    const gone = { threadId: "thread-2", tabId: "tab-3" };
    for (const key of [relayed, idle, gone]) {
      yield* send({ type: "attached", ...key });
      yield* channel.awaitAttached(key, "5 seconds");
    }

    const url = yield* channel.endpoint(relayed);
    const relayOpened = yield* Deferred.make<void>();
    const relayClosed = yield* Deferred.make<void>();
    const socket = yield* Effect.acquireRelease(
      Effect.sync(() => new WebSocket(url)),
      (ws) => Effect.sync(() => ws.close()),
    );
    socket.addEventListener("open", () => Deferred.doneUnsafe(relayOpened, Exit.void));
    socket.addEventListener("close", () => Deferred.doneUnsafe(relayClosed, Exit.void));
    yield* Deferred.await(relayOpened);

    yield* send({ type: "detached", ...gone });
    expect(yield* Queue.take(detached)).toEqual(gone);

    const pending = yield* channel
      .awaitAttached({ threadId: "thread-3", tabId: "tab-4" }, "1 hour")
      .pipe(Effect.forkChild);
    yield* Queue.shutdown(input);
    // Playwright's pending commands fail only once the relay socket closes.
    yield* Deferred.await(relayClosed);
    expect([yield* Queue.take(detached), yield* Queue.take(detached)]).toEqual([relayed, idle]);
    expect(yield* Queue.size(detached)).toBe(0);
    expect(yield* channel.isAttached(relayed)).toBe(false);
    expect(yield* channel.isAttached(idle)).toBe(false);
    // Nothing can attach over a closed channel, so waits end now instead of at their timeout.
    expect(yield* Fiber.join(pending)).toBe(false);
    expect(yield* channel.awaitAttached(relayed, "1 hour")).toBe(false);
  }).pipe(Effect.scoped),
);
