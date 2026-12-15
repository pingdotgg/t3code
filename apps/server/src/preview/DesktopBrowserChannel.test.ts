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

it.live("detaches remaining tabs and closes CDP relays when the input stream stops", () =>
  Effect.gen(function* () {
    const input = yield* Queue.unbounded<Uint8Array>();
    const channel = yield* DesktopBrowserChannel.makeFromInput(
      Stream.fromQueue(input),
      () => Effect.void,
    );
    const send = (event: object) =>
      Queue.offer(input, new TextEncoder().encode(`${JSON.stringify(event)}\n`));

    const detachedEvents = yield* Queue.unbounded<DesktopBrowserChannel.DesktopTabKey>();
    yield* channel.detached.pipe(
      Stream.runForEach((key) => Queue.offer(detachedEvents, key)),
      Effect.forkScoped,
    );

    const tab1 = { threadId: "thread-1", tabId: "tab-1" };
    const tab2 = { threadId: "thread-1", tabId: "tab-2" };
    const tab3 = { threadId: "thread-2", tabId: "tab-3" };

    for (const key of [tab1, tab2, tab3]) {
      yield* send({ type: "attached", ...key });
      expect(yield* channel.awaitAttached(key, "5 seconds")).toBe(true);
    }

    const connectRelay = (key: DesktopBrowserChannel.DesktopTabKey) =>
      Effect.gen(function* () {
        const url = yield* channel.endpoint(key);
        const opened = yield* Deferred.make<void>();
        const closed = yield* Deferred.make<void>();
        const socket = yield* Effect.acquireRelease(
          Effect.sync(() => new WebSocket(url)),
          (ws) => Effect.sync(() => ws.close()),
        );
        socket.addEventListener("open", () => {
          Deferred.doneUnsafe(opened, Exit.void);
        });
        socket.addEventListener("close", () => {
          Deferred.doneUnsafe(closed, Exit.void);
        });
        yield* Deferred.await(opened);
        return closed;
      });

    const relay1Closed = yield* connectRelay(tab1);
    const relay2Closed = yield* connectRelay(tab2);

    // Explicit detach before channel shutdown must not double-publish when the stream closes.
    yield* send({ type: "detached", ...tab3 });
    expect(yield* Queue.take(detachedEvents)).toEqual(tab3);

    yield* Queue.shutdown(input);

    yield* Effect.all([Deferred.await(relay1Closed), Deferred.await(relay2Closed)], {
      concurrency: "unbounded",
    }).pipe(Effect.timeout("2 seconds"));

    const detachedOnClose = [
      yield* Queue.take(detachedEvents).pipe(Effect.timeout("2 seconds")),
      yield* Queue.take(detachedEvents).pipe(Effect.timeout("2 seconds")),
    ];
    expect(detachedOnClose).toEqual([tab1, tab2]);
    expect(yield* Queue.size(detachedEvents)).toBe(0);
    expect(yield* channel.isAttached(tab1)).toBe(false);
    expect(yield* channel.isAttached(tab2)).toBe(false);
    expect(yield* channel.isAttached(tab3)).toBe(false);
  }).pipe(Effect.scoped),
);
