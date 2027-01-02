import {
  diagnosticsHistorySinceTimestamp,
  mergeIncrementalDiagnosticsBuckets,
} from "@t3tools/client-runtime/state/server";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

interface HistoryInput {
  readonly windowMs: number;
  readonly bucketMs: number;
  readonly sinceTimestamp?: number | undefined;
}

interface History {
  readonly readAt: DateTime.Utc;
  readonly windowMs: number;
  readonly bucketMs: number;
  readonly retainedSampleCount: number;
  readonly buckets: ReadonlyArray<{
    readonly startedAt: DateTime.Utc;
    readonly endedAt: DateTime.Utc;
  }>;
  readonly incremental?: boolean | undefined;
}

/**
 * apps/web's diagnostics history polling: after the first read of a window, each read asks only
 * for the buckets since the last one and merges them in; a reply it cannot merge reads in full.
 */
export const incrementalHistory = <I extends HistoryInput, A extends History, E, R>(
  read: (input: I) => Effect.Effect<A, E, R>,
) => {
  const last = new Map<string, A>();
  return (input: I) =>
    Effect.gen(function* () {
      const key = `${input.windowMs}:${input.bucketMs}`;
      const previous = Option.fromNullishOr(last.get(key));
      const sinceTimestamp = diagnosticsHistorySinceTimestamp(previous, input);
      const incoming = yield* read(
        sinceTimestamp === undefined ? input : { ...input, sinceTimestamp },
      );
      const merged = mergeIncrementalDiagnosticsBuckets(previous, incoming);
      const full =
        incoming.incremental !== true
          ? incoming
          : merged !== null
            ? { ...incoming, buckets: merged, incremental: false }
            : yield* read(input);
      last.set(key, full);
      return full;
    });
};
