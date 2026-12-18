import type { DesktopSshEnvironmentTarget } from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { buildSshChildEnvironment, type SshAuthOptions } from "./auth.ts";
import { SshCommandError, SshInvalidTargetError } from "./errors.ts";

const DEFAULT_SSH_COMMAND_TIMEOUT_MS = 60_000;
const MAX_SSH_ERROR_OUTPUT_LENGTH = 4_000;
const MAX_SSH_COMMAND_OUTPUT_LENGTH = 4 * 1024 * 1024;

export const resolveSshCommand = Effect.succeed("ssh");

const encoder = new TextEncoder();

export interface SshCommandResult {
  readonly stdout: string;
  readonly stderr: string;
}

export interface RunSshCommandOptions extends SshAuthOptions {
  readonly preHostArgs?: ReadonlyArray<string>;
  readonly remoteCommandArgs?: ReadonlyArray<string>;
  readonly stdin?: string | Stream.Stream<Uint8Array, PlatformError.PlatformError>;
  readonly timeoutMs?: number;
  readonly onStderrLine?: (line: string) => void;
  /** Keep the end of long failed-command stdout, where the final cause usually is. */
  readonly keepErrorOutputTail?: boolean;
}

function parseSshConfigOutput(stdout: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const [key, ...rest] = trimmed.split(/\s+/u);
    if (!key || rest.length === 0 || values.has(key)) {
      continue;
    }
    values.set(key, rest.join(" ").trim());
  }
  return values;
}

export function parseSshResolveOutput(alias: string, stdout: string): DesktopSshEnvironmentTarget {
  const values = parseSshConfigOutput(stdout);

  const hostname = values.get("hostname")?.trim() || alias;
  const username = values.get("user")?.trim() || null;
  const rawPort = values.get("port")?.trim() ?? "";
  const parsedPort = Number.parseInt(rawPort, 10);

  return {
    alias,
    hostname,
    username,
    port: Number.isInteger(parsedPort) ? parsedPort : null,
  };
}

export function targetConnectionKey(target: DesktopSshEnvironmentTarget): string {
  return `${target.alias}\u0000${target.hostname}\u0000${target.username ?? ""}\u0000${target.port ?? ""}`;
}

export const remoteStateKey = Effect.fn("ssh/command.remoteStateKey")(function* (
  target: DesktopSshEnvironmentTarget,
): Effect.fn.Return<string, never, Digest.Digest> {
  const digestService = yield* Digest.Digest;
  const digest = yield* digestService.digest(
    Digest.sha256,
    encoder.encode(targetConnectionKey(target)),
  );
  return Hex.encode(digest).slice(0, 16);
});

function buildSshHostSpec(target: DesktopSshEnvironmentTarget): string {
  const destination = target.alias.trim() || target.hostname.trim();
  if (destination.length === 0) {
    throw new Error("SSH target is missing its alias/hostname.");
  }
  return target.username ? `${target.username}@${destination}` : destination;
}

export const buildSshHostSpecEffect = (
  target: DesktopSshEnvironmentTarget,
): Effect.Effect<string, SshInvalidTargetError> =>
  Effect.try({
    try: () => buildSshHostSpec(target),
    catch: (cause) =>
      new SshInvalidTargetError({
        message: cause instanceof Error ? cause.message : "SSH target is invalid.",
      }),
  });

export function baseSshArgs(
  target: DesktopSshEnvironmentTarget,
  input?: Pick<SshAuthOptions, "batchMode" | "passwordDestination">,
): string[] {
  return [
    "-o",
    `BatchMode=${input?.batchMode ?? "no"}`,
    ...(input?.passwordDestination === undefined
      ? []
      : [
          "-o",
          `HostName=${input.passwordDestination}`,
          "-o",
          "CanonicalizeHostname=no",
          "-o",
          "StrictHostKeyChecking=yes",
          "-o",
          "PreferredAuthentications=password",
          "-o",
          "NumberOfPasswordPrompts=1",
          "-o",
          "ControlPath=none",
        ]),
    "-o",
    "ConnectTimeout=10",
    // T3 always supplies its own remote command or only forwards ports, so a host
    // alias's RemoteCommand or RequestTTY must not hijack the session.
    "-o",
    "RemoteCommand=none",
    "-o",
    "RequestTTY=no",
    ...(target.port !== null || input?.passwordDestination !== undefined
      ? ["-p", String(target.port ?? 22)]
      : []),
  ];
}

// `-F none` keeps the user's configured forwards out of T3's requests, and ProxyCommand=false
// fails closed instead of dialing the host directly once the master is gone.
export function controlMasterArgs(controlPath: string): string[] {
  return ["-F", "none", "-o", `ControlPath=${controlPath}`, "-o", "ProxyCommand=false"];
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
  stdout: { text: string; truncated: boolean };
  stderr: { text: string; truncated: boolean };
}

const collectProcessOutput = <E>(
  stream: Stream.Stream<Uint8Array, E>,
  output: SshCommandOutput,
  key: keyof SshCommandOutput,
  keepTail: boolean,
  onLine?: (line: string) => void,
): Effect.Effect<void, E> => {
  const append = (text: string) => {
    const combined = output[key].text + text;
    output[key] = {
      text: keepTail
        ? combined.slice(-MAX_SSH_COMMAND_OUTPUT_LENGTH)
        : combined.slice(0, MAX_SSH_COMMAND_OUTPUT_LENGTH),
      truncated: output[key].truncated || combined.length > MAX_SSH_COMMAND_OUTPUT_LENGTH,
    };
  };
  let pending = "";
  return stream.pipe(
    Stream.decodeText(),
    Stream.runForEach((chunk) =>
      Effect.sync(() => {
        if (onLine === undefined) return append(chunk);
        const lines = (pending + chunk).split("\n");
        pending = lines.pop() ?? "";
        for (const line of lines) {
          if (line.startsWith("T3_INSTALL_PROGRESS:")) onLine(line.trimEnd());
          else append(`${line}\n`);
        }
        if (pending.length > 256) {
          append(pending);
          pending = "";
        }
      }),
    ),
    Effect.andThen(Effect.sync(() => append(pending))),
  );
};

function redactSshErrorOutput(
  output: { text: string; truncated: boolean },
  keepTail = false,
): string {
  // A clipped first line can start inside a credential value, without its redaction key.
  const text =
    output.truncated && keepTail
      ? output.text.slice(output.text.indexOf("\n") + 1 || output.text.length)
      : output.text;
  const redacted = text.replace(
    /("(?:access_token|bearerToken|credential|pairingToken|token)"\s*:\s*")[^"]*("|$)/giu,
    "$1[redacted]$2",
  );
  if (redacted.length <= MAX_SSH_ERROR_OUTPUT_LENGTH && !output.truncated) return redacted;
  return keepTail
    ? `[truncated]\n${redacted.slice(-MAX_SSH_ERROR_OUTPUT_LENGTH)}`
    : `${redacted.slice(0, MAX_SSH_ERROR_OUTPUT_LENGTH)}\n[truncated]`;
}

export function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

const SAFE_SHELL_ARG = /^[\w@%+=:,./-]+$/u;

function terminalArg(value: string): string {
  if (SAFE_SHELL_ARG.test(value)) return value;
  return shellSingleQuote(value);
}

// ssh prints this for unknown and changed host keys when it cannot ask. The app
// never answers host key prompts, so the user checks the fingerprint in a terminal.
function hostKeyVerificationMessage(input: {
  readonly target: DesktopSshEnvironmentTarget;
  readonly hostSpec: string;
  readonly stderr: string;
}): string | null {
  const { target, hostSpec, stderr } = input;
  if (!stderr.includes("Host key verification failed")) return null;
  const command = [
    "ssh",
    ...(target.port !== null ? ["-p", String(target.port)] : []),
    ...(hostSpec.startsWith("-") ? ["--"] : []),
    hostSpec,
  ]
    .map(terminalArg)
    .join(" ");
  const guidance = stderr.includes("REMOTE HOST IDENTIFICATION HAS CHANGED")
    ? `The host key for ${hostSpec} has changed since it was trusted. Only if you expect this change, remove the old key with the \`ssh-keygen -R\` command in the output below, run \`${command}\` in a terminal, check that the new host key fingerprint is the one you expect, then try again.`
    : `SSH could not verify the host key for ${hostSpec}. Run \`${command}\` in a terminal, check that the host key fingerprint is the one you expect, then try again.`;
  return `${guidance}\n\n${stderr.trim()}`;
}

// OpenSSH 10 prepends this advisory banner to stderr; keep real failure details on line 1.
const OPENSSH_POST_QUANTUM_ADVISORY_PREFIXES = [
  "** WARNING: connection is not using a post-quantum key exchange algorithm.",
  '** This session may be vulnerable to "store now, decrypt later" attacks.',
  "** The server may need to be upgraded. See https://openssh.com/pq.html",
] as const;

export function stripOpenSshAdvisories(stderr: string): string {
  return stderr
    .split(/\r?\n/u)
    .filter(
      (line) =>
        !OPENSSH_POST_QUANTUM_ADVISORY_PREFIXES.some((prefix) =>
          line.trimStart().startsWith(prefix),
        ),
    )
    .join("\n")
    .trim();
}

function normalizeSshErrorMessage(input: {
  readonly stdout?: string;
  readonly stderr: string;
  readonly fallbackMessage: string;
}): string {
  const cleanedStderr = stripOpenSshAdvisories(input.stderr);
  if (cleanedStderr.length > 0) {
    return cleanedStderr;
  }

  const cleanedStdout = input.stdout?.trim() ?? "";
  if (cleanedStdout.length > 0) {
    return cleanedStdout;
  }

  const rawStderr = input.stderr.trim();
  return rawStderr.length > 0 ? rawStderr : input.fallbackMessage;
}

export function sshTargetLogFields(target: DesktopSshEnvironmentTarget) {
  return {
    alias: target.alias,
    hostname: target.hostname,
    username: target.username,
    port: target.port,
  };
}

function stdinStream(input: RunSshCommandOptions["stdin"]) {
  return input === undefined
    ? Stream.empty
    : typeof input === "string"
      ? Stream.make(encoder.encode(input))
      : input;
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
  const environment = yield* buildSshChildEnvironment({
    ...(input.interactiveAuth === undefined ? {} : { interactiveAuth: input.interactiveAuth }),
    ...(input.authSecret === undefined ? {} : { authSecret: input.authSecret }),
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
      ...(input.passwordDestination === undefined
        ? {}
        : { passwordDestination: input.passwordDestination }),
    }),
    // Cold installs need a long command budget; a lost connection must fail sooner (~20s).
    "-o",
    "ServerAliveInterval=10",
    "-o",
    "ServerAliveCountMax=2",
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
      collectProcessOutput(child.stdout, output, "stdout", input.keepErrorOutputTail ?? false),
      collectProcessOutput(
        child.stderr,
        output,
        "stderr",
        input.keepErrorOutputTail ?? false,
        input.onStderrLine,
      ),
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
    const diagnosticStderr = redactSshErrorOutput(stderr, input.keepErrorOutputTail);
    yield* Effect.logWarning("ssh.command.failed", {
      ...sshTargetLogFields(target),
      command: ["ssh", ...args],
      exitCode,
      stdout: diagnosticStdout,
      stderr: diagnosticStderr,
    });
    return yield* new SshCommandError({
      command: ["ssh", ...args],
      exitCode,
      stdout: diagnosticStdout,
      stderr: diagnosticStderr,
      message:
        hostKeyVerificationMessage({
          target,
          hostSpec,
          stderr: diagnosticStderr,
        }) ??
        normalizeSshErrorMessage({
          stdout: diagnosticStdout,
          stderr: diagnosticStderr,
          fallbackMessage: `SSH command failed for ${hostSpec} (exit ${exitCode}).`,
        }),
    });
  }

  if (stdout.truncated || stderr.truncated) {
    return yield* new SshCommandError({
      command: ["ssh", ...args],
      exitCode,
      stderr: "",
      message: "SSH command exceeded the output limit.",
    });
  }

  yield* Effect.logDebug("ssh.command.succeeded", {
    ...sshTargetLogFields(target),
    command: ["ssh", ...args],
  });
  return { stdout: stdout.text, stderr: stderr.text };
});

export const runSshCommand = Effect.fn("ssh/command.runSshCommand")(function* (
  target: DesktopSshEnvironmentTarget,
  input: RunSshCommandOptions = {},
): Effect.fn.Return<
  SshCommandResult,
  SshCommandError | SshInvalidTargetError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const output: SshCommandOutput = {
    stdout: { text: "", truncated: false },
    stderr: { text: "", truncated: false },
  };
  return yield* Effect.scopedWith((commandScope) =>
    runSshCommandInScope(target, input, commandScope, output),
  ).pipe(
    Effect.timeoutOption(Duration.millis(input.timeoutMs ?? DEFAULT_SSH_COMMAND_TIMEOUT_MS)),
    Effect.flatMap((result) =>
      Option.match(result, {
        onSome: Effect.succeed,
        // The enclosing operation owns the span for this inline handler.
        onNone: Effect.fnUntraced(function* () {
          const diagnosticStdout = redactSshErrorOutput(output.stdout, input.keepErrorOutputTail);
          const stderr = redactSshErrorOutput(output.stderr, input.keepErrorOutputTail);
          yield* Effect.logWarning("ssh.command.timedOut", {
            ...sshTargetLogFields(target),
            timeoutMs: input.timeoutMs ?? DEFAULT_SSH_COMMAND_TIMEOUT_MS,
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
            message: `SSH command timed out after ${input.timeoutMs ?? DEFAULT_SSH_COMMAND_TIMEOUT_MS}ms.`,
          });
        }),
      }),
    ),
  );
});

export const resolveSshTarget = Effect.fn("ssh/command.resolveSshTarget")(function* (
  alias: string,
): Effect.fn.Return<
  DesktopSshEnvironmentTarget,
  SshCommandError | SshInvalidTargetError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const trimmedAlias = alias.trim();
  if (trimmedAlias.length === 0) {
    return yield* new SshInvalidTargetError({ message: "SSH host alias is required." });
  }

  yield* Effect.logDebug("ssh.target.resolve.start", { alias: trimmedAlias });
  return yield* runSshCommand(
    {
      alias: trimmedAlias,
      hostname: trimmedAlias,
      username: null,
      port: null,
    },
    { preHostArgs: ["-G"] },
  ).pipe(
    Effect.map((result) => parseSshResolveOutput(trimmedAlias, result.stdout)),
    Effect.tap((target) =>
      Effect.logDebug("ssh.target.resolve.succeeded", sshTargetLogFields(target)),
    ),
    Effect.catch((cause) =>
      Effect.logDebug("ssh.target.resolve.fallback", { alias: trimmedAlias, cause }).pipe(
        Effect.as({
          alias: trimmedAlias,
          hostname: trimmedAlias,
          username: null,
          port: null,
        }),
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
