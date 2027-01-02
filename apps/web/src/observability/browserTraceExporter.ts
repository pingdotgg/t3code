import type { ServerObservability } from "@t3tools/contracts/server";
import {
  keepRoutineSample,
  ROUTINE_ATTRIBUTE,
  SLOW_ROUTINE_SPAN_NANOS,
} from "@t3tools/shared/routineSpan";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Latch from "effect/Latch";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Tracer from "effect/Tracer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as OtlpExporter from "effect/observability/OtlpExporter";
import * as OtlpTracer from "effect/observability/OtlpTracer";

const MAX_PENDING = 512;
const BATCH_SIZE = 64;
const RECOVERY_GRACE_MS = 750;
const MAX_STORED_UPLOADS = 16;
const UNSENT_KEY = "t3code:browser-traces:unsent";
const decodeUnsent = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)));

type UploadPolicy = NonNullable<ServerObservability["browserTraceUpload"]>;
interface PendingSpan {
  readonly span: Tracer.Span;
  readonly endTime: bigint;
  readonly exit: Exit.Exit<unknown, unknown>;
}

// A desktop SSH failure shows its one-time Tailscale approval link; keep it out of uploads.
const TAILSCALE_APPROVAL_TOKEN = /(https:\/\/login\.tailscale\.com\/a\/)[\w-]+/g;

const redactApprovalLink = (exit: Exit.Failure<unknown, unknown>): Exit.Exit<unknown, unknown> => {
  if (Cause.hasInterruptsOnly(exit.cause)) return exit;
  const pretty = Cause.pretty(exit.cause);
  const redacted = pretty.replace(TAILSCALE_APPROVAL_TOKEN, "$1<redacted>");
  return redacted === pretty ? exit : Exit.die(new Error(redacted));
};

export const makeBrowserTraceExporter = Effect.fnUntraced(function* (options: {
  readonly url: string;
  readonly resource: Parameters<typeof OtlpTracer.make>[0]["resource"];
  readonly exportIntervalMs: number;
  readonly subscribe: (update: (policy: UploadPolicy | null) => void) => () => void;
  readonly subscribePageHidden: (update: (hidden: boolean) => void) => () => void;
  /** Holds OTLP bodies a hidden page could not upload until the next page load sends them. */
  readonly storage: Pick<Storage, "getItem" | "setItem" | "removeItem">;
}) {
  const clock = yield* Clock.Clock;
  const connected = yield* Latch.make();
  let readyAt = 0;
  let policy: UploadPolicy | null = null;
  const unsubscribe = options.subscribe((next) => {
    if (next === null) {
      connected.closeUnsafe();
    } else if (policy === null) {
      readyAt = clock.currentTimeMillisUnsafe() + RECOVERY_GRACE_MS;
      connected.openUnsafe();
    }
    policy = next;
  });
  yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

  // An unloading page runs no timers or stream callbacks, so pagehide stores every upload the
  // server has not acknowledged, and the next page load sends them.
  let pageHidden = false;
  // Uploads from the start of preprocessing until the server answers, keyed by the sent request.
  const unacknowledged = new Set<{ readonly body: Uint8Array }>();
  const uploads = new WeakMap<HttpClientRequest.HttpClientRequest, { readonly body: Uint8Array }>();
  const decoder = new TextDecoder();
  const takeStored = () => {
    try {
      const stored = options.storage.getItem(UNSENT_KEY);
      options.storage.removeItem(UNSENT_KEY);
      return stored === null ? [] : Option.getOrElse(decodeUnsent(stored), () => []);
    } catch {
      return [];
    }
  };
  const store = (bodies: ReadonlyArray<string>) => {
    if (bodies.length === 0) return;
    try {
      options.storage.setItem(
        UNSENT_KEY,
        JSON.stringify([...takeStored(), ...bodies].slice(-MAX_STORED_UPLOADS)),
      );
    } catch {
      // Storage full or unavailable: these spans are lost, as before.
    }
  };

  const whenReady = Effect.gen(function* () {
    while (true) {
      yield* connected.await;
      if (policy === null) continue;
      const remaining = readyAt - clock.currentTimeMillisUnsafe();
      if (remaining <= 0) return policy;
      yield* Effect.sleep(remaining);
    }
  });

  const prepare = Effect.fnUntraced(function* (request: HttpClientRequest.HttpClientRequest) {
    // A hidden page stores the body instead of sending it, without waiting or compressing.
    if (pageHidden) return request;
    const current = yield* whenReady;
    if (!current.gzip || typeof CompressionStream === "undefined") return request;
    const compressed = yield* HttpClientRequest.compressBody(request, "gzip");
    // Recovery may have started during compression, even against a server without gzip.
    return (yield* whenReady).gzip ? compressed : request;
  });

  // Effect reruns request preprocessing on retry. A dropped connection can race an in-flight batch.
  const client = (yield* HttpClient.HttpClient).pipe(
    HttpClient.mapRequestEffect((request: HttpClientRequest.HttpClientRequest) => {
      if (request.body._tag !== "Uint8Array") return prepare(request);
      const upload = { body: request.body.body };
      unacknowledged.add(upload);
      return prepare(request).pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            if (Exit.isSuccess(exit)) uploads.set(exit.value, upload);
            else unacknowledged.delete(upload);
          }),
        ),
      );
    }),
    HttpClient.transform((response, request) =>
      Effect.suspend(() => {
        const upload = uploads.get(request);
        if (upload === undefined) return response;
        if (!pageHidden) {
          return Effect.ensuring(
            response,
            Effect.sync(() => unacknowledged.delete(upload)),
          );
        }
        unacknowledged.delete(upload);
        store([decoder.decode(upload.body)]);
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, new Response(null, { status: 204 })),
        );
      }),
    ),
  );
  // Bodies a previous page stored and this one has not started sending yet.
  const storedQueue: Array<string> = [];
  const uploadStored = Effect.gen(function* () {
    while (true) {
      const body = storedQueue.shift();
      if (body === undefined) return;
      yield* client
        .execute(
          HttpClientRequest.bodyText(HttpClientRequest.post(options.url), body, "application/json"),
        )
        .pipe(Effect.ignore);
    }
  });
  const otlp = yield* OtlpTracer.make({
    url: options.url,
    resource: options.resource,
    exportInterval: Duration.infinity,
    // Lets pagehide store every batch while a scheduled upload holds a slot. The worker
    // still awaits each flush, so it uploads one batch at a time.
    concurrency: MAX_PENDING / BATCH_SIZE,
    maxBatchSize: BATCH_SIZE,
    maxQueueSize: MAX_PENDING,
    // The wrapper owns the shutdown deadline for both queued and in-flight spans.
    shutdownTimeout: Duration.zero,
  }).pipe(Effect.provideService(HttpClient.HttpClient, client));
  const flusher = yield* OtlpExporter.Flusher;
  const pending = yield* Latch.make();
  const important: Array<PendingSpan> = [];
  const routine: Array<PendingSpan> = [];
  let closed = false;

  const endPending = (sampleRoutineSpans: boolean, limit: number) => {
    if (sampleRoutineSpans) routine.length = 0;
    for (let i = 0; i < limit; i++) {
      const next = important.shift() ?? routine.shift();
      if (!next) break;
      next.span.end(next.endTime, next.exit);
    }
    if (important.length + routine.length === 0) pending.closeUnsafe();
  };
  const drainBatch = Effect.gen(function* () {
    endPending((yield* whenReady).sampleRoutineSpans, BATCH_SIZE);
    yield* flusher.flush;
  });
  // Finalizers run in reverse order. Stop the worker first and keep the policy subscription
  // and OTLP exporter alive until the bounded drain finishes.
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      closed = true;
      yield* flusher.flush;
      while (important.length + routine.length > 0) yield* drainBatch;
    }).pipe(Effect.interruptible, Effect.timeoutOption("3 seconds")),
  );
  const runFork = Effect.runForkWith(yield* Effect.context());
  const unsubscribePageHidden = options.subscribePageHidden((hidden) => {
    pageHidden = hidden;
    if (closed) return;
    if (!hidden) {
      // Restored from the back-forward cache: uploads still in flight finish on their own.
      const inFlight = new Set(Array.from(unacknowledged, ({ body }) => decoder.decode(body)));
      storedQueue.push(...takeStored().filter((body) => !inFlight.has(body)));
      runFork(uploadStored);
      return;
    }
    store([
      ...storedQueue.splice(0),
      ...Array.from(unacknowledged, ({ body }) => decoder.decode(body)),
    ]);
    // Short-circuited by the hidden page, these exports store their bodies synchronously.
    endPending(policy?.sampleRoutineSpans ?? false, MAX_PENDING);
    runFork(flusher.flush);
  });
  yield* Effect.addFinalizer(() => Effect.sync(unsubscribePageHidden));
  storedQueue.push(...takeStored());
  yield* Effect.forkScoped(uploadStored);
  yield* Effect.forkScoped(
    Effect.forever(
      Effect.gen(function* () {
        yield* pending.await;
        yield* Effect.sleep(options.exportIntervalMs);
        yield* drainBatch;
      }),
    ),
  );

  return Tracer.make({
    span(input) {
      // The queue needs only parent IDs. Do not keep an entire fiber's span ancestry alive offline.
      const span = otlp.span({
        ...input,
        parent: Option.map(input.parent, (parent) => Tracer.externalSpan(parent)),
      });
      let status = span.status;
      let hasEvents = false;
      return {
        ...input,
        _tag: "Span",
        get spanId() {
          return span.spanId;
        },
        get traceId() {
          return span.traceId;
        },
        get status() {
          return status;
        },
        get attributes() {
          return span.attributes;
        },
        attribute(key, value) {
          if (status._tag === "Started") span.attribute(key, value);
        },
        event(name, time, attributes) {
          if (status._tag === "Ended") return;
          hasEvents = true;
          span.event(name, time, attributes);
        },
        addLinks(links) {
          if (status._tag === "Started") span.addLinks(links);
        },
        end(endTime, exit) {
          if (status._tag === "Ended") return;
          const traceExit = Exit.isSuccess(exit) ? Exit.void : redactApprovalLink(exit);
          status = { _tag: "Ended", startTime: input.startTime, endTime, exit: traceExit };
          if (closed || !span.sampled) return;
          const expendable =
            Exit.isSuccess(exit) &&
            !hasEvents &&
            endTime - input.startTime < SLOW_ROUTINE_SPAN_NANOS &&
            span.attributes.get(ROUTINE_ATTRIBUTE) === true &&
            !keepRoutineSample(span.spanId);
          if (expendable && policy?.sampleRoutineSpans) return;
          if (important.length + routine.length >= MAX_PENDING) {
            if (routine.length > 0) routine.shift();
            else if (expendable) return;
            else important.shift();
          }
          (expendable ? routine : important).push({ span, endTime, exit: traceExit });
          pending.openUnsafe();
        },
      };
    },
  });
});
