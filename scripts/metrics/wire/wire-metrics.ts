#!/usr/bin/env node
// Runs and compares T3 Code's bidirectional server wire transfer benchmark and client wire
// efficiency suite. See docs/internals/16_performance-regressions.md.

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { MetricsError } from "../core/run.ts";
import {
  ClientWireBenchmarkSchema,
  WireSnapshotSchema,
  WireTransferBenchmarkSchema,
  compareWireSnapshots,
  formatWireSummary,
  normalizeWireSnapshot,
  type ClientWireBenchmark,
  type WireSnapshot,
  type WireTransferBenchmark,
} from "./report.ts";

const REPO_ROOT_URL = new URL("../../..", import.meta.url);
const SERVER_BENCHMARK_TEST = "apps/server/benchmarks/wireTransferBenchmark.integration.test.ts";
const CLIENT_BENCHMARK_TEST = "packages/client-runtime/benchmarks/wireEfficiency.test.ts";

const decodeUnknownJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeServerJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(WireTransferBenchmarkSchema),
);
const decodeClientJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ClientWireBenchmarkSchema),
);
const encodeSnapshotJson = Schema.encodeEffect(fromJsonStringPretty(WireSnapshotSchema));

const readSnapshotFile = Effect.fn("wireMetrics.readSnapshotFile")(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const content = yield* fs
    .readFileString(filePath)
    .pipe(
      Effect.mapError(
        (error) => new MetricsError({ message: `could not read ${filePath}: ${error.message}` }),
      ),
    );
  const parsed = yield* decodeUnknownJson(content).pipe(
    Effect.mapError(
      (cause) => new MetricsError({ message: `${filePath} is not valid JSON`, cause }),
    ),
  );
  const snapshot = normalizeWireSnapshot(parsed);
  if (snapshot === null) {
    return yield* new MetricsError({
      message: `${filePath} is not a recognized wire benchmark snapshot, server result, or client result`,
    });
  }
  return snapshot;
});

const runVitestSuite = Effect.fn("wireMetrics.runVitestSuite")(function* (input: {
  readonly label: string;
  readonly testFile: string;
  readonly extraEnv: Readonly<Record<string, string>>;
}) {
  const path = yield* Path.Path;
  const repoRoot = yield* path
    .fromFileUrl(REPO_ROOT_URL)
    .pipe(
      Effect.mapError(
        (cause) =>
          new MetricsError({ message: "failed to resolve repository root filesystem path", cause }),
      ),
    );
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const command = ChildProcess.make("vp", ["test", "run", input.testFile], {
    cwd: repoRoot,
    env: input.extraEnv,
    extendEnv: true,
    stdout: "inherit",
    stderr: "inherit",
  });
  const exitCode = yield* spawner
    .exitCode(command)
    .pipe(
      Effect.mapError(
        (error) =>
          new MetricsError({ message: `failed to spawn ${input.label}: ${error.message}` }),
      ),
    );
  return Number(exitCode);
});

const runCommand = Command.make(
  "run",
  {
    only: Flag.Literals("only", ["all", "server", "client"]).pipe(
      Flag.withDefault("all"),
      Flag.withDescription("Run all wire benchmarks, only server, or only client."),
    ),
    out: Flag.String("out").pipe(
      Flag.optional,
      Flag.withDescription("Write the combined JSON snapshot to this path."),
    ),
  },
  (input) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const runServer = input.only === "all" || input.only === "server";
        const runClient = input.only === "all" || input.only === "client";

        const workDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-wire-metrics-" });
        const serverJsonPath = path.join(workDir, "wire-transfer-benchmark.json");
        const serverMdPath = path.join(workDir, "wire-transfer-benchmark.md");
        const clientJsonPath = path.join(workDir, "client-wire-benchmark.json");
        const clientMdPath = path.join(workDir, "client-wire-benchmark.md");

        let failed = false;
        let server: WireTransferBenchmark | undefined;
        let client: ClientWireBenchmark | undefined;

        if (runServer) {
          const code = yield* runVitestSuite({
            label: "server wire benchmark",
            testFile: SERVER_BENCHMARK_TEST,
            extraEnv: {
              T3CODE_WIRE_BENCHMARK_RESULT_PATH: serverJsonPath,
              T3CODE_WIRE_BENCHMARK_REPORT_PATH: serverMdPath,
            },
          });
          if (code !== 0) failed = true;
          if (yield* fs.exists(serverJsonPath)) {
            const raw = yield* fs.readFileString(serverJsonPath);
            server = yield* decodeServerJson(raw).pipe(
              Effect.mapError(
                (cause) =>
                  new MetricsError({
                    message: "server wire benchmark wrote unexpected JSON",
                    cause,
                  }),
              ),
            );
          }
        }

        if (runClient) {
          const code = yield* runVitestSuite({
            label: "client wire efficiency benchmark",
            testFile: CLIENT_BENCHMARK_TEST,
            extraEnv: {
              T3CODE_CLIENT_WIRE_BENCHMARK_RESULT_PATH: clientJsonPath,
              T3CODE_CLIENT_WIRE_BENCHMARK_REPORT_PATH: clientMdPath,
            },
          });
          if (code !== 0) failed = true;
          if (yield* fs.exists(clientJsonPath)) {
            const raw = yield* fs.readFileString(clientJsonPath);
            client = yield* decodeClientJson(raw).pipe(
              Effect.mapError(
                (cause) =>
                  new MetricsError({
                    message: "client wire benchmark wrote unexpected JSON",
                    cause,
                  }),
              ),
            );
          }
        }

        if (server === undefined && client === undefined) {
          return yield* new MetricsError({ message: "no wire benchmark results were produced" });
        }

        const snapshot: WireSnapshot = {
          schemaVersion: 1,
          ...(server === undefined ? {} : { server }),
          ...(client === undefined ? {} : { client }),
        };

        yield* Console.log(formatWireSummary(snapshot));

        if (Option.isSome(input.out)) {
          const outPath = path.resolve(input.out.value);
          yield* fs.makeDirectory(path.dirname(outPath), { recursive: true });
          const encoded = yield* encodeSnapshotJson(snapshot).pipe(
            Effect.mapError(
              (cause) =>
                new MetricsError({ message: `failed to encode snapshot for ${outPath}`, cause }),
            ),
          );
          yield* fs.writeFileString(outPath, `${encoded}\n`);
          yield* Console.error(`wrote ${outPath}`);
        }

        if (failed) {
          return yield* new MetricsError({ message: "one or more wire benchmark checks failed" });
        }
      }),
    ),
).pipe(
  Command.withDescription(
    "Run the real server bidirectional wire benchmark and/or client wire efficiency suite.",
  ),
);

const compareCommand = Command.make(
  "compare",
  {
    before: Argument.String("before").pipe(Argument.withDescription("Baseline JSON path.")),
    after: Argument.String("after").pipe(Argument.withDescription("Candidate JSON path.")),
    all: Flag.Boolean("all").pipe(
      Flag.withDefault(false),
      Flag.withDescription("List every scenario instead of only changed or failing ones."),
    ),
    failOnRegression: Flag.Boolean("fail-on-regression").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Exit non-zero if any metric regressed or exceeded its ceiling."),
    ),
  },
  Effect.fn("wireMetrics.compare")(function* (input) {
    const before = yield* readSnapshotFile(input.before);
    const after = yield* readSnapshotFile(input.after);
    const comparison = compareWireSnapshots(before, after, { all: input.all });
    yield* Console.log(comparison.markdown);
    if (input.failOnRegression && (comparison.hasCeilingViolation || comparison.hasRegression)) {
      return yield* new MetricsError({
        message: comparison.hasCeilingViolation
          ? "candidate exceeded one or more wire ceilings"
          : "candidate regressed one or more wire metrics",
      });
    }
  }),
).pipe(
  Command.withDescription(
    "Compare two saved wire benchmark JSON files (combined snapshot, server result, or client result).",
  ),
);

const summaryCommand = Command.make(
  "summary",
  { file: Argument.String("file").pipe(Argument.withDescription("Saved wire benchmark JSON.")) },
  Effect.fn("wireMetrics.summary")(function* (input) {
    const snapshot = yield* readSnapshotFile(input.file);
    yield* Console.log(formatWireSummary(snapshot));
  }),
).pipe(Command.withDescription("Print a saved wire benchmark JSON as Markdown tables."));

const wireMetricsCommand = Command.make("wire-metrics").pipe(
  Command.withDescription(
    `Measure and compare Pipeline wire bytes (RX + TX) and client wire efficiency.

Examples:
  vp run report:wire run --out /tmp/wire-before.json
  vp run report:wire run --only server --out /tmp/server-wire.json
  vp run report:wire compare /tmp/wire-before.json /tmp/wire-after.json`,
  ),
  Command.withSubcommands([runCommand, compareCommand, summaryCommand]),
);

if (import.meta.main) {
  Command.run(wireMetricsCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    Effect.catchTags({
      MetricsError: (error) =>
        Console.error(`wire-metrics: ${error.message}`).pipe(
          Effect.andThen(
            Effect.sync(() => {
              process.exitCode = 1;
            }),
          ),
        ),
    }),
    NodeRuntime.runMain,
  );
}
