// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import { WorkBuddySettings } from "../settings.ts";
import { resolveWorkBuddyExecutable } from "./status.ts";

export type WorkBuddyPermissionMode =
  | "default"
  | "acceptEdits"
  | "plan"
  | "auto"
  | "dontAsk"
  | "bypassPermissions";

const RESERVED_WORKBUDDY_ARGUMENTS = new Set([
  "-p",
  "--print",
  "--input-format",
  "--output-format",
  "--include-partial-messages",
  "--replay-user-messages",
  "--verbose",
  "--resume",
  "-r",
  "--continue",
  "-c",
  "--fork-session",
  "--session-id",
  "--rewind-files",
  "--permission-mode",
  "--model",
  "--mcp-config",
  "--strict-mcp-config",
  "--append-system-prompt",
  "--version",
  "-v",
  "-h",
  "--help",
]);

export type WorkBuddyLaunchArgsResolution =
  | { readonly ok: true; readonly args: ReadonlyArray<string> }
  | { readonly ok: false; readonly message: string };

export function resolveWorkBuddyLaunchArgs(launchArgs: string): WorkBuddyLaunchArgsResolution {
  const trimmed = launchArgs.trim();
  if (trimmed.length === 0) {
    return { ok: true, args: [] };
  }
  const tokenized = tokenizeCliArgs(trimmed);
  for (const arg of tokenized) {
    for (const reserved of RESERVED_WORKBUDDY_ARGUMENTS) {
      if (arg === reserved || (reserved.startsWith("--") && arg.startsWith(`${reserved}=`))) {
        return {
          ok: false,
          message: `WorkBuddy launch argument ${reserved} is managed by T3 Code and cannot be set in launchArgs.`,
        };
      }
    }
  }
  return { ok: true, args: tokenized };
}

export class WorkBuddyProtocolError extends Schema.TaggedError<
  WorkBuddyProtocolError,
  { readonly brand: unique symbol }
>()("WorkBuddyProtocolError", {
  operation: Schema.String,
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `WorkBuddy protocol error (${this.operation}): ${this.detail}`;
  }
}

export interface WorkBuddyLaunchSpec {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}

export function buildWorkBuddyStreamLaunch(input: {
  readonly settings: WorkBuddySettings;
  readonly homeDir: string;
  readonly permissionMode: WorkBuddyPermissionMode;
  readonly model?: string | undefined;
  readonly resumeSessionId?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly appendSystemPrompt?: string | undefined;
  readonly mcpConfigPath?: string | undefined;
}): WorkBuddyProtocolError | WorkBuddyLaunchSpec {
  const launchArgsResolution = resolveWorkBuddyLaunchArgs(input.settings.launchArgs);
  if (!launchArgsResolution.ok) {
    return new WorkBuddyProtocolError({
      operation: "buildWorkBuddyStreamLaunch",
      detail: launchArgsResolution.message,
    });
  }

  const { command, prefixArgs } = resolveWorkBuddyExecutable(input.settings, input.homeDir);
  const args: Array<string> = [
    ...prefixArgs,
    "-p",
    "--verbose",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--include-partial-messages",
    "--replay-user-messages",
    "--permission-mode",
    input.permissionMode,
    ...(input.model && input.model !== "default" ? ["--model", input.model] : []),
    ...(input.resumeSessionId ? ["--resume", input.resumeSessionId] : []),
    ...(!input.resumeSessionId && input.sessionId ? ["--session-id", input.sessionId] : []),
    ...(input.appendSystemPrompt ? ["--append-system-prompt", input.appendSystemPrompt] : []),
    ...(input.mcpConfigPath ? ["--mcp-config", input.mcpConfigPath, "--strict-mcp-config"] : []),
    ...launchArgsResolution.args,
  ];

  return { command, args };
}

export type WorkBuddyInboundFrame =
  | {
      readonly kind: "frame";
      readonly payload: Record<string, unknown>;
    }
  | {
      readonly kind: "stderr";
      readonly line: string;
    }
  | {
      readonly kind: "exit";
      readonly exitCode: number | undefined;
      readonly stderr: string;
    };

export interface WorkBuddyStreamConnection {
  readonly events: Queue.Dequeue<WorkBuddyInboundFrame>;
  readonly sendFrame: (
    frame: Record<string, unknown>,
  ) => Effect.Effect<void, WorkBuddyProtocolError>;
  readonly sendUserMessage: (input: {
    readonly content: string | ReadonlyArray<unknown>;
    readonly sessionId?: string | undefined;
  }) => Effect.Effect<void, WorkBuddyProtocolError>;
  readonly sendControlRequest: (
    subtype: string,
    payload?: Record<string, unknown>,
    timeoutMs?: number,
  ) => Effect.Effect<Record<string, unknown>, WorkBuddyProtocolError>;
  readonly sendControlResponse: (input: {
    readonly requestId: string;
    readonly allow: boolean;
    readonly updatedInput?: unknown;
    readonly denyMessage?: string | undefined;
    readonly interrupt?: boolean | undefined;
  }) => Effect.Effect<void, WorkBuddyProtocolError>;
  readonly close: () => Effect.Effect<void>;
}

const decodeJsonUnknown = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const encodeJsonUnknown = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function killProcessTree(pid: number, windows: boolean): void {
  if (!Number.isSafeInteger(pid) || pid <= 1) return;
  if (windows) {
    try {
      NodeChildProcess.execFile("taskkill", ["/PID", String(pid), "/T", "/F"], () => undefined);
    } catch {
      // Ignore best-effort tree kill failure.
    }
    return;
  }
  try {
    signalProcessGroup(pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Ignore already exited processes.
    }
  }
}

export const spawnWorkBuddyStreamConnection = Effect.fn("workbuddy.spawnWorkBuddyStreamConnection")(
  function* (input: {
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly onRawInbound?:
      | ((line: string, parsed: Record<string, unknown> | undefined) => void)
      | undefined;
    readonly onRawOutbound?: ((line: string) => void) | undefined;
  }): Effect.fn.Return<
    WorkBuddyStreamConnection,
    WorkBuddyProtocolError,
    Scope.Scope | ChildProcessSpawner.ChildProcessSpawner
  > {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const platform = yield* HostProcess.Platform;
    const windows = platform === "win32";
    const scope = yield* Effect.scope;
    const writeMutex = yield* Semaphore.make(1);
    const events = yield* Queue.unbounded<WorkBuddyInboundFrame>();

    const child = yield* spawner
      .spawn(
        ChildProcess.make(input.command, input.args, {
          cwd: input.cwd,
          env: input.env,
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
          killSignal: "SIGTERM",
          forceKillAfter: "2 seconds",
          ...(windows ? {} : { detached: true }),
        }),
      )
      .pipe(
        Effect.mapError(
          (cause) =>
            new WorkBuddyProtocolError({
              operation: "spawn",
              detail: `Failed to spawn WorkBuddy CLI (${input.command}).`,
              cause,
            }),
        ),
      );

    const outgoing = yield* Queue.unbounded<Uint8Array>();
    const textEncoder = new TextEncoder();

    yield* Stream.fromQueue(outgoing).pipe(
      Stream.run(child.stdin),
      Effect.ignoreCause,
      Effect.forkIn(scope),
    );

    let nextRequestSeq = 0;
    let closed = false;
    let stderrTail = "";
    const pendingControl = new Map<
      string,
      Deferred.Deferred<Record<string, unknown>, WorkBuddyProtocolError>
    >();

    const failPendingRequests = Effect.fn("failPendingRequests")(function* (detail: string) {
      const entries = Array.from(pendingControl.values());
      pendingControl.clear();
      for (const deferred of entries) {
        yield* Deferred.fail(
          deferred,
          new WorkBuddyProtocolError({
            operation: "control_request",
            detail,
          }),
        );
      }
    });

    const writeRawLine = (line: string) =>
      writeMutex.withPermits(1)(
        Effect.gen(function* () {
          if (closed) {
            return yield* new WorkBuddyProtocolError({
              operation: "write",
              detail: "WorkBuddy stream connection is already closed.",
            });
          }
          input.onRawOutbound?.(line);
          const offered = yield* Queue.offer(outgoing, textEncoder.encode(line));
          if (!offered) {
            return yield* new WorkBuddyProtocolError({
              operation: "write",
              detail: "Failed writing frame to WorkBuddy CLI stdin.",
            });
          }
        }),
      );

    const sendFrame: WorkBuddyStreamConnection["sendFrame"] = (frame) =>
      Effect.try({
        try: () => `${encodeJsonUnknown(frame)}\n`,
        catch: (cause) =>
          new WorkBuddyProtocolError({
            operation: "encode",
            detail: "Failed encoding WorkBuddy CLI frame.",
            cause,
          }),
      }).pipe(Effect.flatMap(writeRawLine));

    const sendUserMessage: WorkBuddyStreamConnection["sendUserMessage"] = ({
      content,
      sessionId,
    }) =>
      sendFrame({
        type: "user",
        message: {
          role: "user",
          content,
        },
        ...(sessionId ? { session_id: sessionId } : {}),
      });

    const sendControlRequest: WorkBuddyStreamConnection["sendControlRequest"] = Effect.fn(
      "workbuddy.sendControlRequest",
    )(function* (subtype, payload = {}, timeoutMs = 15_000) {
      nextRequestSeq += 1;
      const nowMs = yield* Clock.currentTimeMillis;
      const requestId = `wb_req_${nextRequestSeq}_${nowMs}`;
      const deferred = yield* Deferred.make<Record<string, unknown>, WorkBuddyProtocolError>();
      pendingControl.set(requestId, deferred);

      yield* sendFrame({
        type: "control_request",
        request_id: requestId,
        request: {
          subtype,
          ...payload,
        },
      }).pipe(
        Effect.onError(() =>
          Effect.sync(() => {
            pendingControl.delete(requestId);
          }),
        ),
      );

      const outcome = yield* Deferred.await(deferred).pipe(
        Effect.timeoutOrElse({
          duration: Duration.millis(timeoutMs),
          orElse: () =>
            Effect.sync(() => {
              pendingControl.delete(requestId);
            }).pipe(
              Effect.andThen(
                Effect.fail(
                  new WorkBuddyProtocolError({
                    operation: `control_request.${subtype}`,
                    detail: `WorkBuddy control_request '${subtype}' timed out after ${timeoutMs}ms.`,
                  }),
                ),
              ),
            ),
        }),
      );
      return outcome;
    });

    const sendControlResponse: WorkBuddyStreamConnection["sendControlResponse"] = (responseInput) =>
      sendFrame({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: responseInput.requestId,
          response: responseInput.allow
            ? {
                behavior: "allow",
                ...(responseInput.updatedInput !== undefined
                  ? { updatedInput: responseInput.updatedInput }
                  : {}),
              }
            : {
                behavior: "deny",
                message: responseInput.denyMessage ?? "Denied by user.",
                ...(responseInput.interrupt !== undefined
                  ? { interrupt: responseInput.interrupt }
                  : {}),
              },
        },
      });

    const stdoutFiber = yield* child.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach((line) =>
        Effect.gen(function* () {
          const trimmed = line.trim();
          if (trimmed.length === 0) return;
          const parsed = Option.getOrUndefined(decodeJsonUnknown(trimmed));
          if (parsed === undefined) {
            input.onRawInbound?.(trimmed, undefined);
            return;
          }
          const record = asRecord(parsed);
          input.onRawInbound?.(trimmed, record);
          if (!record) return;

          if (record.type === "control_response") {
            const response = asRecord(record.response);
            const requestId =
              typeof response?.request_id === "string" ? response.request_id : undefined;
            const pending = requestId ? pendingControl.get(requestId) : undefined;
            if (requestId && pending) {
              pendingControl.delete(requestId);
              if (response?.subtype === "error") {
                const errorMessage =
                  typeof response.error === "string" && response.error.trim().length > 0
                    ? response.error
                    : "WorkBuddy control_request returned an error.";
                yield* Deferred.fail(
                  pending,
                  new WorkBuddyProtocolError({
                    operation: "control_response",
                    detail: errorMessage,
                  }),
                );
              } else {
                yield* Deferred.succeed(pending, asRecord(response?.response) ?? {});
              }
              return;
            }
          }

          yield* Queue.offer(events, { kind: "frame", payload: record });
        }),
      ),
      Effect.ignoreCause,
      Effect.forkIn(scope),
    );

    const stderrFiber = yield* child.stderr.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach((line) =>
        Effect.gen(function* () {
          const trimmed = line.trim();
          if (trimmed.length === 0) return;
          stderrTail = `${stderrTail}${stderrTail.length > 0 ? "\n" : ""}${trimmed}`.slice(-4096);
          yield* Queue.offer(events, { kind: "stderr", line: trimmed });
        }),
      ),
      Effect.ignoreCause,
      Effect.forkIn(scope),
    );

    const exitFiber = yield* child.exitCode.pipe(
      Effect.exit,
      Effect.flatMap((exit) =>
        Effect.gen(function* () {
          const exitCode = Exit.isSuccess(exit) ? exit.value : undefined;
          // Let buffered stdout/stderr finish draining before publishing exit.
          yield* Fiber.await(stdoutFiber).pipe(Effect.timeoutOption(Duration.millis(250)));
          yield* Fiber.await(stderrFiber).pipe(Effect.timeoutOption(Duration.millis(250)));
          yield* failPendingRequests(
            stderrTail || `WorkBuddy process exited unexpectedly (code ${exitCode ?? "unknown"}).`,
          );
          yield* Queue.offer(events, { kind: "exit", exitCode, stderr: stderrTail });
        }),
      ),
      Effect.forkIn(scope),
    );

    const close = Effect.fn("workbuddy.streamConnection.close")(function* () {
      if (closed) return;
      closed = true;
      yield* Queue.shutdown(outgoing).pipe(Effect.ignore);
      yield* child.kill().pipe(Effect.ignore);
      killProcessTree(child.pid, windows);
      yield* failPendingRequests("WorkBuddy stream connection closed.");
      yield* Fiber.interrupt(stdoutFiber).pipe(Effect.ignore);
      yield* Fiber.interrupt(stderrFiber).pipe(Effect.ignore);
      yield* Fiber.interrupt(exitFiber).pipe(Effect.ignore);
      yield* Queue.shutdown(events).pipe(Effect.ignore);
    });

    yield* Scope.addFinalizer(scope, close());

    return {
      events,
      sendFrame,
      sendUserMessage,
      sendControlRequest,
      sendControlResponse,
      close,
    };
  },
);

export const rewindWorkBuddyFiles = Effect.fn("workbuddy.rewindWorkBuddyFiles")(function* (input: {
  readonly settings: WorkBuddySettings;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly sessionId: string;
  readonly userMessageId: string;
}): Effect.fn.Return<void, WorkBuddyProtocolError, ChildProcessSpawner.ChildProcessSpawner> {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const homeDir = yield* HostProcess.HomeDirectory;
  const { command, prefixArgs } = resolveWorkBuddyExecutable(input.settings, homeDir);
  const args = [...prefixArgs, "--rewind-files", input.userMessageId, "--resume", input.sessionId];

  const result = yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(command, args, {
          cwd: input.cwd,
          env: input.env,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
          killSignal: "SIGTERM",
          forceKillAfter: "2 seconds",
        }),
      );
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          collectUint8StreamText({ stream: handle.stdout, maxBytes: 64 * 1024 }),
          collectUint8StreamText({ stream: handle.stderr, maxBytes: 64 * 1024 }),
          handle.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      return { stdout: stdout.text, stderr: stderr.text, exitCode };
    }),
  ).pipe(
    Effect.timeout(Duration.seconds(30)),
    Effect.mapError((cause) =>
      Cause.isTimeoutError(cause)
        ? new WorkBuddyProtocolError({
            operation: "rewindFiles",
            detail: "WorkBuddy file rewind timed out after 30 seconds.",
            cause,
          })
        : new WorkBuddyProtocolError({
            operation: "rewindFiles",
            detail: "WorkBuddy file rewind failed.",
            cause,
          }),
    ),
  );

  if (result.exitCode !== 0) {
    return yield* new WorkBuddyProtocolError({
      operation: "rewindFiles",
      detail:
        result.stderr.trim() ||
        result.stdout.trim() ||
        `WorkBuddy file rewind exited with status ${result.exitCode}.`,
    });
  }
});
