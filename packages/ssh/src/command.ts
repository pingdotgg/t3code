import type { DesktopSshEnvironmentTarget } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  buildSshChildEnvironment,
  raceWithPromptAwareTimeout,
  type SshAuthOptions,
} from "./auth.ts";
import { SshCommandError, SshInvalidTargetError } from "./errors.ts";
import {
  baseSshArgs,
  buildSshHostSpecEffect,
  controlMasterArgs,
  hostKeyVerificationMessage,
  parseSshConfigOutput,
  parseSshResolveOutput,
  remoteStateKey,
  shellSingleQuote,
  sshTargetLogFields,
  targetConnectionKey,
} from "./target.ts";

export {
  baseSshArgs,
  buildSshHostSpecEffect,
  controlMasterArgs,
  parseSshResolveOutput,
  remoteStateKey,
  shellSingleQuote,
  sshTargetLogFields,
  targetConnectionKey,
};

const DEFAULT_SSH_COMMAND_TIMEOUT_MS = 60_000;
const MAX_SSH_ERROR_OUTPUT_LENGTH = 4_000;

/**
 * ssh is a real executable everywhere (`ssh.exe` on Windows), so it is always
 * spawned directly — cmd.exe shell mode would re-tokenize arguments such as
 * identity-file paths containing spaces.
 */
const sshCommandForPlatform = (platform: NodeJS.Platform): string =>
  platform === "win32" ? "ssh.exe" : "ssh";

export const resolveSshCommand = Effect.map(HostProcess.Platform, sshCommandForPlatform);

const encoder = new TextEncoder();

export interface SshCommandResult {
  readonly stdout: string;
  readonly stderr: string;
}

export interface RunSshCommandOptions extends SshAuthOptions {
  readonly preHostArgs?: ReadonlyArray<string>;
  readonly remoteCommandArgs?: ReadonlyArray<string>;
  readonly stdin?: string;
  readonly timeoutMs?: number;
  /** Keep the end of long failed-command stdout, where the final cause usually is. */
  readonly keepErrorOutputTail?: boolean;
}

export function getLastNonEmptyOutputLine(stdout: string): string | null {
  return (
    stdout
      .trim()
      .split(/\r?\n/u)
      .map((entry) => entry.trim())
      .findLast((entry) => entry.length > 0) ?? null
  );
}

interface SshCommandOutput {
  stdout: string;
  stderr: string;
}

// Appends as chunks arrive so a timeout can still report what was printed.
const collectProcessOutput = <E>(
  stream: Stream.Stream<Uint8Array, E>,
  output: SshCommandOutput,
  key: keyof SshCommandOutput,
): Effect.Effect<void, E> =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runForEach((chunk) =>
      Effect.sync(() => {
        output[key] += chunk;
      }),
    ),
  );

function redactSshErrorOutput(output: string, keepTail = false): string {
  const redacted = output.replace(
    /("(?:access_token|bearerToken|credential|pairingToken|token)"\s*:\s*")[^"]+(")/giu,
    "$1[redacted]$2",
  );
  if (redacted.length <= MAX_SSH_ERROR_OUTPUT_LENGTH) return redacted;
  return keepTail
    ? `[truncated]\n${redacted.slice(-MAX_SSH_ERROR_OUTPUT_LENGTH)}`
    : `${redacted.slice(0, MAX_SSH_ERROR_OUTPUT_LENGTH)}\n[truncated]`;
}

function normalizeSshErrorMessage(input: {
  readonly stdout?: string;
  readonly stderr: string;
  readonly fallbackMessage: string;
}): string {
  const cleanedStderr = input.stderr.trim();
  if (cleanedStderr.length > 0) {
    return cleanedStderr;
  }

  const cleanedStdout = input.stdout?.trim() ?? "";
  return cleanedStdout.length > 0 ? cleanedStdout : input.fallbackMessage;
}

function stdinStream(input: string | undefined) {
  return input === undefined ? Stream.empty : Stream.make(encoder.encode(input));
}

const runSshCommandInScope = Effect.fn("ssh/command.runSshCommand.inScope")(function* (
  target: DesktopSshEnvironmentTarget,
  input: RunSshCommandOptions,
  commandScope: Scope.Scope,
  output: SshCommandOutput,
): Effect.fn.Return<
  SshCommandResult,
  SshCommandError | SshInvalidTargetError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const hostSpec = yield* buildSshHostSpecEffect(target);
  input.askpass?.attachStderrReader(() => output.stderr);
  const environment = yield* buildSshChildEnvironment({
    ...(input.interactiveAuth === undefined ? {} : { interactiveAuth: input.interactiveAuth }),
    ...(input.askpass === undefined ? {} : { askpass: input.askpass }),
  }).pipe(
    Effect.mapError(
      (cause) =>
        new SshCommandError({
          command: ["ssh"],
          exitCode: null,
          stderr: "",
          message: "Failed to prepare SSH authentication helpers.",
          cause,
        }),
    ),
  );
  const args = [
    ...baseSshArgs(target, {
      batchMode: input.batchMode ?? (input.interactiveAuth ? "no" : "yes"),
    }),
    // Cold installs need a long command budget; a lost connection must fail sooner.
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
    ...(input.preHostArgs ?? []),
    "--",
    hostSpec,
    ...(input.remoteCommandArgs ?? []),
  ];
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const sshCommand = yield* resolveSshCommand;
  yield* Effect.logDebug("ssh.command.start", {
    ...sshTargetLogFields(target),
    command: [sshCommand, ...args],
    hasStdin: input.stdin !== undefined,
    timeoutMs: input.timeoutMs ?? DEFAULT_SSH_COMMAND_TIMEOUT_MS,
  });
  const child = yield* spawner
    .spawn(
      ChildProcess.make(sshCommand, args, {
        env: environment,
        extendEnv: true,
        forceKillAfter: "1 second",
        stdin: {
          stream: stdinStream(input.stdin),
          endOnDone: true,
        },
      }),
    )
    .pipe(
      Effect.provideService(Scope.Scope, commandScope),
      Effect.mapError(
        (cause) =>
          new SshCommandError({
            command: [sshCommand, ...args],
            exitCode: null,
            stderr: "",
            message:
              cause instanceof Error
                ? cause.message
                : `Failed to spawn SSH command for ${hostSpec}.`,
            cause,
          }),
      ),
    );

  const [, , exitCode] = yield* Effect.all(
    [
      collectProcessOutput(child.stdout, output, "stdout"),
      collectProcessOutput(child.stderr, output, "stderr"),
      child.exitCode.pipe(Effect.map(Number)),
    ],
    { concurrency: "unbounded" },
  ).pipe(
    Effect.mapError(
      (cause) =>
        new SshCommandError({
          command: ["ssh", ...args],
          exitCode: null,
          stderr: "",
          message:
            cause instanceof Error ? cause.message : `Failed to run SSH command for ${hostSpec}.`,
          cause,
        }),
    ),
  );

  const { stdout, stderr } = output;
  if (exitCode !== 0) {
    const diagnosticStdout = redactSshErrorOutput(stdout, input.keepErrorOutputTail);
    yield* Effect.logWarning("ssh.command.failed", {
      ...sshTargetLogFields(target),
      command: ["ssh", ...args],
      exitCode,
      stdout: diagnosticStdout,
      stderr,
    });
    return yield* new SshCommandError({
      command: ["ssh", ...args],
      exitCode,
      stdout: diagnosticStdout,
      stderr,
      message:
        hostKeyVerificationMessage({
          target,
          hostSpec,
          stderr,
          platform: yield* HostProcess.Platform,
        }) ??
        normalizeSshErrorMessage({
          stdout: diagnosticStdout,
          stderr,
          fallbackMessage: `SSH command failed for ${hostSpec} (exit ${exitCode}).`,
        }),
    });
  }

  yield* Effect.logDebug("ssh.command.succeeded", {
    ...sshTargetLogFields(target),
    command: ["ssh", ...args],
  });
  return { stdout, stderr };
});

export const runSshCommand = Effect.fn("ssh/command.runSshCommand")(function* (
  target: DesktopSshEnvironmentTarget,
  input: RunSshCommandOptions = {},
): Effect.fn.Return<
  SshCommandResult,
  SshCommandError | SshInvalidTargetError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const output: SshCommandOutput = { stdout: "", stderr: "" };
  const timeoutMs = input.timeoutMs ?? DEFAULT_SSH_COMMAND_TIMEOUT_MS;
  return yield* raceWithPromptAwareTimeout(
    Effect.scopedWith((commandScope) => runSshCommandInScope(target, input, commandScope, output)),
    timeoutMs,
    input.askpass,
  ).pipe(
    Effect.flatMap((result) =>
      Option.match(result, {
        onSome: Effect.succeed,
        // The enclosing operation owns the span for this inline handler.
        onNone: Effect.fnUntraced(function* () {
          const diagnosticStdout = redactSshErrorOutput(output.stdout, input.keepErrorOutputTail);
          const { stderr } = output;
          yield* Effect.logWarning("ssh.command.timedOut", {
            ...sshTargetLogFields(target),
            timeoutMs,
            remoteCommandArgs: input.remoteCommandArgs ?? [],
            preHostArgs: input.preHostArgs ?? [],
            hasStdin: input.stdin !== undefined,
            stdout: diagnosticStdout,
            stderr,
          });
          return yield* new SshCommandError({
            command: ["ssh"],
            exitCode: null,
            stdout: diagnosticStdout,
            stderr,
            message: `SSH command timed out after ${timeoutMs}ms.`,
          });
        }),
      }),
    ),
  );
});

export type ResolveSshTargetInput =
  | string
  | Pick<
      DesktopSshEnvironmentTarget,
      "alias" | "username" | "port" | "identityFile" | "certificateFile"
    >;

export const resolveSshTarget = Effect.fn("ssh/command.resolveSshTarget")(function* (
  input: ResolveSshTargetInput,
): Effect.fn.Return<
  DesktopSshEnvironmentTarget,
  SshCommandError | SshInvalidTargetError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const rawAlias = typeof input === "string" ? input : input.alias;
  const trimmedAlias = rawAlias.trim();
  if (trimmedAlias.length === 0) {
    return yield* new SshInvalidTargetError({ message: "SSH host alias is required." });
  }
  const probeTarget: DesktopSshEnvironmentTarget =
    typeof input === "string"
      ? { alias: trimmedAlias, hostname: trimmedAlias, username: null, port: null }
      : {
          alias: trimmedAlias,
          hostname: trimmedAlias,
          username: input.username,
          port: input.port,
          ...(input.identityFile ? { identityFile: input.identityFile } : {}),
          ...(input.certificateFile ? { certificateFile: input.certificateFile } : {}),
        };
  const explicitAuthFields = {
    ...(probeTarget.identityFile ? { identityFile: probeTarget.identityFile } : {}),
    ...(probeTarget.certificateFile ? { certificateFile: probeTarget.certificateFile } : {}),
  };

  yield* Effect.logDebug("ssh.target.resolve.start", sshTargetLogFields(probeTarget));
  return yield* runSshCommand(probeTarget, { preHostArgs: ["-G"] }).pipe(
    Effect.map((result) => ({
      ...parseSshResolveOutput(trimmedAlias, result.stdout),
      ...explicitAuthFields,
    })),
    Effect.tap((target) =>
      Effect.logDebug("ssh.target.resolve.succeeded", sshTargetLogFields(target)),
    ),
    Effect.catch((cause) =>
      Effect.logDebug("ssh.target.resolve.fallback", { alias: trimmedAlias, cause }).pipe(
        Effect.as(probeTarget),
      ),
    ),
  );
});

/** The control path of the user's signed-in ControlMaster for `target`, or null when none is live. */
export const findLiveControlPath = Effect.fn("ssh/command.findLiveControlPath")(function* (
  target: DesktopSshEnvironmentTarget,
): Effect.fn.Return<
  string | null,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const resolved = yield* runSshCommand(target, { preHostArgs: ["-G"] }).pipe(Effect.option);
  const controlPath = Option.isSome(resolved)
    ? parseSshConfigOutput(resolved.value.stdout).get("controlpath")
    : undefined;
  if (controlPath === undefined || controlPath === "none") {
    return null;
  }
  return yield* runSshCommand(target, {
    preHostArgs: [...controlMasterArgs(controlPath), "-O", "check"],
  }).pipe(
    Effect.as(controlPath),
    Effect.orElseSucceed(() => null),
  );
});
