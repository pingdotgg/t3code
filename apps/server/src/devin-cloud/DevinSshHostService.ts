// oxlint-disable effecttsgo/global-timers -- the plain child-process runner owns its kill grace and timeout race
// oxlint-disable-next-line effecttsgo/node-builtin-import -- system ssh is a child process with an args array, never a shell
import * as NodeChildProcess from "node:child_process";

import type { DevinSshHost } from "@t3tools/contracts/devinCloud";
import { baseSshArgs, shellSingleQuote } from "@t3tools/ssh/command";
import { buildAgentContext } from "@t3tools/srp-engine/engine";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ServerSettings from "../serverSettings.ts";
import {
  acceptDevinCloudProposal,
  gateDevinCloudProposal,
  type DevinCloudGateVerdict,
} from "./DevinCloudGate.ts";

/**
 * Third plane (SRP by Marcus Frossard Teixeira): system `ssh` runs
 * the host's own `devin -p` under its own login; no REH, no host
 * credential read. ACP here is provider-bound, so no mid-session
 * messaging: one instruction, its output, and the gated diff.
 */

export type DevinSshSessionStatus = "running" | "completed" | "failed" | "terminated";

export interface DevinSshSession {
  readonly sessionId: string;
  readonly hostId: string;
  readonly status: DevinSshSessionStatus;
  readonly remoteCwd?: string | undefined;
  readonly startedAt: string;
  readonly finishedAt?: string | undefined;
  readonly exitCode?: number | undefined;
  readonly output: string;
  readonly error?: string | undefined;
}

export interface DevinSshTestHostResult {
  readonly hostId: string;
  readonly ok: boolean;
  readonly devinVersion?: string | undefined;
  readonly authStatus?: string | undefined;
  readonly detail: string;
}

export interface DevinSshGateResult {
  readonly verdict: DevinCloudGateVerdict;
  readonly diff: string;
  readonly diffTruncated: boolean;
  readonly accepted: boolean;
}

export class DevinSshError extends Schema.TaggedError<DevinSshError>()("DevinSshError", {
  operation: Schema.String,
  detail: Schema.String,
}) {
  override get message(): string {
    return `Devin SSH ${this.operation} failed: ${this.detail}`;
  }
}

/** One ssh child process. Mockable: tests inject a fake runner. */
export interface SshRunInput {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly stdin?: string | undefined;
  readonly onOutput?: ((chunk: string) => void) | undefined;
}

export interface SshRunResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface SshRunHandle {
  readonly done: Promise<SshRunResult>;
  readonly kill: () => void;
}

export type SshRunner = (input: SshRunInput) => SshRunHandle;

const MAX_COLLECTED_CHARS = 4_000_000;
const MAX_SESSION_OUTPUT_CHARS = 200_000;
const MAX_WIRE_DIFF_CHARS = 512_000;
const TEST_TIMEOUT_MS = 20_000;
const DIFF_TIMEOUT_MS = 60_000;

const tail = (value: string, max: number): string =>
  value.length <= max ? value : value.slice(value.length - max);

/** Real runner: args array, no shell, stdin written then closed. */
export const nodeSshRunner: SshRunner = (input) => {
  const child = NodeChildProcess.spawn(input.command, [...input.args], {
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let stdout = "";
  let stderr = "";
  let spawnError: string | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout = tail(stdout + chunk, MAX_COLLECTED_CHARS);
    input.onOutput?.(chunk);
  });
  child.stderr.on("data", (chunk: string) => {
    stderr = tail(stderr + chunk, MAX_COLLECTED_CHARS);
    input.onOutput?.(chunk);
  });
  child.on("error", (cause) => {
    spawnError = cause.message;
  });
  child.stdin.on("error", () => {
    // The remote side closed stdin early; the exit code says why.
  });
  if (input.stdin !== undefined) child.stdin.write(input.stdin);
  child.stdin.end();
  const done = new Promise<SshRunResult>((resolve) => {
    child.on("close", (code) => {
      if (killTimer !== undefined) clearTimeout(killTimer);
      resolve({
        exitCode: code,
        stdout,
        stderr: spawnError === undefined ? stderr : `${stderr}${spawnError}\n`,
      });
    });
  });
  return {
    done,
    kill: () => {
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), 5_000);
      killTimer.unref();
    },
  };
};

// Same shapes the settings schema enforces, re-checked here so a
// hand-edited settings file can never smuggle an ssh option or a
// shell fragment into the child process.
const HOST_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const USER_PATTERN = /^[A-Za-z0-9._][A-Za-z0-9._-]*$/;
const COMMAND_PATTERN = /^[A-Za-z0-9._/~][A-Za-z0-9._/~-]*$/;
const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;

export const validateDevinSshHost = (host: DevinSshHost): string | undefined => {
  if (!HOST_PATTERN.test(host.host)) return `invalid SSH host "${host.host}"`;
  if (host.user !== undefined && !USER_PATTERN.test(host.user))
    return `invalid SSH user "${host.user}"`;
  if (
    host.port !== undefined &&
    (!Number.isInteger(host.port) || host.port < 1 || host.port > 65535)
  )
    return `invalid SSH port ${host.port}`;
  if (host.devinCommand !== undefined && !COMMAND_PATTERN.test(host.devinCommand))
    return `invalid Devin command "${host.devinCommand}": one program name or path, no shell syntax`;
  for (const [field, value] of [
    ["identityFile", host.identityFile],
    ["remoteCwd", host.remoteCwd],
  ] as const) {
    if (value !== undefined && (value.trim().length === 0 || CONTROL_PATTERN.test(value)))
      return `invalid ${field}: empty or contains control characters`;
  }
  return undefined;
};

const devinCommandOf = (host: DevinSshHost): string => host.devinCommand ?? "devin";

/**
 * ssh argv for one remote command. BatchMode plus publickey-only
 * auth means ssh never prompts and never tries a password; `--`
 * ends option parsing before the destination.
 */
export const buildDevinSshArgs = (host: DevinSshHost, remoteCommand: string): Array<string> => [
  ...baseSshArgs(
    {
      alias: host.host,
      hostname: host.host,
      username: host.user ?? null,
      port: host.port ?? null,
    },
    { batchMode: "yes" },
  ),
  "-o",
  "ServerAliveInterval=15",
  "-o",
  "ServerAliveCountMax=3",
  "-o",
  "PasswordAuthentication=no",
  "-o",
  "KbdInteractiveAuthentication=no",
  "-o",
  "PreferredAuthentications=publickey",
  ...(host.identityFile === undefined ? [] : ["-i", host.identityFile, "-o", "IdentitiesOnly=yes"]),
  "--",
  host.user === undefined ? host.host : `${host.user}@${host.host}`,
  remoteCommand,
];

const firstLine = (value: string): string =>
  value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0) ?? "";

const diagnosticOf = (result: SshRunResult): string =>
  firstLine(result.stderr) ||
  firstLine(result.stdout) ||
  `ssh exited with code ${result.exitCode ?? "unknown"}`;

interface RunOutcome extends SshRunResult {
  readonly timedOut: boolean;
}

const runToCompletion = (
  runner: SshRunner,
  input: SshRunInput,
  timeoutMs: number,
): Promise<RunOutcome> =>
  new Promise((resolve) => {
    const handle = runner(input);
    const timer = setTimeout(() => {
      handle.kill();
      void handle.done.then((result) => resolve({ ...result, timedOut: true }));
    }, timeoutMs);
    void handle.done.then((result) => {
      clearTimeout(timer);
      resolve({ ...result, timedOut: false });
    });
  });

/**
 * The session instruction: the task, the local repository's declared
 * `<srp>` context when there is one, and the return-as-proposal rule.
 * The host agent discovers; it does not authorize, commit, or merge.
 * Governance only: imported DeepWiki documentation is a mirror for
 * agents without Devin and is never loaded into a Devin prompt, since
 * the host agent already runs Devin's harness and wiki.
 */
export const buildDevinSshInstruction = (input: {
  readonly prompt: string;
  readonly repositoryRoot?: string | undefined;
}): string => {
  const sections = [input.prompt.trim()];
  if (input.repositoryRoot !== undefined) {
    const context = buildAgentContext(input.repositoryRoot, {
      includeImportedDocumentation: false,
    });
    if (context.status === "declared") sections.push(context.text);
  }
  sections.push(
    [
      "Return contract (SRP): your result comes back as a proposal, not an accepted change.",
      "- Leave your changes in the working tree; do not commit, push, or merge anything. The diff is fetched and judged by the SRP gate, and a person approves before acceptance.",
      "- Report a summary, the paths you changed, formal unknowns you could not resolve, and the verification you actually ran (or say plainly it was not run).",
      "- A declared contract may only change with a System Change and human approval; if the task needs that, record the unknown instead of guessing.",
    ].join("\n"),
  );
  return sections.join("\n\n");
};

/** Paths from `git status --porcelain=v1 -z`, untracked included. */
export const parseGitStatusPaths = (stdout: string): ReadonlyArray<string> => {
  const entries = stdout.split("\0").filter((entry) => entry.length > 0);
  const paths: Array<string> = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    if (entry.length < 4) continue;
    const status = entry.slice(0, 2);
    paths.push(entry.slice(3));
    // A rename/copy entry is followed by the original path.
    if (status.includes("R") || status.includes("C")) index += 1;
  }
  return paths;
};

interface SessionRecord {
  sessionId: string;
  hostId: string;
  status: DevinSshSessionStatus;
  remoteCwd: string | undefined;
  startedAt: string;
  finishedAt: string | undefined;
  exitCode: number | undefined;
  output: string;
  error: string | undefined;
  handle: SshRunHandle | undefined;
}

const snapshot = (record: SessionRecord): DevinSshSession => ({
  sessionId: record.sessionId,
  hostId: record.hostId,
  status: record.status,
  ...(record.remoteCwd === undefined ? {} : { remoteCwd: record.remoteCwd }),
  startedAt: record.startedAt,
  ...(record.finishedAt === undefined ? {} : { finishedAt: record.finishedAt }),
  ...(record.exitCode === undefined ? {} : { exitCode: record.exitCode }),
  output: record.output,
  ...(record.error === undefined ? {} : { error: record.error }),
});

export class DevinSshHostService extends Context.Service<
  DevinSshHostService,
  {
    /** Connection + host CLI check; a failed connection is `ok: false`, not an error. */
    readonly testHost: (hostId: string) => Effect.Effect<DevinSshTestHostResult, DevinSshError>;
    readonly startSession: (input: {
      readonly hostId: string;
      readonly prompt: string;
      readonly repositoryRoot?: string | undefined;
      readonly remoteCwd?: string | undefined;
    }) => Effect.Effect<DevinSshSession, DevinSshError>;
    readonly getSession: (sessionId: string) => Effect.Effect<DevinSshSession, DevinSshError>;
    readonly terminateSession: (sessionId: string) => Effect.Effect<DevinSshSession, DevinSshError>;
    /**
     * Fetch the remote diff, judge it with the SRP gate, and record
     * acceptance only with explicit approval on an unblocked verdict.
     */
    readonly gateProposal: (input: {
      readonly sessionId: string;
      readonly repositoryRoot: string;
      readonly remoteCwd?: string | undefined;
      readonly approved?: boolean | undefined;
    }) => Effect.Effect<DevinSshGateResult, DevinSshError>;
  }
>()("t3/devin-cloud/DevinSshHostService") {}

const nowIso = (): string => DateTime.formatIso(DateTime.nowUnsafe());

const make = (
  hostsSource: Effect.Effect<ReadonlyArray<DevinSshHost>, DevinSshError>,
  runner: SshRunner,
) => {
  const sessions = new Map<string, SessionRecord>();
  // Sessions live in server memory; a counter is unique for that life.
  let sessionCounter = 0;

  const resolveHost = Effect.fn("DevinSshHostService.resolveHost")(function* (
    operation: string,
    hostId: string,
  ) {
    const hosts = yield* hostsSource;
    const host = hosts.find((candidate) => candidate.id === hostId);
    if (host === undefined) {
      return yield* new DevinSshError({
        operation,
        detail: `no Devin SSH host "${hostId}" is configured in T3 settings`,
      });
    }
    return host;
  });

  const ssh = (host: DevinSshHost, remoteCommand: string, stdin?: string): SshRunInput => ({
    command: "ssh",
    args: buildDevinSshArgs(host, remoteCommand),
    ...(stdin === undefined ? {} : { stdin }),
  });

  const testHost: DevinSshHostService["Service"]["testHost"] = Effect.fn(
    "DevinSshHostService.testHost",
  )(function* (hostId) {
    const host = yield* resolveHost("testHost", hostId);
    const invalid = validateDevinSshHost(host);
    if (invalid !== undefined) {
      return { hostId, ok: false, detail: `Refused before connecting: ${invalid}.` };
    }
    const devin = shellSingleQuote(devinCommandOf(host));
    const version = yield* Effect.promise(() =>
      runToCompletion(runner, ssh(host, `${devin} --version`), TEST_TIMEOUT_MS),
    );
    if (version.timedOut) {
      return {
        hostId,
        ok: false,
        detail: `SSH to ${host.host} timed out after ${TEST_TIMEOUT_MS / 1000}s. Check the host is reachable and accepts your key.`,
      };
    }
    if (version.exitCode !== 0) {
      return {
        hostId,
        ok: false,
        detail:
          version.exitCode === 255
            ? `SSH connection to ${host.host} failed: ${diagnosticOf(version)}`
            : `Connected to ${host.host}, but "${devinCommandOf(host)} --version" failed: ${diagnosticOf(version)}`,
      };
    }
    const devinVersion = firstLine(version.stdout) || firstLine(version.stderr);
    // Best effort: older CLIs may not have `auth status`; the host's
    // credentials are never read either way, only this status line.
    const auth = yield* Effect.promise(() =>
      runToCompletion(runner, ssh(host, `${devin} auth status`), TEST_TIMEOUT_MS),
    );
    const authStatus =
      !auth.timedOut && auth.exitCode === 0
        ? firstLine(auth.stdout) || firstLine(auth.stderr) || undefined
        : undefined;
    return {
      hostId,
      ok: true,
      ...(devinVersion.length === 0 ? {} : { devinVersion }),
      ...(authStatus === undefined ? {} : { authStatus }),
      detail:
        authStatus === undefined
          ? `Connected to ${host.host} and found the Devin CLI. Auth status did not answer; if sessions fail, run "devin auth login" on the host.`
          : `Connected to ${host.host}; the host Devin CLI is ready.`,
    };
  });

  const startSession: DevinSshHostService["Service"]["startSession"] = Effect.fn(
    "DevinSshHostService.startSession",
  )(function* (input) {
    const host = yield* resolveHost("startSession", input.hostId);
    const invalid = validateDevinSshHost(host);
    if (invalid !== undefined) {
      return yield* new DevinSshError({ operation: "startSession", detail: invalid });
    }
    if (
      input.remoteCwd !== undefined &&
      (input.remoteCwd.trim().length === 0 || CONTROL_PATTERN.test(input.remoteCwd))
    ) {
      return yield* new DevinSshError({
        operation: "startSession",
        detail: "invalid remoteCwd: empty or contains control characters",
      });
    }
    const remoteCwd = input.remoteCwd ?? host.remoteCwd;
    const instruction = buildDevinSshInstruction({
      prompt: input.prompt,
      ...(input.repositoryRoot === undefined ? {} : { repositoryRoot: input.repositoryRoot }),
    });
    const devin = shellSingleQuote(devinCommandOf(host));
    const remoteCommand =
      remoteCwd === undefined
        ? `exec ${devin} -p`
        : `cd ${shellSingleQuote(remoteCwd)} && exec ${devin} -p`;
    const record: SessionRecord = {
      sessionId: `ssh-${++sessionCounter}`,
      hostId: host.id,
      status: "running",
      remoteCwd,
      startedAt: nowIso(),
      finishedAt: undefined,
      exitCode: undefined,
      output: "",
      error: undefined,
      handle: undefined,
    };
    const handle = runner({
      ...ssh(host, remoteCommand, instruction),
      onOutput: (chunk) => {
        record.output = tail(record.output + chunk, MAX_SESSION_OUTPUT_CHARS);
      },
    });
    record.handle = handle;
    sessions.set(record.sessionId, record);
    void handle.done.then((result) => {
      if (record.status === "terminated") return;
      record.exitCode = result.exitCode ?? undefined;
      record.finishedAt = nowIso();
      if (result.exitCode === 0) {
        record.status = "completed";
      } else {
        record.status = "failed";
        record.error =
          result.exitCode === 255
            ? `SSH connection to ${host.host} failed: ${diagnosticOf(result)}`
            : `The host Devin CLI exited with code ${result.exitCode ?? "unknown"}: ${diagnosticOf(result)}`;
      }
    });
    return snapshot(record);
  });

  const requireSession = (operation: string, sessionId: string) => {
    const record = sessions.get(sessionId);
    return record === undefined
      ? Effect.fail(
          new DevinSshError({
            operation,
            detail: `no SSH session "${sessionId}" on this server (sessions live in server memory and do not survive a restart)`,
          }),
        )
      : Effect.succeed(record);
  };

  const getSession: DevinSshHostService["Service"]["getSession"] = Effect.fn(
    "DevinSshHostService.getSession",
  )(function* (sessionId) {
    return snapshot(yield* requireSession("getSession", sessionId));
  });

  const terminateSession: DevinSshHostService["Service"]["terminateSession"] = Effect.fn(
    "DevinSshHostService.terminateSession",
  )(function* (sessionId) {
    const record = yield* requireSession("terminateSession", sessionId);
    if (record.status === "running") {
      record.status = "terminated";
      record.finishedAt = nowIso();
      record.handle?.kill();
    }
    return snapshot(record);
  });

  const gateProposal: DevinSshHostService["Service"]["gateProposal"] = Effect.fn(
    "DevinSshHostService.gateProposal",
  )(function* (input) {
    const record = yield* requireSession("gateProposal", input.sessionId);
    const host = yield* resolveHost("gateProposal", record.hostId);
    const invalid = validateDevinSshHost(host);
    if (invalid !== undefined) {
      return yield* new DevinSshError({ operation: "gateProposal", detail: invalid });
    }
    const remoteCwd = input.remoteCwd ?? record.remoteCwd ?? host.remoteCwd;
    if (remoteCwd === undefined || CONTROL_PATTERN.test(remoteCwd)) {
      return yield* new DevinSshError({
        operation: "gateProposal",
        detail:
          "no remote working directory to diff: set remoteCwd on the host or pass one for this gate",
      });
    }
    const quotedCwd = shellSingleQuote(remoteCwd);
    const fetchRemote = (remoteCommand: string) =>
      Effect.promise(() => runToCompletion(runner, ssh(host, remoteCommand), DIFF_TIMEOUT_MS));
    // HEAD includes staged changes; a repository without commits has
    // no HEAD, so fall back to the working-tree diff.
    let diff = yield* fetchRemote(`git -C ${quotedCwd} diff HEAD --`);
    if (diff.exitCode !== 0 && diff.exitCode !== 255 && !diff.timedOut) {
      diff = yield* fetchRemote(`git -C ${quotedCwd} diff --`);
    }
    if (diff.timedOut || diff.exitCode !== 0) {
      return yield* new DevinSshError({
        operation: "gateProposal",
        detail: diff.timedOut
          ? `fetching the remote diff from ${host.host} timed out`
          : `fetching the remote diff from ${host.host} failed: ${diagnosticOf(diff)}`,
      });
    }
    const status = yield* fetchRemote(
      `git -C ${quotedCwd} status --porcelain=v1 -z --untracked-files=all`,
    );
    if (status.timedOut || status.exitCode !== 0) {
      return yield* new DevinSshError({
        operation: "gateProposal",
        detail: status.timedOut
          ? `fetching the remote status from ${host.host} timed out`
          : `fetching the remote status from ${host.host} failed: ${diagnosticOf(status)}`,
      });
    }
    const verdict = gateDevinCloudProposal({
      repositoryRoot: input.repositoryRoot,
      session: { sessionId: record.sessionId, pullRequests: [] },
      ...(diff.stdout.trim().length === 0 ? {} : { diff: diff.stdout }),
      changedPaths: parseGitStatusPaths(status.stdout),
    });
    let accepted = false;
    if (input.approved === true) {
      accepted = yield* Effect.try({
        try: () => acceptDevinCloudProposal({ verdict, approved: true }).accepted,
        catch: (cause) =>
          new DevinSshError({
            operation: "gateProposal",
            detail: cause instanceof Error ? cause.message : String(cause),
          }),
      });
    }
    return {
      verdict,
      diff: diff.stdout.slice(0, MAX_WIRE_DIFF_CHARS),
      diffTruncated: diff.stdout.length > MAX_WIRE_DIFF_CHARS,
      accepted,
    };
  });

  return DevinSshHostService.of({
    testHost,
    startSession,
    getSession,
    terminateSession,
    gateProposal,
  });
};

/** Service with explicitly injected hosts and runner, for tests. */
export const layer = (hosts: ReadonlyArray<DevinSshHost>, runner: SshRunner = nodeSshRunner) =>
  Layer.effect(
    DevinSshHostService,
    Effect.sync(() => make(Effect.succeed(hosts), runner)),
  );

/** Hosts come from T3 settings per operation, so an edit applies at once. */
export const layerFromSettings = Layer.effect(
  DevinSshHostService,
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const hostsSource = settings.getSettings.pipe(
      Effect.map((current) => current.devinCloud.sshHosts),
      Effect.mapError(
        (cause) =>
          new DevinSshError({
            operation: "configure",
            detail: `could not read T3 settings: ${cause.message}`,
          }),
      ),
    );
    return make(hostsSource, nodeSshRunner);
  }),
);
