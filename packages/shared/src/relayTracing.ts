import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Tracer from "effect/Tracer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as OtlpExporter from "effect/observability/OtlpExporter";
import * as OtlpSerialization from "effect/observability/OtlpSerialization";
import * as OtlpTracer from "effect/observability/OtlpTracer";
import { scrubErrorTag } from "./telemetryScrub.ts";

export interface RelayClientTracingConfig {
  readonly tracesUrl: string;
  readonly tracesDataset: string;
  readonly tracesToken: string;
}

export interface RelayClientTracingResource {
  readonly serviceName: string;
  readonly serviceVersion?: string;
  readonly runtime: string;
  readonly serviceInstanceId: string;
  readonly client: string;
  readonly component?: string;
  readonly attributes?: Readonly<Record<string, string>> | undefined;
}

export class RelayClientTracer extends Context.Reference(
  "@t2code/shared/relayTracing/RelayClientTracer",
  {
    defaultValue: () => Option.none<Tracer.Tracer>(),
  },
) {}

class LocalTracer extends Context.Reference("@t2code/shared/relayTracing/LocalTracer", {
  defaultValue: () => Option.none<Tracer.Tracer>(),
}) {}

/**
 * Exports every span `effect` creates through the product tracer. Use it only
 * around T2 Connect work; wrap local work inside it with
 * {@link withLocalTracing} so it stays off the product tracer.
 */
export const withRelayClientTracing = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  RelayClientTracer.pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => effect,
        onSome: (tracer) =>
          Tracer.Tracer.pipe(
            Effect.flatMap((local) =>
              effect.pipe(
                Effect.provideService(Tracer.Tracer, tracer),
                Effect.provideService(LocalTracer, Option.some(local)),
              ),
            ),
          ),
      }),
    ),
  );

/** Keep local work in the local trace without exporting machine details through relay spans. */
export const withLocalTracing = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  LocalTracer.pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => effect,
        onSome: (local) => effect.pipe(Effect.provideService(Tracer.Tracer, local)),
      }),
    ),
  );

// Relay exports keep error types. Messages and stacks can contain customer data.
function traceSafeError(value: unknown, seen = new WeakSet<object>()): Error {
  const name = scrubErrorTag(
    typeof value === "object" && value !== null && "name" in value ? value.name : undefined,
  );

  let cause: Error | undefined;
  if (typeof value === "object" && value !== null && !seen.has(value)) {
    seen.add(value);
    if ("cause" in value && value.cause !== undefined) {
      cause = traceSafeError(value.cause, seen);
    }
  }

  const error = new Error(name, cause ? { cause } : undefined);
  error.name = name;
  error.stack = cause ? `${name}\nCaused by: ${cause.stack}` : name;
  return error;
}

function traceSafeExit(exit: Exit.Exit<unknown, unknown>): Exit.Exit<unknown, unknown> {
  if (Exit.isSuccess(exit)) {
    return exit;
  }
  return Exit.failCause(
    Cause.fromReasons(
      exit.cause.reasons.map((reason) => {
        if (Cause.isFailReason(reason)) {
          return Cause.makeFailReason(traceSafeError(reason.error));
        }
        if (Cause.isDieReason(reason)) {
          return Cause.makeDieReason(traceSafeError(reason.defect));
        }
        return reason;
      }),
    ),
  );
}

// Relay-traced requests can target a user's machine, including over LAN or Tailscale.
const REQUEST_ADDRESS_ATTRIBUTES = new Set([
  "url.full",
  "url.query",
  "server.address",
  "server.port",
]);

const SECOND_NS = 1_000_000_000n;
const MAX_SPAN_AGE_NS = 24n * 60n * 60n * SECOND_NS;

/** The default clock uses device time. {@link layer} supplies a clock calibrated from upload responses. */
export function nonInterferingTracer(
  delegate: Tracer.Tracer,
  time = relayClock(Clock.Clock.defaultValue()),
): Tracer.Tracer {
  return Tracer.make({
    span(options) {
      // Measure age on the device clock before applying the server offset to both endpoints.
      const ticks = time.monotonicNanos();
      const local = time.localNanos();
      const started = time.now(ticks, local);
      const originalStart = options.startTime ?? 0n;
      const age = local - originalStart;
      const startTime =
        originalStart <= 0n || age < 0n || age > MAX_SPAN_AGE_NS ? started : started - age;
      const shift = startTime - originalStart;
      const span = delegate.span(
        startTime === options.startTime ? options : { ...options, startTime },
      );
      const end = span.end.bind(span);
      const attribute = span.attribute.bind(span);
      span.end = (endTime, exit) => {
        try {
          // Use the same shift for both ends, including Effect's 0/0 when timing is disabled.
          let safeEnd = (endTime ?? 0n) + shift;
          // Monotonic time can pause during suspend, so accept the wall clock when it is later.
          const ticksNow = time.monotonicNanos();
          const elapsed = started + (ticksNow - ticks);
          const wall = time.now(ticksNow);
          const finished = wall > elapsed ? wall : elapsed;
          if (safeEnd < startTime || safeEnd > finished) {
            safeEnd = finished < startTime ? startTime : finished;
          }
          if (shift !== 0n || safeEnd !== endTime) attribute("t3code.timestamp_corrected", true);
          end(safeEnd, traceSafeExit(exit));
        } catch {}
      };
      span.attribute = (key, value) => {
        if (!REQUEST_ADDRESS_ATTRIBUTES.has(key)) attribute(key, value);
      };
      // Effect adds raw logs to span events.
      span.event = () => {};
      return span;
    },
    ...(delegate.context ? { context: delegate.context } : {}),
  });
}

function relayClock(clock: Clock.Clock) {
  let correction: { originNs: bigint; offsetNs: bigint; maxOffsetNs: bigint } | undefined;
  return {
    monotonicNanos: () => clock.monotonicTimeNanosUnsafe(),
    localNanos: () => clock.currentTimeNanosUnsafe(),
    now(ticks: bigint, local = clock.currentTimeNanosUnsafe()) {
      if (!correction) return local;
      const drift = local - ticks - correction.originNs;
      if (drift <= -SECOND_NS || drift >= SECOND_NS) {
        if (drift >= correction.offsetNs - SECOND_NS && drift <= correction.maxOffsetNs) {
          correction = undefined;
          return local;
        }
        // Sleep can explain a forward jump, but a backward step changes the remaining skew.
        if (drift < 0n) {
          correction.offsetNs -= drift;
          correction.maxOffsetNs -= drift;
        }
        correction.originNs = local - ticks;
      }
      return local + correction.offsetNs;
    },
    observe(response: HttpClientResponse.HttpClientResponse, sentMs: number) {
      const date = response.headers.date;
      if (response.status < 200 || response.status >= 300 || !date) return;
      const serverMs = Date.parse(date);
      const receivedMs = clock.currentTimeMillisUnsafe();
      // A device can sleep during an upload. Don't learn a stale Date on resume.
      if (receivedMs < sentMs || receivedMs - sentMs > 30_000) return;
      if (!Number.isFinite(serverMs) || serverMs < Date.UTC(2025, 0, 1)) return;
      // HTTP Date is truncated to seconds and can be generated anywhere in the round trip.
      const offsetMs = serverMs - receivedMs;
      const maxOffsetMs = serverMs + 1_000 - sentMs;
      if (offsetMs < 1_000 && maxOffsetMs > -1_000) {
        correction = undefined;
        return;
      }
      correction = {
        originNs: BigInt(receivedMs) * 1_000_000n - clock.monotonicTimeNanosUnsafe(),
        offsetNs: BigInt(offsetMs) * 1_000_000n,
        maxOffsetNs: BigInt(maxOffsetMs) * 1_000_000n,
      };
    },
  };
}

/**
 * Whether relay traces may leave, as numbered intervals. An interval ends for good when consent
 * is withdrawn, so nothing recorded in it can be sent after consent returns.
 */
export interface RelayTracingConsent {
  /** The current interval, or null while tracing is not allowed. */
  readonly current: () => number | null;
  /** Call right after an input of `isAllowed` changes, so a short opt-out is not missed. */
  readonly update: () => void;
}

export function makeConsent(isAllowed: () => boolean): RelayTracingConsent {
  let interval = 0;
  // Every denied read ends the interval, so an input changed without `update` still counts.
  const current = () => {
    if (isAllowed()) return interval;
    interval += 1;
    return null;
  };
  return { current, update: current };
}

export function layer(
  config: RelayClientTracingConfig | null,
  resource: RelayClientTracingResource,
  options?: { readonly consent?: RelayTracingConsent },
): Layer.Layer<never, never, HttpClient.HttpClient> {
  if (config === null) {
    return Layer.succeed(RelayClientTracer, Option.none());
  }
  const consent = options?.consent ?? { current: () => 0, update: () => {} };

  const makeTracer = OtlpTracer.make({
    url: config.tracesUrl,
    headers: {
      Authorization: `Bearer ${config.tracesToken}`,
      "X-Axiom-Dataset": config.tracesDataset,
    },
    resource: {
      serviceName: resource.serviceName,
      serviceVersion: resource.serviceVersion,
      attributes: {
        "service.namespace": "t3code",
        "service.instance.id": resource.serviceInstanceId,
        "service.runtime": resource.runtime,
        "t3code.component": resource.component ?? "relay-client",
        "t3code.client.surface": resource.client,
        ...resource.attributes,
      },
    },
  }).pipe(
    // An operator's OTEL_RESOURCE_ATTRIBUTES describe their machines for their own receiver.
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnvRecord({})),
  );

  return Layer.effect(
    RelayClientTracer,
    Effect.gen(function* () {
      const context = yield* Effect.context<
        HttpClient.HttpClient | OtlpExporter.Flusher | OtlpSerialization.OtlpSerialization
      >();
      const layerScope = yield* Effect.scope;
      const client = Context.get(context, HttpClient.HttpClient);
      const clock = yield* Clock.Clock;
      const time = relayClock(clock);

      // One exporter per interval. Its queue, sends and retries leave only while its interval
      // is the current one, so an opt-out drops them even when consent returns before they run.
      let exporter: { readonly interval: number; readonly tracer: Tracer.Tracer } | undefined;
      let exporterScope: Scope.Closeable | undefined;
      const tracerFor = (interval: number) => {
        if (exporter?.interval === interval) return exporter.tracer;
        if (exporterScope) Effect.runForkWith(context)(Scope.close(exporterScope, Exit.void));
        exporterScope = Scope.forkUnsafe(layerScope);
        const gatedClient = HttpClient.transform(client, (send, request) => {
          if (consent.current() !== interval) {
            return Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response(null, { status: 202 })),
            );
          }
          const sentMs = clock.currentTimeMillisUnsafe();
          return Effect.tap(send, (response) => Effect.sync(() => time.observe(response, sentMs)));
        });
        const tracer = makeTracer.pipe(
          Effect.map((delegate) => nonInterferingTracer(delegate, time)),
          Effect.provideService(Scope.Scope, exporterScope),
          Effect.provideService(HttpClient.HttpClient, gatedClient),
          Effect.runSyncWith(context),
        );
        exporter = { interval, tracer };
        return tracer;
      };

      return Option.some(
        Tracer.make({
          // Spans started without consent stay local.
          span: (spanOptions) => {
            const interval = consent.current();
            return interval === null
              ? Tracer.nativeTracer.span(spanOptions)
              : tracerFor(interval).span(spanOptions);
          },
        }),
      );
    }),
  ).pipe(Layer.provide(Layer.mergeAll(OtlpSerialization.layerJson, OtlpExporter.layerFlusher)));
}
