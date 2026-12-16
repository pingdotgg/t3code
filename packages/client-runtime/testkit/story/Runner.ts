import {
  AuthStandardClientScopes,
  authScopeResponse,
  EnvironmentId,
  type AuthEnvironmentScope,
  type AuthSessionState,
  type ServerConfig,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { FetchHttpClient, type HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scheduler from "effect/Scheduler";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { vi } from "vite-plus/test";

export class ClientStoryStepError extends Schema.TaggedError<ClientStoryStepError>()(
  "ClientStoryStepError",
  {
    message: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}

import * as RemoteEnvironmentAuthorization from "../../src/authorization/service.ts";
import * as ConnectionLayer from "../../src/connection/layer.ts";
import {
  ConnectionTransientError,
  type NetworkStatus,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../../src/connection/model.ts";
import * as ConnectionOnboarding from "../../src/connection/onboarding.ts";
import * as ConnectionProfileStore from "../../src/connection/profileStore.ts";
import { PullRequestRoutingPermissions } from "../../src/connection/pullRequestRoutingPermissions.ts";
import * as EnvironmentRegistry from "../../src/connection/registry.ts";
import * as ConnectionResolver from "../../src/connection/resolver.ts";
import * as EnvironmentSupervisor from "../../src/connection/supervisor.ts";
import * as ConnectionWakeups from "../../src/connection/wakeups.ts";
import * as ClientCapabilities from "../../src/platform/capabilities.ts";
import * as Persistence from "../../src/platform/persistence.ts";
import * as RelayEnvironmentDiscovery from "../../src/relay/discovery.ts";
import * as ManagedRelay from "../../src/relay/managedRelay.ts";
import * as RpcHttp from "../../src/rpc/http.ts";
import * as BoundedThreadSnapshotHttp from "../../src/state/boundedThreadSnapshotHttp.ts";
import * as PullRequestDiffLoader from "../../src/state/pullRequestDiffHttp.ts";
import { EnvironmentQueryStore } from "../../src/state/queryPersistence.ts";
import * as ShellSnapshotLoader from "../../src/state/shellSnapshotHttp.ts";
import * as ThreadHistoryController from "../../src/state/threadHistoryController.ts";
import * as ThreadSnapshotLoader from "../../src/state/threadSnapshotHttp.ts";
import {
  FakeWebSocket,
  makeFakeHost,
  type FakeHost,
  type FakeHostOptions,
  type FakeRpcRequestFrame,
} from "../FakeHost.ts";
import {
  layerDeterministicRandom,
  makeFakePlatform,
  makeInMemoryStorage,
  type FakePlatform,
  type InMemoryStorage,
} from "../FakePlatform.ts";
import {
  makeFakeDpopSigner,
  makeFakeRelay,
  TEST_RELAY_URL,
  type FakeDpopSigner,
  type FakeRelay,
} from "../FakeRelay.ts";

export interface HostRef {
  readonly _tag: "HostRef";
  readonly environmentId: EnvironmentId;
  readonly options: FakeHostOptions;
}

export interface ClientStoryOptions {
  readonly name: string;
  readonly connection?: ConnectionLayer.ConnectionLayerOptions;
  readonly initialNetworkStatus?: NetworkStatus;
  readonly initialCloudAccount?: { readonly accountId: string; readonly clerkToken?: string };
  readonly withDpopSigner?: boolean;
  readonly dpopThumbprint?: string;
  readonly hosts?: ReadonlyArray<HostRef>;
  /** Hosts initially pinned to connect over the Noise transport layer. */
  readonly noiseHosts?: ReadonlyArray<HostRef>;
  /** Seed persisted storage before the client boots (e.g. saved targets, credentials, caches). */
  readonly seedStorage?: (storage: InMemoryStorage) => void;
  /** Optional custom AtomRegistry options (e.g. `{ defaultIdleTTL: 60_000 }` for warm remounts). */
  readonly atomRegistryOptions?: Parameters<typeof AtomRegistry.make>[0];
  /** Optional custom Effect layer merged into the client runtime (e.g. Tracer, Logger). */
  readonly extraLayer?: Layer.Layer<never>;
}

export type StoryRuntimeServices =
  | EnvironmentRegistry.EnvironmentRegistry
  | ConnectionOnboarding.ConnectionOnboarding
  | RelayEnvironmentDiscovery.RelayEnvironmentDiscovery
  | RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization
  | ConnectionResolver.ConnectionResolver
  | ManagedRelay.ManagedRelayClient
  | ManagedRelay.ManagedRelayDpopSigner
  | HttpClient.HttpClient
  | Persistence.EnvironmentCacheStore
  | ConnectionProfileStore.ConnectionProfileStore
  | EnvironmentQueryStore
  | ConnectionWakeups.ConnectionWakeups
  | ShellSnapshotLoader.ShellSnapshotLoader
  | ThreadSnapshotLoader.ThreadSnapshotLoader
  | ThreadHistoryController.ThreadHistoryController
  | PullRequestDiffLoader.PullRequestDiffLoader
  | PullRequestRoutingPermissions
  | SecureRandom.SecureRandom;

export interface ClientStoryState {
  readonly hosts: Map<EnvironmentId, FakeHost>;
  readonly relay: FakeRelay;
  readonly platform: FakePlatform;
  readonly storage: InMemoryStorage;
  readonly dpopSigner: FakeDpopSigner;
  readonly atomRegistry: AtomRegistry.AtomRegistry;
  readonly fetchFn: typeof globalThis.fetch;
  readonly webSocketConstructor: Socket.WebSocketConstructor["Service"];
  readonly host: (ref: HostRef) => FakeHost;
  readonly registerHost: (ref: HostRef) => Effect.Effect<FakeHost>;
  readonly pinNoise: (
    ref: HostRef,
    options?: {
      readonly key?: Uint8Array;
      readonly scopes?: ReadonlyArray<AuthEnvironmentScope>;
      readonly auth?: AuthSessionState["auth"];
    },
  ) => void;
  readonly unpinNoise: (ref: HostRef) => void;
  readonly registry: () => EnvironmentRegistry.EnvironmentRegistry["Service"];
  readonly onboarding: () => ConnectionOnboarding.ConnectionOnboarding["Service"];
  readonly discovery: () => RelayEnvironmentDiscovery.RelayEnvironmentDiscovery["Service"];
  readonly auth: () => RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization["Service"];
  readonly resolver: () => ConnectionResolver.ConnectionResolver["Service"];
  readonly managedRelay: () => ManagedRelay.ManagedRelayClient["Service"];
  readonly runtimeContext: () => Context.Context<StoryRuntimeServices>;
  /** Build an Effect Layer providing the currently booted real runtime services (for `Atom.runtime`). */
  readonly runtimeLayer: () => Layer.Layer<StoryRuntimeServices>;
  /** Restart the client runtime cleanly against the exact same persisted `storage`. */
  readonly restart: (
    overrideConnection?: ConnectionLayer.ConnectionLayerOptions,
  ) => Effect.Effect<void, ClientStoryStepError>;
  /** Wait deterministically for an environment's supervisor state to match `predicate`. */
  readonly awaitState: (
    environmentId: EnvironmentId,
    predicate: (state: SupervisorConnectionState) => boolean,
    label?: string,
  ) => Effect.Effect<SupervisorConnectionState, ClientStoryStepError>;
  /** Read current connection state for an environment (or undefined if not registered). */
  readonly currentState: (
    environmentId: EnvironmentId,
  ) => Effect.Effect<SupervisorConnectionState | undefined>;
  /** Read current PreparedConnection from an environment's supervisor (or undefined). */
  readonly currentPrepared: (
    environmentId: EnvironmentId,
  ) => Effect.Effect<PreparedConnection | undefined>;
  /** Read current ServerConfig from an active session (or undefined). */
  readonly currentServerConfig: (
    environmentId: EnvironmentId,
  ) => Effect.Effect<ServerConfig | undefined>;
}

export interface StoryStep {
  readonly label: string;
  readonly run: (state: ClientStoryState) => Effect.Effect<void, ClientStoryStepError, Scope.Scope>;
}

export type Steps = ReadonlyArray<StoryStep | false | null | undefined>;

export interface StoryRunner {
  (...steps: Steps): Effect.Effect<void, ClientStoryStepError>;
}

const normalizeOrigin = (url: string): string => {
  const parsed = new URL(url);
  if (parsed.protocol === "ws:") parsed.protocol = "http:";
  if (parsed.protocol === "wss:") parsed.protocol = "https:";
  return parsed.origin;
};

const formatFailure = (
  storyName: string,
  completed: ReadonlyArray<string>,
  failedStep: string,
  state: ClientStoryState,
  cause: unknown,
): ClientStoryStepError => {
  const hostSummary = Array.from(state.hosts.values())
    .map(
      (h) =>
        `  - ${h.environmentId} (${h.httpBaseUrl}): http=${h.httpRequests.length}, sockets=${h.sockets.length}, activity=${h.activityReports.length}`,
    )
    .join("\n");
  const trace = completed.map((s, idx) => `  ${idx + 1}. ✓ ${s}`).join("\n");
  const detail = cause instanceof Error ? cause.message : String(cause);
  return new ClientStoryStepError({
    message:
      `[ClientStory:${storyName}] failed at step "${failedStep}": ${detail}\n` +
      `Completed steps:\n${trace || "  (none)"}\n` +
      `Hosts:\n${hostSummary || "  (none)"}\n` +
      `Relay: lists=${state.relay.listCalls.length}, statuses=${state.relay.statusCalls.length}, connects=${state.relay.connectCalls.length}`,
    cause,
  });
};

const runStory = Effect.fn("ClientStory.run")(function* (
  options: ClientStoryOptions,
  steps: Steps,
) {
  const outerScope = yield* Effect.scope;
  const storage = makeInMemoryStorage();
  options.seedStorage?.(storage);

  const platform = yield* makeFakePlatform({
    ...(options.initialNetworkStatus === undefined
      ? {}
      : { initialNetworkStatus: options.initialNetworkStatus }),
    ...(options.initialCloudAccount === undefined
      ? {}
      : { initialCloudAccount: options.initialCloudAccount }),
    storage,
  });

  const relay = yield* makeFakeRelay(TEST_RELAY_URL);
  const dpopSigner = makeFakeDpopSigner(options.dpopThumbprint ?? "thumbprint-1");

  const hosts = new Map<EnvironmentId, FakeHost>();
  const hostByOrigin = new Map<string, FakeHost>();
  const noisePins = new Map<
    EnvironmentId,
    {
      readonly key: Uint8Array;
      readonly scopes?: ReadonlyArray<AuthEnvironmentScope>;
      readonly auth?: AuthSessionState["auth"];
    }
  >();

  const pinNoise: ClientStoryState["pinNoise"] = (ref, pinOptions) => {
    noisePins.set(ref.environmentId, {
      key: pinOptions?.key ?? new Uint8Array(32).fill(7),
      ...(pinOptions?.scopes === undefined ? {} : { scopes: pinOptions.scopes }),
      ...(pinOptions?.auth === undefined ? {} : { auth: pinOptions.auth }),
    });
  };
  const unpinNoise: ClientStoryState["unpinNoise"] = (ref) => {
    noisePins.delete(ref.environmentId);
  };

  for (const ref of options.noiseHosts ?? []) {
    pinNoise(ref);
  }

  const registerHost = Effect.fn("ClientStory.registerHost")(function* (ref: HostRef) {
    const existing = hosts.get(ref.environmentId);
    if (existing !== undefined) return existing;
    const created = yield* makeFakeHost(ref.options).pipe(Scope.provide(outerScope));
    hosts.set(ref.environmentId, created);
    for (const origin of created.origins) {
      hostByOrigin.set(origin, created);
    }
    return created;
  });

  for (const ref of options.hosts ?? []) {
    yield* registerHost(ref);
  }

  const fetchFn: typeof globalThis.fetch = (input, init) => {
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(rawUrl);
    if (url.origin === relay.origin) {
      return relay.handleFetch(url, init ?? {});
    }
    const host = hostByOrigin.get(url.origin);
    if (host !== undefined) {
      return host.handleFetch(url, init ?? {});
    }
    // Check if an origin was added dynamically via `host.endpointBehavior(origin)`
    for (const candidate of hosts.values()) {
      if (candidate.origins.has(url.origin)) {
        hostByOrigin.set(url.origin, candidate);
        return candidate.handleFetch(url, init ?? {});
      }
    }
    return Promise.reject(
      new Error(`ClientStory: no FakeHost or FakeRelay registered for ${rawUrl}`),
    );
  };

  const webSocketConstructor: Socket.WebSocketConstructor["Service"] = (url, wsOptions) => {
    const origin = normalizeOrigin(url);
    let host = hostByOrigin.get(origin);
    if (host === undefined) {
      for (const candidate of hosts.values()) {
        if (candidate.origins.has(origin)) {
          host = candidate;
          hostByOrigin.set(origin, candidate);
          break;
        }
      }
    }
    if (host === undefined) {
      throw new Error(`ClientStory: no FakeHost registered for WebSocket ${url}`);
    }
    const headers =
      wsOptions !== undefined &&
      typeof wsOptions === "object" &&
      "headers" in wsOptions &&
      wsOptions.headers !== undefined
        ? (wsOptions.headers as Readonly<Record<string, string>>)
        : undefined;
    return host.openSocket(url, headers) as unknown as globalThis.WebSocket;
  };

  const atomRegistry = AtomRegistry.make(options.atomRegistryOptions);
  yield* Effect.addFinalizer(() => Effect.sync(() => atomRegistry.dispose()));

  let runtimeScope: Scope.Closeable | undefined;
  let builtContext: Context.Context<StoryRuntimeServices> | undefined;

  const bootRuntime = Effect.fn("ClientStory.bootRuntime")(function* (
    connectionOptions: ConnectionLayer.ConnectionLayerOptions = options.connection ?? {},
  ) {
    if (runtimeScope !== undefined) {
      yield* Scope.close(runtimeScope, Exit.void);
      runtimeScope = undefined;
      builtContext = undefined;
    }
    const nextScope = yield* Scope.make();
    const layerHttp = RpcHttp.layerRemoteHttpClient(fetchFn);
    const layerFetch = Layer.succeed(FetchHttpClient.Fetch, fetchFn);
    const layerWs = Layer.succeed(Socket.WebSocketConstructor, webSocketConstructor);
    const layerNoise = Layer.succeed(
      ClientCapabilities.NoiseConnections,
      ClientCapabilities.NoiseConnections.of({
        readPin: (environmentId) => Effect.sync(() => noisePins.get(environmentId)?.key ?? null),
        open: Effect.fn("ClientStory.NoiseConnections.open")(function* (environmentId) {
          const entry = noisePins.get(environmentId);
          const host = hosts.get(environmentId);
          if (entry === undefined || host === undefined) {
            return yield* new ConnectionTransientError({
              reason: "endpoint-unavailable",
              detail: `No Noise host registered for '${environmentId}'`,
              via: "relay",
              hop: "tunnel",
            });
          }
          const socket = yield* Socket.makeWebSocket(host.wsBaseUrl).pipe(
            Effect.provideService(Socket.WebSocketConstructor, webSocketConstructor),
          );
          const scopes = entry.scopes ?? AuthStandardClientScopes;
          return {
            socket,
            authSessionState: {
              authenticated: true,
              auth: entry.auth ?? host.serverConfig.auth,
              ...authScopeResponse(scopes),
            },
          };
        }),
      }),
    );
    const layerRelayClient = relay.layerClient.pipe(
      Layer.provide(Layer.mergeAll(layerHttp, dpopSigner.layer)),
    );
    const includeDpopSigner = options.withDpopSigner !== false;
    const baseDeps = Layer.mergeAll(
      platform.makeLayer(),
      layerHttp,
      layerFetch,
      layerWs,
      layerNoise,
      ...(includeDpopSigner ? [dpopSigner.layer] : []),
      layerRelayClient,
      layerDeterministicRandom,
      ...(options.extraLayer === undefined ? [] : [options.extraLayer]),
    );
    const fullLayer = Layer.mergeAll(
      ShellSnapshotLoader.layer,
      BoundedThreadSnapshotHttp.layer,
      ThreadHistoryController.layer,
      PullRequestDiffLoader.layer,
      SecureRandom.layerWebCrypto,
    ).pipe(
      Layer.provideMerge(
        ConnectionLayer.layerWithOptions(connectionOptions).pipe(Layer.provideMerge(baseDeps)),
      ),
    );
    const ctx = yield* Layer.buildWithScope(fullLayer, nextScope).pipe(
      Effect.mapError(
        (cause) =>
          new ClientStoryStepError({
            message: `Failed to boot client runtime: ${String(cause)}`,
            cause,
          }),
      ),
    );
    runtimeScope = nextScope;
    builtContext = ctx as unknown as Context.Context<StoryRuntimeServices>;
    // Yield so forked startup fibers (registry.start, platformSource, discovery) register cleanly.
    yield* Effect.yieldNow;
    yield* Effect.yieldNow;
  });

  yield* Scope.addFinalizer(
    outerScope,
    Effect.suspend(() =>
      runtimeScope === undefined ? Effect.void : Scope.close(runtimeScope, Exit.void),
    ),
  );

  yield* bootRuntime();

  const requireContext = (): Context.Context<StoryRuntimeServices> => {
    if (builtContext === undefined) {
      throw new Error("ClientStory runtime is not booted");
    }
    return builtContext;
  };

  const getRegistry = () => Context.get(requireContext(), EnvironmentRegistry.EnvironmentRegistry);

  const currentState = Effect.fn("ClientStory.currentState")(function* (
    environmentId: EnvironmentId,
  ) {
    return yield* getRegistry()
      .state(environmentId)
      .pipe(
        Effect.catchTags({
          EnvironmentNotRegisteredError: () => Effect.undefined,
        }),
      );
  });

  const awaitState = Effect.fn("ClientStory.awaitState")(function* (
    environmentId: EnvironmentId,
    predicate: (state: SupervisorConnectionState) => boolean,
    label?: string,
  ) {
    // Wait until the environment is registered in `entries` first if needed.
    const registry = getRegistry();
    const initialEntries = yield* SubscriptionRef.get(registry.entries);
    if (!initialEntries.has(environmentId)) {
      yield* SubscriptionRef.changes(registry.entries).pipe(
        Stream.filter((entries) => entries.has(environmentId)),
        Stream.runHead,
      );
    }
    const existing = yield* currentState(environmentId);
    if (existing !== undefined && predicate(existing)) return existing;
    const matched = yield* registry.stateChanges(environmentId).pipe(
      Stream.filter(predicate),
      Stream.runHead,
      Effect.mapError(
        (cause) =>
          new ClientStoryStepError({
            message: `Failed awaiting state for '${environmentId}': ${String(cause)}`,
            cause,
          }),
      ),
    );
    if (Option.isNone(matched)) {
      return yield* new ClientStoryStepError({
        message: `Stream closed before environment '${environmentId}' matched state${label ? ` (${label})` : ""}`,
      });
    }
    return matched.value;
  });

  const currentPrepared = Effect.fn("ClientStory.currentPrepared")(function* (
    environmentId: EnvironmentId,
  ) {
    const registry = getRegistry();
    return yield* registry
      .run(
        environmentId,
        Effect.gen(function* () {
          const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
          return Option.getOrUndefined(yield* SubscriptionRef.get(supervisor.prepared));
        }),
      )
      .pipe(Effect.catch(() => Effect.undefined));
  });

  const currentServerConfig = Effect.fn("ClientStory.currentServerConfig")(function* (
    environmentId: EnvironmentId,
  ) {
    const registry = getRegistry();
    return yield* registry
      .run(
        environmentId,
        Effect.gen(function* () {
          const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
          const sessionOpt = yield* SubscriptionRef.get(supervisor.session);
          if (Option.isNone(sessionOpt)) return undefined;
          return yield* sessionOpt.value.initialConfig;
        }),
      )
      .pipe(Effect.catch(() => Effect.undefined));
  });

  const state: ClientStoryState = {
    hosts,
    relay,
    platform,
    storage,
    dpopSigner,
    atomRegistry,
    fetchFn,
    webSocketConstructor,
    host: (ref) => {
      const found = hosts.get(ref.environmentId);
      if (found === undefined) {
        throw new Error(
          `Host '${ref.environmentId}' was not registered in story '${options.name}'. Pass it in Story.make({ hosts: [...] }) or register via Story.Host.add.`,
        );
      }
      return found;
    },
    registerHost,
    pinNoise,
    unpinNoise,
    registry: getRegistry,
    onboarding: () => Context.get(requireContext(), ConnectionOnboarding.ConnectionOnboarding),
    discovery: () =>
      Context.get(requireContext(), RelayEnvironmentDiscovery.RelayEnvironmentDiscovery),
    auth: () =>
      Context.get(requireContext(), RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization),
    resolver: () => Context.get(requireContext(), ConnectionResolver.ConnectionResolver),
    managedRelay: () => Context.get(requireContext(), ManagedRelay.ManagedRelayClient),
    runtimeContext: requireContext,
    runtimeLayer: () => Layer.succeedContext(requireContext()),
    restart: bootRuntime,
    awaitState,
    currentState,
    currentPrepared,
    currentServerConfig,
  };

  const completed: Array<string> = [];
  for (const step of steps) {
    if (!step) continue;
    const exit = yield* Effect.exit(
      step.run(state).pipe(
        Effect.provide(requireContext()),
        Effect.onInterrupt(() =>
          Effect.gen(function* () {
            const envStates: Array<string> = [];
            for (const envId of state.hosts.keys()) {
              const s = yield* currentState(envId);
              envStates.push(
                `  - ${envId}: phase=${s?.phase ?? "unregistered"} gen=${s?.generation ?? 0} stage=${s?.stage ?? "none"} fail=${s?.lastFailure ? `${s.lastFailure._tag}(${s.lastFailure.reason}:${s.lastFailure.message})` : "none"}`,
              );
            }
            yield* Effect.logError(
              `[ClientStory:${options.name}] interrupted at step "${step.label}" (after ${completed.length} steps)\n${envStates.join("\n")}`,
            ).pipe(Effect.provide(Logger.layer([Logger.consolePretty()])));
          }),
        ),
      ),
    );
    if (Exit.isFailure(exit)) {
      const squashed = exit.cause.reasons[0];
      const err =
        squashed?._tag === "Fail"
          ? squashed.error
          : squashed?._tag === "Die"
            ? squashed.defect
            : exit.cause;
      return yield* formatFailure(options.name, completed, step.label, state, err);
    }
    completed.push(step.label);
  }
});

export const make = (options: ClientStoryOptions): StoryRunner => {
  return (...steps: Steps) => Effect.scoped(runStory(options, steps));
};

export const advance = (duration: Duration.Input): StoryStep => ({
  label: `advance clock by ${String(duration)}`,
  run: () =>
    TestClock.adjust(duration).pipe(
      Effect.andThen(Effect.yieldNow),
      Effect.andThen(Effect.yieldNow),
    ),
});

export const settle = (turns = 6): StoryStep => ({
  label: "settle fibers",
  run: () =>
    Effect.gen(function* () {
      for (let i = 0; i < turns; i += 1) {
        yield* Effect.yieldNow;
      }
    }),
});

export const atomRegistry = (options?: Parameters<typeof AtomRegistry.make>[0]) =>
  Effect.acquireRelease(
    Effect.sync(() => AtomRegistry.make(options)),
    (registry) => Effect.sync(() => registry.dispose()),
  );

export const awaitAtom = <A>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<A>,
  predicate: (value: A) => boolean,
): Effect.Effect<A> =>
  Effect.suspend(() => {
    const current = registry.get(atom);
    if (predicate(current)) return Effect.succeed(current);
    return AtomRegistry.toStream(registry, atom).pipe(
      Stream.filter(predicate),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
  });

export const awaitAtomSettled = <A, E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
): Effect.Effect<AsyncResult.AsyncResult<A, E>> =>
  awaitAtom(registry, atom, (result) => !AsyncResult.isInitial(result) && !result.waiting);

export const awaitAtomSuccess = <A, E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
  predicate?: (value: A) => boolean,
): Effect.Effect<A> =>
  awaitAtom(
    registry,
    atom,
    (result) =>
      AsyncResult.isSuccess(result) &&
      !result.waiting &&
      (predicate === undefined || predicate(result.value)),
  ).pipe(Effect.map((result) => AsyncResult.getOrThrow(result)));

export const awaitRef = <A>(
  ref: SubscriptionRef.SubscriptionRef<A>,
  predicate: (value: A) => boolean,
): Effect.Effect<A> =>
  Effect.gen(function* () {
    const current = yield* SubscriptionRef.get(ref);
    if (predicate(current)) return current;
    return Option.getOrThrow(
      yield* SubscriptionRef.changes(ref).pipe(Stream.filter(predicate), Stream.runHead),
    );
  });

export const createStoryStore = <T>(create: () => T) => {
  const map = new WeakMap<ClientStoryState, T>();
  return {
    get(state: ClientStoryState): T {
      let existing = map.get(state);
      if (existing === undefined) {
        existing = create();
        map.set(state, existing);
      }
      return existing;
    },
    peek(state: ClientStoryState): T | undefined {
      return map.get(state);
    },
  };
};

export const createHostStore = <T>(label: string, create: () => Effect.Effect<T>) => {
  const byStory = new WeakMap<ClientStoryState, Map<EnvironmentId, T>>();
  const mapFor = (state: ClientStoryState) => {
    let map = byStory.get(state);
    if (map === undefined) {
      map = new Map();
      byStory.set(state, map);
    }
    return map;
  };
  return {
    getOrCreate: (state: ClientStoryState, ref: HostRef): Effect.Effect<T> =>
      Effect.gen(function* () {
        const map = mapFor(state);
        let existing = map.get(ref.environmentId);
        if (existing === undefined) {
          existing = yield* create();
          map.set(ref.environmentId, existing);
        }
        return existing;
      }),
    require(state: ClientStoryState, ref: HostRef): T {
      const existing = mapFor(state).get(ref.environmentId);
      if (existing === undefined) {
        throw new Error(`${label} was not initialized for '${ref.environmentId}'`);
      }
      return existing;
    },
  };
};

export const makeAtomRuntime = <R = never>(
  state: ClientStoryState,
  extraLayer?: Layer.Layer<R>,
): Effect.Effect<Atom.AtomRuntime<StoryRuntimeServices | R, never>> =>
  Effect.gen(function* () {
    const clock = yield* Clock.Clock;
    const scheduler = yield* Scheduler.Scheduler;
    const base = Layer.mergeAll(
      state.runtimeLayer(),
      Layer.succeed(Clock.Clock, clock),
      Layer.succeed(Scheduler.Scheduler, scheduler),
    );
    return Atom.runtime(
      extraLayer === undefined ? base : Layer.mergeAll(base, extraLayer),
    ) as Atom.AtomRuntime<StoryRuntimeServices | R, never>;
  });

export const dropSocketsSafe = Effect.fn("ClientStory.dropSocketsSafe")(function* (
  host: FakeHost,
  options?: { readonly origin?: string; readonly code?: number; readonly reason?: string },
) {
  const latest = host.sockets.at(-1);
  if (latest !== undefined) {
    while (latest.readyState === FakeWebSocket.CONNECTING) {
      yield* Effect.yieldNow;
    }
  }
  host.dropSockets(options);
});

export const reconnectHost = Effect.fn("ClientStory.reconnectHost")(function* (
  state: ClientStoryState,
  ref: HostRef,
  options?: { readonly minGeneration?: number; readonly code?: number },
) {
  const host = state.host(ref);
  const current = yield* state.currentState(ref.environmentId);
  const targetGen = options?.minGeneration ?? (current?.generation ?? 0) + 1;
  yield* dropSocketsSafe(host, { code: options?.code ?? 1012 });
  yield* state.awaitState(ref.environmentId, (s) => s.phase === "backoff", "backoff");
  yield* state.registry().retryNow(ref.environmentId);
  yield* state.awaitState(
    ref.environmentId,
    (s) => s.phase === "connected" && s.generation >= targetGen,
    `connected gen >= ${targetGen}`,
  );
});

export interface RecordedRpcSubscription<Item = unknown> {
  readonly socket: FakeWebSocket;
  readonly request: FakeRpcRequestFrame;
  readonly input: Record<string, unknown>;
  readonly interrupted: Deferred.Deferred<void>;
  readonly closed: Deferred.Deferred<void>;
  readonly send: (...items: ReadonlyArray<Item>) => void;
  readonly die: (message: string) => void;
  readonly endClean: () => void;
}

export interface RpcStreamRecorder<Item = unknown> {
  readonly queue: Queue.Queue<RecordedRpcSubscription<Item>>;
  readonly all: Array<RecordedRpcSubscription<Item>>;
  readonly activeCount: () => number;
  readonly take: () => Effect.Effect<RecordedRpcSubscription<Item>>;
}

export const recordRpcStream = <Item = unknown>(
  host: FakeHost,
  method: string,
  options?: {
    readonly encode?: (item: Item) => unknown;
    readonly onSub?: (sub: RecordedRpcSubscription<Item>, index: number) => void;
  },
): Effect.Effect<RpcStreamRecorder<Item>> =>
  Effect.gen(function* () {
    const queue = yield* Queue.unbounded<RecordedRpcSubscription<Item>>();
    const all: Array<RecordedRpcSubscription<Item>> = [];
    let active = 0;
    const encode = options?.encode ?? ((item: Item) => item);

    host.setRpcHandler(method, ({ socket, request, interrupted }) =>
      Effect.gen(function* () {
        const closed = yield* Deferred.make<void>();
        const sub: RecordedRpcSubscription<Item> = {
          socket,
          request,
          input: (request.payload ?? {}) as Record<string, unknown>,
          interrupted,
          closed,
          send: (...items) => {
            socket.sendChunk(
              request.id,
              items.map((item) => encode(item)),
            );
          },
          die: (message) => socket.sendExitDie(request.id, new Error(message)),
          endClean: () => socket.sendExitSuccess(request.id, null),
        };
        active += 1;
        const index = all.length;
        all.push(sub);
        yield* Queue.offer(queue, sub);
        options?.onSub?.(sub, index);
        yield* Deferred.await(interrupted).pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              active -= 1;
              yield* Deferred.succeed(closed, undefined);
            }),
          ),
        );
      }),
    );

    return {
      queue,
      all,
      activeCount: () => active,
      take: () => Queue.take(queue),
    };
  });

export const useFakePollingTimers = (): Effect.Effect<void, never, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.sync(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })),
    () => Effect.sync(() => vi.useRealTimers()),
  ).pipe(Effect.asVoid);
