import {
  installedExtension,
  isBuildExtension,
  type InstalledAddon,
} from "@t3tools/contracts/extension";
import { installAddonExtension, setExtensionAvailable } from "@t3tools/contracts/extensionHost";
import { registerServerExtension } from "@t3tools/extension/server";
import {
  extensionContractProblems,
  extensionToolPrefix,
  SignedHttpError,
  type ExtensionContracts,
} from "@t3tools/extension-api";
import type {
  ExtensionStoreFailure,
  ExtensionTool,
  RegisterServerExtension,
} from "@t3tools/extension-api/server";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Duration from "effect/Duration";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as RpcSchema from "effect/rpc/RpcSchema";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SignedHttpClient from "../signedHttp/SignedHttpClient.ts";

type RpcHandler = (payload: never, options: never) => unknown;

/** An extension as the server runs it. */
export interface RunningExtension {
  /** The extension's id while it runs and may be used; None otherwise. */
  readonly activeId: Option.Option<string>;
  /** Its contracts, whether or not it is active; null without an extension. */
  readonly contracts: ExtensionContracts | null;
  /** A handler for every extension RPC tag; those of an inactive extension fail. */
  readonly rpcHandlers: Readonly<Record<string, RpcHandler>>;
  readonly tools: ReadonlyArray<ExtensionTool>;
}

/**
 * The extension as one socket sees it: taken once when the socket opens, so the RPC group and the
 * handlers it serves agree. `changed` completes once the host has moved on from it (an add-on
 * installed, or access lost or regained), even if that happened before anyone waited.
 */
export interface ExtensionSnapshot {
  readonly running: RunningExtension;
  readonly changed: Effect.Effect<void>;
}

/**
 * The server's extension (docs/internals/18_extension-slot.md). A build-time extension registers
 * when the server starts; without one, the add-on loader may install one later, once
 * (19_runtime-addon.md). A registration that fails leaves the extension off and the server up.
 */
export class ServerExtensionHost extends Context.Service<
  ServerExtensionHost,
  {
    /** The extension as it runs now. */
    readonly current: Effect.Effect<RunningExtension>;
    /** The extension now, with a signal for when that stops being true; see `ExtensionSnapshot`. */
    readonly snapshot: Effect.Effect<ExtensionSnapshot>;
    /**
     * Registers a downloaded add-on and, when it runs, installs its contracts in the registry.
     * Refuses (false) when an extension is already installed or this one fails to register.
     */
    readonly install: (
      contracts: ExtensionContracts,
      register: RegisterServerExtension,
      addon: InstalledAddon,
    ) => Effect.Effect<boolean>;
    /**
     * Turns a runtime add-on's entry points off (access lost) or back on (access regained). Off,
     * its RPCs and tools refuse, clients stop seeing it and what it started is interrupted; the
     * code stays loaded until restart. On registers it again. Whether it is available after.
     */
    readonly setAvailable: (available: boolean) => Effect.Effect<boolean>;
    /** Completes when an extension starts running after startup; never without one. */
    readonly installedLater: Effect.Effect<RunningExtension>;
    /**
     * Tells every holder of a snapshot that what clients see changed, though the registration did
     * not: the add-on loader's gate opened or shut (`setExtensionAvailabilityGate`). Sockets opened
     * before then close, so their clients reconnect and read the capabilities again. Takes no lock
     * and waits for nothing.
     */
    readonly announce: Effect.Effect<void>;
  }
>()("t3/extensions/ServerExtensionHost") {}

const NAME_PATTERN = /^[A-Za-z0-9._-]{1,64}$/u;
const TOOL_NAME_PATTERN = /^[a-z0-9_]{1,64}$/u;

const storeFailure = (message: string): ExtensionStoreFailure => ({
  _tag: "ExtensionStoreFailure",
  message,
});

const checkName = (kind: string, name: string) =>
  NAME_PATTERN.test(name)
    ? Effect.void
    : Effect.fail(storeFailure(`${kind} name "${name}" must be 1-64 of [A-Za-z0-9._-].`));

const SettingsFile = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeSettingsFile = Schema.decodeUnknownOption(SettingsFile);
const encodeSettingsFile = Schema.encodeEffect(SettingsFile);

const unavailable = (contracts: ExtensionContracts | null, id: string) => {
  const handlers: Record<string, RpcHandler> = {};
  for (const [tag, rpc] of contracts?.rpcs.requests ?? []) {
    const message = `The ${id} extension is not running on this server.`;
    handlers[tag] = RpcSchema.isStreamSchema(
      (rpc as unknown as { readonly successSchema: Schema.Top }).successSchema,
    )
      ? () => Stream.die(new Error(message))
      : () => Effect.die(new Error(message));
  }
  return handlers;
};

/** No extension. */
const none: RunningExtension = {
  activeId: Option.none(),
  contracts: null,
  rpcHandlers: {},
  tools: [],
};

const isStreamRpc = (rpc: unknown) =>
  RpcSchema.isStreamSchema((rpc as { readonly successSchema: Schema.Top }).successSchema);

/**
 * `running`'s entry points, each resolving the live registration when called: `live()` gives it
 * while the add-on is available, else null. A socket or agent session that started before access
 * was lost refuses from then on, and one that outlived a re-registration reaches the new one.
 */
const gated = (
  running: RunningExtension,
  live: () => RunningExtension | null,
): RunningExtension => {
  const id = Option.getOrUndefined(running.activeId);
  if (id === undefined || running.contracts === null) return running;
  const message = `The ${id} extension is not available to this server's account.`;
  const handlerFor = (tag: string) =>
    live()?.rpcHandlers[tag] as ((payload: unknown, options: unknown) => unknown) | undefined;
  const rpcHandlers: Record<string, RpcHandler> = {};
  for (const [tag, rpc] of running.contracts.rpcs.requests) {
    if (running.rpcHandlers[tag] === undefined) continue;
    rpcHandlers[tag] = (
      isStreamRpc(rpc)
        ? (payload: unknown, options: unknown) =>
            Stream.unwrap(
              Effect.sync(() => {
                const call = handlerFor(tag);
                return call === undefined
                  ? Stream.die(new Error(message))
                  : (call(payload, options) as Stream.Stream<unknown, unknown>);
              }),
            )
        : (payload: unknown, options: unknown) =>
            Effect.suspend(() => {
              const call = handlerFor(tag);
              return call === undefined
                ? Effect.die(new Error(message))
                : (call(payload, options) as Effect.Effect<unknown, never>);
            })
    ) as RpcHandler;
  }
  const tools = running.tools.map((tool): ExtensionTool => ({
    ...tool,
    handle: (params) =>
      Effect.suspend(() => {
        const current = live()?.tools.find((candidate) => candidate.name === tool.name);
        return current === undefined
          ? Effect.fail({ code: "capability_denied" as const, message })
          : current.handle(params);
      }),
  }));
  return { ...running, rpcHandlers, tools };
};

/**
 * Runs `register` with this server's services. Once `ended()` holds its context refuses, checked as
 * each call starts and as it settles. Store writes hold `storeLock` and run to the end once begun,
 * so a host can wait for a released registration's writes. Exported for tests.
 */
export const make = Effect.fnUntraced(function* (
  contracts: ExtensionContracts | null,
  register: RegisterServerExtension,
  ended: () => boolean = () => false,
  storeLock?: Semaphore.Semaphore,
) {
  if (contracts === null) return none;
  const id = contracts.id;
  const endedMessage = `This registration of the ${id} extension has ended.`;
  const whileLive = <A, E>(effect: () => Effect.Effect<A, E>, failure: () => E) =>
    Effect.suspend(() =>
      ended()
        ? Effect.fail(failure())
        : effect().pipe(Effect.filterOrFail(() => !ended(), failure)),
    );
  const writes = storeLock ?? (yield* Semaphore.make(1));
  /** A write: under the store's lock, refused once ended, and never cut short once begun. */
  const writing = <A, E>(effect: () => Effect.Effect<A, E>, failure: () => E) =>
    writes.withPermit(Effect.uninterruptible(whileLive(effect, failure)));
  const storeEnded = () => storeFailure(endedMessage);
  const httpEnded = () => new SignedHttpError({ reason: "not-configured", message: endedMessage });
  const signed = yield* SignedHttpClient.SignedHttpClient;
  const http: typeof signed = {
    ...signed,
    baseUrl: Effect.suspend(() => (ended() ? Effect.succeedNone : signed.baseUrl)),
    execute: (request) => whileLive(() => signed.execute(request), httpEnded),
    json: (request, schema) => whileLive(() => signed.json(request, schema), httpEnded),
  };
  const secretStore = yield* ServerSecretStore.ServerSecretStore;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;

  const settingsPath = path.join(config.stateDir, "extensions", `${id}.settings.json`);
  const initial = yield* fs.readFileString(settingsPath).pipe(
    Effect.map((text) => Option.getOrElse(decodeSettingsFile(text), () => ({}))),
    Effect.orElseSucceed(() => ({})),
  );
  const stored = yield* Ref.make<Readonly<Record<string, unknown>>>(initial);
  const writeSettings = Effect.fn("ServerExtensionHost.writeSettings")(
    function* (next: Readonly<Record<string, unknown>>) {
      yield* fs.makeDirectory(path.dirname(settingsPath), { recursive: true });
      const temporary = `${settingsPath}.${process.pid}.tmp`;
      yield* fs.writeFileString(temporary, `${yield* encodeSettingsFile(next)}\n`);
      yield* fs.rename(temporary, settingsPath);
      yield* Ref.set(stored, next);
    },
    Effect.mapError(() => storeFailure("The extension's settings could not be saved.")),
  );

  const secretName = (name: string) => `extension-${id}-${name}`;
  const fromSecretStore = <A>(effect: Effect.Effect<A, ServerSecretStore.SecretStoreError>) =>
    Effect.mapError(effect, () => storeFailure("The secret store failed."));

  let installed: Record<string, RpcHandler> | undefined;
  const tools: Array<ExtensionTool> = [];
  let registering = true;
  const toolPrefix = extensionToolPrefix(id);

  // A registration may fail with anything; the exit below records it whatever it is.
  const run = register as (
    ctx: Parameters<RegisterServerExtension>[0],
  ) => Effect.Effect<void, never, Scope.Scope>;
  const exit = yield* run({
    extensionId: id,
    environmentId,
    http,
    secrets: {
      get: (name) =>
        whileLive(
          () =>
            checkName("Secret", name).pipe(
              Effect.andThen(fromSecretStore(secretStore.get(secretName(name)))),
            ),
          storeEnded,
        ),
      set: (name, value) =>
        writing(
          () =>
            checkName("Secret", name).pipe(
              Effect.andThen(fromSecretStore(secretStore.set(secretName(name), value))),
            ),
          storeEnded,
        ),
      remove: (name) =>
        writing(
          () =>
            checkName("Secret", name).pipe(
              Effect.andThen(fromSecretStore(secretStore.remove(secretName(name)))),
            ),
          storeEnded,
        ),
    },
    settings: {
      get: (key, schema) =>
        Ref.get(stored).pipe(
          Effect.map((all) =>
            !ended() && Object.hasOwn(all, key)
              ? Schema.decodeUnknownOption(schema)(all[key])
              : Option.none(),
          ),
        ),
      set: (key, schema, value) =>
        checkName("Setting", key).pipe(
          Effect.andThen(
            Schema.encodeEffect(schema)(value).pipe(
              Effect.mapError(() => storeFailure(`Setting "${key}" did not encode.`)),
            ),
          ),
          Effect.flatMap((encoded) =>
            writing(
              () =>
                Ref.get(stored).pipe(
                  Effect.flatMap((all) => writeSettings({ ...all, [key]: encoded })),
                ),
              storeEnded,
            ),
          ),
        ),
      remove: (key) =>
        writing(
          () =>
            Ref.get(stored).pipe(
              Effect.flatMap((all) => {
                if (!Object.hasOwn(all, key)) return Effect.void;
                const { [key]: _removed, ...rest } = all;
                return writeSettings(rest);
              }),
            ),
          storeEnded,
        ),
    },
    handle: (handlers) =>
      Effect.sync(() => {
        installed = handlers as unknown as Record<string, RpcHandler>;
      }),
    addAgentTool: (tool) =>
      Effect.sync(() => {
        if (registering) tools.push(tool as ExtensionTool);
      }),
  }).pipe(Effect.exit);
  registering = false;

  const problems: Array<string> = [];
  if (exit._tag === "Failure") problems.push(`registration failed: ${Cause.pretty(exit.cause)}`);
  if (installed === undefined) problems.push("ctx.handle was never called");
  for (const tag of contracts.rpcs.requests.keys()) {
    if (installed !== undefined && typeof installed[tag] !== "function") {
      problems.push(`no handler for ${tag}`);
    }
  }
  const toolNames = new Set<string>();
  for (const tool of tools) {
    if (!tool.name.startsWith(toolPrefix) || !TOOL_NAME_PATTERN.test(tool.name)) {
      problems.push(`tool "${tool.name}" must be named "${toolPrefix}<name>" in [a-z0-9_]`);
    }
    if (toolNames.has(tool.name)) problems.push(`tool "${tool.name}" is added twice`);
    toolNames.add(tool.name);
  }
  if (problems.length > 0 || installed === undefined) {
    yield* Effect.logError("the extension is disabled", { extension: id, problems });
    return {
      activeId: Option.none(),
      contracts,
      rpcHandlers: unavailable(contracts, id),
      tools: [],
    } satisfies RunningExtension;
  }
  yield* Effect.logInfo("the extension is running", { extension: id, tools: tools.length });
  return {
    activeId: Option.some(id),
    contracts,
    rpcHandlers: installed,
    tools,
  } satisfies RunningExtension;
});

type HostServices =
  | SignedHttpClient.SignedHttpClient
  | ServerSecretStore.ServerSecretStore
  | ServerConfig.ServerConfig
  | FileSystem.FileSystem
  | Path.Path
  | ServerEnvironment.ServerEnvironment;

interface HostState {
  readonly running: RunningExtension;
  /** Completed, and replaced, whenever `running` changes. */
  readonly changed: Deferred.Deferred<void>;
}

const isScope = (value: unknown): value is Scope.Scope =>
  typeof value === "object" && value !== null && "~effect/Scope" in value;

/**
 * Every fiber forked into `scope`, or into a scope inside it, that has not ended. `forkScoped`
 * registers a fiber's finalizer keyed by the fiber itself, so they can be stopped before, and
 * apart from, the other finalizers: a scope closed in order runs those one at a time, and one that
 * hangs would keep every later one, the fibers' included, from running.
 */
const workersIn = (scope: Scope.Scope): Array<Fiber.Fiber<unknown, unknown>> => {
  const found: Array<Fiber.Fiber<unknown, unknown>> = [];
  const seen = new Set<Scope.Scope>();
  const visit = (current: Scope.Scope) => {
    if (seen.has(current)) return;
    seen.add(current);
    const state = current.state;
    if (state._tag !== "Open") return;
    const keys =
      state.finalizers !== undefined
        ? [...state.finalizers.keys()]
        : state.finalizerKey === undefined
          ? []
          : [state.finalizerKey];
    for (const key of keys) {
      if (Fiber.isFiber(key)) {
        if (key.pollUnsafe() === undefined) found.push(key);
      } else if (isScope(key)) {
        visit(key);
      }
    }
  };
  visit(scope);
  return found;
};

/** How long turning an add-on off waits for its own cleanup before going on without it. */
const CLEANUP_DEADLINE = Duration.seconds(10);

export interface HostOptions {
  /**
   * How long `setAvailable(false)` waits for the add-on's cleanup (it goes on in the background),
   * and `setAvailable(true)` for what the last registration started to end.
   */
  readonly cleanupDeadline?: Duration.Input;
}

/**
 * The host, with the build's extension (`@t3tools/extension/*` as the bundler resolved it) already
 * registered when there is one. Exported for tests, which pass their own build extension.
 */
export const makeHost = Effect.fnUntraced(function* (
  buildContracts: ExtensionContracts | null,
  buildRegister: RegisterServerExtension,
  options: HostOptions = {},
) {
  const cleanupDeadline = options.cleanupDeadline ?? CLEANUP_DEADLINE;
  const services = yield* Effect.context<HostServices>();
  const initial = yield* make(buildContracts, buildRegister);
  /** The runtime add-on, once installed: what to register again when access comes back. */
  let addonSource: {
    readonly contracts: ExtensionContracts;
    readonly register: RegisterServerExtension;
  } | null = null;
  /** The add-on's registration while it is available, with the scope its fibers run in. */
  let registration: { readonly running: RunningExtension; readonly scope: Scope.Closeable } | null =
    null;
  /** The add-on's entry points as sockets and agent tools hold them; see `gated`. */
  let installedRunning: RunningExtension | null = null;
  const state = yield* Ref.make<HostState>({
    running: initial,
    changed: yield* Deferred.make<void>(),
  });
  const later = yield* Deferred.make<RunningExtension>();
  const lock = yield* Semaphore.make(1);
  // Held by every write to the add-on's stores (see `make`). Before a fresh registration, the host
  // takes it once, so every write an earlier registration began has settled first.
  const storeLock = yield* Semaphore.make(1);

  const publish = Effect.fnUntraced(function* (running: RunningExtension) {
    const next = yield* Deferred.make<void>();
    const previous = yield* Ref.getAndSet(state, { running, changed: next });
    yield* Deferred.succeed(previous.changed, undefined);
  });

  /**
   * Fibers a registration access was taken from had running: interrupted, maybe not yet ended, each
   * with when it was. One that has not ended `cleanupDeadline` after is left behind (`retire`).
   */
  let lingering: ReadonlyArray<{
    readonly fiber: Fiber.Fiber<unknown, unknown>;
    readonly since: number;
  }> = [];
  const stillRunning = () => {
    lingering = lingering.filter(({ fiber }) => fiber.pollUnsafe() === undefined);
    return lingering;
  };

  /**
   * Marks each registration ended as it is released: from then on the context it was given
   * refuses (see `make`), so a fiber of it that never stops (a finalizer or interrupt handler that
   * hangs) reaches none of the person's stores or signed requests, and its handlers and tools are
   * no longer the ones sockets and agent sessions reach.
   */
  const endings = new Map<Scope.Closeable, () => void>();

  /**
   * Registration scopes not yet handed to a cleanup: the live one, and one being registered. Each is
   * its own scope, not a child of the host's, so closing the host never runs an add-on's finalizers
   * itself: its shutdown finalizer hands them to `release` and waits at most `cleanupDeadline`.
   */
  const open = new Set<Scope.Closeable>();
  let stopped = false;

  /**
   * Stops what `closing` started, every fiber it forked, before any of its finalizers runs, then
   * closes it on a detached fiber, which is returned: a finalizer cannot be interrupted, so one that
   * hangs is waited for only so long, and never by a lock or by shutdown.
   */
  const release = Effect.fn("ServerExtensionHost.release")(function* (closing: Scope.Closeable) {
    const since = yield* Clock.currentTimeMillis;
    open.delete(closing);
    endings.get(closing)?.();
    endings.delete(closing);
    const workers = workersIn(closing);
    for (const worker of workers) worker.interruptUnsafe();
    lingering = [...stillRunning(), ...workers.map((fiber) => ({ fiber, since }))];
    return yield* Effect.forkDetach(Scope.close(closing, Exit.void));
  });

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      stopped = true;
      registration = null;
      const cleanups = yield* Effect.forEach([...open], release);
      if (cleanups.length === 0) return;
      // Only waiting is interruptible here; a finalizer that hangs is left to run on its own.
      const ended = yield* Effect.interruptible(
        Fiber.awaitAll(cleanups).pipe(Effect.timeoutOption(cleanupDeadline)),
      );
      if (Option.isNone(ended)) {
        yield* Effect.logWarning("the add-on's cleanup is still running as the server stops");
      }
    }),
  );

  /** Logs how the add-on's cleanup ended, waiting for it at most `cleanupDeadline`. */
  const awaitCleanup = Effect.fnUntraced(function* (
    extension: string,
    cleanup: Fiber.Fiber<void>,
    when: string,
  ) {
    const ended = yield* Fiber.await(cleanup).pipe(Effect.timeoutOption(cleanupDeadline));
    if (Option.isNone(ended)) {
      yield* Effect.logWarning(
        `the add-on's cleanup is still running ${when}; not waiting for it`,
        {
          extension,
        },
      );
    } else if (Exit.isFailure(ended.value)) {
      yield* Effect.logError(`the add-on's cleanup failed ${when}`, {
        extension,
        cause: ended.value.cause,
      });
    }
  });

  interface Registered {
    readonly running: RunningExtension;
    readonly scope: Scope.Closeable;
  }

  /**
   * Registers the add-on in a scope of its own, closed when access is lost. A registration that
   * fails, or is cut short, is released (see `release`) at once; its cleanup, to wait for once the
   * lock is free, comes back with None.
   */
  const register = Effect.fnUntraced(function* (
    contracts: ExtensionContracts,
    registerAddon: RegisterServerExtension,
  ) {
    if (stopped) {
      return { registered: Option.none<Registered>(), cleanup: null };
    }
    const own = yield* Scope.make();
    open.add(own);
    let ended = false;
    endings.set(own, () => {
      ended = true;
    });
    const failed: { cleanup: Fiber.Fiber<void> | null } = { cleanup: null };
    // The registration's scope goes innermost: `services` carries the host's own scope.
    const running = yield* make(contracts, registerAddon, () => ended, storeLock).pipe(
      Scope.provide(own),
      Effect.provideContext(services),
      Effect.onExit((exit) =>
        Exit.isSuccess(exit) && Option.isSome(exit.value.activeId) && !stopped
          ? Effect.void
          : release(own).pipe(
              Effect.map((fiber) => {
                failed.cleanup = fiber;
              }),
            ),
      ),
    );
    return {
      registered:
        failed.cleanup === null
          ? Option.some<Registered>({ running, scope: own })
          : Option.none<Registered>(),
      cleanup: failed.cleanup,
    };
  });

  /** Waits, without the lock, for a failed registration's cleanup. */
  const afterFailedRegistration = (extension: string, cleanup: Fiber.Fiber<void> | null) =>
    cleanup === null
      ? Effect.void
      : awaitCleanup(extension, cleanup, "after its registration failed");

  const install = (
    contracts: ExtensionContracts,
    registerAddon: RegisterServerExtension,
    addon: InstalledAddon,
  ) =>
    lock
      .withPermit(
        Effect.gen(function* () {
          const existing = installedExtension();
          if (existing !== null || Option.isSome((yield* Ref.get(state)).running.activeId)) {
            yield* Effect.logWarning(
              "an add-on was not installed: an extension is already present",
              { extension: contracts.id, present: existing?.id },
            );
            return { installed: false, cleanup: null };
          }
          const problems = extensionContractProblems(contracts);
          if (problems.length > 0) {
            yield* Effect.logError("the add-on's contracts are invalid", {
              extension: contracts.id,
              problems,
            });
            return { installed: false, cleanup: null };
          }
          const { registered, cleanup } = yield* register(contracts, registerAddon);
          if (Option.isNone(registered)) return { installed: false, cleanup };
          installAddonExtension(contracts, addon);
          addonSource = { contracts, register: registerAddon };
          registration = registered.value;
          installedRunning = gated(registered.value.running, () => registration?.running ?? null);
          setExtensionAvailable(true);
          yield* publish(installedRunning);
          yield* Deferred.succeed(later, installedRunning);
          return { installed: true, cleanup: null };
        }),
      )
      .pipe(
        Effect.tap(({ cleanup }) => afterFailedRegistration(contracts.id, cleanup)),
        Effect.map(({ installed }) => installed),
      );

  /**
   * Off: under the lock, detach, publish, and interrupt what it started before any cleanup runs.
   * Its scope then closes on its own fiber, waited for only after the lock is released and only
   * so long: a finalizer cannot be interrupted, so a hang never holds a switch or shutdown.
   */
  const switchOff = Effect.fnUntraced(function* (extension: string) {
    const cleanup = yield* lock.withPermit(
      Effect.gen(function* () {
        if (addonSource === null || installedRunning === null || registration === null) {
          return null;
        }
        const closing = registration;
        registration = null;
        setExtensionAvailable(false);
        yield* publish({
          activeId: Option.none(),
          contracts: installedRunning.contracts,
          rpcHandlers: installedRunning.rpcHandlers,
          tools: [],
        });
        return yield* release(closing.scope);
      }),
    );
    if (cleanup === null) return false;
    yield* awaitCleanup(extension, cleanup, "as access was lost");
    yield* Effect.logInfo("the add-on is off: access was lost", { extension });
    return false;
  });

  /**
   * Leaves behind, logged, each lingering fiber interrupted `cleanupDeadline` ago or more: its
   * context refuses and nothing routes to it (`release`); only the shared module is still in reach.
   * Whether any younger one is still running.
   */
  const retire = Effect.fnUntraced(function* (extension: string) {
    const now = yield* Clock.currentTimeMillis;
    const deadline = Duration.toMillis(Duration.fromInputUnsafe(cleanupDeadline));
    const old = stillRunning().filter(({ since }) => now - since >= deadline);
    if (old.length > 0) {
      lingering = lingering.filter((entry) => !old.includes(entry));
      yield* Effect.logWarning(
        "the add-on's last registration left fibers that did not stop; leaving them behind",
        { extension, fibers: old.length },
      );
    }
    return lingering.length > 0;
  });

  /**
   * Every write a released registration began must settle before a new one exists, or it could
   * land in the new one's stores. Waited for, with what the last registration started, at most
   * `cleanupDeadline`; only the wait is interruptible (`restore`). Taken on a fiber of its own, so
   * giving up, or being cancelled, strands no permit: one taken after that is handed straight back.
   */
  const settleWrites = Effect.fnUntraced(function* (
    extension: string,
    restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>,
  ) {
    const writesSettled = yield* Effect.forkDetach(storeLock.take(1), { startImmediately: true });
    const giveUp = Effect.suspend(() => {
      writesSettled.interruptUnsafe();
      return Effect.forkDetach(
        Fiber.await(writesSettled).pipe(
          Effect.flatMap((exit) => (Exit.isSuccess(exit) ? storeLock.release(1) : Effect.void)),
        ),
      );
    });
    const waiting = [...stillRunning().map(({ fiber }) => fiber), writesSettled].filter(
      (fiber) => fiber.pollUnsafe() === undefined,
    );
    if (waiting.length > 0) {
      yield* restore(Fiber.awaitAll(waiting).pipe(Effect.timeoutOption(cleanupDeadline))).pipe(
        Effect.onInterrupt(() => giveUp),
      );
    }
    const settled = writesSettled.pollUnsafe();
    if (settled !== undefined && Exit.isSuccess(settled)) {
      yield* storeLock.release(1);
      return true;
    }
    yield* giveUp;
    yield* Effect.logError(
      "a write the add-on's last registration began has not settled; it stays off for now",
      { extension },
    );
    return false;
  });

  /** On, once the last registration's writes have settled: registers it again under the lock. */
  const registerAgain = Effect.fnUntraced(function* (extension: string) {
    const { available, cleanup } = yield* lock.withPermit(
      Effect.gen(function* () {
        if (addonSource === null || installedRunning === null) {
          return { available: false, cleanup: null };
        }
        if (registration !== null) return { available: true, cleanup: null };
        if (yield* retire(extension)) {
          yield* Effect.logError(
            "the add-on's last registration is still running; it stays off for now",
            { extension, fibers: lingering.length },
          );
          return { available: false, cleanup: null };
        }
        const { registered, cleanup } = yield* register(
          addonSource.contracts,
          addonSource.register,
        );
        if (Option.isNone(registered)) {
          yield* Effect.logError("the add-on did not register again; it stays off", {
            extension,
          });
          return { available: false, cleanup };
        }
        registration = registered.value;
        setExtensionAvailable(true);
        yield* publish(installedRunning);
        yield* Effect.logInfo("the add-on is available again", { extension });
        return { available: true, cleanup: null };
      }),
    );
    yield* afterFailedRegistration(extension, cleanup);
    return available;
  });

  /**
   * On: only once what the last registration started has ended, waited for at most
   * `cleanupDeadline` and without the lock, so old and new never run side by side; what still runs
   * after that is left behind, cut off from everything (see `retire`).
   */
  const switchOn = (extension: string) =>
    // Taking the store's permit and handing it back are one step nothing can cut in two: a switch
    // on cancelled while it waits leaves no permit taken (see `settleWrites`).
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        // Already on: its own writes are not a reason to wait.
        if (registration !== null) return true;
        if (!(yield* settleWrites(extension, restore))) return false;
        return yield* restore(registerAgain(extension));
      }),
    );

  const setAvailable = (next: boolean) =>
    Effect.suspend(() => {
      if (addonSource === null || installedRunning === null) return Effect.succeed(false);
      const extension = addonSource.contracts.id;
      return next ? switchOn(extension) : switchOff(extension);
    });

  return ServerExtensionHost.of({
    current: Effect.map(Ref.get(state), (current) => current.running),
    snapshot: Effect.map(Ref.get(state), (current) => ({
      running: current.running,
      changed: Deferred.await(current.changed),
    })),
    install,
    setAvailable,
    installedLater: Deferred.await(later),
    announce: Ref.get(state).pipe(Effect.flatMap((current) => publish(current.running))),
  });
});

/** A host with the given extension registered and nothing to install later. */
const staticHost = (running: RunningExtension) =>
  ServerExtensionHost.of({
    current: Effect.succeed(running),
    snapshot: Effect.succeed({ running, changed: Effect.never }),
    install: Effect.fn("ServerExtensionHost.install")(() => Effect.succeed(false)),
    setAvailable: Effect.fn("ServerExtensionHost.setAvailable")(() => Effect.succeed(false)),
    installedLater: Effect.never,
    announce: Effect.void,
  });

/** No extension now or later: for servers and tests built without the host. */
export const noExtensionHost = staticHost(none);

const layer = Layer.effect(
  ServerExtensionHost,
  makeHost(
    isBuildExtension() ? installedExtension() : null,
    registerServerExtension as RegisterServerExtension,
  ),
);

/** The extension host with the signed client over this server's binding. */
export const layerLive = <R>(
  credential: Layer.Layer<SignedHttpClient.SignedHttpCredential, never, R>,
) => layer.pipe(Layer.provide(SignedHttpClient.layerLive.pipe(Layer.provide(credential))));
