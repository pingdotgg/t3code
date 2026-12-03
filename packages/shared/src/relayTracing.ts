import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { identity } from "effect/Function";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Tracer from "effect/Tracer";
import { HttpClient, HttpClientResponse } from "effect/http";
import { OtlpSerialization, OtlpTracer } from "effect/observability";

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
  "@t3tools/shared/relayTracing/RelayClientTracer",
  {
    defaultValue: () => Option.none<Tracer.Tracer>(),
  },
) {}

class LocalTracer extends Context.Reference("@t3tools/shared/relayTracing/LocalTracer", {
  defaultValue: () => Option.none<Tracer.Tracer>(),
}) {}

/** Export only T3 Connect spans; wrap local work with {@link withLocalTracing}. */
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
  const name =
    typeof value === "object" && value !== null && "name" in value && typeof value.name === "string"
      ? value.name
      : "Error";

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

const noop = () => {};

const DISABLED_SPAN_STATUS: Tracer.SpanStatus = Object.freeze({
  _tag: "Ended",
  startTime: 0n,
  endTime: 0n,
  exit: Exit.succeed(undefined),
});

const DISABLED_SPAN_ATTRIBUTES: ReadonlyMap<string, unknown> = new Map();
const DISABLED_SPAN_LINKS: ReadonlyArray<Tracer.SpanLink> = Object.freeze([]);

// Shared ended no-op span for disabled tracing so `Effect.fn` skips per-span allocation
// and `DisablePropagation` prevents it from suppressing nested local spans.
export const DISABLED_SPAN: Tracer.Span = Object.freeze({
  _tag: "Span",
  name: "noop",
  spanId: "0000000000000000",
  traceId: "00000000000000000000000000000000",
  parent: Option.none(),
  annotations: Context.make(Tracer.DisablePropagation, true),
  status: DISABLED_SPAN_STATUS,
  attributes: DISABLED_SPAN_ATTRIBUTES,
  links: DISABLED_SPAN_LINKS,
  sampled: false,
  kind: "internal",
  end: noop,
  attribute: noop,
  event: noop,
  addLinks: noop,
});

export function nonInterferingTracer(delegate: Tracer.Tracer): Tracer.Tracer {
  return Tracer.make({
    span(options) {
      const span = delegate.span(options);
      if (span.status._tag === "Ended") {
        return span;
      }
      const originalEnd = span.end;
      const originalAttribute = span.attribute;
      span.end = (endTime, exit) => {
        try {
          originalEnd.call(span, endTime, traceSafeExit(exit));
        } catch {}
      };
      span.attribute = (key, value) => {
        if (!REQUEST_ADDRESS_ATTRIBUTES.has(key)) originalAttribute.call(span, key, value);
      };
      // Effect adds raw logs to span events.
      span.event = noop;
      return span;
    },
    ...(delegate.context ? { context: delegate.context } : {}),
  });
}

/** A batch queued before an opt-out is dropped when its turn to be sent comes. */
const layerSendWhile = (isEnabled: () => boolean) =>
  Layer.effect(
    HttpClient.HttpClient,
    Effect.map(
      HttpClient.HttpClient,
      HttpClient.transform((send, request) =>
        isEnabled()
          ? send
          : Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response(null, { status: 202 })),
            ),
      ),
    ),
  );

/** Spans started while `isEnabled` says no stay local instead of being exported. */
function gatedTracer(delegate: Tracer.Tracer, isEnabled: () => boolean): Tracer.Tracer {
  return Tracer.make({
    span: (options) => (isEnabled() ? delegate.span(options) : DISABLED_SPAN),
    ...(delegate.context ? { context: delegate.context } : {}),
  });
}

export function layer(
  config: RelayClientTracingConfig | null,
  resource: RelayClientTracingResource,
  options?: { readonly isEnabled?: () => boolean },
): Layer.Layer<never, never, HttpClient.HttpClient> {
  if (config === null) {
    return Layer.succeed(RelayClientTracer, Option.none());
  }

  const layerTracer = OtlpTracer.layer({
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
    Layer.provide(OtlpSerialization.layerJson),
    // An operator's OTEL_RESOURCE_ATTRIBUTES describe their machines for their own receiver.
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({}))),
    options?.isEnabled ? Layer.provide(layerSendWhile(options.isEnabled)) : identity,
  );

  return Layer.effect(
    RelayClientTracer,
    Tracer.Tracer.pipe(
      Effect.map(nonInterferingTracer),
      Effect.map((tracer) =>
        options?.isEnabled ? gatedTracer(tracer, options.isEnabled) : tracer,
      ),
      Effect.asSome,
    ),
  ).pipe(Layer.provide(layerTracer));
}
