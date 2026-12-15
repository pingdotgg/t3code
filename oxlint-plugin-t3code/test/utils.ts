import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as NodeModule from "node:module";

// Resolve the real oxlint package via vite-plus so both pnpm virtual-store
// and hoisted layouts work, and cache the path at module load.
const oxlintPackageJsonPath = NodeModule.createRequire(
  NodeModule.createRequire(import.meta.url).resolve("vite-plus/package.json"),
).resolve("oxlint/package.json");

class OxlintFixtureFailure extends Schema.TaggedError<OxlintFixtureFailure>()(
  "OxlintFixtureFailure",
  {
    exitCode: Schema.Number,
    stdout: Schema.String,
    stderr: Schema.String,
  },
) {}

const isOxlintFixtureFailure = Schema.is(OxlintFixtureFailure);

class OxlintHarnessFailure extends Schema.TaggedError<OxlintHarnessFailure>()(
  "OxlintHarnessFailure",
  {
    exitCode: Schema.Number,
    stdout: Schema.String,
    stderr: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

class OxlintFixtureExpectedFailure extends Schema.TaggedError<OxlintFixtureExpectedFailure>()(
  "OxlintFixtureExpectedFailure",
  { ruleName: Schema.String },
) {
  override get message() {
    return `Expected oxlint to report a failure for rule ${this.ruleName}, but it passed.`;
  }
}

const OxlintJsonDiagnosticSchema = Schema.Struct({
  message: Schema.String,
  code: Schema.optional(Schema.NullOr(Schema.String)),
  severity: Schema.optional(Schema.String),
  filename: Schema.optional(Schema.NullOr(Schema.String)),
  help: Schema.optional(Schema.NullOr(Schema.String)),
});

type OxlintJsonDiagnostic = typeof OxlintJsonDiagnosticSchema.Type;

const OxlintJsonReportSchema = Schema.Struct({
  diagnostics: Schema.Array(OxlintJsonDiagnosticSchema),
  number_of_files: Schema.Number,
});

const encodeOxlintConfig = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeOxlintReport = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OxlintJsonReportSchema),
);

interface RuleHarness {
  readonly run: (
    source: string,
  ) => Effect.Effect<
    string,
    OxlintFixtureFailure | OxlintHarnessFailure | PlatformError.PlatformError | Schema.SchemaError,
    NodeServices.NodeServices
  >;
  readonly runAndExpectFailure: (
    source: string,
  ) => Effect.Effect<
    string,
    | OxlintFixtureExpectedFailure
    | OxlintHarnessFailure
    | PlatformError.PlatformError
    | Schema.SchemaError,
    NodeServices.NodeServices
  >;
  readonly valid: (name: string, source: string) => void;
  readonly invalid: (name: string, source: string, assertion?: (output: string) => void) => void;
}

interface RuleHarnessOptions {
  readonly filename?: string;
  readonly ruleOptions?: ReadonlyArray<unknown>;
}

interface BatchFixtureCase {
  readonly ruleName: string;
  readonly filename: string;
  readonly ruleOptions: ReadonlyArray<unknown>;
  readonly source: string;
}

interface BatchCaseResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

type BatchError =
  | OxlintFixtureFailure
  | OxlintHarnessFailure
  | PlatformError.PlatformError
  | Schema.SchemaError;

type BatchOutcome =
  | { readonly _tag: "Success"; readonly results: ReadonlyMap<number, BatchCaseResult> }
  | { readonly _tag: "Failure"; readonly error: BatchError };

interface BatchState {
  readonly testPath: string | undefined;
  readonly cases: Array<BatchFixtureCase>;
  readonly semaphore: Semaphore.Semaphore;
  outcome: BatchOutcome | undefined;
}

let pendingBatch: BatchState | undefined;

const getOrCreatePendingBatch = (): BatchState => {
  // With --no-isolate, a fully skipped file never runs a test to clear its batch.
  const testPath = expect.getState().testPath;
  if (pendingBatch === undefined || pendingBatch.testPath !== testPath) {
    pendingBatch = {
      testPath,
      cases: [],
      semaphore: Semaphore.makeUnsafe(1),
      outcome: undefined,
    };
  }
  return pendingBatch;
};

const normalizeFixtureFilename = (
  filename: string,
): Effect.Effect<string, OxlintHarnessFailure> => {
  const normalized = filename.replaceAll("\\", "/").replace(/^[a-zA-Z]:/, "");
  const segments = normalized.split("/").filter((segment) => segment.length > 0 && segment !== ".");
  if (segments.includes("..")) {
    return Effect.fail(
      new OxlintHarnessFailure({
        exitCode: 1,
        stdout: `Fixture filename must stay within its case directory: ${filename}`,
        stderr: "",
      }),
    );
  }
  return Effect.succeed(segments.length > 0 ? segments.join("/") : "fixture.ts");
};

const normalizeLookupKey = (filePath: string, caseInsensitive: boolean): string => {
  const normalized = filePath.replaceAll("\\", "/");
  return caseInsensitive ? normalized.toLowerCase() : normalized;
};

const formatDiagnostic = (diagnostic: OxlintJsonDiagnostic): string =>
  [
    diagnostic.code ? `${diagnostic.code}: ${diagnostic.message}` : diagnostic.message,
    diagnostic.help,
  ]
    .filter((part): part is string => typeof part === "string" && part.length > 0)
    .join("\n");

const collectStreamAsString = <E>(stream: Stream.Stream<Uint8Array, E>): Effect.Effect<string, E> =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (acc, chunk) => acc + chunk,
    ),
  );

const spawnAndCollectOutput = Effect.fnUntraced(function* (command: ChildProcess.Command) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(command);

  const [stdout, stderr, exitCode] = yield* Effect.all(
    [
      collectStreamAsString(child.stdout),
      collectStreamAsString(child.stderr),
      child.exitCode.pipe(Effect.map(Number)),
    ],
    { concurrency: "unbounded" },
  );

  return { exitCode, stdout, stderr };
}, Effect.scoped);

const executeFixtureBatch = Effect.fnUntraced(function* (cases: ReadonlyArray<BatchFixtureCase>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const caseInsensitivePaths = path.sep === "\\";
  const rawFixtureDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-oxlint-" });
  const fixtureDir = yield* fs.realPath(rawFixtureDir);
  const configPath = path.join(fixtureDir, ".oxlintrc.json");
  const repoRoot = path.join(import.meta.dirname, "..", "..");
  const oxlintBin = path.join(path.dirname(oxlintPackageJsonPath), "bin", "oxlint");
  const pluginPath = path.join(repoRoot, "oxlint-plugin-t3code", "index.ts");

  const overrides: Array<{
    readonly files: ReadonlyArray<string>;
    readonly rules: Record<string, ReadonlyArray<unknown>>;
  }> = [];
  const targetPaths: Array<string> = [];
  const pathToCaseIndex = new Map<string, number>();

  for (let index = 0; index < cases.length; index += 1) {
    const entry = cases[index]!;
    const normalizedFilename = yield* normalizeFixtureFilename(entry.filename);
    const relativePosixPath = `case-${index}/${normalizedFilename}`;
    const relativeOsPath = path.join(`case-${index}`, ...normalizedFilename.split("/"));
    const sourcePath = path.join(fixtureDir, relativeOsPath);

    yield* fs.makeDirectory(path.dirname(sourcePath), { recursive: true });
    yield* fs.writeFileString(sourcePath, entry.source);

    overrides.push({
      files: [`case-${index}/**`],
      rules: { [entry.ruleName]: ["error", ...entry.ruleOptions] },
    });
    targetPaths.push(sourcePath);
    pathToCaseIndex.set(normalizeLookupKey(relativePosixPath, caseInsensitivePaths), index);
    pathToCaseIndex.set(normalizeLookupKey(sourcePath, caseInsensitivePaths), index);
    pathToCaseIndex.set(
      normalizeLookupKey(path.resolve(rawFixtureDir, relativeOsPath), caseInsensitivePaths),
      index,
    );
  }

  yield* fs.writeFileString(
    configPath,
    yield* encodeOxlintConfig({
      jsPlugins: [{ name: "t3code", specifier: pluginPath }],
      rules: {},
      overrides,
    }),
  );

  // Spawn via process.execPath so Windows runs the extensionless oxlint bin
  // with the current Node binary; `--threads 1` avoids worker-pool contention.
  const output = yield* spawnAndCollectOutput(
    ChildProcess.make(
      process.execPath,
      [oxlintBin, "--threads", "1", "--format", "json", "--config", configPath, ...targetPaths],
      { cwd: repoRoot },
    ),
  );

  const report = yield* decodeOxlintReport(output.stdout).pipe(
    Effect.mapError(
      (cause) =>
        new OxlintHarnessFailure({
          exitCode: output.exitCode || 1,
          stdout: output.stdout,
          stderr: output.stderr,
          cause,
        }),
    ),
  );

  if (report.number_of_files !== cases.length) {
    return yield* new OxlintHarnessFailure({
      exitCode: output.exitCode || 1,
      stdout: `Expected oxlint to check ${cases.length} fixture file(s), but it checked ${report.number_of_files}.\n${output.stdout}`,
      stderr: output.stderr,
    });
  }

  const errorDiagnosticsByCase = new Map<number, Array<OxlintJsonDiagnostic>>();
  let totalErrorDiagnostics = 0;

  for (const diagnostic of report.diagnostics) {
    if (diagnostic.severity === "warning") continue;
    totalErrorDiagnostics += 1;

    const filename = diagnostic.filename;
    const caseIndex =
      filename == null || filename.length === 0
        ? undefined
        : (pathToCaseIndex.get(normalizeLookupKey(filename, caseInsensitivePaths)) ??
          pathToCaseIndex.get(
            normalizeLookupKey(path.resolve(repoRoot, filename), caseInsensitivePaths),
          ) ??
          pathToCaseIndex.get(
            normalizeLookupKey(path.resolve(fixtureDir, filename), caseInsensitivePaths),
          ) ??
          pathToCaseIndex.get(
            normalizeLookupKey(path.resolve(rawFixtureDir, filename), caseInsensitivePaths),
          ));

    if (caseIndex === undefined) {
      return yield* new OxlintHarnessFailure({
        exitCode: output.exitCode || 1,
        stdout: output.stdout,
        stderr: output.stderr,
      });
    }

    const existing = errorDiagnosticsByCase.get(caseIndex);
    if (existing !== undefined) {
      existing.push(diagnostic);
    } else {
      errorDiagnosticsByCase.set(caseIndex, [diagnostic]);
    }
  }

  if (output.exitCode !== 0 && totalErrorDiagnostics === 0) {
    return yield* new OxlintHarnessFailure({
      exitCode: output.exitCode,
      stdout: output.stdout,
      stderr: output.stderr,
    });
  }

  const results = new Map<number, BatchCaseResult>();
  for (let index = 0; index < cases.length; index += 1) {
    const diagnostics = errorDiagnosticsByCase.get(index) ?? [];
    results.set(index, {
      exitCode: diagnostics.length > 0 ? output.exitCode || 1 : 0,
      stdout: diagnostics.map(formatDiagnostic).join("\n"),
      stderr: output.stderr,
    });
  }
  return results;
}, Effect.scoped);

const unwrapBatchCase = (
  outcome: BatchOutcome,
  caseIndex: number,
): Effect.Effect<string, BatchError> => {
  if (outcome._tag === "Failure") {
    return Effect.fail(outcome.error);
  }
  const caseResult = outcome.results.get(caseIndex);
  if (caseResult === undefined) {
    return Effect.fail(
      new OxlintHarnessFailure({
        exitCode: 1,
        stdout: `Missing oxlint result for fixture case ${caseIndex}.`,
        stderr: "",
      }),
    );
  }
  if (caseResult.exitCode !== 0) {
    return Effect.fail(
      new OxlintFixtureFailure({
        exitCode: caseResult.exitCode,
        stdout: caseResult.stdout,
        stderr: caseResult.stderr,
      }),
    );
  }
  return Effect.succeed(`${caseResult.stdout}${caseResult.stderr}`);
};

const evaluateBatchCase = (
  batch: BatchState,
  caseIndex: number,
): Effect.Effect<string, BatchError> =>
  batch.semaphore
    .withPermits(1)(
      Effect.gen(function* () {
        if (batch.outcome !== undefined) return batch.outcome;
        if (pendingBatch === batch) pendingBatch = undefined;
        const executed = yield* executeFixtureBatch(batch.cases).pipe(
          Effect.provide(NodeServices.layer),
          Effect.match({
            onFailure: (error): BatchOutcome => ({ _tag: "Failure", error }),
            onSuccess: (results): BatchOutcome => ({ _tag: "Success", results }),
          }),
        );
        batch.outcome = executed;
        return executed;
      }),
    )
    .pipe(Effect.flatMap((outcome) => unwrapBatchCase(outcome, caseIndex)));

export const createOxlintRuleHarness = (
  ruleName: string,
  options: RuleHarnessOptions = {},
): RuleHarness => {
  const [pluginName, shortRuleName] = ruleName.split("/");
  const diagnosticRuleName =
    pluginName && shortRuleName ? `${pluginName}\\(${shortRuleName}\\)` : ruleName;
  const filename = options.filename ?? "fixture.ts";
  const ruleOptions = options.ruleOptions ?? [];

  const expectFailure = <R>(
    effect: Effect.Effect<string, BatchError, R>,
  ): Effect.Effect<
    string,
    | OxlintFixtureExpectedFailure
    | OxlintHarnessFailure
    | PlatformError.PlatformError
    | Schema.SchemaError,
    R
  > =>
    effect.pipe(
      Effect.matchEffect({
        onFailure: (error) =>
          isOxlintFixtureFailure(error)
            ? Effect.succeed(
                `oxlint fixture failed with exit code ${error.exitCode}\n${error.stdout}\n${error.stderr}`,
              )
            : Effect.fail(error),
        onSuccess: () => Effect.fail(new OxlintFixtureExpectedFailure({ ruleName })),
      }),
    );

  const run: RuleHarness["run"] = (source) =>
    executeFixtureBatch([{ ruleName, filename, ruleOptions, source }]).pipe(
      Effect.flatMap((results) => unwrapBatchCase({ _tag: "Success", results }, 0)),
    );

  const runAndExpectFailure: RuleHarness["runAndExpectFailure"] = (source) =>
    expectFailure(run(source));

  const registerCase = (source: string) => {
    const batch = getOrCreatePendingBatch();
    const caseIndex = batch.cases.length;
    batch.cases.push({ ruleName, filename, ruleOptions, source });
    return { batch, caseIndex };
  };

  return {
    run,
    runAndExpectFailure,
    valid(name, source) {
      const { batch, caseIndex } = registerCase(source);
      describe(name, () => {
        it.effect("passes", () => evaluateBatchCase(batch, caseIndex));
      });
    },
    invalid(name, source, assertion) {
      const { batch, caseIndex } = registerCase(source);
      describe(name, () => {
        it.effect("reports the rule diagnostic", () =>
          expectFailure(evaluateBatchCase(batch, caseIndex)).pipe(
            Effect.tap((output) =>
              Effect.sync(() => {
                assert.match(output, new RegExp(diagnosticRuleName));
                assertion?.(output);
              }),
            ),
          ),
        );
      });
    },
  };
};
