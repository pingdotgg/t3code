// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-console, effecttsgo/extends-native-error -- This standalone job calls host tools directly, timestamps console output and reports step failures with native errors.
// Nightly fork sync, run by fleetq on the mini: merge upstream/main into
// production, typecheck, build, sign with the Developer ID, push, and install
// on every machine. A merge conflict runs an unattended resolver (hcn, claude
// opus at high effort) before giving up. A typecheck or build that fails after
// tonight's merge runs the same resolver once per step, to repair the merged
// tree, and the job then checks and builds the repaired commit. A failure the
// resolver cannot clear, or any other failed step, changes no machine and hands
// off to graybox V3, whose work on it speaks in the Owner's Slack DM - and hands
// off again every FORK_SYNC_RENOTIFY_DAYS nights while the same failure repeats.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

export const MINUTE_MS = 60_000;
export const DAY_MS = 24 * 60 * MINUTE_MS;
export const STALE_LOCK_MS = 10 * MINUTE_MS;
/** More conflicted files than this is too breaking to resolve unattended. */
export const MAX_CONFLICT_FILES = 80;
export const DEFAULT_RENOTIFY_DAYS = 3;
/** The unattended resolver's wall-clock budget, in seconds, for hcn's --timeout. */
export const RESOLVER_TIMEOUT_SECONDS = 60 * 60;
/** The budget for repairing a check that failed after the merge: a smaller job than a conflict. */
export const REPAIR_TIMEOUT_SECONDS = 30 * 60;
/** The steps after a merge whose failure the resolver may repair. */
export const REPAIR_STEPS: ReadonlySet<string> = new Set(["typecheck", "build"]);
/** A repair that changes more files than this is too broad to install unattended. */
export const MAX_REPAIR_FILES = 20;

export type StaleLockDecision =
  | { action: "remove"; ageMinutes: number }
  | { action: "fail"; reason: string };

/** A lock that is not yet old, or one with live git in the repo, must stay. */
export function decideStaleLock(lockAgeMs: number, gitRunning: boolean): StaleLockDecision {
  const ageMinutes = Math.floor(lockAgeMs / MINUTE_MS);
  const minutes = `${ageMinutes} minute${ageMinutes === 1 ? "" : "s"}`;
  if (lockAgeMs <= STALE_LOCK_MS) {
    return {
      action: "fail",
      reason: `the lock is only ${minutes} old; a git process may still hold it`,
    };
  }
  if (gitRunning) {
    return {
      action: "fail",
      reason: `the lock is ${minutes} old but a git process is running in the repo`,
    };
  }
  return { action: "remove", ageMinutes };
}

export interface RehandoffDecision {
  /** false: the same failure handed off recently stays quiet. */
  handoff: boolean;
  /** Whole nights since the previous handoff of this same failure; undefined when there was none or its date is unknown. */
  nightsSinceLast: number | undefined;
}

/** Re-hand-off an identical failure once it has repeated past `renotifyDays`. */
export function decideRehandoff(input: {
  sameKey: boolean;
  lastHandoffAtMs: number | undefined;
  nowMs: number;
  renotifyDays: number;
}): RehandoffDecision {
  if (
    !input.sameKey ||
    input.lastHandoffAtMs === undefined ||
    !Number.isFinite(input.lastHandoffAtMs)
  ) {
    return { handoff: true, nightsSinceLast: undefined };
  }
  const ageMs = input.nowMs - input.lastHandoffAtMs;
  if (ageMs < input.renotifyDays * DAY_MS) return { handoff: false, nightsSinceLast: undefined };
  return {
    handoff: true,
    nightsSinceLast: Number.isFinite(ageMs) ? Math.max(0, Math.floor(ageMs / DAY_MS)) : undefined,
  };
}

/**
 * Keys a handoff by step and commit, plus the resolver's failure class when
 * the resolver failed, so a different kind of failure at the same commit is
 * handed off again.
 */
export function handoffKey(
  step: string,
  commit: string,
  resolverCause: string | undefined,
): string {
  return resolverCause === undefined ? `${step}:${commit}` : `${step}:${commit}:${resolverCause}`;
}

export function parseRenotifyDays(raw: string | undefined): number {
  const parsed = raw === undefined ? Number.NaN : Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_RENOTIFY_DAYS;
}

export function conflictsTooBreaking(
  conflictedFiles: number,
  limit: number = MAX_CONFLICT_FILES,
): boolean {
  return conflictedFiles > limit;
}

const CONFLICT_MARKER = /^(?:<{7,}|\|{7,}|>{7,})( |$)/m;

/** Leftover git conflict markers; a bare `=======` is not one of them (it is legitimate content). */
export function hasConflictMarkers(text: string): boolean {
  return CONFLICT_MARKER.test(text);
}

export function buildResolverPrompt(input: {
  repo: string;
  originMain: string;
  upstreamMain: string;
  conflictFiles: readonly string[];
  forkCommits: readonly string[];
}): string {
  return `You are the unattended conflict resolver for the nightly fork sync of ${input.repo}, a fork of t3code (origin dungle-scrubs/t3code, upstream pingdotgg/t3code).

The job merged upstream/main (${input.upstreamMain}) into production (origin/main ${input.originMain}) and stopped on conflicts. Resolve every conflict, keeping each fork commit's behavior; upstream wins only where the fork has no intent of its own. This fork-only commit history records the fork's intent; inspect the commits and their diffs when resolving:

${input.forkCommits.join("\n")}

Conflicted files:
${input.conflictFiles.map((file) => `- ${file}`).join("\n")}

How to work:

- Work only inside this checkout. Do not change configuration, other worktrees, refs, or remotes. Do not delegate to another agent.
- Resolve by editing the files in ${input.repo}, then stage every resolved file with \`git add\` (\`git rm\` when deleting is the resolution). Keep changes outside the conflicted files minimal, and make them only where the merged tree needs them, for example when code a fork commit changed needs adjusting for an upstream change.
- Do not commit, push, build or install anything, and do not run pnpm install or vp i: the job owns the merge commit, the build and the install, and it verifies your work itself (no conflict markers, no unmerged paths, \`vp i\`, a clean merge commit), then runs \`vp run typecheck\` and the build on the merge commit.
- Before you finish, run \`node_modules/.bin/vp run typecheck\` from the repository root (through \`mise exec node@26 --\` if the default node is refused) and fix every error the merge caused. Run it from the root, not inside a package: it covers every package, and the job runs exactly that command. Upstream code that no longer fits a fork change, such as a new object literal missing a field the fork made required, counts as a merge error even outside the conflicted files.
- If you conclude you cannot resolve without dropping or weakening what a fork commit deliberately does, change nothing and reply with a line starting \`RESOLVER-DECLINED:\` followed by the reason.
- If every conflict is resolved with all fork behavior preserved, end with a line starting \`RESOLVER-RESOLVED:\` and a short summary of each conflicted file and how you resolved it. Otherwise use RESOLVER-DECLINED.
`;
}

export type RepairDecision = { repair: true } | { repair: false; reason: string };

/**
 * A failed step is repaired only when tonight's merge can have caused it, a
 * code change can fix it, and it has not been repaired already in this run.
 */
export function decideRepair(input: {
  step: string;
  merged: boolean;
  repaired: ReadonlySet<string>;
}): RepairDecision {
  if (!REPAIR_STEPS.has(input.step)) {
    return { repair: false, reason: `a ${input.step} failure is not one the resolver repairs` };
  }
  if (!input.merged) {
    return {
      repair: false,
      reason: "production already had upstream/main, so tonight's merge did not cause the failure",
    };
  }
  if (input.repaired.has(input.step)) {
    return { repair: false, reason: `the ${input.step} step failed again after its repair` };
  }
  return { repair: true };
}

const CHECK_ERROR_LINE =
  /^Found \d+ errors?\b| - error TS\d+|\berror TS\d+:|^\s*(?:Error|error):|\bERR_[A-Z_]+\b/;

/**
 * The part of a failed step's output worth showing the resolver: the lines
 * that name an error, then the last lines. The typecheck prints thousands of
 * suggestion lines around one error, so the tail alone can miss it.
 */
export function checkFailureExcerpt(output: string, limit = 6_000): string {
  const lines = output.split("\n");
  const half = Math.floor(limit / 2);
  const marked = lines
    .filter((line) => CHECK_ERROR_LINE.test(line))
    .join("\n")
    .slice(0, half);
  const tail = lines.slice(-40).join("\n").slice(-half);
  return marked.length > 0
    ? `Error lines:\n${marked}\n\nLast lines:\n${tail}`
    : `Last lines:\n${tail}`;
}

export interface StagedChanges {
  /** Every staged path; a rename shows as its old and its new path. */
  readonly files: readonly string[];
  /** Staged paths whose added lines git cannot show as text. */
  readonly binaryFiles: readonly string[];
  /** The staged diff's added lines, each still starting with "+". */
  readonly addedLines: readonly string[];
}

/**
 * The index's changes against HEAD in the checkout at cwd, read with rename
 * detection, external diff drivers and text conversion off, so a renamed or
 * converted file cannot hide what the repair touched.
 */
export function stagedChanges(cwd: string): StagedChanges {
  const diff = (...args: string[]) => {
    const result = NodeChildProcess.spawnSync(
      "git",
      ["diff", "--cached", "--no-renames", "--no-ext-diff", "--no-textconv", ...args],
      { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
    );
    if (result.status !== 0) throw new Error(`git diff ${args.join(" ")}: ${result.stderr}`);
    return result.stdout;
  };
  const files = diff("--name-only", "-z").split("\0").filter(Boolean);
  const binaryFiles = diff("--numstat", "-z")
    .split("\0")
    .filter((entry) => entry.startsWith("-\t-\t"))
    .map((entry) => entry.slice(4));
  const addedLines = diff("--unified=0", "--no-color")
    .split("\n")
    .filter((line) => line.startsWith("+") && !line.startsWith("+++"));
  return { files, binaryFiles, addedLines };
}

/**
 * Deletes untracked, not ignored files at cwd, nested repositories included,
 * and returns what git removed; ignored files stay. Passes repeat until one
 * removes nothing, as an untracked .gitignore hides files from its own pass.
 */
export function removeUntracked(cwd: string): string[] {
  const removed: string[] = [];
  for (let pass = 0; pass < 5; pass++) {
    const result = NodeChildProcess.spawnSync("git", ["clean", "-d", "--force", "--force"], {
      cwd,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    if (result.status !== 0) throw new Error(`git clean: ${result.stderr}`);
    const paths = result.stdout
      .split("\n")
      .filter((line) => line.startsWith("Removing "))
      .map((line) => line.slice("Removing ".length));
    if (paths.length === 0) break;
    removed.push(...paths);
  }
  return removed;
}

/**
 * Resets the index and tracked files at cwd to HEAD and returns the paths
 * that differed, staged or not, so the next run finds a clean checkout.
 * Untracked files stay, except a folder put in a tracked file's place.
 */
export function restoreTracked(cwd: string): string[] {
  const git = (...args: string[]) => {
    const result = NodeChildProcess.spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
    return result.stdout;
  };
  const names = (...args: string[]) =>
    git("diff", "--name-only", "--no-renames", "-z", ...args)
      .split("\0")
      .filter(Boolean);
  const files = [...new Set([...names("HEAD"), ...names("--cached", "HEAD")])].sort();
  if (files.length > 0) git("reset", "--hard", "--quiet", "HEAD");
  return files;
}

const SILENCED_CHECK =
  /@ts-(?:ignore|expect-error|nocheck)|(?:eslint|oxlint)-disable|@effect-diagnostics\b.*:off/;
const CHECK_CONFIG = /(?:^|\/)tsconfig[^/]*\.json$/;

/**
 * Why a repair cannot be installed unattended, or undefined when it can. A
 * repair has to fix the code: one that changes nothing, changes too much,
 * edits the type checker's configuration or adds a comment that silences a
 * check does not count as one.
 */
export function repairRejection(input: StagedChanges): string | undefined {
  if (input.files.length === 0) return "the resolver changed nothing";
  if (input.files.length > MAX_REPAIR_FILES) {
    return `too broad: the repair changes ${input.files.length} files, over the limit of ${MAX_REPAIR_FILES}`;
  }
  const config = input.files.find((file) => CHECK_CONFIG.test(file));
  if (config) return `the repair edits the type checker's configuration (${config})`;
  const binary = input.binaryFiles[0];
  if (binary) return `the repair changes a file git cannot show as text (${binary})`;
  const silenced = input.addedLines.find((line) => SILENCED_CHECK.test(line));
  if (silenced) return `the repair silences a check: ${silenced.trim().slice(0, 200)}`;
  return undefined;
}

export function buildRepairPrompt(input: {
  repo: string;
  step: string;
  command: string;
  mergeCommit: string;
  originMain: string;
  upstreamMain: string;
  forkCommits: readonly string[];
  failure: string;
}): string {
  return `You are the unattended repair agent for the nightly fork sync of ${input.repo}, a fork of t3code (origin dungle-scrubs/t3code, upstream pingdotgg/t3code).

The job merged upstream/main (${input.upstreamMain}) into production (origin/main ${input.originMain}) and committed the merge as ${input.mergeCommit}. The ${input.step} step then failed: \`${input.command}\` exited non-zero. Find what the merge broke and fix the merged tree so the step passes, keeping each fork commit's behavior; upstream wins only where the fork has no intent of its own. This fork-only commit history records the fork's intent; inspect the commits and their diffs:

${input.forkCommits.join("\n")}

What the failed step printed (cut to the error lines and the last lines; run the command yourself for the full output):

${input.failure}

How to work:

- Work only inside this checkout. Do not change configuration, other worktrees, refs, or remotes. Do not delegate to another agent.
- Fix the code. Do not silence the check: no @ts-ignore, @ts-expect-error, @ts-nocheck or lint-disable comments, no casts to any whose only purpose is to quiet an error, no edits to tsconfig files, and no deleted tests or assertions. Keep the change small, and limited to what the merge broke.
- Do not commit, push, build or install anything, and do not run pnpm install or vp i: the job commits your change as its own commit on top of the merge, runs \`vp i\`, \`vp run typecheck\` and the build itself, and rejects a repair that changes nothing, changes more than ${MAX_REPAIR_FILES} files or silences a check.
- Run \`node_modules/.bin/vp run typecheck\` from the repository root, not inside a package (through \`mise exec node@26 --\` if the default node is refused), to see the errors and to check your work.
- If the cause is not in the merged code (a missing tool, a full disk, a network failure), or you cannot fix it without dropping or weakening what a fork commit deliberately does, change nothing and reply with a line starting \`RESOLVER-DECLINED:\` followed by the reason.
- If the step should now pass with all fork behavior preserved, end with a line starting \`RESOLVER-RESOLVED:\` and a short summary of each file you changed and why. Otherwise use RESOLVER-DECLINED.
`;
}

const REPO = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const HOME = NodeOS.homedir();
// FORK_SYNC_STATE_DIR keeps tests off the real state file.
const STATE_DIR =
  process.env.FORK_SYNC_STATE_DIR ?? NodePath.join(HOME, ".local/state/t3code-fork-sync");
const STATE_FILE = NodePath.join(STATE_DIR, "state.json");
const APP_NAME = "T3 Code (Beta).app";
const IDENTITY = "Developer ID Application: Kevin Frilot (LBA643YFCL)";
// graybox V3's `handoff`, behind a wrapper that sets its folders (V3 ADR 0100).
// It takes V2's flags and exit codes; the --push group is accepted and ignored,
// and a fix ships to origin/main under the Owner's standing grant for t3code.
const GRAYBOX = NodePath.join(HOME, ".gb3-first/bin/handoff.sh");

// The unattended conflict resolver. Write access sandboxes claude to the repo;
// questions are assumed because nothing is awake to answer them at 01:00.
const resolverArgs = (timeoutSeconds: number) => [
  "run",
  "claude",
  "--json",
  "--model",
  "claude-opus-5-5",
  "--effort",
  "high",
  "--access",
  "write",
  "--timeout",
  String(timeoutSeconds),
  "--questions",
  "assume",
  "--cwd",
  REPO,
  "--prompt-file",
  "-",
];
// Failures a code change can fix: graybox resolves, verifies and pushes these itself.
const PUSH_STEPS = new Set(["merge", "deps", "typecheck", "build"]);
const LOCAL_MACHINE = process.env.FORK_SYNC_LOCAL ?? "mini";
const MACHINES = (process.env.FORK_SYNC_MACHINES ?? "air,pro,mini").split(",").map((m) => m.trim());
const DRY_RUN = process.argv.includes("--dry-run");
const SKIP_INSTALL = process.argv.includes("--skip-install");
const SSH_OPTIONS = [
  "-o",
  "BatchMode=yes",
  "-o",
  "ConnectTimeout=10",
  "-o",
  "ServerAliveInterval=15",
  "-o",
  "ServerAliveCountMax=4",
];
const MINUTE = 60_000;

// The upstream signed build needs a passkey provisioning profile we do not
// have; these are its entitlements minus the profile-bound ones.
const ENTITLEMENTS = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>com.apple.security.cs.allow-jit</key><true/>
    <key>com.apple.security.cs.allow-unsigned-executable-memory</key><true/>
    <key>com.apple.security.cs.disable-library-validation</key><true/>
    <key>com.apple.security.device.camera</key><true/>
    <key>com.apple.security.device.audio-input</key><true/>
  </dict>
</plist>
`;

interface State {
  lastHandoffKey?: string;
  lastHandoffAt?: string;
  failureKey?: string;
  failureNights?: number;
  lastFailureDate?: string;
}

interface Refs {
  originMain: string;
  upstreamMain: string;
}

type Outcome =
  | { kind: "up-to-date" }
  | { kind: "installed"; commit: string; results: Record<string, string> }
  | { kind: "handoff"; reason: string };

class StepFailed extends Error {
  readonly step: string;
  /** What the failed command printed, when a command failed. */
  readonly output: string | undefined;
  /** The resolver's failure cause, the same every night it recurs. */
  readonly resolverCause: string | undefined;
  constructor(step: string, message: string, output?: string, resolverCause?: string) {
    super(message);
    this.step = step;
    this.output = output;
    this.resolverCause = resolverCause;
  }
}

const runId = new Date().toISOString().replaceAll(":", "").replace(/\..+/, "");
const logPath = NodePath.join(STATE_DIR, "runs", `${runId}.log`);
let logFd: number;
function initializeLog() {
  NodeFS.mkdirSync(NodePath.join(STATE_DIR, "runs"), { recursive: true });
  logFd = NodeFS.openSync(logPath, "a");
}

function say(line: string) {
  const stamped = `[${new Date().toISOString()}] ${line}`;
  console.log(stamped);
  NodeFS.writeSync(logFd, `${stamped}\n`);
}

function run(
  step: string,
  command: string,
  args: readonly string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    input?: string;
    allowFail?: boolean;
    timeoutMs?: number;
  } = {},
): { status: number; stdout: string } {
  NodeFS.writeSync(logFd, `$ ${command} ${args.join(" ")}\n`);
  const result = NodeChildProcess.spawnSync(command, args, {
    cwd: options.cwd ?? REPO,
    env: options.env ?? process.env,
    input: options.input,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    timeout: options.timeoutMs ?? 10 * MINUTE,
    killSignal: "SIGKILL",
  });
  const out = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  NodeFS.writeSync(logFd, out);
  if (result.error) NodeFS.writeSync(logFd, `${String(result.error)}\n`);
  const status = result.status ?? 1;
  if (status !== 0 && !options.allowFail) {
    const why = result.error ? String(result.error) : `exited ${String(status)}`;
    throw new StepFailed(step, `${command} ${args.join(" ")}: ${why}`, out);
  }
  return { status, stdout: (result.stdout ?? "").trim() };
}

const git = (step: string, ...args: string[]) => run(step, "git", args).stdout;

function logTail(lines: number): string {
  NodeFS.fsyncSync(logFd);
  return NodeFS.readFileSync(logPath, "utf8").split("\n").slice(-lines).join("\n");
}

/** The log's size now, to read back later what a step printed. */
function logMark(): number {
  NodeFS.fsyncSync(logFd);
  return NodeFS.fstatSync(logFd).size;
}

function logSince(mark: number): string {
  NodeFS.fsyncSync(logFd);
  return NodeFS.readFileSync(logPath).subarray(mark).toString("utf8");
}

function readState(): State {
  try {
    return JSON.parse(NodeFS.readFileSync(STATE_FILE, "utf8")) as State;
  } catch {
    return {};
  }
}

function writeState(state: State) {
  NodeFS.writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);
}

function fetchRefs(): Refs {
  git("fetch", "fetch", "--quiet", "origin", "main");
  git("fetch", "fetch", "--quiet", "upstream", "main");
  return {
    originMain: git("fetch", "rev-parse", "origin/main"),
    upstreamMain: git("fetch", "rev-parse", "upstream/main"),
  };
}

function clearStaleIndexLock() {
  const lockPath = NodePath.join(git("checkout", "rev-parse", "--absolute-git-dir"), "index.lock");
  const stat = NodeFS.statSync(lockPath, { throwIfNoEntry: false });
  if (!stat) return;
  const decision = decideStaleLock(Date.now() - stat.mtimeMs, gitRunningInRepo());
  if (decision.action === "remove") {
    NodeFS.unlinkSync(lockPath);
    say(
      `removed stale ${lockPath} (${decision.ageMinutes} minutes old, no git process in the repo)`,
    );
    return;
  }
  throw new StepFailed("checkout", `${lockPath} exists: ${decision.reason}`);
}

function gitRunningInRepo(): boolean {
  // Treat any live Git process as a possible holder, including other worktrees
  // and processes whose cwd or inherited GIT_DIR cannot be inspected reliably.
  const result = run("checkout", "ps", ["-axo", "comm="]);
  return result.stdout
    .split("\n")
    .some((line) => /^git(?:-|$)/.test(NodePath.basename(line.trim())));
}

/** Leaves production at origin/main and returns that commit, or throws without touching it. */
function prepareCheckout(originMain: string): string {
  clearStaleIndexLock();
  if (git("checkout", "status", "--porcelain", "--untracked-files=all").length > 0) {
    throw new StepFailed("checkout", `${REPO} has uncommitted changes`);
  }
  if (git("checkout", "rev-parse", "--abbrev-ref", "HEAD") !== "production") {
    throw new StepFailed("checkout", `${REPO} is not on the production branch`);
  }
  const head = git("checkout", "rev-parse", "HEAD");
  if (head !== originMain) {
    const behind = run("checkout", "git", ["merge-base", "--is-ancestor", "HEAD", "origin/main"], {
      allowFail: true,
    });
    if (behind.status !== 0) {
      throw new StepFailed("checkout", "local production has commits origin/main does not");
    }
    git("checkout", "merge", "--ff-only", "--quiet", "origin/main");
  }
  return originMain;
}

function mergeUpstream(): boolean {
  const merged = run("merge", "git", ["merge-base", "--is-ancestor", "upstream/main", "HEAD"], {
    allowFail: true,
  });
  if (merged.status === 0) return false;
  const result = run("merge", "git", ["merge", "--no-edit", "upstream/main"], { allowFail: true });
  if (result.status !== 0) {
    const conflicts = git("merge", "diff", "--name-only", "--diff-filter=U", "-z")
      .split("\0")
      .filter(Boolean);
    if (conflicts.length === 0)
      throw new StepFailed("merge", "git merge failed without unmerged paths; see log");
    resolveConflicts(conflicts);
  }
  return true;
}

/**
 * Why the resolver's run is not a clean resolution, if it is not: the message
 * for the log and a cause that stays the same while the failure recurs, such
 * as hcn's failure class rather than its message.
 */
export function resolverFailure(
  output: string,
): { readonly message: string; readonly cause: string } | undefined {
  let clean = false;
  let accepted = false;
  let failed: { readonly message: string; readonly cause: string } | undefined;
  let stopped: { readonly message: string; readonly cause: string } | undefined;
  for (const line of output.split("\n").filter(Boolean)) {
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      return { message: "invalid hcn JSON output", cause: "invalid-output" };
    }
    if (typeof event !== "object" || event === null || !("kind" in event))
      return { message: "invalid hcn event", cause: "invalid-output" };
    // hcn's final verdict on done outranks an earlier failure event: a
    // watchdog timeout can follow a cancellation error.
    const verdict =
      event.kind === "failure"
        ? event
        : event.kind === "done" && "failure" in event
          ? event.failure
          : undefined;
    if (typeof verdict === "object" && verdict !== null) {
      const detail =
        "message" in verdict && typeof verdict.message === "string"
          ? verdict.message
          : "see hcn log";
      const failureClass =
        "class" in verdict && typeof verdict.class === "string" ? verdict.class : "unclassified";
      if (failed === undefined || event.kind === "done")
        failed = { message: `resolver failed: ${detail}`, cause: `hcn-${failureClass}` };
    }
    if (event.kind === "question")
      stopped ??= { message: "resolver requested input", cause: "question" };
    if (
      event.kind === "message" &&
      "role" in event &&
      event.role === "assistant" &&
      "text" in event &&
      typeof event.text === "string"
    ) {
      if (/^RESOLVER-DECLINED:/m.test(event.text))
        stopped ??= { message: event.text, cause: "declined" };
      if (/^RESOLVER-RESOLVED:/m.test(event.text)) accepted = true;
    }
    if (event.kind === "done")
      clean =
        "cause" in event && event.cause === "clean" && "exitCode" in event && event.exitCode === 0;
  }
  if (failed) return failed;
  if (stopped) return stopped;
  return clean && accepted
    ? undefined
    : {
        message: "resolver did not attest a clean resolution preserving fork behavior",
        cause: "unattested",
      };
}

/** Runs the unattended resolver on a prompt and throws unless it attests a clean result. */
function runResolver(step: string, prompt: string, timeoutSeconds: number) {
  const result = run(step, "hcn", resolverArgs(timeoutSeconds), {
    input: prompt,
    allowFail: true,
    timeoutMs: (timeoutSeconds + 30) * 1000,
    env: {
      ...process.env,
      T3_HCN_EXCEPTION_REASON:
        "Nightly fork-sync requires the hcn conflict resolver and its strict write access preset",
    },
  });
  const failure = resolverFailure(result.stdout);
  // A nonzero exit that left no hcn verdict is named by its exit status.
  if (failure && (result.status === 0 || failure.cause !== "unattested"))
    throw new StepFailed(step, failure.message, undefined, failure.cause);
  if (result.status !== 0)
    throw new StepFailed(
      step,
      `hcn exited ${result.status}; see log for timeout or failure`,
      undefined,
      `hcn-exit-${result.status}`,
    );
}

/**
 * Installs dependencies for a fully staged tree, so the typecheck and build
 * that follow the commit run against node_modules matching it. The install
 * must leave the index, the tracked files and the untracked set exactly as
 * they are.
 */
function installForStagedTree(step: string) {
  const index = git(step, "write-tree");
  vp(step, "i");
  if (
    git(step, "write-tree") !== index ||
    git(step, "diff", "--name-only") ||
    git(step, "ls-files", "--others", "--exclude-standard")
  )
    throw new StepFailed(step, "dependency install changed the staged tree");
}

function resolveConflicts(conflicts: string[]) {
  const attempt = `Resolver: hcn claude, claude-opus-5-5, high effort, repo write access, ${RESOLVER_TIMEOUT_SECONDS}-second limit; ${conflicts.length} conflicted files.`;
  try {
    if (conflictsTooBreaking(conflicts.length)) {
      throw new StepFailed(
        "merge",
        `too breaking: ${conflicts.length} conflicted files exceeds ${MAX_CONFLICT_FILES}; resolver not launched`,
      );
    }
    const before = git("merge", "rev-parse", "HEAD");
    const upstream = git("merge", "rev-parse", "upstream/main");
    const prompt = buildResolverPrompt({
      repo: REPO,
      originMain: before,
      upstreamMain: upstream,
      conflictFiles: conflicts,
      forkCommits: git("merge", "log", "--format=%H %s%n%b", "upstream/main..HEAD").split("\n"),
    });
    say(attempt);
    runResolver("merge", prompt, RESOLVER_TIMEOUT_SECONDS);
    if (
      git("merge", "rev-parse", "HEAD") !== before ||
      git("merge", "rev-parse", "MERGE_HEAD") !== upstream
    ) {
      throw new StepFailed("merge", "resolver changed HEAD or merge parent");
    }
    if (git("merge", "diff", "--name-only", "--diff-filter=U"))
      throw new StepFailed("merge", "resolver left unmerged paths");
    git("merge", "add", "--all");
    const files = git("merge", "ls-files", "-z").split("\0").filter(Boolean);
    for (const file of files) {
      const path = NodePath.join(REPO, file);
      if (
        NodeFS.lstatSync(path, { throwIfNoEntry: false })?.isFile() &&
        hasConflictMarkers(NodeFS.readFileSync(path, "utf8"))
      ) {
        throw new StepFailed("merge", `resolver left conflict markers in ${file}`);
      }
    }
    installForStagedTree("merge");
    // The job's own gates are typecheck and build, and they run next with one
    // repair each. The pre-commit hook is upstream's to change on any night
    // (on 2026-12-05 it failed on upstream's own knip finding), and a finding
    // in upstream's code is not one a merge resolution can fix.
    git("merge", "-c", "core.editor=true", "commit", "--no-edit", "--no-verify");
    if (git("merge", "status", "--porcelain", "--untracked-files=all"))
      throw new StepFailed("merge", "resolver merge left a dirty working tree");
    say("resolver merge committed cleanly; typecheck and build run next");
  } catch (error) {
    throw new StepFailed(
      "merge",
      `${attempt}\nNot enough to continue: ${String(error)}\nConflict files:\n${conflicts.join("\n")}`,
      undefined,
      error instanceof StepFailed ? error.resolverCause : undefined,
    );
  }
}

/** The command each repairable step runs, as the repair prompt names it. */
const REPAIR_COMMANDS: Record<string, string> = {
  typecheck: "node_modules/.bin/vp run typecheck",
  build: "node scripts/build-desktop-artifact.ts --platform mac --target zip --arch arm64",
};

/**
 * Has the resolver fix a check that failed after tonight's merge, and commits
 * its change on top of the merge commit. The caller runs the checks again on
 * the new commit, so a repair that does not fix the step still stops the job.
 */
function repairCheck(step: string, failure: string, refs: Refs) {
  const attempt = `Repair: hcn claude, claude-opus-5-5, high effort, repo write access, ${REPAIR_TIMEOUT_SECONDS}-second limit; the ${step} step failed after the merge.`;
  try {
    // Anything already changed in the tree would be committed as part of the
    // repair, such as manifests a killed build left rewritten.
    const dirty = git(step, "status", "--porcelain", "--untracked-files=all");
    if (dirty) throw new StepFailed(step, `the tree was not clean before the repair:\n${dirty}`);
    const before = git(step, "rev-parse", "HEAD");
    const prompt = buildRepairPrompt({
      repo: REPO,
      step,
      command: REPAIR_COMMANDS[step] ?? step,
      mergeCommit: before,
      originMain: refs.originMain,
      upstreamMain: refs.upstreamMain,
      forkCommits: git(
        step,
        "log",
        "--format=%H %s%n%b",
        `${refs.upstreamMain}..${refs.originMain}`,
      ).split("\n"),
      failure,
    });
    say(attempt);
    runResolver(step, prompt, REPAIR_TIMEOUT_SECONDS);
    if (git(step, "rev-parse", "HEAD") !== before)
      throw new StepFailed(step, "resolver changed HEAD");
    if (git(step, "rev-parse", "--abbrev-ref", "HEAD") !== "production")
      throw new StepFailed(step, "resolver left the production branch");
    git(step, "add", "--all");
    const staged = stagedChanges(REPO);
    const { files } = staged;
    const rejection = repairRejection(staged);
    if (rejection) throw new StepFailed(step, rejection);
    installForStagedTree(step);
    git(
      step,
      "commit",
      "--quiet",
      "--no-verify",
      "-m",
      `fix: repair the ${step} step after merging upstream/main`,
      "-m",
      `The nightly fork sync merged upstream/main (${refs.upstreamMain}) as ${before}, and the ${step} step failed on the merged tree. The unattended resolver made this change so the step passes.`,
    );
    if (git(step, "status", "--porcelain", "--untracked-files=all"))
      throw new StepFailed(step, "the repair commit left a dirty working tree");
    say(
      `repair committed as ${git(step, "rev-parse", "HEAD")}: ${files.length} file${files.length === 1 ? "" : "s"} changed`,
    );
  } catch (error) {
    throw new StepFailed(
      step,
      `${attempt}\nNot enough to continue: ${String(error)}\n\nWhat the ${step} step printed:\n${failure}`,
      undefined,
      error instanceof StepFailed ? error.resolverCause : undefined,
    );
  }
}

function buildEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  // The build script spawns `vp` by name, so the checkout's own binaries come first.
  env.PATH = [NodePath.join(REPO, "node_modules/.bin"), env.PATH]
    .filter(Boolean)
    .join(NodePath.delimiter);
  // Either variable bakes an update feed into the app, and the updater would
  // then replace this build with an official release.
  delete env.GITHUB_REPOSITORY;
  delete env.T3CODE_DESKTOP_UPDATE_REPOSITORY;
  delete env.T3CODE_DESKTOP_SIGNED;
  return env;
}

function vp(step: string, ...args: string[]) {
  const bin = NodePath.join(REPO, "node_modules/.bin/vp");
  if (!NodeFS.existsSync(bin)) {
    run(step, "pnpm", ["install", "--frozen-lockfile"], {
      env: buildEnv(),
      timeoutMs: 20 * MINUTE,
    });
  }
  run(step, bin, args, { env: buildEnv(), timeoutMs: 30 * MINUTE });
}

function findApp(dir: string): string | undefined {
  for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
    const full = NodePath.join(dir, entry.name);
    if (entry.isDirectory() && entry.name === APP_NAME) return full;
    if (entry.isDirectory() && !entry.name.endsWith(".app")) {
      const found = findApp(full);
      if (found) return found;
    }
  }
  return undefined;
}

async function buildSigned(commit: string): Promise<string> {
  const buildDir = NodePath.join(STATE_DIR, "builds", commit);
  const zipPath = NodePath.join(buildDir, `${commit}.zip`);
  if (NodeFS.existsSync(zipPath)) return zipPath;
  NodeFS.rmSync(buildDir, { recursive: true, force: true });
  const outDir = NodePath.join(buildDir, "out");
  NodeFS.mkdirSync(outDir, { recursive: true });

  say("installing dependencies");
  vp("deps", "i");
  say("typechecking");
  vp("typecheck", "run", "typecheck");
  say("building the desktop app");
  run(
    "build",
    "node",
    [
      "scripts/build-desktop-artifact.ts",
      "--platform",
      "mac",
      "--target",
      "zip",
      "--arch",
      "arm64",
      "--output-dir",
      outDir,
    ],
    { env: buildEnv(), timeoutMs: 45 * MINUTE },
  );

  let app = findApp(outDir);
  if (!app) {
    const zip = NodeFS.readdirSync(outDir).find((name) => name.endsWith("-arm64.zip"));
    if (!zip) throw new StepFailed("build", `no ${APP_NAME} or zip in ${outDir}`);
    const unpacked = NodePath.join(buildDir, "unpacked");
    run("build", "ditto", ["-x", "-k", NodePath.join(outDir, zip), unpacked]);
    app = findApp(unpacked);
    if (!app) throw new StepFailed("build", `${zip} holds no ${APP_NAME}`);
  }

  say("signing with the Developer ID");
  const entitlements = NodePath.join(buildDir, "entitlements.plist");
  NodeFS.writeFileSync(entitlements, ENTITLEMENTS);
  const signDir = NodeFS.readdirSync(NodePath.join(REPO, "node_modules/.pnpm")).find((name) =>
    name.startsWith("@electron+osx-sign@2."),
  );
  if (!signDir) throw new StepFailed("sign", "@electron/osx-sign 2.x is not installed");
  const osxSign = (await import(
    NodePath.join(
      REPO,
      "node_modules/.pnpm",
      signDir,
      "node_modules/@electron/osx-sign/dist/index.js",
    )
  )) as { sign: (options: Record<string, unknown>) => Promise<void> };
  try {
    await osxSign.sign({
      app,
      identity: IDENTITY,
      platform: "darwin",
      preAutoEntitlements: false,
      batchCodesignCalls: true,
      optionsForFile: () => ({ hardenedRuntime: true, entitlements }),
    });
  } catch (error) {
    throw new StepFailed("sign", String(error));
  }
  run("sign", "codesign", ["--verify", "--deep", "--strict", app], { timeoutMs: 20 * MINUTE });
  const details = NodeChildProcess.spawnSync("codesign", ["-dvv", app], {
    encoding: "utf8",
  }).stderr;
  if (!details.includes(`Authority=${IDENTITY}`)) {
    throw new StepFailed("sign", `${APP_NAME} is not signed by ${IDENTITY}`);
  }
  run("sign", "ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", app, zipPath]);
  NodeFS.rmSync(outDir, { recursive: true, force: true });
  NodeFS.rmSync(NodePath.join(buildDir, "unpacked"), { recursive: true, force: true });
  pruneBuilds(commit);
  return zipPath;
}

function pruneBuilds(keep: string) {
  const builds = NodePath.join(STATE_DIR, "builds");
  for (const entry of NodeFS.readdirSync(builds)) {
    if (entry !== keep)
      NodeFS.rmSync(NodePath.join(builds, entry), { recursive: true, force: true });
  }
}

// Runs on the target Mac. Matches processes by the literal bundle path: the
// parentheses in the app name are special in a regex.
const INSTALL_SCRIPT = String.raw`
set -u
commit="$1"; zip="$2"; identity="$3"
app="/Applications/T3 Code (Beta).app"
root="$HOME/.local/share/t3-updates"
staged="$root/$commit/staged"
previous="$root/previous"
marker="$root/installed-commit"
# Pro ran the app from the production worktree before installs moved to /Applications.
legacy="$HOME/.local/share/worktrees/t3code/production/release/mac-arm64/T3 Code (Beta).app"
# Processes whose executable lies inside the bundle, matched from the start of the path.
bundle_pids() { ps -axo pid=,comm= | awk -v p="$1/Contents/" '{ pid = $1; sub(/^ *[0-9]+ /, ""); if (index($0, p) == 1) print pid }'; }
running_at() { [ -n "$(bundle_pids "$1")" ]; }
running() { running_at "$app" || running_at "$legacy"; }
# The app's window process runs the executable bare; helpers and servers run it with a script or flags.
gui_running_at() { ps -axo args= | awk -v e="$1/Contents/MacOS/T3 Code (Beta)" '$0 == e || index($0, e " -psn_") == 1 { found = 1 } END { exit !found }'; }

if [ "$(cat "$marker" 2>/dev/null)" = "$commit" ]; then echo "INSTALL_RESULT already"; exit 0; fi
rm -rf "$staged"; mkdir -p "$staged" "$previous"
ditto -x -k "$zip" "$staged" || { echo "INSTALL_RESULT unpack-failed"; exit 1; }
new="$staged/T3 Code (Beta).app"
codesign --verify --deep --strict "$new" || { echo "INSTALL_RESULT signature-invalid"; exit 1; }
codesign -dvv "$new" 2>&1 | grep -F -- "Authority=$identity" >/dev/null || { echo "INSTALL_RESULT wrong-signer"; exit 1; }

# Any failure after the quit reopens what was running, so a failed install never leaves T3 closed.
reopen_old() {
  if [ "$was_running" = 1 ] && [ -e "$app" ]; then open "$app"
  elif [ "$legacy_was_running" = 1 ]; then open "$legacy"; fi
}

was_running=0
legacy_was_running=0
if gui_running_at "$app"; then was_running=1; fi
if gui_running_at "$legacy"; then legacy_was_running=1; fi
if running; then
  # Telling an app that is not running to quit would launch it first.
  for path in "$app" "$legacy"; do
    if gui_running_at "$path"; then
      osascript -e "tell application (POSIX file \"$path\" as text) to quit" >/dev/null 2>&1
    fi
  done
  for _ in $(seq 1 30); do gui_running_at "$app" || gui_running_at "$legacy" || break; sleep 1; done
  # Helpers (device tools, the resource monitor) and orphaned servers outlive the app's quit.
  for signal in TERM KILL; do
    for path in "$app" "$legacy"; do
      for pid in $(bundle_pids "$path"); do kill -"$signal" "$pid" 2>/dev/null; done
    done
    for _ in $(seq 1 10); do running || break; sleep 1; done
    running || break
  done
  if running; then reopen_old; echo "INSTALL_RESULT old-app-still-running"; exit 1; fi
fi

# Puts the old app back, then reopens whichever app was running before.
restore() {
  if [ -e "$previous/T3 Code (Beta).app" ]; then
    mv "$previous/T3 Code (Beta).app" "$app" || return 1
  fi
  reopen_old
  rm -rf "$staged"
}

rm -rf "$previous/T3 Code (Beta).app"
if [ -e "$app" ]; then mv "$app" "$previous/" || { reopen_old; echo "INSTALL_RESULT move-old-failed"; exit 1; }; fi
mv "$new" "$app" || { restore; echo "INSTALL_RESULT move-new-failed"; exit 1; }
open "$app"
for _ in $(seq 1 60); do gui_running_at "$app" && break; sleep 1; done
sleep 15
if ! gui_running_at "$app"; then
  rm -rf "$root/$commit/failed.app"; mv "$app" "$root/$commit/failed.app"
  if restore; then echo "INSTALL_RESULT new-app-did-not-start-rolled-back"; else echo "INSTALL_RESULT new-app-did-not-start-restore-failed"; fi
  exit 1
fi
echo "$commit" > "$marker"
rm -rf "$root/$commit"
echo "INSTALL_RESULT installed"
`;

function installOn(machine: string, commit: string, zipPath: string): string {
  const local = machine === LOCAL_MACHINE;
  let zip = zipPath;
  if (!local) {
    const reach = run(
      "install",
      "ssh",
      [...SSH_OPTIONS, machine, "mkdir -p ~/.local/share/t3-updates"],
      {
        allowFail: true,
      },
    );
    if (reach.status !== 0) return "unreachable";
    zip = `.local/share/t3-updates/${commit}.zip`;
    const copied = run("install", "scp", ["-q", ...SSH_OPTIONS, zipPath, `${machine}:${zip}`], {
      allowFail: true,
      timeoutMs: 20 * MINUTE,
    });
    if (copied.status !== 0) return "copy-failed";
    zip = `$HOME/${zip}`;
  }
  const args = ["-s", "--", commit, zip, IDENTITY];
  const result = local
    ? run("install", "bash", args, { input: INSTALL_SCRIPT, allowFail: true })
    : run(
        "install",
        "ssh",
        [...SSH_OPTIONS, machine, `bash -s -- ${commit} "${zip}" '${IDENTITY}'`],
        { input: INSTALL_SCRIPT, allowFail: true },
      );
  const marker = result.stdout.split("\n").find((line) => line.startsWith("INSTALL_RESULT "));
  if (!local)
    run("install", "ssh", [...SSH_OPTIONS, machine, `rm -f "${zip}"`], { allowFail: true });
  return marker
    ? marker.slice("INSTALL_RESULT ".length)
    : `no-result (exit ${String(result.status)})`;
}

/**
 * The arguments for graybox's handoff wrapper, which supplies the `handoff`
 * subcommand itself. `--key` is the failure's own key, so graybox counts a
 * handoff as covered only by an open one about the same failure (V3 ADR 0100
 * rule 7), never by another failure that shares its title.
 */
export function handoffArgs(input: {
  readonly project: string;
  readonly step: string;
  readonly key: string;
  readonly contains: string | undefined;
}): string[] {
  return [
    "--project",
    input.project,
    "--title",
    `Fork sync stopped: ${input.step}`,
    "--key",
    input.key,
    ...(input.contains === undefined
      ? []
      : ["--push", "origin/main", "--contains", input.contains]),
  ];
}

/**
 * What graybox's handoff exit code means for this job: 0 recorded it; 3 found
 * an open handoff with the same key, which already holds it; anything else
 * recorded nothing, so the next night tries again.
 */
export function handoffTaken(status: number | null): "recorded" | "covered" | "failed" {
  if (status === 0) return "recorded";
  if (status === 3) return "covered";
  return "failed";
}

function handoff(step: string, reason: string, key: string, refs: Refs) {
  const state = readState();
  const now = new Date();
  const date = now.toISOString().slice(0, 10);
  const failureNights =
    state.failureKey === key
      ? (state.failureNights ?? 1) + (state.lastFailureDate === date ? 0 : 1)
      : 1;
  const nextState = { ...state, failureKey: key, failureNights, lastFailureDate: date };
  if (!DRY_RUN) writeState(nextState);
  const decision = decideRehandoff({
    sameKey: state.lastHandoffKey === key,
    lastHandoffAtMs:
      state.lastHandoffAt === undefined ? undefined : Date.parse(state.lastHandoffAt),
    nowMs: now.getTime(),
    renotifyDays: parseRenotifyDays(process.env.FORK_SYNC_RENOTIFY_DAYS),
  });
  if (!decision.handoff) {
    say(
      `same failure as the last handoff (${key}); repeated ${failureNights} nights, within re-notification window`,
    );
    return;
  }
  const push = PUSH_STEPS.has(step) && refs.upstreamMain !== "unknown";
  const what =
    step === "install"
      ? "The nightly fork sync built and pushed production, but installing it failed on some machines. Machines that report installed or already are fine; a failed machine was rolled back where it could be."
      : `The nightly fork sync stopped at the ${step} step. It pushed nothing and changed no machine.`;
  const todo =
    step === "install"
      ? "Find out why the install failed on each failed machine from its INSTALL_RESULT in the log, and fix the cause. The next nightly run retries every machine that is not on the new commit."
      : push
        ? `Merge upstream/main (${refs.upstreamMain}) into origin/main (${refs.originMain}) in the Ticket's worktree and resolve every conflict, keeping each fork commit's behavior; upstream wins only where the fork has no intent of its own. upstream/main is the main branch of github.com/pingdotgg/t3code, the repository dungle-scrubs/t3code is a fork of. The project's own check installs the dependencies and typechecks the whole repository, so the Ticket's checks need only cover the merge: the candidate contains upstream/main and descends from origin/main. Commit the result there. Do not push, build or install the app, and do not touch the checkout below: graybox pushes the verified candidate to origin/main, and the next nightly run builds and installs it.`
        : "Find out what stopped the sync from the log and fix the cause. If it is in the fork's code, specify the fix as a commit on origin/main; otherwise say what the Owner must do.";
  // graybox refuses a request over 20,000 characters; the log tail below takes up to 8,000.
  const message = `${what}

This failure has repeated on ${failureNights} nightly runs (counted since this job began tracking it).

${reason.length > 6_000 ? `${reason.slice(0, 6_000)}\n[cut; the full reason is in the log]` : reason}

Checkout: ${REPO} (branch production, tracks origin/main on dungle-scrubs/t3code).
origin/main: ${refs.originMain}
upstream/main: ${refs.upstreamMain}
Full log: ${logPath}

${todo}

Last log lines:
\`\`\`
${logTail(60).slice(-8_000)}
\`\`\``;
  if (DRY_RUN) {
    say(`dry run: would hand off to graybox${push ? " with a push target" : ""}:\n${message}`);
    return;
  }
  const result = run(
    "handoff",
    GRAYBOX,
    handoffArgs({
      project: REPO,
      step,
      key,
      contains: push ? refs.upstreamMain : undefined,
    }),
    { input: message, allowFail: true, timeoutMs: MINUTE },
  );
  const taken = handoffTaken(result.status);
  if (taken === "recorded") {
    say(`handed off to graybox: ${result.stdout}`);
    writeState({ ...nextState, lastHandoffKey: key, lastHandoffAt: now.toISOString() });
  } else if (taken === "covered") {
    // graybox's handoff of this same failure (key ${key}) is still open: its
    // work speaks in the Owner's DM until it ships or stops.
    say(`graybox's handoff of this failure (${key}) is still open; not sent again`);
    writeState({ ...nextState, lastHandoffKey: key, lastHandoffAt: now.toISOString() });
  } else {
    // The key stays unset, so the next night hands off again.
    say(
      `could not hand off to graybox (exit ${String(result.status)}); its output is in the log above`,
    );
  }
}

async function main(): Promise<Outcome> {
  say(`fork sync ${runId} in ${REPO}${DRY_RUN ? " (dry run)" : ""}`);
  let refs: Refs = { originMain: "unknown", upstreamMain: "unknown" };
  let commitBefore: string | undefined;
  try {
    refs = fetchRefs();
    commitBefore = prepareCheckout(refs.originMain);
    const merged = mergeUpstream();
    let commit = git("merge", "rev-parse", "HEAD");
    say(
      merged
        ? `merged upstream/main into production as ${commit}`
        : `production ${commit} already has upstream/main`,
    );
    if (SKIP_INSTALL && !merged) return { kind: "up-to-date" };

    // A typecheck or build that fails after tonight's merge gets one repair
    // per step; the loop then checks and builds the repaired commit from the
    // start, so nothing unverified is ever pushed or installed.
    const repaired = new Set<string>();
    let zipPath: string;
    for (;;) {
      const mark = logMark();
      try {
        zipPath = await buildSigned(commit);
        // The app is built; anything the build rewrote in the checkout would
        // make tomorrow's run refuse it.
        const restored = restoreTracked(REPO);
        if (restored.length > 0) say(`restored files the build rewrote: ${restored.join(", ")}`);
        break;
      } catch (error) {
        if (!(error instanceof StepFailed)) throw error;
        const decision = decideRepair({ step: error.step, merged, repaired });
        if (!decision.repair) {
          if (repaired.size > 0) say(`not repairing again: ${decision.reason}`);
          throw error;
        }
        say(`${error.step} failed after the merge: ${error.message}`);
        repaired.add(error.step);
        repairCheck(error.step, checkFailureExcerpt(error.output ?? logSince(mark)), refs);
        commit = git(error.step, "rev-parse", "HEAD");
      }
    }
    say(`signed build ${zipPath}`);

    if (merged) {
      if (DRY_RUN) {
        say("dry run: not pushing; resetting production to origin/main");
        git("checkout", "reset", "--hard", "--quiet", commitBefore);
      } else {
        git("push", "push", "--quiet", "origin", "production:main");
        say("pushed production to origin/main");
      }
    }
    if (SKIP_INSTALL || DRY_RUN) return { kind: "installed", commit, results: {} };

    const results: Record<string, string> = {};
    for (const machine of MACHINES) {
      say(`installing on ${machine}`);
      results[machine] = installOn(machine, commit, zipPath);
      say(`${machine}: ${results[machine]}`);
      // One failed machine stops the rest, so a broken installer takes down at most one Mac.
      if (!["installed", "already", "unreachable"].includes(results[machine] ?? "")) break;
    }
    const failed = Object.entries(results).filter(
      ([, result]) => !["installed", "already", "unreachable"].includes(result),
    );
    if (failed.length > 0) {
      handoff(
        "install",
        `Installing ${commit} failed: ${JSON.stringify(results)}`,
        `install:${commit}:${failed.map(([machine]) => machine).join(",")}`,
        { ...refs, originMain: commit },
      );
      return { kind: "handoff", reason: "install" };
    }
    return { kind: "installed", commit, results };
  } catch (error) {
    const step = error instanceof StepFailed ? error.step : "internal";
    let reason =
      error instanceof StepFailed
        ? error.message
        : String(error instanceof Error ? (error.stack ?? error) : error);
    say(`${step} failed: ${reason}`);
    if (commitBefore !== undefined) {
      // Never leave production off origin/main: every later night would stop at the checkout.
      // Whatever a resolver left half done would block the branch switch.
      for (const operation of ["merge", "cherry-pick", "revert", "rebase", "am"])
        run("cleanup", "git", [operation, "--abort"], { allowFail: true });
      const head = run("cleanup", "git", ["rev-parse", "HEAD"], { allowFail: true }).stdout;
      // A resolver may have left the branch; the reset below must move
      // production and nothing else.
      const onProduction =
        run(
          "cleanup",
          "git",
          ["checkout", "--force", "--no-guess", "--quiet", "production", "--"],
          {
            allowFail: true,
          },
        ).status === 0;
      if (head !== commitBefore) {
        const branch = `fork-sync/failed-${runId}`;
        const saved = run("cleanup", "git", ["branch", "--force", branch, head], {
          allowFail: true,
        });
        if (saved.status === 0)
          reason += `\n\nThe merged state that failed is on local branch ${branch}.`;
      }
      if (!onProduction) {
        reason += "\n\nReturning to the production branch failed, so production was not reset.";
      } else {
        const reset = run("cleanup", "git", ["reset", "--hard", "--quiet", commitBefore], {
          allowFail: true,
        });
        if (reset.status !== 0) {
          reason += "\n\nResetting production to origin/main failed too.";
        } else {
          // The production checkout belongs to this job: prepareCheckout
          // refuses to run on any change, so it holds only git content and
          // build output. Files a resolver left behind would stop every later
          // night at that check, so they go; ignored build output stays.
          try {
            const removed = removeUntracked(REPO);
            if (removed.length > 0) say(`removed untracked paths: ${removed.join(", ")}`);
          } catch (error) {
            reason += `\n\nRemoving untracked files failed too: ${String(error)}`;
          }
        }
      }
    }
    handoff(
      step,
      reason,
      handoffKey(
        step,
        refs.originMain,
        error instanceof StepFailed ? error.resolverCause : undefined,
      ),
      refs,
    );
    return { kind: "handoff", reason: step };
  }
}

if (import.meta.main) {
  initializeLog();
  if (DRY_RUN) {
    say(
      `dry run: would fetch origin/main and upstream/main, prepare production (checking index.lock), merge upstream/main, and on at most ${MAX_CONFLICT_FILES} conflicts run hcn ${resolverArgs(RESOLVER_TIMEOUT_SECONDS).join(" ")} with the conflict list and fork commit context on stdin; verify conflicts, vp i and the merge commit (no commit hook); then typecheck, build, sign, push and install. A typecheck or build that fails after the merge would run the same resolver once per step with a ${REPAIR_TIMEOUT_SECONDS}-second limit, commit its change and check again. Failures would hand off to graybox, re-notifying after ${parseRenotifyDays(process.env.FORK_SYNC_RENOTIFY_DAYS)} days. No commands executed.`,
    );
  } else {
    const outcome = await main();
    if (outcome.kind !== "handoff") {
      const state = readState();
      delete state.failureKey;
      delete state.failureNights;
      delete state.lastFailureDate;
      writeState(state);
    }
    say(`done: ${JSON.stringify(outcome)} log ${logPath}`);
    process.exitCode = outcome.kind === "handoff" ? 1 : 0;
  }
}
