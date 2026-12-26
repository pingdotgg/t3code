import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  CommandId,
  IsoDateTime,
  type ProjectId,
  type ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import type { ProjectScript } from "@t3tools/contracts/project";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  type DeployStatusInput,
  type DeployStatusResult,
  type ProjectReleasePrefsInput,
  type ProjectReleasePrefsResult,
  type ReleaseJob,
  type ReleaseOutcome,
  type ReleaseRestartResult,
  type ReleaseStartInput,
  type ReleaseTrigger,
  TaskError,
} from "@t3tools/tasks-contracts/v1";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import {
  ProjectStoreV2,
  ThreadManagementService,
  tryReserveWorkspaceUpdate,
} from "../../../../apps/server/src/extensionApi.ts";

const MAX_RELEASES = 24;
const CMD_TIMEOUT_MS = 15 * 60 * 1000;
const LIVE_STEP_THROTTLE_MS = 400;

export function parseLiveBuildStepLine(rawLine: string): string | null {
  const stripped = rawLine
    .replaceAll(/\u001b\[[0-9;]*[A-Za-z]/g, "")
    .replaceAll(/\r/g, "")
    .trim();
  if (!stripped || stripped.length < 4) return null;
  if (/^[-=_*#│┌┐└┘├┤┬┴┼◇▲●•\s]+$/.test(stripped)) return null;
  const cleaned = stripped
    .replace(/^(?:==>|[•▸►›→-]+)\s*/, "")
    .replaceAll(/\s+/g, " ")
    .trim();
  if (!cleaned || cleaned.length < 4) return null;
  if (/^(?:warn|warning|notice|info|debug|deprecated)\b/i.test(cleaned)) return null;
  return cleaned.length > 72 ? `${cleaned.slice(0, 71).trimEnd()}…` : cleaned;
}

interface CommandResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number | null;
}

/** Strips ELECTRON_RUN_AS_NODE so launched macOS apps and scripts open as GUI apps, not Node. */
export function buildReleaseChildEnv(
  cwd?: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  delete env.ELECTRON_RUN_AS_NODE;
  if (cwd) {
    env.PATH = `${NodePath.join(cwd, "node_modules", ".bin")}:/opt/homebrew/bin:/usr/local/bin:${baseEnv.PATH ?? ""}`;
  }
  return env;
}

function runCommand(
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
  timeoutMs = CMD_TIMEOUT_MS,
  onProgressLine?: (line: string) => void,
  extraEnv?: NodeJS.ProcessEnv,
): Promise<CommandResult> {
  return new Promise((resolve) => {
    const child = NodeChildProcess.execFile(
      command,
      args,
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
        env: extraEnv ? { ...buildReleaseChildEnv(cwd), ...extraEnv } : buildReleaseChildEnv(cwd),
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ ok: true, stdout: stdout.trim(), stderr: stderr.trim(), code: 0 });
          return;
        }
        const timedOut = error.killed === true && error.signal === "SIGTERM";
        const exitCode = typeof error.code === "number" ? error.code : 1;
        const rawStderr = (stderr || error.message).trim();
        resolve({
          ok: false,
          stdout: stdout.trim(),
          stderr: timedOut
            ? `Command timed out after ${Math.round(timeoutMs / 1000)}s.${rawStderr ? `\n${rawStderr}` : ""}`
            : rawStderr,
          code: exitCode,
        });
      },
    );

    if (onProgressLine) {
      let lastEmittedMs = 0;
      let lastStep = "";
      const handleChunk = (chunk: Buffer | string) => {
        const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
        const lines = text.split(/\r?\n/);
        for (let i = lines.length - 1; i >= 0; i -= 1) {
          const parsed = parseLiveBuildStepLine(lines[i] ?? "");
          if (!parsed) continue;
          const now = Date.now();
          if (parsed === lastStep || now - lastEmittedMs < LIVE_STEP_THROTTLE_MS) return;
          lastStep = parsed;
          lastEmittedMs = now;
          onProgressLine(parsed);
          return;
        }
      };
      child.stdout?.on("data", handleChunk);
      child.stderr?.on("data", handleChunk);
    }
  });
}

function runShell(
  command: string,
  cwd: string,
  onProgressLine?: (line: string) => void,
): Promise<CommandResult> {
  return runCommand("/bin/bash", ["-lc", command], cwd, CMD_TIMEOUT_MS, onProgressLine);
}

function conciseError(result: CommandResult, fallback: string): string {
  const combined = [result.stderr, result.stdout].filter(Boolean).join("\n").trim();
  if (!combined) return fallback;
  const lines = combined
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  // Effect/Node failures end with long `at ...` stack traces that otherwise crowd out the error line.
  const meaningful = lines.filter((line) => !/^at\s+/.test(line) && line !== "{" && line !== "}");
  const picked = (meaningful.length > 0 ? meaningful : lines).slice(-6).join("\n");
  return picked.length > 900 ? picked.slice(-900) : picked;
}

function slugify(value: string): string {
  const clean = value
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-+|-+$/g, "")
    .slice(0, 28);
  return clean || "app";
}

interface StoredReleaseJobEntry {
  readonly job: ReleaseJob;
  readonly isSelfApp: boolean;
  readonly mergedSha?: string | null | undefined;
}

function sortJobEntries(
  entries: ReadonlyMap<string, StoredReleaseJobEntry>,
): ReadonlyArray<StoredReleaseJobEntry> {
  return [...entries.values()]
    .toSorted((left, right) => {
      if (left.job.status === "running" && right.job.status !== "running") return -1;
      if (right.job.status === "running" && left.job.status !== "running") return 1;
      return right.job.startedAt.localeCompare(left.job.startedAt);
    })
    .slice(0, MAX_RELEASES);
}

const NESTED_DEPLOY_SCRIPTS: ReadonlyArray<{
  readonly filename: string;
  readonly isAppInstall: boolean;
}> = [
  { filename: "install-app.sh", isAppInstall: true },
  { filename: "install.sh", isAppInstall: true },
  { filename: "deploy.sh", isAppInstall: false },
  { filename: "release.sh", isAppInstall: false },
  { filename: "build-app.sh", isAppInstall: true },
];

const IGNORED_NESTED_DIRS = new Set(["node_modules", "scripts", "dist", "build", "target"]);

function resolveNestedDeployScript(
  cwd: string,
): { readonly command: string; readonly isAppInstall: boolean } | null {
  try {
    const subdirs = NodeFS.readdirSync(cwd, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() &&
          !entry.name.startsWith(".") &&
          !IGNORED_NESTED_DIRS.has(entry.name.toLowerCase()),
      )
      .map((entry) => entry.name)
      .toSorted((left, right) => {
        const leftPreferred = /(desktop|mac|app)$/i.test(left) ? 0 : 1;
        const rightPreferred = /(desktop|mac|app)$/i.test(right) ? 0 : 1;
        return leftPreferred - rightPreferred || left.localeCompare(right);
      });

    for (const candidate of NESTED_DEPLOY_SCRIPTS) {
      for (const subdir of subdirs) {
        const fullPath = NodePath.join(cwd, subdir, "scripts", candidate.filename);
        if (NodeFS.existsSync(fullPath)) {
          return {
            command: `./${subdir}/scripts/${candidate.filename}`,
            isAppInstall: candidate.isAppInstall,
          };
        }
      }
    }
    return null;
  } catch {
    return null;
  }
}

/** Picks the best deploy/install/build script for a project workspace. */
export function resolveDeployCommand(options: {
  readonly explicitCommand?: string | null | undefined;
  readonly projectScripts?: ReadonlyArray<ProjectScript> | undefined;
  readonly cwd: string;
}): { readonly command: string; readonly isAppInstall: boolean } | null {
  const explicit = options.explicitCommand?.trim();
  if (explicit) {
    return {
      command: explicit,
      isAppInstall: /update-cue|\.app|install/i.test(explicit),
    };
  }

  const scripts = options.projectScripts ?? [];
  const namedDeploy = scripts.find((script) => /\b(deploy|install|release)\b/i.test(script.name));
  if (namedDeploy) {
    return {
      command: namedDeploy.command,
      isAppInstall: /update-cue|\.app|install/i.test(`${namedDeploy.name} ${namedDeploy.command}`),
    };
  }

  if (NodeFS.existsSync(NodePath.join(options.cwd, "scripts", "update-cue.sh"))) {
    return { command: "./scripts/update-cue.sh --no-sync", isAppInstall: true };
  }
  if (NodeFS.existsSync(NodePath.join(options.cwd, "scripts", "install-app.sh"))) {
    return { command: "./scripts/install-app.sh", isAppInstall: true };
  }
  if (NodeFS.existsSync(NodePath.join(options.cwd, "scripts", "install.sh"))) {
    return { command: "./scripts/install.sh", isAppInstall: true };
  }
  if (NodeFS.existsSync(NodePath.join(options.cwd, "scripts", "deploy.sh"))) {
    return { command: "./scripts/deploy.sh", isAppInstall: false };
  }
  if (NodeFS.existsSync(NodePath.join(options.cwd, "scripts", "release.sh"))) {
    return { command: "./scripts/release.sh", isAppInstall: false };
  }
  if (NodeFS.existsSync(NodePath.join(options.cwd, "scripts", "build-app.sh"))) {
    return { command: "./scripts/build-app.sh", isAppInstall: true };
  }
  if (NodeFS.existsSync(NodePath.join(options.cwd, "scripts", "mac-release.sh"))) {
    return { command: "./scripts/mac-release.sh", isAppInstall: true };
  }

  // Also scan immediate app subfolders (e.g. desktop/scripts/install.sh).
  const nestedScript = resolveNestedDeployScript(options.cwd);
  if (nestedScript) {
    return nestedScript;
  }

  const pkgPath = NodePath.join(options.cwd, "package.json");
  if (NodeFS.existsSync(pkgPath)) {
    try {
      const parsed = JSON.parse(NodeFS.readFileSync(pkgPath, "utf8")) as {
        scripts?: Record<string, string>;
      };
      if (parsed.scripts?.deploy) return { command: "npm run deploy", isAppInstall: false };
    } catch {
      // Ignore invalid package.json.
    }
  }

  const serverPkgPath = NodePath.join(options.cwd, "server", "package.json");
  if (NodeFS.existsSync(serverPkgPath)) {
    try {
      const parsed = JSON.parse(NodeFS.readFileSync(serverPkgPath, "utf8")) as {
        scripts?: Record<string, string>;
      };
      if (parsed.scripts?.deploy) {
        return { command: "npm --prefix server run deploy", isAppInstall: false };
      }
    } catch {
      // Ignore invalid package.json.
    }
  }

  return null;
}

/**
 * A checkout with its dependencies is hundreds of thousands of files. Node's own recursive delete
 * keeps every file thread of the server busy until it ends, so each other file read waits behind it.
 */
async function removeCheckout(dir: string): Promise<void> {
  const removed = await runCommand("rm", ["-rf", "--", NodePath.resolve(dir)], "/");
  if (removed.ok) return;
  // Windows has no rm.
  await NodeFS.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
}

function tmpReleaseBaseDir(): string {
  const home =
    process.env.CUE_HOME ||
    process.env.T3_HOME ||
    process.env.T3CODE_HOME ||
    NodePath.join(NodeOS.homedir(), ".cue");
  return NodePath.join(home, "tmp-releases");
}

const STALE_RELEASE_DIR_MS = 3 * 60 * 60 * 1000;
const RELEASE_TEMP_DIR_PID_RE = /^(?:deploy|merge)-.+-p(\d+)-(\d{13})$/;
const RELEASE_TEMP_DIR_LEGACY_RE = /^(?:deploy|merge)-.+-(\d{13})$/;
const RELEASE_PERSISTENT_WORKSPACE_RE = /^deploy-workspace-.+-[0-9a-f]{12}$/;
const CUE_DEPLOY_INSTALL_FILTER_ARGS = [
  "--filter=@t3tools/monorepo",
  "--filter=@t3tools/desktop...",
  "--filter=t3...",
  "--filter=@t3tools/scripts...",
] as const;
const DEPS_FINGERPRINT_PATH_RE =
  /(?:^|\/)package\.json$|^pnpm-lock\.yaml$|^pnpm-workspace\.yaml$|^\.npmrc$|^\.pnpmfile\.cjs$|^patches\//;

/** Resolves the `.git/worktrees/<name>` directory from a linked worktree's `.git` file. */
function resolveWorktreeGitDir(worktreeDir: string): string | null {
  try {
    const dotGitPath = NodePath.join(worktreeDir, ".git");
    if (!NodeFS.existsSync(dotGitPath) || !NodeFS.statSync(dotGitPath).isFile()) return null;
    const raw = NodeFS.readFileSync(dotGitPath, "utf8");
    const match = /^gitdir:\s*(.+)$/m.exec(raw);
    const rawGitDir = match?.[1]?.trim();
    if (!rawGitDir) return null;
    return NodePath.resolve(worktreeDir, rawGitDir);
  } catch {
    return null;
  }
}

/** Extracts the owning repo's `.git` common dir from a linked worktree folder before deletion. */
function resolveWorktreeRepoCommonDir(worktreeDir: string): string | null {
  const resolvedGitDir = resolveWorktreeGitDir(worktreeDir);
  if (!resolvedGitDir) return null;
  if (NodePath.basename(NodePath.dirname(resolvedGitDir)) !== "worktrees") return null;
  return NodePath.dirname(NodePath.dirname(resolvedGitDir));
}

function readLockDirPid(lockDir: string): number | null {
  try {
    const pid = Number.parseInt(
      NodeFS.readFileSync(NodePath.join(lockDir, "pid"), "utf8").trim(),
      10,
    );
    return Number.isInteger(pid) && pid > 1 ? pid : null;
  } catch {
    return null;
  }
}

function isWorkspaceLockLive(lockDir: string): boolean {
  if (!NodeFS.existsSync(lockDir)) return false;
  const pid = readLockDirPid(lockDir);
  if (pid === null) {
    // Grace window for a lock dir whose creator is mid-way between mkdirSync and writeFileSync.
    try {
      return Date.now() - NodeFS.statSync(lockDir).mtimeMs < 5_000;
    } catch {
      return false;
    }
  }
  return isPidAlive(pid);
}

function tryAcquireWorkspaceLock(lockDir: string): boolean {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      NodeFS.mkdirSync(lockDir);
      NodeFS.writeFileSync(NodePath.join(lockDir, "pid"), `${process.pid}\n`);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") return false;
      if (attempt === 0 && !isWorkspaceLockLive(lockDir)) {
        NodeFS.rmSync(lockDir, { recursive: true, force: true });
        continue;
      }
      return false;
    }
  }
  return false;
}

function releaseWorkspaceLock(lockDir: string): void {
  if (readLockDirPid(lockDir) !== process.pid) return;
  NodeFS.rmSync(lockDir, { recursive: true, force: true });
}

export function persistentDeployWorkspacePaths(
  repoCommonDir: string,
  projectTitle: string,
): {
  readonly dir: string;
  readonly lockDir: string;
  readonly depsHashPath: string;
} {
  const hash = NodeCrypto.createHash("sha256")
    .update(realPathOrSelf(repoCommonDir))
    .digest("hex")
    .slice(0, 12);
  const dir = NodePath.join(
    tmpReleaseBaseDir(),
    `deploy-workspace-${slugify(projectTitle)}-${hash}`,
  );
  return {
    dir,
    lockDir: `${dir}.lock`,
    depsHashPath: `${dir}.deps-hash`,
  };
}

export async function computePnpmDepsFingerprint(
  worktreeDir: string,
  installMode: "vp" | "pnpm",
  filterArgs: ReadonlyArray<string>,
): Promise<string | null> {
  const listed = await runCommand("git", ["ls-files", "-s"], worktreeDir, 15_000);
  if (!listed.ok) return null;
  const relevant = listed.stdout
    .split("\n")
    .filter((line) => {
      const tab = line.indexOf("\t");
      return tab !== -1 && DEPS_FINGERPRINT_PATH_RE.test(line.slice(tab + 1));
    })
    .sort();
  const hash = NodeCrypto.createHash("sha256");
  hash.update(`v1\0${installMode}\0${process.versions.node}\0${filterArgs.join("\0")}\0`);
  for (const line of relevant) {
    hash.update(line);
    hash.update("\n");
  }
  return hash.digest("hex");
}

function writeFileAtomic(filePath: string, contents: string): void {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  NodeFS.writeFileSync(tmpPath, contents);
  NodeFS.renameSync(tmpPath, filePath);
}

function ensureNodeModulesSymlink(sourceNodeModules: string, destNodeModules: string): void {
  let existingStat: NodeFS.Stats | null = null;
  try {
    existingStat = NodeFS.lstatSync(destNodeModules);
  } catch {
    existingStat = null;
  }
  if (existingStat?.isSymbolicLink()) {
    NodeFS.unlinkSync(destNodeModules);
    existingStat = null;
  }
  if (!existingStat) {
    NodeFS.symlinkSync(sourceNodeModules, destNodeModules, "dir");
  }
}

function supportsCueFilteredDeployInstall(
  worktreeDir: string,
  command: string,
  projectTitle: string,
): boolean {
  return (
    isSelfCueApp({ command, projectTitle }) &&
    NodeFS.existsSync(NodePath.join(worktreeDir, "pnpm-workspace.yaml")) &&
    NodeFS.existsSync(NodePath.join(worktreeDir, "apps/desktop/package.json")) &&
    NodeFS.existsSync(NodePath.join(worktreeDir, "apps/server/package.json"))
  );
}

async function resetPersistentWorktree(input: {
  readonly workspaceDir: string;
  readonly repoCommonDir: string;
  readonly targetRef: string;
  readonly cleanExcludes: ReadonlyArray<string>;
}): Promise<boolean> {
  const owner = resolveWorktreeRepoCommonDir(input.workspaceDir);
  if (!owner || realPathOrSelf(owner) !== realPathOrSelf(input.repoCommonDir)) {
    return false;
  }
  const worktreeGitDir = resolveWorktreeGitDir(input.workspaceDir);
  if (worktreeGitDir) {
    for (const lockName of ["index.lock", "HEAD.lock"]) {
      NodeFS.rmSync(NodePath.join(worktreeGitDir, lockName), { force: true });
    }
  }
  await runCommand("git", ["merge", "--abort"], input.workspaceDir, 15_000);
  const reset = await runCommand("git", ["reset", "--hard"], input.workspaceDir, 30_000);
  if (!reset.ok) return false;
  const checkedOut = await runCommand(
    "git",
    ["checkout", "--force", "--detach", input.targetRef],
    input.workspaceDir,
    60_000,
  );
  if (!checkedOut.ok) return false;
  const cleanArgs = ["clean", "-qfdx"];
  for (const exclude of input.cleanExcludes) {
    cleanArgs.push("-e", exclude);
  }
  const cleaned = await runCommand("git", cleanArgs, input.workspaceDir, 60_000);
  return cleaned.ok;
}

// Jobs live in memory, so a server crash or Cue self-restart orphans their temp copies.
// Folders tagged with `-p<pid>-<ms>` are swept immediately once that owning PID is gone
// (never touching a live sibling/dev server's active build); legacy untagged folders wait
// STALE_RELEASE_DIR_MS before sweeping.
export async function sweepStaleReleaseDirs(nowMs: number): Promise<void> {
  const base = tmpReleaseBaseDir();
  let entries: string[];
  try {
    entries = NodeFS.readdirSync(base);
  } catch {
    return;
  }
  const commonGitDirsToPrune = new Set<string>();
  for (const name of entries) {
    if (RELEASE_PERSISTENT_WORKSPACE_RE.test(name)) {
      const fullPath = NodePath.join(base, name);
      const lockDir = `${fullPath}.lock`;
      if (isWorkspaceLockLive(lockDir)) continue;
      const owner = resolveWorktreeRepoCommonDir(fullPath);
      if (owner && NodeFS.existsSync(owner)) continue;
      await NodeFS.promises.rm(fullPath, { recursive: true, force: true }).catch(() => {});
      await NodeFS.promises.rm(`${fullPath}.deps-hash`, { force: true }).catch(() => {});
      await NodeFS.promises.rm(lockDir, { recursive: true, force: true }).catch(() => {});
      continue;
    }
    const pidMatch = RELEASE_TEMP_DIR_PID_RE.exec(name);
    let shouldSweep = false;
    if (pidMatch) {
      const ownerPid = Number.parseInt(pidMatch[1] ?? "", 10);
      const startedMs = Number(pidMatch[2]);
      if (!Number.isFinite(startedMs)) continue;
      if (Number.isInteger(ownerPid) && ownerPid > 1 && isPidAlive(ownerPid)) {
        // Owner process is alive: only reclaim if it's way past the stale ceiling and not us.
        shouldSweep = ownerPid !== process.pid && nowMs - startedMs >= STALE_RELEASE_DIR_MS;
      } else {
        shouldSweep = true;
      }
    } else {
      const legacyMatch = RELEASE_TEMP_DIR_LEGACY_RE.exec(name);
      if (!legacyMatch) continue;
      const startedMs = Number(legacyMatch[1]);
      if (!Number.isFinite(startedMs)) continue;
      shouldSweep = nowMs - startedMs >= STALE_RELEASE_DIR_MS;
    }
    if (!shouldSweep) continue;
    const fullPath = NodePath.join(base, name);
    const commonGitDir = resolveWorktreeRepoCommonDir(fullPath);
    if (commonGitDir) commonGitDirsToPrune.add(commonGitDir);
    await removeCheckout(fullPath);
  }
  for (const gitDir of commonGitDirsToPrune) {
    if (!NodeFS.existsSync(gitDir)) continue;
    await runCommand("git", ["--git-dir", gitDir, "worktree", "prune"], "/", 15_000);
  }
}

interface MergeOutcome {
  readonly baseBranch: string;
  readonly prUrl: string | null;
  readonly alreadyMerged: boolean;
  /** The base commit that now contains the thread's work; deploys build this. */
  readonly mergedSha: string;
  /** The thread's own branch was moved onto `mergedSha`, ready for its next change. */
  readonly refreshed: boolean;
}

function isBranchProtectionOrAuthError(result: CommandResult): boolean {
  const text = `${result.stderr}\n${result.stdout}`.toLowerCase();
  return /protected branch|gh006|pull request|required status|push declined|permission to .* denied|denied to|repository rule|pre-receive hook declined|cannot push to/.test(
    text,
  );
}

function isNonFastForwardError(result: CommandResult): boolean {
  const text = `${result.stderr}\n${result.stdout}`.toLowerCase();
  return /non-fast-forward|fetch first|cannot lock ref/.test(text);
}

async function resolveBaseBranch(cwd: string): Promise<string> {
  const head = await runCommand(
    "git",
    ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
    cwd,
    10_000,
  );
  if (head.ok && head.stdout.startsWith("origin/")) return head.stdout.slice("origin/".length);
  const hasMain = await runCommand("git", ["rev-parse", "--verify", "origin/main"], cwd, 10_000);
  return hasMain.ok ? "main" : "master";
}

/** Returns dirty tracked/staged paths so deploys never silently ship stale commits. */
async function listDirtyTrackedFiles(cwd: string): Promise<ReadonlyArray<string>> {
  const status = await runCommand(
    "git",
    ["--no-optional-locks", "status", "--porcelain", "--untracked-files=no"],
    cwd,
    10_000,
  );
  if (!status.ok || !status.stdout) return [];
  return status.stdout
    .split("\n")
    .map((line) => line.replace(/^\s*[MADRCU?!]{1,2}\s+/, "").trim())
    .filter(Boolean);
}

interface CheckoutState {
  /** `HEAD` when detached; null when unknown or the branch has no commits yet. */
  readonly branch: string | null;
  readonly headSha: string | null;
  readonly dirty: boolean;
}

function parseCheckoutState(porcelainV2: string): CheckoutState {
  const lines = porcelainV2.split("\n");
  const header = (name: string) =>
    lines.find((line) => line.startsWith(`# ${name} `))?.slice(name.length + 3) ?? null;
  const dirty = lines.some((line) => line !== "" && !line.startsWith("# "));
  const headSha = header("branch.oid");
  if (headSha === "(initial)") return { branch: null, headSha: null, dirty };
  const branch = header("branch.head");
  return { branch: branch === "(detached)" ? "HEAD" : branch, headSha, dirty };
}

async function readCheckoutState(cwd: string): Promise<CheckoutState> {
  const status = await runCommand(
    "git",
    [
      "--no-optional-locks",
      "status",
      "--porcelain=v2",
      "--branch",
      "--no-ahead-behind",
      "--untracked-files=no",
    ],
    cwd,
    10_000,
  );
  if (status.ok) return parseCheckoutState(status.stdout);
  // A slow or failed status must not hide which commit is checked out.
  const [branch, head] = await Promise.all([
    runCommand("git", ["rev-parse", "--abbrev-ref", "HEAD"], cwd, 5_000),
    runCommand("git", ["rev-parse", "HEAD"], cwd, 5_000),
  ]);
  return {
    branch: branch.ok && branch.stdout ? branch.stdout : null,
    headSha: head.ok && head.stdout ? head.stdout : null,
    // A list too long to read in full still shows that something changed.
    dirty: parseCheckoutState(status.stdout).dirty,
  };
}

async function removeReleaseWorktree(tmpDir: string, repoCwd: string): Promise<void> {
  const resolvedBase = NodePath.resolve(tmpReleaseBaseDir());
  const resolvedTarget = NodePath.resolve(tmpDir);
  if (resolvedTarget.startsWith(`${resolvedBase}${NodePath.sep}`)) {
    // Direct rm + prune avoids git worktree remove timing out on large node_modules trees.
    await removeCheckout(resolvedTarget);
  } else {
    await runCommand("git", ["worktree", "remove", "--force", tmpDir], repoCwd, 30_000);
  }
  await runCommand("git", ["worktree", "prune"], repoCwd, 15_000);
}

async function isAncestor(cwd: string, ancestor: string, descendant: string): Promise<boolean> {
  return (await runCommand("git", ["merge-base", "--is-ancestor", ancestor, descendant], cwd)).ok;
}

function realPathOrSelf(path: string): string {
  try {
    return NodeFS.realpathSync(path);
  } catch {
    return NodePath.resolve(path);
  }
}

/**
 * Moves the branch checked out in `dir` from `fromSha` to `toSha` without risking anyone's work.
 * Only a fast-forward of a checkout still on `branch` at `fromSha` with no staged or tracked edits
 * is attempted, and git itself aborts rather than overwrite an untracked or ignored file, or a
 * concurrent edit or commit that lands after these checks.
 */
export async function fastForwardCheckout(input: {
  readonly dir: string;
  readonly branch: string;
  readonly fromSha: string;
  readonly toSha: string;
}): Promise<boolean> {
  const { dir, branch, fromSha, toSha } = input;
  const release = tryReserveWorkspaceUpdate(NodePath, realPathOrSelf(dir));
  if (!release) return false;
  try {
    const [symbolic, head, status] = await Promise.all([
      runCommand("git", ["symbolic-ref", "-q", "HEAD"], dir, 10_000),
      runCommand("git", ["rev-parse", "HEAD"], dir, 10_000),
      runCommand(
        "git",
        ["--no-optional-locks", "status", "--porcelain", "--untracked-files=no"],
        dir,
        15_000,
      ),
    ]);
    if (!symbolic.ok || symbolic.stdout !== `refs/heads/${branch}`) return false;
    if (!head.ok || head.stdout !== fromSha || !status.ok || status.stdout !== "") return false;
    const moved = await runCommand(
      "git",
      ["merge", "--ff-only", "--no-overwrite-ignore", "--no-autostash", "--quiet", toSha],
      dir,
      30_000,
    );
    return moved.ok;
  } finally {
    release();
  }
}

// Moves a local branch to `sha` when that is a fast-forward, so the root checkout on the base
// branch stays aligned with origin. A checkout in `busyDir` is left alone.
async function fastForwardLocalBranch(input: {
  readonly cwd: string;
  readonly branch: string;
  readonly sha: string;
  readonly busyDir: string | null;
}): Promise<void> {
  const { cwd, branch, sha, busyDir } = input;
  const ref = `refs/heads/${branch}`;
  const current = await runCommand("git", ["rev-parse", "--verify", ref], cwd, 10_000);
  if (!current.ok || current.stdout === sha) return;
  if (!(await isAncestor(cwd, current.stdout, sha))) return;
  const worktrees = await runCommand("git", ["worktree", "list", "--porcelain"], cwd, 10_000);
  if (!worktrees.ok) return;
  let checkedOutPath: string | null = null;
  let currentWorktreePath: string | null = null;
  for (const line of worktrees.stdout.split("\n")) {
    if (line.startsWith("worktree ")) {
      currentWorktreePath = line.slice("worktree ".length).trim();
    } else if (line === `branch ${ref}` && currentWorktreePath) {
      checkedOutPath = currentWorktreePath;
      break;
    }
  }
  if (!checkedOutPath) {
    // Compare-and-swap: never moves a branch someone else just moved.
    await runCommand("git", ["update-ref", ref, sha, current.stdout], cwd, 10_000);
    return;
  }
  if (busyDir !== null && realPathOrSelf(checkedOutPath) === realPathOrSelf(busyDir)) return;
  await fastForwardCheckout({ dir: checkedOutPath, branch, fromSha: current.stdout, toSha: sha });
}

// After a merge, moves the thread's own branch onto the merged base so its next deploy carries
// only new work. Never while its agent runs: it may rewrite files from what it read earlier.
async function refreshThreadBranch(input: {
  readonly cwd: string;
  readonly baseBranch: string;
  readonly headSha: string;
  readonly mergedSha: string;
  readonly shippedRef: string;
  readonly threadIdle: boolean;
}): Promise<boolean> {
  const { cwd, baseBranch, headSha, mergedSha, shippedRef, threadIdle } = input;
  if (!threadIdle) return false;
  const branch = await runCommand("git", ["symbolic-ref", "-q", "--short", "HEAD"], cwd, 10_000);
  if (!branch.ok || !branch.stdout || branch.stdout === baseBranch) return false;
  const moved = await fastForwardCheckout({
    dir: cwd,
    branch: branch.stdout,
    fromSha: headSha,
    toSha: mergedSha,
  });
  if (moved) await runCommand("git", ["update-ref", "-d", shippedRef], cwd, 10_000);
  return moved;
}

type StoredDeployRecord = {
  readonly lastDeployedSha: string;
  readonly lastDeployedAt: string;
  readonly appPath?: string;
  readonly isSelfApp?: boolean;
};

type StoredProjectReleasePrefs = {
  readonly autoDeploy: boolean;
  readonly autoRestartApp: boolean;
};

type StoredReleaseState = {
  readonly deployments: Record<string, StoredDeployRecord>;
  readonly prefs: Record<string, StoredProjectReleasePrefs>;
};

const EMPTY_RELEASE_STATE: StoredReleaseState = { deployments: {}, prefs: {} };
const SELF_CUE_TITLES = new Set(["cue", "t3 code"]);
const SELF_CUE_APP_BASENAMES = new Set(["cue.app", "t3 code.app"]);
const PLIST_COMMIT_KEYS = [
  "CueSourceCommit",
  "SourceCommit",
  "GitCommit",
  "CFBundleSourceCommit",
] as const;

export function resolveReleaseStatePath(): string {
  const home = process.env.CUE_HOME?.trim() || NodePath.join(NodeOS.homedir(), ".cue");
  return NodePath.join(home, "release-state.json");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readReleaseState(): StoredReleaseState {
  const statePath = resolveReleaseStatePath();
  if (!NodeFS.existsSync(statePath)) return EMPTY_RELEASE_STATE;
  try {
    const parsed: unknown = JSON.parse(NodeFS.readFileSync(statePath, "utf8"));
    if (!isPlainObject(parsed)) return EMPTY_RELEASE_STATE;

    const deployments: Record<string, StoredDeployRecord> = {};
    if (isPlainObject(parsed.deployments)) {
      for (const [key, entry] of Object.entries(parsed.deployments)) {
        if (
          isPlainObject(entry) &&
          typeof entry.lastDeployedSha === "string" &&
          typeof entry.lastDeployedAt === "string"
        ) {
          deployments[key] = {
            lastDeployedSha: entry.lastDeployedSha,
            lastDeployedAt: entry.lastDeployedAt,
            ...(typeof entry.appPath === "string" ? { appPath: entry.appPath } : {}),
            ...(typeof entry.isSelfApp === "boolean" ? { isSelfApp: entry.isSelfApp } : {}),
          };
        }
      }
    }

    const prefs: Record<string, StoredProjectReleasePrefs> = {};
    if (isPlainObject(parsed.prefs)) {
      for (const [key, entry] of Object.entries(parsed.prefs)) {
        if (
          isPlainObject(entry) &&
          typeof entry.autoDeploy === "boolean" &&
          typeof entry.autoRestartApp === "boolean"
        ) {
          prefs[key] = {
            autoDeploy: entry.autoDeploy,
            autoRestartApp: entry.autoRestartApp,
          };
        }
      }
    }

    return { deployments, prefs };
  } catch {
    return EMPTY_RELEASE_STATE;
  }
}

function writeReleaseState(nextState: StoredReleaseState): void {
  const statePath = resolveReleaseStatePath();
  const dir = NodePath.dirname(statePath);
  NodeFS.mkdirSync(dir, { recursive: true });
  const tmpPath = `${statePath}.${NodeCrypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    NodeFS.writeFileSync(tmpPath, `${JSON.stringify(nextState, null, 2)}\n`, { mode: 0o600 });
    NodeFS.chmodSync(tmpPath, 0o600);
    NodeFS.renameSync(tmpPath, statePath);
  } catch (error) {
    try {
      NodeFS.rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup errors.
    }
    throw error;
  }
}

function recordDeployment(input: {
  readonly projectId: string;
  readonly branch: string;
  readonly headSha: string;
  readonly baseBranch?: string;
  readonly baseHeadSha?: string;
  readonly deployedAt: string;
  readonly appPath?: string;
  readonly isSelfApp?: boolean;
}): StoredReleaseState {
  const current = readReleaseState();
  try {
    const record: StoredDeployRecord = {
      lastDeployedSha: input.headSha,
      lastDeployedAt: input.deployedAt,
      ...(input.appPath ? { appPath: input.appPath } : {}),
      ...(input.isSelfApp !== undefined ? { isSelfApp: input.isSelfApp } : {}),
    };
    const baseRecord: StoredDeployRecord =
      input.baseHeadSha && input.baseHeadSha !== input.headSha
        ? {
            lastDeployedSha: input.baseHeadSha,
            lastDeployedAt: input.deployedAt,
            ...(input.appPath ? { appPath: input.appPath } : {}),
            ...(input.isSelfApp !== undefined ? { isSelfApp: input.isSelfApp } : {}),
          }
        : record;
    const nextState: StoredReleaseState = {
      deployments: {
        ...current.deployments,
        [`${input.projectId}:${input.branch}`]: record,
        ...(input.baseBranch ? { [`${input.projectId}:${input.baseBranch}`]: baseRecord } : {}),
        [input.projectId]: baseRecord,
      },
      prefs: current.prefs,
    };
    writeReleaseState(nextState);
    return nextState;
  } catch {
    // Recording deploy metadata must not fail a completed deploy job.
    return current;
  }
}

function selectLatestDeployRecord(
  deployments: Record<string, StoredDeployRecord>,
  projectId: ProjectId | null,
  branch: string,
): StoredDeployRecord | null {
  if (!projectId) return null;
  const branchRecord = deployments[`${projectId}:${branch}`] ?? null;
  const projectRecord = deployments[projectId] ?? null;
  if (!branchRecord) return projectRecord;
  if (!projectRecord) return branchRecord;
  const branchTime = Date.parse(branchRecord.lastDeployedAt);
  const projectTime = Date.parse(projectRecord.lastDeployedAt);
  if (!Number.isNaN(projectTime) && (Number.isNaN(branchTime) || projectTime >= branchTime)) {
    return projectRecord;
  }
  return branchRecord;
}

function normalizeAppKey(value: string): string {
  return value.toLowerCase().replaceAll(/[^a-z0-9]+/g, "");
}

function getBundleMtimeMs(appPath: string): number {
  let latest = 0;
  for (const target of [
    NodePath.join(appPath, "Contents", "Resources", "app.asar"),
    NodePath.join(appPath, "Contents", "MacOS"),
    NodePath.join(appPath, "Contents", "Info.plist"),
    appPath,
  ]) {
    try {
      const stat = NodeFS.statSync(target);
      if (stat.mtimeMs > latest) latest = stat.mtimeMs;
    } catch {
      // Ignore missing bundle entries.
    }
  }
  return latest;
}

/** Identifies Cue / T3 Code itself so deploys never auto-restart the running host app. */
export function isSelfCueApp(options: {
  readonly command?: string | null;
  readonly projectTitle?: string | null;
  readonly appPath?: string | null;
}): boolean {
  const command = options.command?.trim() ?? "";
  if (/update-cue/i.test(command)) return true;

  const appPath = options.appPath?.trim() ?? "";
  if (appPath && SELF_CUE_APP_BASENAMES.has(NodePath.basename(appPath).toLowerCase())) {
    return true;
  }

  const normalizedTitle = (options.projectTitle ?? "").trim().toLowerCase().replaceAll(/\s+/g, " ");
  if (SELF_CUE_TITLES.has(normalizedTitle)) {
    return true;
  }

  return false;
}

/** Detects a non-Cue macOS app bundle installed by a deploy script. */
export function detectInstalledMacApp(options: {
  readonly stdout: string;
  readonly stderr?: string;
  readonly projectTitle: string;
  readonly command: string;
  readonly startedAtMs?: number;
  readonly applicationsDir?: string;
}): { readonly appPath: string; readonly appName: string } | null {
  if (isSelfCueApp({ command: options.command, projectTitle: options.projectTitle })) {
    return null;
  }

  const appsDir = options.applicationsDir ?? "/Applications";
  const output = `${options.stdout}\n${options.stderr ?? ""}`;
  const matches = [...output.matchAll(/(\/Applications\/([^/"'\n\r]+?\.app))/g)];
  for (let idx = matches.length - 1; idx >= 0; idx -= 1) {
    const match = matches[idx];
    const fullMatch = match?.[1];
    const basename = match?.[2];
    if (!fullMatch || !basename) continue;
    const candidatePath = options.applicationsDir
      ? NodePath.join(options.applicationsDir, basename)
      : fullMatch;
    if (isSelfCueApp({ appPath: candidatePath })) continue;
    if (NodeFS.existsSync(candidatePath)) {
      return {
        appPath: candidatePath,
        appName: basename.replace(/\.app$/i, ""),
      };
    }
  }

  const titleKey = normalizeAppKey(options.projectTitle);
  if (!titleKey || !NodeFS.existsSync(appsDir)) return null;

  try {
    const entries = NodeFS.readdirSync(appsDir);
    const candidates: Array<{ readonly appPath: string; readonly appName: string }> = [];
    for (const entry of entries) {
      if (!entry.toLowerCase().endsWith(".app")) continue;
      const stem = entry.slice(0, -4);
      const candidatePath = NodePath.join(appsDir, entry);
      if (isSelfCueApp({ appPath: candidatePath })) continue;
      if (normalizeAppKey(stem) === titleKey) {
        candidates.push({ appPath: candidatePath, appName: stem });
      }
    }
    if (candidates.length === 0) return null;
    if (options.startedAtMs !== undefined) {
      const threshold = options.startedAtMs - 10_000;
      const recent = candidates.find(
        (candidate) => getBundleMtimeMs(candidate.appPath) >= threshold,
      );
      return recent ?? null;
    }
    return candidates[0] ?? null;
  } catch {
    return null;
  }
}

async function readMacAppBundleId(appPath: string): Promise<string | null> {
  const infoPlistPath = NodePath.join(appPath, "Contents", "Info.plist");
  const plutilRes = await runCommand(
    "plutil",
    ["-extract", "CFBundleIdentifier", "raw", "-o", "-", infoPlistPath],
    "/",
    3_000,
  );
  if (plutilRes.ok && plutilRes.stdout) {
    return plutilRes.stdout.trim();
  }
  const defaultsRes = await runCommand(
    "defaults",
    ["read", infoPlistPath, "CFBundleIdentifier"],
    "/",
    3_000,
  );
  return defaultsRes.ok && defaultsRes.stdout ? defaultsRes.stdout.trim() : null;
}

async function readMacAppExecutableName(appPath: string): Promise<string> {
  const infoPlistPath = NodePath.join(appPath, "Contents", "Info.plist");
  const plutilRes = await runCommand(
    "plutil",
    ["-extract", "CFBundleExecutable", "raw", "-o", "-", infoPlistPath],
    "/",
    3_000,
  );
  if (plutilRes.ok && plutilRes.stdout) {
    return plutilRes.stdout.trim();
  }
  return NodePath.basename(appPath, ".app");
}

interface RunningMacAppProcess {
  readonly pid: number;
  readonly startedAtMs: number | null;
}

const PS_LSTART_LINE_RE =
  /^\s*(\d+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/;

/** Parses `LC_ALL=C ps -axo pid=,lstart=,command=` for main GUI processes of a macOS `.app` bundle. */
export function parseRunningMacAppProcesses(
  psOutput: string,
  appPath: string,
  executableName: string,
): ReadonlyArray<RunningMacAppProcess> {
  const normalizedAppPath = appPath.replace(/\/+$/, "");
  const execPath = `${normalizedAppPath}/Contents/MacOS/${executableName}`;
  const results: RunningMacAppProcess[] = [];
  for (const line of psOutput.split("\n")) {
    const match = PS_LSTART_LINE_RE.exec(line);
    if (!match) continue;
    const pid = Number.parseInt(match[1] ?? "", 10);
    const lstartRaw = match[2] ?? "";
    const command = (match[3] ?? "").trim();
    if (!Number.isInteger(pid) || pid <= 1) continue;
    if (command !== execPath && !command.startsWith(`${execPath} `)) continue;
    // Exclude Electron helper / ELECTRON_RUN_AS_NODE child processes sharing the binary path.
    const args = command.slice(execPath.length);
    if (/(?:^|\s)(?:--type=|--require\b|--bootstrap-fd\b)/.test(args)) continue;
    if (/(?:^|\s)\S+\.(?:m?js|cjs)(?:\s|$)/.test(args)) continue;
    const parsedStart = Date.parse(lstartRaw);
    results.push({
      pid,
      startedAtMs: Number.isFinite(parsedStart) ? parsedStart : null,
    });
  }
  return results;
}

async function findRunningMacAppProcesses(
  appPath: string,
): Promise<ReadonlyArray<RunningMacAppProcess>> {
  const [execName, psRes] = await Promise.all([
    readMacAppExecutableName(appPath),
    runCommand("ps", ["-axo", "pid=,lstart=,command="], "/", 3_000, undefined, { LC_ALL: "C" }),
  ]);
  if (!psRes.ok || !psRes.stdout) return [];
  return parseRunningMacAppProcesses(psRes.stdout, appPath, execName);
}

/** True when the app already has a live main process launched at or after `sinceMs` (e.g. by its install script). */
async function wasMacAppRestartedSince(appPath: string, sinceMs: number): Promise<boolean> {
  const running = await findRunningMacAppProcesses(appPath);
  return running.some((proc) => proc.startedAtMs !== null && proc.startedAtMs >= sinceMs - 2_000);
}

function describeAppRevisions(outcome: ReleaseOutcome) {
  return `Installed revision: ${outcome.installedSha ?? "unverified"}. Running revision: ${outcome.runningSha ?? "unverified"}.`;
}

async function runningBundleRevision(
  appPath: string,
  installedAt: number,
  sha: string | null | undefined,
) {
  if (!sha || !installedAt) return null;
  const processes = await findRunningMacAppProcesses(appPath);
  // Process start times have second precision. Ambiguous launches cannot prove a revision.
  if (
    !processes.length ||
    processes.some((p) => p.startedAtMs === null || p.startedAtMs <= installedAt)
  )
    return null;
  const current = await readPlistCommitSha(NodePath.join(appPath, "Contents", "Info.plist"));
  return current === sha && getBundleMtimeMs(appPath) === installedAt ? sha : null;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function isMacAppRunningByBundleId(bundleId: string): Promise<boolean> {
  const escapedId = bundleId.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
  const running = await runCommand(
    "osascript",
    ["-e", `application id "${escapedId}" is running`],
    "/",
    2_000,
  );
  return running.ok && running.stdout.trim().toLowerCase() === "true";
}

/** Gracefully quits a running macOS app, waits for its processes to exit, and relaunches it cleanly. */
export async function restartMacApp(
  appPath: string,
): Promise<{ readonly restarted: boolean; readonly detail: string }> {
  if (isSelfCueApp({ appPath })) {
    return { restarted: false, detail: "Refusing to auto-restart Cue itself." };
  }

  const [bundleId, beforeProcs] = await Promise.all([
    readMacAppBundleId(appPath),
    findRunningMacAppProcesses(appPath),
  ]);
  const pidsToExit = beforeProcs.map((proc) => proc.pid);

  let appleScriptQuitSent = false;
  if (bundleId) {
    const escapedId = bundleId.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
    const quitRes = await runCommand(
      "osascript",
      [
        "-e",
        `if application id "${escapedId}" is running then tell application id "${escapedId}" to quit`,
      ],
      "/",
      5_000,
    );
    appleScriptQuitSent = quitRes.ok;
  }
  if (!appleScriptQuitSent) {
    for (const pid of pidsToExit) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // Ignore already exited processes.
      }
    }
  }

  const waitStart = Date.now();
  const deadline = waitStart + 15_000;
  let exitedCleanly = false;
  while (Date.now() < deadline) {
    const anyPidAlive = pidsToExit.some(isPidAlive);
    const bundleRunning = bundleId ? await isMacAppRunningByBundleId(bundleId) : false;
    if (!anyPidAlive && !bundleRunning) {
      exitedCleanly = true;
      break;
    }
    await Effect.runPromise(Effect.sleep("250 millis"));
  }
  if (!exitedCleanly) {
    const stillAlive =
      pidsToExit.some(isPidAlive) || (bundleId ? await isMacAppRunningByBundleId(bundleId) : false);
    if (stillAlive) {
      return {
        restarted: false,
        detail: `${NodePath.basename(appPath, ".app")} did not quit in time (it may have an open dialog). Please restart it manually.`,
      };
    }
  }
  await Effect.runPromise(Effect.sleep("350 millis"));

  const opened = await runCommand("open", ["-a", appPath], "/", 10_000);
  if (!opened.ok) {
    return {
      restarted: false,
      detail: conciseError(opened, `Could not open ${appPath}.`),
    };
  }

  // Only retry with `open -n` when we have an authoritative running check (bundleId or a prior PID
  // match), so non-standard bundles whose argv[0] differs from CFBundleExecutable aren't duplicated.
  const canConfirmLaunch = Boolean(bundleId || pidsToExit.length > 0);
  let retriedFresh = false;
  const launchStart = Date.now();
  const launchDeadline = launchStart + 5_000;
  while (Date.now() < launchDeadline) {
    await Effect.runPromise(Effect.sleep("350 millis"));
    const runningNow = await findRunningMacAppProcesses(appPath);
    const hasFreshPid = runningNow.some((proc) => !pidsToExit.includes(proc.pid));
    if (hasFreshPid || (bundleId && (await isMacAppRunningByBundleId(bundleId)))) {
      return {
        restarted: true,
        detail: bundleId ? `Restarted ${bundleId}` : `Opened ${appPath}`,
      };
    }
    if (canConfirmLaunch && !retriedFresh && Date.now() - launchStart >= 1_500) {
      retriedFresh = true;
      await runCommand("open", ["-n", "-a", appPath], "/", 10_000);
    }
  }

  if (!canConfirmLaunch) {
    return { restarted: true, detail: `Opened ${appPath}` };
  }
  return {
    restarted: false,
    detail: `Launched ${NodePath.basename(appPath, ".app")} but it did not stay running. Open it manually.`,
  };
}

async function resolveSelfHostPid(appPath: string): Promise<number | null> {
  const ppid = process.ppid;
  if (!Number.isInteger(ppid) || ppid <= 1) return null;
  const res = await runCommand("ps", ["-o", "command=", "-p", String(ppid)], "/", 3_000);
  if (!res.ok || !res.stdout) return null;
  const cmd = res.stdout.trim();
  const appName = NodePath.basename(appPath);
  if (cmd.includes(`${appName}/Contents/MacOS/`) || cmd.includes(appPath)) {
    return ppid;
  }
  return null;
}

/** Builds the detached POSIX shell helper that waits for Cue to fully exit before reopening it. */
export function buildSelfRestartScript(): string {
  return [
    "unset ELECTRON_RUN_AS_NODE",
    "sleep 0.25",
    'bid="$1"',
    'app="$2"',
    'host_pid="$3"',
    "quit_app() {",
    '  if [ -n "$bid" ]; then',
    "    osascript -e 'on run argv' -e 'set bid to item 1 of argv' -e 'if application id bid is running then tell application id bid to quit' -e 'end run' \"$bid\" >/dev/null 2>&1 || {",
    '      [ -n "$host_pid" ] && kill -TERM "$host_pid" 2>/dev/null || true',
    "    }",
    '  elif [ -n "$host_pid" ]; then',
    '    kill -TERM "$host_pid" 2>/dev/null || true',
    "  fi",
    "}",
    "is_alive() {",
    '  if [ -n "$host_pid" ] && kill -0 "$host_pid" 2>/dev/null; then',
    "    return 0",
    "  fi",
    '  if [ -n "$bid" ]; then',
    "    running=$(osascript -e 'on run argv' -e 'application id (item 1 of argv) is running' -e 'end run' \"$bid\" 2>/dev/null || echo false)",
    '    if [ "$running" = "true" ]; then',
    "      return 0",
    "    fi",
    "  fi",
    "  return 1",
    "}",
    "quit_app",
    "i=0",
    // DesktopLifecycle can spend up to ~10s shutting down embedded backends before exiting;
    // launching before host_pid exits races Electron's single-instance lock and drops the relaunch.
    'while [ "$i" -lt 100 ]; do',
    "  if ! is_alive; then break; fi",
    '  if [ "$i" -eq 48 ]; then',
    "    quit_app",
    "  fi",
    "  sleep 0.25",
    "  i=$((i + 1))",
    "done",
    "sleep 0.5",
    'open -a "$app" >/dev/null 2>&1 || true',
    'if [ -n "$bid" ]; then',
    "  sleep 1.5",
    "  running=$(osascript -e 'on run argv' -e 'application id (item 1 of argv) is running' -e 'end run' \"$bid\" 2>/dev/null || echo false)",
    '  if [ "$running" != "true" ]; then',
    '    open -n -a "$app" >/dev/null 2>&1 || true',
    "  fi",
    "fi",
  ].join("\n");
}

/** Detaches a shell helper so Cue can finish shutting down and reopen its updated bundle. */
async function restartSelfMacApp(
  appPath: string,
): Promise<{ readonly restarted: boolean; readonly detail: string }> {
  const [bundleId, hostPid] = await Promise.all([
    readMacAppBundleId(appPath),
    resolveSelfHostPid(appPath),
  ]);
  const script = buildSelfRestartScript();
  const child = NodeChildProcess.spawn(
    "/bin/sh",
    ["-c", script, "--", bundleId ?? "", appPath, hostPid ? String(hostPid) : ""],
    {
      detached: true,
      stdio: "ignore",
      env: buildReleaseChildEnv(),
    },
  );
  child.unref();
  return { restarted: true, detail: `Restarting ${NodePath.basename(appPath, ".app")}…` };
}

function findInstalledAppForBaseline(
  projectTitle: string,
  isSelfApp: boolean,
  applicationsDir = "/Applications",
): string | null {
  if (!NodeFS.existsSync(applicationsDir)) return null;
  if (isSelfApp) {
    for (const candidate of ["Cue.app"]) {
      const fullPath = NodePath.join(applicationsDir, candidate);
      if (NodeFS.existsSync(fullPath)) return fullPath;
    }
    return null;
  }

  const titleKey = normalizeAppKey(projectTitle);
  if (!titleKey) return null;
  try {
    for (const entry of NodeFS.readdirSync(applicationsDir)) {
      if (!entry.toLowerCase().endsWith(".app")) continue;
      if (normalizeAppKey(entry.slice(0, -4)) === titleKey) {
        return NodePath.join(applicationsDir, entry);
      }
    }
  } catch {
    return null;
  }
  return null;
}

/** Resolves the macOS app bundle and self-restart mode for a deployed release job. */
export function resolveRestartAppTarget(options: {
  readonly projectTitle: string;
  readonly jobIsSelfApp?: boolean;
  readonly record?: { readonly appPath?: string; readonly isSelfApp?: boolean } | null;
  readonly applicationsDir?: string;
}): { readonly appPath: string; readonly isSelfApp: boolean } | null {
  const isSelf =
    (options.jobIsSelfApp ??
      options.record?.isSelfApp ??
      isSelfCueApp({ projectTitle: options.projectTitle })) ||
    isSelfCueApp({ appPath: options.record?.appPath ?? null });
  const recordedAppPath =
    options.record?.appPath &&
    NodeFS.existsSync(options.record.appPath) &&
    (!isSelf || isSelfCueApp({ appPath: options.record.appPath }))
      ? options.record.appPath
      : null;
  const appPath =
    recordedAppPath ??
    findInstalledAppForBaseline(options.projectTitle, isSelf, options.applicationsDir);
  if (!appPath) return null;
  return { appPath, isSelfApp: isSelf };
}

async function readPlistCommitSha(infoPlistPath: string): Promise<string | null> {
  if (!NodeFS.existsSync(infoPlistPath)) return null;
  const converted = await runCommand(
    "plutil",
    ["-convert", "json", "-o", "-", infoPlistPath],
    "/",
    3_000,
  );
  if (!converted.ok || !converted.stdout) return null;
  try {
    const parsed: unknown = JSON.parse(converted.stdout);
    if (!isPlainObject(parsed)) return null;
    for (const key of PLIST_COMMIT_KEYS) {
      const value = parsed[key];
      if (typeof value === "string" && /^[0-9a-f]{7,40}$/i.test(value.trim())) {
        return value.trim();
      }
    }
    for (const [key, value] of Object.entries(parsed)) {
      if (
        /sourcecommit$/i.test(key) &&
        typeof value === "string" &&
        /^[0-9a-f]{7,40}$/i.test(value.trim())
      ) {
        return value.trim();
      }
    }
  } catch {
    return null;
  }
  return null;
}

async function countCommitsSince(cwd: string, baseSha: string): Promise<number> {
  const counted = await runCommand("git", ["rev-list", "--count", `${baseSha}..HEAD`], cwd, 5_000);
  if (!counted.ok) return 1;
  const parsed = Number.parseInt(counted.stdout, 10);
  return Number.isNaN(parsed) ? 1 : parsed;
}

export type DeployedTreeCheck = "covered" | "changes" | "unknown";

/**
 * Whether deploying `headSha` over the deployed `deployedSha` would change any file. A commit
 * followed by its revert, or work already merged into the deployed build, is "covered".
 * "unknown" (missing objects, unrelated histories) never hides commits.
 */
export async function checkDeployedTreeCovers(
  cwd: string,
  deployedSha: string,
  headSha: string,
): Promise<DeployedTreeCheck> {
  if (deployedSha === headSha) return "covered";
  const deployedTree = await runCommand(
    "git",
    ["rev-parse", "--verify", "--quiet", `${deployedSha}^{tree}`],
    cwd,
    5_000,
  );
  if (!deployedTree.ok || !deployedTree.stdout) return "unknown";
  const merged = await runCommand(
    "git",
    ["merge-tree", "--write-tree", "--no-messages", deployedSha, headSha],
    cwd,
    15_000,
  );
  // Exit 1 means conflicts: real changes the deploy will have to merge.
  if (merged.code === 1 && merged.stdout) return "changes";
  if (!merged.ok) return "unknown";
  const tree = merged.stdout.split("\n")[0]?.trim();
  return tree === deployedTree.stdout ? "covered" : "changes";
}

async function countUndeployedSince(
  cwd: string,
  deployedSha: string,
  headSha: string,
): Promise<number> {
  if (deployedSha === headSha) return 0;
  const count = await countCommitsSince(cwd, deployedSha);
  if (count === 0) return 0;
  return (await checkDeployedTreeCovers(cwd, deployedSha, headSha)) === "covered" ? 0 : count;
}

const EXTERNAL_INSTALL_MTIME_GRACE_MS = 5_000;

async function countCommitsAfterTimestamp(
  cwd: string,
  afterSec: number,
  baseSha?: string,
): Promise<number> {
  const range = baseSha ? `${baseSha}..HEAD` : "HEAD";
  const listed = await runCommand("git", ["log", "--format=%ct", "-n", "200", range], cwd, 5_000);
  if (listed.ok) {
    if (!listed.stdout) return 0;
    let count = 0;
    for (const line of listed.stdout.split("\n")) {
      const ts = Number.parseInt(line.trim(), 10);
      if (Number.isFinite(ts) && ts > afterSec) count += 1;
    }
    return count;
  }
  if (baseSha) {
    return countCommitsAfterTimestamp(cwd, afterSec);
  }
  return 0;
}

/**
 * Computes undeployed commits by combining Cue's stored deploy record with any newer external
 * install of the macOS app bundle (e.g. an agent thread that built and restarted the app itself).
 */
export async function resolveUndeployedCommits(input: {
  readonly cwd: string;
  readonly headSha: string;
  readonly projectTitle: string;
  readonly isSelfApp: boolean;
  readonly record: StoredDeployRecord | null;
  readonly applicationsDir?: string;
}): Promise<{
  readonly lastDeployedSha: string | null;
  readonly undeployedCommits: number;
}> {
  const { cwd, headSha, projectTitle, isSelfApp, record, applicationsDir } = input;
  const installedApp =
    record?.appPath && NodeFS.existsSync(record.appPath)
      ? record.appPath
      : findInstalledAppForBaseline(projectTitle, isSelfApp, applicationsDir);

  if (record?.lastDeployedSha) {
    const commitsSinceRecord = await countUndeployedSince(cwd, record.lastDeployedSha, headSha);
    if (commitsSinceRecord === 0) {
      return { lastDeployedSha: record.lastDeployedSha, undeployedCommits: 0 };
    }

    if (installedApp) {
      const bundleMtimeMs = getBundleMtimeMs(installedApp);
      const recordDeployedAtMs = Date.parse(record.lastDeployedAt);
      const externalInstallNewer =
        bundleMtimeMs > 0 &&
        (!Number.isFinite(recordDeployedAtMs) ||
          bundleMtimeMs > recordDeployedAtMs + EXTERNAL_INSTALL_MTIME_GRACE_MS);

      if (externalInstallNewer) {
        const plistSha = await readPlistCommitSha(
          NodePath.join(installedApp, "Contents", "Info.plist"),
        );
        if (plistSha) {
          return {
            lastDeployedSha: plistSha,
            undeployedCommits: await countUndeployedSince(cwd, plistSha, headSha),
          };
        }
        const undeployedCommits = await countCommitsAfterTimestamp(
          cwd,
          Math.floor(bundleMtimeMs / 1000),
          record.lastDeployedSha,
        );
        return {
          lastDeployedSha: record.lastDeployedSha,
          undeployedCommits,
        };
      }
    }

    return {
      lastDeployedSha: record.lastDeployedSha,
      undeployedCommits: commitsSinceRecord,
    };
  }

  if (installedApp) {
    const plistSha = await readPlistCommitSha(
      NodePath.join(installedApp, "Contents", "Info.plist"),
    );
    if (plistSha) {
      return {
        lastDeployedSha: plistSha,
        undeployedCommits: await countUndeployedSince(cwd, plistSha, headSha),
      };
    }
    const bundleMtimeMs = getBundleMtimeMs(installedApp);
    if (bundleMtimeMs > 0) {
      const undeployedCommits = await countCommitsAfterTimestamp(
        cwd,
        Math.floor(bundleMtimeMs / 1000),
      );
      return { lastDeployedSha: null, undeployedCommits };
    }
  }

  return { lastDeployedSha: null, undeployedCommits: 0 };
}

/** Runs independent background Merge (PR + CI + merge to main) and Deploy jobs in temp worktrees. */
export class ReleaseService extends Context.Service<
  ReleaseService,
  {
    readonly list: Effect.Effect<ReadonlyArray<ReleaseJob>>;
    readonly start: (input: ReleaseStartInput) => Effect.Effect<ReleaseJob, TaskError>;
    readonly dismiss: (id: string) => Effect.Effect<boolean>;
    readonly restartApp: (id: string) => Effect.Effect<ReleaseRestartResult, TaskError>;
    readonly stream: Stream.Stream<ReadonlyArray<ReleaseJob>>;
    readonly getDeployStatus: (
      input: DeployStatusInput,
    ) => Effect.Effect<DeployStatusResult, TaskError>;
    readonly setProjectReleasePrefs: (
      input: ProjectReleasePrefsInput,
    ) => Effect.Effect<ProjectReleasePrefsResult, TaskError>;
  }
>()("@t3tools/tasks-server/releases/ReleaseService") {}

export const ReleaseServiceLive = Layer.effect(
  ReleaseService,
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService;
    const projects = yield* ProjectStoreV2;
    const state = yield* Ref.make<ReadonlyMap<string, StoredReleaseJobEntry>>(new Map());
    const hub = yield* PubSub.unbounded<ReadonlyArray<ReleaseJob>>();
    // Serialize release-state.json read-modify-write access across concurrent deploys and pref toggles.
    const releaseStateLock = yield* Semaphore.make(1);
    // One merge or deploy at a time per project, so parallel threads land on the base in turn.
    const projectLocks = new Map<string, Semaphore.Semaphore>();
    const projectLock = (key: string) => {
      const existing = projectLocks.get(key);
      if (existing) return existing;
      const created = Semaphore.makeUnsafe(1);
      projectLocks.set(key, created);
      return created;
    };
    // Reclaim temp release folders whose owning server PID is gone (never touching live sibling servers).
    void sweepStaleReleaseDirs(Date.now());

    const list = Ref.get(state).pipe(
      Effect.map((entries) => sortJobEntries(entries).map((entry) => entry.job)),
    );

    const updateJob = Effect.fn("ReleaseService.updateJob")(function* (
      id: string,
      patch: Partial<ReleaseJob>,
      meta?: {
        readonly isSelfApp?: boolean;
        readonly mergedSha?: string | null;
        /** null clears the job's queue position once it leaves the queue. */
        readonly queuePosition?: number | null;
      },
    ) {
      const snapshot = yield* Ref.modify(state, (current) => {
        const existing = current.get(id);
        if (!existing) return [null, current] as const;
        // Ignore late progress-only updates once a job has already reached a terminal status.
        if (patch.status === undefined && existing.job.status !== "running") {
          return [null, current] as const;
        }
        const next = new Map(current);
        const patched: ReleaseJob = { ...existing.job, ...patch };
        const { queuePosition: _previousPosition, ...unqueued } = patched;
        next.set(id, {
          job:
            meta?.queuePosition === undefined
              ? patched
              : meta.queuePosition === null
                ? unqueued
                : { ...patched, queuePosition: meta.queuePosition },
          isSelfApp: meta?.isSelfApp ?? existing.isSelfApp,
          mergedSha: meta?.mergedSha !== undefined ? meta.mergedSha : existing.mergedSha,
        });
        const ordered = sortJobEntries(next);
        return [
          ordered.map((entry) => entry.job),
          new Map(ordered.map((entry) => [entry.job.id, entry])),
        ] as const;
      });
      if (snapshot !== null) {
        yield* PubSub.publish(hub, snapshot);
      }
    });

    // Jobs waiting on each project lock, oldest first, so clients can show queue positions.
    const queues = new Map<string, Array<string>>();
    const publishQueuePositions = (key: string) =>
      Effect.forEach(
        queues.get(key) ?? [],
        (id, index) => updateJob(id, {}, { queuePosition: index + 1 }),
        { discard: true },
      );
    const enqueue = (key: string, id: string) =>
      Effect.suspend(() => {
        const queue = queues.get(key) ?? [];
        queue.push(id);
        queues.set(key, queue);
        return updateJob(id, {
          step: TrimmedNonEmptyString.make("Waiting for another deploy to finish…"),
        }).pipe(Effect.andThen(publishQueuePositions(key)));
      });
    const dequeue = (key: string, id: string) =>
      Effect.suspend(() => {
        const queue = queues.get(key);
        const index = queue?.indexOf(id) ?? -1;
        if (!queue || index === -1) return Effect.void;
        queue.splice(index, 1);
        if (queue.length === 0) queues.delete(key);
        return updateJob(id, {}, { queuePosition: null }).pipe(
          Effect.andThen(publishQueuePositions(key)),
        );
      });

    const notifyThread = Effect.fn("ReleaseService.notifyThread")(function* (
      jobId: string,
      threadId: ThreadId,
      outcome: "completed" | "failed",
      summary: string,
      detail?: string,
    ) {
      yield* threads
        .dispatch({
          type: "thread.notification.record",
          commandId: CommandId.make(`release:${jobId}:${outcome}`),
          threadId,
          notification: {
            source: { kind: "task_agent_run", tasks: [] },
            outcome,
            summary: TrimmedNonEmptyString.make(summary),
            ...(detail ? { detail } : {}),
          },
        })
        .pipe(Effect.ignore);
    });

    // A thread whose agent or subagents are running must not have its checkout moved under it.
    const isThreadIdle = (threadId: ThreadId) =>
      threads.getThreadShell(threadId).pipe(
        Effect.map(
          (shell) =>
            shell !== null && !shell.activeRunId && (shell.runningSubagentCount ?? 0) === 0,
        ),
        Effect.orElseSucceed(() => false),
      );

    // Lands headSha on the repo's default branch: a direct push when the thread is already on
    // that branch, otherwise a squash-merged PR. The caller finishes the job.
    const mergeToBase = Effect.fn("ReleaseService.mergeToBase")(function* (input: {
      readonly jobId: string;
      readonly threadId: ThreadId;
      readonly cwd: string;
      readonly projectTitle: string;
      readonly headSha: string;
    }) {
      const { jobId, threadId, cwd, projectTitle, headSha } = input;
      const shortSha = headSha.slice(0, 8);
      const shortThread = threadId.slice(0, 8);
      const slug = slugify(projectTitle);
      const releaseBranch = `release/${slug}-${shortSha}`;
      const shippedRef = `refs/cue/shipped/${shortThread}`;
      const tmpDir = NodePath.join(
        tmpReleaseBaseDir(),
        `merge-${slug}-${shortSha}-p${process.pid}-${Date.now()}`,
      );
      let createdWorktree = false;

      const cleanup = () =>
        Effect.promise(async () => {
          if (createdWorktree) {
            await removeReleaseWorktree(tmpDir, cwd);
          }
          await runCommand("git", ["branch", "-D", releaseBranch], cwd, 15_000);
        });

      const run = Effect.gen(function* () {
        yield* updateJob(jobId, { step: TrimmedNonEmptyString.make("Fetching origin…") });
        const fetched = yield* Effect.promise(() => runCommand("git", ["fetch", "origin"], cwd));
        if (!fetched.ok) {
          return yield* Effect.fail(conciseError(fetched, "Could not fetch origin."));
        }

        const baseBranch = yield* Effect.promise(() => resolveBaseBranch(cwd));
        const baseRef = `origin/${baseBranch}`;

        const alreadyMerged = yield* Effect.promise(() =>
          runCommand("git", ["merge-base", "--is-ancestor", headSha, baseRef], cwd),
        );
        if (alreadyMerged.ok) {
          const baseTip = yield* Effect.promise(() =>
            runCommand("git", ["rev-parse", baseRef], cwd, 10_000),
          );
          const mergedSha = baseTip.ok && baseTip.stdout ? baseTip.stdout : headSha;
          const threadIdle = yield* isThreadIdle(threadId);
          const refreshed = yield* Effect.promise(() =>
            refreshThreadBranch({ cwd, baseBranch, headSha, mergedSha, shippedRef, threadIdle }),
          );
          return {
            baseBranch,
            prUrl: null,
            alreadyMerged: true,
            mergedSha,
            refreshed,
          } satisfies MergeOutcome;
        }

        const current = yield* Effect.promise(() =>
          runCommand("git", ["rev-parse", "--abbrev-ref", "HEAD"], cwd, 10_000),
        );
        if (current.ok && current.stdout === baseBranch) {
          yield* updateJob(jobId, {
            step: TrimmedNonEmptyString.make(`Pushing to ${baseBranch}…`),
          });
          const pushedBase = yield* Effect.promise(() =>
            runCommand("git", ["push", "origin", `${headSha}:refs/heads/${baseBranch}`], cwd),
          );
          if (!pushedBase.ok) {
            if (isBranchProtectionOrAuthError(pushedBase)) {
              return yield* Effect.fail(
                `Direct push to ${baseBranch} was rejected by the remote (protected branch or PR required). Push a feature branch and open a pull request instead.`,
              );
            }
            return yield* Effect.fail(
              conciseError(
                pushedBase,
                `Could not push to ${baseBranch}. Pull its newer commits first.`,
              ),
            );
          }
          yield* Effect.promise(() =>
            runCommand("git", ["update-ref", shippedRef, headSha], cwd, 15_000),
          );
          const threadIdle = yield* isThreadIdle(threadId);
          yield* Effect.promise(() =>
            fastForwardLocalBranch({
              cwd,
              branch: baseBranch,
              sha: headSha,
              busyDir: threadIdle ? null : cwd,
            }),
          );
          return {
            baseBranch,
            prUrl: null,
            alreadyMerged: false,
            mergedSha: headSha,
            refreshed: false,
          } satisfies MergeOutcome;
        }

        yield* updateJob(jobId, {
          step: TrimmedNonEmptyString.make(`Merging into ${baseBranch}…`),
        });
        NodeFS.mkdirSync(tmpReleaseBaseDir(), { recursive: true });
        yield* Effect.promise(() =>
          runCommand("git", ["branch", "-D", releaseBranch], cwd, 15_000),
        );
        const added = yield* Effect.promise(() =>
          runCommand("git", ["worktree", "add", "-b", releaseBranch, tmpDir, baseRef], cwd),
        );
        if (!added.ok) {
          return yield* Effect.fail(conciseError(added, "Could not create temp release folder."));
        }
        createdWorktree = true;

        // A real merge, not a commit-by-commit replay: branches whose earlier work was already
        // squash-merged would otherwise conflict with their own changes.
        // Another thread can land on the base between the fetch and the push: merge onto its new tip.
        for (let attempt = 0; attempt < 3; attempt++) {
          const merge = yield* Effect.promise(() =>
            runCommand("git", ["merge", "--no-edit", headSha], tmpDir),
          );
          if (!merge.ok) {
            const conflicted = yield* Effect.promise(() =>
              runCommand("git", ["diff", "--name-only", "--diff-filter=U"], tmpDir, 15_000),
            );
            yield* Effect.promise(() => runCommand("git", ["merge", "--abort"], tmpDir, 15_000));
            const files = conflicted.ok ? conflicted.stdout.split("\n").filter(Boolean) : [];
            const fileSummary =
              files.length > 5
                ? `${files.slice(0, 5).join(", ")} (+${files.length - 5} more)`
                : files.join(", ");
            return yield* Effect.fail(
              files.length > 0
                ? `Conflicts with newer work on ${baseBranch} in ${fileSummary}. Merge origin/${baseBranch} into this branch, fix them, then deploy again.`
                : conciseError(merge, `Could not merge into ${baseBranch}.`),
            );
          }
          const pushed = yield* Effect.promise(() =>
            runCommand("git", ["push", "origin", `HEAD:refs/heads/${baseBranch}`], tmpDir),
          );
          if (pushed.ok) {
            const tip = yield* Effect.promise(() =>
              runCommand("git", ["rev-parse", "HEAD"], tmpDir, 10_000),
            );
            const mergedSha = tip.ok && tip.stdout ? tip.stdout : headSha;
            yield* Effect.promise(() =>
              runCommand("git", ["update-ref", shippedRef, headSha], cwd, 15_000),
            );
            const threadIdle = yield* isThreadIdle(threadId);
            yield* Effect.promise(() =>
              fastForwardLocalBranch({
                cwd,
                branch: baseBranch,
                sha: mergedSha,
                busyDir: threadIdle ? null : cwd,
              }),
            );
            const refreshed = yield* Effect.promise(() =>
              refreshThreadBranch({ cwd, baseBranch, headSha, mergedSha, shippedRef, threadIdle }),
            );
            return {
              baseBranch,
              prUrl: null,
              alreadyMerged: false,
              mergedSha,
              refreshed,
            } satisfies MergeOutcome;
          }
          if (isBranchProtectionOrAuthError(pushed)) {
            return yield* Effect.fail(
              `Direct push to ${baseBranch} was rejected by the remote (protected branch or PR required). Push this branch and open a pull request instead.`,
            );
          }
          if (!isNonFastForwardError(pushed)) {
            return yield* Effect.fail(conciseError(pushed, `Could not push to ${baseBranch}.`));
          }
          yield* Effect.promise(() => runCommand("git", ["fetch", "origin"], tmpDir));
          yield* Effect.promise(() =>
            runCommand("git", ["reset", "--hard", baseRef], tmpDir, 15_000),
          );
        }
        return yield* Effect.fail(
          `Could not push to ${baseBranch}: other work kept landing first. Deploy again.`,
        );
      });

      return yield* run.pipe(Effect.ensuring(cleanup()));
    });

    const executeMerge = Effect.fn("ReleaseService.executeMerge")(function* (input: {
      readonly jobId: string;
      readonly threadId: ThreadId;
      readonly cwd: string;
      readonly projectTitle: string;
      readonly headSha: string;
    }) {
      const { jobId, threadId } = input;
      yield* mergeToBase(input).pipe(
        Effect.flatMap((outcome) =>
          Effect.gen(function* () {
            const finishedAt = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
            const { baseBranch, prUrl } = outcome;
            const summary = outcome.alreadyMerged
              ? `Already merged to ${baseBranch}`
              : `Merged to ${baseBranch}`;
            yield* notifyThread(
              jobId,
              threadId,
              "completed",
              summary,
              outcome.alreadyMerged
                ? undefined
                : prUrl
                  ? `Merged cleanly: ${prUrl}`
                  : `Merged cleanly into ${baseBranch}.`,
            );
            yield* updateJob(jobId, {
              status: "succeeded",
              step: TrimmedNonEmptyString.make(
                outcome.alreadyMerged ? `Already on ${baseBranch}` : summary,
              ),
              summary,
              prUrl,
              finishedAt,
            });
          }),
        ),
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            const finishedAt = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
            const squashed = Cause.squash(cause);
            const reason =
              typeof squashed === "string"
                ? squashed
                : squashed instanceof Error
                  ? squashed.message
                  : String(squashed);
            yield* notifyThread(jobId, threadId, "failed", "Merge failed", reason);
            yield* updateJob(jobId, {
              status: "failed",
              step: TrimmedNonEmptyString.make("Merge failed"),
              error: reason,
              finishedAt,
            });
          }),
        ),
      );
    });

    const executeDeploy = Effect.fn("ReleaseService.executeDeploy")(function* (input: {
      readonly jobId: string;
      readonly threadId: ThreadId;
      readonly projectId: ProjectId | null;
      readonly branch: string;
      readonly startedAtMs: number;
      /** Same clock as deploy records, to tell which deploys finished while this one waited. */
      readonly queuedAt: string;
      readonly cwd: string;
      readonly projectTitle: string;
      readonly queuedHeadSha: string | null;
      readonly command: string;
      readonly isAppInstall: boolean;
      readonly trigger: ReleaseTrigger;
      readonly waited: boolean;
    }) {
      const {
        jobId,
        threadId,
        projectId,
        branch,
        startedAtMs,
        cwd,
        projectTitle,
        command,
        isAppInstall,
        trigger,
        waited,
      } = input;
      const headSha = input.queuedHeadSha;
      const shortSha = headSha ? headSha.slice(0, 8) : "working";
      const shortThread = threadId.slice(0, 8);
      const shippedRef = `refs/cue/shipped/${shortThread}`;
      const slug = slugify(projectTitle);
      const fallbackTmpDir = NodePath.join(
        tmpReleaseBaseDir(),
        `deploy-${slug}-${shortSha}-p${process.pid}-${Date.now()}`,
      );
      let tmpDir = fallbackTmpDir;
      let createdWorktree = false;
      let workspaceLockDir: string | null = null;
      let workspaceDepsHashPath: string | null = null;
      // What really happened so far, so a failure after the build never hides a live deploy.
      let outcome: ReleaseOutcome = { build: "skipped", push: "skipped", app: "not_applicable" };
      let appInstalled = false;

      const cleanup = () =>
        Effect.promise(async () => {
          if (workspaceLockDir) {
            releaseWorkspaceLock(workspaceLockDir);
            return;
          }
          if (createdWorktree) {
            await removeReleaseWorktree(tmpDir, cwd);
          }
        });

      const checkoutDeployWorktree = Effect.fn("ReleaseService.checkoutDeployWorktree")(function* (
        targetRef: string,
        repoCommonDir: string | null,
        cleanExcludes: ReadonlyArray<string>,
      ) {
        NodeFS.mkdirSync(tmpReleaseBaseDir(), { recursive: true });
        if (repoCommonDir) {
          const paths = persistentDeployWorkspacePaths(repoCommonDir, projectTitle);
          if (tryAcquireWorkspaceLock(paths.lockDir)) {
            workspaceLockDir = paths.lockDir;
            workspaceDepsHashPath = paths.depsHashPath;
            tmpDir = paths.dir;
            const reused = yield* Effect.promise(() =>
              resetPersistentWorktree({
                workspaceDir: paths.dir,
                repoCommonDir,
                targetRef,
                cleanExcludes,
              }),
            );
            if (reused) {
              createdWorktree = true;
              return true;
            }
            yield* Effect.promise(async () => {
              await NodeFS.promises.rm(paths.dir, { recursive: true, force: true }).catch(() => {});
              await NodeFS.promises.rm(paths.depsHashPath, { force: true }).catch(() => {});
              await runCommand("git", ["worktree", "prune"], cwd, 15_000);
            });
            const addedPersistent = yield* Effect.promise(() =>
              runCommand("git", ["worktree", "add", "--detach", paths.dir, targetRef], cwd),
            );
            if (!addedPersistent.ok) {
              return yield* Effect.fail(
                conciseError(addedPersistent, "Could not create deploy workspace folder."),
              );
            }
            createdWorktree = true;
            return true;
          }
        }
        tmpDir = fallbackTmpDir;
        const added = yield* Effect.promise(() =>
          runCommand("git", ["worktree", "add", "--detach", tmpDir, targetRef], cwd),
        );
        if (!added.ok) {
          return yield* Effect.fail(
            conciseError(added, "Could not create isolated temp folder for deploy."),
          );
        }
        createdWorktree = true;
        return false;
      });

      const run = Effect.gen(function* () {
        // The deploy ships exactly the revision it was started for: a checkout that moved on
        // since then needs a fresh look first.
        if (headSha) {
          const current = yield* Effect.promise(() =>
            runCommand("git", ["rev-parse", "HEAD"], cwd, 10_000),
          );
          if (!current.ok || current.stdout !== headSha) {
            return yield* Effect.fail(
              waited
                ? "Not deployed. The checkout changed while queued. Review its latest changes and deploy again."
                : "Not deployed. The checkout changed before the deploy started. Deploy again.",
            );
          }
        }
        let baseBranch: string | null = null;
        // The base commit this build starts from; publishing requires the base to still be here.
        let baseSha: string | null = null;
        let alreadyMerged = false;
        let mergedSha: string | null = headSha;
        let runCwd = cwd;

        if (headSha) {
          const commonDirRes = yield* Effect.promise(() =>
            runCommand("git", ["rev-parse", "--git-common-dir"], cwd, 10_000),
          );
          const repoCommonDir =
            commonDirRes.ok && commonDirRes.stdout.trim()
              ? realPathOrSelf(NodePath.resolve(cwd, commonDirRes.stdout.trim()))
              : null;
          const envSourceDirs = [cwd];
          if (repoCommonDir) {
            const mainCheckout = NodePath.dirname(repoCommonDir);
            if (mainCheckout !== realPathOrSelf(cwd)) {
              envSourceDirs.unshift(mainCheckout);
            }
          }
          const vpBin = envSourceDirs
            .map((dir) => NodePath.join(dir, "node_modules", ".bin", "vp"))
            .find((candidate) => NodeFS.existsSync(candidate));
          const isCueSelfDeploy = isSelfCueApp({ command, projectTitle });
          const preservePnpmNodeModules =
            Boolean(vpBin) ||
            envSourceDirs.some((dir) => NodeFS.existsSync(NodePath.join(dir, "pnpm-lock.yaml")));
          const cleanExcludes: string[] = [];
          if (preservePnpmNodeModules) {
            cleanExcludes.push("node_modules", "**/node_modules");
          }
          if (isCueSelfDeploy) {
            cleanExcludes.push("native/resource-monitor/target", "native/apple-speech/build");
          }

          const hasOrigin = yield* Effect.promise(() =>
            runCommand("git", ["remote", "get-url", "origin"], cwd, 10_000),
          );

          if (hasOrigin.ok) {
            yield* updateJob(jobId, { step: TrimmedNonEmptyString.make("Fetching origin…") });
            const fetched = yield* Effect.promise(() =>
              runCommand("git", ["fetch", "origin"], cwd),
            );
            if (!fetched.ok) {
              return yield* Effect.fail(
                `Not deployed. ${conciseError(fetched, "Could not fetch origin.")}`,
              );
            }

            baseBranch = yield* Effect.promise(() => resolveBaseBranch(cwd));
            const baseTip = yield* Effect.promise(() =>
              runCommand("git", ["rev-parse", "--verify", `origin/${baseBranch}^{commit}`], cwd),
            );
            if (!baseTip.ok || !baseTip.stdout) {
              return yield* Effect.fail(
                `Not deployed. ${conciseError(baseTip, `Could not find origin/${baseBranch}.`)}`,
              );
            }
            baseSha = baseTip.stdout;
            const baseRef = baseSha;
            const ancestorCheck = yield* Effect.promise(() =>
              runCommand("git", ["merge-base", "--is-ancestor", headSha, baseRef], cwd),
            );
            alreadyMerged = ancestorCheck.ok;

            yield* updateJob(jobId, {
              step: TrimmedNonEmptyString.make(
                alreadyMerged
                  ? "Preparing deploy workspace…"
                  : `Merging into ${baseBranch} locally…`,
              ),
            });
            yield* checkoutDeployWorktree(baseRef, repoCommonDir, cleanExcludes);
            runCwd = tmpDir;

            if (!alreadyMerged) {
              const merge = yield* Effect.promise(() =>
                runCommand("git", ["merge", "--no-edit", headSha], tmpDir),
              );
              if (!merge.ok) {
                const conflicted = yield* Effect.promise(() =>
                  runCommand("git", ["diff", "--name-only", "--diff-filter=U"], tmpDir, 15_000),
                );
                yield* Effect.promise(() =>
                  runCommand("git", ["merge", "--abort"], tmpDir, 15_000),
                );
                const files = conflicted.ok ? conflicted.stdout.split("\n").filter(Boolean) : [];
                const fileSummary =
                  files.length > 5
                    ? `${files.slice(0, 5).join(", ")} (+${files.length - 5} more)`
                    : files.join(", ");
                const reason =
                  files.length > 0
                    ? `Conflicts with newer work on ${baseBranch} in ${fileSummary}. Merge origin/${baseBranch} into this branch, fix them, then deploy again.`
                    : conciseError(merge, `Could not merge into ${baseBranch}.`);
                return yield* Effect.fail(`Not deployed. Merge to ${baseBranch} failed: ${reason}`);
              }
            }

            const tip = yield* Effect.promise(() =>
              runCommand("git", ["rev-parse", "HEAD"], tmpDir, 10_000),
            );
            mergedSha = tip.ok && tip.stdout ? tip.stdout : headSha;
          } else {
            yield* updateJob(jobId, {
              step: TrimmedNonEmptyString.make("Preparing deploy workspace…"),
            });
            yield* checkoutDeployWorktree(headSha, repoCommonDir, cleanExcludes);
            runCwd = tmpDir;
          }

          // Automatic deploys, and deploys that waited while another deploy shipped, skip a
          // build that would not change the deployed files. A fresh manual deploy always builds.
          if (projectId && mergedSha && (trigger === "auto" || waited)) {
            const stored = yield* releaseStateLock.withPermits(1)(
              Effect.sync(() => readReleaseState()),
            );
            const record = selectLatestDeployRecord(stored.deployments, projectId, branch);
            const deployedWhileQueued =
              record !== null && Date.parse(record.lastDeployedAt) >= Date.parse(input.queuedAt);
            const candidateSha = mergedSha;
            if (record && (trigger === "auto" || deployedWhileQueued)) {
              const check = yield* Effect.promise(() =>
                checkDeployedTreeCovers(cwd, record.lastDeployedSha, candidateSha),
              );
              if (check === "covered") {
                const summary = "Nothing new to deploy.";
                const finishedAt = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
                if (trigger === "manual") {
                  yield* notifyThread(
                    jobId,
                    threadId,
                    "completed",
                    summary,
                    "A deploy that finished while this one waited already shipped these changes.",
                  );
                }
                yield* updateJob(jobId, {
                  status: "succeeded",
                  step: TrimmedNonEmptyString.make("Already deployed"),
                  summary,
                  canRestart: false,
                  outcome,
                  finishedAt,
                });
                return;
              }
            }
          }

          // Carry over gitignored env files from the main checkout (or thread cwd) so deploys
          // keep local build config such as Cue Connect keys.
          for (const envName of [".env", ".env.local"]) {
            const dest = NodePath.join(tmpDir, envName);
            if (NodeFS.existsSync(dest)) continue;
            for (const dir of envSourceDirs) {
              const src = NodePath.join(dir, envName);
              if (NodeFS.existsSync(src)) {
                NodeFS.copyFileSync(src, dest);
                break;
              }
            }
          }

          const hasPkg = NodeFS.existsSync(NodePath.join(tmpDir, "package.json"));
          if (hasPkg) {
            const hasPnpmLock = NodeFS.existsSync(NodePath.join(tmpDir, "pnpm-lock.yaml"));
            const sourceNodeModules = envSourceDirs
              .map((dir) => NodePath.join(dir, "node_modules"))
              .find((candidate) => NodeFS.existsSync(candidate));
            if (vpBin) {
              const cueFiltered = supportsCueFilteredDeployInstall(tmpDir, command, projectTitle);
              const filterArgs = cueFiltered ? CUE_DEPLOY_INSTALL_FILTER_ARGS : [];
              const fingerprint = workspaceDepsHashPath
                ? yield* Effect.promise(() => computePnpmDepsFingerprint(tmpDir, "vp", filterArgs))
                : null;
              const storedFingerprint =
                workspaceDepsHashPath && NodeFS.existsSync(workspaceDepsHashPath)
                  ? NodeFS.readFileSync(workspaceDepsHashPath, "utf8").trim()
                  : null;
              const depsUpToDate =
                fingerprint !== null &&
                storedFingerprint === fingerprint &&
                NodeFS.existsSync(NodePath.join(tmpDir, "node_modules/.modules.yaml")) &&
                NodeFS.existsSync(NodePath.join(tmpDir, "node_modules/.bin/vp"));
              if (!depsUpToDate) {
                if (workspaceDepsHashPath) {
                  NodeFS.rmSync(workspaceDepsHashPath, { force: true });
                }
                yield* updateJob(jobId, {
                  step: TrimmedNonEmptyString.make("Linking dependencies in deploy workspace…"),
                });
                const installArgs = cueFiltered
                  ? ["i", "--frozen-lockfile", "--prefer-offline", ...filterArgs]
                  : ["i", "--prefer-offline"];
                const installed = yield* Effect.promise(() =>
                  runCommand(vpBin, installArgs, tmpDir, CMD_TIMEOUT_MS, undefined, {
                    VP_GIT_HOOKS: "0",
                  }),
                );
                if (!installed.ok) {
                  return yield* Effect.fail(
                    conciseError(installed, "Dependency install failed in deploy workspace."),
                  );
                }
                if (workspaceDepsHashPath && fingerprint) {
                  writeFileAtomic(workspaceDepsHashPath, `${fingerprint}\n`);
                }
              }
            } else if (hasPnpmLock) {
              const fingerprint = workspaceDepsHashPath
                ? yield* Effect.promise(() => computePnpmDepsFingerprint(tmpDir, "pnpm", []))
                : null;
              const storedFingerprint =
                workspaceDepsHashPath && NodeFS.existsSync(workspaceDepsHashPath)
                  ? NodeFS.readFileSync(workspaceDepsHashPath, "utf8").trim()
                  : null;
              const depsUpToDate =
                fingerprint !== null &&
                storedFingerprint === fingerprint &&
                NodeFS.existsSync(NodePath.join(tmpDir, "node_modules/.modules.yaml"));
              if (!depsUpToDate) {
                if (workspaceDepsHashPath) {
                  NodeFS.rmSync(workspaceDepsHashPath, { force: true });
                }
                yield* updateJob(jobId, {
                  step: TrimmedNonEmptyString.make("Installing dependencies in deploy workspace…"),
                });
                const installed = yield* Effect.promise(() =>
                  runCommand("pnpm", ["install", "--prefer-offline"], tmpDir),
                );
                if (!installed.ok) {
                  return yield* Effect.fail(
                    conciseError(installed, "Dependency install failed in deploy workspace."),
                  );
                }
                if (workspaceDepsHashPath && fingerprint) {
                  writeFileAtomic(workspaceDepsHashPath, `${fingerprint}\n`);
                }
              }
            } else if (sourceNodeModules) {
              ensureNodeModulesSymlink(sourceNodeModules, NodePath.join(tmpDir, "node_modules"));
            }
          }
        }

        // Build before pushing so a broken build never lands on origin/<baseBranch>.
        yield* updateJob(jobId, {
          step: TrimmedNonEmptyString.make(
            isAppInstall ? "Building & installing app…" : "Running deploy build…",
          ),
        });
        const buildStartedAtMs = Date.now();
        const runFork = Effect.runForkWith(yield* Effect.context<never>());
        const built = yield* Effect.promise(() =>
          runShell(command, runCwd, (liveLine) => {
            runFork(updateJob(jobId, { step: TrimmedNonEmptyString.make(liveLine) }));
          }),
        );
        if (!built.ok) {
          outcome = { ...outcome, build: "failed" };
          return yield* Effect.fail(conciseError(built, "Deploy command failed."));
        }
        outcome = { ...outcome, build: "succeeded" };

        const isMac = (yield* HostProcess.Platform) === "darwin";
        const isSelf = isSelfCueApp({ command, projectTitle });
        const detected =
          isMac && isAppInstall && !isSelf
            ? detectInstalledMacApp({
                stdout: built.stdout,
                stderr: built.stderr,
                projectTitle,
                command,
                startedAtMs,
              })
            : null;
        const bundle =
          isSelf && isMac && isAppInstall
            ? findInstalledAppForBaseline(projectTitle, true)
            : detected?.appPath;
        const bundleTime = bundle ? getBundleMtimeMs(bundle) : 0;
        appInstalled = bundleTime >= buildStartedAtMs;
        if (isAppInstall) {
          const installedSha =
            bundle && appInstalled
              ? yield* Effect.promise(() =>
                  readPlistCommitSha(NodePath.join(bundle, "Contents", "Info.plist")),
                )
              : null;
          outcome = {
            ...outcome,
            app: appInstalled ? "needs_restart" : "unverified",
            installedSha,
            runningSha: null,
          };
        }
        const builtLabel = appInstalled
          ? `Built and installed ${detected?.appName ?? projectTitle}`
          : isAppInstall
            ? "Built"
            : "Deployed";

        let merged: MergeOutcome | null = null;
        if (headSha && baseBranch !== null && baseSha !== null && mergedSha !== null) {
          const threadIdle = yield* isThreadIdle(threadId);
          const base = baseBranch;
          const builtFromBase = baseSha;
          let publishSha = mergedSha;
          let landedElsewhere = false;
          if (alreadyMerged) {
            outcome = { ...outcome, push: "not_needed" };
          } else {
            // Publish only the commit this build ran on. A build may add commits on top (such as
            // an upstream sync), but anything else leaves what it built unknown.
            const mergeSha = mergedSha;
            const builtHead = yield* Effect.promise(() =>
              runCommand("git", ["rev-parse", "HEAD"], tmpDir, 10_000),
            );
            const builtOnMerge =
              builtHead.ok &&
              (yield* Effect.promise(() => isAncestor(tmpDir, mergeSha, builtHead.stdout)));
            if (!builtOnMerge) {
              outcome = { ...outcome, push: "failed" };
              return yield* Effect.fail(
                `${builtLabel}, but not pushed to ${base}: the build moved its checkout off the merged commit, so what it built is unclear. Deploy again.`,
              );
            }
            const clean = yield* Effect.promise(() =>
              runCommand("git", ["diff", "--quiet", builtHead.stdout, "--"], tmpDir, 15_000),
            );
            if (!clean.ok) {
              outcome = { ...outcome, push: "failed" };
              return yield* Effect.fail(
                `${builtLabel}, but not pushed to ${base}: could not verify that tracked files match the built commit. Check whether the build modified source files.`,
              );
            }
            publishSha = builtHead.stdout;
            // Re-check the current base right before pushing: another deploy, merge or person
            // may have landed this work, or other work, while it built.
            yield* updateJob(jobId, { step: TrimmedNonEmptyString.make(`Checking ${base}…`) });
            const refetched = yield* Effect.promise(() =>
              runCommand("git", ["fetch", "origin"], cwd),
            );
            if (!refetched.ok) {
              outcome = { ...outcome, push: "failed" };
              return yield* Effect.fail(
                `${builtLabel}, but not pushed to ${base}: could not refresh origin. Check the remote and retry.`,
              );
            }
            const builtSha = publishSha;
            const currentBase = yield* Effect.promise(() =>
              runCommand("git", ["rev-parse", "--verify", `origin/${base}^{commit}`], cwd, 10_000),
            );
            const landed = yield* Effect.promise(() => isAncestor(cwd, headSha, `origin/${base}`));
            const baseCovered =
              currentBase.ok &&
              (currentBase.stdout === builtFromBase ||
                (yield* Effect.promise(() => isAncestor(cwd, currentBase.stdout, builtSha))));
            if (landed) {
              landedElsewhere = true;
              alreadyMerged = true;
              outcome = { ...outcome, push: "not_needed" };
            } else if (!baseCovered) {
              // Pushing a merge onto newer work would publish a combination nobody built.
              outcome = { ...outcome, push: "failed" };
              return yield* Effect.fail(
                `${builtLabel}, but not pushed to ${base}: newer commits landed there during the build, and this build did not include them. Deploy again to build them together.`,
              );
            } else {
              yield* updateJob(jobId, { step: TrimmedNonEmptyString.make(`Pushing to ${base}…`) });
              // A plain push of the exact built commit: the remote refuses it unless its tip is
              // still inside this build, even if the base moves after the check above.
              const pushed = yield* Effect.promise(() =>
                runCommand("git", ["push", "origin", `${builtSha}:refs/heads/${base}`], tmpDir),
              );
              if (!pushed.ok) {
                outcome = { ...outcome, push: "failed" };
                if (isBranchProtectionOrAuthError(pushed)) {
                  return yield* Effect.fail(
                    `${builtLabel}, but not pushed to ${base}: the remote rejected a direct push (protected branch or PR required). Open a pull request from ${branch} to land these commits.`,
                  );
                }
                if (isNonFastForwardError(pushed)) {
                  return yield* Effect.fail(
                    `${builtLabel}, but not pushed to ${base}: newer commits landed there during the build. Deploy again to include them.`,
                  );
                }
                return yield* Effect.fail(
                  `${builtLabel}, but not pushed to ${base}: ${conciseError(pushed, "push failed.")}`,
                );
              }
              outcome = { ...outcome, push: "succeeded" };
              yield* Effect.promise(() =>
                runCommand("git", ["update-ref", shippedRef, headSha], cwd, 15_000),
              );
              yield* Effect.promise(() =>
                fastForwardLocalBranch({
                  cwd,
                  branch: base,
                  sha: builtSha,
                  busyDir: threadIdle ? null : cwd,
                }),
              );
            }
          }

          // Push any local beta server-release tags stamped on the built commit (e.g.
          // v0.2.0-beta.N from update-cue.sh) now that it is safely on origin/<baseBranch>,
          // triggering remote Linux server archive builds on GitHub Actions.
          const headBetaTags = landedElsewhere
            ? null
            : yield* Effect.promise(() =>
                runCommand("git", ["tag", "--points-at", publishSha, "v*-beta.*"], tmpDir, 15_000),
              );
          if (headBetaTags?.ok && headBetaTags.stdout) {
            for (const tag of headBetaTags.stdout
              .split("\n")
              .map((line) => line.trim())
              .filter((line) => /^v\d+\.\d+\.\d+-beta\.\d+$/.test(line))) {
              const existsOnOrigin = yield* Effect.promise(() =>
                runCommand(
                  "git",
                  ["ls-remote", "--exit-code", "--tags", "origin", `refs/tags/${tag}`],
                  tmpDir,
                  15_000,
                ),
              );
              if (existsOnOrigin.code === 2) {
                const tagPush = yield* Effect.promise(() =>
                  runCommand("git", ["push", "origin", `refs/tags/${tag}`], tmpDir, 30_000),
                );
                if (!tagPush.ok) {
                  yield* Effect.logWarning("Failed to push beta server release tag.", {
                    tag,
                    stderr: tagPush.stderr,
                  });
                }
              } else if (!existsOnOrigin.ok) {
                yield* Effect.logWarning("Failed to check remote beta server release tag.", {
                  tag,
                  code: existsOnOrigin.code,
                  stderr: existsOnOrigin.stderr,
                });
              }
            }
          }

          // The built merge commit exists only locally when the work landed elsewhere meanwhile,
          // so the thread is not moved onto it.
          const refreshed = landedElsewhere
            ? false
            : yield* Effect.promise(() =>
                refreshThreadBranch({
                  cwd,
                  baseBranch: base,
                  headSha,
                  mergedSha: publishSha,
                  shippedRef,
                  threadIdle,
                }),
              );
          merged = {
            baseBranch: base,
            prUrl: null,
            alreadyMerged,
            mergedSha: publishSha,
            refreshed,
          };
        }

        const deployedAt = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
        const storedState = yield* releaseStateLock.withPermits(1)(
          Effect.sync(() => {
            if (headSha && projectId) {
              return recordDeployment({
                projectId,
                branch,
                headSha: merged?.refreshed ? merged.mergedSha : headSha,
                ...(merged ? { baseBranch: merged.baseBranch, baseHeadSha: merged.mergedSha } : {}),
                deployedAt,
                ...(bundle && appInstalled ? { appPath: bundle } : {}),
                isSelfApp: isSelf,
              });
            }
            return readReleaseState();
          }),
        );

        const storedPrefs = projectId ? storedState.prefs[projectId] : undefined;
        const autoRestartApp = isSelf ? false : (storedPrefs?.autoRestartApp ?? !isSelf);

        let summary = isAppInstall ? "Deployed. Please restart the app." : "Deployed cleanly.";
        let step = isAppInstall ? "Deployed · restart app" : "Deployed";
        let detail = `Ran: ${command}`;
        let autoRestarted = false;

        if (isAppInstall && !appInstalled) {
          summary = "Build finished. App installation and running version could not be verified.";
          step = "Built · installation unverified";
        }
        if (appInstalled && detected) {
          const installCutoffMs = Math.max(buildStartedAtMs, getBundleMtimeMs(detected.appPath));
          const alreadyRestartedByScript = yield* Effect.promise(() =>
            wasMacAppRestartedSince(detected.appPath, installCutoffMs),
          );
          if (alreadyRestartedByScript) {
            autoRestarted = true;
            summary = `Deployed and restarted ${detected.appName}.`;
            step = `Deployed · restarted ${detected.appName}`;
          } else if (autoRestartApp) {
            yield* updateJob(jobId, {
              step: TrimmedNonEmptyString.make(`Restarting ${detected.appName}…`),
            });
            const restarted = yield* Effect.promise(() => restartMacApp(detected.appPath));
            if (restarted.restarted) {
              autoRestarted = true;
              summary = `Deployed and restarted ${detected.appName}.`;
              step = `Deployed · restarted ${detected.appName}`;
            } else {
              outcome = { ...outcome, app: "restart_failed" };
              summary = `Deployed. Please restart ${detected.appName}.`;
              step = `Deployed · restart ${detected.appName}`;
              detail = `Ran: ${command}\nRestart note: ${restarted.detail}`;
            }
          }
        }
        if (autoRestarted) outcome = { ...outcome, app: "restarted" };
        if (isAppInstall) {
          if (bundle && outcome.installedSha && autoRestarted) {
            const runningSha = yield* Effect.promise(() =>
              runningBundleRevision(bundle, bundleTime, outcome.installedSha),
            );
            outcome = { ...outcome, runningSha };
          }
          detail += "\n" + describeAppRevisions(outcome);
        }

        if (merged && !merged.alreadyMerged) {
          summary = `Merged to ${merged.baseBranch}. ${summary}`;
          if (merged.prUrl) detail = `${detail}\nMerged: ${merged.prUrl}`;
        }

        const canRestart = appInstalled && !autoRestarted;
        const finishedAt = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
        yield* notifyThread(jobId, threadId, "completed", summary, detail);
        yield* updateJob(
          jobId,
          {
            status: "succeeded",
            step: TrimmedNonEmptyString.make(step),
            summary,
            canRestart,
            outcome,
            ...(merged?.prUrl ? { prUrl: merged.prUrl } : {}),
            finishedAt,
          },
          { isSelfApp: isSelf, mergedSha: merged?.mergedSha ?? mergedSha },
        );
      });

      yield* run.pipe(
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            const finishedAt = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
            const squashed = Cause.squash(cause);
            const reason =
              typeof squashed === "string"
                ? squashed
                : squashed instanceof Error
                  ? squashed.message
                  : String(squashed);
            const partial = outcome.build === "succeeded";
            yield* notifyThread(
              jobId,
              threadId,
              "failed",
              partial ? "Deploy only partly finished" : "Deploy failed",
              partial && isAppInstall ? reason + "\n" + describeAppRevisions(outcome) : reason,
            );
            yield* updateJob(jobId, {
              status: "failed",
              step: TrimmedNonEmptyString.make(partial ? "Not pushed" : "Deploy failed"),
              error: reason,
              canRestart: appInstalled,
              outcome,
              finishedAt,
            });
          }),
        ),
        Effect.ensuring(cleanup()),
      );
    });

    const start = Effect.fn("ReleaseService.start")(function* (input: ReleaseStartInput) {
      const shell = yield* threads
        .getThreadShell(input.threadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (!shell) {
        return yield* new TaskError({ message: "Thread not found." });
      }
      const projectOpt = yield* projects
        .get(shell.projectId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      const project = Option.isSome(projectOpt) ? projectOpt.value : null;
      const cwd = shell.worktreePath ?? project?.workspaceRoot ?? null;
      if (!cwd) {
        return yield* new TaskError({ message: "Project folder not found for this thread." });
      }

      const [branchResult, shaResult] = yield* Effect.promise(() =>
        Promise.all([
          // The same name the status check reports, also when a tag shares it.
          runCommand("git", ["branch", "--show-current"], cwd, 10_000),
          runCommand("git", ["rev-parse", "HEAD"], cwd, 10_000),
        ]),
      );
      const branch = branchResult.ok ? branchResult.stdout || "HEAD" : (shell.branch ?? "HEAD");
      const headSha = shaResult.ok && shaResult.stdout ? shaResult.stdout : null;

      if (input.kind === "merge" && !headSha) {
        return yield* new TaskError({ message: "This folder is not a git repository yet." });
      }

      if (headSha) {
        const dirtyFiles = yield* Effect.promise(() => listDirtyTrackedFiles(cwd));
        if (dirtyFiles.length > 0) {
          const preview = dirtyFiles.slice(0, 4).join(", ");
          const extra = dirtyFiles.length > 4 ? ` (+${dirtyFiles.length - 4} more)` : "";
          const action = input.kind === "merge" ? "merging" : "deploying";
          return yield* new TaskError({
            message: `Uncommitted changes in ${branch} (${preview}${extra}). Commit or stash your work before ${action}.`,
          });
        }
      }

      const resolvedDeploy =
        input.kind === "deploy"
          ? resolveDeployCommand({
              explicitCommand: input.command ?? null,
              projectScripts: project?.scripts,
              cwd,
            })
          : null;
      if (input.kind === "deploy" && !resolvedDeploy) {
        return yield* new TaskError({
          message:
            "No deploy or install script found for this project. Add a Deploy or Install script in Project settings.",
        });
      }

      const startedAtMs = Date.now();
      void sweepStaleReleaseDirs(startedAtMs);
      const now = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
      const jobId = TrimmedNonEmptyString.make(
        `rel:${input.kind}:${NodeCrypto.randomBytes(6).toString("hex")}`,
      );
      const trimmedThreadTitle = shell.title.trim();
      const job: ReleaseJob = {
        id: jobId,
        kind: input.kind,
        status: "running",
        threadId: input.threadId,
        threadTitle: trimmedThreadTitle ? trimmedThreadTitle.slice(0, 200) : null,
        projectId: project?.projectId ?? shell.projectId ?? null,
        projectTitle: TrimmedNonEmptyString.make(project?.title ?? shell.title),
        branch,
        headSha,
        step: TrimmedNonEmptyString.make(
          input.kind === "merge" ? "Starting merge to main…" : "Starting deploy…",
        ),
        summary: null,
        error: null,
        prUrl: null,
        startedAt: now,
        finishedAt: null,
      };

      const initialIsSelfApp =
        input.kind === "deploy" && resolvedDeploy
          ? isSelfCueApp({ command: resolvedDeploy.command, projectTitle: job.projectTitle })
          : false;

      // Atomically return an already-running (or just-succeeded) job for the same commit, or insert the new one.
      type InsertionResult =
        | { readonly existing: ReleaseJob; readonly snapshot: null }
        | { readonly existing: null; readonly snapshot: ReadonlyArray<ReleaseJob> };
      const insertion = yield* Ref.modify<
        ReadonlyMap<string, StoredReleaseJobEntry>,
        InsertionResult
      >(state, (current) => {
        for (const existing of current.values()) {
          const matchesCommit =
            existing.job.headSha === headSha ||
            (headSha !== null && existing.mergedSha === headSha);
          if (existing.job.kind !== input.kind || !matchesCommit) continue;
          const sameThread = existing.job.threadId === input.threadId;
          const sameProjectCommit =
            headSha !== null && job.projectId !== null && existing.job.projectId === job.projectId;
          if (existing.job.status === "running" && (sameThread || sameProjectCommit)) {
            return [{ existing: existing.job, snapshot: null } as const, current] as const;
          }
          if (
            existing.job.status === "succeeded" &&
            existing.job.outcome?.build !== "skipped" &&
            (sameThread || sameProjectCommit) &&
            existing.job.finishedAt !== null &&
            startedAtMs - Date.parse(existing.job.finishedAt) < 15_000
          ) {
            return [{ existing: existing.job, snapshot: null } as const, current] as const;
          }
        }
        const next = new Map(current);
        next.set(jobId, { job, isSelfApp: initialIsSelfApp });
        const ordered = sortJobEntries(next);
        return [
          { existing: null, snapshot: ordered.map((entry) => entry.job) } as const,
          new Map(ordered.map((entry) => [entry.job.id, entry])),
        ] as const;
      });
      if (insertion.existing !== null) {
        return insertion.existing;
      }
      yield* PubSub.publish(hub, insertion.snapshot);

      const lockKey = job.projectId ?? cwd;
      const lock = projectLock(lockKey);
      const inTurn = Effect.fn("ReleaseService.inTurn")(function* (
        effect: (waited: boolean) => Effect.Effect<void>,
      ) {
        const ran = yield* lock.withPermitsIfAvailable(1)(effect(false));
        if (Option.isSome(ran)) return;
        yield* enqueue(lockKey, jobId);
        yield* lock
          .withPermits(1)(Effect.andThen(dequeue(lockKey, jobId), effect(true)))
          .pipe(Effect.onInterrupt(() => dequeue(lockKey, jobId)));
      });

      if (input.kind === "merge" && headSha) {
        yield* Effect.forkDetach(
          inTurn(() =>
            executeMerge({
              jobId,
              threadId: input.threadId,
              cwd,
              projectTitle: job.projectTitle,
              headSha,
            }),
          ),
        );
      } else if (input.kind === "deploy" && resolvedDeploy) {
        yield* Effect.forkDetach(
          inTurn((waited) =>
            executeDeploy({
              jobId,
              threadId: input.threadId,
              projectId: job.projectId,
              branch: job.branch,
              startedAtMs,
              queuedAt: job.startedAt,
              cwd,
              projectTitle: job.projectTitle,
              queuedHeadSha: headSha,
              command: resolvedDeploy.command,
              isAppInstall: resolvedDeploy.isAppInstall,
              trigger: input.trigger ?? "manual",
              waited,
            }),
          ),
        );
      }

      return job;
    });

    const getDeployStatus = Effect.fn("ReleaseService.getDeployStatus")(function* (
      input: DeployStatusInput,
    ) {
      const shell = yield* threads
        .getThreadShell(input.threadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (!shell) {
        return yield* new TaskError({ message: "Thread not found." });
      }
      const projectOpt = yield* projects
        .get(shell.projectId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      const project = Option.isSome(projectOpt) ? projectOpt.value : null;
      const projectId = project?.projectId ?? shell.projectId ?? null;
      const cwd = shell.worktreePath ?? project?.workspaceRoot ?? null;
      const resolvedDeploy = cwd
        ? resolveDeployCommand({ projectScripts: project?.scripts, cwd })
        : null;
      const hasDeployScript = resolvedDeploy !== null;
      const projectTitle = project?.title ?? shell.title;
      const isSelfApp = isSelfCueApp({
        command: resolvedDeploy?.command ?? null,
        projectTitle,
      });

      const checkout = cwd ? yield* Effect.promise(() => readCheckoutState(cwd)) : null;
      const branch = checkout?.branch ?? shell.branch ?? "HEAD";
      const headSha = checkout?.headSha ?? null;

      const stored = yield* releaseStateLock.withPermits(1)(Effect.sync(() => readReleaseState()));
      const record = selectLatestDeployRecord(stored.deployments, projectId, branch);
      const savedPrefs = projectId ? stored.prefs[projectId] : undefined;
      const autoDeploy = savedPrefs?.autoDeploy ?? false;
      const effectiveAutoRestart = isSelfApp ? false : (savedPrefs?.autoRestartApp ?? !isSelfApp);

      let lastDeployedSha = record?.lastDeployedSha ?? null;
      let undeployedCommits = 0;

      // A dirty worktree cannot start a deploy yet, so do not advertise commits as ready to deploy.
      if (hasDeployScript && headSha && cwd && !checkout?.dirty) {
        const baseline = yield* Effect.promise(() =>
          resolveUndeployedCommits({
            cwd,
            headSha,
            projectTitle,
            isSelfApp,
            record,
          }),
        );
        lastDeployedSha = baseline.lastDeployedSha;
        undeployedCommits = baseline.undeployedCommits;
      }

      return {
        threadId: input.threadId,
        projectId,
        projectTitle,
        branch,
        headSha,
        lastDeployedSha,
        undeployedCommits,
        hasDeployScript,
        isSelfApp,
        autoDeploy,
        autoRestartApp: effectiveAutoRestart,
      };
    });

    const setProjectReleasePrefs = Effect.fn("ReleaseService.setProjectReleasePrefs")(function* (
      input: ProjectReleasePrefsInput,
    ) {
      const projectOpt = yield* projects
        .get(input.projectId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      const project = Option.isSome(projectOpt) ? projectOpt.value : null;
      const resolvedDeploy = project
        ? resolveDeployCommand({ projectScripts: project.scripts, cwd: project.workspaceRoot })
        : null;
      const isSelfApp = project
        ? isSelfCueApp({ command: resolvedDeploy?.command ?? null, projectTitle: project.title })
        : false;

      return yield* releaseStateLock.withPermits(1)(
        Effect.try({
          try: () => {
            const current = readReleaseState();
            const existing = current.prefs[input.projectId];
            const autoDeploy = input.autoDeploy ?? existing?.autoDeploy ?? false;
            const autoRestartApp = isSelfApp
              ? false
              : (input.autoRestartApp ?? existing?.autoRestartApp ?? !isSelfApp);
            writeReleaseState({
              deployments: current.deployments,
              prefs: {
                ...current.prefs,
                [input.projectId]: { autoDeploy, autoRestartApp },
              },
            });
            return {
              projectId: input.projectId,
              autoDeploy,
              autoRestartApp,
            };
          },
          catch: (error) =>
            new TaskError({
              message:
                error instanceof Error ? error.message : "Could not save project release prefs.",
            }),
        }),
      );
    });

    const dismiss = Effect.fn("ReleaseService.dismiss")(function* (id: string) {
      const key = id.trim();
      const result = yield* Ref.modify<
        ReadonlyMap<string, StoredReleaseJobEntry>,
        { readonly removed: boolean; readonly snapshot: ReadonlyArray<ReleaseJob> | null }
      >(state, (current) => {
        if (!current.has(key)) return [{ removed: false, snapshot: null }, current];
        const next = new Map(current);
        next.delete(key);
        return [{ removed: true, snapshot: sortJobEntries(next).map((entry) => entry.job) }, next];
      });
      if (result.snapshot !== null) {
        yield* PubSub.publish(hub, result.snapshot);
      }
      return result.removed;
    });

    const restartApp = Effect.fn("ReleaseService.restartApp")(function* (id: string) {
      const key = id.trim();
      const jobs = yield* Ref.get(state);
      const entry = jobs.get(key);
      if (!entry) {
        return yield* new TaskError({ message: "Release job not found." });
      }
      const { job } = entry;
      if (job.kind !== "deploy") {
        return yield* new TaskError({ message: "Only deployed apps can be restarted." });
      }
      const stored = yield* releaseStateLock.withPermits(1)(Effect.sync(() => readReleaseState()));
      const record = selectLatestDeployRecord(stored.deployments, job.projectId, job.branch);
      const target = resolveRestartAppTarget({
        projectTitle: job.projectTitle,
        jobIsSelfApp: entry.isSelfApp,
        record,
      });
      if (!target) {
        return yield* new TaskError({
          message: `Could not find installed ${job.projectTitle} app to restart.`,
        });
      }
      if (target.isSelfApp) {
        return yield* Effect.promise(() => restartSelfMacApp(target.appPath));
      }
      const result = yield* Effect.promise(() => restartMacApp(target.appPath));
      if (!result.restarted) {
        return yield* new TaskError({ message: result.detail });
      }
      const runningSha = yield* Effect.promise(() =>
        runningBundleRevision(
          target.appPath,
          getBundleMtimeMs(target.appPath),
          job.outcome?.installedSha,
        ),
      );
      const restartedOutcome = job.outcome
        ? { ...job.outcome, app: "restarted" as const, runningSha }
        : null;
      yield* updateJob(
        key,
        job.status === "succeeded"
          ? {
              status: job.status,
              canRestart: false,
              step: TrimmedNonEmptyString.make(`Deployed · restarted ${job.projectTitle}`),
              summary: `Deployed and restarted ${job.projectTitle}.`,
              ...(restartedOutcome ? { outcome: restartedOutcome } : {}),
            }
          : {
              status: job.status,
              canRestart: false,
              ...(restartedOutcome ? { outcome: restartedOutcome } : {}),
            },
      );
      return result;
    });

    const stream = Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(hub);
        const initial = yield* list;
        return Stream.concat(Stream.make(initial), Stream.fromSubscription(subscription));
      }),
    );

    return { list, start, dismiss, restartApp, stream, getDeployStatus, setProjectReleasePrefs };
  }),
);
