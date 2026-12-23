import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Metric from "effect/Metric";
import * as Function from "effect/Function";

import { compactMetricAttributes, outcomeFromExit } from "./Attributes.ts";

export const rpcRequestsTotal = Metric.counter("t3_rpc_requests_total", {
  description: "Total RPC requests handled by the websocket RPC server.",
  incremental: true,
});

export const rpcRequestDuration = Metric.timer("t3_rpc_request_duration", {
  description: "RPC request handling duration.",
});

export const orchestrationEventsProcessedTotal = Metric.counter(
  "t3_orchestration_events_processed_total",
  {
    description: "Total orchestration intent events processed by runtime reactors.",
    incremental: true,
  },
);

const orchestrationCommandsTotal = Metric.counter("t3_orchestration_commands_total", {
  description: "Total orchestration commands dispatched, by outcome.",
  incremental: true,
});

const orchestrationCommandDuration = Metric.timer("t3_orchestration_command_duration", {
  description: "Orchestration command handling duration, excluding thread dispatch lock wait.",
});

export const orchestrationCommandAckDuration = Metric.timer(
  "t3_orchestration_command_ack_duration",
  {
    description:
      "Time from before a command acquires its per-thread dispatch lock until its commit is " +
      "durable, including lock contention. Distinct from t3_orchestration_command_duration, " +
      "which excludes lock wait.",
  },
);

export const orchestrationEffectClaimsTotal = Metric.counter(
  "t3_orchestration_effect_claims_total",
  {
    description: "Total completed orchestration effect outbox claim attempts by result.",
    incremental: true,
  },
);

export const orchestrationEffectQueueWait = Metric.timer("t3_orchestration_effect_queue_wait", {
  description:
    "Time from an orchestration effect's temporal availability until claim, including same-thread blocking.",
});

// A failed batch (transport errors and 408/429/500/502/503/504 after 3 retries) is dropped with
// every push for the next 60 s, logged only at Debug. Incremental exports it as a monotonic counter.
export const otlpExportAttemptFailuresTotal = Metric.counter(
  "t3_otlp_export_attempt_failures_total",
  {
    description:
      "Failed OTLP export attempts by signal and reason. Retries count too, so a dropped batch counts up to four.",
    incremental: true,
  },
);

export const providerSessionsTotal = Metric.counter("t3_provider_sessions_total", {
  description: "Total provider session lifecycle operations.",
  incremental: true,
});

export const providerTurnsTotal = Metric.counter("t3_provider_turns_total", {
  description: "Total provider turn lifecycle operations.",
  incremental: true,
});

export const providerTurnDuration = Metric.timer("t3_provider_turn_duration", {
  description: "Time for the provider adapter to start a turn, not how long the turn runs.",
});

export const providerRuntimeEventsTotal = Metric.counter("t3_provider_runtime_events_total", {
  description: "Total canonical provider runtime events processed.",
  incremental: true,
});

// OTLP carries the unit, and Prometheus names the series by it: a unitless gauge gains `_ratio`.
export const serverResidentBytes = Metric.gauge("t3_server_resident_bytes", {
  description: "Resident memory of the server process.",
  attributes: { unit: "By" },
});

export const serverHeapUsedBytes = Metric.gauge("t3_server_heap_used_bytes", {
  description: "JavaScript heap in use by the server process.",
  attributes: { unit: "By" },
});

export const serverCpuUtilization = Metric.gauge("t3_server_cpu_utilization", {
  description: "CPU time the server used per second over the last sample; 1 is one full core.",
});

export const serverEventLoopUtilization = Metric.gauge("t3_server_event_loop_utilization", {
  description: "Share of the last sample the server's event loop spent busy.",
});

export const serverEventLoopDelayMax = Metric.gauge("t3_server_event_loop_delay_max", {
  description: "Longest event loop delay over the last sample.",
  attributes: { unit: "ms" },
});

export const runsTotal = Metric.counter("t3_runs_total", {
  description: "Runs that finished, by outcome. A later rollback does not count again.",
  incremental: true,
});

export const runDuration = Metric.timer("t3_run_duration", {
  description: "Wall time of a run, from when it started to its terminal status.",
});

export const runQueueWait = Metric.timer("t3_run_queue_wait", {
  description: "Time a run waited between being requested and starting.",
});

export const gitCommandsTotal = Metric.counter("t3_git_commands_total", {
  description: "Total git commands executed by the server runtime.",
  incremental: true,
});

export const gitCommandDuration = Metric.timer("t3_git_command_duration", {
  description: "Git command execution duration.",
});

export const terminalSessionsTotal = Metric.counter("t3_terminal_sessions_total", {
  description: "Total terminal sessions started.",
  incremental: true,
});

export const webhookDeliveriesTotal = Metric.counter("t3_webhook_deliveries_total", {
  description: "Webhook requests handled, by outcome and source.",
  incremental: true,
});

export const webhookDeliveryDuration = Metric.timer("t3_webhook_delivery_duration", {
  description: "Time to verify, log, and enqueue one webhook request.",
});

export const webhookHeldDelay = Metric.timer("t3_webhook_held_delay", {
  description:
    "Time between the relay receiving a webhook request and the environment handling it.",
});

export const webhookRunsTotal = Metric.counter("t3_webhook_runs_total", {
  description: "Runs started from webhook deliveries, by outcome.",
  incremental: true,
});

export const secretRequestsTotal = Metric.counter("t3_secret_requests_total", {
  description: "Secrets agents asked users for, by how each request ended.",
  incremental: true,
});

export const secretRefsConsumedTotal = Metric.counter("t3_secret_refs_consumed_total", {
  description: "Secret refs tools tried to use, by result.",
  incremental: true,
});

export const metricAttributes = (
  attributes: Readonly<Record<string, unknown>>,
): ReadonlyArray<[string, string]> => Object.entries(compactMetricAttributes(attributes));

export const increment = (
  metric: Metric.Metric<number, unknown>,
  attributes: Readonly<Record<string, unknown>>,
  amount = 1,
) => Metric.update(Metric.withAttributes(metric, metricAttributes(attributes)), amount);

export interface WithMetricsOptions {
  readonly counter?: Metric.Metric<number, unknown>;
  readonly timer?: Metric.Metric<Duration.Duration, unknown>;
  readonly attributes?:
    | Readonly<Record<string, unknown>>
    | (() => Readonly<Record<string, unknown>>);
  readonly outcomeAttributes?: (
    outcome: ReturnType<typeof outcomeFromExit>,
  ) => Readonly<Record<string, unknown>>;
}

const recordMetrics =
  /* Instrumentation must not create its own span for every recorded operation. */
  Effect.fnUntraced(function* (
    options: WithMetricsOptions,
    startedAt: bigint,
    exit: Exit.Exit<unknown, unknown>,
  ) {
    const duration = Duration.nanos((yield* Clock.monotonicTimeNanos) - startedAt);
    const baseAttributes =
      typeof options.attributes === "function" ? options.attributes() : (options.attributes ?? {});

    if (options.timer) {
      yield* Metric.update(
        Metric.withAttributes(options.timer, metricAttributes(baseAttributes)),
        duration,
      );
    }

    if (options.counter) {
      const outcome = outcomeFromExit(exit);
      yield* Metric.update(
        Metric.withAttributes(
          options.counter,
          metricAttributes({
            ...baseAttributes,
            outcome,
            ...(options.outcomeAttributes ? options.outcomeAttributes(outcome) : {}),
          }),
        ),
        1,
      );
    }
  });

// Monotonic timing ignores clock corrections; exit finalizers count interruptions.
const withMetricsImpl = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  options: WithMetricsOptions,
): Effect.Effect<A, E, R> =>
  Effect.flatMap(Clock.monotonicTimeNanos, (startedAt) =>
    Effect.onExit(effect, (exit) => recordMetrics(options, startedAt, exit)),
  );

export const withMetrics: {
  (
    options: WithMetricsOptions,
  ): <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  <A, E, R>(effect: Effect.Effect<A, E, R>, options: WithMetricsOptions): Effect.Effect<A, E, R>;
} = Function.dual(2, withMetricsImpl);

// Shaped as an `Effect.fn` combinator: the command is the instrumented function's argument.
export const withCommandMetrics = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  command: { readonly type: string },
): Effect.Effect<A, E, R> =>
  withMetrics(effect, {
    counter: orchestrationCommandsTotal,
    timer: orchestrationCommandDuration,
    attributes: { commandType: command.type },
  });

export const traceSpansWrittenTotal = Metric.counter("t3_trace_spans_written_total", {
  description: "Spans written to the local trace file.",
  incremental: true,
});

export const traceSpansSampledOutTotal = Metric.counter("t3_trace_spans_sampled_out_total", {
  description: "Routine spans skipped by local trace sampling.",
  incremental: true,
});

export const traceSpansDroppedTotal = Metric.counter("t3_trace_spans_dropped_total", {
  description: "Spans dropped because the in-memory trace buffer reached its byte cap.",
  incremental: true,
});

export const traceBytesWrittenTotal = Metric.counter("t3_trace_bytes_written_total", {
  description: "Bytes written to the local trace file.",
  attributes: { unit: "By" },
  incremental: true,
});

export const traceBufferHighWaterBytes = Metric.gauge("t3_trace_buffer_high_water_bytes", {
  description: "Largest in-memory trace buffer size observed.",
  attributes: { unit: "By" },
});

export const serverHeapTotalBytes = Metric.gauge("t3_server_heap_total_bytes", {
  description: "JavaScript heap allocated by the server process, including free space.",
  attributes: { unit: "By" },
});

export const serverExternalBytes = Metric.gauge("t3_server_external_bytes", {
  description: "Memory outside the JavaScript heap held by V8 objects, including array buffers.",
  attributes: { unit: "By" },
});

export const serverArrayBuffersBytes = Metric.gauge("t3_server_array_buffers_bytes", {
  description: "ArrayBuffer and SharedArrayBuffer memory; already included in external memory.",
  attributes: { unit: "By" },
});

export const serverHeapLimitBytes = Metric.gauge("t3_server_heap_limit_bytes", {
  description: "V8 heap size limit for the server process.",
  attributes: { unit: "By" },
});

export const serverHeapSpaceUsedBytes = Metric.gauge("t3_server_heap_space_used_bytes", {
  description: "Used bytes in one V8 heap space.",
  attributes: { unit: "By" },
});

export const serverHeapSpaceSizeBytes = Metric.gauge("t3_server_heap_space_size_bytes", {
  description: "Allocated bytes in one V8 heap space.",
  attributes: { unit: "By" },
});

export const v8jsGcDuration = Metric.histogram("v8js.gc.duration", {
  description: "Garbage collection duration by kind.",
  attributes: { unit: "s" },
  boundaries: [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10],
});

export const serverGcTimeTotal = Metric.counter("t3_server_gc_time_total", {
  description: "Cumulative time the server spent in garbage collection.",
  attributes: { unit: "s" },
  incremental: true,
});

export const retainedEntries = Metric.gauge("t3_server_retained_entries", {
  description: "Entries retained by a long-lived in-memory structure.",
});

export const retainedBytes = Metric.gauge("t3_server_retained_bytes", {
  description: "Approximate bytes retained by a long-lived in-memory structure.",
  attributes: { unit: "By" },
});
