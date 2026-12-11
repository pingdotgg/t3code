// oxlint-disable effecttsgo/node-builtin-import -- Knip and the TypeScript compiler host use synchronous Node paths.
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeWorkerThreads from "node:worker_threads";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import type { Preprocessor } from "knip";
// Knip needs the legacy compiler API, which TypeScript 7 no longer exports.
import ts from "typescript-legacy";

const schemaTypeId = "~effect/Schema/Schema";

// One tsconfig's files, each with the export names its issues mention. Only
// those names are checked: inferring the type of every export cost seconds.
interface Project {
  readonly cwd: string;
  readonly configPath: string | undefined;
  readonly files: ReadonlyArray<readonly [string, ReadonlyArray<string>]>;
}

// Each tsconfig needs its own program. The programs share parsed and bound
// files (Effect's and Node's declarations) through one registry, as the
// language service does. Without it, building 17 programs took about 13 s.
const registry = ts.createDocumentRegistry();

// Repo-relative with "/" on every platform.
const repoPath = (cwd: string, file: string) =>
  NodePath.relative(cwd, NodePath.resolve(cwd, file)).split(NodePath.sep).join("/");

// Returns each file with those of its names that are Effect schemas, and every
// file outside node_modules that the type check loaded to decide it.
function findSchemas({ cwd, configPath, files }: Project) {
  const config = configPath
    ? ts.getParsedCommandLineOfConfigFile(
        configPath,
        {},
        {
          ...ts.sys,
          onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
            throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
          },
        },
      )
    : undefined;
  if (config?.errors.length) {
    throw new Error(
      config.errors
        .map((error) => ts.flattenDiagnosticMessageText(error.messageText, "\n"))
        .join("\n"),
    );
  }
  const options: ts.CompilerOptions = {
    module: ts.ModuleKind.NodeNext,
    allowJs: true,
    ...config?.options,
    noEmit: true,
  };
  const host = ts.createCompilerHost(options);
  const key = registry.getKeyForCompilationSettings(options);
  host.getSourceFile = (fileName, languageVersionOrOptions) => {
    const text = host.readFile(fileName);
    if (text === undefined) return undefined;
    return registry.acquireDocumentWithKey(
      fileName,
      ts.sys.resolvePath(fileName) as ts.Path,
      options,
      key,
      ts.ScriptSnapshot.fromString(text),
      // Files do not change during one run.
      "1",
      undefined,
      languageVersionOrOptions,
    );
  };
  const program = ts.createProgram(
    files.map(([file]) => NodePath.resolve(cwd, file)),
    options,
    host,
  );
  const checker = program.getTypeChecker();
  const sources = program
    .getSourceFiles()
    .map((source) => source.fileName)
    .filter((file) => !file.includes("/node_modules/"))
    .map((file) => repoPath(cwd, file));
  const checked = files.flatMap(([filePath, names]) => {
    const source = program.getSourceFile(NodePath.resolve(cwd, filePath));
    const module = source && checker.getSymbolAtLocation(source);
    if (!source || !module) return [];
    const schemas = checker
      .getExportsOfModule(module)
      .filter((symbol) => names.includes(symbol.name))
      .flatMap((symbol) => {
        const exported =
          symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
        const target =
          exported.flags & ts.SymbolFlags.Value
            ? exported
            : checker.resolveName(symbol.name, source, ts.SymbolFlags.Value, false);
        if (!target) return [];
        const type = checker.getTypeOfSymbolAtLocation(target, target.valueDeclaration ?? source);
        const marker = type.getProperty(schemaTypeId);
        if (!marker) return [];
        const markerType = checker.getTypeOfSymbolAtLocation(marker, source);
        return markerType.isStringLiteral() && markerType.value === schemaTypeId
          ? [symbol.name]
          : [];
      });
    return [[filePath, schemas] as const];
  });
  return { sources, files: checked };
}

// The preprocessor loads this file again as each worker.
if (!NodeWorkerThreads.isMainThread) {
  const projects: ReadonlyArray<Project> = NodeWorkerThreads.workerData;
  NodeWorkerThreads.parentPort?.postMessage(projects.map(findSchemas));
}

// Three workers measured fastest. Each one parses Effect again, so more
// workers cost more than they save.
const WORKERS = Math.min(3, NodeOS.availableParallelism());

// knip-check.ts passes these; plain `knip` passes none and runs uncached.
const PreprocessorOptions = Schema.Struct({
  // Unused exports are reported in these workspaces only.
  exportWorkspaces: Schema.optional(Schema.Array(Schema.String)),
  // Where schema verdicts are kept between runs.
  verdicts: Schema.optional(Schema.String),
});
const decodeOptions = Schema.decodeUnknownEffect(Schema.fromJsonString(PreprocessorOptions));

// One type check's verdicts: whether each export name it was asked about is a
// schema, with the hash of every file it loaded. They hold while those files
// are unchanged; knip-check.ts discards the cache when resolution, a tsconfig
// or an installed package changes.
const Verdicts = Schema.Array(
  Schema.Struct({
    sources: Schema.Record(Schema.String, Schema.String),
    files: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Boolean)),
  }),
);
const VerdictsJson = Schema.fromJsonString(Verdicts);
const decodeVerdicts = Schema.decodeUnknownEffect(VerdictsJson);
const encodeVerdicts = Schema.encodeEffect(VerdictsJson);

const EXPORT_CATEGORIES = [
  "exports",
  "nsExports",
  "types",
  "nsTypes",
  "enumMembers",
  "namespaceMembers",
  "duplicates",
] as const;

const checkProjects = (
  cwd: string,
  projects: Map<string | undefined, Map<string, Set<string>>>,
) => {
  // Deal the projects out largest first so the workers get similar shares.
  const shares = Array.from({ length: WORKERS }, (): Array<Project> => []);
  [...projects]
    .sort(([, a], [, b]) => b.size - a.size)
    .forEach(([configPath, files], index) => {
      shares[index % WORKERS]!.push({
        cwd,
        configPath,
        files: [...files].map(([file, names]) => [file, [...names]]),
      });
    });
  const workers = shares
    .filter((share) => share.length > 0)
    .map((share) => new NodeWorkerThreads.Worker(new URL(import.meta.url), { workerData: share }));
  return Promise.all(
    workers.map(
      (worker) =>
        new Promise<Array<ReturnType<typeof findSchemas>>>((resolve, reject) => {
          worker.once("message", resolve);
          worker.once("error", reject);
          worker.once("exit", (code) => {
            if (code !== 0) reject(new Error(`knip-schemas worker exited with code ${code}`));
          });
        }),
    ),
  )
    .then((results) => results.flat())
    .catch(async (error: unknown) => {
      // knip only sets an exit code on a failed preprocessor, so stop the
      // siblings or the failed run waits for their work.
      await Promise.allSettled(workers.map((worker) => worker.terminate()));
      throw error;
    });
};

// Drops unused-export issues whose every symbol is an Effect schema.
const dropSchemas = Effect.fn("knipSchemas.dropSchemas")(function* (
  options: Parameters<Preprocessor>[0],
) {
  const fs = yield* FileSystem.FileSystem;
  const digest = yield* Digest.Digest;
  const { exportWorkspaces, verdicts: verdictsPath } = options.preprocessorOptions
    ? yield* decodeOptions(options.preprocessorOptions)
    : {};

  if (exportWorkspaces) {
    for (const category of EXPORT_CATEGORIES) {
      for (const [filePath, issues] of Object.entries(options.issues[category])) {
        const file = repoPath(options.cwd, filePath);
        if (exportWorkspaces.some((dir) => file.startsWith(`${dir}/`))) continue;
        options.counters[category] -= Object.keys(issues).length;
        delete options.issues[category][filePath];
      }
    }
  }

  const categories = ["exports", "nsExports", "duplicates"] as const;
  const projects = new Map<string | undefined, Map<string, Set<string>>>();
  for (const category of categories) {
    for (const [filePath, issues] of Object.entries(options.issues[category])) {
      if (Object.keys(issues).length === 0) continue;
      const configPath = ts.findConfigFile(
        NodePath.dirname(NodePath.resolve(options.cwd, filePath)),
        ts.sys.fileExists,
      );
      const files = projects.get(configPath) ?? new Map<string, Set<string>>();
      const names = files.get(filePath) ?? new Set<string>();
      for (const issue of Object.values(issues)) {
        for (const { symbol } of issue.symbols ?? [{ symbol: issue.symbol }]) names.add(symbol);
      }
      files.set(filePath, names);
      projects.set(configPath, files);
    }
  }

  const hashes = new Map<string, string>();
  const hashAll = (files: ReadonlyArray<string>) =>
    Effect.forEach(
      [...new Set(files)].filter((file) => !hashes.has(file)),
      (file) =>
        fs.readFile(NodePath.resolve(options.cwd, file)).pipe(
          Effect.flatMap((bytes) => digest.digestHex(Digest.sha256, bytes)),
          Effect.orElseSucceed(() => "missing"),
          Effect.map((hash) => hashes.set(file, hash)),
        ),
      { concurrency: 32, discard: true },
    );

  // An unreadable or malformed cache is the same as none.
  const stored = verdictsPath
    ? yield* fs.readFileString(verdictsPath).pipe(
        Effect.flatMap(decodeVerdicts),
        Effect.orElseSucceed(() => []),
      )
    : [];
  yield* hashAll(stored.flatMap((verdict) => Object.keys(verdict.sources)));
  const kept = stored
    .filter((verdict) =>
      Object.entries(verdict.sources).every(([file, hash]) => hashes.get(file) === hash),
    )
    .map((verdict) => ({ sources: verdict.sources, files: { ...verdict.files } }));

  const schemas: Array<readonly [string, ReadonlyArray<string>]> = [];
  for (const [configPath, files] of projects) {
    for (const [filePath, names] of files) {
      const key = repoPath(options.cwd, filePath);
      const known = kept.find(
        (verdict) =>
          Object.hasOwn(verdict.files, key) &&
          [...names].every((name) => Object.hasOwn(verdict.files[key]!, name)),
      )?.files[key];
      if (!known) continue;
      schemas.push([filePath, [...names].filter((name) => known[name])]);
      files.delete(filePath);
    }
    if (files.size === 0) projects.delete(configPath);
  }

  if (projects.size > 0) {
    const asked = new Map([...projects.values()].flatMap((files) => [...files]));
    const results = yield* Effect.promise(() => checkProjects(options.cwd, projects));
    yield* hashAll(results.flatMap((result) => result.sources));
    for (const result of results) {
      schemas.push(...result.files);
      const files: Record<string, Record<string, boolean>> = {};
      for (const [filePath, found] of result.files) {
        const key = repoPath(options.cwd, filePath);
        // The new verdict replaces whatever an older check recorded for this file.
        for (const verdict of kept) delete verdict.files[key];
        const names = [...(asked.get(filePath) ?? [])];
        files[key] = Object.fromEntries(names.map((name) => [name, found.includes(name)]));
      }
      kept.push({
        sources: Object.fromEntries(result.sources.map((file) => [file, hashes.get(file)!])),
        files,
      });
    }
  }
  if (verdictsPath && (projects.size > 0 || kept.length !== stored.length)) {
    // Renamed into place so a concurrent run never reads half a file. The
    // cache only saves time, so failing to write it must not fail the check.
    yield* Effect.gen(function* () {
      const directory = NodePath.dirname(verdictsPath);
      yield* fs.makeDirectory(directory, { recursive: true });
      const temp = NodePath.join(yield* fs.makeTempDirectoryScoped({ directory }), "schemas.json");
      yield* fs.writeFileString(
        temp,
        yield* encodeVerdicts(kept.filter((verdict) => Object.keys(verdict.files).length > 0)),
      );
      yield* fs.rename(temp, verdictsPath);
    }).pipe(Effect.scoped, Effect.ignore);
  }

  for (const [filePath, names] of schemas) {
    for (const category of categories) {
      const issues = options.issues[category][filePath];
      if (!issues) continue;
      for (const [key, issue] of Object.entries(issues)) {
        const symbols = issue.symbols ?? [{ symbol: issue.symbol }];
        if (symbols.length > 0 && symbols.every(({ symbol }) => names.includes(symbol))) {
          delete issues[key];
          options.counters[category]--;
        }
      }
      if (Object.keys(issues).length === 0) delete options.issues[category][filePath];
    }
  }
  return options;
});

const preprocess = (options: Parameters<Preprocessor>[0]) =>
  Effect.runPromise(
    dropSchemas(options).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer])),
  );

export default preprocess;
