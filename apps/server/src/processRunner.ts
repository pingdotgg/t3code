import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { timeoutProcessOption } from "./process/processDeadline.ts";
import * as WorkerProcessSpawner from "./process/WorkerProcessSpawner.ts";
import {
  collectUint8StreamText,
  decodeUtf8,
  type CollectedUint8StreamText,
} from "@t3tools/provider-core/server/collectStreamText";

export interface ProcessRunInput {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  /** Run this text through the shell named by command. */
  readonly shellCommand?: string | undefined;
  readonly cwd?: string | undefined;
  readonly spawnCwd?: string | undefined;
  readonly timeout?: Duration.Input | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly stdin?: string | undefined;
  /** Receives every stdout chunk, including bytes beyond the buffered output limit. */
  readonly onStdoutChunk?: ((chunk: Uint8Array) => void) | undefined;
  /** Runs after successful spawn, before cancellation can interrupt acquisition. */
  readonly onSpawn?: (() => void) | undefined;
  readonly maxOutputBytes?: number | undefined;
  readonly outputMode?: "error" | "truncate" | undefined;
  readonly truncatedMarker?: string | undefined;
  /** Timed-out results discard partial stdout/stderr. */
  readonly timeoutBehavior?: "error" | "timedOutResult" | undefined;
  /**
   * `false` keeps a short helper in the server's process group. A detached one leads a group of
   * its own, which the spawner signals after a failed exit, when that number may already be freed.
   */
  readonly detached?: boolean | undefined;
}

export interface ProcessRunOutput {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: ChildProcessSpawner.ExitCode | null;
  readonly timedOut: boolean;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
  readonly stdoutInvalidUtf8: boolean;
  readonly stderrInvalidUtf8: boolean;
}

const ProcessInvocationFields = {
  command: Schema.String,
  argumentCount: Schema.Number,
  cwd: Schema.optional(Schema.String),
  spawnCwd: Schema.optional(Schema.String),
};

const formatProcessInvocation = (input: {
  readonly command: string;
  readonly cwd?: string | undefined;
  readonly spawnCwd?: string | undefined;
}): string => {
  const executionCwd = input.spawnCwd ?? input.cwd;
  return executionCwd === undefined
    ? `'${input.command}'`
    : `'${input.command}' in '${executionCwd}'`;
};

export class ProcessSpawnError extends Schema.TaggedError<ProcessSpawnError>()(
  "ProcessSpawnError",
  {
    ...ProcessInvocationFields,
    resolvedCommand: Schema.optional(Schema.String),
    resolvedArgumentCount: Schema.optional(Schema.Number),
    shell: Schema.optional(Schema.Boolean),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to spawn process ${formatProcessInvocation(this)}`;
  }
}

export class ProcessStdinError extends Schema.TaggedError<ProcessStdinError>()(
  "ProcessStdinError",
  {
    ...ProcessInvocationFields,
    stdinBytes: Schema.Number,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to write stdin for process ${formatProcessInvocation(this)}`;
  }
}

export class ProcessOutputLimitError extends Schema.TaggedError<ProcessOutputLimitError>()(
  "ProcessOutputLimitError",
  {
    ...ProcessInvocationFields,
    stream: Schema.Literals(["stdout", "stderr"]),
    maxBytes: Schema.Number,
    observedBytes: Schema.Number,
  },
) {
  override get message(): string {
    return `Process ${formatProcessInvocation(this)} ${this.stream} produced ${this.observedBytes} bytes, exceeding the ${this.maxBytes} byte limit`;
  }
}

export class ProcessReadError extends Schema.TaggedError<ProcessReadError>()("ProcessReadError", {
  ...ProcessInvocationFields,
  stream: Schema.Literals(["stdout", "stderr", "exitCode"]),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to read ${this.stream} for process ${formatProcessInvocation(this)}`;
  }
}

export class ProcessTimeoutError extends Schema.TaggedError<ProcessTimeoutError>()(
  "ProcessTimeoutError",
  {
    ...ProcessInvocationFields,
    timeoutMs: Schema.Number,
  },
) {
  override get message(): string {
    return `Process ${formatProcessInvocation(this)} timed out after ${this.timeoutMs}ms`;
  }
}

export const ProcessRunError = Schema.Union([
  ProcessSpawnError,
  ProcessStdinError,
  ProcessOutputLimitError,
  ProcessReadError,
  ProcessTimeoutError,
]);
export type ProcessRunError = typeof ProcessRunError.Type;

export class ProcessRunner extends Context.Service<
  ProcessRunner,
  {
    readonly run: (input: ProcessRunInput) => Effect.Effect<ProcessRunOutput, ProcessRunError>;
  }
>()("t3/processRunner") {}

const DEFAULT_TIMEOUT = "60 seconds";
// Keep SIGTERM-ignoring helpers from blocking timeouts or graceful shutdown.
const FORCE_KILL_AFTER = "1 second";
const DEFAULT_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

const collectText = Effect.fnUntraced(function* (input: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string | undefined;
  readonly spawnCwd?: string | undefined;
  readonly streamName: "stdout" | "stderr";
  readonly stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>;
  readonly maxOutputBytes: number;
  readonly outputMode: "error" | "truncate";
  readonly truncatedMarker: string;
}) {
  const stream = input.stream.pipe(
    Stream.mapError(
      (cause) =>
        new ProcessReadError({
          command: input.command,
          argumentCount: input.args.length,
          cwd: input.cwd,
          spawnCwd: input.spawnCwd,
          stream: input.streamName,
          cause,
        }),
    ),
  );

  if (input.outputMode === "truncate") {
    return yield* collectUint8StreamText({
      stream,
      maxBytes: input.maxOutputBytes,
      truncatedMarker: input.truncatedMarker,
    });
  }

  return yield* stream.pipe(
    Stream.runFoldEffect<
      {
        readonly chunks: Uint8Array<ArrayBufferLike>[];
        readonly bytes: number;
      },
      Uint8Array<ArrayBufferLike>,
      ProcessOutputLimitError | ProcessReadError,
      never
    >(
      () => ({ chunks: [], bytes: 0 }),
      (state, chunk) => {
        const remainingBytes = input.maxOutputBytes - state.bytes;
        if (chunk.byteLength > remainingBytes) {
          return Effect.fail(
            new ProcessOutputLimitError({
              command: input.command,
              argumentCount: input.args.length,
              cwd: input.cwd,
              spawnCwd: input.spawnCwd,
              stream: input.streamName,
              maxBytes: input.maxOutputBytes,
              observedBytes: state.bytes + chunk.byteLength,
            }),
          );
        }

        state.chunks.push(chunk);
        return Effect.succeed({
          chunks: state.chunks,
          bytes: state.bytes + chunk.byteLength,
        });
      },
    ),
    Effect.map((state): CollectedUint8StreamText => ({
      ...decodeUtf8(Buffer.concat(state.chunks, state.bytes)),
      bytes: state.bytes,
      truncated: false,
    })),
  );
});

const TIMED_OUT_RESULT = {
  stdout: "",
  stderr: "",
  code: null,
  timedOut: true,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
} satisfies ProcessRunOutput;

const commandName = (command: string) => command.replace(/^.*[\\/]/, "");

const runProcessCore = Effect.fn("processRunner.runProcessCore")(function* (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  input: ProcessRunInput,
): Effect.fn.Return<ProcessRunOutput, ProcessRunError, Scope.Scope> {
  yield* Effect.annotateCurrentSpan("process.command", commandName(input.command));
  const timeout = Duration.fromInputUnsafe(input.timeout ?? DEFAULT_TIMEOUT);
  const timedOut =
    input.timeoutBehavior === "timedOutResult"
      ? Effect.succeed(TIMED_OUT_RESULT)
      : Effect.fail(
          new ProcessTimeoutError({
            command: input.command,
            argumentCount: input.args.length,
            cwd: input.cwd,
            spawnCwd: input.spawnCwd,
            timeoutMs: Duration.toMillis(timeout),
          }),
        );
  const maxOutputBytes = input.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const outputMode = input.outputMode ?? "error";
  const truncatedMarker = input.truncatedMarker ?? "";
  const extendEnv = input.env !== undefined;
  const spawnProcess = Effect.fnUntraced(function* () {
    const cwd = input.spawnCwd ?? input.cwd;
    const spawnCommand =
      input.shellCommand === undefined
        ? yield* resolveSpawnCommand(input.command, input.args, {
            cwd,
            ...(input.env === undefined ? {} : { env: input.env, extendEnv }),
          })
        : { command: input.shellCommand, args: [], shell: input.command };

    const toSpawnError = (cause: unknown) =>
      new ProcessSpawnError({
        command: input.command,
        argumentCount: input.args.length,
        cwd: input.cwd,
        spawnCwd: input.spawnCwd,
        resolvedCommand: input.shellCommand === undefined ? spawnCommand.command : input.command,
        resolvedArgumentCount: spawnCommand.args.length,
        shell: spawnCommand.shell !== false,
        cause,
      });

    const spawn = spawner
      .spawn(
        ChildProcess.make(spawnCommand.command, spawnCommand.args, {
          ...(cwd ? { cwd } : {}),
          ...(input.env !== undefined
            ? {
                env: input.env,
                extendEnv,
              }
            : {}),
          shell: spawnCommand.shell,
          forceKillAfter: FORCE_KILL_AFTER,
          ...(input.detached === undefined ? {} : { detached: input.detached }),
        }),
      )
      .pipe(
        Effect.mapError(toSpawnError),
        // Synchronous spawn throws arrive as defects; recover them too so callers see typed spawn failures.
        Effect.catchDefect((cause) => Effect.fail(toSpawnError(cause))),
      );
    return yield* input.onSpawn === undefined
      ? spawn
      : spawn.pipe(
          Effect.tap(() => Effect.sync(() => input.onSpawn?.())),
          Effect.uninterruptible,
        );
  });
  // Starting the process and running it each get the whole timeout.
  const spawned = yield* spawnProcess().pipe(timeoutProcessOption(timeout));
  if (Option.isNone(spawned)) return yield* timedOut;
  const child = spawned.value;

  const stdin = input.stdin;
  const onStdoutChunk = input.onStdoutChunk;
  const writeStdin =
    stdin === undefined
      ? Effect.void
      : Stream.run(Stream.encodeText(Stream.make(stdin)), child.stdin).pipe(
          Effect.mapError(
            (cause) =>
              new ProcessStdinError({
                command: input.command,
                argumentCount: input.args.length,
                cwd: input.cwd,
                spawnCwd: input.spawnCwd,
                stdinBytes: Buffer.byteLength(stdin),
                cause,
              }),
          ),
        );

  const waitForExit = Effect.fnUntraced(function* () {
    const [stdout, stderr] = yield* Effect.all(
      [
        collectText({
          command: input.command,
          args: input.args,
          cwd: input.cwd,
          spawnCwd: input.spawnCwd,
          streamName: "stdout",
          stream: onStdoutChunk
            ? child.stdout.pipe(Stream.tap((chunk) => Effect.sync(() => onStdoutChunk(chunk))))
            : child.stdout,
          maxOutputBytes,
          outputMode,
          truncatedMarker,
        }),
        collectText({
          command: input.command,
          args: input.args,
          cwd: input.cwd,
          spawnCwd: input.spawnCwd,
          streamName: "stderr",
          stream: child.stderr,
          maxOutputBytes,
          outputMode,
          truncatedMarker,
        }),
        writeStdin,
      ],
      { concurrency: "unbounded" },
    );

    const exitCode = yield* child.exitCode.pipe(
      Effect.mapError(
        (cause) =>
          new ProcessReadError({
            command: input.command,
            argumentCount: input.args.length,
            cwd: input.cwd,
            spawnCwd: input.spawnCwd,
            stream: "exitCode",
            cause,
          }),
      ),
    );

    return {
      stdout: stdout.text,
      stderr: stderr.text,
      code: exitCode,
      timedOut: false,
      stdoutTruncated: stdout.truncated,
      stderrTruncated: stderr.truncated,
      stdoutInvalidUtf8: stdout.invalidUtf8,
      stderrInvalidUtf8: stderr.invalidUtf8,
    } satisfies ProcessRunOutput;
  });
  const output = yield* waitForExit().pipe(timeoutProcessOption(timeout));
  return Option.isSome(output) ? output.value : yield* timedOut;
});

/** @public */
export const make = Effect.fn("ProcessRunner.make")(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const run: ProcessRunner["Service"]["run"] = (input) =>
    runProcessCore(spawner, input).pipe(Effect.scoped);

  return ProcessRunner.of({
    run,
  });
});

// Unmemoized, like layerCommands: a memoized runner keeps the first branch's spawner.
export const layer = Layer.fromBuild((memoMap, scope) =>
  Effect.gen(function* () {
    const spawner = yield* Layer.buildWithMemoMap(
      WorkerProcessSpawner.layerCommands,
      memoMap,
      scope,
    );
    return Context.make(ProcessRunner, yield* make().pipe(Effect.provide(spawner)));
  }),
);
