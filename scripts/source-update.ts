// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-timers, effecttsgo/extends-native-error -- Electron runs this standalone Node script.
// Updates a desktop build from the git checkout it was built from. The desktop's SourceUpdater
// runs these commands and reads the JSON lines they print on stdout (see
// packages/shared/src/sourceUpdate.ts); every other stdout line is a log line.
//
// Run it as `vp run desktop:source-update <command>` or `node scripts/source-update.ts <command>`.
//
//   node scripts/source-update.ts describe --config <source-update.json> --from <commit>
//       Fetches the configured branch and reports whether it has commits the build lacks.
//   node scripts/source-update.ts update --config <file> --from <commit> --target <sha> --version <v> --arch <arch>
//       Rebases the checkout's branch onto <sha>, rebuilds, stages the app and runs the verify commands.
//   node scripts/source-update.ts build --config <file> --arch <arch>
//       Builds and stages the checkout as it is (the first build, before any update).
//   node scripts/source-update.ts install --pid <n> --current <app> --staged <app> --backup-dir <dir> [--relaunch]
//       Waits for the app to exit, moves it aside and puts the staged app in its place.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import {
  commitUrlOfRemote,
  DEFAULT_SOURCE_UPDATE_BRANCH,
  DEFAULT_SOURCE_UPDATE_BUILD,
  DEFAULT_SOURCE_UPDATE_INSTALL,
  DEFAULT_SOURCE_UPDATE_REMOTE,
  sourceBuildVersion,
  SourceUpdateConfigJson,
  type SourceUpdateConfig,
  type SourceUpdateMessage,
} from "@t3tools/shared/sourceUpdate";
import * as Schema from "effect/Schema";

const decodeConfig = Schema.decodeSync(SourceUpdateConfigJson);

class SourceUpdateError extends Error {
  override name = "SourceUpdateError";
}

const emit = (message: SourceUpdateMessage) => {
  process.stdout.write(`${JSON.stringify(message)}\n`);
};
const log = (line: string) => {
  process.stdout.write(`${line}\n`);
};
const progress = (percent: number, step: string) => emit({ type: "progress", percent, step });

interface ResolvedSourceUpdateConfig extends SourceUpdateConfig {
  readonly remote: string;
  readonly branch: string;
  readonly build: string;
  readonly install: string;
  readonly shell: string;
}

function readConfig(configPath: string): ResolvedSourceUpdateConfig {
  const config = decodeConfig(NodeFS.readFileSync(configPath, "utf8"));
  const configDir = NodePath.dirname(configPath);
  return {
    ...config,
    // Relative paths resolve against the file, as they do when a build packages it.
    checkout: NodePath.resolve(configDir, config.checkout),
    outputDir: NodePath.resolve(configDir, config.outputDir),
    remote: config.remote ?? DEFAULT_SOURCE_UPDATE_REMOTE,
    branch: config.branch ?? DEFAULT_SOURCE_UPDATE_BRANCH,
    build: config.build ?? DEFAULT_SOURCE_UPDATE_BUILD,
    install: config.install ?? DEFAULT_SOURCE_UPDATE_INSTALL,
    shell: config.shell ?? process.env.SHELL ?? "/bin/sh",
  };
}

const git = (cwd: string, ...args: ReadonlyArray<string>): string => {
  try {
    return NodeChildProcess.execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: "pipe",
    }).replace(/\n$/, "");
  } catch (error) {
    const stderr =
      error instanceof Error && "stderr" in error ? String(error.stderr).trim() : String(error);
    throw new SourceUpdateError(`git ${args.join(" ")} failed: ${stderr}`);
  }
};

const MANIFEST_PATHSPECS = ["pnpm-lock.yaml", "package.json", "**/package.json"];

interface CommitRange {
  readonly from: string;
  readonly target: string;
}

/** The version a build of `target` gets, from the manifest version at that commit. */
function describeTarget(checkout: string, target: string) {
  const manifest = JSON.parse(git(checkout, "show", `${target}:apps/server/package.json`)) as {
    readonly version?: unknown;
  };
  if (typeof manifest.version !== "string") {
    throw new SourceUpdateError(`apps/server/package.json at ${target} has no version`);
  }
  const commitDate = new Date(git(checkout, "show", "-s", "--format=%cI", target));
  const commitCount = Number(git(checkout, "rev-list", "--count", target));
  return {
    version: sourceBuildVersion(manifest.version, commitDate, commitCount),
    releaseDate: commitDate.toISOString(),
    commitCount,
  };
}

function releaseNotesOf(checkout: string, range: CommitRange): string {
  // One line per merge to the branch; the commits inside a merged pull request stay out.
  const subjects = git(
    checkout,
    "log",
    "--first-parent",
    "--format=%s",
    `${range.from}..${range.target}`,
  );
  return subjects
    .split("\n")
    .filter((subject) => subject.length > 0)
    .map((subject) => `- ${subject}`)
    .join("\n");
}

function describe(config: ResolvedSourceUpdateConfig, from: string): SourceUpdateMessage {
  const { checkout, remote, branch } = config;
  git(checkout, "fetch", "--quiet", remote, branch);
  const target = git(checkout, "rev-parse", `${remote}/${branch}`);
  const ahead = Number(git(checkout, "rev-list", "--count", `${from}..${target}`));
  if (ahead === 0) return { type: "up-to-date", target };
  const described = describeTarget(checkout, target);
  const url = commitUrlOfRemote(git(checkout, "remote", "get-url", remote), target);
  return {
    type: "update",
    target,
    ...described,
    releaseNotes: releaseNotesOf(checkout, { from, target }),
    ...(url ? { url } : {}),
  };
}

function changedPaths(
  checkout: string,
  range: CommitRange,
  pathspecs: ReadonlyArray<string>,
  options: { readonly firstOnly?: boolean } = {},
): ReadonlyArray<string> {
  if (pathspecs.length === 0) return [];
  // Only what the incoming commits change counts, not the local branch's own commits. Each
  // commit is inspected on its own, so a change that a later commit reverts still counts, and
  // one commit at a time keeps the output bounded on long histories.
  const base = git(checkout, "merge-base", range.from, range.target);
  const commits = git(checkout, "rev-list", `${base}..${range.target}`)
    .split("\n")
    .filter((line) => line.length > 0);
  const paths = new Set<string>();
  for (const commit of commits) {
    const changed = git(
      checkout,
      "diff-tree",
      "--no-commit-id",
      "--name-only",
      "-r",
      "-m",
      commit,
      "--",
      ...pathspecs,
    );
    for (const line of changed.split("\n")) if (line.length > 0) paths.add(line);
    if (options.firstOnly && paths.size > 0) break;
  }
  return [...paths];
}

/** Each value lands as one shell-quoted word, so paths with spaces or parentheses survive. */
const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const fill = (template: string, values: Record<string, string>) =>
  template.replaceAll(/\{(\w+)\}/g, (match, key: string) =>
    key in values ? shellQuote(values[key]!) : match,
  );

/**
 * Runs a shell command through the user's login shell, so its PATH and version manager apply.
 * Asynchronous so the progress timer keeps ticking while a long build runs.
 */
function runShell(
  config: ResolvedSourceUpdateConfig,
  command: string,
  options: { readonly env?: Record<string, string>; readonly label: string },
): Promise<void> {
  log(`[source-update] ${options.label}: ${command}`);
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(config.shell, ["-lc", command], {
      cwd: config.checkout,
      env: { ...process.env, ...options.env },
      stdio: ["ignore", "inherit", "inherit"],
    });
    child.once("error", (error) =>
      reject(new SourceUpdateError(`${options.label} failed: ${error.message}`)),
    );
    child.once("close", (status) => {
      if (status === 0) resolve();
      else reject(new SourceUpdateError(`${options.label} failed with exit code ${status}`));
    });
  });
}

// oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone Node tooling has no Effect runtime.
const archOfHost = () => (process.arch === "arm64" ? "arm64" : "x64");

function stageBuiltApp(config: ResolvedSourceUpdateConfig, version: string, arch: string): string {
  const archive = NodePath.join(config.outputDir, `T3-Code-${version}-${arch}.zip`);
  if (!NodeFS.existsSync(archive)) {
    throw new SourceUpdateError(`the build left no archive at ${archive}`);
  }
  // Each run stages into its own directory, so a later run cannot replace a bundle that an
  // earlier run reported and the app has yet to install.
  NodeFS.mkdirSync(config.outputDir, { recursive: true });
  const stageDir = NodeFS.mkdtempSync(NodePath.join(config.outputDir, "app-"));
  try {
    // ditto keeps the bundle's resource forks and signature, which unzip does not.
    NodeChildProcess.execFileSync("/usr/bin/ditto", ["-x", "-k", archive, stageDir], {
      stdio: "pipe",
    });
    const app = NodeFS.readdirSync(stageDir).find((entry) => entry.endsWith(".app"));
    if (!app) throw new SourceUpdateError(`${archive} holds no .app bundle`);
    return NodePath.join(stageDir, app);
  } catch (error) {
    NodeFS.rmSync(stageDir, { recursive: true, force: true });
    throw error;
  }
}

async function buildAndStage(
  config: ResolvedSourceUpdateConfig,
  configPath: string,
  version: string,
  arch: string,
): Promise<string> {
  progress(20, "building");
  // Slow builds print nothing the updater can measure, so the bar creeps while it waits.
  let percent = 20;
  const creep = setInterval(() => {
    percent = Math.min(85, percent + 2);
    progress(percent, "building");
  }, 15_000);
  try {
    await runShell(config, fill(config.build, { arch, outputDir: config.outputDir, version }), {
      label: "build",
      env: {
        T3CODE_DESKTOP_VERSION: version,
        T3CODE_DESKTOP_SOURCE_UPDATE_CONFIG: configPath,
        // The web bundle bakes the label into its update copy.
        ...(config.label ? { T3CODE_DESKTOP_SOURCE_UPDATE_LABEL: config.label } : {}),
      },
    });
  } finally {
    clearInterval(creep);
  }
  progress(90, "staging");
  const app = stageBuiltApp(config, version, arch);
  progress(95, "verifying");
  try {
    for (const command of config.verify ?? []) {
      await runShell(config, fill(command, { app, version }), { label: "verify" });
    }
  } catch (error) {
    NodeFS.rmSync(NodePath.dirname(app), { recursive: true, force: true });
    throw error;
  }
  return app;
}

function requireCleanBranch(checkout: string): string {
  const branch = git(checkout, "symbolic-ref", "--quiet", "--short", "HEAD");
  if (NodeFS.existsSync(NodePath.join(checkout, ".git", "rebase-merge"))) {
    throw new SourceUpdateError(`${checkout} has a rebase in progress`);
  }
  const dirty = git(checkout, "status", "--porcelain", "--untracked-files=no");
  if (dirty.length > 0) {
    throw new SourceUpdateError(`${checkout} has uncommitted changes:\n${dirty}`);
  }
  return branch;
}

async function update(
  config: ResolvedSourceUpdateConfig,
  configPath: string,
  input: {
    readonly from: string;
    readonly target: string;
    readonly version: string;
    readonly arch: string;
  },
): Promise<SourceUpdateMessage> {
  const { checkout, remote, branch } = config;
  const localBranch = requireCleanBranch(checkout);
  progress(5, "fetching");
  git(checkout, "fetch", "--quiet", remote, branch);
  git(checkout, "merge-base", "--is-ancestor", input.target, `${remote}/${branch}`);
  const localMerges = Number(
    git(checkout, "rev-list", "--merges", "--count", `${input.target}..HEAD`),
  );
  if (localMerges > 0) {
    // A rebase flattens merges and drops what only they record.
    throw new SourceUpdateError(
      `${localBranch} holds ${localMerges} local merge commit(s) that a rebase would flatten; rebase or squash them first`,
    );
  }
  const expected = describeTarget(checkout, input.target);
  if (expected.version !== input.version) {
    throw new SourceUpdateError(
      `${input.target} builds as ${expected.version}, not the offered ${input.version}`,
    );
  }
  const range = { from: input.from, target: input.target };
  const needsReview = changedPaths(checkout, range, config.reviewPaths ?? []);
  if (needsReview.length > 0) {
    throw new SourceUpdateError(
      `the incoming commits change paths that need a review first:\n${needsReview.join("\n")}`,
    );
  }
  progress(10, "rebasing");
  log(`[source-update] rebasing ${localBranch} onto ${input.target}`);
  try {
    git(checkout, "rebase", input.target);
  } catch (error) {
    try {
      git(checkout, "rebase", "--abort");
    } catch {
      // The failed rebase left nothing to abort.
    }
    throw error;
  }
  if (changedPaths(checkout, range, MANIFEST_PATHSPECS, { firstOnly: true }).length > 0) {
    progress(15, "installing dependencies");
    await runShell(config, config.install, { label: "install" });
  }
  const app = await buildAndStage(config, configPath, input.version, input.arch);
  return { type: "built", app, version: input.version };
}

async function build(
  config: ResolvedSourceUpdateConfig,
  configPath: string,
  arch: string,
): Promise<SourceUpdateMessage> {
  const { checkout, remote, branch } = config;
  const target = git(checkout, "merge-base", "HEAD", `${remote}/${branch}`);
  const { version } = describeTarget(checkout, target);
  const app = await buildAndStage(config, configPath, version, arch);
  return { type: "built", app, version };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const processExists = (pid: number) => {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  // A process nobody reaped yet still answers the signal probe; ps marks it Z.
  try {
    const state = NodeChildProcess.execFileSync("/bin/ps", ["-o", "stat=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: "pipe",
    });
    return state.trim().length > 0 && !state.trim().startsWith("Z");
  } catch {
    return false;
  }
};

/** Runs detached from the app: waits for it to exit, then swaps the bundles with `mv`. */
async function install(input: {
  readonly pid: number;
  readonly current: string;
  readonly staged: string;
  readonly backupDir: string;
  readonly relaunch: boolean;
}): Promise<void> {
  NodeFS.mkdirSync(input.backupDir, { recursive: true });
  const logPath = NodePath.join(input.backupDir, "install.log");
  const note = (line: string) =>
    NodeFS.appendFileSync(logPath, `${new Date().toISOString()} ${line}\n`);
  note(`waiting for pid ${input.pid} to exit`);
  const deadline = Date.now() + 180_000;
  while (processExists(input.pid)) {
    if (Date.now() > deadline) {
      note("the app did not exit; nothing was replaced");
      return;
    }
    await sleep(250);
  }
  await sleep(1_000);
  const previous = NodePath.join(input.backupDir, NodePath.basename(input.current));
  const mv = (from: string, to: string) =>
    NodeChildProcess.execFileSync("/bin/mv", [from, to], { stdio: "pipe" });
  try {
    if (NodeFS.existsSync(input.current)) mv(input.current, previous);
    mv(input.staged, input.current);
    note(`installed ${input.staged} at ${input.current}; previous app in ${previous}`);
  } catch (error) {
    note(`install failed: ${error instanceof Error ? error.message : String(error)}`);
    if (!NodeFS.existsSync(input.current) && NodeFS.existsSync(previous))
      mv(previous, input.current);
  }
  if (input.relaunch) {
    NodeChildProcess.spawn("/usr/bin/open", [input.current], {
      detached: true,
      stdio: "ignore",
    }).unref();
  }
}

const required = (values: Record<string, string | boolean | undefined>, name: string): string => {
  const value = values[name];
  if (typeof value !== "string" || value.length === 0) {
    throw new SourceUpdateError(`--${name} is required`);
  }
  return value;
};

async function main(argv: ReadonlyArray<string>): Promise<void> {
  const [command, ...rest] = argv;
  const { values } = NodeUtil.parseArgs({
    args: rest,
    options: {
      config: { type: "string" },
      from: { type: "string" },
      target: { type: "string" },
      version: { type: "string" },
      arch: { type: "string" },
      pid: { type: "string" },
      current: { type: "string" },
      staged: { type: "string" },
      "backup-dir": { type: "string" },
      relaunch: { type: "boolean" },
    },
  });
  switch (command) {
    case "describe": {
      const configPath = NodePath.resolve(required(values, "config"));
      emit(describe(readConfig(configPath), required(values, "from")));
      return;
    }
    case "update": {
      const configPath = NodePath.resolve(required(values, "config"));
      emit(
        await update(readConfig(configPath), configPath, {
          from: required(values, "from"),
          target: required(values, "target"),
          version: required(values, "version"),
          arch: values.arch ?? archOfHost(),
        }),
      );
      return;
    }
    case "build": {
      const configPath = NodePath.resolve(required(values, "config"));
      emit(await build(readConfig(configPath), configPath, values.arch ?? archOfHost()));
      return;
    }
    case "install":
      await install({
        pid: Number(required(values, "pid")),
        current: required(values, "current"),
        staged: required(values, "staged"),
        backupDir: required(values, "backup-dir"),
        relaunch: values.relaunch === true,
      });
      return;
    default:
      throw new SourceUpdateError(
        `unknown command ${command ?? "(none)"}; see the header of this file`,
      );
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    emit({ type: "error", message });
    process.exitCode = 1;
  });
}
