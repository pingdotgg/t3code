import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import {
  ServerLifecycleStreamEvent,
  ServerSelfUpdateError,
  ServerSelfUpdateProgressEvent,
  type ServerConfig,
  type ServerLifecycleStreamEvent as ServerLifecycleStreamEventType,
  type ServerLifecycleStreamReadyEvent,
  type ServerSelfUpdateOutcome,
} from "@t3tools/contracts/server";
import { ServerSettings } from "@t3tools/contracts/settings";
import {
  USAGE_CONTRACT_VERSION,
  UsageDay,
  UsagePricing,
  UsageReadError,
  UsageSummary,
  UsageSummaryInput,
  type UsageSource,
} from "@t3tools/contracts/usage";
import { expect } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import { errorDisplayMessage, errorI18nMessage } from "../../src/errors/translatable.ts";
import { EnvironmentRpcSubscriptionObserver } from "../../src/rpc/client.ts";
import { bumpMcpGatewayRevision } from "../../src/state/mcpGatewayRevision.ts";
import { runAtomCommand } from "../../src/state/runtime.ts";
import { refreshUsage } from "../../src/state/usage.ts";
import * as EnvironmentServers from "../../src/state/environmentServers.ts";
import {
  createServerEnvironmentAtoms,
  serverUpdateFailureText,
  serverUpdateStateAtom,
} from "../../src/state/server.ts";
import { createEnvironmentSessionAtoms } from "../../src/state/session.ts";
import { makeDefaultServerConfig, type FakeHostOptions } from "../FakeHost.ts";
import { Client, Host, doStep, expectStep } from "./Actors.ts";
import {
  ClientStoryStepError,
  atomRegistry,
  awaitAtom,
  awaitAtomSuccess,
  createStoryStore,
  dropSocketsSafe,
  makeAtomRuntime,
  reconnectHost,
  recordRpcStream,
  useFakePollingTimers,
  type ClientStoryState,
  type HostRef,
  type RpcStreamRecorder,
  type StoryStep,
} from "./Runner.ts";

const encodeLifecycleEvent = Schema.encodeSync(ServerLifecycleStreamEvent);
const encodeUpdateProgress = Schema.encodeSync(ServerSelfUpdateProgressEvent);
const encodeUpdateError = Schema.encodeSync(ServerSelfUpdateError);
const encodeUsagePricing = Schema.encodeSync(UsagePricing);
// Story hosts stay connected while a manual Usage refresh runs.
const connectedPresentation = Atom.make({
  connection: { phase: "connected" as const, error: null, traceId: null },
});
const connectedPresentations = { presentationAtom: () => connectedPresentation };
const encodeUsageSummary = Schema.encodeSync(UsageSummary);
const decodeUsageSummaryInput = Schema.decodeUnknownSync(UsageSummaryInput);
const sameServerSettings = Schema.toEquivalence(ServerSettings);

const TEST_PRICING: UsagePricing = {
  status: "unavailable",
  source: "test",
  fetchedAt: null,
  knownModels: 0,
};

type ServerAtoms = ReturnType<typeof createServerEnvironmentAtoms>;
type ServerAtomOptions = Omit<
  Parameters<typeof createServerEnvironmentAtoms>[1],
  "initialConfigValueAtom"
> &
  EnvironmentServers.ServerConfigSubscriptionOptions;
type UpdateLossMode =
  | "cancel"
  | "no_progress"
  | "server_error"
  | "interrupt"
  | "socket"
  | "track_mismatch";

type ServerQueryKey =
  | "liveHostResources"
  | "toolsList"
  | "mcpGatewayServers"
  | "mcpServerIcons"
  | "resourceTelemetryHistory"
  | "processResourceHistory"
  | "welcome"
  | "updateOutcome"
  | "legacyThreadMigration";

type ServerCommandKey = "refreshProviders" | "mcpGatewaySignInComplete" | "refreshUsageRates";

type ServerQueryInput<K extends ServerQueryKey> = Parameters<ServerAtoms[K]>[0]["input"];
type ServerQueryValue<K extends ServerQueryKey> =
  ReturnType<ServerAtoms[K]> extends Atom.Atom<AsyncResult.AsyncResult<infer A, unknown>>
    ? A
    : never;
type ServerCommandInput<K extends ServerCommandKey> = Parameters<ServerAtoms[K]["run"]>[1] extends {
  readonly input: infer I;
}
  ? I
  : never;

const STREAM_ATOM_KEYS = new Set<ServerQueryKey>([
  "welcome",
  "updateOutcome",
  "legacyThreadMigration",
]);

interface ServerBootOptions {
  readonly atomOptions?: ServerAtomOptions;
  readonly interceptLifecycleClose?: boolean;
  readonly microtaskScheduler?: boolean;
}

interface ServerHostContext {
  readonly rpcLogs: Map<string, Array<unknown>>;
  readonly mountedAtoms: Map<
    ServerQueryKey,
    { readonly atom: Atom.Atom<AsyncResult.AsyncResult<unknown, unknown>>; detach: () => void }
  >;
  update?: {
    readonly fiber: Fiber.Fiber<AsyncResult.AsyncResult<unknown, unknown>>;
    readonly beforeGen: number;
    readonly lifecycle: RpcStreamRecorder<ServerLifecycleStreamEventType>;
    readonly observing: Deferred.Deferred<void>;
    readonly releasePostProgress: Deferred.Deferred<void>;
    readonly cancelObserved: Deferred.Deferred<void>;
    readonly requestSockets: Array<number>;
  };
  configGate?: Deferred.Deferred<void> | null;
  lifecycle?: {
    readonly stream: RpcStreamRecorder<ServerLifecycleStreamEventType>;
    welcomeNotifications: number;
    welcomeSnapshot: number;
  };
  usage?: {
    readonly requests: Array<UsageSummaryInput>;
    readonly input: UsageSummaryInput;
    readonly queryAtom: ReturnType<ServerAtoms["usageSummary"]>;
    readonly unmount: () => void;
    readonly started: Deferred.Deferred<void>;
    readonly release: Deferred.Deferred<void>;
    readonly interruptedObserved: Deferred.Deferred<void>;
    requestCountSnapshot: number;
    readonly queryCacheSizeSnapshot: number;
  };
}

interface ServerStoryContext {
  registry: AtomRegistry.AtomRegistry | null;
  atoms: ServerAtoms | null;
  interceptBaseline: boolean;
  baselineClosing: Deferred.Deferred<void> | null;
  reconnectedGate: Deferred.Deferred<void> | null;
  readonly hosts: Map<EnvironmentId, ServerHostContext>;
}

const storyStore = createStoryStore<ServerStoryContext>(() => ({
  registry: null,
  atoms: null,
  interceptBaseline: false,
  baselineClosing: null,
  reconnectedGate: null,
  hosts: new Map(),
}));

const hostCtx = (state: ClientStoryState, host: HostRef): ServerHostContext => {
  const { hosts } = storyStore.get(state);
  let ctx = hosts.get(host.environmentId);
  if (ctx === undefined) {
    ctx = { rpcLogs: new Map(), mountedAtoms: new Map() };
    hosts.set(host.environmentId, ctx);
  }
  return ctx;
};

const booted = (state: ClientStoryState) => {
  const { atoms, registry } = storyStore.get(state);
  if (atoms === null || registry === null) {
    throw new Error("Server atoms have not been booted yet. Call Server.connect(...) first.");
  }
  return { atoms, registry };
};

// Streaming atoms keep `result.waiting === true` while subscribed, so match `isSuccess` directly.
const awaitStreamValue = <A, E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
  predicate: (value: A) => boolean = () => true,
): Effect.Effect<A> =>
  awaitAtom(registry, atom, (r) => AsyncResult.isSuccess(r) && predicate(r.value)).pipe(
    Effect.map(AsyncResult.getOrThrow),
  );

const resolveQueryAtom = <K extends ServerQueryKey>(
  atoms: ServerAtoms,
  environmentId: EnvironmentId,
  key: K,
  input: ServerQueryInput<K>,
): Atom.Atom<AsyncResult.AsyncResult<ServerQueryValue<K>, unknown>> => {
  const factory = atoms[key] as (arg: {
    readonly environmentId: EnvironmentId;
    readonly input: ServerQueryInput<K>;
  }) => Atom.Atom<AsyncResult.AsyncResult<ServerQueryValue<K>, unknown>>;
  return factory({ environmentId, input });
};

const makeReadyEvent = (
  descriptor: ExecutionEnvironmentDescriptor,
  serverVersion: string,
  at = "2026-09-01T00:00:00.000Z",
  updateOutcome?: ServerSelfUpdateOutcome,
): ServerLifecycleStreamReadyEvent => ({
  version: 1,
  sequence: 1,
  type: "ready",
  payload: {
    at,
    environment: { ...descriptor, serverVersion },
    ...(updateOutcome === undefined ? {} : { updateOutcome }),
  },
});

const bootAtomsImpl = Effect.fn("ServerStory.bootAtoms")(function* (
  state: ClientStoryState,
  options?: ServerBootOptions,
) {
  const story = storyStore.get(state);
  story.registry?.dispose();
  story.registry = null;
  story.atoms = null;

  const observerLayer =
    options?.interceptLifecycleClose === true
      ? Layer.succeed(EnvironmentRpcSubscriptionObserver, {
          observe: (sub) =>
            Effect.succeed(
              sub.method === WS_METHODS.subscribeServerLifecycle && story.interceptBaseline
                ? Effect.suspend(() => {
                    story.interceptBaseline = false;
                    return story.baselineClosing !== null && story.reconnectedGate !== null
                      ? Deferred.succeed(story.baselineClosing, undefined).pipe(
                          Effect.andThen(Deferred.await(story.reconnectedGate)),
                        )
                      : Effect.void;
                  })
                : Effect.void,
            ),
        })
      : undefined;

  const { omitRefreshedProviders, ...subscription } = options?.atomOptions ?? {};
  // The config subscription opens with these options, as an app's EnvironmentServers layer does.
  // Provide the observer into EnvironmentServers so its RcMap lookups capture it in context.
  const serversLayer =
    observerLayer === undefined
      ? EnvironmentServers.layer(subscription)
      : EnvironmentServers.layer(subscription).pipe(Layer.provide(observerLayer));
  const atomRuntime = yield* makeAtomRuntime(
    state,
    observerLayer === undefined ? serversLayer : Layer.mergeAll(serversLayer, observerLayer),
  );
  const sessions = createEnvironmentSessionAtoms(atomRuntime);
  const atoms = createServerEnvironmentAtoms(atomRuntime, {
    ...(omitRefreshedProviders === undefined ? {} : { omitRefreshedProviders }),
    initialConfigValueAtom: sessions.initialConfigValueAtom,
  });
  const registry = yield* atomRegistry(
    options?.microtaskScheduler === true
      ? {
          scheduleTask: (task) => {
            let cancelled = false;
            queueMicrotask(() => !cancelled && task());
            return () => {
              cancelled = true;
            };
          },
        }
      : undefined,
  );
  story.atoms = atoms;
  story.registry = registry;
  return { atoms, registry };
});

const mountLiveConfigImpl = Effect.fn("ServerStory.mountLiveConfig")(function* (
  registry: AtomRegistry.AtomRegistry,
  atoms: ServerAtoms,
  environmentId: EnvironmentId,
  awaitLive: boolean,
) {
  const projection = atoms.configProjection({ environmentId, input: {} });
  yield* AtomRegistry.mount(registry, projection);
  yield* AtomRegistry.mount(registry, atoms.configValueAtom(environmentId));
  if (!awaitLive) return;
  yield* awaitStreamValue(registry, projection, (v) => v.source === "live");
  yield* awaitAtom(registry, atoms.configValueAtom(environmentId), (cfg) => cfg !== null);
});

const cursorSource = (refreshing: boolean): UsageSource => ({
  fingerprint: {
    hostId: "cursor.com",
    provider: "cursor",
    resolvedHomePath: "cursor-account:abc",
    volumeId: "abc",
  },
  status: "ok",
  scannedFiles: 1,
  skippedFiles: 0,
  malformedRecords: 0,
  distinctSessions: 1,
  message: null,
  ...(refreshing ? { refreshing: true as const } : {}),
});

const makeUsageSummary = (
  input: UsageSummaryInput,
  price: number,
  overrides: Partial<UsageSummary> = {},
): UsageSummary => ({
  contractVersion: USAGE_CONTRACT_VERSION,
  readAt: "2026-09-04T12:00:00Z",
  ...input,
  buckets: [
    {
      day: input.sinceDay,
      provider: "codex",
      model: "custom-model",
      totals: {
        uncachedInputTokens: 1_000_000,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
      },
      costUsd: price,
      cacheSavingsUsd: 0,
      costSource: price === 0 ? "unpriced" : "modelPriced",
      records: 1,
      unpricedRecords: price === 0 ? 1 : 0,
      sessions: 1,
    },
  ],
  sources: [],
  pricing: TEST_PRICING,
  scanDurationMs: 0,
  ...overrides,
});

const runCommandImpl = <Payload, A, E>(
  label: string,
  registry: AtomRegistry.AtomRegistry,
  command: Parameters<typeof runAtomCommand<Payload, A, E>>[1],
  payload: Payload,
): Effect.Effect<void, ClientStoryStepError> =>
  Effect.promise((signal) =>
    runAtomCommand(registry, command, payload, {
      reportFailure: false,
      reportDefect: false,
      signal,
    }),
  ).pipe(
    Effect.flatMap((result) => {
      if (AsyncResult.isSuccess(result)) return Effect.void;
      const cause = Cause.squash(result.cause);
      return Effect.fail(
        new ClientStoryStepError({
          message: `${label} failed: ${cause instanceof Error ? cause.message : String(cause)}`,
          cause,
        }),
      );
    }),
  );

export const Server = {
  host(id: string, extra?: Partial<Omit<FakeHostOptions, "environmentId">>): HostRef {
    return Host.define(id, { label: id, httpBaseUrl: `https://${id}.example.test`, ...extra });
  },

  updateHost(
    id: string,
    serverSelfUpdate: "boot-service" | "respawn" | "desktop-managed",
    serverSelfUpdateProgress = true,
  ): HostRef {
    return Host.define(id, {
      label: `Update Host (${id})`,
      httpBaseUrl: `https://${id}.example.test`,
      serverVersion: "0.0.30",
      capabilities: {
        repositoryIdentity: true,
        connectionProbe: true,
        serverSelfUpdate,
        serverSelfUpdateProgress,
      },
    });
  },

  provider(
    instanceId: string,
    driver: string,
    overrides: Partial<ServerConfig["providers"][number]> = {},
  ): ServerConfig["providers"][number] {
    return {
      instanceId: ProviderInstanceId.make(instanceId),
      driver: ProviderDriverKind.make(driver),
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-04-10T00:00:00.000Z",
      models: [{ slug: "model-a", name: "Model A", isCustom: false, capabilities: null }],
      slashCommands: [],
      skills: [],
      ...overrides,
    };
  },

  usageInput(overrides: Partial<UsageSummaryInput> = {}): UsageSummaryInput {
    return {
      sinceDay: UsageDay.make("2026-09-01"),
      untilDay: UsageDay.make("2026-09-04"),
      timeZone: "UTC",
      ...overrides,
    };
  },

  cursorSource,
  usageSummary: makeUsageSummary,

  connect(
    host: HostRef,
    options?: ServerBootOptions & {
      readonly mountLiveConfig?: boolean;
      readonly seedCache?: Partial<ServerConfig>;
      readonly holdConfig?: boolean;
    },
  ): StoryStep {
    return doStep(`connect server atoms on ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const h = state.host(host);
        const hold = options?.holdConfig === true;
        if (options?.seedCache !== undefined) {
          state.storage.serverConfigCache.set(
            host.environmentId,
            makeDefaultServerConfig(h.descriptor, options.seedCache),
          );
        }
        if (hold) {
          const gate = yield* Deferred.make<void>();
          hostCtx(state, host).configGate = gate;
          h.setDeferInitialConfig(gate);
        }
        yield* Client.registerBearer(host).run(state);
        if (!hold) yield* Client.awaitConnected(host, { minGeneration: 1 }).run(state);
        const { atoms, registry } = yield* bootAtomsImpl(state, options);
        if (hold || options?.mountLiveConfig !== false) {
          yield* mountLiveConfigImpl(registry, atoms, host.environmentId, !hold);
        }
      }),
    );
  },

  restart(host: HostRef, options?: ServerBootOptions): StoryStep {
    return doStep(`restart client runtime and reconnect ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const story = storyStore.get(state);
        story.registry?.dispose();
        story.registry = null;
        story.atoms = null;
        yield* state.restart();
        yield* state.awaitState(
          host.environmentId,
          (s) => s.phase === "connected" && s.generation >= 1,
        );
        const { atoms, registry } = yield* bootAtomsImpl(state, options);
        yield* mountLiveConfigImpl(registry, atoms, host.environmentId, true);
      }),
    );
  },

  reconnect(host: HostRef, options?: { readonly awaitWelcomeReset?: boolean }): StoryStep {
    return doStep(`reconnect ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const welcomeCleared =
          options?.awaitWelcomeReset === true
            ? yield* awaitAtom(
                booted(state).registry,
                booted(state).atoms.welcome({ environmentId: host.environmentId, input: {} }),
                AsyncResult.isInitial,
              ).pipe(Effect.forkChild)
            : undefined;
        yield* reconnectHost(state, host);
        if (welcomeCleared !== undefined) yield* Fiber.join(welcomeCleared);
      }),
    );
  },

  useFakePollingTimers(): StoryStep {
    return doStep("enable fake setTimeout polling timers", () => useFakePollingTimers());
  },

  advancePollingTimers(ms: number): StoryStep {
    return doStep(`advance polling timers by ${ms}ms`, () =>
      Effect.promise(() => vi.advanceTimersByTimeAsync(ms)),
    );
  },

  replyRpc<S extends Schema.Encoder<unknown>, Input = unknown>(
    host: HostRef,
    method: string,
    schema: S,
    reply: (ctx: { readonly input: Input; readonly count: number }) => S["Type"],
    options?: { readonly decodeInput?: (payload: unknown) => Input },
  ): StoryStep {
    const encode = Schema.encodeSync(schema);
    return doStep(`stub RPC ${method} on ${host.environmentId}`, (state) => {
      const log: Array<unknown> = [];
      hostCtx(state, host).rpcLogs.set(method, log);
      state.host(host).setRpcHandler(method, ({ socket, request }) =>
        Effect.sync(() => {
          const input = (
            options?.decodeInput ? options.decodeInput(request.payload) : request.payload
          ) as Input;
          log.push(input);
          socket.sendExitSuccess(request.id, encode(reply({ input, count: log.length })));
        }),
      );
    });
  },

  expectRpc(
    host: HostRef,
    expected:
      | Readonly<Record<string, number>>
      | { readonly method: string; readonly requests: ReadonlyArray<unknown> },
  ): StoryStep {
    return expectStep(`${host.environmentId} RPC calls`, (state) => {
      const { rpcLogs } = hostCtx(state, host);
      if (
        "method" in expected &&
        typeof expected.method === "string" &&
        "requests" in expected &&
        Array.isArray(expected.requests)
      ) {
        expect(rpcLogs.get(expected.method) ?? []).toEqual(expected.requests);
        return;
      }
      for (const [method, count] of Object.entries(expected)) {
        expect(rpcLogs.get(method)?.length ?? 0).toBe(count);
      }
    });
  },

  mountAtom<K extends ServerQueryKey>(
    host: HostRef,
    key: K,
    input?: ServerQueryInput<K>,
    options?: { readonly await?: boolean },
  ): StoryStep {
    return doStep(`mount ${key} on ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const { atoms, registry } = booted(state);
        const atom = resolveQueryAtom(
          atoms,
          host.environmentId,
          key,
          (input ?? {}) as ServerQueryInput<K>,
        );
        let unmount: (() => void) | null = registry.mount(atom);
        const detach = () => {
          unmount?.();
          unmount = null;
        };
        yield* Effect.addFinalizer(() => Effect.sync(detach));
        hostCtx(state, host).mountedAtoms.set(key, {
          atom: atom as Atom.Atom<AsyncResult.AsyncResult<unknown, unknown>>,
          detach,
        });
        if (options?.await === true) {
          yield* STREAM_ATOM_KEYS.has(key)
            ? awaitStreamValue(registry, atom)
            : awaitAtomSuccess(registry, atom);
        }
      }),
    );
  },

  unmountAtom(host: HostRef, key: ServerQueryKey): StoryStep {
    return doStep(`unmount ${key} on ${host.environmentId}`, (state) => {
      const entry = hostCtx(state, host).mountedAtoms.get(key);
      entry?.detach();
      return Effect.promise(() => Promise.resolve().then(() => Promise.resolve()));
    });
  },

  expectAtom<K extends ServerQueryKey>(
    host: HostRef,
    key: K,
    options?: {
      readonly predicate?: (value: ServerQueryValue<K>) => boolean;
      readonly check?: (
        value: ServerQueryValue<K>,
        descriptor: ExecutionEnvironmentDescriptor,
      ) => void;
    },
  ): StoryStep {
    return expectStep(`${host.environmentId} atom ${key}`, (state) =>
      Effect.gen(function* () {
        const { atoms, registry } = booted(state);
        const mounted = hostCtx(state, host).mountedAtoms.get(key);
        const atom = (mounted?.atom ??
          resolveQueryAtom(atoms, host.environmentId, key, {} as ServerQueryInput<K>)) as Atom.Atom<
          AsyncResult.AsyncResult<ServerQueryValue<K>, unknown>
        >;
        const value = STREAM_ATOM_KEYS.has(key)
          ? yield* awaitStreamValue(registry, atom, options?.predicate)
          : yield* awaitAtomSuccess(registry, atom, options?.predicate);
        options?.check?.(value, state.host(host).descriptor);
        if (key === "welcome") {
          const lifecycle = hostCtx(state, host).lifecycle;
          if (lifecycle !== undefined) lifecycle.welcomeSnapshot = lifecycle.welcomeNotifications;
        }
      }),
    );
  },

  runCommand<K extends ServerCommandKey>(
    host: HostRef,
    key: K,
    input: ServerCommandInput<K>,
  ): StoryStep {
    return doStep(`run ${key} on ${host.environmentId}`, (state) => {
      const { atoms, registry } = booted(state);
      return runCommandImpl(
        key,
        registry,
        atoms[key] as Parameters<
          typeof runAtomCommand<
            { readonly environmentId: EnvironmentId; readonly input: ServerCommandInput<K> },
            unknown,
            unknown
          >
        >[1],
        { environmentId: host.environmentId, input },
      );
    });
  },

  bumpMcpGatewayRevision(host: HostRef): StoryStep {
    return doStep(`bump MCP gateway revision on ${host.environmentId}`, (state) => {
      bumpMcpGatewayRevision(booted(state).registry, host.environmentId);
    });
  },

  startUpdate(
    host: HostRef,
    targetVersion: string,
    options:
      | {
          readonly mode: "loss";
          readonly loss: UpdateLossMode;
          readonly trackMismatch?: ServerSelfUpdateError;
          readonly awaitInstalling?: boolean;
        }
      | {
          readonly mode: "launcher";
          readonly baselineAt?: string;
          readonly interceptBaseline?: boolean;
        },
  ): StoryStep {
    return doStep(
      `start ${options.mode === "loss" ? options.loss : "launcher"} update to ${targetVersion} on ${host.environmentId}`,
      (state) =>
        Effect.gen(function* () {
          const { atoms, registry } = booted(state);
          const h = state.host(host);
          const story = storyStore.get(state);
          const baselineAt =
            options.mode === "launcher"
              ? (options.baselineAt ?? "2026-08-01T00:00:00.000Z")
              : undefined;
          const observing = yield* Deferred.make<void>();
          const releasePostProgress = yield* Deferred.make<void>();
          const cancelObserved = yield* Deferred.make<void>();
          const requestSockets: Array<number> = [];
          let requested = false;

          if (options.mode === "launcher" && options.interceptBaseline === true) {
            story.baselineClosing = yield* Deferred.make<void>();
            story.reconnectedGate = yield* Deferred.make<void>();
            story.interceptBaseline = true;
          }

          const lifecycle = yield* recordRpcStream<ServerLifecycleStreamEventType>(
            h,
            WS_METHODS.subscribeServerLifecycle,
            {
              encode: encodeLifecycleEvent,
              onSub: (sub) => {
                if (!requested) sub.send(makeReadyEvent(h.descriptor, "0.0.30", baselineAt));
                else Deferred.doneUnsafe(observing, Exit.void);
              },
            },
          );

          if (options.mode === "launcher") {
            h.setRpcHandler(WS_METHODS.serverUpdateServerWithProgress, ({ socket, request }) =>
              Effect.sync(() => {
                requested = true;
                requestSockets.push(h.sockets.indexOf(socket));
                socket.sendChunk(request.id, [
                  encodeUpdateProgress({
                    type: "complete",
                    result: { targetVersion, method: "boot-service", updateId: "update-1" },
                  }),
                ]);
                socket.sendExitSuccess(request.id, null);
              }),
            );
          } else {
            if (options.trackMismatch !== undefined) {
              const err = encodeUpdateError(options.trackMismatch);
              h.setRpcHandler(WS_METHODS.serverUpdateServer, ({ socket, request }) =>
                Effect.sync(() => {
                  requested = true;
                  socket.sendExitFail(request.id, err);
                }),
              );
            }
            h.setRpcHandler(
              WS_METHODS.serverUpdateServerWithProgress,
              ({ socket, request, interrupted }) =>
                Effect.gen(function* () {
                  requested = true;
                  if (options.loss === "no_progress") {
                    return socket.sendExitSuccess(request.id, null);
                  }
                  socket.sendChunk(request.id, [
                    encodeUpdateProgress({ type: "progress", stage: "installing" }),
                  ]);
                  if (options.loss === "cancel") {
                    yield* Deferred.await(interrupted).pipe(
                      Effect.ensuring(Deferred.succeed(cancelObserved, undefined)),
                    );
                    return;
                  }
                  yield* Deferred.await(releasePostProgress);
                  if (options.loss === "interrupt") return socket.sendExitInterrupt(request.id);
                  if (options.loss === "socket") return yield* dropSocketsSafe(h, { code: 1006 });
                  const err =
                    options.loss === "track_mismatch"
                      ? options.trackMismatch!
                      : new ServerSelfUpdateError({ reason: "Archive verification failed." });
                  socket.sendExitFail(request.id, encodeUpdateError(err));
                }),
            );
          }

          const beforeGen = (yield* state.currentState(host.environmentId))?.generation ?? 0;
          const fiber = yield* Effect.promise((signal) =>
            runAtomCommand(
              registry,
              atoms.updateServer,
              { environmentId: host.environmentId, input: { targetVersion } },
              { reportFailure: false, reportDefect: false, signal },
            ),
          ).pipe(Effect.forkChild);

          hostCtx(state, host).update = {
            fiber,
            beforeGen,
            lifecycle,
            observing,
            releasePostProgress,
            cancelObserved,
            requestSockets,
          };

          if (options.mode === "loss" && options.awaitInstalling === true) {
            yield* awaitAtom(
              registry,
              serverUpdateStateAtom(host.environmentId),
              (c) => c.status === "running" && c.stage === "installing",
            );
          }
        }),
    );
  },

  expectSettingsSaveSent(host: HostRef): StoryStep {
    return expectStep(`settings save reaches ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const { atoms, registry } = booted(state);
        const h = state.host(host);
        const received = yield* Deferred.make<void>();
        h.setRpcHandler(WS_METHODS.serverUpdateSettings, () =>
          Deferred.succeed(received, undefined),
        );
        yield* Effect.promise((signal) =>
          runAtomCommand(
            registry,
            atoms.updateSettings,
            {
              environmentId: host.environmentId,
              input: { patch: { threadGroupsEnabled: true } },
            },
            { reportFailure: false, reportDefect: false, signal },
          ),
        ).pipe(Effect.forkChild);
        const sent = yield* Deferred.await(received).pipe(
          Effect.timeoutOption("1 second"),
          TestClock.withLive,
        );
        expect(Option.isSome(sent)).toBe(true);
      }),
    );
  },

  cancelUpdate(host: HostRef): StoryStep {
    return expectStep(`cancel update on ${host.environmentId} and reset to idle`, (state) =>
      Effect.gen(function* () {
        const update = hostCtx(state, host).update!;
        yield* Fiber.interrupt(update.fiber);
        const exit = yield* Fiber.await(update.fiber);
        yield* Deferred.await(update.cancelObserved);
        expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
        expect(booted(state).registry.get(serverUpdateStateAtom(host.environmentId))).toEqual({
          status: "idle",
        });
        expect(yield* Deferred.isDone(update.observing)).toBe(false);
      }),
    );
  },

  releaseUpdateLoss(host: HostRef, options?: { readonly reconnect?: boolean }): StoryStep {
    return doStep(`release update loss on ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const update = hostCtx(state, host).update!;
        yield* Deferred.succeed(update.releasePostProgress, undefined);
        if (options?.reconnect !== true) return;
        const nextGen = update.beforeGen + 1;
        const settled = yield* state.awaitState(
          host.environmentId,
          (s) => s.phase === "backoff" || (s.phase === "connected" && s.generation >= nextGen),
          "backoff or reconnected",
        );
        if (settled.phase === "backoff") {
          yield* state.registry().retryNow(host.environmentId);
          yield* state.awaitState(
            host.environmentId,
            (s) => s.phase === "connected" && s.generation >= nextGen,
            `connected gen >= ${nextGen}`,
          );
        }
      }),
    );
  },

  reconnectDuringBaselineClose(host: HostRef): StoryStep {
    return doStep(`reconnect ${host.environmentId} during baseline lifecycle close`, (state) =>
      Effect.gen(function* () {
        const story = storyStore.get(state);
        yield* Deferred.await(story.baselineClosing!);
        yield* reconnectHost(state, host);
        yield* Deferred.succeed(story.reconnectedGate!, undefined);
      }),
    );
  },

  awaitUpdateObserving(
    host: HostRef,
    options?: { readonly expectedRequestSockets?: ReadonlyArray<number> },
  ): StoryStep {
    return doStep(`await post-update lifecycle resume on ${host.environmentId}`, (state) => {
      const update = hostCtx(state, host).update!;
      return Deferred.await(update.observing).pipe(
        Effect.map(() => {
          if (options?.expectedRequestSockets !== undefined) {
            expect(update.requestSockets).toEqual(options.expectedRequestSockets);
          }
        }),
      );
    });
  },

  pushUpdateReady(
    host: HostRef,
    version: string,
    options?: { readonly at?: string; readonly updateOutcome?: ServerSelfUpdateOutcome },
  ): StoryStep {
    return doStep(`push ready (${version}) during resume on ${host.environmentId}`, (state) => {
      hostCtx(state, host)
        .update!.lifecycle.all.at(-1)!
        .send(
          makeReadyEvent(state.host(host).descriptor, version, options?.at, options?.updateOutcome),
        );
      return Effect.yieldNow.pipe(Effect.andThen(Effect.yieldNow));
    });
  },

  expectUpdateState(host: HostRef, expected: Record<string, unknown>): StoryStep {
    return expectStep(`${host.environmentId} update state`, (state) => {
      expect(booted(state).registry.get(serverUpdateStateAtom(host.environmentId))).toMatchObject(
        expected,
      );
    });
  },

  expectUpdateSucceeded(host: HostRef): StoryStep {
    return expectStep(`${host.environmentId} update succeeds and returns to idle`, (state) =>
      Fiber.join(hostCtx(state, host).update!.fiber).pipe(
        Effect.map((result) => {
          expect(AsyncResult.isSuccess(result)).toBe(true);
          expect(booted(state).registry.get(serverUpdateStateAtom(host.environmentId))).toEqual({
            status: "idle",
          });
        }),
      ),
    );
  },

  expectUpdateFailed(
    host: HostRef,
    options?: {
      readonly assertNotObserving?: boolean;
      readonly allowInterruptIdle?: boolean;
      readonly trackMismatchMessage?: string;
      readonly exactState?: Record<string, unknown>;
    },
  ): StoryStep {
    return expectStep(`${host.environmentId} update fails`, (state) =>
      Effect.gen(function* () {
        const update = hostCtx(state, host).update!;
        const failure = yield* Fiber.join(update.fiber);
        if (options?.assertNotObserving === true) {
          expect(yield* Deferred.isDone(update.observing)).toBe(false);
        }
        expect(AsyncResult.isFailure(failure)).toBe(true);
        const failedState = booted(state).registry.get(serverUpdateStateAtom(host.environmentId));
        if (options?.exactState !== undefined)
          return expect(failedState).toEqual(options.exactState);
        if (
          options?.allowInterruptIdle === true &&
          AsyncResult.isFailure(failure) &&
          Cause.hasInterruptsOnly(failure.cause)
        ) {
          // Socket teardown interrupts the stream before SocketCloseError propagates;
          // desktop-managed does not resume and interrupt-only exits reset to idle.
          return expect(failedState).toEqual({ status: "idle" });
        }
        expect(failedState).toMatchObject({ status: "failed" });
        if (
          options?.trackMismatchMessage !== undefined &&
          AsyncResult.isFailure(failure) &&
          failedState.status === "failed"
        ) {
          const cause = Cause.squash(failure.cause);
          const marked = errorI18nMessage(cause);
          expect(marked).toHaveLength(2);
          expect(failedState.i18nMessage).toEqual(marked);
          expect(errorDisplayMessage(cause)).toBe(options.trackMismatchMessage);
          expect(serverUpdateFailureText(failedState)).toBe(options.trackMismatchMessage);
        }
      }),
    );
  },

  releaseConfig(host: HostRef): StoryStep {
    return doStep(`release initialConfig on ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = hostCtx(state, host);
        state.host(host).setDeferInitialConfig(null);
        if (ctx.configGate != null) {
          yield* Deferred.succeed(ctx.configGate, undefined);
          ctx.configGate = null;
        }
        yield* state.awaitState(host.environmentId, (s) => s.phase === "connected");
      }),
    );
  },

  expectConfigCacheRead(host: HostRef, read: boolean): StoryStep {
    return expectStep(`${host.environmentId} config cache is ${read ? "" : "not "}read`, (state) =>
      Effect.gen(function* () {
        const { registry, atoms } = booted(state);
        const atom = atoms.configCacheReadAtom(host.environmentId);
        yield* AtomRegistry.mount(registry, atom);
        yield* AtomRegistry.mount(registry, atoms.hiddenThreadTagsUnreadAtom(host.environmentId));
        // Long enough for a value that should not come.
        yield* TestClock.adjust("1 second");
        expect(registry.get(atom)).toBe(read);
        expect(registry.get(atoms.hiddenThreadTagsUnreadAtom(host.environmentId))).toBe(!read);
      }),
    );
  },

  expectConfigProjection(
    host: HostRef,
    expected: { readonly source: "cache" | "live"; readonly keybindingsConfigPath?: string },
  ): StoryStep {
    return expectStep(`${host.environmentId} config projection is ${expected.source}`, (state) =>
      awaitStreamValue(
        booted(state).registry,
        booted(state).atoms.configProjection({ environmentId: host.environmentId, input: {} }),
        (v) => v.source === expected.source,
      ).pipe(
        Effect.map((p) => {
          if (expected.keybindingsConfigPath !== undefined) {
            expect(p.config.keybindingsConfigPath).toBe(expected.keybindingsConfigPath);
          }
        }),
      ),
    );
  },

  expectConfigCache(
    host: HostRef,
    expected: {
      readonly saves?: number;
      readonly keybindingsConfigPath?: string;
      readonly check?: (cached: ServerConfig | undefined) => void;
    },
  ): StoryStep {
    return expectStep(`${host.environmentId} config cache`, (state) => {
      if (expected.saves !== undefined) {
        expect(state.storage.counters.serverConfigSaves).toBe(expected.saves);
      }
      const cached = state.storage.serverConfigCache.get(host.environmentId);
      if (expected.keybindingsConfigPath !== undefined) {
        expect(cached?.keybindingsConfigPath).toBe(expected.keybindingsConfigPath);
      }
      expected.check?.(cached);
    });
  },

  expectSkillMentions(
    host: HostRef,
    expected: ReadonlyArray<{
      readonly instanceId: string;
      readonly skills: ReadonlyArray<string>;
    }>,
  ): StoryStep {
    const names = (
      mentions: ReadonlyArray<{
        readonly instanceId: string;
        readonly skills: ReadonlyArray<{ readonly name: string }>;
      }>,
    ) =>
      JSON.stringify(
        mentions.map((entry) => [entry.instanceId, entry.skills.map((skill) => skill.name)]),
      );
    const wanted = JSON.stringify(expected.map((entry) => [entry.instanceId, entry.skills]));
    return expectStep(`${host.environmentId} retained skill mentions`, (state) =>
      awaitAtom(
        booted(state).registry,
        booted(state).atoms.skillMentionsAtom(host.environmentId),
        (mentions) => names(mentions) === wanted,
      ),
    );
  },

  pushConfigSnapshot(host: HostRef, update: (current: ServerConfig) => ServerConfig): StoryStep {
    return doStep(`push ServerConfig snapshot on ${host.environmentId}`, (state) => {
      const h = state.host(host);
      h.serverConfig = update(h.serverConfig);
      h.pushServerConfig({ version: 1, type: "snapshot", config: h.serverConfig });
    });
  },

  pushSettings(
    host: HostRef,
    nextOrUpdate: ServerSettings | ((current: ServerSettings) => ServerSettings),
  ): StoryStep {
    return doStep(`push settingsUpdated on ${host.environmentId}`, (state) => {
      const { atoms, registry } = booted(state);
      const h = state.host(host);
      const next =
        typeof nextOrUpdate === "function" ? nextOrUpdate(h.serverConfig.settings) : nextOrUpdate;
      h.serverConfig = { ...h.serverConfig, settings: next };
      h.pushServerConfig({ version: 1, type: "settingsUpdated", payload: { settings: next } });
      return awaitAtom(
        registry,
        atoms.settingsValueAtom(host.environmentId),
        (current) => current !== null && sameServerSettings(current, next),
      ).pipe(Effect.asVoid);
    });
  },

  expectConfig(
    host: HostRef,
    label: string,
    check: (config: ServerConfig) => void,
    options?: { readonly awaitPredicate?: (config: ServerConfig) => boolean },
  ): StoryStep {
    return expectStep(`${host.environmentId} config: ${label}`, (state) =>
      awaitAtom(
        booted(state).registry,
        booted(state).atoms.configValueAtom(host.environmentId),
        (cfg) =>
          cfg !== null && (options?.awaitPredicate === undefined || options.awaitPredicate(cfg)),
      ).pipe(Effect.map((cfg) => check(cfg!))),
    );
  },

  mountLifecycle(host: HostRef): StoryStep {
    return doStep(`mount lifecycle stream atoms on ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const { atoms, registry } = booted(state);
        const stream = yield* recordRpcStream<ServerLifecycleStreamEventType>(
          state.host(host),
          WS_METHODS.subscribeServerLifecycle,
          { encode: encodeLifecycleEvent },
        );
        const lifecycle = { stream, welcomeNotifications: 0, welcomeSnapshot: 0 };
        hostCtx(state, host).lifecycle = lifecycle;
        const target = { environmentId: host.environmentId, input: {} };
        const welcomeAtom = atoms.welcome(target);
        yield* AtomRegistry.mount(registry, welcomeAtom);
        yield* AtomRegistry.mount(registry, atoms.updateOutcome(target));
        yield* AtomRegistry.mount(registry, atoms.legacyThreadMigration(target));
        const unwatch = registry.subscribe(welcomeAtom, () => {
          lifecycle.welcomeNotifications += 1;
        });
        yield* Effect.addFinalizer(() => Effect.sync(unwatch));
      }),
    );
  },

  awaitLifecycleSub(host: HostRef, subNumber: number): StoryStep {
    return expectStep(`${host.environmentId} lifecycle subscription #${subNumber}`, (state) =>
      Effect.gen(function* () {
        const { stream } = hostCtx(state, host).lifecycle!;
        while (stream.all.length < subNumber) yield* stream.take();
        expect(stream.all.length).toBe(subNumber);
      }),
    );
  },

  pushLifecycleEvent(
    host: HostRef,
    subNumber: number,
    build: (descriptor: ExecutionEnvironmentDescriptor) => ServerLifecycleStreamEventType,
  ): StoryStep {
    return doStep(`push lifecycle event on ${host.environmentId} sub #${subNumber}`, (state) => {
      hostCtx(state, host).lifecycle!.stream.all[subNumber - 1]!.send(
        build(state.host(host).descriptor),
      );
    });
  },

  expectLifecycleQuiet(host: HostRef, expected: { readonly subscribeCalls: number }): StoryStep {
    return expectStep(`${host.environmentId} welcome quiet and subscribeCalls`, (state) => {
      const lifecycle = hostCtx(state, host).lifecycle!;
      expect(lifecycle.welcomeNotifications).toBe(lifecycle.welcomeSnapshot);
      expect(lifecycle.stream.all.length).toBe(expected.subscribeCalls);
    });
  },

  mountUsageSummary(
    host: HostRef,
    input: UsageSummaryInput,
    options: {
      readonly respond?: (input: UsageSummaryInput, requestIndex: number) => UsageSummary;
      readonly interruptFirst?: boolean;
      readonly gateFirst?: boolean;
      readonly failAwaitRefresh?: boolean;
      readonly refreshingSource?: boolean | "always";
    } = {},
  ): StoryStep {
    const encodeReadError = Schema.encodeSync(UsageReadError);
    return doStep(`configure and mount usageSummary on ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const { atoms, registry } = booted(state);
        const h = state.host(host);
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const interruptedObserved = yield* Deferred.make<void>();
        const requests: Array<UsageSummaryInput> = [];
        const queryAtom = atoms.usageSummary({ environmentId: host.environmentId, input });

        h.setRpcHandler(WS_METHODS.serverGetUsageSummary, ({ socket, request, interrupted }) =>
          Effect.gen(function* () {
            const req = decodeUsageSummaryInput(request.payload);
            requests.push(req);
            const index = requests.length;

            if (options.interruptFirst === true && index === 1) {
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(interrupted).pipe(
                Effect.ensuring(Deferred.succeed(interruptedObserved, undefined)),
              );
              return;
            }
            if (options.gateFirst === true && index === 1) {
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(release);
            }
            if (options.failAwaitRefresh === true && req.awaitRefresh === true) {
              return socket.sendExitFail(
                request.id,
                encodeReadError(
                  new UsageReadError({ reason: "scanFailed", detail: "Cursor is down" }),
                ),
              );
            }
            if (options.respond !== undefined) {
              return socket.sendExitSuccess(
                request.id,
                encodeUsageSummary(options.respond(req, index)),
              );
            }
            const price =
              h.serverConfig.settings.usagePriceOverrides["custom-model"]
                ?.inputCostPerMillionTokens ?? 0;
            const sources =
              options.refreshingSource !== undefined && options.refreshingSource !== false
                ? [
                    {
                      ...cursorSource(
                        options.refreshingSource === "always" || req.awaitRefresh !== true,
                      ),
                      ...(req.provisional === true ? { scannedFiles: 0 } : {}),
                    },
                  ]
                : [];
            socket.sendExitSuccess(
              request.id,
              encodeUsageSummary(makeUsageSummary(req, price, { sources })),
            );
          }),
        );

        const unmount = registry.mount(queryAtom);
        yield* Effect.addFinalizer(() => Effect.sync(() => hostCtx(state, host).usage?.unmount()));
        hostCtx(state, host).usage = {
          requests,
          input,
          queryAtom,
          unmount,
          started,
          release,
          interruptedObserved,
          requestCountSnapshot: 0,
          queryCacheSizeSnapshot: state.storage.queryCache.size,
        };
      }),
    );
  },

  /** With `refreshRates`, runs the Usage tab's manual Refresh; without, an automatic refetch. */
  refreshUsageSummary(
    host: HostRef,
    options?: { readonly refreshRates?: UsagePricing },
  ): StoryStep {
    return doStep(`refresh usageSummary on ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const { atoms, registry } = booted(state);
        const usage = hostCtx(state, host).usage!;
        usage.requestCountSnapshot = usage.requests.length;
        if (options?.refreshRates === undefined) {
          registry.refresh(usage.queryAtom);
          return;
        }
        const pricing = options.refreshRates;
        state
          .host(host)
          .setRpcHandler(WS_METHODS.serverRefreshUsageRates, ({ socket, request }) =>
            Effect.sync(() => socket.sendExitSuccess(request.id, encodeUsagePricing(pricing))),
          );
        yield* Effect.promise(() =>
          refreshUsage({
            registry,
            server: atoms,
            presentations: connectedPresentations,
            environmentIds: [host.environmentId],
            input: usage.input,
          }),
        );
      }),
    );
  },

  /**
   * A Usage window rolls over: Refresh (clicked twice) asks for `input`, and its view mounts
   * while the new rates are still pending. An optional unrelated window mounts during that same
   * wait to verify it is neither blocked nor given the forced flag.
   */
  rollOverUsageSummary(
    host: HostRef,
    input: UsageSummaryInput,
    options: {
      readonly refreshRates: UsagePricing;
      readonly concurrentWindow?: UsageSummaryInput;
    },
  ): StoryStep {
    return doStep(`roll usageSummary over on ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const { atoms, registry } = booted(state);
        const usage = hostCtx(state, host).usage!;
        const queryAtom = atoms.usageSummary({ environmentId: host.environmentId, input });
        hostCtx(state, host).usage = {
          ...usage,
          input,
          queryAtom,
          requestCountSnapshot: usage.requests.length,
        };
        const ratesRequested = yield* Deferred.make<void>();
        const ratesRelease = yield* Deferred.make<void>();
        state.host(host).setRpcHandler(WS_METHODS.serverRefreshUsageRates, ({ socket, request }) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(ratesRequested, undefined);
            yield* Deferred.await(ratesRelease);
            socket.sendExitSuccess(request.id, encodeUsagePricing(options.refreshRates));
          }),
        );
        const refresh = () =>
          refreshUsage({
            registry,
            server: atoms,
            presentations: connectedPresentations,
            environmentIds: [host.environmentId],
            input,
          });
        const refreshes = [refresh(), refresh()];
        yield* Deferred.await(ratesRequested);
        const unmount = registry.mount(queryAtom);
        usage.unmount();
        hostCtx(state, host).usage = {
          ...hostCtx(state, host).usage!,
          unmount,
        };
        if (options.concurrentWindow !== undefined) {
          const otherAtom = atoms.usageSummary({
            environmentId: host.environmentId,
            input: options.concurrentWindow,
          });
          yield* AtomRegistry.mount(registry, otherAtom);
          yield* awaitAtomSuccess(registry, otherAtom);
        } else {
          yield* Effect.yieldNow;
        }
        yield* Deferred.succeed(ratesRelease, undefined);
        for (const refreshing of refreshes) yield* Effect.promise(() => refreshing);
      }),
    );
  },

  awaitUsageRequestStarted(
    host: HostRef,
    checkRequests?: (requests: ReadonlyArray<UsageSummaryInput>) => void,
  ): StoryStep {
    return doStep(`await usage RPC started on ${host.environmentId}`, (state) => {
      const usage = hostCtx(state, host).usage!;
      return Deferred.await(usage.started).pipe(Effect.map(() => checkRequests?.(usage.requests)));
    });
  },

  releaseUsageRequest(host: HostRef): StoryStep {
    return doStep(`release gated usage RPC on ${host.environmentId}`, (state) =>
      Deferred.succeed(hostCtx(state, host).usage!.release, undefined).pipe(Effect.asVoid),
    );
  },

  awaitUsageInterrupted(
    host: HostRef,
    options?: { readonly expectedRequests?: number },
  ): StoryStep {
    return expectStep(`usage RPC interrupted on ${host.environmentId}`, (state) => {
      const usage = hostCtx(state, host).usage!;
      return Deferred.await(usage.interruptedObserved).pipe(
        Effect.map(() => {
          if (options?.expectedRequests !== undefined) {
            expect(usage.requests.length).toBe(options.expectedRequests);
          }
        }),
      );
    });
  },

  expectUsageSummary(
    host: HostRef,
    label: string,
    check: (
      summary: UsageSummary,
      helpers: {
        readonly requests: ReadonlyArray<UsageSummaryInput>;
        readonly newRequests: ReadonlyArray<UsageSummaryInput>;
        readonly queryCacheDelta: number;
        readonly isSuccess: boolean;
      },
    ) => void,
    options?: {
      readonly awaitCached?: boolean;
      readonly awaitMinRequests?: number;
      readonly awaitAdditionalRequests?: number;
      readonly awaitPredicate?: (summary: UsageSummary) => boolean;
      readonly yieldAfter?: boolean;
    },
  ): StoryStep {
    return expectStep(`${host.environmentId} usage summary: ${label}`, (state) =>
      Effect.gen(function* () {
        const { registry } = booted(state);
        const usage = hostCtx(state, host).usage!;
        const minReqs =
          options?.awaitMinRequests ??
          (options?.awaitAdditionalRequests === undefined
            ? undefined
            : usage.requestCountSnapshot + options.awaitAdditionalRequests);
        const summary =
          options?.awaitCached === true
            ? yield* awaitStreamValue(registry, usage.queryAtom)
            : yield* awaitAtomSuccess(
                registry,
                usage.queryAtom,
                (v) =>
                  (minReqs === undefined || usage.requests.length >= minReqs) &&
                  (options?.awaitPredicate === undefined || options.awaitPredicate(v)),
              );
        if (options?.yieldAfter === true) yield* Effect.yieldNow;
        check(summary, {
          requests: usage.requests,
          newRequests: usage.requests.slice(usage.requestCountSnapshot),
          queryCacheDelta: state.storage.queryCache.size - usage.queryCacheSizeSnapshot,
          isSuccess: AsyncResult.isSuccess(registry.get(usage.queryAtom)),
        });
      }),
    );
  },
};
