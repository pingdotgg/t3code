import type { OrchestrationV2TurnItem, RunId, ThreadPullRequestLink } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  isNetworkPath,
  isSameOrInsideProjectPath,
  normalizeProjectPathForComparison,
} from "@t3tools/shared/path";
import { repositoryPathFromRemoteUrl } from "@t3tools/source-control-core/server/SourceControlProvider";
import { parseGitRemoteHost } from "@t3tools/source-control-core/shared/definition";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as NodeOS from "node:os";

import * as ProcessRunner from "../processRunner.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import { unsetInheritedRepositoryEnv } from "../vcs/VcsProcess.ts";

export interface DetectedScratchRepository {
  readonly root: string;
  readonly host: string;
  readonly repository: string;
  readonly projectTitle: string;
}

interface ParsedOriginRemote {
  readonly host: string;
  readonly repository: string;
  readonly projectTitle: string;
}

const GITHUB_REMOTE_RE =
  /^(?:https:\/\/github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i;
const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:[\\/]/;
const POSIX_SHELL_EXECUTABLE_RE = /^(?:ba|z|da|k)?sh(?:\.exe)?$/i;
const POWERSHELL_EXECUTABLE_RE = /^(?:powershell|pwsh)(?:\.exe)?$/i;
const MAX_UNWRAP_DEPTH = 4;
const MAX_TURN_ITEMS = 2000;
const MAX_FILE_CHANGE_PATHS_PER_ITEM = 500;
const MAX_ANCESTOR_DEPTH = 128;
const MAX_GIT_CONFIG_BYTES = 256 * 1024;

const LOCAL_PATH = String.raw`(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))`;
const LOCATION_RE = new RegExp(
  String.raw`^(?:(?:cd|Set-Location|Push-Location)\s+(?:-LiteralPath\s+|-Path\s+)?|git\s+-C\s+|(?:npm|pnpm|bun)\s+--(?:prefix|dir|cwd)\s+)${LOCAL_PATH}`,
  "i",
);
const WORK_RE = new RegExp(
  String.raw`^(?:cd|Set-Location|Push-Location)\s+(?:-LiteralPath\s+|-Path\s+)?${LOCAL_PATH}\s*(?:;|&&)\s*(?:git\s+(?:commit|add|merge|rebase)|(?:npm|bun|pnpm|yarn|vp|cargo|go)\s+(?:run\s+)?(?:test|build|check|lint|typecheck)|node\s+--check|pytest|dotnet\s+(?:test|build))\b[^;&|\r\n]*$`,
  "i",
);
const DIRECT_RE = new RegExp(
  String.raw`^(?:git\s+-C\s+${LOCAL_PATH}\s+(?:commit|add|merge|rebase)|(?:npm|pnpm|bun)\s+--(?:prefix|dir|cwd)\s+${LOCAL_PATH}\s+(?:run\s+)?(?:test|build|check|lint|typecheck))\b[^;&|\r\n]*$`,
  "i",
);
const MULTI_ABS_PATH_RE = /(?:[A-Za-z]:[\\/]|(?<=[\s'"=])\/)/g;

/**
 * Default temporary-folder roots rejected as durable project targets.
 */
function defaultExcludedTempRoots(
  platform: NodeJS.Platform,
  tmpDir: string = NodeOS.tmpdir(),
): ReadonlyArray<string> {
  return platform === "win32" ? [tmpDir, "C:\\Temp"] : [tmpDir, "/tmp", "/var/tmp", "/dev/shm"];
}

/**
 * Spells a resolved workspace path through the user's home path when home is a symlink.
 */
export function spellPathViaHome(
  realRoot: string,
  homeDir: string,
  realHomeDir: string,
  pathApi: Path.Path,
): string {
  const normalizedHome = pathApi.resolve(homeDir);
  const normalizedRealHome = pathApi.resolve(realHomeDir);
  const normalizedRoot = pathApi.resolve(realRoot);
  if (!isSameOrInsideProjectPath(normalizedRealHome, normalizedRoot)) {
    return normalizedRoot;
  }
  const relative = pathApi.relative(normalizedRealHome, normalizedRoot);
  return relative === "" ? normalizedHome : pathApi.join(normalizedHome, relative);
}

/**
 * Splits a POSIX shell command string like Python `shlex.split(..., posix=True)`.
 */
function splitPosixShellWords(input: string): ReadonlyArray<string> | null {
  const tokens: Array<string> = [];
  let current = "";
  let hasToken = false;
  let quote: "'" | '"' | null = null;

  for (let index = 0; index < input.length; index++) {
    const char = input[index]!;
    if (quote === "'") {
      if (char === "'") {
        quote = null;
      } else {
        current += char;
      }
      continue;
    }
    if (quote === '"') {
      if (char === '"') {
        quote = null;
      } else if (char === "\\") {
        if (index + 1 >= input.length) return null;
        const next = input[index + 1]!;
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          current += next;
          index++;
        } else if (next === "\n") {
          index++;
        } else {
          current += "\\";
        }
      } else {
        current += char;
      }
      continue;
    }
    if (/\s/.test(char)) {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    hasToken = true;
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char === "\\") {
      if (index + 1 >= input.length) return null;
      const next = input[index + 1]!;
      if (next !== "\n") {
        current += next;
      }
      index++;
      continue;
    }
    current += char;
  }

  if (quote !== null) return null;
  if (hasToken) tokens.push(current);
  return tokens;
}

function commandBasename(executable: string): string {
  const unquoted =
    executable.length >= 2 &&
    ((executable.startsWith('"') && executable.endsWith('"')) ||
      (executable.startsWith("'") && executable.endsWith("'")))
      ? executable.slice(1, -1)
      : executable;
  const slashIndex = Math.max(unquoted.lastIndexOf("/"), unquoted.lastIndexOf("\\"));
  return slashIndex === -1 ? unquoted : unquoted.slice(slashIndex + 1);
}

function stripLeadingWrapperTokens(tokens: ReadonlyArray<string>): ReadonlyArray<string> | null {
  let index = 0;
  let strippedWrapper = false;
  while (index < tokens.length) {
    const head = commandBasename(tokens[index]!).toLowerCase();
    if (head === "env") {
      strippedWrapper = true;
      index++;
      while (index < tokens.length) {
        const token = tokens[index]!;
        if (token === "-i" || token === "-0" || token === "--ignore-environment") {
          index++;
          continue;
        }
        if (token === "-u" || token === "-C") {
          if (index + 1 >= tokens.length) return null;
          index += 2;
          continue;
        }
        if (token.startsWith("--unset=") || /^[^-\s][^=]*=/.test(token)) {
          index++;
          continue;
        }
        break;
      }
      continue;
    }
    if (head === "command") {
      strippedWrapper = true;
      index++;
      while (index < tokens.length && tokens[index] === "-p") {
        index++;
      }
      continue;
    }
    if (head === "exec") {
      strippedWrapper = true;
      index++;
      while (index < tokens.length) {
        const token = tokens[index]!;
        if (token === "-c" || token === "-l") {
          index++;
          continue;
        }
        if (token === "-a") {
          if (index + 1 >= tokens.length) return null;
          index += 2;
          continue;
        }
        break;
      }
      continue;
    }
    if (head === "sudo") {
      strippedWrapper = true;
      index++;
      while (
        index < tokens.length &&
        (tokens[index] === "-n" ||
          tokens[index] === "-E" ||
          tokens[index] === "-H" ||
          tokens[index] === "-P" ||
          tokens[index] === "-S" ||
          tokens[index] === "-k")
      ) {
        index++;
      }
      continue;
    }
    break;
  }
  return strippedWrapper ? tokens.slice(index) : tokens;
}

function unquotePowerShellPayload(rawPayload: string): string | null {
  const payload = rawPayload.trim();
  if (!payload) return null;
  if (payload.startsWith('"')) {
    // Try JSON-escaped form first, then scan raw Windows PowerShell double-quoted scripts.
    try {
      const parsed: unknown = JSON.parse(payload);
      if (typeof parsed === "string") {
        return parsed.trim();
      }
    } catch {
      // Fall through to character scan for unescaped backslashes such as `C:\Users\alice\repo`.
    }
    let output = "";
    for (let index = 1; index < payload.length; index++) {
      const char = payload[index]!;
      if (char === '"') {
        return index === payload.length - 1 ? output.trim() : null;
      }
      if (char === "`" || char === "\\") {
        if (index + 1 >= payload.length) return null;
        const next = payload[index + 1]!;
        if (next === '"' || next === char) {
          output += next;
          index++;
        } else {
          output += char;
        }
        continue;
      }
      output += char;
    }
    return null;
  }
  if (payload.startsWith("'")) {
    let output = "";
    for (let index = 1; index < payload.length; index++) {
      const char = payload[index]!;
      if (char === "'") {
        if (index + 1 < payload.length && payload[index + 1] === "'") {
          output += "'";
          index++;
          continue;
        }
        return index === payload.length - 1 ? output.trim() : null;
      }
      output += char;
    }
    return null;
  }
  return /[\r\n]/.test(payload) ? null : payload;
}

function unwrapPowerShellWrapper(command: string): string | undefined | null {
  const headMatch = /^("[^"]+"|'[^']+'|\S+)\s+([\s\S]+)$/.exec(command);
  if (!headMatch) return undefined;
  if (!POWERSHELL_EXECUTABLE_RE.test(commandBasename(headMatch[1]!))) {
    return undefined;
  }
  let rest = headMatch[2]!.trimStart();
  while (rest.length > 0) {
    const commandFlag = /^-(?:Command|c)(?=\s|$)/i.exec(rest);
    if (commandFlag) {
      return unquotePowerShellPayload(rest.slice(commandFlag[0].length));
    }
    const valFlag = /^-(?:ExecutionPolicy|ep)\s+\S+\s+/i.exec(rest);
    if (valFlag) {
      rest = rest.slice(valFlag[0].length);
      continue;
    }
    const boolFlag = /^-(?:NoProfile|NonInteractive|NoLogo|NoExit|Sta|Mta)\s+/i.exec(rest);
    if (boolFlag) {
      rest = rest.slice(boolFlag[0].length);
      continue;
    }
    return null;
  }
  return null;
}

function unwrapShellCommand(rawInput: string): string | null {
  let command = rawInput.trim();
  for (let depth = 0; depth < MAX_UNWRAP_DEPTH; depth++) {
    const powerShellResult = unwrapPowerShellWrapper(command);
    if (powerShellResult !== undefined) {
      if (powerShellResult === null) return null;
      if (powerShellResult === command) return command;
      command = powerShellResult;
      continue;
    }

    const argv = splitPosixShellWords(command);
    if (!argv || argv.length === 0) {
      return command;
    }
    const stripped = stripLeadingWrapperTokens(argv);
    if (stripped === null || stripped.length === 0) {
      return null;
    }
    if (POSIX_SHELL_EXECUTABLE_RE.test(commandBasename(stripped[0]!))) {
      const f1 = stripped[1];
      const f2 = stripped[2];
      let inner: string | undefined;
      if (stripped.length === 3 && (f1 === "-c" || f1 === "-lc" || f1 === "-cl")) {
        inner = stripped[2];
      } else if (
        stripped.length === 4 &&
        ((f1 === "-l" && f2 === "-c") || (f1 === "-c" && f2 === "-l"))
      ) {
        inner = stripped[3];
      } else {
        return null;
      }
      const next = inner!.trim();
      if (next === command) return command;
      command = next;
      continue;
    }
    return command;
  }
  return command;
}

function parseOriginRemote(rawUrl: string): ParsedOriginRemote | null {
  const url = rawUrl.trim();
  if (!url || /[\r\n]/.test(url)) return null;

  const githubMatch = GITHUB_REMOTE_RE.exec(url);
  if (githubMatch) {
    const repository = githubMatch[1]!;
    const projectTitle = repository.split("/").at(-1);
    return projectTitle ? { host: "github.com", repository, projectTitle } : null;
  }

  // Reject plaintext http/git, local file remotes, and embedded HTTPS userinfo.
  if (
    /^file:/i.test(url) ||
    /^http:\/\//i.test(url) ||
    /^git:\/\//i.test(url) ||
    /^https:\/\/[^/]*@/i.test(url)
  ) {
    return null;
  }
  const recognized = sourceControlDefinitions.recognizeRemote(url);
  if (!recognized || recognized.kind === "unknown") {
    return null;
  }
  const parsedHost = parseGitRemoteHost(url);
  const repository = repositoryPathFromRemoteUrl(url);
  if (!parsedHost || !repository || !repository.includes("/")) {
    return null;
  }
  const projectTitle = repository.split("/").filter(Boolean).at(-1);
  return projectTitle ? { host: parsedHost.host, repository, projectTitle } : null;
}

function hasParentTraversalSegment(target: string): boolean {
  return target.split(/[\\/]/).includes("..");
}

/**
 * Resolves existing symlinks while allowing non-existent leaves under an existing folder
 * (e.g. deleted files), rejecting dangling symlinks, non-NotFound errors, and unnormalized `..`
 * traversal over missing ancestors.
 */
const resolvePathStrictOrMissingLeaf = Effect.fn(
  "ScratchThreadRepoDetector.resolvePathStrictOrMissingLeaf",
)(function* (
  target: string,
  fileSystem: FileSystem.FileSystem,
  pathApi: Path.Path,
  depth = 0,
): Effect.fn.Return<string | null> {
  if (depth >= MAX_ANCESTOR_DEPTH) {
    return null;
  }
  const direct = yield* Effect.result(fileSystem.realPath(target));
  if (direct._tag === "Success") {
    return direct.success;
  }
  if (direct.failure.reason._tag !== "NotFound") {
    return null;
  }
  if (depth === 0 && hasParentTraversalSegment(target)) {
    return null;
  }
  const linkInfo = yield* Effect.result(fileSystem.lstat(target));
  if (linkInfo._tag === "Success" || linkInfo.failure.reason._tag !== "NotFound") {
    return null;
  }
  const parent = pathApi.dirname(target);
  if (parent === target) {
    return null;
  }
  const resolvedParent = yield* resolvePathStrictOrMissingLeaf(
    parent,
    fileSystem,
    pathApi,
    depth + 1,
  );
  return resolvedParent === null ? null : pathApi.join(resolvedParent, pathApi.basename(target));
});

const findGitCheckoutRoot = Effect.fn("ScratchThreadRepoDetector.findGitCheckoutRoot")(function* (
  rawPath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const pathApi = yield* Path.Path;
  const platform = yield* HostProcess.Platform;

  if (!rawPath || isNetworkPath(rawPath)) {
    return null;
  }
  if (platform === "win32") {
    if (!WINDOWS_DRIVE_PREFIX_RE.test(rawPath)) return null;
  } else if (!pathApi.isAbsolute(rawPath)) {
    return null;
  }

  const resolved = yield* resolvePathStrictOrMissingLeaf(rawPath, fileSystem, pathApi);
  if (resolved === null) {
    return null;
  }

  let current = resolved;
  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth++) {
    const hasGit = yield* Effect.result(fileSystem.lstat(pathApi.join(current, ".git")));
    if (hasGit._tag === "Success") {
      return current;
    }
    const parent = pathApi.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
  return null;
});

const hasSymlinkEscapeBelowEnclosingRepo = Effect.fn(
  "ScratchThreadRepoDetector.hasSymlinkEscapeBelowEnclosingRepo",
)(function* (rawPath: string, targetRoot: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const pathApi = yield* Path.Path;
  const targetKey = normalizeProjectPathForComparison(targetRoot);

  let cursor = pathApi.resolve(rawPath);
  let sawSymlinkBelow = false;
  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth++) {
    const stat = yield* Effect.result(fileSystem.lstat(cursor));
    if (stat._tag === "Success") {
      if (
        sawSymlinkBelow &&
        (stat.success.type === "Directory" || stat.success.type === "SymbolicLink")
      ) {
        const gitEntry = yield* Effect.result(fileSystem.lstat(pathApi.join(cursor, ".git")));
        if (gitEntry._tag === "Success") {
          const ancestorReal = yield* Effect.result(fileSystem.realPath(cursor));
          if (
            ancestorReal._tag === "Failure" ||
            normalizeProjectPathForComparison(ancestorReal.success) !== targetKey
          ) {
            return true;
          }
        }
      }
      if (stat.success.type === "SymbolicLink") {
        sawSymlinkBelow = true;
      }
    }
    const parent = pathApi.dirname(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }
  return false;
});

const findChangedFileCheckoutRoot = Effect.fn(
  "ScratchThreadRepoDetector.findChangedFileCheckoutRoot",
)(function* (rawPath: string, resolveCheckoutRoot: (path: string) => Effect.Effect<string | null>) {
  const pathApi = yield* Path.Path;
  if (hasParentTraversalSegment(rawPath)) {
    return null;
  }
  const parent = pathApi.dirname(rawPath);
  const parentRoot = yield* resolveCheckoutRoot(parent);
  if (parentRoot === null) {
    return null;
  }
  const targetRoot = yield* resolveCheckoutRoot(rawPath);
  if (targetRoot === null) {
    return null;
  }
  if (
    normalizeProjectPathForComparison(parentRoot) !== normalizeProjectPathForComparison(targetRoot)
  ) {
    return null;
  }
  if (yield* hasSymlinkEscapeBelowEnclosingRepo(rawPath, targetRoot)) {
    return null;
  }
  return targetRoot;
});

const readOriginRepository = Effect.fn("ScratchThreadRepoDetector.readOriginRepository")(function* (
  root: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const pathApi = yield* Path.Path;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const platform = yield* HostProcess.Platform;
  const inheritedEnv = yield* HostProcess.Environment;

  const gitDirPath = pathApi.join(root, ".git");
  const gitStat = yield* Effect.result(fileSystem.lstat(gitDirPath));
  if (gitStat._tag === "Failure" || gitStat.success.type !== "Directory") {
    return null;
  }
  const realGitDir = yield* Effect.result(fileSystem.realPath(gitDirPath));
  if (realGitDir._tag === "Failure" || !isSameOrInsideProjectPath(root, realGitDir.success)) {
    return null;
  }

  const configPath = pathApi.join(gitDirPath, "config");
  const configStat = yield* Effect.result(fileSystem.lstat(configPath));
  if (
    configStat._tag === "Failure" ||
    configStat.success.type !== "File" ||
    Number(configStat.success.size) <= 0 ||
    Number(configStat.success.size) > MAX_GIT_CONFIG_BYTES
  ) {
    return null;
  }
  const realConfig = yield* Effect.result(fileSystem.realPath(configPath));
  if (
    realConfig._tag === "Failure" ||
    !isSameOrInsideProjectPath(realGitDir.success, realConfig.success)
  ) {
    return null;
  }

  const result = yield* Effect.result(
    processRunner.run({
      command: "git",
      args: ["config", "--no-includes", "--file", configPath, "--get-all", "remote.origin.url"],
      env: unsetInheritedRepositoryEnv(inheritedEnv, platform),
      timeout: Duration.seconds(5),
      maxOutputBytes: 8192,
      outputMode: "truncate",
      timeoutBehavior: "timedOutResult",
    }),
  );

  if (
    result._tag === "Failure" ||
    result.success.timedOut ||
    result.success.stdoutTruncated ||
    result.success.stderrTruncated ||
    result.success.code !== 0
  ) {
    return null;
  }
  return parseOriginRemote(result.success.stdout);
});

/**
 * Inspects a scratch thread's turn items and linked PRs to see whether its work points
 * unambiguously to a single durable, non-worktree local Git repository with a hosted origin.
 */
export const detectScratchThreadRepository = Effect.fn(
  "ScratchThreadRepoDetector.detectScratchThreadRepository",
)(function* (input: {
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly latestRunId: RunId;
  readonly pullRequests?:
    | ReadonlyArray<Pick<ThreadPullRequestLink, "host" | "repository">>
    | undefined;
  readonly scratchRoot: string;
  readonly excludedTempRoots?: ReadonlyArray<string> | undefined;
  readonly isManagedWorktreePath?: ((candidate: string) => Effect.Effect<boolean>) | undefined;
}) {
  if (input.turnItems.length > MAX_TURN_ITEMS) {
    return null;
  }
  const fileSystem = yield* FileSystem.FileSystem;
  const pathApi = yield* Path.Path;
  const platform = yield* HostProcess.Platform;

  const checkoutRootCache = new Map<string, string | null>();
  const changedFileRootCache = new Map<string, string | null>();
  const resolveCheckoutRoot = (rawPath: string): Effect.Effect<string | null> =>
    checkoutRootCache.has(rawPath)
      ? Effect.succeed(checkoutRootCache.get(rawPath)!)
      : findGitCheckoutRoot(rawPath).pipe(
          Effect.tap((root) => Effect.sync(() => checkoutRootCache.set(rawPath, root))),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, pathApi),
          Effect.provideService(HostProcess.Platform, platform),
        );
  const resolveChangedFileRoot = (rawPath: string): Effect.Effect<string | null> =>
    changedFileRootCache.has(rawPath)
      ? Effect.succeed(changedFileRootCache.get(rawPath)!)
      : findChangedFileCheckoutRoot(rawPath, resolveCheckoutRoot).pipe(
          Effect.tap((root) => Effect.sync(() => changedFileRootCache.set(rawPath, root))),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, pathApi),
        );

  let uniqueRootKey: string | null = null;
  let uniqueRoot: string | null = null;
  const locations = new Map<string, string>();
  let hasCurrentWork = false;

  const recordWorkRoot = (root: string | null, isCurrentRun: boolean): boolean => {
    if (root === null) {
      return false;
    }
    const key = normalizeProjectPathForComparison(root);
    if (uniqueRootKey === null) {
      uniqueRootKey = key;
      uniqueRoot = root;
    } else if (uniqueRootKey !== key) {
      return false;
    }
    if (isCurrentRun) {
      hasCurrentWork = true;
    }
    return true;
  };

  for (const item of input.turnItems) {
    if (item.deferredWork !== undefined) {
      return null;
    }
    if (item.status !== "completed") {
      continue;
    }
    const isCurrentRun = item.runId === input.latestRunId;

    if (item.type === "file_change") {
      const changePaths = (item.changes ?? []).flatMap((change) =>
        change.oldPath ? [change.path, change.oldPath] : [change.path],
      );
      const targetPaths = changePaths.length > 0 ? changePaths : [item.fileName];
      if (targetPaths.length > MAX_FILE_CHANGE_PATHS_PER_ITEM) {
        return null;
      }
      for (const targetPath of new Set(targetPaths)) {
        const root = yield* resolveChangedFileRoot(targetPath);
        if (!recordWorkRoot(root, isCurrentRun)) {
          return null;
        }
      }
    } else if (item.type === "command_execution" && item.exitCode === 0) {
      const command = unwrapShellCommand(item.input);
      if (command === null) {
        continue;
      }
      const locationMatch = LOCATION_RE.exec(command);
      if (!locationMatch) {
        continue;
      }
      const absMatches = command.match(MULTI_ABS_PATH_RE);
      if (absMatches && absMatches.length > 1) {
        return null;
      }
      const targetName = locationMatch.slice(1).find((group) => group !== undefined);
      if (!targetName) {
        continue;
      }
      const candidateRoot = yield* resolveCheckoutRoot(targetName);
      const root =
        candidateRoot !== null &&
        !(yield* hasSymlinkEscapeBelowEnclosingRepo(targetName, candidateRoot).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, pathApi),
        ))
          ? candidateRoot
          : null;
      if (root !== null && isCurrentRun) {
        locations.set(normalizeProjectPathForComparison(root), root);
      }
      if (WORK_RE.test(command) || DIRECT_RE.test(command)) {
        if (!recordWorkRoot(root, isCurrentRun)) {
          return null;
        }
      }
    }
  }

  if (!hasCurrentWork || uniqueRootKey === null || uniqueRoot === null) {
    return null;
  }
  for (const locationKey of locations.keys()) {
    if (locationKey !== uniqueRootKey) {
      return null;
    }
  }

  const resolveOrSame = (target: string) =>
    fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => pathApi.resolve(target)));

  const realRoot = yield* resolveOrSame(uniqueRoot);
  const rawExclusions = [
    input.scratchRoot,
    ...(input.excludedTempRoots ?? defaultExcludedTempRoots(platform)),
  ];
  const resolvedExclusions = yield* Effect.forEach(rawExclusions, resolveOrSame);
  if (resolvedExclusions.some((folder) => isSameOrInsideProjectPath(folder, realRoot))) {
    return null;
  }

  if (input.isManagedWorktreePath && (yield* input.isManagedWorktreePath(realRoot))) {
    return null;
  }

  const remote = yield* readOriginRepository(realRoot);
  if (!remote) {
    return null;
  }

  const pullRequests = input.pullRequests ?? [];
  const matchesAllPullRequests = pullRequests.every(
    (pr) =>
      pr.host.toLowerCase() === remote.host.toLowerCase() &&
      pr.repository.toLowerCase() === remote.repository.toLowerCase(),
  );
  if (!matchesAllPullRequests) {
    return null;
  }

  return {
    root: realRoot,
    host: remote.host,
    repository: remote.repository,
    projectTitle: remote.projectTitle,
  } satisfies DetectedScratchRepository;
});
