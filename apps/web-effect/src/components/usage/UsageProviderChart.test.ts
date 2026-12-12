import { afterEach, expect, it, vi } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { trackPlotPointer } from "./UsageProviderChart.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

// A 100 px plot: just what the mount reads and the listeners it adds.
const plot = (listening: Deferred.Deferred<void>) => {
  const listeners = new Map<string, (event: { clientX: number; clientY: number }) => void>();
  const node = {
    clientWidth: 100,
    clientHeight: 100,
    style: { setProperty: () => undefined },
    querySelector: () => null,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
    addEventListener: (
      type: string,
      listener: (event: { clientX: number; clientY: number }) => void,
    ) => {
      listeners.set(type, listener);
      if (listeners.has("mousemove") && listeners.has("mouseleave"))
        Deferred.doneUnsafe(listening, Effect.void);
    },
    removeEventListener: (type: string) => listeners.delete(type),
  };
  const moveTo = (clientX: number) => listeners.get("mousemove")?.({ clientX, clientY: 50 });
  return { node: node as unknown as HTMLElement, moveTo };
};

it.effect("hovers by the period count of the latest render, not the first", () =>
  Effect.gen(function* () {
    vi.stubGlobal("requestAnimationFrame", () => 1);
    vi.stubGlobal("cancelAnimationFrame", () => undefined);
    const listening = yield* Deferred.make<void>();
    const applied = yield* Deferred.make<void>();
    const hovered = yield* Queue.unbounded<number | null>();
    const { node, moveTo } = plot(listening);
    // The view switched from 3 days to 11 right after mounting.
    const changes = Stream.make({ count: 11 }).pipe(
      Stream.concat(Stream.fromEffect(Deferred.succeed(applied, undefined)).pipe(Stream.drain)),
      Stream.concat(Stream.never),
    );
    const fiber = yield* trackPlotPointer(node, { count: 3 }, changes).pipe(
      Stream.runForEach((index) => Queue.offer(hovered, index)),
      Effect.forkChild,
    );
    yield* Deferred.await(listening);
    yield* Deferred.await(applied);
    moveTo(50);
    expect(yield* Queue.take(hovered)).toBe(5);
    yield* Fiber.interrupt(fiber);
  }),
);

it.effect("keeps a resting pointer on the period under it when the period count changes", () =>
  Effect.gen(function* () {
    vi.stubGlobal("requestAnimationFrame", () => 1);
    vi.stubGlobal("cancelAnimationFrame", () => undefined);
    const listening = yield* Deferred.make<void>();
    const hovered = yield* Queue.unbounded<number | null>();
    const counts = yield* Queue.unbounded<{ readonly count: number }>();
    const { node, moveTo } = plot(listening);
    const fiber = yield* trackPlotPointer(node, { count: 90 }, Stream.fromQueue(counts)).pipe(
      Stream.runForEach((index) => Queue.offer(hovered, index)),
      Effect.forkChild,
    );
    yield* Deferred.await(listening);
    moveTo(75);
    expect(yield* Queue.take(hovered)).toBe(67);
    yield* Queue.offer(counts, { count: 7 });
    expect(yield* Queue.take(hovered)).toBe(5);
    yield* Queue.offer(counts, { count: 90 });
    expect(yield* Queue.take(hovered)).toBe(67);
    yield* Fiber.interrupt(fiber);
  }),
);
