import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import desktopPackageJson from "../../package.json" with { type: "json" };
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopObservability from "./DesktopObservability.ts";

const DesktopBackendChildLogRecord = Schema.Struct({
  message: Schema.String,
  level: Schema.Literals(["INFO", "ERROR"]),
  timestamp: Schema.String,
  annotations: Schema.Record(Schema.String, Schema.Unknown),
  spans: Schema.Record(Schema.String, Schema.Unknown),
  fiberId: Schema.String,
});

const decodeDesktopBackendChildLogRecord = Schema.decodeEffect(
  Schema.fromJsonString(DesktopBackendChildLogRecord),
);

const TraceRecordLine = Schema.Struct({
  name: Schema.String,
  attributes: Schema.Record(Schema.String, Schema.Unknown),
  events: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      attributes: Schema.Record(Schema.String, Schema.Unknown),
    }),
  ),
});

const decodeTraceRecordLine = Schema.decodeUnknownSync(Schema.fromJsonString(TraceRecordLine));

const environmentInput = (baseDir: string) =>
  ({
    dirname: "/repo/apps/desktop/dist-electron",
    homeDirectory: baseDir,
    platform: "darwin",
    processArch: "arm64",
    appVersion: "1.2.3",
    appPath: "/repo",
    isPackaged: false,
    resourcesPath: "/repo/resources",
    runningUnderArm64Translation: false,
  }) satisfies DesktopEnvironment.MakeDesktopEnvironmentInput;

const layerEnvironmentFor = (
  baseDir: string,
  isDevelopment = true,
  env: Readonly<Record<string, string | undefined>> = {},
) =>
  DesktopEnvironment.layer(environmentInput(baseDir)).pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        DesktopConfig.layerTest({
          T2CODE_HOME: baseDir,
          VITE_DEV_SERVER_URL: isDevelopment ? "http://127.0.0.1:5733" : undefined,
          ...env,
        }),
      ),
    ),
  );

interface ExportedRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

const layerCollector = (requests: Array<ExportedRequest>) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        requests.push({
          url: request.url,
          headers: request.headers,
          body:
            request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "",
        });
        return HttpClientResponse.fromWeb(request, new Response(null, { status: 200 }));
      }),
    ),
  );

// A developer's own OTEL_* variables would otherwise pick the endpoints.
const layerEmptyEnv = ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }));

const encodeObservabilitySettingsFile = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({ observability: Schema.Record(Schema.String, Schema.String) }),
  ),
);

const writeObservabilitySettings = Effect.fn(function* (
  environmentLayer: ReturnType<typeof layerEnvironmentFor>,
  observability: Readonly<Record<string, string>>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const { path, serverSettingsPath } = yield* Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    return environment;
  }).pipe(Effect.provide(environmentLayer));
  yield* fileSystem.makeDirectory(path.dirname(serverSettingsPath), { recursive: true });
  yield* fileSystem.writeFileString(
    serverSettingsPath,
    encodeObservabilitySettingsFile({ observability }),
  );
});

describe("DesktopObservability", () => {
  it.effect("buffers backend child output and persists it only when a failure is reported", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t2-desktop-backend-output-log-test-",
      });
      const layerEnvironment = layerEnvironmentFor(baseDir, false);
      const logPath = yield* Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        return environment.path.join(environment.logDir, "server-child.log");
      }).pipe(Effect.provide(layerEnvironment));
      const tracePath = yield* Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        return environment.path.join(environment.logDir, "desktop.trace.ndjson");
      }).pipe(Effect.provide(layerEnvironment));

      yield* Effect.gen(function* () {
        const factory = yield* DesktopObservability.DesktopBackendOutputLogFactory;
        const outputLog = yield* factory.forInstance("primary");
        yield* outputLog.beginSession({
          details: "pid=123 port=3772 cwd=/repo",
        });
        yield* outputLog.writeOutputChunk("stdout", new TextEncoder().encode("hello server\n"));
        assert.isFalse(yield* fileSystem.exists(logPath));
        yield* outputLog.persistFailure({ details: "code=1" });
        yield* outputLog.beginSession({ details: "pid=456" });
        yield* outputLog.writeOutputChunk("stderr", new TextEncoder().encode("normal shutdown\n"));
        yield* outputLog.discardSession;
      }).pipe(
        Effect.annotateLogs({ runId: "test-run" }),
        Effect.provide(DesktopObservability.layer.pipe(Layer.provideMerge(layerEnvironment))),
      );

      const log = yield* fileSystem.readFileString(logPath);
      const lines = log.trimEnd().split("\n");
      const start = yield* decodeDesktopBackendChildLogRecord(lines[0] ?? "");
      const output = yield* decodeDesktopBackendChildLogRecord(lines[1] ?? "");
      const end = yield* decodeDesktopBackendChildLogRecord(lines[2] ?? "");

      assert.equal(lines.length, 3);
      assert.equal(start.message, "backend child process failure output start");
      assert.equal(start.level, "ERROR");
      assert.equal(start.annotations.component, "desktop-backend-child");
      assert.equal(start.annotations.runId, "test-run");
      assert.equal(start.annotations.instanceId, "primary");
      assert.equal(start.annotations.phase, "START");
      assert.equal(start.annotations.details, "pid=123 port=3772 cwd=/repo");

      assert.equal(output.message, "backend child process output");
      assert.equal(output.level, "INFO");
      assert.equal(output.annotations.component, "desktop-backend-child");
      assert.equal(output.annotations.runId, "test-run");
      assert.equal(output.annotations.instanceId, "primary");
      assert.equal(output.annotations.stream, "stdout");
      assert.equal(output.annotations.text, "hello server\n");

      assert.equal(end.message, "backend child process failure output end");
      assert.equal(end.level, "ERROR");
      assert.equal(end.annotations.instanceId, "primary");
      assert.equal(end.annotations.phase, "END");
      assert.equal(end.annotations.details, "code=1");

      const traceRecords = (yield* fileSystem.readFileString(tracePath))
        .trim()
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => decodeTraceRecordLine(line));
      assert.isFalse(
        traceRecords.some(
          (record) => record.name === "desktop.observability.backendOutput.writeOutputChunk",
        ),
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeHttpClient.layerUndici, layerEmptyEnv)),
    ),
  );

  it.effect("keeps buffering output after a non-terminal failure snapshot", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t2-desktop-backend-output-snapshot-test-",
      });
      const layerEnvironment = layerEnvironmentFor(baseDir, false);
      const logPath = yield* Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        return environment.path.join(environment.logDir, "server-child.log");
      }).pipe(Effect.provide(layerEnvironment));

      yield* Effect.gen(function* () {
        const factory = yield* DesktopObservability.DesktopBackendOutputLogFactory;
        const outputLog = yield* factory.forInstance("primary");
        yield* outputLog.beginSession({ details: "pid=123" });
        yield* outputLog.writeOutputChunk("stdout", new TextEncoder().encode("before timeout\n"));
        yield* outputLog.persistFailureSnapshot({ details: "readiness timeout" });
        yield* outputLog.writeOutputChunk("stderr", new TextEncoder().encode("after timeout\n"));
        yield* outputLog.persistFailure({ details: "code=1" });
      }).pipe(
        Effect.annotateLogs({ runId: "test-run" }),
        Effect.provide(DesktopObservability.layer.pipe(Layer.provideMerge(layerEnvironment))),
      );

      const records = yield* Effect.forEach(
        (yield* fileSystem.readFileString(logPath)).trimEnd().split("\n"),
        (line) => decodeDesktopBackendChildLogRecord(line),
      );
      assert.equal(
        records.some((record) => record.annotations.text === "after timeout\n"),
        true,
      );
      assert.equal(records.at(-1)?.annotations.details, "code=1");
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeHttpClient.layerUndici, layerEmptyEnv)),
    ),
  );

  it.effect("retains only the last mebibyte of backend child output", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t2-desktop-backend-output-bound-test-",
      });
      const layerEnvironment = layerEnvironmentFor(baseDir, false);
      const logPath = yield* Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        return environment.path.join(environment.logDir, "server-child.log");
      }).pipe(Effect.provide(layerEnvironment));
      const maxBufferedBytes = 1024 * 1024;
      const discardedPrefixBytes = 128;
      const output = new Uint8Array(maxBufferedBytes + discardedPrefixBytes);
      output.fill("x".charCodeAt(0));
      output.fill("y".charCodeAt(0), 0, discardedPrefixBytes);
      output.set(new TextEncoder().encode("échec\n"), discardedPrefixBytes - 1);

      yield* Effect.scoped(
        Effect.gen(function* () {
          const factory = yield* DesktopObservability.DesktopBackendOutputLogFactory;
          const outputLog = yield* factory.forInstance("primary");
          yield* outputLog.beginSession({ details: "pid=123" });
          const pipeReadBytes = 64 * 1024;
          for (let offset = 0; offset < output.length; offset += pipeReadBytes) {
            yield* outputLog.writeOutputChunk(
              "stderr",
              output.subarray(offset, offset + pipeReadBytes),
            );
          }
          yield* outputLog.persistFailure({ details: "code=1" });
          yield* outputLog.beginSession({ details: "pid=456" });
          yield* outputLog.writeOutputChunk("stderr", output);
          yield* outputLog.persistFailure({ details: "code=1" });
          const err = (...bytes: Array<number>) =>
            outputLog.writeOutputChunk("stderr", Uint8Array.of(...bytes));
          const out = (reads: number) =>
            outputLog
              .writeOutputChunk("stdout", Uint8Array.of(0x7a))
              .pipe(Effect.repeat({ times: reads - 1 }));
          yield* outputLog.beginSession({ details: "pid=789" });
          yield* Effect.all([err(0xf0), err(0x9f), out(254), err(0x98, 0x80, 0x6f, 0x6b)]);
          yield* outputLog.persistFailureSnapshot({ details: "evicted lead byte" });
          yield* Effect.all([err(0xc3), out(256), err(0xa9, 0x6f, 0x6b)]);
          yield* outputLog.persistFailure({ details: "code=1" });
        }).pipe(
          Effect.provide(DesktopObservability.layer.pipe(Layer.provideMerge(layerEnvironment))),
        ),
      );

      const records = yield* Effect.forEach(
        (yield* fileSystem.readFileString(logPath)).trimEnd().split("\n"),
        (line) => decodeDesktopBackendChildLogRecord(line),
      );
      const text = records
        .filter((record) => record.annotations.stream === "stderr")
        .map((record) => String(record.annotations.text))
        .join("");
      assert.equal(text.split("\n", 1)[0], "chec");
      assert.equal(new TextEncoder().encode(text).byteLength, 2 * (maxBufferedBytes - 1) + 4);
      assert.isFalse(text.includes("y"));
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeHttpClient.layerUndici, layerEmptyEnv)),
    ),
  );

  it.effect("startup prunes only canonical rotation suffixes", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t2-desktop-rotating-prune-test-",
      });
      const filePath = `${directory}/server-child.log`;
      const retained = ["1", "3", "04", "4.0", "4e0", "0x4", "+4", "notes"];
      for (const suffix of [...retained, "4", "50"]) {
        yield* fileSystem.writeFileString(`${filePath}.${suffix}`, suffix);
      }

      yield* DesktopObservability.makeRotatingLogFileWriter({ filePath, maxFiles: 3 });

      assert.deepEqual(
        (yield* fileSystem.readDirectory(directory)).sort(),
        retained.map((suffix) => `server-child.log.${suffix}`).sort(),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps earlier backups while the active log cannot be renamed", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t2-desktop-rotating-locked-test-",
      });
      const filePath = `${directory}/server-child.log`;
      yield* fileSystem.writeFileString(`${filePath}.1`, "previous");
      yield* fileSystem.writeFileString(`${filePath}.2`, "oldest");
      const writer = yield* DesktopObservability.makeRotatingLogFileWriter({
        filePath,
        maxBytes: 4,
        maxFiles: 2,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fileSystem,
          rename: (source, target) =>
            source === filePath
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "rename",
                    pathOrDescriptor: source,
                  }),
                )
              : fileSystem.rename(source, target),
        }),
      );

      for (let attempt = 0; attempt < 3; attempt += 1) {
        yield* writer.writeText("12345\n");
      }

      assert.deepEqual(
        [
          yield* fileSystem.readFileString(`${filePath}.1`),
          yield* fileSystem.readFileString(`${filePath}.2`),
        ],
        ["previous", "oldest"],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps a log left staged by an interrupted rotation as a backup", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t2-desktop-rotating-staged-test-",
      });
      const filePath = `${directory}/server-child.log`;
      yield* fileSystem.writeFileString(filePath, "active");
      yield* fileSystem.writeFileString(`${filePath}.rotating`, "staged");
      yield* fileSystem.writeFileString(`${filePath}.1`, "previous");
      const writer = yield* DesktopObservability.makeRotatingLogFileWriter({
        filePath,
        maxBytes: 8,
        maxFiles: 3,
      });

      yield* writer.writeText("12345\n");

      assert.deepEqual(
        [
          yield* fileSystem.readFileString(`${filePath}.1`),
          yield* fileSystem.readFileString(`${filePath}.2`),
          yield* fileSystem.readFileString(`${filePath}.3`),
          yield* fileSystem.exists(`${filePath}.rotating`),
        ],
        ["active", "staged", "previous", false],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("bounds the number of retained backend child output chunks", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t2-desktop-backend-output-chunks-test-",
      });
      const layerEnvironment = layerEnvironmentFor(baseDir, false);
      const logPath = yield* Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        return environment.path.join(environment.logDir, "server-child.log");
      }).pipe(Effect.provide(layerEnvironment));

      yield* Effect.scoped(
        Effect.gen(function* () {
          const factory = yield* DesktopObservability.DesktopBackendOutputLogFactory;
          const outputLog = yield* factory.forInstance("primary");
          yield* outputLog.beginSession({ details: "pid=123" });
          for (let index = 0; index < 300; index += 1) {
            yield* outputLog.writeOutputChunk("stderr", Uint8Array.of(index % 128));
          }
          yield* outputLog.persistFailure({ details: "code=1" });
        }).pipe(
          Effect.provide(DesktopObservability.layer.pipe(Layer.provideMerge(layerEnvironment))),
        ),
      );

      const lines = (yield* fileSystem.readFileString(logPath)).trimEnd().split("\n");
      assert.equal(lines.length, 258);
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeHttpClient.layerUndici, layerEmptyEnv)),
    ),
  );

  it.effect("exports main process log records to the configured logs endpoint", () => {
    const requests: Array<ExportedRequest> = [];
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t2-desktop-observability-test-",
      });
      const layerEnvironment = layerEnvironmentFor(baseDir, true, {
        T2CODE_OTLP_LOGS_URL: "https://collector.example.com/v1/logs",
        T2CODE_OTLP_HEADERS: "x-scope=desktop",
      });
      const tracePath = yield* Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        return environment.path.join(environment.logDir, "desktop.trace.ndjson");
      }).pipe(Effect.provide(layerEnvironment));

      yield* Effect.scoped(
        Effect.logInfo("desktop log export").pipe(
          Effect.withSpan("desktop-log-export-test"),
          Effect.provide(DesktopObservability.layer.pipe(Layer.provideMerge(layerEnvironment))),
        ),
      );

      assert.lengthOf(requests, 1);
      const [request] = requests;
      assert.strictEqual(request?.url, "https://collector.example.com/v1/logs");
      assert.include(request?.body ?? "", "desktop log export");
      assert.include(request?.body ?? "", "service.runtime");
      assert.strictEqual(request?.headers["x-scope"], "desktop");

      const record = (yield* fileSystem.readFileString(tracePath))
        .trim()
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => decodeTraceRecordLine(line))
        .find((entry) => entry.name === "desktop-log-export-test");
      assert.notEqual(record, undefined);
      assert.lengthOf(record?.events ?? [], 0);
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, layerCollector(requests), layerEmptyEnv)),
    );
  });

  it.effect("exports to an OTEL endpoint over Settings, with its own headers and protocol", () => {
    const requests: Array<ExportedRequest> = [];
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t2-desktop-observability-test-",
      });
      const layerEnvironment = layerEnvironmentFor(baseDir, true, {
        T2CODE_OTLP_HEADERS: "x-scope=desktop",
      });
      yield* writeObservabilitySettings(layerEnvironment, {
        otlpLogsUrl: "https://settings.example.com/v1/logs",
      });

      yield* Effect.scoped(
        Effect.logInfo("desktop otel export").pipe(
          Effect.provide(DesktopObservability.layer.pipe(Layer.provideMerge(layerEnvironment))),
        ),
      );

      assert.lengthOf(requests, 1);
      const [request] = requests;
      assert.strictEqual(request?.url, "https://collector.example.com/v1/logs");
      assert.strictEqual(request?.headers["x-otel"], "desktop");
      assert.strictEqual(request?.headers["x-scope"], undefined);
      assert.strictEqual(request?.headers["content-type"], "application/json");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          layerCollector(requests),
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: {
                OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector.example.com",
                OTEL_EXPORTER_OTLP_HEADERS: "x-otel=desktop",
                OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: "http/json",
              },
            }),
          ),
        ),
      ),
    );
  });

  it.effect("keeps its service name while OTEL resource attributes add dimensions", () => {
    const requests: Array<ExportedRequest> = [];
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t2-desktop-observability-test-",
      });
      const layerEnvironment = layerEnvironmentFor(baseDir, true, {
        T2CODE_OTLP_LOGS_URL: "https://collector.example.com/v1/logs",
      });

      yield* Effect.scoped(
        Effect.logInfo("desktop service name").pipe(
          Effect.provide(DesktopObservability.layer.pipe(Layer.provideMerge(layerEnvironment))),
        ),
      );

      assert.lengthOf(requests, 1);
      const body = requests[0]?.body ?? "";
      assert.include(body, '"stringValue":"t2code-desktop"');
      assert.include(body, "deployment.environment.name");
      assert.include(body, '"key":"service.namespace","value":{"stringValue":"t2code"}');
      assert.notInclude(body, "renamed");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          layerCollector(requests),
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: {
                OTEL_SERVICE_NAME: "renamed",
                OTEL_RESOURCE_ATTRIBUTES:
                  "service.name=renamed,service.namespace=renamed,deployment.environment.name=development",
              },
            }),
          ),
        ),
      ),
    );
  });

  it.effect("exports nothing to Settings for logs an unusable OTEL endpoint claimed", () => {
    const requests: Array<ExportedRequest> = [];
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t2-desktop-observability-test-",
      });
      const layerEnvironment = layerEnvironmentFor(baseDir, true, {
        T2CODE_OTLP_HEADERS: "x-scope=desktop",
      });
      yield* writeObservabilitySettings(layerEnvironment, {
        otlpLogsUrl: "https://settings.example.com/v1/logs",
      });

      yield* Effect.scoped(
        Effect.logInfo("desktop otel off").pipe(
          Effect.provide(DesktopObservability.layer.pipe(Layer.provideMerge(layerEnvironment))),
        ),
      );

      assert.lengthOf(requests, 0);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          layerCollector(requests),
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: {
                OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector.example.com",
                OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: "grpc",
              },
            }),
          ),
        ),
      ),
    );
  });

  it.effect("exports kill switch warnings through the configured logger", () => {
    const requests: Array<ExportedRequest> = [];
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t2-desktop-observability-test-",
      });
      const layerEnvironment = layerEnvironmentFor(baseDir, true, {
        T2CODE_OTLP_LOGS_URL: "https://collector.example.com/v1/logs",
      });

      yield* Effect.scoped(
        Effect.void.pipe(
          Effect.provide(DesktopObservability.layer.pipe(Layer.provideMerge(layerEnvironment))),
        ),
      );

      assert.include(requests[0]?.body ?? "", "OTEL_SDK_DISABLED=1 was read as false");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          layerCollector(requests),
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: { OTEL_SDK_DISABLED: "1" } })),
        ),
      ),
    );
  });

  it.effect("reads every signal endpoint from Settings when the environment names none", () => {
    const requests: Array<ExportedRequest> = [];
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t2-desktop-observability-test-",
      });
      const layerEnvironment = layerEnvironmentFor(baseDir);
      yield* writeObservabilitySettings(layerEnvironment, {
        otlpTracesUrl: "https://settings.example.com/v1/traces",
        otlpLogsUrl: "https://settings.example.com/v1/logs",
        otlpMetricsUrl: "https://settings.example.com/v1/metrics",
      });

      yield* Effect.scoped(
        Effect.logInfo("desktop log export from settings").pipe(
          Effect.withSpan("desktop-settings-export-test"),
          Effect.provide(DesktopObservability.layer.pipe(Layer.provideMerge(layerEnvironment))),
        ),
      );

      assert.deepEqual(requests.map((request) => request.url).toSorted(), [
        "https://settings.example.com/v1/logs",
        "https://settings.example.com/v1/traces",
      ]);
      assert.include(
        requests.find((request) => request.url.endsWith("/v1/logs"))?.body ?? "",
        "desktop log export from settings",
      );
      assert.include(
        requests.find((request) => request.url.endsWith("/v1/traces"))?.body ?? "",
        "desktop-settings-export-test",
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, layerCollector(requests), layerEmptyEnv)),
    );
  });

  it.effect("stays off the network when no endpoint is configured", () => {
    const requests: Array<ExportedRequest> = [];
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t2-desktop-observability-test-",
      });

      yield* Effect.scoped(
        Effect.logInfo("desktop log stays local").pipe(
          Effect.withSpan("desktop-offline-test"),
          Effect.provide(
            DesktopObservability.layer.pipe(Layer.provideMerge(layerEnvironmentFor(baseDir))),
          ),
        ),
      );

      assert.lengthOf(requests, 0);
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, layerCollector(requests), layerEmptyEnv)),
    );
  });

  it.effect("stops every export when the OpenTelemetry SDK is disabled", () => {
    const requests: Array<ExportedRequest> = [];
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t2-desktop-observability-test-",
      });
      const layerEnvironment = layerEnvironmentFor(baseDir);
      yield* writeObservabilitySettings(layerEnvironment, {
        otlpTracesUrl: "https://settings.example.com/v1/traces",
        otlpLogsUrl: "https://settings.example.com/v1/logs",
      });

      yield* Effect.scoped(
        Effect.logInfo("desktop log stays local when disabled").pipe(
          Effect.withSpan("desktop-disabled-test"),
          Effect.provide(DesktopObservability.layer.pipe(Layer.provideMerge(layerEnvironment))),
        ),
      );

      assert.lengthOf(requests, 0);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          layerCollector(requests),
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: { OTEL_SDK_DISABLED: "true" } })),
        ),
      ),
    );
  });

  it.effect("reports the app's own version for an unpackaged desktop run", () => {
    const requests: Array<ExportedRequest> = [];
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t2-desktop-observability-test-",
      });
      const layerEnvironment = layerEnvironmentFor(baseDir);
      yield* writeObservabilitySettings(layerEnvironment, {
        otlpLogsUrl: "https://settings.example.com/v1/logs",
      });

      yield* Effect.scoped(
        Effect.logInfo("desktop resource under test").pipe(
          Effect.provide(DesktopObservability.layer.pipe(Layer.provideMerge(layerEnvironment))),
        ),
      );

      const body = requests.map((request) => request.body).join("\n");
      assert.include(
        body,
        `"key":"service.version","value":{"stringValue":"${desktopPackageJson.version}"}`,
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, layerCollector(requests), layerEmptyEnv)),
    );
  });

  it.effect("describes the Node runtime and the desktop mode under semantic or t2code keys", () => {
    const requests: Array<ExportedRequest> = [];
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t2-desktop-observability-test-",
      });
      const layerEnvironment = layerEnvironmentFor(baseDir);
      yield* writeObservabilitySettings(layerEnvironment, {
        otlpLogsUrl: "https://settings.example.com/v1/logs",
      });

      yield* Effect.scoped(
        Effect.logInfo("desktop resource under test").pipe(
          Effect.provide(DesktopObservability.layer.pipe(Layer.provideMerge(layerEnvironment))),
        ),
      );

      const body = requests.map((request) => request.body).join("\n");
      assert.include(body, '"key":"process.runtime.name","value":{"stringValue":"nodejs"}');
      assert.include(
        body,
        `"key":"process.runtime.version","value":{"stringValue":"${process.versions.node}"}`,
      );
      assert.include(body, '"key":"t2code.desktop.mode","value":{"stringValue":"development"}');
      assert.notInclude(body, "service.mode");
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, layerCollector(requests), layerEmptyEnv)),
    );
  });
});
