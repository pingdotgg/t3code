// @effect-diagnostics nodeBuiltinImport:off - The tool PATH needs the home folder; process.env feeds child environments.
import * as NodeOS from "node:os";

import { LabServantCommandError } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { makeRedactor, shorten, stripAnsi, type Redactor } from "./lib/redaction.ts";

export interface ExecOptions {
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>>;
  /** Text written to stdin. */
  readonly input?: string;
  /** File streamed to stdin. */
  readonly inputFile?: string;
  readonly timeout?: Duration.Input;
  /** Receives stdout and stderr, unredacted, as they arrive. */
  readonly onOutput?: (chunk: string) => Effect.Effect<void>;
}

export interface ArtisanOptions extends Omit<ExecOptions, "cwd"> {
  /** APP_ENV for the command; `local` when omitted. */
  readonly appEnv?: string;
}

export interface SpawnOptions {
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>>;
}

/** A running command in its own process group. Closing the scope stops the whole group. */
export interface LabServantProcess {
  readonly pid: number;
  readonly write: (text: string) => Effect.Effect<void>;
  /** Closes stdin, as Ctrl-D does. */
  readonly endInput: Effect.Effect<void>;
  readonly stdout: Stream.Stream<string, LabServantCommandError>;
  readonly stderr: Stream.Stream<string, LabServantCommandError>;
  /** Waits for exit and returns the exit code. */
  readonly wait: Effect.Effect<number, LabServantCommandError>;
  /** Signals the process group; SIGTERM escalates to SIGKILL after five seconds. */
  readonly kill: (signal?: "SIGTERM" | "SIGINT" | "SIGKILL") => Effect.Effect<void>;
}

export class LabServantExec extends Context.Service<
  LabServantExec,
  {
    /** Runs a command to completion and returns its stdout. */
    readonly run: (
      argv: ReadonlyArray<string>,
      options: ExecOptions,
    ) => Effect.Effect<string, LabServantCommandError>;
    /**
     * `php artisan …` with LabServant's conventions: a 2 GB memory limit,
     * `--no-interaction` except for `test`, no IDE-helper rewrites after migrations.
     */
    readonly artisan: (
      cwd: string,
      args: ReadonlyArray<string>,
      options?: ArtisanOptions,
    ) => Effect.Effect<string, LabServantCommandError>;
    /** Starts an interactive command; it is stopped when the scope closes. */
    readonly spawn: (
      argv: ReadonlyArray<string>,
      options: SpawnOptions,
    ) => Effect.Effect<LabServantProcess, LabServantCommandError, Scope.Scope>;
    /** Known secrets, filled from the source checkout when LabServant starts. */
    readonly redactor: Redactor;
  }
>()("t3/labservant/LabServantExec") {}

const KEEP_LIMIT = 2_000_000;
const ERROR_OUTPUT_LIMIT = 3000;
const FORCE_KILL_AFTER = "5 seconds";
const DEFAULT_TIMEOUT = "2 hours";

/** Tools LabServant shells out to, found even when the server starts outside a login shell. */
export function toolPath(current = process.env.PATH ?? "", home = NodeOS.homedir()): string {
  const extra = [
    `${home}/Library/Application Support/Herd/bin`,
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  return [...extra, ...current.split(":")]
    .filter((entry, index, all) => entry !== "" && all.indexOf(entry) === index)
    .join(":");
}

/** `artisan migrate` for PHP artisan calls, otherwise the program's name. Never arguments. */
export function commandLabel(argv: ReadonlyArray<string>): string {
  const artisan = argv[0] === "php" ? argv.indexOf("artisan") : -1;
  if (artisan > 0) {
    const name = argv.slice(artisan + 1).find((arg) => !arg.startsWith("-"));
    return name === undefined ? "artisan" : `artisan ${name}`;
  }
  return (argv[0] ?? "command").replace(/^.*\//, "");
}

/** PHP conventions every command gets, whichever way it is started. */
export function prepareCommand(
  argv: ReadonlyArray<string>,
  env: Readonly<Record<string, string>> = {},
): { readonly argv: ReadonlyArray<string>; readonly env: Readonly<Record<string, string>> } {
  let nextArgv = argv;
  let nextEnv = env;
  if (argv[0] === "php" && argv[1] === "artisan" && argv[2]?.startsWith("migrate"))
    nextEnv = { ...env, IDE_HELPER_POST_MIGRATE: "false" };
  if (argv[0] === "php" && argv[1] !== "-d")
    nextArgv = ["php", "-d", "memory_limit=2048M", ...argv.slice(1)];
  return { argv: nextArgv, env: nextEnv };
}

const artisanArgv = (args: ReadonlyArray<string>) =>
  // Pest forwards unknown options, so the test command must not receive console flags.
  ["php", "artisan", ...args, ...(args[0] === "test" ? [] : ["--no-interaction"])] as const;

const artisanEnv = (options: ArtisanOptions) => ({
  APP_ENV: options.appEnv ?? "local",
  ...options.env,
});

const keep = (text: string, value: string) =>
  (text.length > KEEP_LIMIT ? text.slice(-KEEP_LIMIT / 2) : text) + value;

const failure = (
  redactor: Redactor,
  argv: ReadonlyArray<string>,
  input: { readonly exitCode: number | null; readonly signal?: string; readonly output: string },
) =>
  new LabServantCommandError({
    command: commandLabel(argv),
    exitCode: input.exitCode,
    signal: input.signal ?? null,
    output: shorten(redactor.scrub(stripAnsi(input.output)).trim(), ERROR_OUTPUT_LIMIT),
  });

const make = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const redactor = makeRedactor();
  const path = toolPath();

  const startFailure = (argv: ReadonlyArray<string>) => (cause: unknown) =>
    failure(redactor, argv, {
      exitCode: null,
      output: cause instanceof Error ? cause.message : String(cause),
    });

  const spawnChild = (
    argv: ReadonlyArray<string>,
    options: {
      readonly cwd: string;
      readonly env: Readonly<Record<string, string>>;
      readonly stdin: ChildProcess.CommandInput;
    },
  ) =>
    spawner
      .spawn(
        ChildProcess.make(argv[0] ?? "", argv.slice(1), {
          cwd: options.cwd,
          env: { PATH: path, ...options.env },
          extendEnv: true,
          // Its own process group, so stopping it also stops children such as PHPUnit workers.
          detached: true,
          forceKillAfter: FORCE_KILL_AFTER,
          stdin: options.stdin,
        }),
      )
      .pipe(
        Effect.mapError(startFailure(argv)),
        Effect.catchDefect((cause) => Effect.fail(startFailure(argv)(cause))),
      );

  const run = Effect.fn("LabServantExec.run")(function* (
    rawArgv: ReadonlyArray<string>,
    options: ExecOptions,
  ) {
    const { argv, env } = prepareCommand(rawArgv, options.env);
    yield* Effect.annotateCurrentSpan("labservant.command", commandLabel(argv));
    const stdin: ChildProcess.CommandInput =
      options.inputFile !== undefined
        ? fileSystem.stream(options.inputFile)
        : options.input !== undefined
          ? Stream.encodeText(Stream.make(options.input))
          : "ignore";
    const outcome = yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawnChild(argv, { cwd: options.cwd, env, stdin });
        let stdout = "";
        let combined = "";
        const collect = (
          stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>,
          isStdout: boolean,
        ) =>
          stream.pipe(
            Stream.decodeText,
            Stream.runForEach((text) =>
              Effect.suspend(() => {
                if (isStdout) stdout = keep(stdout, text);
                combined = keep(combined, text);
                return options.onOutput === undefined ? Effect.void : options.onOutput(text);
              }),
            ),
          );
        // A process ended by a signal has no exit code; `null` stands for it.
        const exited = handle.exitCode.pipe(
          Effect.map((code): number | null => Number(code)),
          Effect.orElseSucceed(() => null),
        );
        const [, , exitCode] = yield* Effect.all(
          [collect(handle.stdout, true), collect(handle.stderr, false), exited],
          { concurrency: "unbounded" },
        ).pipe(Effect.mapError(startFailure(argv)));
        return { exitCode, stdout, combined };
      }),
    ).pipe(Effect.timeoutOption(options.timeout ?? DEFAULT_TIMEOUT));
    if (Option.isNone(outcome))
      return yield* failure(redactor, argv, { exitCode: null, signal: "timeout", output: "" });
    if (outcome.value.exitCode !== 0)
      return yield* failure(redactor, argv, {
        exitCode: outcome.value.exitCode,
        ...(outcome.value.exitCode === null ? { signal: "signal" } : {}),
        output: outcome.value.combined,
      });
    return outcome.value.stdout;
  });

  const spawn = Effect.fn("LabServantExec.spawn")(function* (
    rawArgv: ReadonlyArray<string>,
    options: SpawnOptions,
  ) {
    const { argv, env } = prepareCommand(rawArgv, options.env);
    yield* Effect.annotateCurrentSpan("labservant.command", commandLabel(argv));
    const input = yield* Queue.unbounded<string, Cause.Done>();
    const handle = yield* spawnChild(argv, {
      cwd: options.cwd,
      env,
      stdin: Stream.encodeText(Stream.fromQueue(input)),
    });
    const text = (stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>) =>
      stream.pipe(Stream.decodeText, Stream.mapError(startFailure(argv)));
    return {
      pid: Number(handle.pid),
      write: (chunk) => Queue.offer(input, chunk).pipe(Effect.asVoid),
      endInput: Queue.end(input).pipe(Effect.asVoid),
      stdout: text(handle.stdout),
      stderr: text(handle.stderr),
      wait: handle.exitCode.pipe(Effect.map(Number), Effect.mapError(startFailure(argv))),
      kill: (signal = "SIGTERM") =>
        handle
          .kill({
            killSignal: signal,
            ...(signal === "SIGKILL" ? {} : { forceKillAfter: FORCE_KILL_AFTER }),
          })
          .pipe(Effect.ignore),
    } satisfies LabServantProcess;
  });

  const artisan = Effect.fn("LabServantExec.artisan")(function* (
    cwd: string,
    args: ReadonlyArray<string>,
    options: ArtisanOptions = {},
  ) {
    return yield* run(artisanArgv(args), { ...options, cwd, env: artisanEnv(options) });
  });

  return LabServantExec.of({ run, artisan, spawn, redactor });
});

export const layer = Layer.effect(LabServantExec, make);

// ── Scripted fake ────────────────────────────────────────────────────────────

export interface FakeCall {
  /** After LabServant's PHP conventions are applied. */
  readonly argv: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly input?: string;
}

export type FakeResult = string | { readonly exitCode: number; readonly output?: string };

/** Answers one command; `output` streams like the real command's stdout and stderr. */
export type FakeRun = (
  call: FakeCall,
  output: (chunk: string) => Effect.Effect<void>,
) => Effect.Effect<FakeResult>;

/** Plays an interactive command: reads `input`, writes to stdout or stderr, returns the exit code. */
export type FakeSession = (io: {
  readonly call: FakeCall;
  readonly input: Stream.Stream<string>;
  readonly stdout: (text: string) => Effect.Effect<void>;
  readonly stderr: (text: string) => Effect.Effect<void>;
}) => Effect.Effect<number>;

export interface FakeScript {
  /** Keyed by program name (`git`) or `artisan <command>`. */
  readonly run?: Readonly<Record<string, FakeRun>>;
  readonly spawn?: Readonly<Record<string, FakeSession>>;
}

export interface FakeExec {
  readonly layer: Layer.Layer<LabServantExec>;
  /** Every command started, in order. */
  readonly calls: Array<FakeCall>;
  /** Process ids of spawned sessions whose scope closed or that were killed. */
  readonly stopped: Array<number>;
}

/** A LabServantExec that plays scripted answers; unscripted commands fail with exit 127. */
export function makeFake(script: FakeScript = {}): FakeExec {
  const calls: Array<FakeCall> = [];
  const stopped: Array<number> = [];
  let nextPid = 4000;
  const redactor = makeRedactor();

  const run = Effect.fn("LabServantExec.fakeRun")(function* (
    rawArgv: ReadonlyArray<string>,
    options: ExecOptions,
  ) {
    const { argv, env } = prepareCommand(rawArgv, options.env);
    const call: FakeCall = {
      argv,
      cwd: options.cwd,
      env,
      ...(options.input === undefined ? {} : { input: options.input }),
    };
    calls.push(call);
    const handler = script.run?.[commandLabel(argv)];
    if (handler === undefined)
      return yield* failure(redactor, argv, { exitCode: 127, output: "not scripted" });
    let combined = "";
    const result = yield* handler(call, (chunk) =>
      Effect.suspend(() => {
        combined += chunk;
        return options.onOutput === undefined ? Effect.void : options.onOutput(chunk);
      }),
    );
    if (typeof result === "string") return result;
    if (result.exitCode !== 0)
      return yield* failure(redactor, argv, {
        exitCode: result.exitCode,
        output: combined + (result.output ?? ""),
      });
    return result.output ?? "";
  });

  const spawn = Effect.fn("LabServantExec.fakeSpawn")(function* (
    rawArgv: ReadonlyArray<string>,
    options: SpawnOptions,
  ) {
    const { argv, env } = prepareCommand(rawArgv, options.env);
    const call: FakeCall = { argv, cwd: options.cwd, env };
    calls.push(call);
    const session = script.spawn?.[commandLabel(argv)];
    if (session === undefined)
      return yield* failure(redactor, argv, { exitCode: 127, output: "not scripted" });
    const pid = nextPid++;
    const input = yield* Queue.unbounded<string, Cause.Done>();
    const stdout = yield* Queue.unbounded<string, Cause.Done>();
    const stderr = yield* Queue.unbounded<string, Cause.Done>();
    let stoppedOnce = false;
    const markStopped = Effect.sync(() => {
      if (stoppedOnce) return;
      stoppedOnce = true;
      stopped.push(pid);
    });
    const fiber = yield* session({
      call,
      input: Stream.fromQueue(input),
      stdout: (text) => Queue.offer(stdout, text).pipe(Effect.asVoid),
      stderr: (text) => Queue.offer(stderr, text).pipe(Effect.asVoid),
    }).pipe(
      Effect.ensuring(Effect.all([Queue.end(stdout), Queue.end(stderr)], { discard: true })),
      Effect.onInterrupt(() => markStopped),
      Effect.forkScoped,
    );
    return {
      pid,
      write: (text) => Queue.offer(input, text).pipe(Effect.asVoid),
      endInput: Queue.end(input).pipe(Effect.asVoid),
      stdout: Stream.fromQueue(stdout),
      stderr: Stream.fromQueue(stderr),
      wait: Fiber.await(fiber).pipe(
        Effect.map((exit) => (Exit.isSuccess(exit) ? exit.value : 143)),
      ),
      kill: () => Fiber.interrupt(fiber).pipe(Effect.andThen(markStopped)),
    } satisfies LabServantProcess;
  });

  const artisan = Effect.fn("LabServantExec.fakeArtisan")(function* (
    cwd: string,
    args: ReadonlyArray<string>,
    options: ArtisanOptions = {},
  ) {
    return yield* run(artisanArgv(args), { ...options, cwd, env: artisanEnv(options) });
  });

  return {
    calls,
    stopped,
    layer: Layer.succeed(LabServantExec, LabServantExec.of({ run, artisan, spawn, redactor })),
  };
}
