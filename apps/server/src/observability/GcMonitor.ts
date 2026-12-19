import * as NodePerfHooks from "node:perf_hooks";

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";

import * as Metrics from "./Metrics.ts";

type GcKind = "major" | "minor" | "incremental" | "weakcb";

type GcEntry = NodePerfHooks.PerformanceEntry & {
  readonly detail?: NodePerfHooks.NodeGCPerformanceDetail | null;
  readonly kind?: number;
};

const gcKind = (kind: number | undefined): GcKind | undefined => {
  switch (kind) {
    case NodePerfHooks.constants.NODE_PERFORMANCE_GC_MAJOR:
      return "major";
    case NodePerfHooks.constants.NODE_PERFORMANCE_GC_MINOR:
      return "minor";
    case NodePerfHooks.constants.NODE_PERFORMANCE_GC_INCREMENTAL:
      return "incremental";
    case NodePerfHooks.constants.NODE_PERFORMANCE_GC_WEAKCB:
      return "weakcb";
    default:
      return undefined;
  }
};

const gcDurationByKind = {
  major: Metric.withAttributes(Metrics.v8jsGcDuration, { "v8js.gc.type": "major" }),
  minor: Metric.withAttributes(Metrics.v8jsGcDuration, { "v8js.gc.type": "minor" }),
  incremental: Metric.withAttributes(Metrics.v8jsGcDuration, { "v8js.gc.type": "incremental" }),
  weakcb: Metric.withAttributes(Metrics.v8jsGcDuration, { "v8js.gc.type": "weakcb" }),
} as const;

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const context = yield* Effect.context<never>();
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        // GC callbacks run outside the Effect runtime, so they update the registry directly.
        const observer = new NodePerfHooks.PerformanceObserver((list) => {
          for (const entry of list.getEntries() as ReadonlyArray<GcEntry>) {
            const durationSeconds = entry.duration / 1000;
            Metrics.serverGcTimeTotal.updateUnsafe(durationSeconds, context);
            const kind = gcKind(entry.detail?.kind ?? entry.kind);
            if (kind === undefined) continue;
            gcDurationByKind[kind].updateUnsafe(durationSeconds, context);
          }
        });
        observer.observe({ entryTypes: ["gc"] });
        return observer;
      }),
      (observer) => Effect.sync(() => observer.disconnect()),
    );
  }),
);
