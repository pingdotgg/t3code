// @effect-diagnostics nodeBuiltinImport:off - Reverb needs a free loopback port; only a listening socket finds one.
import * as NodeNet from "node:net";

import {
  LABSERVANT_SOURCE_TARGET,
  LabServantCommandError,
  type LabServantDevStatus,
  type LabServantError,
  type LabServantOutputEvent,
  LabServantRefusal,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as LabServantCore from "./LabServantCore.ts";
import * as LabServantExec from "./LabServantExec.ts";
import * as LabServantObservations from "./LabServantObservations.ts";
import * as LabServantStore from "./LabServantStore.ts";

export interface ExternalProcess {
  readonly pid: number;
  readonly command: string;
  readonly cwd: string;
}

/**
 * `php artisan dev` per environment through `LabServantExec.spawn`, with a 60 KB
 * output ring and the processes others started in a checkout. Port of `runtime.ts`
 * and `development.ts`. Writes `dev` state to LabServantObservations; stacks stop
 * when the service's scope closes.
 */
export class LabServantDevStacks extends Context.Service<
  LabServantDevStacks,
  {
    readonly start: (environmentId: string) => Effect.Effect<void, LabServantError>;
    readonly stop: (environmentId: string) => Effect.Effect<void, LabServantError>;
    readonly restart: (environmentId: string) => Effect.Effect<void, LabServantError>;
    readonly running: (environmentId: string) => Effect.Effect<boolean>;
    /**
     * Stops every stack and refuses new starts until `open`, including starts a finishing
     * job schedules: on disable and while the folders change.
     */
    readonly close: Effect.Effect<void>;
    readonly open: Effect.Effect<void>;
    /** Processes started outside LabServant in each checkout, by environment id. */
    readonly external: Effect.Effect<
      Readonly<Record<string, ReadonlyArray<ExternalProcess>>>,
      LabServantError
    >;
    readonly stopExternal: (
      environmentId: string,
      pid: number,
    ) => Effect.Effect<void, LabServantError>;
    /**
     * Stops every development process started outside LabServant inside `path`, whatever its
     * environment's status, and waits briefly for them to end. Returns what it stopped.
     */
    readonly stopExternalIn: (path: string) => Effect.Effect<ReadonlyArray<ExternalProcess>>;
    /** The stack's output: the ring's tail, then appends. */
    readonly output: (
      environmentId: string,
    ) => Stream.Stream<LabServantOutputEvent, LabServantError>;
  }
>()("t3/labservant/LabServantDevStacks") {}

const DEV_COMMAND = ["php", "artisan", "dev", "--no-interaction", "--inline"] as const;
const OUTPUT_LIMIT = 60_000;
/** Output a restarted stack keeps from its previous run. */
const KEPT_ON_RESTART = 4000;
const SETTLE_AFTER = "1500 millis";
const APPEND_EVERY = "100 millis";
const APPEND_LIMIT = 16 * 1024;
const PROBE_TIMEOUT = "5 seconds";
const EXTERNAL_EXIT_POLL = "250 millis";
const EXTERNAL_EXIT_TRIES = 20;
/** Development servers only: never agent helpers or desktop apps that happen to run in a checkout. */
const DEV_PROCESS = /\bartisan\b|\/vite(\s|$)|\bnpm (run|exec)\b|\bcomposer (run|dev)\b/;
const NOT_DEV_PROCESS = /\.app\/Contents\/|ls-manager|lsof|\/services\/reverb\//;

interface Run {
  readonly scope: Scope.Closeable;
  readonly process: LabServantExec.LabServantProcess;
  readonly exited: Deferred.Deferred<void>;
  stopping: boolean;
}

interface Stack {
  status: LabServantDevStatus;
  output: string;
  readonly appends: PubSub.PubSub<string>;
  run?: Run;
}

const isActive = (status: LabServantDevStatus) =>
  status === "starting" || status === "running" || status === "stopping" || status === "restarting";

const tail = (text: string, limit: number) => (text.length > limit ? text.slice(-limit) : text);

function splitText(text: string, size: number): ReadonlyArray<string> {
  const parts: string[] = [];
  for (let index = 0; index < text.length; index += size)
    parts.push(text.slice(index, index + size));
  return parts;
}

/** Reverb has no port fallback; keep its dev listener clear of Herd and other stacks. */
const reverbPort = Effect.callback<number, LabServantCommandError>((resume) => {
  const server = NodeNet.createServer();
  server.once("error", (cause) =>
    resume(
      Effect.fail(
        new LabServantCommandError({
          command: "artisan dev",
          exitCode: null,
          signal: null,
          output: `No free port for Reverb: ${cause.message}`,
        }),
      ),
    ),
  );
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    server.close(() => resume(Effect.succeed(port)));
  });
});

/** `ps -o pid=,ppid=,command=` lines. */
function parseProcessList(
  text: string,
): ReadonlyArray<{ readonly pid: number; readonly ppid: number; readonly command: string }> {
  return text
    .split("\n")
    .map((line) => /^(\d+)\s+(\d+)\s+(.*)$/.exec(line.trim()))
    .filter((match) => match !== null)
    .map((match) => ({ pid: Number(match[1]), ppid: Number(match[2]), command: match[3]! }));
}

/** `lsof -Fpn` output: a `p<pid>` line, then `n<cwd>`. */
function parseLsofCwd(text: string): ReadonlyMap<number, string> {
  const cwd = new Map<number, string>();
  let current = 0;
  for (const line of text.split("\n")) {
    if (line.startsWith("p")) current = Number(line.slice(1));
    else if (line.startsWith("n")) cwd.set(current, line.slice(1));
  }
  return cwd;
}

const inside = (cwd: string, path: string) => cwd === path || cwd.startsWith(`${path}/`);

const make = Effect.gen(function* () {
  const core = yield* LabServantCore.LabServantCore;
  const exec = yield* LabServantExec.LabServantExec;
  const store = yield* LabServantStore.LabServantStore;
  const observations = yield* LabServantObservations.LabServantObservations;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serviceScope = yield* Effect.scope;
  const lifecycle = yield* Semaphore.make(1);
  const stacks = new Map<string, Stack>();

  const stackFor = Effect.fnUntraced(function* (environmentId: string) {
    const existing = stacks.get(environmentId);
    if (existing !== undefined) return existing;
    const stack: Stack = {
      status: "stopped",
      output: "",
      appends: yield* PubSub.unbounded<string>(),
    };
    stacks.set(environmentId, stack);
    return stack;
  });

  const setStatus = Effect.fn("LabServantDevStacks.setStatus")(function* (
    environmentId: string,
    status: LabServantDevStatus,
  ) {
    (yield* stackFor(environmentId)).status = status;
    const current = yield* observations.get(environmentId);
    yield* observations.set(environmentId, {
      dev: { status, externalProcesses: current.dev?.externalProcesses ?? 0 },
    });
  });

  const append = (stack: Stack, text: string) =>
    Effect.suspend(() => {
      const clean = exec.redactor.scrub(text);
      stack.output = tail(stack.output + clean, OUTPUT_LIMIT);
      return PubSub.publish(stack.appends, clean);
    });

  const supervisedPids = () =>
    new Set([...stacks.values()].flatMap((stack) => (stack.run ? [stack.run.process.pid] : [])));

  /** Development processes whose working folder is inside one of `paths`. */
  const externalProcesses = Effect.fn("LabServantDevStacks.externalProcesses")(function* (
    paths: ReadonlyArray<string>,
  ) {
    if (paths.length === 0) return [];
    const exclude = supervisedPids();
    const all = parseProcessList(
      yield* exec
        .run(["ps", "-axo", "pid=,ppid=,command="], { cwd: "/", timeout: PROBE_TIMEOUT })
        .pipe(Effect.orElseSucceed(() => "")),
    );
    const parent = new Map(all.map((entry) => [entry.pid, entry.ppid]));
    // Skips stacks LabServant runs, including their children.
    const supervised = (pid: number) => {
      for (
        let current = pid, depth = 0;
        current > 1 && depth < 20;
        current = parent.get(current) ?? 0, depth++
      )
        if (exclude.has(current)) return true;
      return false;
    };
    const candidates = all.filter(
      (entry) =>
        !supervised(entry.pid) &&
        DEV_PROCESS.test(entry.command) &&
        !NOT_DEV_PROCESS.test(entry.command),
    );
    if (candidates.length === 0) return [];
    // lsof exits non-zero when one of the processes ended meanwhile, but still lists the rest.
    const lsof = yield* exec
      .run(
        [
          "lsof",
          "-a",
          "-d",
          "cwd",
          "-Fpn",
          "-p",
          candidates.map((candidate) => candidate.pid).join(","),
        ],
        { cwd: "/", timeout: PROBE_TIMEOUT },
      )
      .pipe(
        Effect.catchTags({
          LabServantCommandError: (error) => Effect.succeed(error.output),
        }),
      );
    const cwd = parseLsofCwd(lsof);
    return candidates
      .map((candidate) => ({
        pid: candidate.pid,
        command: candidate.command,
        cwd: cwd.get(candidate.pid) ?? "",
      }))
      .filter((candidate) => paths.some((target) => inside(candidate.cwd, target)));
  });

  const scanExternal = Effect.gen(function* () {
    const { sourcePath } = yield* core.context;
    const state = yield* store.read;
    const environments = state.environments.filter((env) => env.status === "ready");
    const found = yield* externalProcesses([sourcePath, ...environments.map((env) => env.path)]);
    const result: Record<string, ExternalProcess[]> = {};
    for (const process of found) {
      const env = environments.find((candidate) => inside(process.cwd, candidate.path));
      (result[env?.id ?? LABSERVANT_SOURCE_TARGET] ??= []).push(process);
    }
    return result as Readonly<Record<string, ReadonlyArray<ExternalProcess>>>;
  }).pipe(Effect.withSpan("LabServantDevStacks.external"));

  // A scan between spawning a stack and recording its pid would count it as started elsewhere.
  const external = lifecycle.withPermits(1)(scanExternal);

  /** Follows one run until it exits, then records how it ended and stops its process group. */
  const watch = Effect.fn("LabServantDevStacks.watch")(function* (
    environmentId: string,
    stack: Stack,
    run: Run,
    pumps: Fiber.Fiber<unknown>,
  ) {
    const exit = yield* run.process.wait.pipe(Effect.exit);
    // Output still in flight belongs to this run; a lingering child must not hold it open.
    yield* Fiber.join(pumps).pipe(Effect.ignore, Effect.timeoutOption("1 second"));
    const code = Exit.isSuccess(exit) ? exit.value : null;
    if (run.stopping || code === 0) yield* setStatus(environmentId, "stopped");
    else {
      yield* append(stack, `\u001b[31martisan dev exited (${code ?? "signal"}).\u001b[0m\n`);
      yield* setStatus(environmentId, "failed");
    }
    yield* Scope.close(run.scope, Exit.void);
    if (stack.run === run) delete stack.run;
    yield* Deferred.succeed(run.exited, undefined);
  });

  const launch = Effect.fn("LabServantDevStacks.launch")(function* (
    environmentId: string,
    checkout: string,
  ) {
    const stack = yield* stackFor(environmentId);
    const outside = (yield* scanExternal)[environmentId] ?? [];
    // One Reverb and Vite per checkout: a stack started in a terminal must be stopped first.
    if (outside.length > 0)
      return yield* new LabServantRefusal({ reason: "dev-running-elsewhere" });
    // A cached configuration pins Reverb's port, so the free port below would be ignored.
    if (
      yield* fileSystem
        .exists(path.join(checkout, "bootstrap/cache/config.php"))
        .pipe(Effect.orElseSucceed(() => false))
    )
      yield* exec.artisan(checkout, ["config:clear"]);
    const port = yield* reverbPort;
    stack.output = tail(stack.output, KEPT_ON_RESTART);
    yield* setStatus(environmentId, "starting");
    const scope = yield* Scope.fork(serviceScope);
    const spawned = yield* exec
      .spawn(DEV_COMMAND, {
        cwd: checkout,
        env: {
          APP_ENV: "local",
          FORCE_COLOR: "1",
          REVERB_SERVER_HOST: "127.0.0.1",
          REVERB_SERVER_PORT: String(port),
        },
      })
      .pipe(Scope.provide(scope), Effect.exit);
    if (Exit.isFailure(spawned)) {
      yield* Scope.close(scope, Exit.void);
      yield* setStatus(environmentId, "failed");
      return yield* Effect.failCause(spawned.cause);
    }
    const run: Run = {
      scope,
      process: spawned.value,
      exited: yield* Deferred.make<void>(),
      stopping: false,
    };
    stack.run = run;
    yield* append(stack, `\u001b[2m$ ${DEV_COMMAND.join(" ")}\u001b[0m\n`);
    const pump = (stream: Stream.Stream<string, LabServantCommandError>) =>
      stream.pipe(
        Stream.runForEach((text) => append(stack, text)),
        Effect.ignore,
      );
    const pumps = yield* Effect.all([pump(run.process.stdout), pump(run.process.stderr)], {
      concurrency: 2,
      discard: true,
    }).pipe(Effect.forkIn(scope));
    // Running once it survived its first moments.
    yield* Effect.sleep(SETTLE_AFTER).pipe(
      Effect.andThen(
        Effect.suspend(() =>
          stack.run === run && stack.status === "starting"
            ? setStatus(environmentId, "running")
            : Effect.void,
        ),
      ),
      Effect.forkIn(scope),
    );
    yield* watch(environmentId, stack, run, pumps).pipe(Effect.forkIn(serviceScope));
  });

  const start = Effect.fn("LabServantDevStacks.start")(function* (environmentId: string) {
    const env = yield* core.environment(environmentId);
    const { path: checkout } = yield* core.workingPath(env.id);
    yield* lifecycle.withPermits(1)(
      Effect.suspend(() =>
        accepting
          ? stackFor(env.id).pipe(
              Effect.flatMap((stack) =>
                isActive(stack.status) ? Effect.void : launch(env.id, checkout),
              ),
            )
          : Effect.fail(new LabServantRefusal({ reason: "disabled" })),
      ),
    );
  });

  const stopStack = Effect.fn("LabServantDevStacks.stopStack")(function* (environmentId: string) {
    const stack = stacks.get(environmentId);
    const run = stack?.run;
    if (stack === undefined || run === undefined || !isActive(stack.status)) return;
    run.stopping = true;
    yield* setStatus(environmentId, "stopping");
    yield* run.process.kill("SIGTERM");
    yield* Deferred.await(run.exited);
  });

  const stop = Effect.fn("LabServantDevStacks.stop")(function* (environmentId: string) {
    const env = yield* core.environment(environmentId);
    yield* lifecycle.withPermits(1)(stopStack(env.id));
  });

  const restart = Effect.fn("LabServantDevStacks.restart")(function* (environmentId: string) {
    const env = yield* core.environment(environmentId);
    yield* core.workingPath(env.id);
    yield* stop(env.id);
    yield* start(env.id);
  });

  let accepting = true;
  const close = lifecycle
    .withPermits(1)(
      Effect.suspend(() => {
        accepting = false;
        return Effect.forEach([...stacks.keys()], stopStack, { discard: true });
      }),
    )
    .pipe(Effect.withSpan("LabServantDevStacks.close"));
  const open = Effect.sync(() => {
    accepting = true;
  });

  const running = Effect.fn("LabServantDevStacks.running")(function* (environmentId: string) {
    return yield* Effect.sync(() => isActive(stacks.get(environmentId)?.status ?? "stopped"));
  });

  const stopExternal = Effect.fn("LabServantDevStacks.stopExternal")(function* (
    environmentId: string,
    pid: number,
  ) {
    const key =
      environmentId === LABSERVANT_SOURCE_TARGET
        ? environmentId
        : (yield* core.environment(environmentId)).id;
    const target = ((yield* external)[key] ?? []).find((process) => process.pid === pid);
    // Only a process that still runs inside this checkout; a recycled pid is someone else's.
    if (target === undefined) return yield* new LabServantRefusal({ reason: "not-found" });
    yield* exec
      .run(["kill", "-TERM", String(target.pid)], { cwd: "/", timeout: PROBE_TIMEOUT })
      .pipe(Effect.ignore);
  });

  const stopExternalIn = Effect.fn("LabServantDevStacks.stopExternalIn")(function* (path: string) {
    const found = yield* externalProcesses([path]);
    if (found.length === 0) return found;
    yield* exec
      .run(["kill", "-TERM", ...found.map((process) => String(process.pid))], {
        cwd: "/",
        timeout: PROBE_TIMEOUT,
      })
      .pipe(Effect.ignore);
    // A process still writing into the folder (vite's dependency cache) breaks a delete.
    yield* externalProcesses([path]).pipe(
      Effect.flatMap((left) => (left.length === 0 ? Effect.void : Effect.fail("running"))),
      Effect.retry({ schedule: Schedule.spaced(EXTERNAL_EXIT_POLL), times: EXTERNAL_EXIT_TRIES }),
      Effect.ignore,
    );
    return found;
  });

  const output = (environmentId: string): Stream.Stream<LabServantOutputEvent, LabServantError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const env = yield* core.environment(environmentId);
        const stack = yield* stackFor(env.id);
        // Subscribe before reading the ring so nothing falls between the two.
        const subscription = yield* PubSub.subscribe(stack.appends);
        const replay: LabServantOutputEvent = { _tag: "replay", text: stack.output };
        const appends = Stream.fromSubscription(subscription).pipe(
          Stream.groupedWithin(Number.MAX_SAFE_INTEGER, APPEND_EVERY),
          Stream.map((texts) => splitText(texts.join(""), APPEND_LIMIT)),
          Stream.flattenIterable,
          Stream.map((text): LabServantOutputEvent => ({ _tag: "append", text })),
        );
        return Stream.concat(Stream.make(replay), appends);
      }),
    );

  // Stacks belong to this server: closing the service stops every process group.
  yield* Effect.addFinalizer(() =>
    Effect.forEach(
      [...stacks.values()],
      (stack) => (stack.run === undefined ? Effect.void : Scope.close(stack.run.scope, Exit.void)),
      { discard: true },
    ),
  );

  return LabServantDevStacks.of({
    start,
    stop,
    restart,
    running,
    close,
    open,
    external,
    stopExternal,
    stopExternalIn,
    output,
  });
});

export const layer = Layer.effect(LabServantDevStacks, make);
