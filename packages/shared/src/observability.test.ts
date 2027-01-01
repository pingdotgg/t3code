import { assert, describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Tracer from "effect/Tracer";

import {
  compactTraceAttributes,
  errorTag,
  makeLocalFileTracer,
  makeTraceSink,
  type TraceRecord,
  OtlpHeadersFromString,
} from "./observability.ts";

describe("errorTag", () => {
  it("reports structural tags without retaining arbitrary values", () => {
    assert.equal(errorTag({ _tag: "AcpRequestError" }), "AcpRequestError");
    assert.equal(errorTag(new TypeError("secret-token-value")), "TypeError");
    assert.equal(errorTag({ _tag: "secret token value" }), "TaggedError");
  });
});

const TraceRecordLine = Schema.Struct({
  name: Schema.String,
  spanId: Schema.String,
  parentSpanId: Schema.optional(Schema.String),
  attributes: Schema.Record(Schema.String, Schema.Unknown),
  events: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      attributes: Schema.Record(Schema.String, Schema.Unknown),
    }),
  ),
  exit: Schema.optional(
    Schema.Struct({
      _tag: Schema.String,
    }),
  ),
});

const decodeTraceRecordLine = Schema.decodeUnknownSync(Schema.fromJsonString(TraceRecordLine));

const makeRecord = (name: string, suffix = ""): TraceRecord => ({
  type: "effect-span",
  name,
  traceId: `trace-${name}-${suffix}`,
  spanId: `span-${name}-${suffix}`,
  sampled: true,
  kind: "internal",
  startTimeUnixNano: "1",
  endTimeUnixNano: "2",
  durationMs: 1,
  attributes: {
    payload: suffix,
  },
  events: [],
  links: [],
  exit: {
    _tag: "Success",
  },
});

const readTraceRecords = Effect.fn("readTraceRecords")(function* (tracePath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  return (yield* fileSystem.readFileString(tracePath))
    .trim()
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => decodeTraceRecordLine(line));
});

const layerTest = (tracePath: string) =>
  Layer.mergeAll(
    Layer.effect(
      Tracer.Tracer,
      makeLocalFileTracer({
        filePath: tracePath,
        maxBytes: 1024 * 1024,
        maxFiles: 2,
        batchWindowMs: 10_000,
      }),
    ),
    Logger.layer([Logger.tracerLogger], { mergeWithExisting: false }),
    Layer.succeed(References.MinimumLogLevel, "Info"),
  );

const nodeServicesIt = it.layer(NodeServices.layer);

describe("observability", () => {
  it.effect("samples only fast successful routine spans in the local file", () =>
    Effect.gen(function* () {
      const names: Array<string> = [];
      const delegates: Array<Tracer.Span> = [];
      const tracer = yield* makeLocalFileTracer({
        filePath: "unused",
        maxBytes: 1024,
        maxFiles: 1,
        batchWindowMs: 1000,
        sampleRoutineSpans: true,
        sink: {
          filePath: "unused",
          push: (r) => names.push(r.name),
          flush: Effect.void,
          flushSync: () => {},
          close: () => Effect.void,
        },
        delegate: Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            span._spanId = "1".repeat(14) + (options.name === "sample" ? "00" : "01");
            delegates.push(span);
            return span;
          },
        }),
      });
      for (const name of ["fast", "routine", "sample", "slow", "failed", "logged", "other"]) {
        const span = yield* Effect.makeSpan(name).pipe(
          Effect.provideService(Tracer.Tracer, tracer),
        );
        if (name === "routine") span.attribute("t3.trace.routine", true);
        else if (name !== "other") span.attribute("db.system.name", "sqlite");
        if (name === "logged") span.event("diagnostic", span.status.startTime);
        span.end(
          span.status.startTime + (name === "slow" ? 10_000_000n : 9_999_999n),
          name === "failed" ? Exit.fail("busy") : Exit.void,
        );
      }
      assert.deepEqual(names, ["sample", "slow", "failed", "logged", "other"]);
      assert.deepEqual(
        delegates.map((span) => span.status._tag),
        Array(7).fill("Ended"),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("normalizes circular arrays, maps, and sets without recursing forever", () => {
    const array: Array<unknown> = ["alpha"];
    array.push(array);

    const map = new Map<string, unknown>();
    map.set("self", map);

    const set = new Set<unknown>();
    set.add(set);

    assert.deepStrictEqual(
      compactTraceAttributes({
        array,
        map,
        set,
      }),
      {
        array: ["alpha", "[Circular]"],
        map: { self: "[Circular]" },
        set: ["[Circular]"],
      },
    );
  });

  nodeServicesIt("node services", (it) => {
    it.effect(
      "keeps trace producers responsive during a slow write, bounds the backlog, and drains on close",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const directory = yield* fs.makeTempDirectoryScoped({
            prefix: "t3-trace-backpressure-",
          });
          const tracePath = path.join(directory, "trace.ndjson");
          const started = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const closed = yield* Ref.make(false);
          const sink = yield* makeTraceSink({
            filePath: tracePath,
            maxBytes: 5_000_000,
            maxFiles: 2,
            batchWindowMs: 10_000,
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              writeFile: (file, data, options) =>
                Effect.gen(function* () {
                  yield* Deferred.succeed(started, undefined);
                  yield* Deferred.await(release);
                  yield* fs.writeFile(file, data, options);
                }),
            }),
          );
          sink.push(makeRecord("first"));
          const flushing = yield* Effect.forkChild(sink.flush);
          yield* Deferred.await(started);
          for (let index = 0; index < 2_000; index++) sink.push(makeRecord("small", String(index)));
          for (let index = 0; index < 3; index++)
            sink.push({ ...makeRecord("large"), attributes: { payload: "x".repeat(2_000_000) } });
          const closing = yield* Effect.forkChild(
            sink.close().pipe(Effect.tap(() => Ref.set(closed, true))),
          );
          yield* Effect.yieldNow;
          assert.isFalse(yield* Ref.get(closed));
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(flushing);
          yield* Fiber.join(closing);
          const records = yield* readTraceRecords(tracePath);
          assert.deepStrictEqual(
            records.map((record) => record.name),
            ["first", ...Array.from({ length: 2_000 }, () => "small"), "large", "large"],
          );
          assert.isTrue(yield* Ref.get(closed));
        }),
    );

    it.effect("writes buffered records synchronously for process exit", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-trace-sink-" });
        const tracePath = path.join(tempDir, "exit.trace.ndjson");
        const sink = yield* makeTraceSink({
          filePath: tracePath,
          maxBytes: 1_000_000,
          maxFiles: 2,
          batchWindowMs: 10_000,
        });

        sink.push(makeRecord("before-exit"));
        sink.flushSync();
        sink.flushSync();

        const records = yield* readTraceRecords(tracePath);
        assert.deepStrictEqual(
          records.map((record) => record.name),
          ["before-exit"],
        );
      }),
    );

    it.effect("keeps every trace file within the configured limit for threshold flushes", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-trace-sink-" });
        const tracePath = path.join(tempDir, "shared.trace.ndjson");
        const maxBytes = 1_024;

        const sink = yield* makeTraceSink({
          filePath: tracePath,
          maxBytes,
          maxFiles: 2,
          batchWindowMs: 10_000,
        });

        for (let index = 0; index < 256; index += 1) {
          sink.push(makeRecord("threshold", `${index}-${"x".repeat(48)}`));
        }
        yield* sink.close();

        const matchingFiles = (yield* fileSystem.readDirectory(tempDir)).filter(
          (entry) => entry === "shared.trace.ndjson" || entry.startsWith("shared.trace.ndjson."),
        );
        assert.include(matchingFiles, "shared.trace.ndjson.1");
        for (const entry of matchingFiles) {
          const stat = yield* fileSystem.stat(path.join(tempDir, entry));
          assert.isAtMost(Number(stat.size), maxBytes, entry);
        }
      }),
    );

    it.effect("keeps WebSocket credentials out of trace files and exported spans", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-trace-sink-" });
        const tracePath = path.join(tempDir, "shared.trace.ndjson");
        const sink = yield* makeTraceSink({
          filePath: tracePath,
          maxBytes: 1024 * 1024,
          maxFiles: 2,
          batchWindowMs: 10_000,
        });
        const delegates: Array<Tracer.NativeSpan> = [];
        const tracer = yield* makeLocalFileTracer({
          filePath: tracePath,
          maxBytes: 1024 * 1024,
          maxFiles: 2,
          batchWindowMs: 10_000,
          sink,
          delegate: Tracer.make({
            span: (options) => {
              const span = new Tracer.NativeSpan(options);
              delegates.push(span);
              return span;
            },
          }),
        });
        const url = "/ws?wsTicket=ticket-secret&dpop=proof-secret&clientSurface=web";

        yield* Effect.annotateCurrentSpan({
          "url.full": `http://127.0.0.1:3773${url}`,
          "url.query": url.slice(4),
        }).pipe(
          Effect.withSpan("GET", { kind: "server" }),
          Effect.provideService(Tracer.Tracer, tracer),
        );
        yield* Effect.die(
          new Error(`RequestParseError (GET ${url}) https://login.tailscale.com/a/approval-secret`),
        ).pipe(
          Effect.tapCause((cause) => Effect.logError(cause)),
          Effect.withSpan("DeviceHubProxy.proxyWebSocket"),
          Effect.provideService(Tracer.Tracer, tracer),
          Effect.provide(Logger.layer([Logger.tracerLogger], { mergeWithExisting: false })),
          Effect.exit,
        );
        yield* sink.close();

        const written = yield* fileSystem.readFileString(tracePath);
        const exported = delegates.map((span) =>
          JSON.stringify({
            attributes: Object.fromEntries(span.attributes),
            events: span.events.map(([, , attributes]) => attributes),
            exit:
              span.status._tag === "Ended" && Exit.isFailure(span.status.exit)
                ? Cause.pretty(span.status.exit.cause)
                : "",
          }),
        );
        for (const text of [written, ...exported]) {
          assert.notInclude(text, "ticket-secret");
          assert.notInclude(text, "proof-secret");
          assert.notInclude(text, "approval-secret");
        }
        assert.include(written, "wsTicket=<redacted>&dpop=<redacted>&clientSurface=web");
        assert.include(exported.join("\n"), "effect.cause");
      }),
    );

    it.effect("writes nested spans to disk and captures log messages as span events", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-local-tracer-" });
        const tracePath = path.join(tempDir, "shared.trace.ndjson");

        yield* Effect.scoped(
          Effect.gen(function* () {
            const program = Effect.gen(function* () {
              yield* Effect.annotateCurrentSpan({
                "demo.parent": true,
              });
              yield* Effect.logInfo("parent event");
              yield* Effect.gen(function* () {
                yield* Effect.annotateCurrentSpan({
                  "demo.child": true,
                });
                yield* Effect.logInfo("child event");
              }).pipe(Effect.withSpan("child-span"));
            }).pipe(Effect.withSpan("parent-span"));

            yield* program.pipe(Effect.provide(layerTest(tracePath)));
          }),
        );

        const records = yield* readTraceRecords(tracePath);
        assert.equal(records.length, 2);

        const parent = records.find((record) => record.name === "parent-span");
        const child = records.find((record) => record.name === "child-span");

        assert.notEqual(parent, undefined);
        assert.notEqual(child, undefined);
        if (!parent || !child) {
          return;
        }

        assert.equal(child.parentSpanId, parent.spanId);
        assert.equal(parent.attributes["demo.parent"], true);
        assert.equal(child.attributes["demo.child"], true);
        assert.equal(
          parent.events.some((event) => event.name === "parent event"),
          true,
        );
        assert.equal(
          child.events.some((event) => event.name === "child event"),
          true,
        );
        assert.equal(
          child.events.some((event) => event.attributes["effect.logLevel"] === "INFO"),
          true,
        );
      }),
    );
  });
});

describe("OtlpHeadersFromString", () => {
  const decode = Schema.decodeUnknownSync(OtlpHeadersFromString);

  it.each([
    {
      name: "decodes percent-encoded values",
      input: "authorization=Basic%20abc%3D%3D,x-tenant=t3",
      expected: { authorization: "Basic abc==", "x-tenant": "t3" },
    },
    {
      name: "keeps literal equals signs inside a value",
      input: "authorization=Bearer abc==",
      expected: { authorization: "Bearer abc==" },
    },
  ])("$name", ({ input, expected }) => {
    expect(decode(input)).toEqual(expected);
  });
});
