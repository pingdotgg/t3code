// oxlint-disable effecttsgo/node-builtin-import -- hashes inputs with node:crypto and sizes the budget with node:os.
// Runs CI's fast checks for this branch's changes: format of the
// changed files, knip, generated GraphQL operations, i18n catalogs, lint and type check of the
// affected packages and their dependents, the test files beside the changed files, and
// the cross-file checks those miss (agent context budget, React Compiler
// coverage of the changed client files).
// A dependency change also gets the unused-patch install check below. CI still
// runs the full test suites and the jobs listed in the summary.
//
//   vp run check:changed                  compare against the closest merge base with any remote main
//   vp run check:changed <ref>            compare against the merge base with <ref>
//   vp run check:changed --compact        only print failing/timed-out step output plus summary
//   vp run check:changed --format         format changed files before running checks (opt-in)
//   vp run check:changed --concurrency 1  run the steps one at a time
//
// Uncommitted and untracked files count. Affected packages come from
// .github/scripts/ci-changes.cjs, the same mapping CI uses to gate its jobs.
// The steps run side by side within a budget derived from the machine's cores
// and available memory, and each prints its output when it finishes. A step
// running past the timeout is killed with its process group and reported as
// TIMEOUT. A rerun on exactly the files of the last passing run prints that
// run's summary.
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import { directoryCandidateNames } from "@t3tools/shared/directoryEntries";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { Argument, Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { decide, readWorkspace } from "../.github/scripts/ci-changes.cjs";
import { vitePlusCommand } from "./check-changed-command.ts";

const GiB = 1024 ** 3;

// A typecheck or test step can take several cores and gigabytes of memory, so
// allow one step per two cores and per 6 GiB of available memory.
export const defaultConcurrency = (cores: number, availableBytes: number) =>
  Math.max(1, Math.min(Math.floor(cores / 2), Math.floor(availableBytes / (6 * GiB))));

export type Outcome = "pass" | "FAIL" | "TIMEOUT";

// Matches ANSI CSI sequences so diagnostic detection works when FORCE_COLOR=1.
const ANSI_ESCAPE = /\u001b\[[0-9;]*m/g;
const PRIMARY_DIAGNOSTIC_LINE = /(?:^|\s)(?:FAIL\b|×\s|✕\s|✗\s|error\s+TS\d+:)/;
const FALLBACK_DIAGNOSTIC_LINE =
  /(?:^|\s)(?:Error:|AssertionError|SyntaxError|TypeError|ReferenceError|ERR_[A-Z0-9_]+|error:)/;

export const compactStepOutput = (output: string, maxLines = 40): string => {
  const raw = output.trimEnd().split(/\r?\n/);
  let first = 0;
  while (first < raw.length && raw[first]!.trim() === "") first += 1;
  const lines = raw.slice(first);
  if (lines.length <= maxLines) return lines.join("\n");
  const stripped = lines.map((line) => line.replace(ANSI_ESCAPE, ""));
  let firstDiag = stripped.findIndex((line) => PRIMARY_DIAGNOSTIC_LINE.test(line));
  if (firstDiag < 0) {
    firstDiag = stripped.findIndex((line) => FALLBACK_DIAGNOSTIC_LINE.test(line));
  }
  if (firstDiag >= 0) {
    const start = Math.min(Math.max(0, firstDiag - 2), Math.max(0, lines.length - maxLines));
    const end = Math.min(lines.length, start + maxLines);
    const out: Array<string> = [];
    if (start > 0) out.push(`... (${start} earlier lines omitted)`);
    out.push(...lines.slice(start, end));
    if (end < lines.length) {
      out.push(
        `... (${lines.length - end} more lines omitted; rerun without --compact for full output)`,
      );
    }
    return out.join("\n");
  }
  const head = Math.floor(maxLines / 2);
  const tail = maxLines - head;
  return [
    ...lines.slice(0, head),
    `... (${lines.length - maxLines} lines omitted; rerun without --compact for full output)`,
    ...lines.slice(lines.length - tail),
  ].join("\n");
};

export interface Step<R> {
  readonly name: string;
  readonly run: Effect.Effect<{ readonly ok: boolean; readonly output: string }, never, R>;
  // Budget slots the step holds: one per worker it runs in parallel.
  readonly weight?: number;
  // Vitest runs started together race to rebuild node_modules/.vitest-cache (ENOTEMPTY).
  readonly serial?: boolean;
}

// Interrupting a step at its timeout closes the scopes of the processes it
// spawned, which kills each one's process group.
export const runSteps = Effect.fn("checkChanged.runSteps")(function* <R>(
  steps: ReadonlyArray<Step<R>>,
  options: {
    readonly concurrency: number;
    readonly timeoutSeconds: number;
    readonly compact?: boolean;
  },
) {
  const budget = yield* Semaphore.make(options.concurrency);
  // Steps claim budget one at a time, in order: Semaphore lets a light request
  // take free slots ahead of a waiting heavier one, which would delay typecheck.
  const admission = yield* Semaphore.make(1);
  const serial = yield* Semaphore.make(1);
  return yield* Effect.forEach(
    steps,
    (step) => {
      const timed = Effect.gen(function* () {
        const started = yield* Clock.currentTimeMillis;
        const result = yield* Effect.timeoutOption(step.run, `${options.timeoutSeconds} seconds`);
        const seconds = ((yield* Clock.currentTimeMillis) - started) / 1000;
        const outcome: Outcome = Option.match(result, {
          onNone: () => "TIMEOUT",
          onSome: ({ ok }) => (ok ? "pass" : "FAIL"),
        });
        const time =
          outcome === "TIMEOUT"
            ? `killed after ${options.timeoutSeconds}s`
            : `${seconds.toFixed(1)}s`;
        if (!options.compact || outcome !== "pass") {
          yield* Console.log(`\n> vp ${step.name}  ${outcome}  ${time}`);
          const output = Option.getOrUndefined(result)?.output.trimEnd();
          if (output) {
            yield* Console.log(options.compact ? compactStepOutput(output) : output);
          }
        }
        return { name: step.name, outcome, time };
      });
      const slots = Math.min(step.weight ?? 1, options.concurrency);
      const limited = Effect.acquireUseRelease(
        admission.withPermit(budget.take(slots)),
        () => timed,
        () => budget.release(slots),
      );
      return step.serial ? serial.withPermit(limited) : limited;
    },
    { concurrency: "unbounded" },
  );
});

const CacheEntry = Schema.fromJsonString(
  Schema.Struct({ key: Schema.String, summary: Schema.Array(Schema.String) }),
);
const decodeCacheEntry = Schema.decodeEffect(CacheEntry);
const encodeCacheEntry = Schema.encodeEffect(CacheEntry);

// Steps that read a built artifact wait for its one shared build, and skip when it fails.
export const afterBuild = <R>(build: Step<R>, step: Step<R>): Step<R> => ({
  ...step,
  run: Effect.flatMap(build.run, (built) =>
    built.ok ? step.run : Effect.succeed({ ok: false, output: `skipped: ${build.name} failed` }),
  ),
});

const collectBytes = (stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>) =>
  Stream.runCollect(stream).pipe(Effect.map((chunks) => Buffer.concat(chunks)));

// Fails on a nonzero exit: an empty file list from a broken index would
// otherwise pass as "no changes". quotePath=false keeps non-ASCII paths as real
// paths instead of quoted escapes.
export const git = Effect.fn("checkChanged.git")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make("git", ["-c", "core.quotePath=false", ...args], { cwd }),
      );
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [collectBytes(handle.stdout), collectBytes(handle.stderr), handle.exitCode],
        { concurrency: "unbounded" },
      );
      if (exitCode !== 0) {
        return yield* Effect.fail(
          `check:changed: git ${args.join(" ")} exited with ${exitCode}: ${stderr.toString().trim()}`,
        );
      }
      return stdout;
    }),
  );
});
export const gitLines = (cwd: string, args: ReadonlyArray<string>) =>
  git(cwd, args).pipe(Effect.map((stdout) => stdout.toString().split("\n").filter(Boolean)));

const gitPaths = (cwd: string, command: "diff" | "ls-files", args: ReadonlyArray<string>) =>
  git(cwd, [command, "-z", ...args]).pipe(
    Effect.map((stdout) => stdout.toString().split("\0").filter(Boolean)),
  );

// Ignored files that checks read: generated sources, declarations, and env files.
const generatedInput = /(^|\/)\.(generated|astro)\//;
const declarationInput = /\.d\.ts$/;
const envInput = /(^|\/)\.env[^/]*$/;
const checkInput = new RegExp(
  `${generatedInput.source}|${declarationInput.source}|${envInput.source}`,
);
const inNodeModules = /(^|\/)node_modules\//;

const INPUT_CATEGORY_LABELS = {
  tracked: "tracked files",
  untracked: "untracked files",
  generated: "generated files",
  declarations: "declarations",
  env: "env files",
  install: "install metadata",
} as const;

type InputCategory = keyof typeof INPUT_CATEGORY_LABELS;
export type InputCategoryDigests = Readonly<Record<InputCategory, string>>;

const classifyIgnoredInput = (file: string) => {
  if (file.endsWith("/")) return "untracked" as const;
  if (generatedInput.test(file)) return "generated" as const;
  if (declarationInput.test(file)) return "declarations" as const;
  return "env" as const;
};

export const changedInputCategories = (
  before: InputCategoryDigests,
  after: InputCategoryDigests,
): ReadonlyArray<string> =>
  (Object.keys(INPUT_CATEGORY_LABELS) as ReadonlyArray<InputCategory>)
    .filter((category) => before[category] !== after[category])
    .map((category) => INPUT_CATEGORY_LABELS[category]);

// Pathspecs don't stop git from walking an ignored directory, and on Windows it follows pnpm's
// junctions in node_modules until MAX_PATH. `--directory` lists one without entering it.
export const ignoredCheckInputs = Effect.fn("checkChanged.ignoredCheckInputs")(function* (
  root: string,
) {
  const list = (args: ReadonlyArray<string>) => gitPaths(root, "ls-files", args);
  const ignored = ["--others", "--ignored", "--exclude-standard"];
  // `--directory` hides a directory where the index has a file; `-k` lists those.
  const [listed, replaced] = yield* Effect.all(
    [list([...ignored, "--directory"]), list(["-k", "--directory"])],
    { concurrency: 2 },
  );
  const entries = [...new Set([...listed, ...replaced])].sort();
  // git lists an untracked directory whose contents are all ignored together with them;
  // listing it again would walk its node_modules.
  const directories = entries.filter(
    (entry, index) =>
      entry.endsWith("/") && !inNodeModules.test(entry) && !entries[index + 1]?.startsWith(entry),
  );
  const files = entries.filter((entry) => !entry.endsWith("/"));
  // Calls fit Windows' 32,767-character command line: 16 covers `:(literal)`, quotes, a space.
  // `.git/` matches nothing; it stops git starting its walk inside a nested repository.
  const longest = directories.reduce((max, dir) => Math.max(max, dir.length), 0);
  const size = Math.max(1, Math.floor(30_000 / (longest + 16)));
  for (let start = 0; start < directories.length; start += size) {
    const batch = directories.slice(start, start + size).map((dir) => `:(literal)${dir}`);
    files.push(...(yield* list([...ignored, "--", ":(literal).git/", ...batch])));
  }
  // A nested repository is listed by its directory, as the old pathspecs listed it.
  return files
    .filter((file) => !inNodeModules.test(file) && (file.endsWith("/") || checkInput.test(file)))
    .sort();
});

export const comparisonBase = Effect.fn("checkChanged.comparisonBase")(function* (
  root: string,
  explicitRef: Option.Option<string>,
) {
  const candidates = Option.isSome(explicitRef)
    ? [{ ref: explicitRef.value, rev: explicitRef.value }]
    : (yield* gitLines(root, ["remote"])).map((name) => ({
        ref: name + "/main",
        rev: "refs/remotes/" + name + "/main",
      }));
  let closest: { ref: string; base: string; ahead: number } | undefined;
  for (const { ref, rev } of candidates) {
    const base = yield* git(root, ["merge-base", "HEAD", rev]).pipe(
      Effect.map((stdout) => stdout.toString().trim()),
      Effect.orElseSucceed(() => undefined),
    );
    if (!base) continue;
    const ahead = Number((yield* git(root, ["rev-list", "--count", base + "..HEAD"])).toString());
    if (!closest || ahead < closest.ahead) closest = { ref, base, ahead };
  }
  if (!closest) {
    const tried = candidates.map(({ ref }) => ref).join(", ") || "a remote main";
    return yield* Effect.fail(
      "check:changed: no merge base with " + tried + ". Run git fetch or pass a ref.",
    );
  }
  return closest;
});

// CI's lint and knip also read Astro components' frontmatter.
const CODE = /\.(?:[cm]?[jt]sx?|astro)$/;
const TEST = /\.(?:test|spec|story)\.[cm]?[jt]sx?$/;
// CI runs the .github/scripts tests with `node --test`; vitest passes a failing node:test file.
const NODE_TEST = /^\.github\/scripts\//;
export const splitTests = (tests: Iterable<string>, platform: NodeJS.Platform) => {
  const paths =
    platform === "win32" ? Array.from(tests, (file) => file.replaceAll("\\", "/")) : tests;
  const all = [...new Set(paths)];
  return {
    vitestTests: all.filter((file) => !NODE_TEST.test(file)),
    nodeTests: all.filter((file) => NODE_TEST.test(file)),
  };
};
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const checkInputFiles = (files: ReadonlyArray<string>) =>
  files.filter((file) => !file.startsWith(".repos/"));

// A flag wins over its environment variable; either must be a positive integer.
const override = Effect.fn("checkChanged.override")(function* (
  flagName: string,
  flag: Option.Option<number>,
  envName: string,
) {
  const [name, value] = Option.isSome(flag)
    ? [`--${flagName}`, flag]
    : [envName, yield* Config.option(Config.Int(envName))];
  if (Option.isSome(value) && value.value < 1) {
    return yield* Effect.fail(`check:changed: ${name} must be a positive integer.`);
  }
  return value;
});

// Tests that read a doc; a changed doc has no test beside it to select them.
export const docReaderTests = (files: ReadonlyArray<string>) =>
  files.includes("docs/user/t3-connect-troubleshooting.md")
    ? ["apps/server/src/cloud/ConnectReachability.test.ts"]
    : [];

const checkChanged = Effect.fn("checkChanged")(function* (input: {
  readonly ref: Option.Option<string>;
  readonly concurrency: Option.Option<number>;
  readonly timeout: Option.Option<number>;
  readonly skipTests: boolean;
  readonly compact: boolean;
  readonly format: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const root = yield* path.fromFileUrl(new URL("..", import.meta.url));
  const inRoot = (file: string) => path.join(root, file);

  // macOS counts its file cache as used, so available memory there would
  // starve a large Mac. Elsewhere availableMemory() honors a cgroup limit.
  const platform = yield* HostProcess.Platform;
  const concurrency = Option.getOrElse(
    yield* override("concurrency", input.concurrency, "CHECK_CHANGED_CONCURRENCY"),
    () =>
      defaultConcurrency(
        NodeOS.availableParallelism(),
        platform === "darwin" ? NodeOS.totalmem() : process.availableMemory(),
      ),
  );
  const timeoutSeconds = Option.getOrElse(
    yield* override("timeout", input.timeout, "CHECK_CHANGED_TIMEOUT"),
    () => 900,
  );

  const { ref, base } = yield* comparisonBase(root, input.ref);
  // --no-renames lists a rename as its old and new path, as CI does.
  const changedFiles = gitPaths(root, "diff", ["--name-only", "--no-renames", base, "--"]);
  const untrackedFiles = gitPaths(root, "ls-files", ["--others", "--exclude-standard"]);
  const listChangedFiles = Effect.gen(function* () {
    return [...new Set([...(yield* changedFiles), ...(yield* untrackedFiles)])].sort();
  });
  let files = yield* listChangedFiles;

  if (files.length === 0) {
    yield* Console.log(`check:changed: no changes since ${base.slice(0, 12)} (${ref}).`);
    return true;
  }
  yield* Console.log(`check:changed: ${files.length} files since ${base.slice(0, 12)} (${ref})`);

  // Ignored generated sources, declarations, env files, and install state affect check results.
  // Hash each category separately so a post-run mismatch names which kind of input changed.
  const ci = Option.getOrElse(yield* Config.option(Config.String("CI")), () => "");
  const hashFiles = Effect.fn("checkChanged.hashFiles")(function* (
    fileList: ReadonlyArray<string>,
    prefix?: Uint8Array,
  ) {
    const hash = NodeCrypto.createHash("sha256");
    if (prefix) hash.update(prefix);
    for (const file of fileList) {
      hash.update(`\0${file}\0`);
      // Untracked nested repositories are listed as directories.
      const info = yield* Effect.option(fs.stat(inRoot(file)));
      if (Option.isSome(info) && info.value.type === "File") {
        hash.update(yield* fs.readFile(inRoot(file)));
      }
    }
    return hash.digest("hex");
  });
  const inputSnapshot = Effect.gen(function* () {
    const diffBytes = yield* git(root, [
      "diff",
      "--binary",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      base,
      "--",
    ]);
    // Raw bytes of changed files too: .gitattributes normalizes line endings in
    // the diff, but the formatter reads the file as it is on disk.
    const tracked = yield* hashFiles(yield* changedFiles, diffBytes);
    const ignored = yield* ignoredCheckInputs(root);
    const byCategory = {
      untracked: [...(yield* untrackedFiles)],
      generated: [] as Array<string>,
      declarations: [] as Array<string>,
      env: [] as Array<string>,
    };
    for (const file of ignored) {
      byCategory[classifyIgnoredInput(file)].push(file);
    }
    const categories: InputCategoryDigests = {
      tracked,
      untracked: yield* hashFiles(byCategory.untracked),
      generated: yield* hashFiles(byCategory.generated),
      declarations: yield* hashFiles(byCategory.declarations),
      env: yield* hashFiles(byCategory.env),
      install: yield* hashFiles(["node_modules/.modules.yaml", "node_modules/.pnpm/lock.yaml"]),
    };
    const keyHash = NodeCrypto.createHash("sha256");
    // CI changes test behavior (vite.config.ts rejects .only under CI). A --skip-tests pass
    // proves nothing about the tests, so it must not answer a run that would execute them.
    keyHash.update(`${process.version}\0${base}\0${ci}\0${input.skipTests}\0`);
    for (const category of Object.keys(INPUT_CATEGORY_LABELS) as ReadonlyArray<InputCategory>) {
      keyHash.update(`${category}:${categories[category]}\0`);
    }
    return { key: keyHash.digest("hex"), categories };
  });
  let snapshot = yield* inputSnapshot;
  const cachePath = inRoot("node_modules/.cache/check-changed.json");
  // A missing or unreadable cache is a miss, never a failure.
  const cached = yield* fs
    .readFileString(cachePath)
    .pipe(Effect.flatMap(decodeCacheEntry), Effect.option);
  if (Option.isSome(cached) && cached.value.key === snapshot.key) {
    yield* Console.log("Nothing changed since the last passing run.\n");
    for (const line of cached.value.summary) yield* Console.log(line);
    yield* Console.log("  cache: hit");
    return true;
  }

  // Output is piped, so keep the colors a terminal would get.
  const env = process.stdout.isTTY ? { FORCE_COLOR: "1" } : {};
  const spawn = (command: string, args: ReadonlyArray<string>, cwd = root) =>
    Effect.scoped(
      Effect.gen(function* () {
        const [executable, commandArgs] =
          command === "vp" ? vitePlusCommand(args, platform) : [command, args];
        const handle = yield* spawner.spawn(
          ChildProcess.make(executable, commandArgs, {
            cwd,
            env,
            extendEnv: true,
            forceKillAfter: "5 seconds",
          }),
        );
        const [output, exitCode] = yield* Effect.all(
          [Stream.mkString(Stream.decodeText(handle.all)), handle.exitCode],
          { concurrency: 2 },
        );
        return {
          ok: exitCode === 0,
          output:
            exitCode === 0 ? output : `${output}\n${command} exited with status ${exitCode}.\n`,
        };
      }),
    ).pipe(Effect.catch((error) => Effect.succeed({ ok: false, output: error.message })));
  const vp = (args: ReadonlyArray<string>, cwd = root) => spawn("vp", args, cwd);
  const command = (name: string, args: ReadonlyArray<string>) => ({ name, run: vp(args) });
  const fileCommand = (name: string, args: ReadonlyArray<string>, paths: ReadonlyArray<string>) => {
    // Large upstream merges otherwise exhaust the linter's memory and Windows' command line.
    const longest = paths.reduce((max, file) => Math.max(max, file.length), 0);
    const size = Math.max(1, Math.min(128, Math.floor(24_000 / (longest + 16))));
    return {
      name,
      run: Effect.gen(function* () {
        const output: Array<string> = [];
        for (let start = 0; start < paths.length; start += size) {
          const result = yield* vp([...args, ...paths.slice(start, start + size)]);
          output.push(result.output);
          if (!result.ok) {
            output.push(`File batch starting with ${paths[start]} failed.`);
            return { ok: false, output: output.join("\n") };
          }
        }
        return { ok: true, output: output.join("\n") };
      }),
    };
  };

  // Format changed files before taking the cache baseline and building the check plan so any
  // concurrent edit during formatting is still checked by every step before caching.
  let preResults: Array<{
    readonly name: string;
    readonly outcome: Outcome;
    readonly time: string;
  }> = [];
  if (input.format) {
    const initialPresent = yield* Effect.filter(checkInputFiles(files), (file) =>
      fs.exists(inRoot(file)),
    );
    if (initialPresent.length > 0) {
      const formatted = yield* runSteps(
        [fileCommand("format", ["fmt", "--no-error-on-unmatched-pattern"], initialPresent)],
        { concurrency: 1, timeoutSeconds, compact: input.compact },
      );
      if (formatted.every((result) => result.outcome === "pass")) {
        snapshot = yield* inputSnapshot;
        files = yield* listChangedFiles;
        if (files.length === 0) {
          yield* Console.log(`check:changed: no changes since ${base.slice(0, 12)} (${ref}).`);
          return true;
        }
      } else {
        preResults = [...formatted];
      }
    }
  }

  const present = yield* Effect.filter(checkInputFiles(files), (file) => fs.exists(inRoot(file)));
  const code = present.filter((file) => CODE.test(file));
  const packages = readWorkspace();
  const { affected, outputs } = decide(files, packages, false);

  // The project-memory binding uses node:test; KDE's native helper tests use Vitest.
  const isNative = (file: string) => file.startsWith("native/project-memory/");

  // Changed test files, and the test files beside a changed source file
  // (foo.ts -> foo.test.ts, foo.browser.test.tsx). Vitest's import-graph
  // `related` reaches most of a package: one leaf server file pulled in 252 of
  // 406 server test files and took 7 minutes. CI runs the rest.
  const tests = new Set(code.filter((file) => !isNative(file) && TEST.test(file)));
  const nativeTests = new Set(code.filter((file) => isNative(file) && TEST.test(file)));
  for (const file of code) {
    const dir = path.dirname(file);
    const prefix = `${path.basename(file).replace(CODE, "")}.`;
    for (const entry of yield* fs.readDirectory(inRoot(dir))) {
      if (entry.startsWith(prefix) && TEST.test(entry)) {
        const test = path.join(dir, entry).replaceAll("\\", "/");
        (isNative(test) ? nativeTests : tests).add(test);
      }
    }
  }
  for (const test of docReaderTests(files)) tests.add(test);
  // It reads files other than the ones beside it, so no changed file selects it.
  if (affected.includes("t3")) tests.add("apps/server/src/provider/AgentContextBudget.test.ts");
  const { vitestTests, nodeTests } = splitTests(tests, platform);

  // React Compiler coverage compiles every client source file, so run only the
  // changed files' cases, in one extra step: a -t filter in the main test step
  // would drop every other test. An app is skipped when the main step already
  // runs its coverage file unfiltered. File filters mirror each coverage test.
  const compilerApps = [
    {
      test: "apps/web/src/reactCompilerCoverage.test.ts",
      root: "apps/web/src/",
      // Test names keep the repo-relative path.
      name: (file: string) => file,
      compiled: (file: string) =>
        /\.tsx?$/.test(file) && !/\.(test|browser)\.tsx?$/.test(file) && !file.endsWith(".gen.ts"),
      // Web has only per-file cases.
      always: [],
    },
    {
      test: "apps/mobile/src/reactCompilerCoverage.test.ts",
      root: "apps/mobile/src/",
      name: (file: string) => file.slice("apps/mobile/".length),
      compiled: (file: string) => /\.tsx?$/.test(file) && !/\.(test\.tsx?|d\.ts)$/.test(file),
      // The Metro, cache, and stale-allowlist cases check more than one file, deletions included.
      always: ["^(?!.*compiles )"],
    },
  ].flatMap(({ test, root: appRoot, name, compiled, always }) => {
    const changed = files.filter((file) => file.startsWith(appRoot) && compiled(file));
    if (changed.length === 0 || tests.has(test)) return [];
    const names = changed
      .filter((file) => present.includes(file))
      .map((file) => `compiles ${escapeRegExp(name(file))}$`);
    const pattern = [...names, ...always];
    return pattern.length > 0 ? [{ test, names, pattern }] : [];
  });

  // knip:check cannot be scoped to a package. Any code change can leave a file,
  // export, or dependency unused (removing the last import of a helper does), so
  // it runs whenever code or a manifest changes. It reparses only what changed
  // since its last run in this checkout.
  const runKnip = files.some(
    (file) => CODE.test(file) || path.basename(file) === "package.json" || file === "knip.jsonc",
  );

  // A version bump can leave a patch unused, causing pnpm to reject the install
  // with ERR_PNPM_UNUSED_PATCH. Check it here as Release Smoke does in CI.
  const runPatchCheck = files.some(
    (file) =>
      file === "pnpm-workspace.yaml" ||
      file === "pnpm-lock.yaml" ||
      file === ".pnpmfile.cjs" ||
      file.startsWith("patches/") ||
      file.startsWith("apps/mobile/deps/") ||
      file.startsWith("apps/web/deps/") ||
      path.basename(file) === "package.json",
  );

  // Resolve without the lockfile in a temp copy to preserve the working tree and lockfile.
  // Copy mobile modules too: they are file: dependencies, not workspace packages.
  // Cached registry metadata limits this to patches stranded by local changes, not registry drift.
  const checkPatches = Effect.scoped(
    Effect.gen(function* () {
      const temp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-patch-check-" });
      const copy = Effect.fnUntraced(function* (relative: string) {
        const dest = path.join(temp, relative);
        yield* fs.makeDirectory(path.dirname(dest), { recursive: true });
        yield* fs.copy(inRoot(relative), dest);
      });
      yield* copy("package.json");
      yield* copy("pnpm-workspace.yaml");
      for (const pkg of packages) yield* copy(`${pkg.dir}/package.json`);
      const modulesDir = "apps/mobile/modules";
      if (yield* fs.exists(inRoot(modulesDir))) {
        for (const entry of directoryCandidateNames(
          yield* fs.readDirectoryEntries(inRoot(modulesDir)),
        )) {
          const manifest = `${modulesDir}/${entry}/package.json`;
          if (yield* fs.exists(inRoot(manifest))) yield* copy(manifest);
        }
      }
      for (const extra of ["apps/mobile/deps", "apps/web/deps", "patches", ".pnpmfile.cjs"]) {
        if (yield* fs.exists(inRoot(extra))) yield* copy(extra);
      }
      const result = yield* vp(["install", "--lockfile-only", "--ignore-scripts"], temp);
      if (result.ok || !result.output.includes("ERR_PNPM_UNUSED_PATCH")) return result;
      return {
        ok: false,
        output:
          `${result.output}\nUnused dependency patches: remove each patch named above from ` +
          "patchedDependencies in pnpm-workspace.yaml and from patches/, " +
          "update it to the version the install resolves, " +
          "or pin the dependency that pulls it in to the patched version.",
      };
    }),
  ).pipe(Effect.catch((error) => Effect.succeed({ ok: false, output: error.message })));

  // CI's Lint job checks that generated GraphQL operations match their sources.
  const graphql = [
    "apps/server",
    "packages/issue-tracker-linear",
    "packages/source-control-github",
  ].filter((dir) => files.some((file) => file.startsWith(`${dir}/`)));
  // CI's Lint job checks the GT catalogs, which gt generates from these apps and the
  // packages they depend on.
  const runI18n = ["@t3tools/desktop", "@t3tools/mobile", "@t3tools/web"].some((app) =>
    affected.includes(app),
  );
  // The affected packages include dependents, so a change is checked against its callers too.
  // A change that affects every package checks the whole workspace, root files included.
  const affectedDirs = packages.filter((pkg) => affected.includes(pkg.name)).map((pkg) => pkg.dir);
  const checkPaths =
    affectedDirs.length === packages.length
      ? []
      : [
          ...affectedDirs,
          ...code.filter((file) => !affectedDirs.some((dir) => file.startsWith(`${dir}/`))),
        ];
  const compilerFiles = compilerApps.reduce((count, app) => count + app.names.length, 0);

  // Server tests and the project-memory native tests load the same addon build.
  const serverTests = [...tests].some((file) => file.startsWith("apps/server/"));
  const isMemoryTest = (file: string) => file.startsWith("native/project-memory/");
  const memoryBuild: Step<never> | undefined =
    serverTests || [...nativeTests].some(isMemoryTest)
      ? {
          name: "project-memory addon",
          run: yield* Effect.cached(
            spawn("cargo", ["--version"]).pipe(
              Effect.flatMap((cargo) =>
                cargo.ok
                  ? spawn(process.execPath, ["./native/project-memory/build.mjs"])
                  : Effect.succeed({
                      ok: false,
                      output:
                        "check:changed: project-memory tests require cargo to build the native addon.",
                    }),
              ),
            ),
          ),
        }
      : undefined;
  const needsMemory = (step: Step<never>) =>
    memoryBuild === undefined ? step : afterBuild(memoryBuild, step);
  const vitestStep = command(`test (${vitestTests.length} files)`, [
    "test",
    "run",
    "--passWithNoTests",
    ...vitestTests,
  ]);

  const steps: Array<Step<never>> = [
    ...(memoryBuild === undefined ? [] : [memoryBuild]),
    ...(runPatchCheck ? [{ name: "unused patches", run: checkPatches }] : []),
    ...(preResults.length === 0 && present.length > 0
      ? [fileCommand("format", ["fmt", "--check", "--no-error-on-unmatched-pattern"], present)]
      : []),
    ...(code.length > 0 || affected.length > 0
      ? [
          {
            // Lint rules, type errors and the Effect rules, which only this build of Oxlint has.
            ...command("check", [
              "exec",
              "effect-tsgo",
              "vp",
              "check",
              "--no-fmt",
              "--no-error-on-unmatched-pattern",
              ...checkPaths,
            ]),
            weight: concurrency,
          },
        ]
      : []),
    ...(runKnip ? [command("knip", ["run", "knip:check"])] : []),
    ...graphql.map((dir) =>
      command(`graphql (${dir})`, ["run", "--filter", `./${dir}`, "generate", "--check"]),
    ),
    ...(affected.includes("@t3tools/shared") || files.includes("scripts/generate-html-render.ts")
      ? [command("HTML preview assets", ["run", "html-render:generate", "--check"])]
      : []),
    ...(runI18n ? [command("i18n", ["run", "i18n:check"])] : []),
    ...(affected.includes("@t3tools/marketing")
      ? [command("astro check", ["run", "--filter", "@t3tools/marketing", "typecheck"])]
      : []),
    ...Array.from(nativeTests, (file) => {
      const step = command(`native test (${file})`, ["exec", "node", "--test", file]);
      return isMemoryTest(file) ? needsMemory(step) : step;
    }),
    // From the repo root, the root vite.config.ts hands each file to its package's config.
    ...(vitestTests.length > 0 && !input.skipTests
      ? [
          {
            ...(serverTests ? needsMemory(vitestStep) : vitestStep),
            serial: true,
          },
        ]
      : []),
    ...(nodeTests.length > 0
      ? [
          command(`node --test (${nodeTests.length} files)`, [
            "exec",
            "node",
            "--test",
            ...nodeTests,
          ]),
        ]
      : []),
    ...(compilerApps.length > 0
      ? [
          {
            ...command(`react compiler (${compilerFiles} files)`, [
              "test",
              "run",
              ...compilerApps.map((app) => app.test),
              "-t",
              compilerApps.flatMap((app) => app.pattern).join("|"),
            ]),
            serial: true,
          },
        ]
      : []),
  ];

  const results = [
    ...preResults,
    ...(yield* runSteps(steps, { concurrency, timeoutSeconds, compact: input.compact })),
  ];

  const summary = ["check:changed summary"];
  for (const result of results) {
    summary.push(`  ${result.outcome}  ${result.name}  ${result.time}`);
  }
  if (results.some((result) => result.outcome === "TIMEOUT")) {
    summary.push(
      `  TIMEOUT: ran past ${timeoutSeconds}s and was killed; this is not a check failure. ` +
        "Raise --timeout or lower --concurrency.",
    );
  }
  const ciOnly = Object.entries({
    "full test suites": outputs.test || outputs.test_web || outputs.test_server,
    build: outputs.build,
    rust: outputs.rust,
    "mobile native lint": outputs.mobile_native,
    "release smoke": outputs.release_smoke,
  }).flatMap(([job, runs]) => (runs ? [job] : []));
  if (ciOnly.length > 0) summary.push(`  CI also runs: ${ciOnly.join(", ")}`);
  if (!runPatchCheck) summary.push("  unused patch check skipped: no dependency files changed");
  if (!runKnip) summary.push("  knip skipped: no code or manifest changed");
  if (input.skipTests && vitestTests.length > 0)
    summary.push(`  tests skipped: --skip-tests left ${vitestTests.length} files to the test jobs`);
  yield* Console.log(`\n${summary.join("\n")}`);

  if (results.some((result) => result.outcome !== "pass")) return false;
  // Recompute after a passing run so edits made during it are never cached as passing.
  const after = yield* inputSnapshot;
  if (after.key !== snapshot.key) {
    const changed = changedInputCategories(snapshot.categories, after.categories);
    yield* Console.log(`  pass not cached: ${changed.join(", ")} changed during the run`);
    return true;
  }
  // Write then rename, so a concurrent run never reads half a file.
  const temp = `${cachePath}.${process.pid}`;
  const cachedOk = yield* Effect.gen(function* () {
    yield* fs.makeDirectory(path.dirname(cachePath), { recursive: true });
    yield* fs.writeFileString(temp, yield* encodeCacheEntry({ key: snapshot.key, summary }));
    yield* fs.rename(temp, cachePath);
    return true;
  }).pipe(
    Effect.catch((error) =>
      Console.warn(`  pass not cached: ${error.message}`).pipe(Effect.as(false)),
    ),
  );
  if (cachedOk) yield* Console.log("  cache: updated");
  return true;
});

export const checkChangedCommand = Command.make(
  "check-changed",
  {
    ref: Argument.String("ref").pipe(
      Argument.withDescription("Compare against the merge base with this ref."),
      Argument.optional,
    ),
    concurrency: Flag.Int("concurrency").pipe(
      Flag.withDescription(
        "Budget of parallel steps and typecheck workers; also CHECK_CHANGED_CONCURRENCY. Defaults to one per two cores and per 6 GiB of available memory.",
      ),
      Flag.optional,
    ),
    timeout: Flag.Int("timeout").pipe(
      Flag.withDescription(
        "Seconds before a step is killed; also CHECK_CHANGED_TIMEOUT. Defaults to 900.",
      ),
      Flag.optional,
    ),
    skipTests: Flag.Boolean("skip-tests").pipe(
      Flag.withDescription(
        "Skip the tests beside changes, for CI where the test jobs run the full suites.",
      ),
      Flag.withDefault(false),
    ),
    compact: Flag.Boolean("compact").pipe(
      Flag.withDescription(
        "Print step output only for failing or timed-out steps, plus the summary and cache status.",
      ),
      Flag.withDefault(false),
    ),
    format: Flag.Boolean("format").pipe(
      Flag.withDescription(
        "Format changed files before running checks (opt-in; default is read-only).",
      ),
      Flag.withDefault(false),
    ),
  },
  (input) =>
    checkChanged(input).pipe(
      Effect.catch((message) => Console.error(message).pipe(Effect.as(false))),
      // exitCode, not a failed exit: runMain calls process.exit() on failure, and
      // piped stdout is asynchronous on macOS, so it would cut off step output.
      Effect.flatMap((ok) =>
        Effect.sync(() => {
          if (!ok) process.exitCode = 1;
        }),
      ),
    ),
).pipe(Command.withDescription("Run CI's fast checks for this branch's changes."));

if (import.meta.main) {
  Command.run(checkChangedCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
