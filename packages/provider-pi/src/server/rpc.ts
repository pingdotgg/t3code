// Pi frames are LF-delimited with trailing CR stripped; readline also splits U+2028/U+2029 and corrupts them.
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { windowsSystem32Path } from "@t3tools/shared/windowsSystem";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import {
  MAX_TOOL_OUTPUT_IMAGES,
  MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH,
} from "@t3tools/shared/toolOutput";

import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";

const STALE_EXTENSION =
  "A Pi extension used an outdated session. Update or disable the extension and retry.";
const NOT_A_DIRECTORY =
  "Pi could not create a directory. Check whether a file blocks the directory path.";
const PiExitHint = Schema.Literals([STALE_EXTENSION, NOT_A_DIRECTORY]);

export class PiRpcError extends Schema.TaggedError<PiRpcError>()("PiRpcError", {
  operation: Schema.String,
  detail: Schema.optional(Schema.String),
  exitHint: Schema.optional(PiExitHint),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    const message = `Pi RPC ${this.operation} failed${this.detail === undefined ? "" : `: ${this.detail}`}.`;
    return this.exitHint === undefined ? message : `${message} ${this.exitHint}`;
  }
}

export class PiRpcTimeoutError extends Schema.TaggedError<PiRpcTimeoutError>()(
  "PiRpcTimeoutError",
  {
    operation: Schema.String,
    timeoutMs: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
  },
) {
  override get message(): string {
    return `Pi RPC ${this.operation} failed: timed out after ${this.timeoutMs}ms.`;
  }
}

export type PiRpcRecord = Record<string, unknown>;

export function piRecordField(input: unknown, key: string): unknown {
  return Predicate.isObject(input) ? input[key] : undefined;
}

export function piRecordString(input: unknown, key: string): string | undefined {
  const value = piRecordField(input, key);
  return Predicate.isString(value) ? value : undefined;
}

export function piRecordNumber(input: unknown, key: string): number | undefined {
  const value = piRecordField(input, key);
  return Predicate.isNumber(value) && Number.isFinite(value) ? value : undefined;
}

// Pi provider names and model ids may both contain "/", so a slug only splits
// reliably through the `{provider, id}` pairs `get_available_models` reported.
export function findReportedPiModel(
  slug: string,
  reportedModels: unknown,
): { provider: string; modelId: string } | undefined {
  if (!Array.isArray(reportedModels)) return undefined;
  for (const model of reportedModels) {
    const provider = piRecordString(model, "provider");
    const modelId = piRecordString(model, "id");
    if (provider !== undefined && modelId !== undefined && `${provider}/${modelId}` === slug)
      return { provider, modelId };
  }
  return undefined;
}

export function resolvePiModelSlug(
  slug: string,
  reportedModels: unknown,
): { provider: string; modelId: string } | null {
  const reported = findReportedPiModel(slug, reportedModels);
  if (reported !== undefined) return reported;
  const separator = slug.indexOf("/");
  if (separator <= 0 || separator === slug.length - 1) return null;
  return { provider: slug.slice(0, separator), modelId: slug.slice(separator + 1) };
}

export interface PiRpcSpawnOptions {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string | undefined;
  readonly env: NodeJS.ProcessEnv;
  /** Puts the running Pi in its agent scope, where the platform can only do that after spawn. */
  readonly hold?: ((pid: number) => Effect.Effect<void>) | undefined;
}

export interface PiRpcConnection {
  readonly send: (record: PiRpcRecord) => Effect.Effect<void, PiRpcError>;
  readonly request: (
    record: PiRpcRecord,
    timeoutMs?: number,
  ) => Effect.Effect<unknown, PiRpcError | PiRpcTimeoutError>;
  readonly events: Queue.Queue<PiRpcRecord, PiRpcError>;
  readonly exited: Effect.Effect<number, PiRpcError>;
  /** Returns after a second at most. A Pi that still has work to finish then exits in the background. */
  readonly terminate: Effect.Effect<void>;
  /** Terminates Pi and runs `effect` once it has exited, without waiting for one still finishing. */
  readonly afterExit: (effect: Effect.Effect<void>) => Effect.Effect<void>;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const STDOUT_CLOSE_DIAGNOSIS_TIMEOUT = Duration.millis(250);
const TERMINATION_GRACE = Duration.seconds(1);
// On SIGTERM Pi first saves an OAuth refresh in progress, which its own request timeout ends after
// 15 s. The server may have retired the old token already, so killing Pi then signs the user out.
const TERMINATION_LIMIT = Duration.seconds(20);
const TERMINATION_POLL_INTERVAL = Duration.millis(20);

interface PendingPiRequest {
  readonly operation: string;
  readonly stderrLine: number;
  readonly deferred: Deferred.Deferred<unknown, PiRpcError>;
}

// MCP duplicates images in model content and CallToolResult; budget both plus bounded overhead.
const MAX_PI_RECORD_CHARS =
  2 * MAX_TOOL_OUTPUT_IMAGES * MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH + 8 * 1024 * 1024;

const DROPPED_RECORD_HEAD_CHARS = 256;

interface DroppedPiRecord {
  readonly length: number;
  readonly head: string;
}

function makeJsonlFramer() {
  let buffer = "";
  let dropping = false;
  return (chunk: string) => {
    const lines: string[] = [];
    const dropped: DroppedPiRecord[] = [];
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf("\n", start);
      const end = newline < 0 ? chunk.length : newline;
      if (!dropping) {
        if (buffer.length + end - start > MAX_PI_RECORD_CHARS) {
          const head =
            buffer.slice(0, DROPPED_RECORD_HEAD_CHARS) +
            chunk.slice(start, start + Math.max(0, DROPPED_RECORD_HEAD_CHARS - buffer.length));
          dropped.push({ length: buffer.length + end - start, head });
          buffer = "";
          dropping = true;
        } else {
          buffer += chunk.slice(start, end);
        }
      }
      if (newline < 0) break;
      if (!dropping && buffer.length > 0) {
        lines.push(buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer);
      }
      buffer = "";
      dropping = false;
      start = newline + 1;
    }
    return { lines, dropped };
  };
}

// Pi serializes responses as `{ id, type: "response", ... }`, so the id survives in a dropped record's head.
const DROPPED_RESPONSE_ID = /^\{"id":"([^"\\]*)","type":"response"/;

function droppedResponseId(record: DroppedPiRecord): string | undefined {
  return DROPPED_RESPONSE_ID.exec(record.head)?.[1];
}

const UnknownFromJsonString = Schema.fromJsonString(Schema.Unknown);
const decodeJsonLine = Schema.decodeSync(UnknownFromJsonString);
const encodeJsonLine = Schema.encodeSync(UnknownFromJsonString);

const PI_ERROR_DETAIL_MAX_CHARS = 200;

function summarizePiError(error: unknown): string {
  const text = typeof error === "string" ? error : JSON.stringify(error);
  if (text === undefined) return "unknown error";
  return text.length > PI_ERROR_DETAIL_MAX_CHARS
    ? `${text.slice(0, PI_ERROR_DETAIL_MAX_CHARS)}…`
    : text;
}

// Only keep the start of the current line. Neither the line nor a captured value may
// reach errors or logs: extension output can contain credentials and prompts.
function makePiStderrDiagnosticTracker() {
  let prefix = "";
  let hint: typeof PiExitHint.Type | undefined;
  let lineNumber = 0;
  let hintLine = 0;
  let confirmedThrough = 0;

  const classify = () => {
    if (/^Error: This extension ctx is stale after session replacement\b/.test(prefix)) {
      hint = STALE_EXTENSION;
    } else if (/^Error: ENOTDIR: not a directory, mkdir\b/.test(prefix)) {
      hint = NOT_A_DIRECTORY;
    } else if (
      /^(?:\w*Error|error|FATAL ERROR|UnhandledPromiseRejection)(?: \[[^\]]+\])?:/.test(prefix)
    ) {
      hint = undefined;
    } else {
      return;
    }
    hintLine = lineNumber;
  };

  return {
    get lastLine() {
      return lineNumber;
    },
    confirmThrough(line: number) {
      confirmedThrough = Math.max(confirmedThrough, line);
    },
    push(chunk: string) {
      let start = 0;
      while (start < chunk.length) {
        if (!prefix) lineNumber++;
        const newline = chunk.indexOf("\n", start);
        const end = newline < 0 ? chunk.length : newline;
        prefix += chunk.slice(start, Math.min(end, start + 96 - prefix.length));
        if (newline < 0) break;
        classify();
        prefix = "";
        start = newline + 1;
      }
    },
    finish() {
      if (prefix) classify();
      // Allow a crash stack trace, but don't report a much earlier warning.
      return hintLine > confirmedThrough && lineNumber - hintLine <= 64 ? hint : undefined;
    },
  };
}

// Pi 0.84+ may exit 1 during import without any protocol output.
function describePiStdoutClosure(exitCode: number | undefined): string {
  if (exitCode === undefined || !Number.isFinite(exitCode)) {
    return "pi process closed stdout";
  }
  return `pi process exited with code ${exitCode}`;
}

function parsePiRecord(line: string): PiRpcRecord | undefined {
  try {
    const parsed: unknown = decodeJsonLine(line);
    return Predicate.isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `hasExited` guards each signal, since the OS can give a gone child's pid/pgid to another process.
 * `release` has the spawner signal Pi's group again, and Pi exits at once on a second SIGTERM, so it
 * runs only after Pi has exited. Returns the fiber that waits for a Pi still finishing after the grace.
 */
const terminatePiProcess = Effect.fn("PiRpc.terminatePiProcess")(function* (
  child: ChildProcessSpawner.ChildProcessHandle,
  release: Effect.Effect<void>,
  kill: (signal: NodeJS.Signals) => boolean,
  hasExited: () => boolean,
  groupGone: () => boolean,
) {
  if (hasExited() || !kill("SIGTERM")) return yield* release;
  yield* Effect.sleep(TERMINATION_POLL_INTERVAL).pipe(
    Effect.repeat({ until: groupGone }),
    Effect.timeoutOption(TERMINATION_GRACE),
  );
  if (groupGone()) return yield* release;
  // Pi itself is gone and left children behind. They kept the group, so its ID is still theirs.
  if (!(yield* child.isRunning.pipe(Effect.orElseSucceed(() => false)))) {
    kill("SIGKILL");
    return yield* release;
  }
  const forceKill = () => {
    if (!hasExited()) kill("SIGKILL");
  };
  // A hung Pi must not outlive the server.
  process.once("exit", forceKill);
  return yield* child.exitCode.pipe(
    Effect.exit,
    Effect.timeoutOption(Duration.subtract(TERMINATION_LIMIT, TERMINATION_GRACE)),
    Effect.andThen(
      Effect.sync(() => {
        process.off("exit", forceKill);
        forceKill();
      }),
    ),
    Effect.andThen(release),
    Effect.forkDetach,
  );
});

export const makePiRpcConnection = Effect.fnUntraced(function* (options: PiRpcSpawnOptions) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const scope = yield* Effect.scope;

  const spawnCommand = yield* resolveSpawnCommand(options.command, [...options.args], {
    env: options.env,
  }).pipe(Effect.mapError((cause) => new PiRpcError({ operation: "spawn", cause })));
  // Apart from `scope`, whose close must not signal a Pi that is still finishing.
  const childScope = yield* Scope.make();
  const release = Scope.close(childScope, Exit.void);
  let terminateProcess: Effect.Effect<Fiber.Fiber<void> | void> = release;
  // Register teardown before the spawn so interrupted setup cannot leak a detached process.
  yield* Scope.addFinalizer(
    scope,
    Effect.suspend(() => terminateProcess).pipe(Effect.ignore, Effect.uninterruptible),
  );
  const child = yield* spawner
    .spawn(
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        env: options.env,
        extendEnv: false,
        shell: spawnCommand.shell,
        detached: platform !== "win32",
        // On stdin EOF Pi quits without its SIGTERM handler, so the later SIGTERM kills it mid-cleanup.
        stdin: { stream: "pipe", endOnDone: false },
        forceKillAfter: TERMINATION_GRACE,
      }),
    )
    .pipe(
      Scope.provide(childScope),
      Effect.mapError((cause) => new PiRpcError({ operation: "spawn", cause })),
    );

  let childExited = false;
  let diagnosingStdoutClose = false;

  const killProcessGroup = (signal: NodeJS.Signals): boolean => {
    try {
      if (platform === "win32") {
        process.kill(Number(child.pid), signal);
      } else {
        signalProcessGroup(Number(child.pid), signal);
      }
      return true;
    } catch {
      return false;
    }
  };

  const hasExited = (): boolean => {
    if (childExited) return true;
    try {
      if (platform === "win32") process.kill(Number(child.pid), 0);
      else signalProcessGroup(Number(child.pid), 0);
      return false;
    } catch {
      return true;
    }
  };

  // EPERM means a group member is still alive, so only ESRCH ends the SIGTERM grace early.
  const processGroupGone = (): boolean => {
    try {
      signalProcessGroup(Number(child.pid), 0);
      return false;
    } catch (cause) {
      return (cause as NodeJS.ErrnoException | undefined)?.code === "ESRCH";
    }
  };

  // Windows process.kill leaves extension children and pipes alive; taskkill /T reaps the tree.
  const terminateWindowsTree = Effect.gen(function* () {
    if (hasExited()) return;
    const taskkill = yield* spawner.spawn(
      ChildProcess.make(windowsSystem32Path(yield* HostProcess.Environment, "taskkill.exe"), [
        "/PID",
        String(child.pid),
        "/T",
        "/F",
      ]),
    );
    yield* taskkill.exitCode;
  }).pipe(Effect.scoped, Effect.ignore);

  // Once: this scope's finalizer follows `terminate`, and a second SIGTERM would cut Pi off.
  terminateProcess = yield* Effect.cached(
    platform === "win32"
      ? terminateWindowsTree.pipe(Effect.andThen(release))
      : terminatePiProcess(child, release, killProcessGroup, hasExited, processGroupGone),
  );
  if (options.hold !== undefined) yield* options.hold(Number(child.pid));

  const pendingRequests = new Map<string, PendingPiRequest>();
  const events = yield* Queue.unbounded<PiRpcRecord, PiRpcError>();
  const outgoing = yield* Queue.unbounded<Uint8Array, PiRpcError>();
  const transportDown = yield* Deferred.make<never, PiRpcError>();
  const exitDeferred = yield* Deferred.make<number, PiRpcError>();
  let nextRequestId = 0;

  const failTransport = Effect.fn("PiRpc.failTransport")(function* (error: PiRpcError) {
    const claimed = yield* Deferred.fail(transportDown, error);
    if (!claimed) return;
    for (const [key, pending] of pendingRequests) {
      pendingRequests.delete(key);
      yield* Deferred.fail(pending.deferred, error);
    }
    yield* Queue.fail(outgoing, error);
    yield* Queue.fail(events, error);
  });

  // Reported before LF arrives so the request fails now instead of waiting out its timeout.
  const routeDroppedRecords = Effect.fnUntraced(function* (
    dropped: ReadonlyArray<DroppedPiRecord>,
  ) {
    for (const record of dropped) {
      yield* Effect.logWarning("Dropping oversized pi stdout record.", {
        recordLength: record.length,
        maxRecordLength: MAX_PI_RECORD_CHARS,
      });
      const id = droppedResponseId(record);
      const pending = id === undefined ? undefined : pendingRequests.get(id);
      if (id === undefined || pending === undefined) continue;
      pendingRequests.delete(id);
      yield* Deferred.fail(
        pending.deferred,
        new PiRpcError({
          operation: pending.operation,
          detail: `response is larger than the ${MAX_PI_RECORD_CHARS}-character limit`,
        }),
      );
    }
  });

  const stderrDiagnostic = makePiStderrDiagnosticTracker();
  const routeRecord =
    /* Protocol records and writes include streaming deltas; avoid a span per record. */
    Effect.fnUntraced(function* (record: PiRpcRecord) {
      if (record["type"] === "response" && typeof record["id"] === "string") {
        const pending = pendingRequests.get(record["id"]);
        if (pending !== undefined) {
          pendingRequests.delete(record["id"]);
          if (record["success"] === true) {
            // Stdout can lag stderr. A successful round trip (including the settle probe)
            // only proves Pi survived diagnostics already seen before the request.
            stderrDiagnostic.confirmThrough(pending.stderrLine);
            yield* Deferred.succeed(pending.deferred, record["data"]);
          } else {
            yield* Deferred.fail(
              pending.deferred,
              new PiRpcError({
                operation: String(record["command"] ?? "request"),
                detail: summarizePiError(record["error"]),
                ...(record["error"] === undefined ? {} : { cause: record["error"] }),
              }),
            );
          }
          return;
        }
      }
      yield* Queue.offer(events, record);
    });

  // Watch exit before reading stdout so immediate crashes populate exitDeferred for diagnosis.
  yield* child.exitCode.pipe(
    Effect.matchEffect({
      onFailure: (cause) =>
        Deferred.fail(exitDeferred, new PiRpcError({ operation: "exit", cause })),
      onSuccess: (code) =>
        Effect.suspend(() => {
          childExited = true;
          return Deferred.succeed(exitDeferred, Number(code));
        }),
    }),
    Effect.forkIn(scope),
  );

  const stderrFiber = yield* child.stderr.pipe(
    Stream.decodeText(),
    Stream.runForEach((chunk) =>
      Effect.suspend(() => {
        stderrDiagnostic.push(chunk);
        return chunk.trim().length === 0
          ? Effect.void
          : // Log stderr length only; unbounded text may contain credentials or prompts.
            Effect.logDebug("pi stderr", { stderrLength: chunk.length });
      }),
    ),
    Effect.ignore,
    Effect.forkIn(scope),
  );

  yield* Effect.gen(function* () {
    const frame = makeJsonlFramer();
    yield* child.stdout.pipe(
      Stream.decodeText(),
      Stream.runForEach((chunk) =>
        Effect.gen(function* () {
          const { lines, dropped } = frame(chunk);
          yield* routeDroppedRecords(dropped);
          for (const line of lines) {
            const record = parsePiRecord(line);
            if (record === undefined) {
              yield* Effect.logDebug("Dropping non-JSON pi stdout line.", {
                lineLength: line.length,
              });
              continue;
            }
            yield* routeRecord(record);
          }
        }),
      ),
    );
    const flushed = frame("\n");
    yield* routeDroppedRecords(flushed.dropped);
    for (const line of flushed.lines) {
      const trailing = parsePiRecord(line);
      if (trailing !== undefined) yield* routeRecord(trailing);
    }
  }).pipe(
    Effect.matchCauseEffect({
      onFailure: (cause) => failTransport(new PiRpcError({ operation: "read", cause })),
      // The enclosing operation owns the span for this inline handler.
      onSuccess: Effect.fnUntraced(function* () {
        // Claim stdout-close diagnosis before waiting so broken stdin cannot replace the exit error.
        diagnosingStdoutClose = true;
        // An extension can inherit stderr. Share the wall-clock deadline with the
        // exit wait and keep the exit code even if the pipe never closes.
        let exitCode: number | undefined;
        yield* Deferred.await(exitDeferred).pipe(
          Effect.tap((code) => {
            exitCode = code;
            return code === 0 ? Effect.void : Fiber.await(stderrFiber);
          }),
          Effect.ignore,
          Effect.timeoutOption(STDOUT_CLOSE_DIAGNOSIS_TIMEOUT),
          Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
        );
        return yield* failTransport(
          new PiRpcError({
            operation: "read",
            detail: describePiStdoutClosure(exitCode),
            exitHint: exitCode ? stderrDiagnostic.finish() : undefined,
          }),
        );
      }),
    }),
    Effect.forkIn(scope),
  );

  // Start the reader first so stdout-close diagnosis can win over broken-pipe stdin.
  yield* Stream.fromQueue(outgoing).pipe(
    Stream.run(child.stdin),
    Effect.catchCause((cause) =>
      diagnosingStdoutClose
        ? Effect.void
        : failTransport(new PiRpcError({ operation: "write", cause })),
    ),
    Effect.forkIn(scope),
  );

  const send =
    /* Protocol records and writes include streaming deltas; avoid a span per record. */
    Effect.fnUntraced(function* (record: PiRpcRecord): Effect.fn.Return<void, PiRpcError> {
      const accepted = yield* Queue.offer(
        outgoing,
        new TextEncoder().encode(`${encodeJsonLine(record)}\n`),
      );
      if (!accepted) {
        return yield* Deferred.await(transportDown);
      }
    });

  const request = Effect.fn("PiRpc.request")(function* (
    record: PiRpcRecord,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  ): Effect.fn.Return<unknown, PiRpcError | PiRpcTimeoutError> {
    const id = `t3-${nextRequestId++}`;
    const deferred = yield* Deferred.make<unknown, PiRpcError>();
    const operation = String(record["type"] ?? "request");
    pendingRequests.set(id, { operation, deferred, stderrLine: stderrDiagnostic.lastLine });
    yield* send({ ...record, id }).pipe(
      Effect.tapError(() => Effect.sync(() => pendingRequests.delete(id))),
    );
    return yield* Effect.raceFirst(Deferred.await(deferred), Deferred.await(transportDown)).pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(timeoutMs),
        orElse: () =>
          Effect.fail(
            new PiRpcTimeoutError({
              operation,
              timeoutMs,
            }),
          ),
      }),
      Effect.onInterrupt(() => Effect.sync(() => pendingRequests.delete(id))),
      Effect.onError(() => Effect.sync(() => pendingRequests.delete(id))),
    );
  });

  return {
    send,
    request,
    events,
    exited: Deferred.await(exitDeferred),
    terminate: failTransport(
      new PiRpcError({ operation: "terminate", detail: "pi process was stopped" }),
    ).pipe(Effect.andThen(terminateProcess), Effect.ignore, Effect.uninterruptible),
    afterExit: (effect) =>
      Effect.flatMap(terminateProcess, (finishing) =>
        finishing === undefined
          ? effect
          : Fiber.await(finishing).pipe(Effect.andThen(effect), Effect.forkDetach, Effect.asVoid),
      ),
  } satisfies PiRpcConnection;
});
