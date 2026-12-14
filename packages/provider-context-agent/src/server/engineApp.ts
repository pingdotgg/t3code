/**
 * The context-agent app the provider works through: the one `<storage>/backend.lock` names (the
 * user's, a development server's), or one this server starts and stops when it stops itself.
 * @module provider-context-agent/server/engineApp
 */
import type { ProviderInstanceId } from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

/** The app's storage folder in the home folder, when `CONTEXT_AGENT_HOME` doesn't name one. */
const DEFAULT_STORAGE_FOLDER = ".context-generactive-agent";

/** How long a starting app may take to answer. Its first start unpacks its runtime. */
const START_TIMEOUT = Duration.seconds(60);
/** How often a starting app is looked for. */
const START_POLL = Duration.millis(250);
/** A failed start is not tried again sooner, so a broken install does not spawn in a loop. */
const START_COOLDOWN = Duration.seconds(10);
/** How often a followed app's lock file is read, for an app that started again on another port. */
const FOLLOW_INTERVAL = Duration.seconds(3);
/** A refused connection answers at once. A port nobody serves should not hold the caller. */
const ANSWER_TIMEOUT = Duration.seconds(3);
/** How much of a started app's output a failed start reports. */
const OUTPUT_TAIL = 1_500;

/** What finding, and if need be starting, one provider instance's app takes. */
export interface ContextAgentLaunch {
  /** The engine's executable, as the bridge spawns it. */
  readonly command: string;
  /** The instance's environment, as the bridge gets it. */
  readonly environment: NodeJS.ProcessEnv;
  /** Where a started app runs. The app opens no project in the home folder. */
  readonly home: string;
  /** The app's storage folder, which holds its lock file. */
  readonly storageRoot: string;
  /** False while the provider is off: its app is found, but never started. */
  readonly canStart: boolean;
  /** Runs before starting the app (for example, waiting for a pinned download to finish). */
  readonly beforeStart?: Effect.Effect<void, ContextAgentAppUnavailableError>;
}

/** The storage folder the app picks: `CONTEXT_AGENT_HOME`, else `~/.context-generactive-agent`. */
export const contextAgentStorageRoot = (
  path: Path.Path,
  input: { readonly environment: NodeJS.ProcessEnv; readonly home: string },
): string => input.environment.CONTEXT_AGENT_HOME ?? path.join(input.home, DEFAULT_STORAGE_FOLDER);

/** The app is not running and could not be started, or it runs but does not answer. */
export class ContextAgentAppUnavailableError extends Schema.TaggedError<ContextAgentAppUnavailableError>()(
  "ContextAgentAppUnavailableError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

/** The app's address on this machine; the app listens on 127.0.0.1. */
export const contextAgentAppUrl = (port: number): string => `http://127.0.0.1:${port}`;

/** `<storage>/backend.lock`: the owning process, and the port of its app (0 for a command). */
const decodeLock = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ pid: Schema.Int, port: Schema.Int })),
);

/** `GET /api/version`: the app names its release. */
const decodeVersion = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ release: Schema.String })),
);

/** Whether a process with this id runs. A lock outlives an app that crashed. */
const isRunning = (pid: number) =>
  Effect.try({ try: () => process.kill(pid, 0), catch: () => "gone" as const }).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );

/** How a starting app's wait ended. */
type StartOutcome = Data.TaggedEnum<{
  Answered: { readonly url: string };
  Exited: { readonly code: number | null };
}>;
const StartOutcome = Data.taggedEnum<StartOutcome>();

export class ContextAgentApp extends Context.Service<
  ContextAgentApp,
  {
    /** Lets the instance's app be found, and started, by the instance's id while the scope lasts. */
    readonly register: (
      instanceId: ProviderInstanceId,
      launch: ContextAgentLaunch,
    ) => Effect.Effect<void, never, Scope.Scope>;
    /** The launch the instance registered; none when no context-agent instance has the id. */
    readonly launchOf: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<Option.Option<ContextAgentLaunch>>;
    /** The instance's launch now and whenever it registers again or goes away. */
    readonly followLaunch: (
      instanceId: ProviderInstanceId,
    ) => Stream.Stream<Option.Option<ContextAgentLaunch>>;
    /** The app's URL once it answers: the running app's, or one this server starts. */
    readonly url: (
      launch: ContextAgentLaunch,
    ) => Effect.Effect<string, ContextAgentAppUnavailableError>;
    /**
     * The app's URL now and whenever the app starts again on another port. None while no app
     * runs and none could start. A URL can be one of an app still starting.
     */
    readonly follow: (launch: ContextAgentLaunch) => Stream.Stream<Option.Option<string>>;
  }
>()("@t3tools/provider-context-agent/server/engineApp/ContextAgentApp") {}

interface Registered {
  readonly launch: ContextAgentLaunch;
}

interface FailedStart {
  readonly at: number;
  readonly error: ContextAgentAppUnavailableError;
}

/** Runs `step` every poll until it settles, for at most the start timeout. */
const settle = <A, E, R>(step: Effect.Effect<Option.Option<A>, E, R>) =>
  step.pipe(
    Effect.repeat({ schedule: Schedule.spaced(START_POLL), until: Option.isSome }),
    Effect.timeoutOption(START_TIMEOUT),
    Effect.map(Option.flatten),
  );

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const httpClient = yield* HttpClient.HttpClient;
  // Apps this server starts live in it, so they stop when the server stops.
  const appsScope = yield* Effect.scope;
  const starts = yield* KeyedLock.make<string>();
  const failedStarts = yield* Ref.make<ReadonlyMap<string, FailedStart>>(new Map());
  const registry = yield* SubscriptionRef.make<ReadonlyMap<ProviderInstanceId, Registered>>(
    new Map(),
  );

  /** The URL of the app that owns the storage folder, while its process runs. */
  const ownerUrl = Effect.fn("ContextAgentApp.ownerUrl")(function* (storageRoot: string) {
    const text = yield* fileSystem
      .readFileString(path.join(storageRoot, "backend.lock"))
      .pipe(Effect.option);
    const owner = Option.filter(Option.flatMap(text, decodeLock), (lock) => lock.port > 0);
    if (Option.isNone(owner) || !(yield* isRunning(owner.value.pid))) return Option.none<string>();
    return Option.some(contextAgentAppUrl(owner.value.port));
  });

  /** Whether the app answers at the URL, and not some other program that took its old port. */
  const answers = (url: string) =>
    Effect.scoped(
      httpClient.execute(HttpClientRequest.get(`${url}/api/version`)).pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap((response) => response.text),
      ),
    ).pipe(
      Effect.timeout(ANSWER_TIMEOUT),
      Effect.map((text) => Option.isSome(decodeVersion(text))),
      Effect.orElseSucceed(() => false),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    );

  /**
   * The app that owns the storage folder, once it answers; none when no app owns it. The app
   * writes its lock before it listens, so an owner that is starting is waited for.
   */
  const runningApp = Effect.fn("ContextAgentApp.runningApp")(function* (storageRoot: string) {
    const found = yield* settle(
      Effect.gen(function* () {
        const owner = yield* ownerUrl(storageRoot);
        if (Option.isNone(owner)) return Option.some(Option.none<string>());
        return (yield* answers(owner.value)) ? Option.some(owner) : Option.none();
      }),
    );
    if (Option.isSome(found)) return found.value;
    return yield* new ContextAgentAppUnavailableError({
      detail: `The context-agent app that uses ${storageRoot} is running but does not answer.`,
    });
  });

  /**
   * Starts the app on a free port and waits until it answers. It runs in the home folder, where
   * it opens no project, and in this server's scope, which stops it.
   */
  const start = Effect.fn("ContextAgentApp.start")(function* (launch: ContextAgentLaunch) {
    const scope = yield* Scope.fork(appsScope);
    const failure = (detail: string) =>
      Effect.andThen(
        Scope.close(scope, Exit.void),
        Effect.fail(new ContextAgentAppUnavailableError({ detail })),
      );
    const handle = yield* spawner
      .spawn(
        ChildProcess.make(
          launch.command,
          ["--port", "auto", "--no-open", "--storage", launch.storageRoot],
          {
            cwd: launch.home,
            env: launch.environment,
            extendEnv: false,
            stdin: "ignore",
            // The app releases its lock as it stops; one that hangs is killed.
            forceKillAfter: "5 seconds",
          },
        ),
      )
      .pipe(
        Effect.provideService(Scope.Scope, scope),
        Effect.catch((error) =>
          failure(
            `Context Agent could not start the context-agent app (\`${launch.command}\`): ${error.message}`,
          ),
        ),
      );
    const output = yield* Ref.make("");
    yield* handle.all.pipe(
      Stream.decodeText,
      Stream.runForEach((chunk) =>
        Ref.update(output, (kept) => (kept + chunk).slice(-OUTPUT_TAIL)),
      ),
      Effect.ignore,
      Effect.forkIn(scope),
    );
    const exitCode = yield* Ref.make(Option.none<number | null>());
    yield* handle.exitCode.pipe(
      Effect.map((code): number | null => Number(code)),
      Effect.orElseSucceed(() => null),
      Effect.flatMap((code) => Ref.set(exitCode, Option.some(code))),
      Effect.andThen(Scope.close(scope, Exit.void)),
      Effect.forkIn(appsScope),
    );

    const outcome = yield* settle(
      Effect.gen(function* () {
        // Checked first: an app that started meanwhile takes the folder, and this one hands over.
        const owner = yield* ownerUrl(launch.storageRoot);
        if (Option.isSome(owner) && (yield* answers(owner.value)))
          return Option.some<StartOutcome>(StartOutcome.Answered({ url: owner.value }));
        return Option.map(yield* Ref.get(exitCode), (code): StartOutcome =>
          StartOutcome.Exited({ code }),
        );
      }),
    );
    const said = (yield* Ref.get(output)).trim();
    const saying = said === "" ? "" : `\n${said}`;
    if (Option.isNone(outcome))
      return yield* failure(
        `The context-agent app did not answer within ${Duration.format(START_TIMEOUT)}.${saying}`,
      );
    return yield* StartOutcome.$match(outcome.value, {
      Exited: ({ code }) =>
        failure(
          `The context-agent app stopped before it answered (exit code ${code ?? "unknown"}).${saying}`,
        ),
      Answered: ({ url }) =>
        Effect.logInfo("Context Agent started the context-agent app", {
          url,
          storageRoot: launch.storageRoot,
        }).pipe(Effect.as(url)),
    });
  });

  const url = (launch: ContextAgentLaunch) =>
    starts.withLock(
      launch.storageRoot,
      Effect.gen(function* () {
        const running = yield* runningApp(launch.storageRoot);
        if (Option.isSome(running)) return running.value;
        if (!launch.canStart)
          return yield* new ContextAgentAppUnavailableError({
            detail:
              "The context-agent app is not running. Context Agent starts it only while the context-agent provider is on.",
          });
        if (launch.beforeStart !== undefined) {
          yield* launch.beforeStart;
        }
        const now = yield* Clock.currentTimeMillis;
        const failed = (yield* Ref.get(failedStarts)).get(launch.storageRoot);
        if (failed !== undefined && now - failed.at < Duration.toMillis(START_COOLDOWN))
          return yield* failed.error;
        return yield* start(launch).pipe(
          Effect.tapError((error) =>
            Ref.update(failedStarts, (current) =>
              new Map(current).set(launch.storageRoot, { at: now, error }),
            ),
          ),
          Effect.tap(() =>
            Ref.update(failedStarts, (current) => {
              const next = new Map(current);
              next.delete(launch.storageRoot);
              return next;
            }),
          ),
        );
      }),
    );

  /** The app's URL as its lock file names it, or as a start gives it when no app runs. */
  const locate = (launch: ContextAgentLaunch) =>
    Effect.flatMap(
      ownerUrl(launch.storageRoot),
      Option.match({
        onSome: (found) => Effect.succeedSome(found),
        onNone: () => Effect.option(url(launch)),
      }),
    );

  const registered =
    (instanceId: ProviderInstanceId) => (current: ReadonlyMap<ProviderInstanceId, Registered>) =>
      Option.fromNullishOr(current.get(instanceId));

  const register = Effect.fn("ContextAgentApp.register")(function* (
    instanceId: ProviderInstanceId,
    launch: ContextAgentLaunch,
  ) {
    const entry: Registered = { launch };
    yield* Ref.update(failedStarts, (current) => {
      if (!current.has(launch.storageRoot)) return current;
      const next = new Map(current);
      next.delete(launch.storageRoot);
      return next;
    });
    yield* Effect.acquireRelease(
      SubscriptionRef.update(registry, (current) => new Map(current).set(instanceId, entry)),
      () =>
        SubscriptionRef.update(registry, (current) => {
          if (current.get(instanceId) !== entry) return current;
          const next = new Map(current);
          next.delete(instanceId);
          return next;
        }),
    );
  });

  const launchOf = Effect.fn("ContextAgentApp.launchOf")(function* (
    instanceId: ProviderInstanceId,
  ) {
    return Option.map(
      registered(instanceId)(yield* SubscriptionRef.get(registry)),
      (entry) => entry.launch,
    );
  });

  return ContextAgentApp.of({
    register,
    launchOf,
    followLaunch: (instanceId) =>
      // Compared by value: an instance registered again with the same launch moves nothing.
      SubscriptionRef.changes(registry).pipe(
        Stream.map((current) =>
          Option.map(registered(instanceId)(current), (entry) => entry.launch),
        ),
        Stream.changes,
      ),
    url,
    follow: (launch) =>
      Stream.fromEffect(locate(launch)).pipe(
        Stream.repeat(Schedule.spaced(FOLLOW_INTERVAL)),
        Stream.changes,
      ),
  });
});

/** Apps it starts stop when the layer's scope closes, with the server. */
export const layer = Layer.effect(ContextAgentApp, make);
