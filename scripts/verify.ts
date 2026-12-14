// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { decide, readWorkspace } from "../.github/scripts/ci-changes.cjs";

const HELP = `Usage:
  bun run verify [ref] [--core] [--browser] [--no-bench] [--bench-baseline <file>]

Deterministic pre-push / pre-Nightly-build gate:
  1. Static checks: format, lint, and typecheck across touched or core packages
  2. Test gate: changed unit tests + core fork regression suite + all *.fork.test.{ts,tsx}
  3. Speed benchmark hook: runs scripts/verify-bench.ts and records ms timings`;

const CODE_FILE = /\.[cm]?[jt]sx?$/;
const TEST_FILE = /\.test\.[cm]?[jt]sx?$/;
const BROWSER_TEST_FILE = /\.browser\.test\.[cm]?[jt]sx?$/;
const FORK_TEST_FILE = /\.fork\.test\.[cm]?[jt]sx?$/;

export const CORE_TYPECHECK_PACKAGES: ReadonlyArray<string> = [
  "@t3tools/contracts",
  "@t3tools/shared",
  "@t3tools/scripts",
];

const FORK_CORE_REGRESSION_TESTS: ReadonlyArray<string> = [
  "apps/desktop/src/preview/BrowserSession.test.ts",
  "apps/server/src/preview/PreviewBrowser.test.ts",
  "packages/client-runtime/src/preview/serverBrowserStream.test.ts",
  "packages/shared/src/preview.test.ts",
  "packages/contracts/src/preview.test.ts",
  "scripts/verify.test.ts",
  "scripts/verify-bench.test.ts",
];

const DEFAULT_LINT_FALLBACK_FILES: ReadonlyArray<string> = [
  "scripts/verify.ts",
  "scripts/verify-bench.ts",
  "scripts/verify.test.ts",
  "scripts/verify-bench.test.ts",
];

export interface VerifyStepResult {
  readonly name: string;
  readonly ok: boolean;
  readonly durationMs: number;
}

export function resolveVpBinary(repoRoot: string): string {
  const localVp = NodePath.join(repoRoot, "node_modules", ".bin", "vp");
  return NodeFS.existsSync(localVp) ? localVp : "vp";
}

export function selectVerifyTests(options: {
  readonly changedCodeFiles: ReadonlyArray<string>;
  readonly allTrackedAndUntrackedFiles: ReadonlyArray<string>;
  readonly coreRegressionTests?: ReadonlyArray<string>;
  readonly includeBrowserTests?: boolean;
  readonly existsSync: (relativePath: string) => boolean;
  readonly readdirSync: (relativeDir: string) => ReadonlyArray<string>;
}): {
  readonly tests: Array<string>;
  readonly skippedBrowserTests: Array<string>;
} {
  const candidates = new Set<string>();
  const coreList = options.coreRegressionTests ?? FORK_CORE_REGRESSION_TESTS;

  for (const file of coreList) {
    if (options.existsSync(file)) candidates.add(file);
  }

  for (const file of options.allTrackedAndUntrackedFiles) {
    if (
      FORK_TEST_FILE.test(file) &&
      !file.startsWith(".repos/") &&
      !file.startsWith("node_modules/") &&
      options.existsSync(file)
    ) {
      candidates.add(file);
    }
  }

  for (const file of options.changedCodeFiles) {
    if (TEST_FILE.test(file)) {
      candidates.add(file);
      continue;
    }
    const dir = NodePath.dirname(file);
    const prefix = `${NodePath.basename(file).replace(CODE_FILE, "")}.`;
    for (const entry of options.readdirSync(dir)) {
      if (entry.startsWith(prefix) && TEST_FILE.test(entry)) {
        candidates.add(NodePath.join(dir, entry));
      }
    }
  }

  const tests: Array<string> = [];
  const skippedBrowserTests: Array<string> = [];

  for (const file of [...candidates].toSorted()) {
    if (!options.includeBrowserTests && BROWSER_TEST_FILE.test(file)) {
      skippedBrowserTests.push(file);
    } else {
      tests.push(file);
    }
  }

  return { tests, skippedBrowserTests };
}

export function resolveVerifyPackages(options: {
  readonly changedFiles: ReadonlyArray<string>;
  readonly affectedPackages: ReadonlyArray<string>;
  readonly workspacePackageNames: ReadonlyArray<string>;
  readonly forceCore?: boolean;
}): Array<string> {
  const known = new Set(options.workspacePackageNames);
  const selected = new Set<string>();

  // Root package.json script edits cause CI change detection to mark every workspace
  // package affected; when only root package.json + docs/scripts changed, stay focused.
  const onlyRootManifestAndScripts =
    options.changedFiles.length > 0 &&
    options.changedFiles.every(
      (file) => file === "package.json" || file.startsWith("scripts/") || file.endsWith(".md"),
    );

  if (onlyRootManifestAndScripts) {
    for (const pkg of CORE_TYPECHECK_PACKAGES) {
      if (known.has(pkg)) selected.add(pkg);
    }
  } else {
    for (const pkg of options.affectedPackages) {
      if (known.has(pkg)) selected.add(pkg);
    }
  }

  if (options.forceCore || selected.size === 0) {
    for (const pkg of CORE_TYPECHECK_PACKAGES) {
      if (known.has(pkg)) selected.add(pkg);
    }
  }

  return [...selected].toSorted();
}

export function formatVerifySummary(
  results: ReadonlyArray<VerifyStepResult>,
  totalMs: number,
  notes: ReadonlyArray<string> = [],
): string {
  const lines = ["verify summary"];
  for (const result of results) {
    const status = result.ok ? "pass" : "FAIL";
    const seconds = (result.durationMs / 1000).toFixed(2);
    lines.push(`  ${status}  ${result.name.padEnd(36)} ${seconds.padStart(6)}s`);
  }
  for (const note of notes) {
    lines.push(`  note  ${note}`);
  }
  lines.push(`  total ${(totalMs / 1000).toFixed(2)}s`);
  return lines.join("\n");
}

function gitLines(repoRoot: string, args: ReadonlyArray<string>): Array<string> {
  return NodeChildProcess.execFileSync("git", ["-c", "core.quotePath=false", ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
    .split("\n")
    .filter(Boolean);
}

function resolveMergeBase(repoRoot: string, ref: string): string | null {
  const result = NodeChildProcess.spawnSync("git", ["merge-base", "HEAD", ref], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  return result.status === 0 ? result.stdout.trim() : null;
}

interface SpawnStep {
  readonly name: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}

async function runStep(
  repoRoot: string,
  env: NodeJS.ProcessEnv,
  step: SpawnStep,
): Promise<VerifyStepResult> {
  const started = performance.now();
  return await new Promise<VerifyStepResult>((resolve) => {
    const output: Array<Buffer> = [];
    const child = NodeChildProcess.spawn(step.command, step.args, { cwd: repoRoot, env });
    child.stdout.on("data", (chunk: Buffer) => output.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => output.push(chunk));
    child.on("error", (error) => output.push(Buffer.from(`${error.message}\n`)));
    child.on("close", (status) => {
      const durationMs = performance.now() - started;
      const ok = status === 0;
      console.log(`\n> ${step.name}  ${ok ? "pass" : "FAIL"}  ${(durationMs / 1000).toFixed(2)}s`);
      if (output.length > 0) process.stdout.write(Buffer.concat(output));
      resolve({ name: step.name, ok, durationMs });
    });
  });
}

if (import.meta.main) {
  const root = NodePath.resolve(import.meta.dirname, "..");
  const { values, positionals } = NodeUtil.parseArgs({
    args: process.argv[2] === "--" ? process.argv.slice(3) : process.argv.slice(2),
    allowPositionals: true,
    options: {
      core: { type: "boolean", default: false },
      browser: { type: "boolean", default: false },
      "no-bench": { type: "boolean", default: false },
      "bench-baseline": { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help) {
    console.log(HELP);
    process.exit(0);
  }

  const totalStarted = performance.now();
  const requestedRef = positionals[0] ?? "origin/main";
  const base = resolveMergeBase(root, requestedRef) ?? resolveMergeBase(root, "HEAD");
  if (!base) {
    console.error(`verify: could not resolve git base for "${requestedRef}"`);
    process.exit(1);
  }

  const untracked = gitLines(root, ["ls-files", "--others", "--exclude-standard"]);
  const trackedAndUntracked = [...new Set([...gitLines(root, ["ls-files"]), ...untracked])];
  const changedFiles = [
    ...new Set([
      ...gitLines(root, ["diff", "--name-only", "--no-renames", base, "--"]),
      ...untracked,
    ]),
  ].toSorted();

  const presentChanged = changedFiles.filter((file) =>
    NodeFS.existsSync(NodePath.join(root, file)),
  );
  const changedCodeFiles = presentChanged.filter((file) => CODE_FILE.test(file));
  const packages = readWorkspace();
  const { affected } = decide(changedFiles, packages, false);
  const typecheckPackages = resolveVerifyPackages({
    changedFiles,
    affectedPackages: affected,
    workspacePackageNames: packages.map((pkg) => pkg.name),
    forceCore: values.core,
  });

  const { tests, skippedBrowserTests } = selectVerifyTests({
    changedCodeFiles,
    allTrackedAndUntrackedFiles: trackedAndUntracked,
    includeBrowserTests: values.browser,
    existsSync: (relativePath) => NodeFS.existsSync(NodePath.join(root, relativePath)),
    readdirSync: (relativeDir) => {
      const fullDir = NodePath.join(root, relativeDir);
      return NodeFS.existsSync(fullDir) ? NodeFS.readdirSync(fullDir) : [];
    },
  });

  const lintFiles =
    changedCodeFiles.length > 0
      ? changedCodeFiles
      : DEFAULT_LINT_FALLBACK_FILES.filter((file) => NodeFS.existsSync(NodePath.join(root, file)));

  const vpBin = resolveVpBinary(root);
  const env = process.stdout.isTTY ? { ...process.env, FORCE_COLOR: "1" } : process.env;

  console.log(
    `verify: ${changedFiles.length} changed file(s) vs ${base.slice(0, 12)}, ${typecheckPackages.length} typecheck package(s), ${tests.length} test file(s)`,
  );

  const steps: Array<SpawnStep> = [];
  if (presentChanged.length > 0) {
    steps.push({
      name: `format (${presentChanged.length} files)`,
      command: vpBin,
      args: ["fmt", "--check", "--no-error-on-unmatched-pattern", ...presentChanged],
    });
  }
  if (lintFiles.length > 0) {
    steps.push({
      name: `lint (${lintFiles.length} files)`,
      command: vpBin,
      args: ["lint", ...lintFiles],
    });
  }
  if (typecheckPackages.length > 0) {
    steps.push({
      name: `typecheck (${typecheckPackages.length} packages)`,
      command: vpBin,
      args: [
        "run",
        "--cache",
        "--parallel",
        "--concurrency-limit",
        "4",
        ...typecheckPackages.flatMap((name) => ["--filter", name]),
        "typecheck",
      ],
    });
  }
  if (tests.length > 0) {
    steps.push({
      name: `test (${tests.length} files)`,
      command: vpBin,
      args: ["test", "run", "--passWithNoTests", ...tests],
    });
  }
  if (!values["no-bench"]) {
    const benchArgs = [NodePath.join(root, "scripts", "verify-bench.ts")];
    if (values["bench-baseline"]) {
      benchArgs.push("--compare", values["bench-baseline"]);
    }
    steps.push({
      name: "bench (speed smoke)",
      command: process.execPath,
      args: benchArgs,
    });
  }

  const results = await Promise.all(steps.map((step) => runStep(root, env, step)));
  const notes: Array<string> = [];
  if (skippedBrowserTests.length > 0) {
    notes.push(
      `${skippedBrowserTests.length} browser test(s) skipped in fast mode (pass --browser to run): ${skippedBrowserTests.join(", ")}`,
    );
  }
  const totalMs = performance.now() - totalStarted;
  console.log(`\n${formatVerifySummary(results, totalMs, notes)}`);

  if (results.some((result) => !result.ok)) {
    process.exitCode = 1;
  }
}
