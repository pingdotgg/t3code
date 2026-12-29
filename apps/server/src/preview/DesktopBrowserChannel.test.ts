import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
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

it.effect("ends a reveal wait once every client following previews declined that request", () =>
  Effect.gen(function* () {
    const input = yield* Queue.unbounded<Uint8Array>();
    yield* Effect.gen(function* () {
      const channel = yield* DesktopBrowserChannel.DesktopBrowserChannel;
      const key = { threadId: "thread-1", tabId: "tab-1" };
      let sentinels = 0;
      const send = (event: object) =>
        Queue.offer(input, new TextEncoder().encode(`${JSON.stringify(event)}\n`));
      // The channel reads in order, so an attach seen after it means earlier events were applied.
      const applied = Effect.gen(function* () {
        const sentinel = { threadId: key.threadId, tabId: `sentinel-${(sentinels += 1)}` };
        yield* send({ type: "attached", ...sentinel });
        yield* channel.awaitAttached(sentinel, "5 seconds");
      });

      const alone = yield* channel
        .awaitRevealDeclined(key, "request-1", () => 1)
        .pipe(Effect.forkChild);
      const withPhone = yield* channel
        .awaitRevealDeclined(key, "request-1", () => 2)
        .pipe(Effect.forkChild);
      yield* send({ type: "revealDeclined", ...key, requestId: "request-0" });
      yield* applied;
      expect(alone.pollUnsafe()).toBeUndefined();

      yield* send({ type: "revealDeclined", ...key, requestId: "request-1" });
      yield* Fiber.join(alone);
      yield* applied;
      // A client that never declines, such as a phone, keeps the wait for its viewer.
      expect(withPhone.pollUnsafe()).toBeUndefined();
      yield* Fiber.interrupt(withPhone);

      // A report that arrived before the wait began still counts.
      yield* channel.awaitRevealDeclined(key, "request-1", () => 1);
    }).pipe(
      Effect.provideServiceEffect(
        DesktopBrowserChannel.DesktopBrowserChannel,
        DesktopBrowserChannel.makeFromInput(Stream.fromQueue(input), () => Effect.void),
      ),
    );
  }),
);
