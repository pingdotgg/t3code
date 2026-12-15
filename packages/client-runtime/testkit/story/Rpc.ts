import {
  ClientActivityReportInput,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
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
import { FakeWebSocket, type FakeHostOptions } from "../FakeHost.ts";
import { Host, doStep, expectStep } from "./Actors.ts";
import { awaitRef, type ClientStoryState, type HostRef, type StoryStep } from "./Runner.ts";

const encodeServerConfig = Schema.encodeSync(ServerConfig);
const encodeServerConfigStreamEvent = Schema.encodeSync(ServerConfigStreamEvent);
const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const encodeDefect = Schema.encodeSync(Schema.Defect());
const decodeActivityReport = Schema.decodeUnknownSync(
  Schema.toCodecJson(ClientActivityReportInput),
);

const COMPACT_CONFIG_OPTS = {
  keybindingsOverridesOnly: true,
  modelCapabilityProfiles: true,
  sparseSettings: true,
  providerStatusDeltas: true,
  usageLimitSources: true,
  environmentThemes: true,
} as const;

const KEYBINDINGS_EMPTY_EVENT = {
  version: 1,
  type: "keybindingsUpdated",
  payload: { keybindings: [], issues: [] },
} as const;

const T0 = "2026-04-10T00:00:00.000Z";
const T1 = "2026-04-10T00:05:00.000Z";

const TEST_PROVIDER: ServerConfigType["providers"][number] = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: T0,
  models: [{ slug: "gpt-a", name: "GPT A", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
};

const snapshotChunk = (config: ServerConfigType) => ({
  version: 1 as const,
  type: "snapshot" as const,
  config: encodeServerConfig(config),
});

const compactSnapshotChunk = (
  baseConfig: ServerConfigType,
  overrides: {
    readonly providers: ReturnType<
      typeof compactProviderModelCapabilities<ServerConfigType["providers"][number]>
    >["providers"];
    readonly modelCapabilityProfiles?: ReturnType<
      typeof compactProviderModelCapabilities<ServerConfigType["providers"][number]>
    >["modelCapabilityProfiles"];
    readonly settings: ServerConfigType["settings"];
  },
) => {
  const { settings: _omitted, ...base } = baseConfig;
  return encodeServerConfigStreamEvent({
    version: 1,
    type: "compactSnapshot",
    config: {
      ...base,
      keybindingsOverridesOnly: true,
      providers: overrides.providers,
      ...(overrides.modelCapabilityProfiles === undefined
        ? {}
        : { modelCapabilityProfiles: overrides.modelCapabilityProfiles }),
      sparseSettings: encodeSparseServerSettings(overrides.settings),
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

const awaitSocketInterrupt = Effect.fn("RpcStory.awaitSocketInterrupt")(function* (
  socket: FakeWebSocket,
  requestId: string | number,
) {
  for (;;) {
    if (socket.sentInterrupts(requestId) > 0) return;
    yield* Queue.take(socket.sentChanges);
  }
});

const exerciseStreamAcks = Effect.fn("RpcStory.exerciseStreamAcks")(function* <A, E>(
  socket: FakeWebSocket,
  stream: Stream.Stream<A, E>,
  chunks: ReadonlyArray<unknown>,
  onChunkAcked?: (index: number, ackCount: number) => void,
) {
  const received = yield* Queue.unbounded<A>();
  const nextIdx = socket.sentRequests().length;
  const fiber = yield* stream.pipe(
    Stream.runForEach((ev) => Queue.offer(received, ev)),
    Effect.forkChild,
  );
  const req = yield* awaitSocketRequest(socket, nextIdx);
  for (const [idx, chunk] of chunks.entries()) {
    socket.sendChunk(req.id, [chunk]);
    yield* Queue.take(received);
    if (onChunkAcked !== undefined) {
      yield* TestClock.adjust(0);
      onChunkAcked(idx, socket.sentAcks(req.id).length);
    }
  }
  yield* TestClock.adjust(0);
  const totalAcks = socket.sentAcks(req.id).length;
  yield* Fiber.interrupt(fiber);
  return totalAcks;
});

type ActivityDeliveryMode =
  | "normal"
  | "delay-bg-2s"
  | "slow-500ms"
  | "fail-once"
  | "fail-always"
  | "hang-once";

interface ActivityDeliveryRecord {
  readonly envId: EnvironmentId;
  readonly visible: boolean;
  readonly atMs: number;
}

type SubscribeServerConfigOptions = Parameters<RpcSession.RpcSession["subscribeServerConfig"]>[0];
type ServerConfigStreamError = Stream.Error<
  ReturnType<RpcSession.RpcSession["subscribeServerConfig"]>
>;
type DrainingStreamExit = Exit.Exit<
  void,
  Stream.Error<ReturnType<RpcSession.RpcSession["client"][typeof WS_METHODS.subscribeServerConfig]>>
>;
type DurableConfigRef = Effect.Success<ReturnType<typeof makeEnvironmentServerConfigState>>;

interface RpcBoxContext {
  splitPartCount: number;
  pingsBefore: number;
  extraSleepDelayMs: number;
  directScope: Scope.Closeable | undefined;
  directSession: RpcSession.RpcSession | undefined;
  directSocket: FakeWebSocket | undefined;
  directClosedFiber: Fiber.Fiber<ConnectionAttemptError, never> | undefined;
  drainingStreamFiber: Fiber.Fiber<DrainingStreamExit, never> | undefined;
  configCollectFiber:
    | Fiber.Fiber<ReadonlyArray<ServerConfigStreamEventType>, ServerConfigStreamError>
    | undefined;
  fallbackPayloads: Array<unknown>;
  durableConfigState: DurableConfigRef | undefined;
}

interface ActivityStoryContext {
  activity: ReturnType<typeof makeBackgroundActivity> | undefined;
  reporterScope: Scope.Closeable | undefined;
  clientIdCalls: number;
  readonly vcsReleases: Map<string, Effect.Effect<void>>;
  readonly listeners: Map<string, () => void>;
  readonly reportMarks: Map<EnvironmentId, number>;
  readonly deliveryModes: Map<EnvironmentId, ActivityDeliveryMode>;
  readonly deliveries: Array<ActivityDeliveryRecord>;
  readonly deliveryMarks: Map<
    EnvironmentId,
    { readonly count: number; readonly lastAtMs: number | undefined }
  >;
  totalDeliveriesMark: number;
}

interface RpcStoryContext {
  readonly boxes: Map<EnvironmentId, RpcBoxContext>;
  readonly activity: ActivityStoryContext;
}

const storyRpcContexts = new WeakMap<ClientStoryState, RpcStoryContext>();

const getStoryContext = (state: ClientStoryState): RpcStoryContext => {
  let ctx = storyRpcContexts.get(state);
  if (ctx === undefined) {
    ctx = {
      boxes: new Map(),
      activity: {
        activity: undefined,
        reporterScope: undefined,
        clientIdCalls: 0,
        vcsReleases: new Map(),
        listeners: new Map(),
        reportMarks: new Map(),
        deliveryModes: new Map(),
        deliveries: [],
        deliveryMarks: new Map(),
        totalDeliveriesMark: 0,
      },
    };
    storyRpcContexts.set(state, ctx);
  }
  return ctx;
};

const getOrCreateBox = (state: ClientStoryState, box: HostRef): RpcBoxContext => {
  const storyCtx = getStoryContext(state);
  let ctx = storyCtx.boxes.get(box.environmentId);
  if (ctx === undefined) {
    ctx = {
      splitPartCount: 0,
      pingsBefore: 0,
      extraSleepDelayMs: 0,
      directScope: undefined,
      directSession: undefined,
      directSocket: undefined,
      directClosedFiber: undefined,
      drainingStreamFiber: undefined,
      configCollectFiber: undefined,
      fallbackPayloads: [],
      durableConfigState: undefined,
    };
    storyCtx.boxes.set(box.environmentId, ctx);
  }
  return ctx;
};

const resolveEnvId = (target: HostRef | string): EnvironmentId =>
  typeof target === "string" ? EnvironmentId.make(target) : target.environmentId;

const resolveActiveSessionAndSocket = Effect.fn("RpcStory.resolveActiveSessionAndSocket")(
  function* (state: ClientStoryState, box: HostRef) {
    const ctx = getOrCreateBox(state, box);
    if (ctx.directSession !== undefined) {
      const socket = ctx.directSocket ?? state.host(box).sockets.at(-1);
      if (socket === undefined) {
        throw new Error(`No socket open for direct session on '${box.environmentId}'`);
      }
      return { session: ctx.directSession, socket };
    }
    const session = yield* state.registry().run(
      box.environmentId,
      Effect.gen(function* () {
        const sup = yield* EnvironmentSupervisor.EnvironmentSupervisor;
        return Option.getOrThrow(yield* SubscriptionRef.get(sup.session));
      }),
    );
    const socket = state.host(box).sockets.at(-1);
    if (socket === undefined) {
      throw new Error(`No socket open for supervised session on '${box.environmentId}'`);
    }
    return { session, socket };
  },
);

const closeDirectSession = Effect.fn("RpcStory.closeDirectSession")(function* (ctx: RpcBoxContext) {
  if (ctx.directScope !== undefined) {
    const scope = ctx.directScope;
    ctx.directScope = undefined;
    ctx.directSession = undefined;
    ctx.directClosedFiber = undefined;
    ctx.drainingStreamFiber = undefined;
    yield* Scope.close(scope, Exit.void);
  }
});

const requireActivity = (state: ClientStoryState) => {
  const act = getStoryContext(state).activity.activity;
  if (act === undefined) {
    throw new Error("Background activity reporter has not been mounted yet");
  }
  return act;
};

const waitSocketNotConnecting = Effect.fn("RpcStory.waitSocketNotConnecting")(function* (
  socket: FakeWebSocket | undefined,
) {
  if (socket === undefined) return;
  while (socket.readyState === FakeWebSocket.CONNECTING) {
    yield* Effect.yieldNow;
  }
});

export const Rpc = {
  COMPACT_CONFIG_OPTS,
  T0,
  T1,
  TEST_PROVIDER,

  box(id: string, extra?: Partial<Omit<FakeHostOptions, "environmentId">>): HostRef {
    return Host.define(id, {
      label: id,
      httpBaseUrl: `https://${id}.example.test`,
      ...extra,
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
      const ctx = getOrCreateBox(state, box);
      const largeConfig = { ...host.serverConfig, cwd: options.cwd };
      host.serverConfig = largeConfig;
      host.setRpcHandler(WS_METHODS.subscribeServerConfig, ({ socket, request }) =>
        Effect.gen(function* () {
          const payload = encodeJson({
            _tag: "Chunk",
            requestId: request.id,
            values: [snapshotChunk(largeConfig)],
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

  awaitSplitHandshake(
    box: HostRef,
    options: {
      readonly maxSeconds: number;
      readonly expectQueryParams?: ReadonlyArray<string>;
      readonly minParts?: number;
      readonly expectCwdContains?: string;
    },
  ): StoryStep {
    return doStep(`complete split-frame handshake on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = getOrCreateBox(state, box);
        const socket = yield* state.host(box).awaitSocket(0);
        for (const param of options.expectQueryParams ?? []) {
          expect(socket.url).toContain(param);
        }
        for (let i = 0; i < options.maxSeconds; i += 1) {
          yield* TestClock.adjust("1 second");
          if ((yield* state.currentState(box.environmentId))?.phase === "connected") break;
        }
        if (options.minParts !== undefined) {
          expect(ctx.splitPartCount).toBeGreaterThan(options.minParts);
        }
        expect((yield* state.currentState(box.environmentId))?.phase).toBe("connected");
        if (options.expectCwdContains !== undefined) {
          expect((yield* state.currentServerConfig(box.environmentId))?.cwd).toContain(
            options.expectCwdContains,
          );
        }
      }),
    );
  },

  expectInitialConfigNoAcks(box: HostRef): StoryStep {
    return expectStep(`initial subscribeServerConfig on ${box.environmentId} sends 0 Acks`, (s) => {
      const socket = s.host(box).sockets[0]!;
      const configReq = socket.sentRequests(WS_METHODS.subscribeServerConfig)[0]!;
      expect(socket.sentAcks(configReq.id)).toHaveLength(0);
    });
  },

  verifyInboundFrameCounter(box: HostRef): StoryStep {
    return expectStep(`inboundFrames increments on Pong for ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const { session, socket } = yield* resolveActiveSessionAndSocket(state, box);
        const framesBefore = yield* session.inboundFrames;
        socket.sendPong();
        yield* Effect.yieldNow;
        expect(yield* session.inboundFrames).toBe(framesBefore + 1);
      }),
    );
  },

  verifyTracedProbe(
    box: HostRef,
    options: {
      readonly delay: Duration.Input;
      readonly advance: Duration.Input;
      readonly spanName: string;
    },
  ): StoryStep {
    return expectStep(`traced probe tracks awaitingReply on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const host = state.host(box);
        const { session, socket } = yield* resolveActiveSessionAndSocket(state, box);
        host.setProbeBehavior({ mode: "ok", delay: options.delay });
        expect(yield* session.awaitingReply).toBe(false);
        const probeFiber = yield* session.probe.pipe(
          Effect.withSpan(options.spanName),
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(yield* session.awaitingReply).toBe(true);
        const probeReq = socket.sentRequests(WS_METHODS.serverProbe).at(-1)!;
        expect(typeof probeReq.traceId).toBe("string");
        expect(typeof probeReq.spanId).toBe("string");
        expect(typeof probeReq.sampled).toBe("boolean");
        yield* TestClock.adjust(options.advance);
        yield* Fiber.join(probeFiber);
        expect(yield* session.awaitingReply).toBe(false);
        host.setProbeBehavior({ mode: "ok" });
      }),
    );
  },

  verifyAckWindowBatching(
    box: HostRef,
    options: { readonly chunks: number; readonly expectedAcks: number },
  ): StoryStep {
    return expectStep(
      `${options.chunks} stream chunks batch into ${options.expectedAcks} Acks on ${box.environmentId}`,
      (state) =>
        Effect.gen(function* () {
          const host = state.host(box);
          const { session, socket } = yield* resolveActiveSessionAndSocket(state, box);
          host.setRpcHandler(WS_METHODS.subscribeServerConfig, () => Effect.void);
          const totalAcks = yield* exerciseStreamAcks(
            socket,
            session.client[WS_METHODS.subscribeServerConfig]({ omitKeybindings: true }),
            Array.from({ length: options.chunks }, () => KEYBINDINGS_EMPTY_EVENT),
          );
          expect(totalAcks).toBe(options.expectedAcks);
        }),
    );
  },

  verifyTerminalOneToOneAcks(
    box: HostRef,
    options: {
      readonly threadId: string;
      readonly terminalId: string;
      readonly payloads: ReadonlyArray<string>;
    },
  ): StoryStep {
    return expectStep(`terminalAttach and terminalObserve send 1 Ack per chunk`, (state) =>
      Effect.gen(function* () {
        const { session, socket } = yield* resolveActiveSessionAndSocket(state, box);
        const chunks = options.payloads.map((data) => ({
          type: "output",
          threadId: options.threadId,
          terminalId: options.terminalId,
          data,
        }));
        for (const terminalStream of [
          session.client[WS_METHODS.terminalAttach]({
            threadId: options.threadId,
            terminalId: options.terminalId,
          }),
          session.client[WS_METHODS.terminalObserve]({
            threadId: options.threadId,
            terminalId: options.terminalId,
          }),
        ]) {
          yield* exerciseStreamAcks(socket, terminalStream, chunks, (idx, ackCount) => {
            expect(ackCount).toBe(idx + 1);
          });
        }
      }),
    );
  },

  verifyBurstInterruptDoesNotWedgeProbe(
    box: HostRef,
    options: { readonly chunks: number },
  ): StoryStep {
    return expectStep(
      `interrupting a ${options.chunks}-chunk burst does not wedge probe on ${box.environmentId}`,
      (state) =>
        Effect.gen(function* () {
          const { session, socket } = yield* resolveActiveSessionAndSocket(state, box);
          const consuming = yield* Deferred.make<void>();
          const burstIdx = socket.sentRequests().length;
          const burstFiber = yield* session.client[WS_METHODS.subscribeServerConfig]({
            omitKeybindings: true,
          }).pipe(
            Stream.runForEach(() =>
              Deferred.succeed(consuming, undefined).pipe(Effect.andThen(Effect.never)),
            ),
            Effect.forkChild,
          );
          const burstReq = yield* awaitSocketRequest(socket, burstIdx);
          for (let i = 0; i < options.chunks; i += 1) {
            socket.sendChunk(burstReq.id, [KEYBINDINGS_EMPTY_EVENT]);
          }
          yield* Deferred.await(consuming);
          yield* Fiber.interrupt(burstFiber);
          yield* session.probe;
        }),
    );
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
        const ctx = getOrCreateBox(state, box);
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

        const target =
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
              });

        const prepared: PreparedConnection = {
          environmentId: host.environmentId,
          label: host.descriptor.label,
          target,
          descriptor: host.descriptor,
          httpBaseUrl: host.httpBaseUrl,
          socketUrl: `${host.wsBaseUrl}/ws`,
          httpAuthorization: null,
        };

        let connectEffect = factory.connect(prepared).pipe(Scope.provide(scope));
        if (options.throttledClock === true) {
          ctx.extraSleepDelayMs = 0;
          const baseClock = yield* Clock.Clock;
          const throttledClock: Clock.Clock = {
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
          };
          connectEffect = connectEffect.pipe(Effect.provideService(Clock.Clock, throttledClock));
        }

        const session = yield* connectEffect;
        ctx.directSession = session;
        ctx.directClosedFiber = yield* Effect.flip(session.closed).pipe(
          Effect.forkScoped({ startImmediately: true }),
          Scope.provide(scope),
        );

        if (options.awaitReady !== false) {
          yield* session.ready;
          ctx.directSocket = host.sockets.at(-1);
          yield* TestClock.adjust(0);
        } else {
          ctx.directSocket = host.sockets.at(-1);
        }
      }),
    );
  },

  closeDirect(box: HostRef): StoryStep {
    return doStep(`close direct RPC session to ${box.environmentId}`, (state) =>
      closeDirectSession(getOrCreateBox(state, box)),
    );
  },

  expectDirectSocketState(box: HostRef, expected: "open" | "closed"): StoryStep {
    return expectStep(`direct socket on ${box.environmentId} is ${expected}`, (state) => {
      const socket = getOrCreateBox(state, box).directSocket;
      expect(socket?.readyState).toBe(
        expected === "open" ? FakeWebSocket.OPEN : FakeWebSocket.CLOSED,
      );
    });
  },

  setSuppressPong(box: HostRef, suppress: boolean): StoryStep {
    return doStep(
      `${suppress ? "suppress" : "allow"} Pong frames on ${box.environmentId}`,
      (state) => {
        const host = state.host(box);
        host.endpointBehavior(host.httpBaseUrl).suppressPong = suppress;
      },
    );
  },

  rememberPings(box: HostRef): StoryStep {
    return doStep(`remember sent ping count on ${box.environmentId}`, (state) => {
      const ctx = getOrCreateBox(state, box);
      const socket = ctx.directSocket ?? state.host(box).sockets.at(-1)!;
      ctx.pingsBefore = socket.sentPings();
    });
  },

  sendPong(box: HostRef): StoryStep {
    return doStep(`host ${box.environmentId} sends Pong`, (state) =>
      Effect.gen(function* () {
        const ctx = getOrCreateBox(state, box);
        const socket = ctx.directSocket ?? state.host(box).sockets.at(-1)!;
        socket.sendPong();
        yield* TestClock.adjust(0);
      }),
    );
  },

  sendPeriodicPongs(
    box: HostRef,
    options: { readonly count: number; readonly interval: Duration.Input },
  ): StoryStep {
    return doStep(
      `host ${box.environmentId} sends ${options.count} Pongs every ${String(options.interval)}`,
      (state) =>
        Effect.gen(function* () {
          const ctx = getOrCreateBox(state, box);
          const socket = ctx.directSocket ?? state.host(box).sockets.at(-1)!;
          for (let tick = 0; tick < options.count; tick += 1) {
            yield* TestClock.adjust(options.interval);
            socket.sendPong();
            yield* TestClock.adjust(0);
          }
        }),
    );
  },

  expectPings(
    box: HostRef,
    expected: { readonly delta?: number; readonly exact?: number },
  ): StoryStep {
    return expectStep(`ping count on ${box.environmentId}`, (state) => {
      const ctx = getOrCreateBox(state, box);
      const socket = ctx.directSocket ?? state.host(box).sockets.at(-1)!;
      if (expected.exact !== undefined) {
        expect(socket.sentPings()).toBe(expected.exact);
      }
      if (expected.delta !== undefined) {
        expect(socket.sentPings()).toBe(ctx.pingsBefore + expected.delta);
      }
    });
  },

  expectDirectOpen(box: HostRef): StoryStep {
    return expectStep(`direct session on ${box.environmentId} remains open`, (state) => {
      const ctx = getOrCreateBox(state, box);
      expect(ctx.directClosedFiber?.pollUnsafe()).toBeUndefined();
    });
  },

  startDrainingConfigStream(box: HostRef): StoryStep {
    return doStep(`start background config stream on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = getOrCreateBox(state, box);
        const session = ctx.directSession;
        const scope = ctx.directScope;
        if (session === undefined || scope === undefined) {
          throw new Error(`No direct session open for '${box.environmentId}'`);
        }
        ctx.drainingStreamFiber = yield* session.client[WS_METHODS.subscribeServerConfig]({
          omitKeybindings: true,
        }).pipe(Stream.runDrain, Effect.exit, Effect.forkScoped, Scope.provide(scope));
      }),
    );
  },

  injectClockThrottle(box: HostRef, extraDelayMs: number): StoryStep {
    return doStep(`inject +${extraDelayMs}ms clock throttle on ${box.environmentId}`, (state) => {
      getOrCreateBox(state, box).extraSleepDelayMs = extraDelayMs;
    });
  },

  expectDirectClosed(
    box: HostRef,
    expected: {
      readonly tag?: "ConnectionTransientError" | "ConnectionBlockedError";
      readonly reason?: string;
      readonly hop?: string;
      readonly expectSocketCount?: number;
      readonly expectProbeFails?: boolean;
      readonly expectDrainingStreamFails?: boolean;
    },
  ): StoryStep {
    return expectStep(`direct session on ${box.environmentId} closed`, (state) =>
      Effect.gen(function* () {
        const ctx = getOrCreateBox(state, box);
        const closedErr = yield* Fiber.join(ctx.directClosedFiber!);
        if (expected.tag === "ConnectionTransientError") {
          expect(closedErr).toBeInstanceOf(ConnectionTransientError);
        } else if (expected.tag === "ConnectionBlockedError") {
          expect(closedErr).toBeInstanceOf(ConnectionBlockedError);
        }
        if (expected.reason !== undefined) {
          expect(closedErr.reason).toBe(expected.reason);
        }
        if (expected.hop !== undefined) {
          expect(closedErr.hop).toBe(expected.hop);
        }
        if (expected.expectSocketCount !== undefined) {
          expect(state.host(box).sockets).toHaveLength(expected.expectSocketCount);
        }
        if (expected.expectProbeFails === true) {
          expect(Exit.isFailure(yield* Effect.exit(ctx.directSession!.probe))).toBe(true);
        }
        if (expected.expectDrainingStreamFails === true) {
          expect(Exit.isFailure(yield* Fiber.join(ctx.drainingStreamFiber!))).toBe(true);
        }
      }),
    );
  },

  expectDirectReadyFailure(
    box: HostRef,
    expected: {
      readonly tag: "ConnectionBlockedError";
      readonly closedReason?: string;
      readonly closedHop?: string;
    },
  ): StoryStep {
    return expectStep(`direct session ready fails on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = getOrCreateBox(state, box);
        const session = ctx.directSession!;
        if (expected.closedReason !== undefined || expected.closedHop !== undefined) {
          expect(Exit.isFailure(yield* Effect.exit(session.ready))).toBe(true);
          const closedErr = yield* Fiber.join(ctx.directClosedFiber!);
          expect(closedErr).toMatchObject({
            _tag: expected.tag,
            ...(expected.closedReason === undefined ? {} : { reason: expected.closedReason }),
            ...(expected.closedHop === undefined ? {} : { hop: expected.closedHop }),
          });
          return;
        }
        expect(yield* Effect.flip(session.ready)).toBeInstanceOf(ConnectionBlockedError);
      }),
    );
  },

  serveCompactThenFullConfig(
    box: HostRef,
    options: {
      readonly fullProviders: ServerConfigType["providers"];
      readonly initialSettings: ServerConfigType["settings"];
    },
  ): StoryStep {
    return doStep(`serve compactSnapshot then full snapshot on ${box.environmentId}`, (state) => {
      const host = state.host(box);
      const compacted = compactProviderModelCapabilities(options.fullProviders);
      let servedFirst = false;
      host.setRpcHandler(WS_METHODS.subscribeServerConfig, ({ socket, request }) =>
        Effect.sync(() => {
          if (!servedFirst) {
            servedFirst = true;
            socket.sendChunk(request.id, [
              compactSnapshotChunk(host.serverConfig, {
                providers: compacted.providers,
                modelCapabilityProfiles: compacted.modelCapabilityProfiles,
                settings: options.initialSettings,
              }),
            ]);
            return;
          }
          socket.sendChunk(request.id, [
            snapshotChunk({ ...host.serverConfig, providers: options.fullProviders }),
          ]);
        }),
      );
    });
  },

  expectConfigRequestPayload(
    box: HostRef,
    options: {
      readonly index?: number;
      readonly match?: Record<string, unknown>;
      readonly without?: ReadonlyArray<string>;
    },
  ): StoryStep {
    return expectStep(`subscribeServerConfig request payload on ${box.environmentId}`, (state) => {
      const ctx = getOrCreateBox(state, box);
      const socket = ctx.directSocket ?? state.host(box).sockets.at(-1)!;
      const req = socket.sentRequests(WS_METHODS.subscribeServerConfig)[options.index ?? 0]!;
      if (options.match !== undefined) {
        expect(req.payload).toMatchObject(options.match);
      }
      for (const forbidden of options.without ?? []) {
        expect(req.payload).not.toHaveProperty(forbidden);
      }
    });
  },

  expectConfigWireRequestCount(box: HostRef, expectedCount: number): StoryStep {
    return expectStep(
      `${box.environmentId} has ${expectedCount} subscribeServerConfig wire request(s)`,
      (state) => {
        const ctx = getOrCreateBox(state, box);
        const socket = ctx.directSocket ?? state.host(box).sockets.at(-1)!;
        expect(socket.sentRequests(WS_METHODS.subscribeServerConfig)).toHaveLength(expectedCount);
      },
    );
  },

  expectInitialConfig(
    box: HostRef,
    label: string,
    check: (config: ServerConfigType) => void,
  ): StoryStep {
    return expectStep(`${box.environmentId} initialConfig: ${label}`, (state) =>
      Effect.gen(function* () {
        const { session } = yield* resolveActiveSessionAndSocket(state, box);
        check(yield* session.initialConfig);
      }),
    );
  },

  collectConfigEvents(
    box: HostRef,
    options: {
      readonly count: number;
      readonly subscribeOptions?: SubscribeServerConfigOptions;
      readonly expectWireRequests?: number;
    },
  ): StoryStep {
    return doStep(`collect ${options.count} config events on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = getOrCreateBox(state, box);
        const { session, socket } = yield* resolveActiveSessionAndSocket(state, box);
        const subscribed = yield* Deferred.make<void>();
        ctx.configCollectFiber = yield* session
          .subscribeServerConfig(options.subscribeOptions)
          .pipe(
            Stream.tap(() => Deferred.succeed(subscribed, undefined)),
            Stream.take(options.count),
            Stream.runCollect,
            Effect.map((items) => Array.from(items)),
            Effect.forkScoped({ startImmediately: true }),
          );
        yield* Deferred.await(subscribed);
        if (options.expectWireRequests !== undefined) {
          expect(socket.sentRequests(WS_METHODS.subscribeServerConfig)).toHaveLength(
            options.expectWireRequests,
          );
        }
      }),
    );
  },

  pushConfigChunks(box: HostRef, events: ReadonlyArray<ServerConfigStreamEventType>): StoryStep {
    return doStep(
      `push ${events.length} server config event(s) on ${box.environmentId}`,
      (state) => {
        const ctx = getOrCreateBox(state, box);
        const socket = ctx.directSocket ?? state.host(box).sockets.at(-1)!;
        const firstReq = socket.sentRequests(WS_METHODS.subscribeServerConfig)[0]!;
        socket.sendChunk(
          firstReq.id,
          events.map((event) => encodeServerConfigStreamEvent(event)),
        );
      },
    );
  },

  expectCollectedConfigEvents(
    box: HostRef,
    label: string,
    check: (events: ReadonlyArray<ServerConfigStreamEventType>) => void,
  ): StoryStep {
    return expectStep(`${box.environmentId} collected config events: ${label}`, (state) =>
      Effect.gen(function* () {
        const ctx = getOrCreateBox(state, box);
        const events = yield* Fiber.join(ctx.configCollectFiber!);
        ctx.configCollectFiber = undefined;
        check(events);
      }),
    );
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
      Effect.gen(function* () {
        const { session } = yield* resolveActiveSessionAndSocket(state, box);
        const replayed = Array.from(
          yield* session
            .subscribeServerConfig(options.subscribeOptions)
            .pipe(Stream.take(options.count), Stream.runCollect),
        );
        check(replayed);
      }),
    );
  },

  expectConfigOptOutRequests(
    box: HostRef,
    optOuts: ReadonlyArray<{
      readonly subscribe: SubscribeServerConfigOptions;
      readonly expectPayload: Record<string, unknown>;
    }>,
  ): StoryStep {
    return expectStep(`opt-out subscriptions open dedicated streams on ${box.environmentId}`, (s) =>
      Effect.gen(function* () {
        const { session, socket } = yield* resolveActiveSessionAndSocket(s, box);
        const reqCountBefore = socket.sentRequests(WS_METHODS.subscribeServerConfig).length;
        for (const optOut of optOuts) {
          const sub = Array.from(
            yield* session
              .subscribeServerConfig(optOut.subscribe)
              .pipe(Stream.take(1), Stream.runCollect),
          );
          expect(sub).toHaveLength(1);
        }
        expect(
          socket
            .sentRequests(WS_METHODS.subscribeServerConfig)
            .slice(reqCountBefore)
            .map((r) => r.payload),
        ).toEqual(optOuts.map((o) => expect.objectContaining(o.expectPayload)));
      }),
    );
  },

  serveForwardCompatSnapshot(
    box: HostRef,
    options: {
      readonly settings: ServerConfigType["settings"];
      readonly keybindings: ReadonlyArray<unknown>;
      readonly issues: ReadonlyArray<unknown>;
      readonly availableEditors: ReadonlyArray<string>;
    },
  ): StoryStep {
    return doStep(`serve forward-compat snapshot on ${box.environmentId}`, (state) => {
      const host = state.host(box);
      host.setRpcHandler(WS_METHODS.subscribeServerConfig, ({ socket, request }) =>
        Effect.sync(() => {
          socket.sendChunk(request.id, [
            {
              version: 1,
              type: "snapshot",
              config: {
                ...encodeServerConfig({ ...host.serverConfig, settings: options.settings }),
                keybindings: options.keybindings,
                issues: options.issues,
                availableEditors: options.availableEditors,
              },
            },
          ]);
        }),
      );
    });
  },

  serveCompactThenFallback(
    box: HostRef,
    options: { readonly provider: ServerConfigType["providers"][number] },
  ): StoryStep {
    return doStep(
      `serve empty compactSnapshot then fallback snapshot on ${box.environmentId}`,
      (s) => {
        const host = s.host(box);
        const ctx = getOrCreateBox(s, box);
        ctx.fallbackPayloads = [];
        let reqSeen = 0;
        host.setRpcHandler(WS_METHODS.subscribeServerConfig, ({ socket, request }) =>
          Effect.sync(() => {
            reqSeen += 1;
            if (reqSeen === 1) {
              socket.sendChunk(request.id, [
                compactSnapshotChunk(host.serverConfig, {
                  providers: [],
                  settings: DEFAULT_SERVER_SETTINGS,
                }),
              ]);
            } else {
              ctx.fallbackPayloads.push(request.payload);
              socket.sendChunk(request.id, [
                snapshotChunk({ ...host.serverConfig, providers: [options.provider] }),
              ]);
            }
          }),
        );
      },
    );
  },

  verifyMissingBaselineFallback(
    box: HostRef,
    options: {
      readonly deltaOpts: SubscribeServerConfigOptions;
      readonly deltaEvent: unknown;
      readonly expectProviderIds: ReadonlyArray<ProviderInstanceId>;
    },
  ): StoryStep {
    return expectStep(
      `missing-baseline delta triggers single fallback on ${box.environmentId}`,
      (s) =>
        Effect.gen(function* () {
          const ctx = getOrCreateBox(s, box);
          const { session, socket } = yield* resolveActiveSessionAndSocket(s, box);
          const firstReq = socket.sentRequests(WS_METHODS.subscribeServerConfig)[0]!;
          const recovered = yield* Deferred.make<ServerConfigType["providers"]>();
          const subFiber = yield* session.subscribeServerConfig(options.deltaOpts).pipe(
            Stream.runForEach((ev) =>
              ev.type === "snapshot" &&
              ev.config.providers.length === options.expectProviderIds.length
                ? Deferred.succeed(recovered, ev.config.providers).pipe(Effect.asVoid)
                : Effect.void,
            ),
            Effect.forkChild,
          );
          yield* Effect.yieldNow;
          socket.sendChunk(firstReq.id, [options.deltaEvent]);
          yield* awaitSocketInterrupt(socket, firstReq.id);
          socket.sendExitSuccess(firstReq.id, null);
          expect((yield* Deferred.await(recovered)).map((p) => p.instanceId)).toEqual(
            options.expectProviderIds,
          );
          expect(ctx.fallbackPayloads).toHaveLength(1);
          expect(ctx.fallbackPayloads[0]).toMatchObject({ modelCapabilityProfiles: true });
          expect(ctx.fallbackPayloads[0]).not.toHaveProperty("providerStatusDeltas");
          expect(ctx.fallbackPayloads[0]).not.toHaveProperty("checkStampDeltas");
          yield* Fiber.interrupt(subFiber);
        }),
    );
  },

  serveWrongEnvironmentSnapshot(box: HostRef, wrongEnvironmentId: string): StoryStep {
    return doStep(
      `serve mismatched environmentId '${wrongEnvironmentId}' on ${box.environmentId}`,
      (s) => {
        const host = s.host(box);
        host.setRpcHandler(WS_METHODS.subscribeServerConfig, ({ socket, request }) =>
          Effect.sync(() => {
            socket.sendChunk(request.id, [
              snapshotChunk({
                ...host.serverConfig,
                environment: {
                  ...host.descriptor,
                  environmentId: EnvironmentId.make(wrongEnvironmentId),
                },
              }),
            ]);
          }),
        );
      },
    );
  },

  serveMalformedConfigSnapshot(box: HostRef): StoryStep {
    return doStep(`serve malformed initial config on ${box.environmentId}`, (state) => {
      state.host(box).setRpcHandler(WS_METHODS.subscribeServerConfig, ({ socket, request }) =>
        Effect.sync(() => {
          socket.sendChunk(request.id, [{ version: 1, type: "snapshot", config: "bad" }]);
        }),
      );
    });
  },

  resetConfigHandler(box: HostRef): StoryStep {
    return doStep(`reset subscribeServerConfig handler on ${box.environmentId}`, (state) => {
      state.host(box).setRpcHandler(WS_METHODS.subscribeServerConfig, undefined);
    });
  },

  sendMalformedConfigUpdate(box: HostRef): StoryStep {
    return doStep(`send malformed post-ready config snapshot on ${box.environmentId}`, (state) => {
      const host = state.host(box);
      const socket = getOrCreateBox(state, box).directSocket ?? host.sockets.at(-1)!;
      const req = socket.sentRequests(WS_METHODS.subscribeServerConfig)[0]!;
      socket.sendChunk(req.id, [
        {
          version: 1,
          type: "snapshot",
          config: { ...encodeServerConfig(host.serverConfig), cwd: 42 },
        },
      ]);
    });
  },

  sendConfigServerInterrupt(box: HostRef): StoryStep {
    return doStep(`send server Interrupt on config stream for ${box.environmentId}`, (state) => {
      const host = state.host(box);
      const socket = getOrCreateBox(state, box).directSocket ?? host.sockets.at(-1)!;
      const req = socket.sentRequests(WS_METHODS.subscribeServerConfig)[0]!;
      socket.sendExitFailure(req.id, [{ _tag: "Interrupt", fiberId: 1 }]);
    });
  },

  openConfigState(
    box: HostRef,
    options: Parameters<typeof makeEnvironmentServerConfigState>[0],
  ): StoryStep {
    return doStep(`open durable server config state on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = getOrCreateBox(state, box);
        ctx.durableConfigState = yield* state
          .registry()
          .run(
            box.environmentId,
            makeEnvironmentServerConfigState(options).pipe(
              Effect.provide(state.storage.makeLayer()),
            ),
          );
      }),
    );
  },

  expectDurableConfig(
    box: HostRef,
    label: string,
    predicate: (config: ServerConfigType) => boolean,
    check: (config: ServerConfigType) => void,
  ): StoryStep {
    return expectStep(`${box.environmentId} durable config: ${label}`, (state) =>
      Effect.gen(function* () {
        const ref = getOrCreateBox(state, box).durableConfigState;
        if (ref === undefined) {
          throw new Error(`Durable config state not opened for '${box.environmentId}'`);
        }
        const matched = yield* awaitRef(ref, (p) => Option.isSome(p) && predicate(p.value.config));
        check(Option.getOrThrow(matched).config);
      }),
    );
  },

  setHostLabel(box: HostRef, label: string): StoryStep {
    return doStep(`set host ${box.environmentId} label to "${label}"`, (state) => {
      const host = state.host(box);
      host.serverConfig = {
        ...host.serverConfig,
        environment: { ...host.descriptor, label },
      };
    });
  },

  sendRawDefect(box: HostRef, message: string): StoryStep {
    return doStep(`send raw Defect frame on ${box.environmentId}`, (state) => {
      state
        .host(box)
        .sockets.at(-1)!
        .sendJson({
          _tag: "Defect",
          defect: encodeDefect(new Error(message)),
        });
    });
  },

  sendConfigAuthError(box: HostRef, message: string): StoryStep {
    return doStep(`send EnvironmentAuthorizationError on ${box.environmentId}`, (state) => {
      const socket = state.host(box).sockets.at(-1)!;
      const req = socket.sentRequests(WS_METHODS.subscribeServerConfig)[0]!;
      socket.sendExitFailure(req.id, authErrorExit(message));
    });
  },

  expectBlockedPermission(box: HostRef): StoryStep {
    return expectStep(`${box.environmentId} blocked with permission error`, (state) =>
      Effect.gen(function* () {
        const blocked = yield* state.awaitState(
          box.environmentId,
          (s) => s.phase === "blocked" && s.lastFailure?.reason === "permission",
          "blocked permission",
        );
        expect(blocked.lastFailure?._tag).toBe("ConnectionBlockedError");
      }),
    );
  },

  Activity: {
    mount(options: {
      readonly clientKind?: "mobile" | "web" | "desktop-renderer" | "unknown";
      readonly clientId: "counting" | string;
    }): StoryStep {
      return doStep(`mount background activity reporter`, (state) =>
        Effect.gen(function* () {
          const actCtx = getStoryContext(state).activity;
          const clientIdEffect =
            options.clientId === "counting"
              ? Effect.sync(() => {
                  actCtx.clientIdCalls += 1;
                  return `mobile-device-${actCtx.clientIdCalls}`;
                })
              : Effect.succeed(options.clientId);
          const activity = makeBackgroundActivity({
            clientKind: options.clientKind ?? "mobile",
            clientId: clientIdEffect,
            appState: state.platform.appState,
          });
          const reporterScope = yield* Scope.make();
          actCtx.activity = activity;
          actCtx.reporterScope = reporterScope;
          yield* Effect.addFinalizer(() =>
            Effect.suspend(() =>
              actCtx.reporterScope === reporterScope
                ? Scope.close(reporterScope, Exit.void).pipe(
                    Effect.andThen(
                      Effect.sync(() => {
                        actCtx.reporterScope = undefined;
                      }),
                    ),
                  )
                : Effect.void,
            ),
          );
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
        Effect.gen(function* () {
          const actCtx = getStoryContext(state).activity;
          if (actCtx.reporterScope !== undefined) {
            const scope = actCtx.reporterScope;
            actCtx.reporterScope = undefined;
            yield* Scope.close(scope, Exit.void);
          }
        }),
      );
    },

    observeVcs(
      target: HostRef | string,
      options: { readonly as: string; readonly cwd: string; readonly includeRemote?: boolean },
    ): StoryStep {
      const envId = resolveEnvId(target);
      return doStep(`observe VCS status '${options.as}' on ${envId}`, (state) =>
        Effect.gen(function* () {
          const activity = requireActivity(state);
          const release = yield* activity.observeSubscription({
            environmentId: envId,
            method: WS_METHODS.subscribeVcsStatus,
            input: {
              cwd: options.cwd,
              ...(options.includeRemote === undefined
                ? {}
                : { includeRemote: options.includeRemote }),
            },
          });
          getStoryContext(state).activity.vcsReleases.set(options.as, release);
        }),
      );
    },

    releaseVcs(...names: ReadonlyArray<string>): StoryStep {
      return doStep(`release VCS observation(s): ${names.join(", ")}`, (state) =>
        Effect.gen(function* () {
          const releases = getStoryContext(state).activity.vcsReleases;
          const toRun: Array<Effect.Effect<void>> = [];
          for (const name of names) {
            const release = releases.get(name);
            if (release === undefined) {
              throw new Error(`No VCS observation named '${name}'`);
            }
            releases.delete(name);
            toRun.push(release);
          }
          yield* Effect.all(toRun);
        }),
      );
    },

    addThrowingListener(name: string): StoryStep {
      return doStep(`attach throwing retained-scopes listener '${name}'`, (state) => {
        const remove = requireActivity(state).onRetainedScopesChange(() => {
          throw new Error("listener failed");
        });
        getStoryContext(state).activity.listeners.set(name, remove);
      });
    },

    removeListener(name: string): StoryStep {
      return doStep(`remove retained-scopes listener '${name}'`, (state) => {
        const listeners = getStoryContext(state).activity.listeners;
        const remove = listeners.get(name);
        if (remove !== undefined) {
          listeners.delete(name);
          remove();
        }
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
        expect(getStoryContext(state).activity.clientIdCalls).toBe(expected);
      });
    },

    setAppState(appState: "active" | "inactive" | "background" | "unknown"): StoryStep {
      return doStep(`appState -> ${appState}`, (state) =>
        Effect.gen(function* () {
          state.platform.appState.set(appState);
          yield* Effect.yieldNow;
        }),
      );
    },

    markReports(box: HostRef): StoryStep {
      return doStep(`mark activity report count on ${box.environmentId}`, (state) => {
        getStoryContext(state).activity.reportMarks.set(
          box.environmentId,
          state.host(box).activityReports.length,
        );
      });
    },

    expectReports(
      box: HostRef,
      label: string,
      check: (
        reports: ReadonlyArray<ClientActivityReportInput>,
        helpers: {
          readonly mark: number;
          readonly sinceMark: ReadonlyArray<ClientActivityReportInput>;
          readonly gapsMsSinceMark: ReadonlyArray<{
            readonly gapMs: number;
            readonly prevTtlMs: number;
          }>;
        },
      ) => void,
    ): StoryStep {
      return expectStep(`${box.environmentId} activity reports: ${label}`, (state) => {
        const reports = state.host(box).activityReports;
        const mark = getStoryContext(state).activity.reportMarks.get(box.environmentId) ?? 0;
        const sinceMark = reports.slice(mark);
        const gapsMsSinceMark: Array<{ readonly gapMs: number; readonly prevTtlMs: number }> = [];
        for (let i = 1; i < sinceMark.length; i += 1) {
          gapsMsSinceMark.push({
            gapMs:
              DateTime.toEpochMillis(sinceMark[i]!.observedAt) -
              DateTime.toEpochMillis(sinceMark[i - 1]!.observedAt),
            prevTtlMs: sinceMark[i - 1]!.ttlMs!,
          });
        }
        check(reports, { mark, sinceMark, gapsMsSinceMark });
      });
    },

    expectImmediateBackgroundReport(box: HostRef, expected: Record<string, unknown>): StoryStep {
      return expectStep(`background transition reports immediately with zero timer`, (state) =>
        Effect.gen(function* () {
          const host = state.host(box);
          const bgSent = yield* Queue.unbounded<ClientActivityReportInput>();
          host.setRpcHandler(WS_METHODS.serverReportClientActivity, ({ socket, request }) =>
            Effect.gen(function* () {
              const decoded = decodeActivityReport(request.payload);
              host.activityReports.push(decoded);
              yield* Queue.offer(bgSent, decoded);
              socket.sendExitSuccess(request.id, null);
            }),
          );
          yield* Effect.gen(function* () {
            state.platform.appState.set("background");
            expect(yield* Queue.take(bgSent)).toMatchObject(expected);
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                host.setRpcHandler(WS_METHODS.serverReportClientActivity, undefined);
              }),
            ),
          );
        }),
      );
    },

    dropAndReconnect(
      box: HostRef,
      options: {
        readonly minGeneration: number;
        readonly whileDisconnected?: ReadonlyArray<StoryStep>;
      },
    ): StoryStep {
      return doStep(
        `drop and reconnect ${box.environmentId} (gen >= ${options.minGeneration})`,
        (state) =>
          Effect.gen(function* () {
            const host = state.host(box);
            yield* waitSocketNotConnecting(host.sockets.at(-1));
            host.endpointBehavior(host.httpBaseUrl).failSocketOpen = true;
            host.dropSockets();
            yield* state.awaitState(box.environmentId, (s) => s.phase === "backoff", "backoff");
            for (const step of options.whileDisconnected ?? []) {
              yield* step.run(state);
            }
            host.endpointBehavior(host.httpBaseUrl).failSocketOpen = false;
            yield* state.registry().retryNow(box.environmentId);
            yield* state.awaitState(
              box.environmentId,
              (s) => s.phase === "connected" && s.generation >= options.minGeneration,
              `reconnected gen ${options.minGeneration}`,
            );
          }),
      );
    },

    recordDeliveries(box: HostRef, initialMode: ActivityDeliveryMode = "normal"): StoryStep {
      return doStep(
        `record activity RPC deliveries on ${box.environmentId} (${initialMode})`,
        (s) => {
          const actCtx = getStoryContext(s).activity;
          const envId = box.environmentId;
          actCtx.deliveryModes.set(envId, initialMode);
          const recordDelivery = (visible: boolean) =>
            Clock.currentTimeMillis.pipe(
              Effect.map((atMs) => {
                actCtx.deliveries.push({ envId, visible, atMs });
              }),
            );
          s.host(box).setRpcHandler(
            WS_METHODS.serverReportClientActivity,
            ({ socket, request, interrupted }) =>
              Effect.gen(function* () {
                const { visible } = decodeActivityReport(request.payload);
                const mode = actCtx.deliveryModes.get(envId) ?? "normal";
                if (mode === "delay-bg-2s" && !visible) {
                  yield* Effect.sleep("2 seconds");
                } else if (mode === "slow-500ms") {
                  yield* Effect.sleep("500 millis");
                } else if (mode === "fail-once" || mode === "fail-always") {
                  const message = mode === "fail-once" ? "transient" : "offline";
                  if (mode === "fail-once") actCtx.deliveryModes.set(envId, "normal");
                  yield* recordDelivery(visible);
                  socket.sendExitFailure(request.id, authErrorExit(message));
                  return;
                } else if (mode === "hang-once") {
                  actCtx.deliveryModes.set(envId, "normal");
                  yield* recordDelivery(visible);
                  return yield* Deferred.await(interrupted);
                }
                yield* recordDelivery(visible);
                socket.sendExitSuccess(request.id, null);
              }),
          );
        },
      );
    },

    setDeliveryMode(box: HostRef, mode: ActivityDeliveryMode): StoryStep {
      return doStep(`set ${box.environmentId} activity mode -> ${mode}`, (state) => {
        getStoryContext(state).activity.deliveryModes.set(box.environmentId, mode);
      });
    },

    awaitWireActivityRequest(
      box: HostRef,
      options: { readonly index: number; readonly expectModeAfter?: ActivityDeliveryMode },
    ): StoryStep {
      return expectStep(`await wire activity RPC #${options.index} on ${box.environmentId}`, (s) =>
        Effect.gen(function* () {
          const req = yield* awaitSocketRequest(s.host(box).sockets.at(-1)!, options.index);
          expect(req.tag).toBe(WS_METHODS.serverReportClientActivity);
          yield* Effect.yieldNow;
          if (options.expectModeAfter !== undefined) {
            expect(getStoryContext(s).activity.deliveryModes.get(box.environmentId)).toBe(
              options.expectModeAfter,
            );
          }
        }),
      );
    },

    markDeliveries(box?: HostRef): StoryStep {
      return doStep(
        box === undefined
          ? "mark total activity deliveries"
          : `mark activity deliveries on ${box.environmentId}`,
        (state) => {
          const actCtx = getStoryContext(state).activity;
          actCtx.totalDeliveriesMark = actCtx.deliveries.length;
          if (box !== undefined) {
            const envEvents = actCtx.deliveries.filter((d) => d.envId === box.environmentId);
            actCtx.deliveryMarks.set(box.environmentId, {
              count: envEvents.length,
              lastAtMs: envEvents.at(-1)?.atMs,
            });
          }
        },
      );
    },

    advanceUntilNextDelivery(box: HostRef, options: { readonly maxSeconds: number }): StoryStep {
      return doStep(`advance until next delivery on ${box.environmentId}`, (state) =>
        Effect.gen(function* () {
          const actCtx = getStoryContext(state).activity;
          const before = actCtx.deliveryMarks.get(box.environmentId)?.count ?? 0;
          const countForBox = () =>
            actCtx.deliveries.filter((d) => d.envId === box.environmentId).length;
          for (let s = 0; s < options.maxSeconds; s += 1) {
            yield* TestClock.adjust("1 second");
            if (countForBox() > before) break;
          }
          expect(countForBox()).toBe(before + 1);
        }),
      );
    },

    expectDeliveries(
      box: HostRef,
      label: string,
      check: (
        events: ReadonlyArray<ActivityDeliveryRecord>,
        helpers: {
          readonly mark: number;
          readonly lastGoodAtMs: number | undefined;
          readonly sinceMark: ReadonlyArray<ActivityDeliveryRecord>;
          readonly visibleSinceMark: ReadonlyArray<boolean>;
          readonly allVisible: ReadonlyArray<boolean>;
        },
      ) => void,
    ): StoryStep {
      return expectStep(`${box.environmentId} activity deliveries: ${label}`, (state) => {
        const actCtx = getStoryContext(state).activity;
        const events = actCtx.deliveries.filter((d) => d.envId === box.environmentId);
        const markEntry = actCtx.deliveryMarks.get(box.environmentId);
        const mark = markEntry?.count ?? 0;
        const sinceMark = events.slice(mark);
        check(events, {
          mark,
          lastGoodAtMs: markEntry?.lastAtMs,
          sinceMark,
          visibleSinceMark: sinceMark.map((d) => d.visible),
          allVisible: events.map((d) => d.visible),
        });
      });
    },

    expectTotalDeliveriesUnchanged(): StoryStep {
      return expectStep("zero further activity deliveries emitted", (state) => {
        const actCtx = getStoryContext(state).activity;
        expect(actCtx.deliveries).toHaveLength(actCtx.totalDeliveriesMark);
      });
    },
  },
};
