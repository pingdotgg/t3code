import type { ProjectRuntimeConfig } from "@t3tools/contracts";
import { toHostPath, toRuntimePath } from "@t3tools/shared/projectRuntimes";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import {
  buildRuntimeExec,
  isRuntimeFailureExit,
  makeRuntimeMarkerParser,
  mapRuntimeArg,
  runtimeEnvironment,
  type RuntimeProcessMarker,
} from "../runtimeExec.ts";
import {
  GitOnHost,
  GitRuntimeRouterSlot,
  unavailableError,
  type GitRuntimeRouter,
  type RoutedGitPlan,
  type RuntimeGitUnavailableError,
} from "./RuntimeGitRouter.ts";
import { parseGitInvocation } from "./gitCommandKind.ts";

const MAX_PENDING_STDERR_BYTES = 64 * 1024;
const STDERR_DRAIN_AFTER_EXIT = "1 second";
const STOP_BUDGET = "10 seconds";
const STDOUT_MAPPED_SUBCOMMANDS: ReadonlySet<string> = new Set(["rev-parse", "worktree"]);
const PATH_LIST_ENV_NAMES: ReadonlySet<string> = new Set(["GIT_ALTERNATE_OBJECT_DIRECTORIES"]);

type Spawner = ChildProcessSpawner.ChildProcessSpawner["Service"];
type Handle = ChildProcessSpawner.ChildProcessHandle;

const wordText = (word: string | Redacted.Redacted<string>) =>
  Redacted.isRedacted(word) ? Redacted.value(word) : word;

const isGitCommand = (command: ChildProcess.StandardCommand) => {
  if (command.options.shell) return false;
  const name = command.command.split(/[\\/]/).at(-1)?.toLowerCase();
  return name === "git" || name === "git.exe";
};

const toPlatformError = (error: RuntimeGitUnavailableError) =>
  PlatformError.systemError({
    _tag: "Unknown",
    module: "ChildProcess",
    method: "spawn",
    description: error.message,
    cause: error,
  });

const forwardedGitEnvironment = (
  env: ChildProcess.CommandOptions["env"],
): Record<string, string> => {
  const given: Record<string, string> = {};
  for (const [name, value] of Object.entries(env ?? {})) {
    if (value !== undefined) given[name] = wordText(value);
  }
  const forwarded: Record<string, string> = {};
  for (const [name, value] of Object.entries(given)) {
    if (name === "LANGUAGE" || name === "LC_ALL") forwarded[name] = value;
    else if (
      name.startsWith("GIT_") &&
      !name.startsWith("GIT_CONFIG_") &&
      process.env[name] !== value
    ) {
      forwarded[name] = value;
    }
  }
  const count = given["GIT_CONFIG_COUNT"];
  if (count !== undefined && process.env["GIT_CONFIG_COUNT"] !== count) {
    forwarded["GIT_CONFIG_COUNT"] = count;
    for (let index = 0; index < Number(count); index++) {
      for (const name of [`GIT_CONFIG_KEY_${index}`, `GIT_CONFIG_VALUE_${index}`]) {
        const value = given[name];
        if (value !== undefined) forwarded[name] = value;
      }
    }
  }
  return forwarded;
};

const isAbsolutePath = (value: string) => value.startsWith("/");

const mapEnvironmentToRuntime = (
  env: Record<string, string>,
  mapPath: (path: string) => string,
): Record<string, string> =>
  Object.fromEntries(
    Object.entries(env).map(([name, value]) => [
      name,
      PATH_LIST_ENV_NAMES.has(name)
        ? value
            .split(":")
            .map((entry) => (isAbsolutePath(entry) ? mapPath(entry) : entry))
            .join(":")
        : name.startsWith("GIT_") && isAbsolutePath(value)
          ? mapPath(value)
          : value,
    ]),
  );

const mapArgsToRuntime = (
  args: ReadonlyArray<string>,
  runtime: Pick<ProjectRuntimeConfig, "pathMap">,
): ReadonlyArray<string> => {
  const mapped: Array<string> = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    const next = args[index + 1];
    if (arg === "-c" && next !== undefined) {
      const equals = next.indexOf("=");
      const value = equals < 0 ? undefined : next.slice(equals + 1);
      mapped.push(
        arg,
        value !== undefined && isAbsolutePath(value)
          ? `${next.slice(0, equals + 1)}${toRuntimePath(runtime.pathMap, value)}`
          : next,
      );
      index += 1;
    } else {
      mapped.push(mapRuntimeArg(runtime, arg));
    }
  }
  return mapped;
};

const mapOutputToHost = (text: string, mapPath: (path: string) => string) =>
  text
    .split(/(\r?\n|\0)/)
    .map((piece) =>
      isAbsolutePath(piece)
        ? mapPath(piece)
        : piece.startsWith("worktree /")
          ? `worktree ${mapPath(piece.slice("worktree ".length))}`
          : piece,
    )
    .join("");

type Launched =
  | { readonly _tag: "ready"; readonly handle: Handle }
  | {
      readonly _tag: "runtimeFailed";
      readonly code: number;
      readonly stderr: string;
    };

export const decorate = (native: Spawner): Spawner => {
  const launch = Effect.fn("GitRuntimeSpawner.launch")(function* (
    command: ChildProcess.StandardCommand,
    plan: RoutedGitPlan,
    router: GitRuntimeRouter,
  ) {
    const { target } = plan;
    const { runtime } = target;
    const pathMap = runtime.pathMap ?? [];
    const mapPathToRuntime = (path: string) => toRuntimePath(pathMap, path);
    const mapsPaths = pathMap.length > 0;
    // Callers often spawn git from the server's own folder with `-C`, and the runtime may not
    // see that folder, so git starts in the folder it would end up in.
    const { argsInEffectiveDirectory: args } = parseGitInvocation(
      command.args.map(wordText),
      command.options.cwd,
    );
    const explicit = forwardedGitEnvironment(command.options.env);
    const exec = yield* Effect.try({
      try: () =>
        buildRuntimeExec({
          runtime,
          projectRoot: target.projectRoot,
          cwd: plan.effectiveDirectory,
          command: "git",
          args: mapsPaths ? mapArgsToRuntime(args, runtime) : args,
          env: runtimeEnvironment({
            hostEnv: process.env,
            runtime,
            explicit: mapsPaths ? mapEnvironmentToRuntime(explicit, mapPathToRuntime) : explicit,
          }),
          tty: false,
        }),
      catch: (cause) =>
        toPlatformError(
          unavailableError(target, "failed", cause instanceof Error ? cause.message : undefined),
        ),
    });

    // The host `dev` client runs in the server's own environment, not git's.
    const { env: _env, extendEnv: _extendEnv, shell: _shell, ...options } = command.options;
    const handle = yield* native.spawn(
      ChildProcess.make(exec.command, exec.args, {
        ...options,
        ...(exec.clientEnv === undefined ? {} : { env: { ...exec.clientEnv }, extendEnv: true }),
      }),
    );
    const scope = yield* Effect.scope;

    // The preamble must reach `sh` before the caller's bytes, so both share one writer.
    const stdin =
      exec.stdinPreamble === undefined
        ? handle.stdin
        : yield* Effect.gen(function* () {
            const queue = yield* Queue.unbounded<Uint8Array, Cause.Done>();
            yield* Queue.offer(queue, new TextEncoder().encode(exec.stdinPreamble));
            yield* Stream.run(Stream.fromQueue(queue), handle.stdin).pipe(
              Effect.ignore,
              Effect.forkIn(scope),
            );
            return Sink.fromQueue(queue);
          });

    const out = yield* Queue.unbounded<Uint8Array, Cause.Done>();
    // Settles once the marker is found or the parser gives up on it; git is not read until then.
    const markerDecided = yield* Deferred.make<RuntimeProcessMarker | undefined>();
    const parser = makeRuntimeMarkerParser();
    const pending: Array<Uint8Array> = [];
    let pendingBytes = 0;
    const pendingStderr = () => new TextDecoder().decode(Buffer.concat(pending));
    // Latin-1 maps each byte to one character and back, so stderr that is not UTF-8 passes intact.
    const offerScanned = (text: string) =>
      text === "" ? Effect.void : Queue.offer(out, Buffer.from(text, "latin1"));
    const onStderr = Effect.fnUntraced(function* (chunk: Uint8Array) {
      if (parser.decided()) {
        yield* Queue.offer(out, chunk);
        return;
      }
      if (pendingBytes < MAX_PENDING_STDERR_BYTES) {
        pending.push(chunk);
        pendingBytes += chunk.length;
      }
      const { output, marker } = parser.push(Buffer.from(chunk).toString("latin1"));
      yield* offerScanned(output);
      if (parser.decided()) yield* Deferred.succeed(markerDecided, marker);
    });
    const reader = yield* handle.stderr.pipe(
      Stream.runForEach(onStderr),
      Effect.andThen(Effect.suspend(() => offerScanned(parser.flush()))),
      Effect.ensuring(Queue.end(out)),
      Effect.ignore,
      Effect.forkIn(scope),
    );

    const first = yield* Effect.raceFirst(
      Deferred.await(markerDecided).pipe(Effect.asVoid),
      handle.exitCode,
    );
    if (typeof first === "number") {
      yield* Fiber.await(reader).pipe(Effect.timeoutOption(STDERR_DRAIN_AFTER_EXIT));
    }
    const marker = Deferred.isDoneUnsafe(markerDecided)
      ? yield* Deferred.await(markerDecided)
      : undefined;

    if (marker === undefined && typeof first === "number" && isRuntimeFailureExit(runtime, first)) {
      return {
        _tag: "runtimeFailed",
        code: first,
        stderr: pendingStderr(),
      } satisfies Launched;
    }

    const failedMidCall = yield* Effect.cached(
      handle.exitCode.pipe(
        Effect.filterOrElse(
          (code) => !isRuntimeFailureExit(runtime, code),
          (code) =>
            router
              .runtimeFailed(plan, { code, stderr: marker === undefined ? pendingStderr() : "" })
              .pipe(Effect.flatMap(({ error }) => Effect.fail(toPlatformError(error)))),
        ),
      ),
    );

    if (marker !== undefined) {
      yield* Effect.addFinalizer(() =>
        handle.isRunning.pipe(
          Effect.orElseSucceed(() => false),
          Effect.flatMap((running) =>
            running
              ? router
                  .stop(target, marker)
                  .pipe(Effect.timeoutOption(STOP_BUDGET), Effect.forkDetach, Effect.asVoid)
              : Effect.void,
          ),
        ),
      );
    }

    const mapStdout =
      mapsPaths && plan.subcommand !== undefined && STDOUT_MAPPED_SUBCOMMANDS.has(plan.subcommand);
    const stdout = mapStdout
      ? Stream.fromEffect(
          Stream.mkString(Stream.decodeText(handle.stdout)).pipe(
            Effect.map((text) =>
              new TextEncoder().encode(mapOutputToHost(text, (p) => toHostPath(pathMap, p))),
            ),
          ),
        )
      : handle.stdout;
    const stderr = Stream.fromQueue(out);

    return {
      _tag: "ready",
      handle: ChildProcessSpawner.makeHandle({
        pid: handle.pid,
        exitCode: failedMidCall,
        exitStatus: handle.exitStatus,
        isRunning: handle.isRunning,
        kill: handle.kill,
        unref: handle.unref,
        stdin,
        stdout,
        stderr,
        all: Stream.merge(stdout, stderr),
        getInputFd: handle.getInputFd,
        getOutputFd: handle.getOutputFd,
      }),
    } satisfies Launched;
  });

  const spawnRouted = Effect.fn("GitRuntimeSpawner.spawnRouted")(function* (
    command: ChildProcess.StandardCommand,
    plan: RoutedGitPlan,
    router: GitRuntimeRouter,
  ) {
    const failWith = (error: RuntimeGitUnavailableError) => Effect.fail(toPlatformError(error));
    const firstTry = yield* launch(command, plan, router);
    if (firstTry._tag === "ready") return firstTry.handle;

    const failure = yield* router.runtimeFailed(plan, firstTry);
    if (failure.fallback === "fail") return yield* failWith(failure.error);
    if (failure.fallback === "host") {
      yield* Effect.annotateCurrentSpan("git.fallback", "host");
      return yield* native.spawn(command);
    }
    yield* Effect.annotateCurrentSpan("git.fallback", "start");
    yield* router.restart(plan).pipe(Effect.mapError(toPlatformError));
    const secondTry = yield* launch(command, plan, router);
    if (secondTry._tag === "ready") return secondTry.handle;
    yield* router.runtimeFailed(plan, secondTry);
    return yield* failWith(failure.error);
  });

  const spawnGit = Effect.fn("GitRuntimeSpawner.spawn")(function* (
    command: ChildProcess.StandardCommand,
    router: GitRuntimeRouter,
  ) {
    const plan = yield* router
      .plan({ args: command.args.map(wordText), cwd: command.options.cwd })
      .pipe(Effect.mapError(toPlatformError));
    if (plan._tag === "host") {
      yield* Effect.annotateCurrentSpan({ "git.routed": false, "git.fallback": plan.fallback });
      return yield* native.spawn(command);
    }
    yield* Effect.annotateCurrentSpan({
      "git.routed": true,
      "runtime.id": plan.target.runtimeId,
      "git.kind": plan.kind,
      "git.fallback": plan.fallback,
    });
    return yield* spawnRouted(command, plan, router);
  });

  return ChildProcessSpawner.make(
    Effect.fnUntraced(function* (command) {
      if (command._tag !== "StandardCommand" || !isGitCommand(command)) {
        return yield* native.spawn(command);
      }
      const router = (yield* GitRuntimeRouterSlot).current;
      if (router === undefined || !router.active() || (yield* GitOnHost)) {
        return yield* native.spawn(command);
      }
      return yield* spawnGit(command, router);
    }),
  );
};

export const decorateContext = <R>(
  context: Context.Context<R | ChildProcessSpawner.ChildProcessSpawner>,
) =>
  Context.add(
    context,
    ChildProcessSpawner.ChildProcessSpawner,
    decorate(Context.get(context, ChildProcessSpawner.ChildProcessSpawner)),
  );
