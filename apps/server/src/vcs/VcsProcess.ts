import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import { ChildProcessSpawner } from "effect/process";

import {
  type VcsError,
  type VcsProcessErrorContext,
  VcsProcessExitError,
  type VcsProcessExitFailureKind,
  VcsProcessMissingExitCodeError,
  VcsProcessOutputLimitError,
  VcsProcessOutputReadError,
  VcsProcessSpawnError,
  VcsProcessStdinWriteError,
  VcsProcessTimeoutError,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { routineSpan } from "@t3tools/shared/observability";
import type { SourceControlProcessInput } from "@t3tools/source-control-core/server/SourceControlHost";

import * as ServerConfig from "../config.ts";
import { outcomeFromExit } from "../observability/Attributes.ts";
import {
  gitCheckpointCommandDuration,
  gitCommandDuration,
  gitCommandsTotal,
  withMetrics,
} from "../observability/Metrics.ts";
import * as ProcessRunner from "../processRunner.ts";
import { checkpointSubcommand, makeCheckpointGitTrace } from "./checkpointGitTrace.ts";

export interface VcsProcessInput {
  readonly operation: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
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
  readonly routine?: boolean;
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

/** Shown to users when a Git command fails because another process holds the index lock. */
export const GIT_INDEX_LOCKED_DETAIL =
  "Git's index is locked. Wait for other Git operations to finish, then try again.";

export const CHECKPOINT_CAPTURE_OPERATION = "GitVcsDriver.checkpoints.captureCheckpoint";
const CHECKPOINT_CLEAN_HEAD_OPERATION = "GitVcsDriver.checkpoints.resolveCleanHead";
const SLOW_CHECKPOINT_GIT_MS = 1_000;

const checkpointGitStage = (subcommand: string, args: ReadonlyArray<string>) => {
  switch (subcommand) {
    case "read-tree":
    case "write-tree":
    case "commit-tree":
    case "update-ref":
      return subcommand;
    case "status":
    case "ls-files":
    case "sparse-checkout":
    case "update-index":
      return "inspect-index";
    case "add":
      return args.at(-1) === "-h" && !args.includes("--") ? "probe" : "stage";
    default:
      return "probe";
  }
};

type CheckpointGitStage = ReturnType<typeof checkpointGitStage>;

export const WORKSPACE_GIT_HARDENED_CONFIG_ARGS = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.untrackedCache=false",
] as const;

// Caller operations are diagnostic strings; only known labels may become metric attributes.
const gitMetricOperations = new Set([
  CHECKPOINT_CAPTURE_OPERATION,
  CHECKPOINT_CLEAN_HEAD_OPERATION,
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
 * Leave invalid counts untouched so Git reports them.
 */
export const gitConfigEnv = (
  env: NodeJS.ProcessEnv,
  key: string,
  value: string,
  _platform: NodeJS.Platform,
): NodeJS.ProcessEnv => {
  const inherited = env.GIT_CONFIG_COUNT;
  if (
    inherited !== undefined &&
    inherited !== "" &&
    // Match Git's strtoul count syntax, including whitespace, signs and non-negative -0.
    /^[ \t\r\n\v\f]*(?:\+?\d+|-0+)/.exec(inherited)?.[0] !== inherited
  ) {
    return {};
  }
  const count = inherited === undefined || inherited === "" ? 0 : Number.parseInt(inherited, 10);
  return {
    GIT_CONFIG_COUNT: String(count + 1),
    [`GIT_CONFIG_KEY_${count}`]: key,
    [`GIT_CONFIG_VALUE_${count}`]: value,
  };
};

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

export const serverGitConfigEnv = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => {
  const added: NodeJS.ProcessEnv = {};
  for (const [key, value] of SERVER_GIT_CONFIG) {
    Object.assign(added, gitConfigEnv({ ...env, ...added }, key, value, platform));
  }
  return added;
};

/**
 * Stops Git's repository discovery at the T3 home, so No project folders under it never resolve
 * to a repository around it (say, after `git init ~`). Inherited ceilings still apply.
 */
export const ceilingDirectoriesEnv = (
  env: NodeJS.ProcessEnv,
  ceiling: string,
): NodeJS.ProcessEnv => {
  const inherited = env.GIT_CEILING_DIRECTORIES;
  return {
    GIT_CEILING_DIRECTORIES: inherited ? `${ceiling}:${inherited}` : ceiling,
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
  _platform: NodeJS.Platform,
): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.keys(inherited)
      .filter((name) => REPOSITORY_SELECTORS.has(name))
      .map((name) => [name, undefined]),
  );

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

export const make = Effect.gen(function* () {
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
    trace?: ReturnType<typeof makeCheckpointGitTrace>,
    stage?: CheckpointGitStage,
  ) {
    if (input.routine === true) {
      yield* Effect.annotateCurrentSpan(routineSpan);
    }
    let failedExit = false;
    const processTrace = trace?.startProcess();
    const execution = processRunner
      .run({
        command: input.command,
        args: input.args,
        cwd: input.cwd,
        ...(input.spawnCwd !== undefined ? { spawnCwd: input.spawnCwd } : {}),
        ...(input.stdin !== undefined ? { stdin: input.stdin } : {}),
        ...(input.onStdoutChunk !== undefined ? { onStdoutChunk: input.onStdoutChunk } : {}),
        ...(input.onSpawn !== undefined ? { onSpawn: input.onSpawn } : {}),
        ...(processTrace ? { onFd3Chunk: processTrace.onChunk } : {}),
        env: {
          ...(input.command === "git"
            ? unsetInheritedRepositoryEnv(process.env, hostPlatform)
            : {}),
          // Failures are read by English patterns; without LANG, macOS Git follows the system language.
          // LANGUAGE leaves LC_CTYPE, which hooks inherit, alone.
          ...(input.command === "git" ? { LANGUAGE: "C" } : {}),
          ...input.env,
          ...(trace ? { GIT_TRACE2_EVENT: "3" } : {}),
          ...serverGitConfigEnv({ ...process.env, ...input.env }, hostPlatform),
          ...(input.command === "git" && Option.isSome(baseDir)
            ? ceilingDirectoriesEnv({ ...process.env, ...input.env }, baseDir.value)
            : {}),
        },
        timeout: input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        maxOutputBytes: input.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
        outputMode: input.outputMode ?? "truncate",
        truncatedMarker: input.appendTruncationMarker ? OUTPUT_TRUNCATED_MARKER : "",
        timeoutBehavior: "error",
        ...(input.routine === true ? { routine: true } : {}),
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

    const measured =
      input.command === "git"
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
    const traced = processTrace
      ? measured.pipe(Effect.ensuring(Effect.sync(processTrace.finish)))
      : measured;
    if (stage === undefined) return yield* traced;
    yield* Effect.annotateCurrentSpan("checkpoint.git_stage", stage);
    return yield* traced.pipe(
      withMetrics({ timer: gitCheckpointCommandDuration, attributes: { stage } }),
    );
  });

  // VcsProcess.run and VcsProcess.spawn already trace the outer call and child process execution.
  const runUnbounded = Effect.fnUntraced(function* (
    input: VcsProcessInput,
    trace?: ReturnType<typeof makeCheckpointGitTrace>,
    stage?: CheckpointGitStage,
  ) {
    const baseError = {
      operation: input.operation,
      command: input.command,
      cwd: input.cwd,
      argumentCount: input.args.length,
    };

    let result = yield* spawn(input, baseError, trace, stage);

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
        trace,
        stage,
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
    if (input.routine === true) {
      yield* Effect.annotateCurrentSpan(routineSpan);
    }
    const capture = input.operation === CHECKPOINT_CAPTURE_OPERATION;
    if (
      input.command === "git" &&
      (capture || input.operation === CHECKPOINT_CLEAN_HEAD_OPERATION)
    ) {
      const retryCapture = capture && input.onStdoutChunk === undefined;
      const subcommand = checkpointSubcommand(input.args);
      const stage = capture ? checkpointGitStage(subcommand, input.args) : undefined;
      yield* Effect.annotateCurrentSpan("git.subcommand", subcommand);
      const clock = yield* Clock.Clock;
      const now = () => Number(clock.currentTimeNanosUnsafe() / 1_000_000n);
      const attempt = Effect.suspend(() => {
        const start = now();
        let acquired: number | undefined;
        const trace = makeCheckpointGitTrace(() => clock.currentTimeMillisUnsafe());
        const bounded = vcsProcesses.withPermits(1)(
          Effect.suspend(() => {
            acquired = now();
            return runUnbounded(input, trace, stage);
          }),
        );
        const runAttempt =
          !retryCapture && input.concurrency ? keyedPermit(input.concurrency)(bounded) : bounded;
        return runAttempt.pipe(
          Effect.onExit((exit) =>
            Effect.gen(function* () {
              const end = now();
              const totalMs = end - start;
              const queueMs = (acquired ?? end) - start;
              const executionMs = acquired === undefined ? 0 : end - acquired;
              if (stage !== undefined) {
                yield* Effect.annotateCurrentSpan({
                  "checkpoint.git_stage": stage,
                  "checkpoint.git_permit_acquired": acquired !== undefined,
                  "checkpoint.git_permit_wait_ms": queueMs,
                  "checkpoint.git_execution_ms": executionMs,
                });
              }
              if (totalMs < SLOW_CHECKPOINT_GIT_MS) return;
              const timing = {
                subcommand,
                totalMs,
                queueMs,
                executionMs,
                ...(stage === undefined ? {} : { stage }),
                outcome: outcomeFromExit(exit),
                ...trace?.summary(),
              };
              yield* Effect.annotateCurrentSpan("git.slow_call", timing);
              yield* Effect.logWarning("slow checkpoint Git command", timing);
            }),
          ),
        );
      });
      if (!retryCapture) return yield* attempt;
      return yield* attempt.pipe(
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
    const bounded = vcsProcesses.withPermits(1)(runUnbounded(input));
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
