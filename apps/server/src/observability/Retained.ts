import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Metric from "effect/Metric";
import * as PubSub from "effect/PubSub";
import type * as Scope from "effect/Scope";

import { retainedBytes, retainedEntries } from "./Metrics.ts";

export interface RetainedReaders {
  readonly entries?: () => number;
  readonly bytes?: () => number;
}

export type RetainedAttributes = Readonly<Record<string, string>>;

const attributesFor = (structure: string, attributes: RetainedAttributes | undefined) => ({
  structure,
  ...attributes,
});

export const entriesMetric = (structure: string, attributes?: RetainedAttributes) =>
  Metric.withAttributes(retainedEntries, attributesFor(structure, attributes));

export const bytesMetric = (structure: string, attributes?: RetainedAttributes) =>
  Metric.withAttributes(retainedBytes, attributesFor(structure, attributes));

/** Registers a gauge whose value is read from the structure at snapshot/export time. */
export const registerGauge = <Input, State>(
  metric: Metric.Metric<Input, State>,
  context: Context.Context<never>,
  read: () => State,
): Metric.Registration =>
  Metric.registerUnsafe(metric, context, {
    get: () => read(),
    update: () => {},
    modify: () => {},
  });

const registerReader = Effect.fn("Retained.registerReader")(function* (
  metric: Metric.Metric<number, Metric.GaugeState<number>>,
  read: () => number,
) {
  const context = yield* Effect.context<never>();
  return yield* Effect.acquireRelease(
    Effect.sync(() => registerGauge(metric, context, () => ({ value: read() }))),
    (registration) => Effect.sync(() => registration.remove()),
  );
});

/**
 * Pull gauges keep the hot paths untouched: the registry reads the structure only when metrics
 * are snapshotted or exported. The returned effect owns the registrations for its scope.
 */
export const register = Effect.fn("Retained.register")(function* (
  structure: string,
  readers: RetainedReaders,
  attributes?: RetainedAttributes,
) {
  if (readers.entries !== undefined) {
    yield* registerReader(entriesMetric(structure, attributes), readers.entries);
  }
  if (readers.bytes !== undefined) {
    yield* registerReader(bytesMetric(structure, attributes), readers.bytes);
  }
});

/** Queue depth of a named PubSub. Effect exposes it as an O(1) synchronous read. */
export const registerPubSub = <A>(
  structure: string,
  pubsub: PubSub.PubSub<A>,
  attributes?: RetainedAttributes,
): Effect.Effect<void, never, Scope.Scope> =>
  register(structure, { entries: () => PubSub.sizeUnsafe(pubsub) }, attributes);
