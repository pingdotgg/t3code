// @effect-diagnostics nodeBuiltinImport:off - Knip and the TypeScript compiler host use synchronous Node paths.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeWorkerThreads from "node:worker_threads";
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

// Repo-relative with "/" on every platform, so cache keys match across machines.
const repoPath = (cwd: string, file: string) =>
  NodePath.relative(cwd, NodePath.resolve(cwd, file)).split(NodePath.sep).join("/");

// Returns each file with those of its names that are Effect schemas, and the
// repo files its verdict depends on: its tsconfig chain and what it imports.
function findSchemas({ cwd, configPath, files }: Project) {
  const extendedConfigs = new Map<string, ts.ExtendedConfigCacheEntry>();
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
        extendedConfigs,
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
  const configFiles = configPath ? [configPath, ...extendedConfigs.keys()] : [];
  // Packages are covered by the lockfile in the cache salt.
  // Every module specifier counts, including `import("./x.ts").T` types and
  // dynamic imports, since any of them can carry the type of an export.
  const directImports = new Map<ts.SourceFile, Array<ts.SourceFile>>();
  const importsOf = (source: ts.SourceFile) => {
    const known = directImports.get(source);
    if (known) return known;
    const found: Array<ts.SourceFile> = [];
    const visit = (node: ts.Node): void => {
      const specifier =
        ts.isImportDeclaration(node) || ts.isExportDeclaration(node)
          ? node.moduleSpecifier
          : ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)
            ? node.argument.literal
            : ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
              ? node.arguments[0]
              : undefined;
      const imported = specifier
        ? checker.getSymbolAtLocation(specifier)?.declarations?.[0]?.getSourceFile()
        : undefined;
      if (imported && !imported.fileName.includes("/node_modules/")) found.push(imported);
      ts.forEachChild(node, visit);
    };
    visit(source);
    directImports.set(source, found);
    return found;
  };
  const imports = (source: ts.SourceFile, seen: Set<string>) => {
    for (const imported of importsOf(source)) {
      if (seen.has(imported.fileName)) continue;
      seen.add(imported.fileName);
      imports(imported, seen);
    }
    return seen;
  };
  return files.flatMap(([filePath, names]) => {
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
    const dependencies = [...configFiles, ...imports(source, new Set())].map((file) =>
      repoPath(cwd, file),
    );
    return [[filePath, schemas, dependencies] as const];
  });
}

// The preprocessor loads this file again as each worker.
if (!NodeWorkerThreads.isMainThread) {
  const projects: ReadonlyArray<Project> = NodeWorkerThreads.workerData;
  NodeWorkerThreads.parentPort?.postMessage(projects.flatMap(findSchemas));
}

// Three workers measured fastest. Each one parses Effect again, so more
// workers cost more than they save.
const WORKERS = Math.min(3, NodeOS.availableParallelism());

// A verdict holds while its file, the tsconfig chosen for it ("" for none) and
// the hashes of its imports and tsconfig chain are unchanged, so a small diff
// type-checks only what it touched. T3_KNIP_SCHEMA_CACHE shares one cache.
interface Verdict {
  hash: string;
  config: string;
  dependencies: Record<string, string>;
  schema: Record<string, boolean>;
}
interface Verdicts {
  salt: string;
  files: Record<string, Verdict>;
}
const sha1 = (data: string | Buffer) => NodeCrypto.createHash("sha1").update(data).digest("hex");
const readOrEmpty = (file: string) => {
  try {
    return NodeFS.readFileSync(file);
  } catch {
    return "";
  }
};
const readVerdicts = (cachePath: string, salt: string): Verdicts => {
  try {
    const verdicts: Verdicts = JSON.parse(NodeFS.readFileSync(cachePath, "utf8"));
    if (verdicts.salt === salt) return verdicts;
  } catch {}
  return { salt, files: {} };
};
const writeVerdicts = (cachePath: string, verdicts: Verdicts) => {
  try {
    NodeFS.mkdirSync(NodePath.dirname(cachePath), { recursive: true });
    const temp = `${cachePath}.${process.pid}`;
    NodeFS.writeFileSync(temp, JSON.stringify(verdicts));
    NodeFS.renameSync(temp, cachePath);
  } catch {}
};

// Drops unused-export issues whose every symbol is an Effect schema.
const preprocess = async (options: Parameters<Preprocessor>[0]) => {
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

  const cachePath =
    process.env.T3_KNIP_SCHEMA_CACHE ??
    NodePath.join(options.cwd, "node_modules/.cache/knip/schemas.json");
  const salt = sha1(
    Buffer.concat([
      Buffer.from(readOrEmpty(NodePath.join(options.cwd, "pnpm-lock.yaml"))),
      NodeFS.readFileSync(new URL(import.meta.url)),
    ]),
  );
  const verdicts = readVerdicts(cachePath, salt);
  const hashes = new Map<string, string>();
  const hashOf = (key: string) => {
    let hash = hashes.get(key);
    if (hash === undefined) {
      hash = sha1(readOrEmpty(NodePath.resolve(options.cwd, key)));
      hashes.set(key, hash);
    }
    return hash;
  };
  const isFresh = (entry: Verdict, key: string, config: string, names: Set<string>) =>
    entry.hash === hashOf(key) &&
    entry.config === config &&
    Object.entries(entry.dependencies).every(([file, hash]) => hashOf(file) === hash) &&
    [...names].every((name) => Object.hasOwn(entry.schema, name));
  const cached: Array<readonly [string, ReadonlyArray<string>]> = [];
  const checked: Array<readonly [string, string, string, Set<string>]> = [];
  for (const [configPath, files] of projects) {
    const config = configPath ? repoPath(options.cwd, configPath) : "";
    for (const [filePath, names] of files) {
      const key = repoPath(options.cwd, filePath);
      const entry = Object.hasOwn(verdicts.files, key) ? verdicts.files[key] : undefined;
      if (entry && isFresh(entry, key, config, names)) {
        cached.push([filePath, [...names].filter((name) => entry.schema[name])]);
        files.delete(filePath);
      } else {
        checked.push([filePath, key, config, names]);
      }
    }
    if (files.size === 0) projects.delete(configPath);
  }

  // Deal the projects out largest first so the workers get similar shares.
  const shares = Array.from({ length: WORKERS }, (): Array<Project> => []);
  [...projects]
    .sort(([, a], [, b]) => b.size - a.size)
    .forEach(([configPath, files], index) => {
      shares[index % WORKERS]!.push({
        cwd: options.cwd,
        configPath,
        files: [...files].map(([file, names]) => [file, [...names]]),
      });
    });
  const workers = shares
    .filter((share) => share.length > 0)
    .map((share) => new NodeWorkerThreads.Worker(new URL(import.meta.url), { workerData: share }));
  const results = await Promise.all(
    workers.map(
      (worker) =>
        new Promise<ReturnType<typeof findSchemas>>((resolve, reject) => {
          worker.once("message", resolve);
          worker.once("error", reject);
          worker.once("exit", (code) => {
            if (code !== 0) reject(new Error(`knip-schemas worker exited with code ${code}`));
          });
        }),
    ),
  ).catch(async (error: unknown) => {
    // knip only sets an exit code on a failed preprocessor, so stop the
    // siblings or the failed run waits for their work.
    await Promise.allSettled(workers.map((worker) => worker.terminate()));
    throw error;
  });

  const found = new Map(
    results
      .flat()
      .map(([filePath, schemas, dependencies]) => [filePath, { schemas, dependencies }]),
  );
  for (const [filePath, key, config, names] of checked) {
    const result = found.get(filePath);
    // A file the program could not load gets no verdict and is checked again next run.
    if (!result) continue;
    verdicts.files[key] = {
      hash: hashOf(key),
      config,
      dependencies: Object.fromEntries(result.dependencies.map((file) => [file, hashOf(file)])),
      schema: Object.fromEntries([...names].map((name) => [name, result.schemas.includes(name)])),
    };
  }
  if (checked.length > 0) writeVerdicts(cachePath, verdicts);

  for (const [filePath, names] of [...cached, ...results.flat()]) {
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
};

export default preprocess;
