import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Tracer from "effect/Tracer";
import { FetchHttpClient } from "effect/http";
import { OtlpExporter } from "effect/observability";
import { TestClock } from "effect/testing";
import { vi } from "vite-plus/test";

import {
  layer,
  nonInterferingTracer,
  RelayClientTracer,
  withLocalTracing,
  withRelayClientTracing,
} from "./relayTracing.ts";

function collectingTracer(spans: Array<string>): Tracer.Tracer {
  return Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        end(endTime, exit);
        spans.push(span.name);
      };
      return span;
    },
  });
}

describe("withRelayClientTracing", () => {
  it.effect("uses the product tracer only for relay operations", () =>
    Effect.gen(function* () {
      const userSpans: Array<string> = [];
      const productSpans: Array<string> = [];
      const userTracer = collectingTracer(userSpans);
      const productTracer = collectingTracer(productSpans);

      yield* Effect.void.pipe(Effect.withSpan("user.operation"), Effect.withTracer(userTracer));
      yield* Effect.void.pipe(
        Effect.withSpan("relay.operation"),
        withRelayClientTracing,
        Effect.provideService(RelayClientTracer, Option.some(productTracer)),
        Effect.withTracer(userTracer),
      );

      expect(userSpans).toEqual(["user.operation"]);
      expect(productSpans).toEqual(["relay.operation"]);
    }),
  );
});

describe("nonInterferingTracer", () => {
  it.effect("exports failure types without messages or frames", () =>
    Effect.gen(function* () {
      const exits: Array<Exit.Exit<unknown, unknown>> = [];
      const delegate = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (endTime, exit) => {
            end(endTime, exit);
            exits.push(exit);
          };
          return span;
        },
      });
      const failure = Object.assign(
        new Error("studio-mac could not establish a WebSocket connection.", {
          cause: new Error("connect ECONNREFUSED studio-mac.local"),
        }),
        { name: "ConnectionTransientError" },
      );

      failure.stack = "    at connect (/home/user/private.mjs:12:34)";

      yield* Effect.fail(failure).pipe(
        Effect.withSpan("relay.connection.attempt"),
        Effect.withTracer(nonInterferingTracer(delegate)),
        Effect.ignore,
      );

      const exit = exits[0];
      if (exit === undefined || !Exit.isFailure(exit)) throw new Error("expected a failed span");
      const exported = Cause.prettyErrors(exit.cause);
      expect(exported.map((error) => error.name)).toEqual(["ConnectionTransientError"]);
      const text = exported.map((error) => `${error.message}\n${error.stack}`).join("\n");
      expect(text).toContain("Caused by: Error");
      expect(text).not.toContain("studio-mac");
      expect(text).not.toContain("private.mjs");
    }),
  );
});

const testRelay = (isEnabled: () => boolean) =>
  layer(
    { tracesUrl: "https://traces.example.com", tracesDataset: "relay", tracesToken: "token" },
    { serviceName: "t3code-test", runtime: "node", serviceInstanceId: "id", client: "test" },
    { isEnabled },
  );

it.effect.each([true, false])("filters relay exports at flush (%s)", (enabledAtFlush) => {
  const fetchFn = vi.fn<typeof fetch>(async () => new Response(null, { status: 202 }));
  let enabled = true;
  return Effect.logWarning("private error detail").pipe(
    Effect.withSpan("relay.request", {
      attributes: {
        "url.full": "http://studio-mac.local:3773/api/threads?cursor=secret",
        "url.path": "/api/threads",
        "url.query": "cursor=secret",
        "server.address": "studio-mac.local",
        "server.port": 3773,
      },
    }),
    withRelayClientTracing,
    Effect.andThen(Effect.sync(() => (enabled = enabledAtFlush))),
    Layer.effectDiscard,
    Layer.provide(testRelay(() => enabled)),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetchFn)),
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnvRecord({ OTEL_RESOURCE_ATTRIBUTES: "host.name=private-host" }),
      ),
    ),
    Layer.build,
    Effect.scoped,
    Effect.andThen(
      Effect.sync(() => {
        expect(fetchFn).toHaveBeenCalledTimes(Number(enabledAtFlush));
        if (!enabledAtFlush) return;
        const sent = new TextDecoder().decode(fetchFn.mock.calls[0]?.[1]?.body as Uint8Array);
        expect(sent).toContain("/api/threads");
        expect(sent).not.toMatch(
          /studio-mac|cursor=secret|server\.port|private error detail|private-host/,
        );
      }),
    ),
  );
});

it.effect.each([-1, 60])("repairs relay spans across sleep and resync (%i min skew)", (minutes) =>
  Effect.gen(function* () {
    const date = "Fri, 18 Dec 2026 12:00:00 GMT";
    const serverMs = Date.parse(date);
    const skewMs = minutes * 60_000;
    const localMs = serverMs + skewMs;
    const clock = yield* Clock.Clock;
    let wallOffsetMs = skewMs;
    const batches: Array<unknown> = [];
    const capture: typeof fetch = async (_, init) => {
      batches.push(JSON.parse(new TextDecoder().decode(init?.body as Uint8Array)));
      return new Response(null, { status: 202, headers: batches.length === 1 ? { date } : {} });
    };
    yield* TestClock.setTime(serverMs);
    yield* Effect.gen(function* () {
      const flusher = yield* OtlpExporter.Flusher;
      yield* Effect.void.pipe(
        Effect.withSpan("untimed"),
        Effect.provideService(References.TracerTimingEnabled, false),
        withRelayClientTracing,
      );
      yield* flusher.flush.pipe(
        Effect.andThen(TestClock.adjust("50 millis")),
        Effect.withSpan("during-sync"),
        withRelayClientTracing,
      );
      yield* TestClock.adjust("6 minutes");
      yield* TestClock.adjust("50 millis").pipe(Effect.withSpan("timed"), withRelayClientTracing);
      yield* Effect.sync(() => {
        wallOffsetMs += 360_000;
      }).pipe(
        Effect.andThen(TestClock.adjust("50 millis")),
        Effect.withSpan("suspended"),
        withRelayClientTracing,
      );
      yield* Effect.void.pipe(Effect.withSpan("awake"), withRelayClientTracing);
      wallOffsetMs -= skewMs;
      yield* TestClock.adjust("50 millis").pipe(
        Effect.withSpan("resynced"),
        withRelayClientTracing,
      );
    }).pipe(
      Layer.effectDiscard,
      Layer.provide(
        Layer.merge(
          OtlpExporter.layerFlusher,
          testRelay(() => true),
        ),
      ),
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(Layer.succeed(FetchHttpClient.Fetch, capture)),
      Layer.build,
      Effect.scoped,
      Effect.provideService(Clock.Clock, {
        ...clock,
        currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe() + wallOffsetMs,
        currentTimeNanosUnsafe: () =>
          clock.currentTimeNanosUnsafe() + BigInt(wallOffsetMs) * 1_000_000n,
      }),
    );
    const span = (name: string, start: number, end: number) => ({
      name,
      startTimeUnixNano: String(BigInt(start) * 1_000_000n),
      endTimeUnixNano: String(BigInt(end) * 1_000_000n),
    });
    const batch = (...spans: Array<ReturnType<typeof span>>) => ({
      resourceSpans: [{ scopeSpans: [{ spans }] }],
    });
    expect(batches).toMatchObject([
      batch(span("untimed", localMs, localMs)),
      batch(span("during-sync", localMs, localMs + 50)),
      batch(
        span("timed", serverMs + 360_050, serverMs + 360_100),
        span("suspended", serverMs + 360_100, serverMs + 720_150),
        span("awake", serverMs + 720_150, serverMs + 720_150),
        span("resynced", serverMs + 720_150, serverMs + 720_200),
      ),
    ]);
  }),
);

describe("withLocalTracing", () => {
  it.effect("keeps local work inside a relay span off the product tracer", () =>
    Effect.gen(function* () {
      const localSpans: Array<string> = [];
      const productSpans: Array<string> = [];
      const localTracer = collectingTracer(localSpans);
      const productTracer = collectingTracer(productSpans);

      yield* Effect.void.pipe(
        Effect.withSpan("relay.connection.nested"),
        Effect.andThen(
          Effect.void.pipe(
            Effect.withSpan("sql.execute"),
            Effect.withSpan("ServerSecretStore.get"),
            withLocalTracing,
          ),
        ),
        Effect.withSpan("environment.orchestration.threadSnapshot"),
        withRelayClientTracing,
        Effect.provideService(RelayClientTracer, Option.some(productTracer)),
        Effect.withTracer(localTracer),
      );

      expect(productSpans).toEqual([
        "relay.connection.nested",
        "environment.orchestration.threadSnapshot",
      ]);
      expect(localSpans).toEqual(["sql.execute", "ServerSecretStore.get"]);
    }),
  );

  it.effect("preserves the local tracer across nested withRelayClientTracing calls", () =>
    Effect.gen(function* () {
      const localSpans: Array<string> = [];
      const productSpans: Array<string> = [];
      const localTracer = collectingTracer(localSpans);
      const productTracer = collectingTracer(productSpans);

      yield* Effect.void.pipe(
        Effect.withSpan("sql.execute"),
        withLocalTracing,
        withRelayClientTracing,
        Effect.withSpan("relay.outer"),
        withRelayClientTracing,
        Effect.provideService(RelayClientTracer, Option.some(productTracer)),
        Effect.withTracer(localTracer),
      );

      expect(localSpans).toEqual(["sql.execute"]);
      expect(productSpans).toEqual(["relay.outer"]);
    }),
  );
});
