import { PRIMARY_LOCAL_ENVIRONMENT_ID } from "@t3tools/contracts";
import {
  makeLocalFileTracer,
  makeTraceSink,
  nodeProcessRuntimeAttributes,
  processServiceInstanceId,
  type SignalExport,
} from "@t3tools/shared/observability";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { layerManualRedirects } from "@t3tools/shared/httpRedirects";
import * as SharedObservability from "@t3tools/shared/observability";
import * as OtelEnvironment from "@t3tools/shared/otelEnvironment";
import { releaseChannelOf, releaseResourceAttributes } from "@t3tools/shared/releaseResource";
import {
  parsePersistedServerObservabilitySettings,
  type PersistedServerObservabilitySettings,
} from "@t3tools/shared/serverSettings";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as References from "effect/References";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SynchronizedRef from "effect/SynchronizedRef";
import * as Tracer from "effect/Tracer";
import { OtlpExporter, OtlpLogger, OtlpTracer } from "effect/observability";

import desktopPackageJson from "../../package.json" with { type: "json" };

import * as DesktopEnvironment from "./DesktopEnvironment.ts";

const DESKTOP_LOG_FILE_MAX_BYTES = 10 * 1024 * 1024;
const DESKTOP_LOG_FILE_MAX_FILES = 10;
const DESKTOP_BACKEND_CHILD_LOG_FIBER_ID = "#backend-child";
const DESKTOP_TRACE_BATCH_WINDOW_MS = 1_000;
const DESKTOP_BACKEND_OUTPUT_BUFFER_MAX_BYTES = 1024 * 1024;
const DESKTOP_BACKEND_OUTPUT_BUFFER_MAX_CHUNKS = 256;

export interface RotatingLogFileWriter {
  readonly writeBytes: (chunk: Uint8Array) => Effect.Effect<void>;
  readonly writeText: (chunk: string) => Effect.Effect<void>;
}

export interface DesktopBackendOutputLogShape {
  readonly beginSession: (input: { readonly details: string }) => Effect.Effect<void>;
  readonly writeOutputChunk: (
    streamName: "stdout" | "stderr",
    chunk: Uint8Array,
  ) => Effect.Effect<void>;
  readonly persistFailureSnapshot: (input: { readonly details: string }) => Effect.Effect<void>;
  readonly persistFailure: (input: { readonly details: string }) => Effect.Effect<void>;
  readonly discardSession: Effect.Effect<void>;
}

export class DesktopBackendOutputLogFactory extends Context.Service<
  DesktopBackendOutputLogFactory,
  {
    readonly forInstance: (id: string) => Effect.Effect<DesktopBackendOutputLogShape>;
  }
>()("@t3tools/desktop/app/DesktopObservability/DesktopBackendOutputLogFactory") {}

const textEncoder = new TextEncoder();

export type DesktopLogAnnotations = Record<string, unknown>;

export interface DesktopComponentLogger {
  readonly annotate: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    annotations?: DesktopLogAnnotations,
  ) => Effect.Effect<A, E, R>;
  readonly logDebug: (message: string, annotations?: DesktopLogAnnotations) => Effect.Effect<void>;
  readonly logInfo: (message: string, annotations?: DesktopLogAnnotations) => Effect.Effect<void>;
  readonly logWarning: (
    message: string,
    annotations?: DesktopLogAnnotations,
  ) => Effect.Effect<void>;
  readonly logError: (message: string, annotations?: DesktopLogAnnotations) => Effect.Effect<void>;
}

export function makeComponentLogger(component: string): DesktopComponentLogger {
  const annotate: DesktopComponentLogger["annotate"] = (effect, annotations) =>
    effect.pipe(
      Effect.annotateLogs({
        component,
        ...annotations,
      }),
    );

  return {
    annotate,
    logDebug: (message, annotations) => annotate(Effect.logDebug(message), annotations),
    logInfo: (message, annotations) => annotate(Effect.logInfo(message), annotations),
    logWarning: (message, annotations) => annotate(Effect.logWarning(message), annotations),
    logError: (message, annotations) => annotate(Effect.logError(message), annotations),
  };
}

class DesktopLogFileWriterConfigurationError extends Schema.TaggedError<DesktopLogFileWriterConfigurationError>()(
  "DesktopLogFileWriterConfigurationError",
  {
    option: Schema.Literals(["maxBytes", "maxFiles"]),
    value: Schema.Number,
  },
) {
  override get message() {
    return `${this.option} must be >= 1 (received ${this.value})`;
  }
}

type DesktopLogFileWriterError =
  | DesktopLogFileWriterConfigurationError
  | PlatformError.PlatformError;

const sanitizeLogValue = (value: string): string => value.replace(/\s+/g, " ").trim();

const DesktopBackendChildLogRecord = Schema.Struct({
  message: Schema.String,
  level: Schema.Literals(["INFO", "ERROR"]),
  timestamp: Schema.String,
  annotations: Schema.Record(Schema.String, Schema.Unknown),
  spans: Schema.Record(Schema.String, Schema.Unknown),
  fiberId: Schema.String,
});

const encodeDesktopBackendChildLogRecord = Schema.encodeEffect(
  Schema.fromJsonString(DesktopBackendChildLogRecord),
);

const DesktopBackendOutputLogNoop: DesktopBackendOutputLogShape = {
  beginSession: () => Effect.void,
  writeOutputChunk: () => Effect.void,
  persistFailureSnapshot: () => Effect.void,
  persistFailure: () => Effect.void,
  discardSession: Effect.void,
};

interface BufferedBackendOutputChunk {
  readonly streamName: "stdout" | "stderr";
  readonly chunk: Uint8Array;
  readonly offset: number;
}

interface BackendOutputSession {
  readonly runId: string;
  readonly startDetails: string;
  readonly chunks: ReadonlyArray<BufferedBackendOutputChunk>;
  readonly byteLength: number;
  // Continuation bytes still to drop at a trimmed stream's start, up to a whole character's tail.
  readonly orphanBytes: Readonly<Record<"stdout" | "stderr", number>>;
}

function appendBoundedOutputChunk(
  session: BackendOutputSession,
  streamName: "stdout" | "stderr",
  chunk: Uint8Array,
): BackendOutputSession {
  if (chunk.byteLength === 0) {
    return session;
  }

  const retainedChunk =
    chunk.byteLength > DESKTOP_BACKEND_OUTPUT_BUFFER_MAX_BYTES
      ? chunk.slice(chunk.byteLength - DESKTOP_BACKEND_OUTPUT_BUFFER_MAX_BYTES)
      : chunk.slice();
  const chunks = [...session.chunks, { streamName, chunk: retainedChunk, offset: 0 }];
  const trimmedStreams = new Set<"stdout" | "stderr">();
  if (retainedChunk.byteLength < chunk.byteLength) trimmedStreams.add(streamName);
  let byteLength = session.byteLength + retainedChunk.byteLength;
  let overflow = Math.max(0, byteLength - DESKTOP_BACKEND_OUTPUT_BUFFER_MAX_BYTES);
  let firstRetainedIndex = 0;

  while (overflow > 0) {
    const first = chunks[firstRetainedIndex];
    if (!first) break;
    trimmedStreams.add(first.streamName);
    const retainedByteLength = first.chunk.byteLength - first.offset;
    if (retainedByteLength <= overflow) {
      overflow -= retainedByteLength;
      byteLength -= retainedByteLength;
      firstRetainedIndex += 1;
      continue;
    }

    chunks[firstRetainedIndex] = {
      ...first,
      offset: first.offset + overflow,
    };
    byteLength -= overflow;
    overflow = 0;
  }

  const excessChunks = Math.max(
    0,
    chunks.length - firstRetainedIndex - DESKTOP_BACKEND_OUTPUT_BUFFER_MAX_CHUNKS,
  );
  for (let index = firstRetainedIndex; index < firstRetainedIndex + excessChunks; index += 1) {
    const chunk = chunks[index];
    if (!chunk) continue;
    trimmedStreams.add(chunk.streamName);
    byteLength -= chunk.chunk.byteLength - chunk.offset;
  }
  firstRetainedIndex += excessChunks;

  const orphanBytes = { ...session.orphanBytes };
  for (const trimmedStream of trimmedStreams) orphanBytes[trimmedStream] = 3;
  const retained = chunks.slice(firstRetainedIndex);
  for (const [index, output] of retained.entries()) {
    if (orphanBytes.stdout === 0 && orphanBytes.stderr === 0) break;
    let offset = output.offset;
    while (orphanBytes[output.streamName] > 0 && offset < output.chunk.byteLength) {
      if (((output.chunk[offset] ?? 0) & 0xc0) !== 0x80) {
        orphanBytes[output.streamName] = 0;
        break;
      }
      offset += 1;
      orphanBytes[output.streamName] -= 1;
    }
    if (offset === output.offset) continue;
    byteLength -= offset - output.offset;
    retained[index] = { ...output, offset };
  }

  return {
    ...session,
    chunks: retained,
    byteLength,
    orphanBytes,
  };
}

const currentDesktopRunId = Effect.gen(function* () {
  const annotations = yield* References.CurrentLogAnnotations;
  const runId = annotations.runId;
  return typeof runId === "string" && runId.length > 0 ? runId : "unknown";
});

const refreshFileSize = (
  fileSystem: FileSystem.FileSystem,
  filePath: string,
): Effect.Effect<number, never> =>
  fileSystem.stat(filePath).pipe(
    Effect.map((stat) => Number(stat.size)),
    Effect.orElseSucceed(() => 0),
  );

export const makeRotatingLogFileWriter = Effect.fn("makeRotatingLogFileWriter")(function* (input: {
  readonly filePath: string;
  readonly maxBytes?: number;
  readonly maxFiles?: number;
}): Effect.fn.Return<
  RotatingLogFileWriter,
  DesktopLogFileWriterError,
  FileSystem.FileSystem | Path.Path
> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const maxBytes = input.maxBytes ?? DESKTOP_LOG_FILE_MAX_BYTES;
  const maxFiles = input.maxFiles ?? DESKTOP_LOG_FILE_MAX_FILES;
  const directory = path.dirname(input.filePath);
  const baseName = path.basename(input.filePath);

  if (maxBytes < 1) {
    return yield* new DesktopLogFileWriterConfigurationError({
      option: "maxBytes",
      value: maxBytes,
    });
  }
  if (maxFiles < 1) {
    return yield* new DesktopLogFileWriterConfigurationError({
      option: "maxFiles",
      value: maxFiles,
    });
  }

  yield* fileSystem.makeDirectory(directory, { recursive: true });

  const withSuffix = (index: number) => `${input.filePath}.${index}`;
  const currentSize = yield* Ref.make(yield* refreshFileSize(fileSystem, input.filePath));
  const mutex = yield* Semaphore.make(1);

  const pruneOverflowBackups = Effect.gen(function* () {
    const entries = yield* fileSystem.readDirectory(directory).pipe(Effect.orElseSucceed(() => []));
    for (const entry of entries) {
      if (!entry.startsWith(`${baseName}.`)) continue;
      const suffixText = entry.slice(baseName.length + 1);
      const suffix = Number(suffixText);
      if (!Number.isInteger(suffix) || String(suffix) !== suffixText || suffix <= maxFiles)
        continue;
      yield* fileSystem.remove(path.join(directory, entry), { force: true }).pipe(Effect.ignore);
    }
  });

  const staged = `${input.filePath}.rotating`;
  const publishStaged = Effect.gen(function* () {
    yield* fileSystem.remove(withSuffix(maxFiles), { force: true }).pipe(Effect.ignore);
    for (let index = maxFiles - 1; index >= 1; index -= 1) {
      const source = withSuffix(index);
      const sourceExists = yield* fileSystem.exists(source).pipe(Effect.orElseSucceed(() => false));
      if (sourceExists) {
        yield* fileSystem.rename(source, withSuffix(index + 1));
      }
    }
    yield* fileSystem.rename(staged, withSuffix(1));
  });

  const rotate = Effect.gen(function* () {
    const exists = (filePath: string) =>
      fileSystem.exists(filePath).pipe(Effect.orElseSucceed(() => false));
    // A log left staged by an interrupted rotation becomes a backup first.
    if (yield* exists(staged)) yield* publishStaged;
    // Move the active log aside before touching backups: while it cannot move, none is aged out.
    if (yield* exists(input.filePath)) {
      yield* fileSystem.rename(input.filePath, staged);
      yield* publishStaged;
    }
    yield* Ref.set(currentSize, 0);
  }).pipe(
    Effect.catch(() =>
      refreshFileSize(fileSystem, input.filePath).pipe(
        Effect.flatMap((size) => Ref.set(currentSize, size)),
      ),
    ),
  );

  const writeBytes = (chunk: Uint8Array): Effect.Effect<void> => {
    if (chunk.byteLength === 0) return Effect.void;

    return mutex.withPermits(1)(
      Effect.gen(function* () {
        const beforeSize = yield* Ref.get(currentSize);
        if (beforeSize > 0 && beforeSize + chunk.byteLength > maxBytes) {
          yield* rotate;
        }

        yield* fileSystem.writeFile(input.filePath, chunk, { flag: "a" });
        const afterSize = (yield* Ref.get(currentSize)) + chunk.byteLength;
        yield* Ref.set(currentSize, afterSize);

        if (afterSize > maxBytes) {
          yield* rotate;
        }
      }).pipe(
        Effect.catch(() =>
          refreshFileSize(fileSystem, input.filePath).pipe(
            Effect.flatMap((size) => Ref.set(currentSize, size)),
          ),
        ),
      ),
    );
  };

  yield* pruneOverflowBackups;

  return {
    writeBytes,
    writeText: (chunk) => writeBytes(textEncoder.encode(chunk)),
  } satisfies RotatingLogFileWriter;
});

const noPersistedObservabilitySettings: PersistedServerObservabilitySettings = {
  otlpTracesUrl: undefined,
  otlpMetricsUrl: undefined,
  otlpLogsUrl: undefined,
};

const readPersistedObservabilitySettings: Effect.Effect<
  PersistedServerObservabilitySettings,
  never,
  FileSystem.FileSystem | DesktopEnvironment.DesktopEnvironment
> = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const raw = yield* fileSystem.readFileString(environment.serverSettingsPath).pipe(Effect.option);
  return Option.isNone(raw)
    ? noPersistedObservabilitySettings
    : parsePersistedServerObservabilitySettings(raw.value);
});

const resolveOtlpEndpoints = Effect.gen(function* () {
  const otel = yield* OtelEnvironment.load;
  if (otel.disabled) {
    return {
      traces: undefined,
      metrics: undefined,
      logs: undefined,
      warnings: otel.warnings,
      resourceAttributes: otel.resourceAttributes,
    };
  }

  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const persisted = yield* readPersistedObservabilitySettings;
  const signalExport: SignalExport = {
    protocol: environment.otlpProtocol,
    headers: Option.getOrUndefined(environment.otlpHeaders),
    exportIntervalMs: environment.otlpExportIntervalMs,
  };
  return {
    traces: OtelEnvironment.resolveSignalEndpoint(
      otel,
      "traces",
      { url: Option.getOrUndefined(environment.otlpTracesUrl), export: signalExport },
      { bootstrapUrl: undefined, settingsUrl: persisted.otlpTracesUrl },
    ),
    metrics: OtelEnvironment.resolveSignalEndpoint(
      otel,
      "metrics",
      { url: Option.getOrUndefined(environment.otlpMetricsUrl), export: signalExport },
      { bootstrapUrl: undefined, settingsUrl: persisted.otlpMetricsUrl },
    ),
    logs: OtelEnvironment.resolveSignalEndpoint(
      otel,
      "logs",
      { url: Option.getOrUndefined(environment.otlpLogsUrl), export: signalExport },
      { bootstrapUrl: undefined, settingsUrl: persisted.otlpLogsUrl },
    ),
    warnings: otel.warnings,
    resourceAttributes: otel.resourceAttributes,
  };
});

const writeDevelopmentConsoleOutput = (
  streamName: "stdout" | "stderr",
  chunk: Uint8Array,
): Effect.Effect<void> =>
  Effect.sync(() => {
    const output = streamName === "stderr" ? process.stderr : process.stdout;
    output.write(chunk);
  }).pipe(Effect.ignore);

const writeBackendChildLogRecord = Effect.fn("desktop.observability.writeBackendChildLogRecord")(
  function* (
    logFile: RotatingLogFileWriter,
    input: {
      readonly message: string;
      readonly level: "INFO" | "ERROR";
      readonly annotations: Record<string, unknown>;
    },
  ): Effect.fn.Return<void> {
    return yield* Effect.gen(function* () {
      const timestamp = DateTime.formatIso(yield* DateTime.now);
      const encoded = yield* encodeDesktopBackendChildLogRecord({
        message: input.message,
        level: input.level,
        timestamp,
        annotations: input.annotations,
        spans: {},
        fiberId: DESKTOP_BACKEND_CHILD_LOG_FIBER_ID,
      });
      yield* logFile.writeText(`${encoded}\n`);
    }).pipe(Effect.ignore({ log: true }));
  },
);

const PRIMARY_BACKEND_LOG_INSTANCE_ID = PRIMARY_LOCAL_ENVIRONMENT_ID;

const sanitizeInstanceIdForFileName = (id: string): string => id.replace(/[^a-zA-Z0-9._-]+/g, "_");

const backendLogFilePathForInstance = (
  environment: DesktopEnvironment.DesktopEnvironment["Service"],
  id: string,
): string => {
  // Keep the primary log path stable for ops scripts and packaged-build inspection.
  if (id === PRIMARY_BACKEND_LOG_INSTANCE_ID) {
    return environment.path.join(environment.logDir, "server-child.log");
  }
  const sanitized = sanitizeInstanceIdForFileName(id);
  return environment.path.join(environment.logDir, `server-child-${sanitized}.log`);
};

// IDs sharing a sanitized filename must share a writer to avoid currentSize races.
const makeBackendOutputSinkForInstance = (
  environment: DesktopEnvironment.DesktopEnvironment["Service"],
  id: string,
): Effect.Effect<
  Option.Option<RotatingLogFileWriter>,
  never,
  FileSystem.FileSystem | Path.Path | Scope.Scope
> =>
  makeRotatingLogFileWriter({
    filePath: backendLogFilePathForInstance(environment, id),
  }).pipe(Effect.option);

const makeBackendOutputLogShape = (
  environment: DesktopEnvironment.DesktopEnvironment["Service"],
  id: string,
  sink: Option.Option<RotatingLogFileWriter>,
): Effect.Effect<DesktopBackendOutputLogShape> =>
  Option.match(sink, {
    onNone: () => Effect.succeed(DesktopBackendOutputLogNoop),
    // The enclosing operation owns the span for this inline handler.
    onSome: Effect.fnUntraced(function* (logFile) {
      const sessionRef = yield* Ref.make(Option.none<BackendOutputSession>());
      const writeFailure = Effect.fn("desktop.observability.backendOutput.writeFailure")(function* (
        session: BackendOutputSession,
        details: string,
        terminal: boolean,
      ) {
        yield* writeBackendChildLogRecord(logFile, {
          message: "backend child process failure output start",
          level: "ERROR",
          annotations: {
            component: "desktop-backend-child",
            runId: session.runId,
            instanceId: id,
            phase: "START",
            details: session.startDetails,
          },
        });
        // Pipe reads can split a UTF-8 character, so each stream decodes across its chunks.
        // A snapshot leaves a trailing partial character for the next read to complete.
        const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
        const lastIndex = {
          stdout: session.chunks.findLastIndex((output) => output.streamName === "stdout"),
          stderr: session.chunks.findLastIndex((output) => output.streamName === "stderr"),
        };
        for (const [index, output] of session.chunks.entries()) {
          yield* writeBackendChildLogRecord(logFile, {
            message: "backend child process output",
            level: output.streamName === "stderr" ? "ERROR" : "INFO",
            annotations: {
              component: "desktop-backend-child",
              runId: session.runId,
              instanceId: id,
              stream: output.streamName,
              text: decoders[output.streamName].decode(output.chunk.subarray(output.offset), {
                stream: !terminal || index !== lastIndex[output.streamName],
              }),
            },
          });
        }
        yield* writeBackendChildLogRecord(logFile, {
          message: "backend child process failure output end",
          level: "ERROR",
          annotations: {
            component: "desktop-backend-child",
            runId: session.runId,
            instanceId: id,
            phase: "END",
            details: sanitizeLogValue(details),
          },
        });
      });
      return {
        beginSession: Effect.fn("desktop.observability.backendOutput.beginSession")(function* ({
          details,
        }) {
          const runId = yield* currentDesktopRunId;
          yield* Ref.set(
            sessionRef,
            Option.some({
              runId,
              startDetails: sanitizeLogValue(details),
              chunks: [],
              byteLength: 0,
              orphanBytes: { stdout: 0, stderr: 0 },
            }),
          );
        }),
        writeOutputChunk: Effect.fnUntraced(function* (streamName, chunk) {
          if (environment.isDevelopment) {
            yield* writeDevelopmentConsoleOutput(streamName, chunk);
          }
          yield* Ref.update(
            sessionRef,
            Option.map((session) => appendBoundedOutputChunk(session, streamName, chunk)),
          );
        }),
        persistFailureSnapshot: Effect.fn(
          "desktop.observability.backendOutput.persistFailureSnapshot",
        )(function* ({ details }) {
          const session = yield* Ref.get(sessionRef);
          if (Option.isSome(session)) {
            yield* writeFailure(session.value, details, false);
          }
        }),
        persistFailure: Effect.fn("desktop.observability.backendOutput.persistFailure")(function* ({
          details,
        }) {
          const session = yield* Ref.modify(sessionRef, (current) => [current, Option.none()]);
          if (Option.isNone(session)) return;
          yield* writeFailure(session.value, details, true);
        }),
        discardSession: Ref.set(sessionRef, Option.none()),
      } satisfies DesktopBackendOutputLogShape;
    }),
  });

const layerBackendOutputLogFactory = Layer.effect(
  DesktopBackendOutputLogFactory,
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const factoryScope = yield* Scope.Scope;
    const cacheRef = yield* SynchronizedRef.make<
      ReadonlyMap<string, Option.Option<RotatingLogFileWriter>>
    >(new Map());

    const makeForId = (id: string): Effect.Effect<DesktopBackendOutputLogShape> =>
      SynchronizedRef.modifyEffect(cacheRef, (cache) => {
        const cacheKey = backendLogFilePathForInstance(environment, id);
        const cached = cache.get(cacheKey);
        if (cached !== undefined) {
          return makeBackendOutputLogShape(environment, id, cached).pipe(
            Effect.map((outputLog) => [outputLog, cache] as const),
          );
        }
        return makeBackendOutputSinkForInstance(environment, id).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Scope.provide(factoryScope),
          Effect.map((sink) => {
            const next = new Map(cache);
            next.set(cacheKey, sink);
            return { sink, next };
          }),
          Effect.flatMap(({ sink, next }) =>
            makeBackendOutputLogShape(environment, id, sink).pipe(
              Effect.map(
                (outputLog) =>
                  [
                    outputLog,
                    next as ReadonlyMap<string, Option.Option<RotatingLogFileWriter>>,
                  ] as const,
              ),
            ),
          ),
        );
      });

    return DesktopBackendOutputLogFactory.of({
      forInstance: Effect.fn("DesktopBackendOutputLogFactory.forInstance")(function (id) {
        return makeForId(id);
      }),
    });
  }),
);

const layerTelemetry = Layer.unwrap(
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const endpoints = yield* resolveOtlpEndpoints;
    // Unpackaged runs launch a script, so Electron reports its own version.
    const serviceVersion = environment.isPackaged
      ? environment.appVersion
      : desktopPackageJson.version;
    const resource = {
      serviceName: "t3code-desktop",
      serviceVersion,
      attributes: {
        "service.namespace": "t3code",
        "service.runtime": "desktop",
        "t3code.desktop.mode": environment.isDevelopment ? "development" : "packaged",
        "service.instance.id": processServiceInstanceId(endpoints.resourceAttributes),
        ...releaseResourceAttributes(
          environment.isDevelopment ? "dev" : releaseChannelOf(serviceVersion),
          endpoints.resourceAttributes,
        ),
        "host.name": endpoints.resourceAttributes["host.name"] || (yield* HostProcess.Hostname),
        ...nodeProcessRuntimeAttributes(),
      },
    };

    // Logger.layer replaces the logger set. tracerLogger would duplicate OTLP in-span messages.
    const layerLogger = Logger.layer(
      endpoints.logs === undefined
        ? [Logger.consolePretty(), Logger.tracerLogger]
        : [
            Logger.consolePretty(),
            OtlpLogger.make({
              url: endpoints.logs.url,
              exportInterval: `${endpoints.logs.export.exportIntervalMs} millis`,
              headers: endpoints.logs.export.headers,
              resource,
            }),
          ],
      { mergeWithExisting: false },
    ).pipe(
      Layer.provide(OtlpExporter.layerFlusher),
      Layer.provide(layerManualRedirects),
      Layer.provide(
        SharedObservability.layerOtlpSerialization(
          endpoints.logs?.export.protocol ?? environment.otlpProtocol,
        ),
      ),
    );

    const layerTracer = Layer.unwrap(
      Effect.gen(function* () {
        const tracePath = environment.path.join(environment.logDir, "desktop.trace.ndjson");
        const sink = yield* makeTraceSink({
          filePath: tracePath,
          maxBytes: DESKTOP_LOG_FILE_MAX_BYTES,
          maxFiles: DESKTOP_LOG_FILE_MAX_FILES,
          batchWindowMs: DESKTOP_TRACE_BATCH_WINDOW_MS,
        });
        // Unscoped: Electron can exit without closing the app scope, e.g. when the display drops.
        process.once("exit", sink.flushSync);
        const delegate =
          endpoints.traces === undefined
            ? undefined
            : yield* OtlpTracer.make({
                url: endpoints.traces.url,
                exportInterval: `${endpoints.traces.export.exportIntervalMs} millis`,
                headers: endpoints.traces.export.headers,
                resource,
              }).pipe(
                Effect.provide(
                  Layer.merge(
                    layerManualRedirects,
                    SharedObservability.layerOtlpSerialization(endpoints.traces.export.protocol),
                  ),
                ),
              );
        const tracer = yield* makeLocalFileTracer({
          filePath: tracePath,
          maxBytes: DESKTOP_LOG_FILE_MAX_BYTES,
          maxFiles: DESKTOP_LOG_FILE_MAX_FILES,
          batchWindowMs: DESKTOP_TRACE_BATCH_WINDOW_MS,
          sink,
          ...(delegate ? { delegate } : {}),
        });

        return Layer.succeed(Tracer.Tracer, tracer);
      }),
    ).pipe(Layer.provide(OtlpExporter.layerFlusher));

    const layerOtelWarnings = Layer.effectDiscard(
      Effect.forEach(endpoints.warnings, (warning) => Effect.logWarning(warning)),
    );

    return layerOtelWarnings.pipe(
      Layer.provideMerge(Layer.mergeAll(layerLogger, layerTracer)),
      Layer.provide(OtelEnvironment.layerResourceAttributes(endpoints.resourceAttributes)),
    );
  }),
);

export const layer = Layer.mergeAll(
  layerBackendOutputLogFactory,
  layerTelemetry,
  Layer.succeed(References.MinimumLogLevel, "Info"),
  Layer.succeed(Tracer.MinimumTraceLevel, "Info"),
  Layer.succeed(References.TracerTimingEnabled, true),
);
