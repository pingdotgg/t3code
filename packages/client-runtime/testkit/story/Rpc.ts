import {
  ClientActivityReportInput,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ServerConfig,
  ServerConfigStreamEvent,
  WS_METHODS,
  compactProviderModelCapabilities,
  encodeSparseServerSettings,
  type ServerConfig as ServerConfigType,
  type ServerConfigStreamEvent as ServerConfigStreamEventType,
} from "@t3tools/contracts";
import { splitSocketFrame } from "@t3tools/shared/socketFrameParts";
import { expect } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import {
  BearerConnectionTarget,
  ConnectionBlockedError,
  ConnectionTransientError,
  PrimaryConnectionTarget,
  type ConnectionAttemptError,
  type PreparedConnection,
} from "../../src/connection/model.ts";
import * as EnvironmentRegistry from "../../src/connection/registry.ts";
import * as EnvironmentSupervisor from "../../src/connection/supervisor.ts";
import { makeBackgroundActivity } from "../../src/rpc/backgroundActivity.ts";
import * as RpcSession from "../../src/rpc/session.ts";
import { makeEnvironmentServerConfigState } from "../../src/state/server.ts";
import {
  FakeWebSocket,
  type FakeHost,
  type FakeHostOptions,
  type FakeRpcRequestFrame,
} from "../FakeHost.ts";
import { Host, doStep, expectStep } from "./Actors.ts";
import {
  awaitRef,
  createStoryStore,
  recordRpcStream,
  type ClientStoryState,
  type HostRef,
  type RpcStreamRecorder,
  type StoryStep,
} from "./Runner.ts";

const encodeServerConfig = Schema.encodeSync(ServerConfig);
const encodeServerConfigStreamEvent = Schema.encodeSync(ServerConfigStreamEvent);
const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const encodeDefect = Schema.encodeSync(Schema.Defect());
const decodeActivityReport = Schema.decodeUnknownSync(
  Schema.toCodecJson(ClientActivityReportInput),
);

const snapshot = (config: ServerConfigType) => ({
  version: 1 as const,
  type: "snapshot" as const,
  config: encodeServerConfig(config),
});

const compactSnapshot = (
  baseConfig: ServerConfigType,
  options: {
    readonly providers: ServerConfigType["providers"];
    readonly settings?: ServerConfigType["settings"];
  },
) => {
  const { settings: _omitted, ...base } = baseConfig;
  const compacted = compactProviderModelCapabilities(options.providers);
  return encodeServerConfigStreamEvent({
    version: 1,
    type: "compactSnapshot",
    config: {
      ...base,
      keybindingsOverridesOnly: true,
      providers: compacted.providers,
      ...(compacted.modelCapabilityProfiles === undefined
        ? {}
        : { modelCapabilityProfiles: compacted.modelCapabilityProfiles }),
      sparseSettings: encodeSparseServerSettings(options.settings ?? DEFAULT_SERVER_SETTINGS),
    },
  });
};

const authErrorExit = (message: string) => [
  {
    _tag: "Fail" as const,
    error: {
      _tag: "EnvironmentAuthorizationError" as const,
      message,
      requiredScope: "orchestration:read" as const,
    },
  },
];

const awaitSocketRequest = Effect.fn("RpcStory.awaitSocketRequest")(function* (
  socket: FakeWebSocket,
  index: number,
) {
  for (;;) {
    const req = socket.sentRequests()[index];
    if (req !== undefined) return req;
    yield* Queue.take(socket.sentChanges);
  }
});

type ActivityDeliveryMode =
  | "normal"
  | "delay-bg-2s"
  | "slow-500ms"
  | "fail-once"
  | "fail-always"
  | "hang-once";

export interface ActivityDeliveryRecord {
  readonly envId: EnvironmentId;
  readonly report: ClientActivityReportInput;
  readonly visible: boolean;
  readonly atMs: number;
}

type SubscribeServerConfigOptions = Parameters<RpcSession.RpcSession["subscribeServerConfig"]>[0];
type ServerConfigStreamError = Stream.Error<
  ReturnType<RpcSession.RpcSession["subscribeServerConfig"]>
>;
type DurableConfigRef = Effect.Success<ReturnType<typeof makeEnvironmentServerConfigState>>;
type ProbeError = Effect.Error<RpcSession.RpcSession["probe"]>;

type RawStreamRequest =
  | {
      readonly method: typeof WS_METHODS.subscribeServerConfig;
      readonly input?: Parameters<
        RpcSession.RpcSession["client"][typeof WS_METHODS.subscribeServerConfig]
      >[0];
    }
  | {
      readonly method: typeof WS_METHODS.terminalAttach;
      readonly input: Parameters<
        RpcSession.RpcSession["client"][typeof WS_METHODS.terminalAttach]
      >[0];
    }
  | {
      readonly method: typeof WS_METHODS.terminalObserve;
      readonly input: Parameters<
        RpcSession.RpcSession["client"][typeof WS_METHODS.terminalObserve]
      >[0];
    };

type ConfigFrameAction =
  | { readonly chunks: ReadonlyArray<ServerConfigStreamEventType> }
  | {
      readonly rawChunks:
        | ReadonlyArray<unknown>
        | ((config: ServerConfigType) => ReadonlyArray<unknown>);
    }
  | { readonly exit: "success" | "interrupt" }
  | { readonly authError: string }
  | { readonly defect: string };

interface ActiveStreamHandle {
  readonly socket: FakeWebSocket;
  readonly requestId: string | number;
  readonly received: Queue.Queue<unknown>;
  readonly firstConsumed: Deferred.Deferred<void>;
  readonly fiber: Fiber.Fiber<boolean, never>;
}

interface RpcBoxContext {
  splitPartCount: number;
  extraSleepDelayMs: number;
  directScope?: Scope.Closeable | undefined;
  directSession?: RpcSession.RpcSession | undefined;
  directSocket?: FakeWebSocket | undefined;
  directClosedFiber?: Fiber.Fiber<ConnectionAttemptError, never> | undefined;
  probeFiber?: Fiber.Fiber<void, ProbeError> | undefined;
  configRecorder?: RpcStreamRecorder<unknown> | undefined;
  configCollectFiber?:
    | Fiber.Fiber<ReadonlyArray<ServerConfigStreamEventType>, ServerConfigStreamError>
    | undefined;
  durableConfigState?: DurableConfigRef | undefined;
  readonly streams: Map<string, ActiveStreamHandle>;
}

interface ActivityStoryContext {
  activity?: ReturnType<typeof makeBackgroundActivity> | undefined;
  reporterScope?: Scope.Closeable | undefined;
  clientIdCalls: number;
  deliveryNotify?: Queue.Queue<void> | undefined;
  readonly installedHosts: Set<EnvironmentId>;
  readonly vcsReleases: Map<string, Effect.Effect<void>>;
  readonly deliveryModes: Map<EnvironmentId, ActivityDeliveryMode>;
  readonly deliveries: Array<ActivityDeliveryRecord>;
  readonly marks: Map<
    EnvironmentId,
    { readonly count: number; readonly lastAtMs: number | undefined }
  >;
  totalMark: number;
}

const storyStore = createStoryStore(
  (): {
    readonly boxes: Map<EnvironmentId, RpcBoxContext>;
    readonly activity: ActivityStoryContext;
  } => ({
    boxes: new Map(),
    activity: {
      clientIdCalls: 0,
      installedHosts: new Set(),
      vcsReleases: new Map(),
      deliveryModes: new Map(),
      deliveries: [],
      marks: new Map(),
      totalMark: 0,
    },
  }),
);

const getBox = (state: ClientStoryState, box: HostRef): RpcBoxContext => {
  const { boxes } = storyStore.get(state);
  let ctx = boxes.get(box.environmentId);
  if (ctx === undefined) {
    ctx = { splitPartCount: 0, extraSleepDelayMs: 0, streams: new Map() };
    boxes.set(box.environmentId, ctx);
  }
  return ctx;
};

const resolveEnvId = (target: HostRef | string): EnvironmentId =>
  typeof target === "string" ? EnvironmentId.make(target) : target.environmentId;

const resolveSocket = (state: ClientStoryState, box: HostRef): FakeWebSocket => {
  const socket = getBox(state, box).directSocket ?? state.host(box).sockets.at(-1);
  if (socket === undefined) throw new Error(`No socket open on '${box.environmentId}'`);
  return socket;
};

const resolveSession = Effect.fn("RpcStory.resolveSession")(function* (
  state: ClientStoryState,
  box: HostRef,
) {
  const ctx = getBox(state, box);
  if (ctx.directSession !== undefined) return ctx.directSession;
  return yield* state.registry().run(
    box.environmentId,
    Effect.gen(function* () {
      const sup = yield* EnvironmentSupervisor.EnvironmentSupervisor;
      return Option.getOrThrow(yield* SubscriptionRef.get(sup.session));
    }),
  );
});

const closeDirectSession = Effect.fn("RpcStory.closeDirectSession")(function* (ctx: RpcBoxContext) {
  if (ctx.directScope !== undefined) {
    const scope = ctx.directScope;
    ctx.directScope = undefined;
    ctx.directSession = undefined;
    ctx.directClosedFiber = undefined;
    ctx.probeFiber = undefined;
    ctx.streams.clear();
    yield* Scope.close(scope, Exit.void);
  }
});

const closeActivityReporter = Effect.fn("RpcStory.closeActivityReporter")(function* (
  actCtx: ActivityStoryContext,
  expectedScope?: Scope.Closeable,
) {
  const scope = actCtx.reporterScope;
  if (scope !== undefined && (expectedScope === undefined || scope === expectedScope)) {
    actCtx.reporterScope = undefined;
    yield* Scope.close(scope, Exit.void);
  }
});

const requireStream = (state: ClientStoryState, box: HostRef, name: string): ActiveStreamHandle => {
  const handle = getBox(state, box).streams.get(name);
  if (handle === undefined) throw new Error(`No active stream '${name}' on '${box.environmentId}'`);
  return handle;
};

const requireActivity = (state: ClientStoryState) => {
  const act = storyStore.get(state).activity.activity;
  if (act === undefined) throw new Error("Background activity reporter has not been mounted yet");
  return act;
};

const activityEntriesFor = (actCtx: ActivityStoryContext, box?: HostRef) =>
  box === undefined
    ? actCtx.deliveries
    : actCtx.deliveries.filter((d) => d.envId === box.environmentId);

const installActivityHandler = Effect.fn("RpcStory.installActivityHandler")(function* (
  state: ClientStoryState,
  host: FakeHost,
) {
  const actCtx = storyStore.get(state).activity;
  if (actCtx.deliveryNotify === undefined) {
    actCtx.deliveryNotify = yield* Queue.unbounded<void>();
  }
  if (actCtx.installedHosts.has(host.environmentId)) return;
  actCtx.installedHosts.add(host.environmentId);
  const envId = host.environmentId;
  const notify = actCtx.deliveryNotify;

  const record = (report: ClientActivityReportInput) =>
    Clock.currentTimeMillis.pipe(
      Effect.andThen((atMs) => {
        host.activityReports.push(report);
        actCtx.deliveries.push({ envId, report, visible: report.visible, atMs });
        return Queue.offer(notify, undefined);
      }),
    );

  host.setRpcHandler(WS_METHODS.serverReportClientActivity, ({ socket, request, interrupted }) =>
    Effect.gen(function* () {
      const report = decodeActivityReport(request.payload);
      const mode = actCtx.deliveryModes.get(envId) ?? "normal";
      if (mode === "delay-bg-2s" && !report.visible) {
        yield* Effect.sleep("2 seconds");
      } else if (mode === "slow-500ms") {
        yield* Effect.sleep("500 millis");
      } else if (mode === "fail-once" || mode === "fail-always") {
        if (mode === "fail-once") actCtx.deliveryModes.set(envId, "normal");
        yield* record(report);
        socket.sendExitFailure(
          request.id,
          authErrorExit(mode === "fail-once" ? "transient" : "offline"),
        );
        return;
      } else if (mode === "hang-once") {
        actCtx.deliveryModes.set(envId, "normal");
        yield* record(report);
        return yield* Deferred.await(interrupted);
      }
      yield* record(report);
      socket.sendExitSuccess(request.id, null);
    }),
  );
});

const runClientStream = <A, E>(
  stream: Stream.Stream<A, E>,
  sink: {
    readonly received: Queue.Queue<unknown>;
    readonly firstConsumed: Deferred.Deferred<void>;
    readonly stallOnFirst: boolean;
  },
): Effect.Effect<boolean> =>
  stream.pipe(
    Stream.runForEach((ev) =>
      sink.stallOnFirst
        ? Deferred.succeed(sink.firstConsumed, undefined).pipe(Effect.andThen(Effect.never))
        : Queue.offer(sink.received, ev).pipe(Effect.asVoid),
    ),
    Effect.exit,
    Effect.map(Exit.isFailure),
  );

const assertConnError = (
  err: ConnectionAttemptError,
  expected: {
    readonly tag?: "ConnectionTransientError" | "ConnectionBlockedError";
    readonly reason?: string;
    readonly hop?: string;
  },
) => {
  if (expected.tag === "ConnectionTransientError") {
    expect(err).toBeInstanceOf(ConnectionTransientError);
  } else if (expected.tag === "ConnectionBlockedError") {
    expect(err).toBeInstanceOf(ConnectionBlockedError);
  }
  if (expected.reason !== undefined) expect(err.reason).toBe(expected.reason);
  if (expected.hop !== undefined) expect(err.hop).toBe(expected.hop);
};

export const Rpc = {
  snapshot,
  compactSnapshot,
  encodeConfig: encodeServerConfig,

  box(id: string, extra?: Partial<Omit<FakeHostOptions, "environmentId">>): HostRef {
    return Host.define(id, { label: id, httpBaseUrl: `https://${id}.example.test`, ...extra });
  },

  openDirect(
    box: HostRef,
    options: {
      readonly sessionOptions?: RpcSession.RpcSessionOptions;
      readonly target?: "bearer" | "primary";
      readonly throttledClock?: boolean;
      readonly awaitReady?: boolean;
    } = {},
  ): StoryStep {
    return doStep(`open direct RPC session to ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const host = state.host(box);
        const ctx = getBox(state, box);
        yield* closeDirectSession(ctx);

        const scope = yield* Scope.make();
        ctx.directScope = scope;
        yield* Effect.addFinalizer(() =>
          Effect.suspend(() => (ctx.directScope === scope ? closeDirectSession(ctx) : Effect.void)),
        );

        const wsLayer = Layer.succeed(Socket.WebSocketConstructor, state.webSocketConstructor);
        const factory = yield* RpcSession.RpcSessionFactory.pipe(
          Effect.provide(
            RpcSession.layer(options.sessionOptions ?? {}).pipe(Layer.provide(wsLayer)),
          ),
          Scope.provide(scope),
        );

        const prepared: PreparedConnection = {
          environmentId: host.environmentId,
          label: host.descriptor.label,
          target:
            options.target === "primary"
              ? new PrimaryConnectionTarget({
                  environmentId: host.environmentId,
                  label: host.descriptor.label,
                  httpBaseUrl: host.httpBaseUrl,
                  wsBaseUrl: host.wsBaseUrl,
                })
              : new BearerConnectionTarget({
                  environmentId: host.environmentId,
                  label: host.descriptor.label,
                  connectionId: `conn-${host.environmentId}`,
                }),
          descriptor: host.descriptor,
          httpBaseUrl: host.httpBaseUrl,
          socketUrl: `${host.wsBaseUrl}/ws`,
          httpAuthorization: null,
        };

        let connectEffect = factory.connect(prepared).pipe(Scope.provide(scope));
        if (options.throttledClock === true) {
          ctx.extraSleepDelayMs = 0;
          const baseClock = yield* Clock.Clock;
          connectEffect = connectEffect.pipe(
            Effect.provideService(Clock.Clock, {
              ...baseClock,
              sleep: (duration) => {
                const millis = Duration.toMillis(duration);
                if (ctx.extraSleepDelayMs > 0 && Number.isFinite(millis)) {
                  const extra = ctx.extraSleepDelayMs;
                  ctx.extraSleepDelayMs = 0;
                  return baseClock.sleep(Duration.millis(millis + extra));
                }
                return baseClock.sleep(duration);
              },
            }),
          );
        }

        const session = yield* connectEffect;
        ctx.directSession = session;
        ctx.directClosedFiber = yield* Effect.flip(session.closed).pipe(
          Effect.forkScoped({ startImmediately: true }),
          Scope.provide(scope),
        );
        if (options.awaitReady !== false) {
          yield* session.ready;
          yield* TestClock.adjust(0);
        }
        ctx.directSocket = host.sockets.at(-1);
      }),
    );
  },

  verifyDirectNoiseSession(box: HostRef): StoryStep {
    return expectStep(`verify direct Noise session on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const host = state.host(box);
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        let wsConstructorCalls = 0;
        const countingWs: Socket.WebSocketConstructor["Service"] = (url, opts) => {
          wsConstructorCalls += 1;
          return state.webSocketConstructor(url, opts);
        };
        const factory = yield* RpcSession.RpcSessionFactory.pipe(
          Effect.provide(
            RpcSession.layer({}).pipe(
              Layer.provide(Layer.succeed(Socket.WebSocketConstructor, countingWs)),
            ),
          ),
          Scope.provide(scope),
        );
        const prepared: PreparedConnection = {
          environmentId: host.environmentId,
          label: host.descriptor.label,
          target: new BearerConnectionTarget({
            environmentId: host.environmentId,
            label: host.descriptor.label,
            connectionId: `noise-${host.environmentId}`,
          }),
          descriptor: host.descriptor,
          transport: "noise",
          httpBaseUrl: "t3noise://environment",
          socketUrl: "t3noise://environment",
          httpAuthorization: null,
        };
        const missing = yield* factory.connect(prepared).pipe(Scope.provide(scope), Effect.flip);
        expect(missing.reason).toBe("configuration");

        const wire = host.openSocket(host.wsBaseUrl);
        wire.open();
        const socket = yield* Socket.fromWebSocket(
          Effect.succeed(wire as unknown as globalThis.WebSocket),
        );
        const session = yield* factory
          .connect(prepared, {
            socket,
            authSessionState: {
              authenticated: true,
              auth: host.serverConfig.auth,
              permissions: ["orchestration:read"],
            },
          })
          .pipe(Scope.provide(scope));
        yield* session.ready;
        yield* TestClock.adjust(0);
        expect(session.transport).toBe("noise");
        expect(session.authSessionState?.permissions).toEqual(["orchestration:read"]);
        expect(yield* session.inboundFrames).toBeGreaterThan(0);
        expect(yield* session.awaitingReply).toBe(false);
        expect(wsConstructorCalls).toBe(0);
        const configReq = wire.sentRequests(WS_METHODS.subscribeServerConfig)[0]!;
        expect(wire.sentAcks(configReq.id)).toHaveLength(1);
        for (let count = 2; count <= 4; count += 1) {
          wire.sendChunk(configReq.id, [
            { version: 1, type: "keybindingsUpdated", payload: { keybindings: [], issues: [] } },
          ]);
          yield* TestClock.adjust(0);
          expect(wire.sentAcks(configReq.id)).toHaveLength(count);
        }
      }),
    );
  },

  verifySingleInitialSync(box: HostRef): StoryStep {
    return expectStep(
      `verify concurrent readers trigger initialSync once on ${box.environmentId}`,
      (state) =>
        Effect.gen(function* () {
          const host = state.host(box);
          const scope = yield* Scope.make();
          yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
          const gate = yield* Deferred.make<void>();
          host.setDeferInitialConfig(gate);
          const wsLayer = Layer.succeed(Socket.WebSocketConstructor, state.webSocketConstructor);
          const factory = yield* RpcSession.RpcSessionFactory.pipe(
            Effect.provide(RpcSession.layer({}).pipe(Layer.provide(wsLayer))),
            Scope.provide(scope),
          );
          const prepared: PreparedConnection = {
            environmentId: host.environmentId,
            label: host.descriptor.label,
            target: new BearerConnectionTarget({
              environmentId: host.environmentId,
              label: host.descriptor.label,
              connectionId: `sync-${host.environmentId}`,
            }),
            descriptor: host.descriptor,
            httpBaseUrl: host.httpBaseUrl,
            socketUrl: `${host.wsBaseUrl}/ws`,
            httpAuthorization: null,
          };
          const session = yield* factory.connect(prepared).pipe(Scope.provide(scope));
          const readyFiber = yield* Effect.forkChild(session.ready);
          const configFiber = yield* Effect.forkChild(session.initialConfig);
          yield* Effect.yieldNow;
          yield* Deferred.succeed(gate, undefined);
          host.setDeferInitialConfig(null);
          yield* Fiber.join(readyFiber);
          const initial = yield* Fiber.join(configFiber);
          expect(initial.environment.environmentId).toBe(host.environmentId);
          expect(yield* session.initialConfig).toEqual(initial);
          expect(yield* session.initialConfig).toEqual(initial);
          yield* session.ready;
          yield* session.probe;
          const firstEvent = yield* session
            .subscribeServerConfig()
            .pipe(Stream.take(1), Stream.runHead);
          expect(Option.isSome(firstEvent)).toBe(true);
        }),
    );
  },

  closeDirect(box: HostRef): StoryStep {
    return doStep(`close direct RPC session to ${box.environmentId}`, (state) =>
      closeDirectSession(getBox(state, box)),
    );
  },

  injectClockThrottle(box: HostRef, extraDelayMs: number): StoryStep {
    return doStep(`inject +${extraDelayMs}ms clock throttle on ${box.environmentId}`, (state) => {
      getBox(state, box).extraSleepDelayMs = extraDelayMs;
    });
  },

  expectDirectOpen(box: HostRef): StoryStep {
    return expectStep(`direct session on ${box.environmentId} remains open`, (state) => {
      expect(getBox(state, box).directClosedFiber?.pollUnsafe()).toBeUndefined();
    });
  },

  expectDirectClosed(
    box: HostRef,
    expected: {
      readonly tag?: "ConnectionTransientError" | "ConnectionBlockedError";
      readonly reason?: string;
      readonly hop?: string;
    },
  ): StoryStep {
    return expectStep(`direct session on ${box.environmentId} closed`, (state) =>
      Fiber.join(getBox(state, box).directClosedFiber!).pipe(
        Effect.map((err) => assertConnError(err, expected)),
      ),
    );
  },

  expectDirectReadyFailure(
    box: HostRef,
    expected: { readonly tag: "ConnectionBlockedError" },
  ): StoryStep {
    return expectStep(`direct session ready fails on ${box.environmentId}`, (state) =>
      Effect.flip(getBox(state, box).directSession!.ready).pipe(
        Effect.map((err) => assertConnError(err, expected)),
      ),
    );
  },

  expectSession(
    box: HostRef,
    label: string,
    check: (info: {
      readonly inboundFrames: number;
      readonly awaitingReply: boolean;
      readonly initialConfig: ServerConfigType;
    }) => void,
  ): StoryStep {
    return expectStep(`${box.environmentId} session: ${label}`, (state) =>
      Effect.gen(function* () {
        const session = yield* resolveSession(state, box);
        check({
          inboundFrames: yield* session.inboundFrames,
          awaitingReply: yield* session.awaitingReply,
          initialConfig: yield* session.initialConfig,
        });
      }),
    );
  },

  probe(
    box: HostRef,
    options?: {
      readonly spanName?: string;
      readonly background?: boolean;
      readonly expectFailure?: boolean;
    },
  ): StoryStep {
    return doStep(
      `${options?.background ? "start" : "run"} probe on ${box.environmentId}`,
      (state) =>
        Effect.gen(function* () {
          const session = yield* resolveSession(state, box);
          const effect =
            options?.spanName === undefined
              ? session.probe
              : session.probe.pipe(Effect.withSpan(options.spanName));
          if (options?.background === true) {
            getBox(state, box).probeFiber = yield* Effect.forkScoped(effect);
          } else if (options?.expectFailure === true) {
            expect(Exit.isFailure(yield* Effect.exit(effect))).toBe(true);
          } else {
            yield* effect;
          }
        }),
    );
  },

  awaitProbe(box: HostRef): StoryStep {
    return doStep(`await probe completion on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = getBox(state, box);
        const fiber = ctx.probeFiber;
        if (fiber === undefined) throw new Error(`No in-flight probe on '${box.environmentId}'`);
        ctx.probeFiber = undefined;
        yield* Fiber.join(fiber);
      }),
    );
  },

  sendPong(
    box: HostRef,
    options?: { readonly count: number; readonly interval: Duration.Input },
  ): StoryStep {
    return doStep(`host ${box.environmentId} sends ${options?.count ?? 1} Pong(s)`, (state) =>
      Effect.gen(function* () {
        const socket = resolveSocket(state, box);
        for (let i = 0; i < (options?.count ?? 1); i += 1) {
          if (options !== undefined) yield* TestClock.adjust(options.interval);
          socket.sendPong();
          yield* TestClock.adjust(0);
        }
      }),
    );
  },

  expectPings(box: HostRef, expected: number): StoryStep {
    return expectStep(`sent pings on ${box.environmentId} === ${expected}`, (state) => {
      expect(resolveSocket(state, box).sentPings()).toBe(expected);
    });
  },

  expectSocket(
    box: HostRef,
    label: string,
    check: (
      socket: FakeWebSocket,
      info: {
        readonly open: boolean;
        readonly socketCount: number;
        readonly splitPartCount: number;
      },
    ) => void,
  ): StoryStep {
    return expectStep(`${box.environmentId} socket: ${label}`, (state) => {
      const socket = resolveSocket(state, box);
      check(socket, {
        open: socket.readyState === FakeWebSocket.OPEN,
        socketCount: state.host(box).sockets.length,
        splitPartCount: getBox(state, box).splitPartCount,
      });
    });
  },

  expectRequests(
    box: HostRef,
    method: string,
    label: string,
    check: (requests: ReadonlyArray<FakeRpcRequestFrame>, socket: FakeWebSocket) => void,
  ): StoryStep {
    return expectStep(`${box.environmentId} ${method} requests: ${label}`, (state) => {
      const socket = resolveSocket(state, box);
      check(socket.sentRequests(method), socket);
    });
  },

  recordStream(box: HostRef, method: string): StoryStep {
    return doStep(`record ${method} stream on ${box.environmentId}`, (state) =>
      recordRpcStream(state.host(box), method).pipe(Effect.asVoid),
    );
  },

  subscribeStream(
    box: HostRef,
    name: string,
    options: RawStreamRequest & { readonly stallOnFirst?: boolean },
  ): StoryStep {
    return doStep(`subscribe stream '${name}' (${options.method}) on ${box.environmentId}`, (s) =>
      Effect.gen(function* () {
        const ctx = getBox(s, box);
        const session = yield* resolveSession(s, box);
        const socket = resolveSocket(s, box);
        const received = yield* Queue.unbounded<unknown>();
        const firstConsumed = yield* Deferred.make<void>();
        const nextIdx = socket.sentRequests().length;
        const sink = { received, firstConsumed, stallOnFirst: options.stallOnFirst === true };
        const runEffect =
          options.method === WS_METHODS.subscribeServerConfig
            ? runClientStream(
                session.client[WS_METHODS.subscribeServerConfig](options.input ?? {}),
                sink,
              )
            : options.method === WS_METHODS.terminalAttach
              ? runClientStream(session.client[WS_METHODS.terminalAttach](options.input), sink)
              : runClientStream(session.client[WS_METHODS.terminalObserve](options.input), sink);
        const fiber =
          ctx.directScope !== undefined
            ? yield* runEffect.pipe(Effect.forkScoped, Scope.provide(ctx.directScope))
            : yield* Effect.forkScoped(runEffect);
        const req = yield* awaitSocketRequest(socket, nextIdx);
        ctx.streams.set(name, { socket, requestId: req.id, received, firstConsumed, fiber });
      }),
    );
  },

  sendStreamChunks(
    box: HostRef,
    name: string,
    chunks: ReadonlyArray<unknown>,
    options?: { readonly awaitConsumed?: "each" | "first" | "none" },
  ): StoryStep {
    return doStep(`send ${chunks.length} chunk(s) on stream '${name}'`, (state) =>
      Effect.gen(function* () {
        const handle = requireStream(state, box, name);
        const mode = options?.awaitConsumed ?? "each";
        for (const chunk of chunks) {
          handle.socket.sendChunk(handle.requestId, [chunk]);
          if (mode === "each") yield* Queue.take(handle.received);
        }
        if (mode === "first") yield* Deferred.await(handle.firstConsumed);
        yield* TestClock.adjust(0);
      }),
    );
  },

  expectStreamAcks(box: HostRef, name: string, expected: number): StoryStep {
    return expectStep(`stream '${name}' sent ${expected} Ack(s)`, (state) => {
      const handle = requireStream(state, box, name);
      expect(handle.socket.sentAcks(handle.requestId)).toHaveLength(expected);
    });
  },

  interruptStream(box: HostRef, name: string): StoryStep {
    return doStep(`interrupt stream '${name}' on ${box.environmentId}`, (state) => {
      const handle = requireStream(state, box, name);
      getBox(state, box).streams.delete(name);
      return Fiber.interrupt(handle.fiber);
    });
  },

  expectStreamFailed(box: HostRef, name: string): StoryStep {
    return expectStep(`stream '${name}' failed on ${box.environmentId}`, (state) => {
      const handle = requireStream(state, box, name);
      getBox(state, box).streams.delete(name);
      return Fiber.join(handle.fiber).pipe(Effect.map((failed) => expect(failed).toBe(true)));
    });
  },

  serveConfig(
    box: HostRef,
    respond: (ctx: {
      readonly config: ServerConfigType;
      readonly index: number;
      readonly input: Record<string, unknown>;
    }) => unknown,
  ): StoryStep {
    return doStep(`serve custom config on ${box.environmentId}`, (state) => {
      const host = state.host(box);
      return recordRpcStream(host, WS_METHODS.subscribeServerConfig, {
        onSub: (sub, index) => {
          sub.send(respond({ config: host.serverConfig, index, input: sub.input }));
        },
      }).pipe(
        Effect.map((recorder) => {
          getBox(state, box).configRecorder = recorder;
        }),
      );
    });
  },

  serveSplitConfig(
    box: HostRef,
    options: {
      readonly cwd: string;
      readonly partBytes: number;
      readonly interval: Duration.Input;
    },
  ): StoryStep {
    return doStep(`serve split-frame initial config on ${box.environmentId}`, (state) => {
      const host = state.host(box);
      const ctx = getBox(state, box);
      const largeConfig = { ...host.serverConfig, cwd: options.cwd };
      host.serverConfig = largeConfig;
      host.setRpcHandler(WS_METHODS.subscribeServerConfig, ({ socket, request }) =>
        Effect.gen(function* () {
          const payload = encodeJson({
            _tag: "Chunk",
            requestId: request.id,
            values: [snapshot(largeConfig)],
          });
          const parts = splitSocketFrame(payload, options.partBytes);
          ctx.splitPartCount = parts.length;
          for (const part of parts) {
            yield* Effect.sleep(options.interval);
            socket.serverMessage(part);
          }
        }),
      );
    });
  },

  advanceUntilConnected(box: HostRef, options: { readonly maxSeconds: number }): StoryStep {
    return doStep(`advance clock until ${box.environmentId} connects`, (state) =>
      Effect.gen(function* () {
        yield* state.host(box).awaitSocket(0);
        for (let i = 0; i < options.maxSeconds; i += 1) {
          yield* TestClock.adjust("1 second");
          if ((yield* state.currentState(box.environmentId))?.phase === "connected") break;
        }
        expect((yield* state.currentState(box.environmentId))?.phase).toBe("connected");
      }),
    );
  },

  sendConfig(box: HostRef, action: ConfigFrameAction, requestIndex = 0): StoryStep {
    return doStep(`send config frame on ${box.environmentId}`, (state) => {
      const host = state.host(box);
      const socket = resolveSocket(state, box);
      if ("defect" in action) {
        socket.sendJson({ _tag: "Defect", defect: encodeDefect(new Error(action.defect)) });
        return;
      }
      const req = socket.sentRequests(WS_METHODS.subscribeServerConfig)[requestIndex]!;
      if ("chunks" in action) {
        socket.sendChunk(
          req.id,
          action.chunks.map((ev) => encodeServerConfigStreamEvent(ev)),
        );
      } else if ("rawChunks" in action) {
        const raw =
          typeof action.rawChunks === "function"
            ? action.rawChunks(host.serverConfig)
            : action.rawChunks;
        socket.sendChunk(req.id, raw);
      } else if ("authError" in action) {
        socket.sendExitFailure(req.id, authErrorExit(action.authError));
      } else if (action.exit === "interrupt") {
        socket.sendExitInterrupt(req.id);
      } else {
        socket.sendExitSuccess(req.id, null);
      }
    });
  },

  awaitConfigInterrupted(box: HostRef, index = 0): StoryStep {
    return doStep(`await config stream #${index} interrupted on ${box.environmentId}`, (state) => {
      const sub = getBox(state, box).configRecorder?.all[index];
      if (sub === undefined) {
        throw new Error(`No recorded config subscription #${index} on '${box.environmentId}'`);
      }
      return Deferred.await(sub.interrupted);
    });
  },

  startConfigSub(
    box: HostRef,
    options: {
      readonly count?: number;
      readonly until?: (event: ServerConfigStreamEventType) => boolean;
      readonly subscribeOptions?: SubscribeServerConfigOptions;
    },
  ): StoryStep {
    return doStep(`start collecting config events on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const session = yield* resolveSession(state, box);
        const subscribed = yield* Deferred.make<void>();
        const base = session
          .subscribeServerConfig(options.subscribeOptions)
          .pipe(Stream.tap(() => Deferred.succeed(subscribed, undefined)));
        const bounded =
          options.count !== undefined
            ? base.pipe(Stream.take(options.count))
            : options.until !== undefined
              ? base.pipe(Stream.takeUntil(options.until))
              : base;
        getBox(state, box).configCollectFiber = yield* bounded.pipe(
          Stream.runCollect,
          Effect.map((items) => Array.from(items)),
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* Deferred.await(subscribed);
      }),
    );
  },

  expectConfigSub(
    box: HostRef,
    label: string,
    check: (events: ReadonlyArray<ServerConfigStreamEventType>) => void,
  ): StoryStep {
    return expectStep(`${box.environmentId} config events: ${label}`, (state) => {
      const ctx = getBox(state, box);
      const fiber = ctx.configCollectFiber!;
      ctx.configCollectFiber = undefined;
      return Fiber.join(fiber).pipe(Effect.map(check));
    });
  },

  expectConfigReplay(
    box: HostRef,
    options: {
      readonly count: number;
      readonly subscribeOptions?: SubscribeServerConfigOptions;
    },
    label: string,
    check: (events: ReadonlyArray<ServerConfigStreamEventType>) => void,
  ): StoryStep {
    return expectStep(`${box.environmentId} config replay: ${label}`, (state) =>
      resolveSession(state, box).pipe(
        Effect.andThen((session) =>
          session
            .subscribeServerConfig(options.subscribeOptions)
            .pipe(Stream.take(options.count), Stream.runCollect),
        ),
        Effect.map((items) => check(Array.from(items))),
      ),
    );
  },

  openDurableConfig(
    box: HostRef,
    options: Parameters<typeof makeEnvironmentServerConfigState>[0],
  ): StoryStep {
    return doStep(`open durable server config state on ${box.environmentId}`, (state) =>
      state
        .registry()
        .run(
          box.environmentId,
          makeEnvironmentServerConfigState(options).pipe(Effect.provide(state.storage.makeLayer())),
        )
        .pipe(
          Effect.map((ref) => {
            getBox(state, box).durableConfigState = ref;
          }),
        ),
    );
  },

  expectDurableConfig(
    box: HostRef,
    label: string,
    predicate: (config: ServerConfigType) => boolean,
    check: (config: ServerConfigType) => void,
  ): StoryStep {
    return expectStep(`${box.environmentId} durable config: ${label}`, (state) => {
      const ref = getBox(state, box).durableConfigState;
      if (ref === undefined) {
        throw new Error(`Durable config state not opened for '${box.environmentId}'`);
      }
      return awaitRef(ref, (p) => Option.isSome(p) && predicate(p.value.config)).pipe(
        Effect.map((matched) => check(Option.getOrThrow(matched).config)),
      );
    });
  },

  Activity: {
    mount(options: {
      readonly clientKind?: "mobile" | "web" | "desktop-renderer" | "unknown";
      readonly clientId: "counting" | string;
    }): StoryStep {
      return doStep("mount background activity reporter", (state) =>
        Effect.gen(function* () {
          const actCtx = storyStore.get(state).activity;
          for (const host of state.hosts.values()) {
            yield* installActivityHandler(state, host);
          }
          const activity = makeBackgroundActivity({
            clientKind: options.clientKind ?? "mobile",
            clientId:
              options.clientId === "counting"
                ? Effect.sync(() => `mobile-device-${(actCtx.clientIdCalls += 1)}`)
                : Effect.succeed(options.clientId),
            appState: state.platform.appState,
          });
          const reporterScope = yield* Scope.make();
          actCtx.activity = activity;
          actCtx.reporterScope = reporterScope;
          yield* Effect.addFinalizer(() => closeActivityReporter(actCtx, reporterScope));
          yield* Layer.buildWithScope(
            activity.layerReporter.pipe(
              Layer.provide(
                Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, state.registry()),
              ),
            ),
            reporterScope,
          );
        }),
      );
    },

    close(): StoryStep {
      return doStep("close background activity reporter", (state) =>
        closeActivityReporter(storyStore.get(state).activity),
      );
    },

    observeVcs(
      target: HostRef | string,
      options: { readonly as: string; readonly cwd: string; readonly includeRemote?: boolean },
    ): StoryStep {
      const envId = resolveEnvId(target);
      return doStep(`observe VCS status '${options.as}' on ${envId}`, (state) =>
        Effect.gen(function* () {
          const release = yield* requireActivity(state).observeSubscription({
            environmentId: envId,
            method: WS_METHODS.subscribeVcsStatus,
            input: {
              cwd: options.cwd,
              ...(options.includeRemote === undefined
                ? {}
                : { includeRemote: options.includeRemote }),
            },
          });
          storyStore.get(state).activity.vcsReleases.set(options.as, release);
        }),
      );
    },

    releaseVcs(...names: ReadonlyArray<string>): StoryStep {
      return doStep(`release VCS observation(s): ${names.join(", ")}`, (state) => {
        const releases = storyStore.get(state).activity.vcsReleases;
        return Effect.forEach(
          names,
          (name) => {
            const release = releases.get(name);
            if (release === undefined) throw new Error(`No VCS observation named '${name}'`);
            releases.delete(name);
            return release;
          },
          { discard: true },
        );
      });
    },

    addThrowingListener(): StoryStep {
      return doStep("attach throwing retained-scopes listener", (state) => {
        const remove = requireActivity(state).onRetainedScopesChange(() => {
          throw new Error("listener failed");
        });
        return Effect.addFinalizer(() => Effect.sync(remove));
      });
    },

    expectRetainedScopes(
      target: HostRef | string,
      expected: ReadonlyArray<Record<string, unknown>>,
    ): StoryStep {
      const envId = resolveEnvId(target);
      return expectStep(`retained scopes on ${envId}`, (state) => {
        expect(requireActivity(state).retainedScopes(envId)).toEqual(expected);
      });
    },

    expectClientIdCalls(expected: number): StoryStep {
      return expectStep(`clientId resolved ${expected} time(s)`, (state) => {
        expect(storyStore.get(state).activity.clientIdCalls).toBe(expected);
      });
    },

    setAppState(appState: "active" | "inactive" | "background" | "unknown"): StoryStep {
      return doStep(`appState -> ${appState}`, (state) =>
        Effect.sync(() => state.platform.appState.set(appState)).pipe(
          Effect.andThen(Effect.yieldNow),
        ),
      );
    },

    setDeliveryMode(box: HostRef, mode: ActivityDeliveryMode): StoryStep {
      return doStep(`set ${box.environmentId} activity mode -> ${mode}`, (state) =>
        installActivityHandler(state, state.host(box)).pipe(
          Effect.map(() => {
            storyStore.get(state).activity.deliveryModes.set(box.environmentId, mode);
          }),
        ),
      );
    },

    markReports(box?: HostRef): StoryStep {
      return doStep(
        box === undefined
          ? "mark total activity reports"
          : `mark activity reports on ${box.environmentId}`,
        (state) => {
          const actCtx = storyStore.get(state).activity;
          actCtx.totalMark = actCtx.deliveries.length;
          if (box !== undefined) {
            const entries = activityEntriesFor(actCtx, box);
            actCtx.marks.set(box.environmentId, {
              count: entries.length,
              lastAtMs: entries.at(-1)?.atMs,
            });
          }
        },
      );
    },

    awaitReport(
      box: HostRef,
      label: string,
      options?: {
        readonly maxAdvanceSeconds?: number;
        readonly check?: (
          report: ClientActivityReportInput,
          info: { readonly modeAfter: ActivityDeliveryMode },
        ) => void;
      },
    ): StoryStep {
      return expectStep(`await activity report on ${box.environmentId}: ${label}`, (state) =>
        Effect.gen(function* () {
          const actCtx = storyStore.get(state).activity;
          const mark = actCtx.marks.get(box.environmentId)?.count ?? 0;
          if (options?.maxAdvanceSeconds !== undefined) {
            for (let s = 0; s < options.maxAdvanceSeconds; s += 1) {
              yield* TestClock.adjust("1 second");
              if (activityEntriesFor(actCtx, box).length > mark) break;
            }
            expect(activityEntriesFor(actCtx, box)).toHaveLength(mark + 1);
          } else {
            while (activityEntriesFor(actCtx, box).length <= mark) {
              yield* Queue.take(actCtx.deliveryNotify!);
            }
          }
          options?.check?.(activityEntriesFor(actCtx, box)[mark]!.report, {
            modeAfter: actCtx.deliveryModes.get(box.environmentId) ?? "normal",
          });
        }),
      );
    },

    expectReports(
      box: HostRef | undefined,
      label: string,
      check: (
        reports: ReadonlyArray<ClientActivityReportInput>,
        helpers: {
          readonly mark: number;
          readonly lastAtMs: number | undefined;
          readonly sinceMark: ReadonlyArray<ClientActivityReportInput>;
          readonly entriesSinceMark: ReadonlyArray<ActivityDeliveryRecord>;
          readonly allVisible: ReadonlyArray<boolean>;
          readonly visibleSinceMark: ReadonlyArray<boolean>;
          readonly gapsMsSinceMark: ReadonlyArray<{
            readonly gapMs: number;
            readonly prevTtlMs: number;
          }>;
        },
      ) => void,
    ): StoryStep {
      return expectStep(
        `${box === undefined ? "all hosts" : box.environmentId} activity reports: ${label}`,
        (state) => {
          const actCtx = storyStore.get(state).activity;
          const entries = activityEntriesFor(actCtx, box);
          const markEntry = box === undefined ? undefined : actCtx.marks.get(box.environmentId);
          const mark = box === undefined ? actCtx.totalMark : (markEntry?.count ?? 0);
          const entriesSinceMark = entries.slice(mark);
          const sinceMark = entriesSinceMark.map((d) => d.report);
          const gapsMsSinceMark = sinceMark.slice(1).map((report, i) => ({
            gapMs:
              DateTime.toEpochMillis(report.observedAt) -
              DateTime.toEpochMillis(sinceMark[i]!.observedAt),
            prevTtlMs: sinceMark[i]!.ttlMs!,
          }));
          check(
            entries.map((d) => d.report),
            {
              mark,
              lastAtMs: markEntry?.lastAtMs,
              sinceMark,
              entriesSinceMark,
              allVisible: entries.map((d) => d.visible),
              visibleSinceMark: entriesSinceMark.map((d) => d.visible),
              gapsMsSinceMark,
            },
          );
        },
      );
    },
  },
};
