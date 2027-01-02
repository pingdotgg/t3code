import { expect, it, vi } from "@effect/vitest";
import * as NodeZlib from "node:zlib";
import { ROUTINE_ATTRIBUTE } from "@t3tools/shared/routineSpan";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as OtlpExporter from "effect/observability/OtlpExporter";
import * as OtlpSerialization from "effect/observability/OtlpSerialization";
import type * as OtlpTracer from "effect/observability/OtlpTracer";
import { makeBrowserTraceExporter } from "./browserTraceExporter";

const memoryStorage = () => {
  const items = new Map<string, string>();
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
  };
};

const setup = Effect.fnUntraced(function* (
  respond: (attempt: number) => Effect.Effect<number>,
  storage = memoryStorage(),
) {
  const requests: Array<HttpClientRequest.HttpClientRequest> = [];
  const sent = yield* Deferred.make<void>();
  const http = HttpClient.make((request) =>
    Effect.gen(function* () {
      requests.push(request);
      yield* Deferred.succeed(sent, undefined);
      const status = yield* respond(requests.length);
      return HttpClientResponse.fromWeb(request, new Response(null, { status }));
    }),
  );
  let update!: Parameters<Parameters<typeof makeBrowserTraceExporter>[0]["subscribe"]>[0];
  let pageHidden!: (hidden: boolean) => void;
  const tracer = yield* makeBrowserTraceExporter({
    url: "http://localhost/api/observability/v1/traces",
    resource: { serviceName: "test" },
    exportIntervalMs: 1000,
    subscribe: (listener) => {
      update = listener;
      return () => {};
    },
    subscribePageHidden: (listener) => {
      pageHidden = listener;
      return () => {};
    },
    storage,
  }).pipe(
    Effect.provideService(HttpClient.HttpClient, http),
    Effect.provide(OtlpSerialization.layerJson),
  );

  function routine(name: string) {
    const span = tracer.span({
      name,
      startTime: 0n,
      parent: Option.none(),
      annotations: Context.empty(),
      links: [],
      kind: "internal",
      sampled: true,
      root: true,
    });
    span.attribute(ROUTINE_ATTRIBUTE, true);
    return span;
  }
  const spans = () =>
    requests.flatMap(({ body, headers }) => {
      if (body._tag !== "Uint8Array") throw new Error("Expected OTLP bytes");
      const bytes =
        headers["content-encoding"] === "gzip" ? NodeZlib.gunzipSync(body.body) : body.body;
      const json: OtlpTracer.TraceData = JSON.parse(new TextDecoder().decode(bytes));
      return json.resourceSpans.flatMap((resource) =>
        resource.scopeSpans.flatMap((scope) => scope.spans),
      );
    });
  const { flush } = yield* OtlpExporter.Flusher;
  return { requests, sent, update, pageHidden, routine, spans, flush };
});

const local = { gzip: true, sampleRoutineSpans: true };
const legacy = { gzip: false, sampleRoutineSpans: false };

it.effect("waits for stable recovery and samples queued routine work before gzip encoding", () =>
  Effect.gen(function* () {
    const { routine, requests, sent, spans, update } = yield* setup(() => Effect.succeed(204));
    const fast = routine("fast");
    fast.end(1n, Exit.void);
    const event = routine("event");
    event.event("sample", 1n);
    event.end(2n, Exit.void);
    routine("slow").end(10_000_000n, Exit.void);
    routine("failed").end(1n, Exit.fail("failed"));
    routine("interrupted").end(1n, Exit.interrupt());
    yield* TestClock.adjust(2000);
    update(local);
    yield* TestClock.adjust(500);
    update(null);
    update(local);
    yield* TestClock.adjust(749);
    expect(requests).toHaveLength(0);
    yield* TestClock.adjust(1);
    yield* Deferred.await(sent);
    expect(requests[0]?.headers["content-encoding"]).toBe("gzip");
    expect(spans().map((span) => span.name)).toEqual([
      ...(fast.spanId.endsWith("00") ? ["fast"] : []),
      "event",
      "slow",
      "failed",
      "interrupted",
    ]);
  }).pipe(Effect.provide(OtlpExporter.layerFlusher)),
);

it.effect(
  "bounds offline work, keeps failures first and serializes uploads even across retries",
  () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      const { routine, requests, spans, update, flush } = yield* setup((attempt) =>
        attempt === 1 ? Deferred.await(release).pipe(Effect.as(503)) : Effect.succeed(204),
      );
      routine("important").end(1n, Exit.fail("boom"));
      for (let i = 0; i < 600; i++) routine("fast").end(1n, Exit.void);
      update(legacy);
      yield* TestClock.adjust(5000);
      expect(requests).toHaveLength(1);
      expect(requests[0]?.headers["content-encoding"]).toBeUndefined();
      expect(spans()[0]?.name).toBe("important");
      update(null);
      yield* Deferred.succeed(release, undefined);
      yield* TestClock.adjust(5000);
      expect(requests).toHaveLength(1);
      update(legacy);
      yield* TestClock.adjust(2000);
      yield* flush;
      for (let i = 1; i < 8; i++) {
        yield* TestClock.adjust(1000);
        yield* flush;
      }
      expect(spans()[64]?.name).toBe("important");
      expect(new Set(spans().map((span) => span.spanId)).size).toBe(512);
    }).pipe(Effect.provide(OtlpExporter.layerFlusher)),
);

it.effect("honors the reconnected server's policy if the connection drops during gzip", () =>
  Effect.gen(function* () {
    const { requests, routine, sent, spans, update } = yield* setup(() => Effect.succeed(204));
    update(local);
    vi.stubGlobal(
      "CompressionStream",
      class extends CompressionStream {
        constructor(format: CompressionFormat) {
          super(format);
          update(null);
          update(legacy);
        }
      },
    );
    try {
      const span = routine("slow");
      span.attribute("detail", "x".repeat(1024));
      span.end(10_000_000n, Exit.void);
      yield* TestClock.adjust(1750);
      yield* Deferred.await(sent);
      expect(requests[0]?.headers["content-encoding"]).toBeUndefined();
      expect(spans().map((span) => span.name)).toEqual(["slow"]);
    } finally {
      vi.unstubAllGlobals();
    }
  }).pipe(Effect.provide(OtlpExporter.layerFlusher)),
);

it.effect("flushes multiple batches on close before the first scheduled upload", () =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const { requests, routine, spans, update } = yield* Scope.provide(scope)(
      setup(() => Effect.succeed(204)),
    );
    update(legacy);
    yield* TestClock.adjust(750);
    for (let i = 0; i < 130; i++) routine("queued").end(1n, Exit.void);
    expect(requests).toHaveLength(0);
    yield* Scope.close(scope, Exit.void);
    expect(requests).toHaveLength(3);
    expect(new Set(spans().map((span) => span.spanId)).size).toBe(130);
  }).pipe(Effect.provide(OtlpExporter.layerFlusher)),
);

it.effect("stores queued and in-flight uploads on pagehide and sends them on the next load", () =>
  Effect.gen(function* () {
    const storage = memoryStorage();
    const unload = yield* Deferred.make<void>();
    const first = yield* setup(() => Deferred.await(unload).pipe(Effect.as(204)), storage);
    first.update(legacy);
    yield* TestClock.adjust(750);
    first.routine("in-flight").end(10_000_000n, Exit.void);
    yield* TestClock.adjust(1000);
    yield* Deferred.await(first.sent);
    for (let i = 0; i < 70; i++) first.routine("queued").end(10_000_000n, Exit.void);
    first.pageHidden(true);
    const storedOnHide = storage.items.size;

    const next = yield* setup(() => Effect.succeed(204), storage);
    // Both exporters share a flusher, so the first upload must settle before either shuts down.
    yield* Effect.addFinalizer(() => Deferred.succeed(unload, undefined));
    expect(storedOnHide).toBe(1);
    next.update(legacy);
    yield* TestClock.adjust(750);
    yield* Deferred.await(next.sent);
    yield* TestClock.adjust(0);
    expect(storage.items.size).toBe(0);
    const names = next.spans().map((span) => span.name);
    expect(names.filter((name) => name === "in-flight")).toHaveLength(1);
    expect(names.filter((name) => name === "queued")).toHaveLength(70);
  }).pipe(Effect.provide(OtlpExporter.layerFlusher)),
);

it.effect("keeps a Tailscale approval link out of uploaded failures", () =>
  Effect.gen(function* () {
    const { routine, sent, spans, update } = yield* setup(() => Effect.succeed(204));
    const error = new Error("Open https://login.tailscale.com/a/approval-secret to continue.");
    routine("ssh").end(1n, Exit.die(new Error("Could not connect.", { cause: error })));
    update(local);
    yield* TestClock.adjust(2000);
    yield* Deferred.await(sent);
    const uploaded = JSON.stringify(spans());
    expect(uploaded).toContain("login.tailscale.com/a/<redacted>");
    expect(uploaded).not.toContain("approval-secret");
  }).pipe(Effect.provide(OtlpExporter.layerFlusher)),
);
