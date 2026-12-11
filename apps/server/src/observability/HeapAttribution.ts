// @effect-diagnostics nodeBuiltinImport:off - only node:v8 exposes a heap reading cheap enough to take per span.
import * as NodeV8 from "node:v8";

import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Tracer from "effect/Tracer";

const MB = 1024 * 1024;
// Smaller growth is noise from concurrent fibers; an attribute on every span would bloat exports.
const SPAN_GROWTH_ATTRIBUTE_BYTES = 8 * MB;
const SPIKE_GROWTH_BYTES = 128 * MB;
const SPIKE_WINDOW_SAMPLES = 10;
const SPIKE_COOLDOWN_SAMPLES = 60;
const RECENT_SPANS = 32;
const REPORTED_SPANS = 8;

const readHeapUsed = () => NodeV8.getHeapStatistics().used_heap_size;
const ALWAYS_ENABLED =
  process.env.T3CODE_HEAP_ATTRIBUTION === "1" || process.env.T3CODE_HEAP_ATTRIBUTION === "true";

interface Growth {
  readonly name: string;
  readonly growthBytes: number;
}

/**
 * Heap growth is approximate: it includes other fibers' allocations and GC, so it names
 * suspects, not culprits. A spike lists what was open or just grew.
 */
export const make = Effect.fn("make")(function* (tracer: Tracer.Tracer, heapUsed?: () => number) {
  // Default off so normal runs pay zero per-span NodeV8.getHeapStatistics() calls and zero sampler overhead.
  if (!ALWAYS_ENABLED && heapUsed === undefined) {
    return { tracer, run: Effect.void as Effect.Effect<void, never, Scope.Scope> };
  }
  const readHeap = heapUsed ?? readHeapUsed;
  const open = new Map<
    Tracer.Span,
    { readonly name: string; readonly startHeap: number; readonly startTick: number }
  >();
  const recent: Array<Growth & { readonly endTick: number }> = [];
  const samples: Array<number> = [];
  const activitySignal = yield* Queue.sliding<void>(1);
  let cooldown = 0;
  let tick = 0;
  let samplerParked = !ALWAYS_ENABLED;
  let parkedMinHeap = readHeap();

  // Wake the 1s spike sampler only once heap grows by at least one span-attribution step.
  const noteHeapActivity = (heap: number) => {
    if (!samplerParked) return;
    if (heap < parkedMinHeap) {
      parkedMinHeap = heap;
      return;
    }
    if (heap - parkedMinHeap >= SPAN_GROWTH_ATTRIBUTE_BYTES) {
      samples.length = 0;
      samples.push(parkedMinHeap);
      samplerParked = false;
      Queue.offerUnsafe(activitySignal, undefined);
    }
  };

  const wrapped = Tracer.make({
    ...(tracer.context === undefined ? {} : { context: tracer.context }),
    span(options) {
      const span = tracer.span(options);
      const startHeap = readHeap();
      noteHeapActivity(startHeap);
      open.set(span, { name: options.name, startHeap, startTick: tick });
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        open.delete(span);
        const endHeap = readHeap();
        noteHeapActivity(endHeap);
        const growthBytes = endHeap - startHeap;
        if (growthBytes >= SPAN_GROWTH_ATTRIBUTE_BYTES) {
          span.attribute("memory.heap_growth_bytes", growthBytes);
          recent.push({ name: options.name, growthBytes, endTick: tick });
          if (recent.length > RECENT_SPANS) recent.shift();
        }
        end(endTime, exit);
      };
      return span;
    },
  });

  // Untraced: it runs every second and only emits a span when the heap spikes.
  const sample = Effect.fnUntraced(function* () {
    const heap = readHeap();
    tick++;
    samples.push(heap);
    if (samples.length > SPIKE_WINDOW_SAMPLES) samples.shift();
    if (cooldown > 0) {
      cooldown--;
      return;
    }
    const growthBytes = heap - Math.min(...samples);
    if (growthBytes < SPIKE_GROWTH_BYTES) return;
    cooldown = SPIKE_COOLDOWN_SAMPLES;
    const suspects = [
      // Spans open since before the window, such as subscriptions, would claim all of its growth.
      ...[...open.values()]
        .filter(({ startTick }) => tick - startTick <= samples.length)
        .map(({ name, startHeap }) => ({ name, growthBytes: heap - startHeap })),
      ...recent.filter(({ endTick }) => tick - endTick <= samples.length),
    ]
      .filter((suspect) => suspect.growthBytes >= SPAN_GROWTH_ATTRIBUTE_BYTES)
      .toSorted((left, right) => right.growthBytes - left.growthBytes)
      .slice(0, REPORTED_SPANS)
      .map(({ name, growthBytes }) => `${name} +${Math.round(growthBytes / MB)} MB`);
    recent.length = 0;
    // A span, not a log: this fiber starts before the server logger is provided.
    yield* Effect.void.pipe(
      Effect.withSpan("server.heap.spike", {
        root: true,
        level: "Warn",
        attributes: {
          heapUsedMb: Math.round(heap / MB),
          growthMb: Math.round(growthBytes / MB),
          suspects,
        },
      }),
    );
  });

  // Park at 0 wakeups/s unless heap grows by >= SPAN_GROWTH_ATTRIBUTE_BYTES (or T3CODE_HEAP_ATTRIBUTION=1).
  const run: Effect.Effect<void, never, Scope.Scope> = Effect.gen(function* () {
    while (true) {
      if (!ALWAYS_ENABLED && samplerParked) {
        yield* Queue.take(activitySignal);
      }
      yield* sample();
      if (!ALWAYS_ENABLED && samples.length >= SPIKE_WINDOW_SAMPLES) {
        const minSample = Math.min(...samples);
        const maxSample = Math.max(...samples);
        if (maxSample - minSample < SPAN_GROWTH_ATTRIBUTE_BYTES) {
          parkedMinHeap = samples.at(-1) ?? readHeap();
          samples.length = 0;
          samplerParked = true;
          continue;
        }
      }
      yield* Effect.sleep("1 second");
    }
  }).pipe(Effect.withTracer(wrapped), Effect.forkScoped, Effect.asVoid);

  return { tracer: wrapped, run };
});
