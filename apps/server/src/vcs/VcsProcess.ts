import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  type VcsError,
  type VcsProcessErrorContext,
  type VcsProcessExitFailureKind,
  VcsProcessExitError,
  VcsProcessMissingExitCodeError,
  VcsProcessOutputLimitError,
  VcsProcessOutputReadError,
  VcsProcessSpawnError,
  VcsProcessStdinWriteError,
  VcsProcessTimeoutError,
} from "@t3tools/contracts/vcs";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type { SourceControlProcessInput } from "@t3tools/source-control-core/server/SourceControlHost";

import { gitCommandDuration, gitCommandsTotal, withMetrics } from "../observability/Metrics.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";

export interface VcsProcessInput {
  readonly operation: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly shell?: ProcessRunner.ProcessRunInput["shell"];
  readonly cwd: string;
  readonly spawnCwd?: string;
  readonly stdin?: string;
  readonly onStdoutChunk?: (chunk: Uint8Array) => void;
  readonly onSpawn?: () => void;
  readonly env?: NodeJS.ProcessEnv;
  readonly allowNonZeroExit?: boolean;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly outputMode?: ProcessRunner.ProcessRunInput["outputMode"];
  readonly appendTruncationMarker?: boolean;
  readonly classifyFailure?: SourceControlProcessInput["classifyFailure"];
  readonly notFoundDetail?: string;
  readonly concurrency?: SourceControlProcessInput["concurrency"];
}

export interface VcsProcessOutput {
  readonly exitCode: ChildProcessSpawner.ExitCode;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
  readonly stdoutInvalidUtf8?: boolean;
  readonly stderrInvalidUtf8?: boolean;
}

export class VcsProcess extends Context.Service<
  VcsProcess,
  {
    readonly run: (input: VcsProcessInput) => Effect.Effect<VcsProcessOutput, VcsError>;
  }
>()("t3/vcs/VcsProcess") {}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT_BYTES = 1_000_000;
const OUTPUT_TRUNCATED_MARKER = "\n\n[truncated]";
const VCS_PROCESS_CONCURRENCY = 8;
// Forge CLIs can take seconds per call; cap them together so git, checkpoints included, keeps slots.
const NON_GIT_PROCESS_CONCURRENCY = VCS_PROCESS_CONCURRENCY / 2;

/**
 * Background non-git calls, such as the pull request sync sweep's, get slots of their own and take
 * none from foreground reads or git.
 */
export const Background = Context.Reference<boolean>("t3/vcs/VcsProcess/Background", {
  defaultValue: () => false,
});

/** Set by background discovery so its Git commands run in their own small lane, not the user's. */
export const BackgroundGitWork = Context.Reference<boolean>("t3/vcs/BackgroundGitWork", {
  defaultValue: () => false,
});

/** CheckpointStore admits one preparation at a time and its Git commands run serially. */
export const CheckpointPreparation = Context.Reference<boolean>("t3/vcs/CheckpointPreparation", {
  defaultValue: () => false,
});

/** Shown to users when a Git command fails because another process holds the index lock. */
export const GIT_INDEX_LOCKED_DETAIL =
  "Git's index is locked. Wait for other Git operations to finish, then try again.";

export const CHECKPOINT_CAPTURE_OPERATION = "GitVcsDriver.checkpoints.captureCheckpoint";

export const WORKSPACE_GIT_HARDENED_CONFIG_ARGS = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.untrackedCache=false",
] as const;

// Caller operations are diagnostic strings; only known labels may become metric attributes.
const gitMetricOperations = new Set([
  CHECKPOINT_CAPTURE_OPERATION,
  "GitVcsDriver.checkpoints.deleteCheckpointRefs",
  "GitVcsDriver.checkpoints.diffCheckpoints",
  "GitVcsDriver.checkpoints.hasHeadCommit",
  "GitVcsDriver.checkpoints.listAuthoredPaths",
  "GitVcsDriver.checkpoints.resolveCheckpointCommit",
  "GitVcsDriver.checkpoints.resolveGitCommonDir",
  "GitVcsDriver.checkpoints.resolveHeadCommit",
  "GitVcsDriver.checkpoints.restoreCheckpoint",
  "GitVcsDriver.detectRepository",
  "GitVcsDriver.filterIgnoredPaths",
  "GitVcsDriver.initRepository",
  "GitVcsDriver.isInsideWorkTree",
  "GitVcsDriver.listRemotes",
  "GitVcsDriver.listWorkspaceFiles",
  "GitVcsDriver.resolveGitCommonDir",
]);

/**
 * Append after inherited entries without changing argv or the user's config.
 * Windows env keys ignore case: read the last spelling of the count so command overrides win,
 * then update every spelling because Node may keep any one.
 * Leave invalid counts untouched so Git reports them.
 */
const gitConfigEntriesEnv = (
  env: NodeJS.ProcessEnv,
  entries: ReadonlyArray<readonly [string, string]>,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv => {
  if (entries.length === 0) return {};
  const isWin = platform === "win32";
  let countKey: string | undefined;
  let extraCountKeys: string[] | undefined;
  for (const name in env) {
    if (isWin ? name.toUpperCase() === "GIT_CONFIG_COUNT" : name === "GIT_CONFIG_COUNT") {
      if (countKey !== undefined) {
        extraCountKeys ??= [countKey];
        extraCountKeys.push(name);
      }
      countKey = name;
    }
  }
  const resolvedCountKey = countKey ?? "GIT_CONFIG_COUNT";
  const inherited = countKey === undefined ? undefined : env[countKey];
  if (
    inherited !== undefined &&
    inherited !== "" &&
    // Match Git's strtoul count syntax, including whitespace, signs and non-negative -0.
    /^[ \t\r\n\v\f]*(?:\+?\d+|-0+)/.exec(inherited)?.[0] !== inherited
  ) {
    return {};
  }
  const count = inherited === undefined || inherited === "" ? 0 : Number.parseInt(inherited, 10);
  const nextCount = String(count + entries.length);
  const result: NodeJS.ProcessEnv = {};
  if (extraCountKeys !== undefined) {
    for (const name of extraCountKeys) {
      result[name] = nextCount;
    }
  } else {
    result[resolvedCountKey] = nextCount;
  }
  for (let i = 0; i < entries.length; i++) {
    const [key, value] = entries[i]!;
    result[`GIT_CONFIG_KEY_${count + i}`] = key;
    result[`GIT_CONFIG_VALUE_${count + i}`] = value;
  }
  return result;
};

export const gitConfigEnv = (
  env: NodeJS.ProcessEnv,
  key: string,
  value: string,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv => gitConfigEntriesEnv(env, [[key, value]], platform);

/**
 * A project can contain a fake bare repository whose config runs commands such as `core.fsmonitor`.
 * Require `--git-dir` or `GIT_DIR` to open bare repositories; Git before 2.38 ignores this setting.
 */
export const explicitBareRepositoryEnv = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) =>
  gitConfigEnv(env, "safe.bareRepository", "explicit", platform);

// A failing `gc --auto` (say, missing objects) reruns after every fetch and strands a full-size
// `tmp_pack_*` each time, so T3's frequent background Git calls could fill the disk.
const SERVER_GIT_CONFIG = [
  ["safe.bareRepository", "explicit"],
  ["maintenance.auto", "false"],
  ["gc.auto", "0"],
  // A fetch checks the HEAD of every worktree, and up to Git 2.43 it fails at one that is still
  // being made. Git before 2.41 ignores this setting.
  ["fetch.hideRefs", "worktrees"],
] as const;

// Git resolves remote names itself. URL-scoped helpers leave all other hosts alone.
function codeCommitConfig(mode: "named" | "default" | "blocked") {
  return ["git-codecommit", "git-codecommit-fips"].flatMap((prefix) => {
    const scope = `credential.https://${prefix}.*.amazonaws.com`;
    // A named profile overrides existing helpers. Otherwise let keychain credentials win.
    const helpers: Array<readonly [string, string]> =
      mode !== "default" ? [[scope + ".helper", ""]] : [];
    helpers.push(
      [
        scope + ".helper",
        mode === "blocked"
          ? "!f() { echo quit=true; }; f"
          : mode === "named"
            ? '!aws --no-cli-auto-prompt --profile="$T3_CODECOMMIT_PROFILE" codecommit credential-helper "$@"'
            : '!aws --no-cli-auto-prompt codecommit credential-helper "$@"',
      ],
      [scope + ".useHttpPath", "true"],
    );
    return helpers;
  });
}
const namedConfig = [...SERVER_GIT_CONFIG, ...codeCommitConfig("named")];
const defaultConfig = [...SERVER_GIT_CONFIG, ...codeCommitConfig("default")];
const blockedConfig = [...SERVER_GIT_CONFIG, ...codeCommitConfig("blocked")];
export function networkGit(args: readonly string[]) {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (["-c", "-C", "--git-dir", "--work-tree", "--namespace", "--config-env"].includes(arg)) {
      i++;
      continue;
    }
    if (arg.startsWith("-")) continue;
    if (arg === "remote") {
      const command = args[i + 1];
      return (
        command === "update" ||
        (command === "set-head" &&
          [args[i + 2], args[i + 3]].some((value) => value === "--auto" || value === "-a"))
      );
    }
    if (arg === "submodule") return args[i + 1] === "update";
    return ["clone", "fetch", "push", "pull", "ls-remote"].includes(arg);
  }
  return false;
}
export const serverGitConfigEnv = (
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  profile?: string | null,
) => {
  if (profile === undefined) return gitConfigEntriesEnv(env, SERVER_GIT_CONFIG, platform);
  if (profile === null) return gitConfigEntriesEnv(env, blockedConfig, platform);
  const selected = profile || env.AWS_PROFILE;
  return selected
    ? { ...gitConfigEntriesEnv(env, namedConfig, platform), T3_CODECOMMIT_PROFILE: selected }
    : gitConfigEntriesEnv(env, defaultConfig, platform);
};

/**
 * Stops Git's repository discovery at the T3 home, so No project folders under it never resolve
 * to a repository around it (say, after `git init ~`). Inherited ceilings still apply.
 */
export const ceilingDirectoriesEnv = (
  env: NodeJS.ProcessEnv,
  ceiling: string,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv => {
  const inherited = env.GIT_CEILING_DIRECTORIES;
  return {
    GIT_CEILING_DIRECTORIES: inherited
      ? `${ceiling}${platform === "win32" ? ";" : ":"}${inherited}`
      : ceiling,
  };
};

const REPOSITORY_SELECTORS = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
]);

/**
 * Unsets repository selectors the server inherited, such as a Git hook's `GIT_DIR`, so Git finds
 * the repository from cwd. Spread it before a command's own env, which may still set them.
 */
export const unsetInheritedRepositoryEnv = (
  inherited: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv => {
  const isWin = platform === "win32";
  const result: NodeJS.ProcessEnv = {};
  for (const name in inherited) {
    if (REPOSITORY_SELECTORS.has(isWin ? name.toUpperCase() : name)) {
      result[name] = undefined;
    }
  }
  return result;
};

const classifyNonZeroExit = (
  stderr: string,
  classifyFailure: VcsProcessInput["classifyFailure"],
): VcsProcessExitFailureKind => {
  const normalized = stderr.toLowerCase();
  const commandKind = classifyFailure?.(stderr) ?? null;

  if (
    commandKind === "authentication" ||
    normalized.includes("authentication failed") ||
    normalized.includes("not logged in") ||
    normalized.includes("no oauth token") ||
    normalized.includes("unauthorized")
  ) {
    return "authentication";
  }

  if (
    commandKind === "rate-limited" ||
    normalized.includes("api rate limit") ||
    normalized.includes("rate limit exceeded") ||
    normalized.includes("secondary rate limit") ||
    normalized.includes("too many requests") ||
    normalized.includes("http 429")
  ) {
    return "rate-limited";
  }

  return commandKind ?? "command-failed";
};

// Classify before discarding stderr; keep paths and process output out of errors.
const isTransientGitExit = (stderr: string) =>
  /unable to create [^\n]*\.lock['"]?: file exists/i.test(stderr) ||
  /(?:unable to stat|lstat\(|error: open\()[^\n]+: no such file or directory/i.test(stderr);

// On macOS, Git's fsync uses F_FULLFSYNC; writeout-only still uses fsync(2).
// Network mounts can reject F_FULLFSYNC. Ref writes omit errno, so retry their
// bare write error too; explicit unrelated errors remain failures.
// Linux writeout-only only starts writeback, so it must not use this fallback.
const FULL_FSYNC_ARG = "core.fsyncMethod=fsync";
const BATCH_FSYNC_ARG = "core.fsyncMethod=batch";
const WRITEOUT_ONLY_FSYNC_ARG = "core.fsyncMethod=writeout-only";
const canRetryFullFsync = (stderr: string) =>
  /fsync error on [^\r\n]+: operation not supported\r?$/im.test(stderr) ||
  /cannot update ref [^\r\n]+: couldn't write '[^\r\n]+\.lock'\r?$/im.test(stderr);

export const makeCodeCommitProfile = Effect.gen(function* () {
  const settings = yield* Effect.serviceOption(ServerSettingsService);
  if (Option.isNone(settings)) return Effect.succeed("");
  return settings.value.getSettings.pipe(
    Effect.map((value) => {
      const profile = value.sourceControlHosts["aws-codecommit"]?.profile;
      if (profile === undefined) return "";
      return typeof profile === "string" && !/^-|[\x00-\x1f]/u.test(profile.trim())
        ? profile.trim()
        : null;
    }),
    Effect.orElseSucceed(() => null),
  );
});

export const make = Effect.gen(function* () {
  const codeCommitProfile = yield* makeCodeCommitProfile;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const hostPlatform = yield* HostProcess.Platform;
  // Optional only so bare VcsProcess test harnesses build; the server always provides it.
  const baseDir = Option.map(
    yield* Effect.serviceOption(ServerConfig.ServerConfig),
    (config) => config.baseDir,
  );
  const vcsProcesses = yield* Semaphore.make(VCS_PROCESS_CONCURRENCY);
  const nonGitProcesses = yield* Semaphore.make(NON_GIT_PROCESS_CONCURRENCY);
  const backgroundProcesses = yield* Semaphore.make(NON_GIT_PROCESS_CONCURRENCY - 1);
  // Providers also run git directly, outside the Git driver's two background slots.
  const backgroundGitProcesses = yield* Semaphore.make(2);
  const keyedProcesses = new Map<string, Semaphore.Semaphore>();
  const keyedPermit = (concurrency: NonNullable<VcsProcessInput["concurrency"]>) => {
    let semaphore = keyedProcesses.get(concurrency.key);
    if (semaphore === undefined) {
      semaphore = Semaphore.makeUnsafe(concurrency.limit);
      keyedProcesses.set(concurrency.key, semaphore);
    }
    return semaphore.withPermits(1);
  };

  const spawn = Effect.fn("VcsProcess.spawn")(function* (
    input: VcsProcessInput,
    baseError: VcsProcessErrorContext,
  ) {
    const profile =
      input.command === "git" && networkGit(input.args) ? yield* codeCommitProfile : undefined;
    let failedExit = false;
    const execution = processRunner
      .run({
        command: input.command,
        args: input.args,
        ...(input.shell !== undefined ? { shell: input.shell } : {}),
        cwd: input.cwd,
        ...(input.spawnCwd !== undefined ? { spawnCwd: input.spawnCwd } : {}),
        ...(input.stdin !== undefined ? { stdin: input.stdin } : {}),
        ...(input.onStdoutChunk !== undefined ? { onStdoutChunk: input.onStdoutChunk } : {}),
        ...(input.onSpawn !== undefined ? { onSpawn: input.onSpawn } : {}),
        env: {
          ...(input.command === "git"
            ? unsetInheritedRepositoryEnv(process.env, hostPlatform)
            : {}),
          // Failures are read by English patterns; without LANG, macOS Git follows the system language.
          // LANGUAGE leaves LC_CTYPE, which hooks inherit, alone.
          ...(input.command === "git" ? { LANGUAGE: "C" } : {}),
          // glab can wait on gitlab.com for updates even on --version. Older releases
          // only read CHECK_UPDATE, while newer ones prefer GLAB_CHECK_UPDATE.
          // Its telemetry adds a request to the GitLab host for every command.
          ...(input.command === "glab"
            ? {
                CHECK_UPDATE: "false",
                GLAB_CHECK_UPDATE: "false",
                GLAB_SEND_TELEMETRY: "false",
              }
            : {}),
          ...input.env,
          ...serverGitConfigEnv({ ...process.env, ...input.env }, hostPlatform, profile),
          ...(input.command === "git" && Option.isSome(baseDir)
            ? ceilingDirectoriesEnv({ ...process.env, ...input.env }, baseDir.value, hostPlatform)
            : {}),
        },
        timeout: input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        maxOutputBytes: input.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
        outputMode: input.outputMode ?? "truncate",
        truncatedMarker: input.appendTruncationMarker ? OUTPUT_TRUNCATED_MARKER : "",
        timeoutBehavior: "error",
      })
      .pipe(
        Effect.tap((result) => {
          failedExit = result.code === null || (!input.allowNonZeroExit && result.code !== 0);
          return Effect.void;
        }),
        Effect.mapError(
          Match.valueTags({
            ProcessSpawnError: (error) =>
              VcsProcessSpawnError.fromProcessSpawnError(baseError, error),
            ProcessOutputLimitError: (error) =>
              new VcsProcessOutputLimitError({
                ...baseError,
                stream: error.stream,
                maxBytes: error.maxBytes,
                observedBytes: error.observedBytes,
              }),
            ProcessTimeoutError: (error) =>
              VcsProcessTimeoutError.fromProcessTimeoutError(baseError, error),
            ProcessStdinError: (error) =>
              new VcsProcessStdinWriteError({
                ...baseError,
                stdinBytes: error.stdinBytes,
                cause: error.cause,
              }),
            ProcessReadError: (error) =>
              new VcsProcessOutputReadError({
                ...baseError,
                stream: error.stream,
                cause: error.cause,
              }),
          }),
        ),
      );

    return yield* input.command === "git"
      ? execution.pipe(
          withMetrics({
            counter: gitCommandsTotal,
            timer: gitCommandDuration,
            attributes: {
              operation: gitMetricOperations.has(input.operation) ? input.operation : "other",
            },
            outcomeAttributes: (outcome) => ({
              outcome: outcome === "success" && failedExit ? "failure" : outcome,
            }),
          }),
        )
      : execution;
  });

  const runUnbounded = Effect.fn("VcsProcess.runUnbounded")(function* (input: VcsProcessInput) {
    const baseError = {
      operation: input.operation,
      command: input.command,
      cwd: input.cwd,
      argumentCount: input.args.length,
    };

    let result = yield* spawn(input, baseError);

    if (
      hostPlatform === "darwin" &&
      input.operation === CHECKPOINT_CAPTURE_OPERATION &&
      !input.allowNonZeroExit &&
      result.code !== null &&
      result.code !== 0 &&
      input.command === "git" &&
      (input.args.includes(FULL_FSYNC_ARG) || input.args.includes(BATCH_FSYNC_ARG)) &&
      canRetryFullFsync(result.stderr)
    ) {
      result = yield* spawn(
        {
          ...input,
          args: input.args.map((arg) =>
            arg === FULL_FSYNC_ARG || arg === BATCH_FSYNC_ARG ? WRITEOUT_ONLY_FSYNC_ARG : arg,
          ),
        },
        baseError,
      );
    }

    if (result.code === null) {
      return yield* new VcsProcessMissingExitCodeError(baseError);
    }

    if (!input.allowNonZeroExit && result.code !== 0) {
      const failureKind = classifyNonZeroExit(result.stderr, input.classifyFailure);
      const error = VcsProcessExitError.fromProcessExit(
        baseError,
        {
          exitCode: result.code,
          stderr: result.stderr,
          stderrTruncated: result.stderrTruncated,
        },
        failureKind,
        {
          retryable:
            input.command === "git" &&
            failureKind === "command-failed" &&
            isTransientGitExit(result.stderr),
          ...(input.notFoundDetail === undefined ? {} : { notFoundDetail: input.notFoundDetail }),
        },
      );
      if (
        input.command === "git" &&
        /^fatal: unable to create ['"][^\r\n]*[/\\]index\.lock['"]: file exists\.?$/im.test(
          result.stderr,
        )
      ) {
        return yield* new VcsProcessExitError({
          ...error,
          detail: GIT_INDEX_LOCKED_DETAIL,
        });
      }
      return yield* error;
    }

    return {
      exitCode: result.code,
      stdout: result.stdout,
      stderr: result.stderr,
      stdoutTruncated: result.stdoutTruncated,
      stderrTruncated: result.stderrTruncated,
      stdoutInvalidUtf8: result.stdoutInvalidUtf8 ?? false,
      stderrInvalidUtf8: result.stderrInvalidUtf8 ?? false,
    } satisfies VcsProcessOutput;
  });

  const run = Effect.fn("VcsProcess.run")(function* (input: VcsProcessInput) {
    // Even a background slot can block submit through a queued PR sweep's shared repository probe.
    if (input.command === "git" && (yield* CheckpointPreparation)) {
      return yield* runUnbounded(input);
    }
    const bounded = vcsProcesses.withPermits(1)(runUnbounded(input));
    if (
      input.command === "git" &&
      input.operation === CHECKPOINT_CAPTURE_OPERATION &&
      input.onStdoutChunk === undefined
    ) {
      return yield* bounded.pipe(
        Effect.tapError((error) =>
          Effect.logDebug("checkpoint Git command failed", {
            operation: input.operation,
            errorTag: error._tag,
          }),
        ),
        Effect.retry({
          times: 2,
          while: (error) => error._tag === "VcsProcessExitError" && error.retryable === true,
          schedule: Schedule.spaced(Duration.millis(75)),
        }),
      );
    }
    const background = input.command !== "git" && (yield* Background);
    const shared =
      input.command === "git"
        ? bounded
        : background
          ? runUnbounded(input)
          : nonGitProcesses.withPermits(1)(bounded);
    const keyed = input.concurrency === undefined ? shared : keyedPermit(input.concurrency)(shared);
    if (input.command === "git" && (yield* BackgroundGitWork))
      return yield* backgroundGitProcesses.withPermit(keyed);
    // Taken first, so a background call still waiting holds no keyed permit another call needs.
    return yield* background ? backgroundProcesses.withPermits(1)(keyed) : keyed;
  });

  return VcsProcess.of({ run });
});

export const layer = Layer.effect(VcsProcess, make).pipe(Layer.provide(ProcessRunner.layer));
