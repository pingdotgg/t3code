import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  SERVER_SETTINGS_DEFAULTS_DIGEST,
  ServerConfig,
  ServerConfigStreamEvent,
  UsageLimitSourceId,
  WS_METHODS,
  compactProviderModelCapabilities,
  diffServerSettingsWire,
  encodeSparseServerSettings,
  type ServerConfig as ServerConfigType,
} from "@t3tools/contracts";
import {
  DEFAULT_RESOLVED_KEYBINDINGS,
  KEYBINDINGS_DEFAULTS_DIGEST,
  compileResolvedKeybindingsConfig,
} from "@t3tools/shared/keybindings";
import { splitSocketFrame } from "@t3tools/shared/socketFrameParts";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import {
  BearerConnectionTarget,
  ConnectionBlockedError,
  ConnectionTransientError,
  PrimaryConnectionTarget,
  type PreparedConnection,
} from "../src/connection/model.ts";
import * as EnvironmentSupervisor from "../src/connection/supervisor.ts";
import * as RpcSession from "../src/rpc/session.ts";
import { makeEnvironmentServerConfigState } from "../src/state/server.ts";
import { FakeWebSocket, makeFakeHost } from "../testkit/FakeHost.ts";
import * as Story from "../testkit/story/Story.ts";

const encodeServerConfig = Schema.encodeSync(ServerConfig);
const encodeServerConfigStreamEvent = Schema.encodeSync(ServerConfigStreamEvent);
const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const encodeDefect = Schema.encodeSync(Schema.Defect());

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

const awaitSocketRequest = Effect.fn("RpcSessionStory.awaitSocketRequest")(function* (
  socket: FakeWebSocket,
  index: number,
) {
  for (;;) {
    const req = socket.sentRequests()[index];
    if (req !== undefined) return req;
    yield* Queue.take(socket.sentChanges);
  }
});

const awaitSocketInterrupt = Effect.fn("RpcSessionStory.awaitSocketInterrupt")(function* (
  socket: FakeWebSocket,
  requestId: string | number,
) {
  for (;;) {
    if (socket.sentInterrupts(requestId) > 0) return;
    yield* Queue.take(socket.sentChanges);
  }
});

const exerciseStreamAcks = Effect.fn("RpcSessionStory.exerciseStreamAcks")(function* <A, E>(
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

const activeSession = (state: Story.ClientStoryState, environmentId: EnvironmentId) =>
  state.registry().run(
    environmentId,
    Effect.gen(function* () {
      const sup = yield* EnvironmentSupervisor.EnvironmentSupervisor;
      return Option.getOrThrow(yield* SubscriptionRef.get(sup.session));
    }),
  );

const makeDirectHost = Effect.fn("RpcSessionStory.makeDirectHost")(function* (
  id: string,
  label: string,
  httpBaseUrl: string,
) {
  const host = yield* makeFakeHost({
    environmentId: EnvironmentId.make(id),
    label,
    httpBaseUrl,
  });
  const prepared: PreparedConnection = {
    environmentId: host.environmentId,
    label,
    target: new BearerConnectionTarget({
      environmentId: host.environmentId,
      label,
      connectionId: `conn-${id}`,
    }),
    descriptor: host.descriptor,
    httpBaseUrl: host.httpBaseUrl,
    socketUrl: `${host.wsBaseUrl}/ws`,
    httpAuthorization: null,
  };
  const wsLayer = Layer.succeed(
    Socket.WebSocketConstructor,
    (url) => host.openSocket(url) as unknown as globalThis.WebSocket,
  );
  const makeFactory = (options: RpcSession.RpcSessionOptions = {}) =>
    RpcSession.RpcSessionFactory.pipe(
      Effect.provide(RpcSession.layer(options).pipe(Layer.provide(wsLayer))),
    );
  return { host, prepared, makeFactory };
});

const withSession = <A, E, R>(
  factory: RpcSession.RpcSessionFactory["Service"],
  prepared: PreparedConnection,
  use: (session: RpcSession.RpcSession) => Effect.Effect<A, E, R>,
  clock?: Clock.Clock,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const connect = factory.connect(prepared);
      const session = yield* clock === undefined
        ? connect
        : connect.pipe(Effect.provideService(Clock.Clock, clock));
      return yield* use(session);
    }),
  );

describe("Spec: RPC Session, Wire Protocol, and Server Config Stream", () => {
  it.effect(
    "speaks the real WS RPC wire protocol: handshake, slow 4000 B/s split frames, Ack batching, tracing, telemetry, and keepalive",
    () => {
      const host = Story.Host.define(EnvironmentId.make("rpc-wire-host"), {
        label: "Wire Host",
        httpBaseUrl: "https://wire.example.test",
        capabilities: { repositoryIdentity: true, wsAckWindow: 4 },
      });
      const story = Story.make({ name: "rpc-wire-protocol", hosts: [host] });
      let splitPartCount = 0;

      return story(
        Story.Host.configure(host, "stream splitSocketFrame initial config at 4000 B/s", (h) => {
          const largeConfig = { ...h.serverConfig, cwd: `/workspace/${"🚀".repeat(8_000)}` };
          h.serverConfig = largeConfig;
          h.setRpcHandler(WS_METHODS.subscribeServerConfig, ({ socket, request }) =>
            Effect.gen(function* () {
              const payload = encodeJson({
                _tag: "Chunk",
                requestId: request.id,
                values: [snapshotChunk(largeConfig)],
              });
              const parts = splitSocketFrame(payload, 4_000);
              splitPartCount = parts.length;
              for (const part of parts) {
                yield* Effect.sleep("1 second");
                socket.serverMessage(part);
              }
            }),
          );
        }),
        Story.Client.registerBearer(host, { bearerToken: "wire-token" }),
        Story.do("advance clock while split config downloads at 4000 B/s", (state) =>
          Effect.gen(function* () {
            const socket = yield* state.host(host).awaitSocket(0);
            expect(socket.url).toContain("frameParts=1");
            expect(socket.url).toContain("ackWindow=");
            for (let i = 0; i < 20; i++) {
              yield* TestClock.adjust("1 second");
              if ((yield* state.currentState(host.environmentId))?.phase === "connected") break;
            }
            expect(splitPartCount).toBeGreaterThan(4);
            expect((yield* state.currentState(host.environmentId))?.phase).toBe("connected");
            expect((yield* state.currentServerConfig(host.environmentId))?.cwd).toContain("🚀");
          }),
        ),
        Story.do(
          "verifies tracing, wsAckWindow batching vs 1-for-1 terminal streams, burst recovery, and telemetry",
          (state) =>
            Effect.gen(function* () {
              const h = state.host(host);
              const socket = h.sockets[0]!;
              const configReq = socket.sentRequests(WS_METHODS.subscribeServerConfig)[0]!;
              expect(socket.sentAcks(configReq.id)).toHaveLength(0);

              const session = yield* activeSession(state, host.environmentId);

              const framesBefore = yield* session.inboundFrames;
              socket.sendPong();
              yield* Effect.yieldNow;
              expect(yield* session.inboundFrames).toBe(framesBefore + 1);

              h.setProbeBehavior({ mode: "ok", delay: "50 millis" });
              expect(yield* session.awaitingReply).toBe(false);
              const probeFiber = yield* session.probe.pipe(
                Effect.withSpan("test.caller"),
                Effect.forkChild,
              );
              yield* Effect.yieldNow;
              yield* Effect.yieldNow;
              expect(yield* session.awaitingReply).toBe(true);
              const probeReq = socket.sentRequests(WS_METHODS.serverProbe).at(-1)!;
              expect(typeof probeReq.traceId).toBe("string");
              expect(typeof probeReq.spanId).toBe("string");
              expect(typeof probeReq.sampled).toBe("boolean");
              yield* TestClock.adjust("60 millis");
              yield* Fiber.join(probeFiber);
              expect(yield* session.awaitingReply).toBe(false);
              h.setProbeBehavior({ mode: "ok" });

              // wsAckWindow=4 batches 16 count-windowed chunks into 4 Acks.
              h.setRpcHandler(WS_METHODS.subscribeServerConfig, () => Effect.void);
              const batchedAcks = yield* exerciseStreamAcks(
                socket,
                session.client[WS_METHODS.subscribeServerConfig]({ omitKeybindings: true }),
                Array.from({ length: 16 }, () => KEYBINDINGS_EMPTY_EVENT),
              );
              expect(batchedAcks).toBe(4);

              // Byte-windowed terminalAttach & terminalObserve stay 1-for-1 Ack per chunk.
              for (const terminalStream of [
                session.client[WS_METHODS.terminalAttach]({
                  threadId: "thread-1",
                  terminalId: "default",
                }),
                session.client[WS_METHODS.terminalObserve]({
                  threadId: "thread-1",
                  terminalId: "default",
                }),
              ]) {
                yield* exerciseStreamAcks(
                  socket,
                  terminalStream,
                  ["hello", "x".repeat(40 * 1024)].map((data) => ({
                    type: "output",
                    threadId: "thread-1",
                    terminalId: "default",
                    data,
                  })),
                  (idx, ackCount) => {
                    expect(ackCount).toBe(idx + 1);
                  },
                );
              }

              // 64-chunk burst interrupted while consumer is blocked must not wedge probe.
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
              for (let i = 0; i < 64; i++) {
                socket.sendChunk(burstReq.id, [KEYBINDINGS_EMPTY_EVENT]);
              }
              yield* Deferred.await(consuming);
              yield* Fiber.interrupt(burstFiber);
              yield* session.probe;
            }),
        ),
        Story.do(
          "verifies legacy 1-for-1 acks, ping suppression, 15s silence timeout, throttled clock probe, and scope close",
          () =>
            Effect.gen(function* () {
              const {
                host: legacyHost,
                prepared,
                makeFactory,
              } = yield* makeDirectHost(
                "rpc-legacy-host",
                "Legacy Host",
                "https://legacy-rpc.example.test",
              );
              const factory = yield* makeFactory();

              yield* withSession(factory, prepared, (session) =>
                Effect.gen(function* () {
                  yield* session.ready;
                  const socket = legacyHost.sockets[0]!;
                  yield* TestClock.adjust(0);

                  // Legacy server without wsAckWindow sends 1 Ack per chunk.
                  legacyHost.setRpcHandler(WS_METHODS.subscribeServerConfig, () => Effect.void);
                  const legacyAcks = yield* exerciseStreamAcks(
                    socket,
                    session.client[WS_METHODS.subscribeServerConfig]({ omitKeybindings: true }),
                    Array.from({ length: 4 }, () => KEYBINDINGS_EMPTY_EVENT),
                  );
                  expect(legacyAcks).toBe(4);

                  // Active traffic suppresses Pings; 5s idle pings; 15s silence closes with transport error.
                  legacyHost.endpointBehavior(legacyHost.httpBaseUrl).suppressPong = true;
                  const closedFiber = yield* Effect.forkChild(Effect.flip(session.closed));
                  const pingsBefore = socket.sentPings();
                  for (let tick = 0; tick < 5; tick++) {
                    yield* TestClock.adjust("4 seconds");
                    socket.sendPong();
                    yield* TestClock.adjust(0);
                  }
                  expect(socket.sentPings()).toBe(pingsBefore);

                  yield* TestClock.adjust("5 seconds");
                  expect(socket.sentPings()).toBe(pingsBefore + 1);
                  socket.sendPong();
                  yield* TestClock.adjust(0);
                  expect(closedFiber.pollUnsafe()).toBeUndefined();

                  const activeStreamFiber = yield* session.client[WS_METHODS.subscribeServerConfig](
                    { omitKeybindings: true },
                  ).pipe(Stream.runDrain, Effect.exit, Effect.forkChild);
                  yield* TestClock.adjust("15 seconds");
                  const closedErr = yield* Fiber.join(closedFiber);
                  expect(closedErr).toBeInstanceOf(ConnectionTransientError);
                  expect(closedErr.reason).toBe("transport");
                  expect(legacyHost.sockets).toHaveLength(1);
                  expect(Exit.isFailure(yield* Effect.exit(session.probe))).toBe(true);
                  expect(Exit.isFailure(yield* Fiber.join(activeStreamFiber))).toBe(true);
                }),
              );

              // Throttled clock (+16s delay on 10s pingInterval) probes instead of dropping, then enforces timeout.
              legacyHost.setRpcHandler(WS_METHODS.subscribeServerConfig, undefined);
              const baseClock = yield* Clock.Clock;
              let extraSleepDelayMs = 0;
              const throttledClock: Clock.Clock = {
                ...baseClock,
                sleep: (duration) => {
                  const millis = Duration.toMillis(duration);
                  if (extraSleepDelayMs > 0 && Number.isFinite(millis)) {
                    const extra = extraSleepDelayMs;
                    extraSleepDelayMs = 0;
                    return baseClock.sleep(Duration.millis(millis + extra));
                  }
                  return baseClock.sleep(duration);
                },
              };
              const throttledFactory = yield* makeFactory({ pingInterval: "10 seconds" });
              yield* withSession(
                throttledFactory,
                prepared,
                (session) =>
                  Effect.gen(function* () {
                    yield* session.ready;
                    const s2 = legacyHost.sockets[1]!;
                    const s2Closed = yield* Effect.forkChild(Effect.flip(session.closed));
                    yield* TestClock.adjust(0);

                    yield* TestClock.adjust("7 seconds");
                    s2.sendPong();
                    yield* TestClock.adjust(0);
                    extraSleepDelayMs = 16_000;
                    yield* TestClock.adjust("3 seconds");
                    expect(s2.sentPings()).toBe(0);

                    // Waking 26s after last frame with no ping sent yet probes without dropping.
                    yield* TestClock.adjust("23 seconds");
                    expect(s2.sentPings()).toBe(1);
                    expect(s2Closed.pollUnsafe()).toBeUndefined();

                    s2.sendPong();
                    yield* TestClock.adjust(0);
                    yield* TestClock.adjust("9 seconds");
                    expect(s2.sentPings()).toBe(1);
                    yield* TestClock.adjust("1 second");
                    expect(s2.sentPings()).toBe(2);
                    yield* TestClock.adjust("4999 millis");
                    expect(s2Closed.pollUnsafe()).toBeUndefined();
                    yield* TestClock.adjust("1 millis");
                    expect((yield* Fiber.join(s2Closed)).reason).toBe("transport");
                  }),
                throttledClock,
              );

              // Scope release closes an open WebSocket cleanly.
              let openedSocket: FakeWebSocket | undefined;
              yield* withSession(factory, prepared, (session) =>
                Effect.gen(function* () {
                  yield* session.ready;
                  openedSocket = legacyHost.sockets.at(-1)!;
                  expect(openedSocket.readyState).toBe(FakeWebSocket.OPEN);
                }),
              );
              expect(openedSocket?.readyState).toBe(FakeWebSocket.CLOSED);
            }),
        ),
      );
    },
  );

  it.effect(
    "multiplexes server config, expands compact snapshots and deltas, filters unknown members, and recovers from missing baselines or fatal failures",
    () => {
      const compactHost = Story.Host.define(EnvironmentId.make("rpc-compact-host"), {
        label: "Compact Host",
        httpBaseUrl: "https://compact.example.test",
      });
      const durableHost = Story.Host.define(EnvironmentId.make("rpc-durable-host"), {
        label: "Durable Host",
        httpBaseUrl: "https://durable.example.test",
      });

      const story = Story.make({
        name: "rpc-server-config-multiplex",
        hosts: [compactHost, durableHost],
        connection: COMPACT_CONFIG_OPTS,
      });

      const sharedDescriptors = [
        {
          id: "effort",
          label: "Effort",
          type: "select" as const,
          currentValue: "high",
          options: [
            { id: "low", label: "Low" },
            { id: "high", label: "High", isDefault: true },
          ],
        },
      ];
      const fullProviders: ServerConfigType["providers"] = [
        {
          ...TEST_PROVIDER,
          usageLimits: {
            checkedAt: T0,
            windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 10 }],
          },
          models: [
            {
              slug: "gpt-a",
              name: "GPT A",
              isCustom: false,
              capabilities: { optionDescriptors: sharedDescriptors },
            },
            {
              slug: "gpt-b",
              name: "GPT B",
              isCustom: false,
              capabilities: { optionDescriptors: sharedDescriptors },
            },
          ],
        },
      ];
      const compacted = compactProviderModelCapabilities(fullProviders);
      const initialSettings = { ...DEFAULT_SERVER_SETTINGS, idleCompaction: "onReturn" as const };
      const nextSettings = { ...initialSettings, defaultAutoPull: true };
      const overrideRule = compileResolvedKeybindingsConfig([
        { key: "mod+alt+k", command: "terminal.toggle" },
      ]);

      return story(
        Story.Host.configure(compactHost, "serve compactSnapshot with capability profiles", (h) => {
          let servedFirst = false;
          h.setRpcHandler(WS_METHODS.subscribeServerConfig, ({ socket, request }) =>
            Effect.sync(() => {
              if (!servedFirst) {
                servedFirst = true;
                socket.sendChunk(request.id, [
                  compactSnapshotChunk(h.serverConfig, {
                    providers: compacted.providers,
                    modelCapabilityProfiles: compacted.modelCapabilityProfiles,
                    settings: initialSettings,
                  }),
                ]);
                return;
              }
              socket.sendChunk(request.id, [
                snapshotChunk({ ...h.serverConfig, providers: fullProviders }),
              ]);
            }),
          );
        }),
        Story.Client.registerBearer(compactHost, { bearerToken: "compact-token" }),
        Story.Client.awaitConnected(compactHost, { minGeneration: 1 }),
        Story.do(
          "verifies compact expansion, live merges, replay, empty usageLimitSources removal, and opt-outs",
          (state) =>
            Effect.gen(function* () {
              const socket = state.host(compactHost).sockets[0]!;
              const firstReq = socket.sentRequests(WS_METHODS.subscribeServerConfig)[0]!;
              expect(firstReq.payload).toMatchObject({
                ...COMPACT_CONFIG_OPTS,
                keybindingsDefaultsDigest: KEYBINDINGS_DEFAULTS_DIGEST,
                settingsDefaultsDigest: SERVER_SETTINGS_DEFAULTS_DIGEST,
                workspaceSnapshotsOnDemand: true,
                discoveryDeltas: true,
                checkStampDeltas: true,
              });

              const session = yield* activeSession(state, compactHost.environmentId);
              const initial = yield* session.initialConfig;
              expect(initial.keybindings).toEqual(DEFAULT_RESOLVED_KEYBINDINGS);
              expect(initial.providers).toEqual(fullProviders);
              expect(initial.settings).toEqual(initialSettings);

              const subscribed = yield* Deferred.make<void>();
              const liveFiber = yield* session.subscribeServerConfig(COMPACT_CONFIG_OPTS).pipe(
                Stream.tap(() => Deferred.succeed(subscribed, undefined)),
                Stream.take(6),
                Stream.runCollect,
                Effect.forkChild,
              );
              yield* Deferred.await(subscribed);
              expect(socket.sentRequests(WS_METHODS.subscribeServerConfig)).toHaveLength(1);

              socket.sendChunk(firstReq.id, [
                encodeServerConfigStreamEvent({
                  version: 1,
                  type: "settingsPatched",
                  payload: diffServerSettingsWire(initialSettings, nextSettings),
                }),
                encodeServerConfigStreamEvent({
                  version: 1,
                  type: "keybindingsUpdated",
                  payload: { keybindings: overrideRule, issues: [], overridesOnly: true },
                }),
                encodeServerConfigStreamEvent({
                  version: 1,
                  type: "usageLimitSourcesUpdated",
                  payload: {
                    sources: [
                      {
                        id: UsageLimitSourceId.make("proxy"),
                        kind: "cliproxy",
                        label: "Proxy",
                        checkedAt: T0,
                        accounts: [
                          {
                            id: "acc-1",
                            driver: TEST_PROVIDER.driver,
                            usageLimits: {
                              checkedAt: T0,
                              windows: [
                                { id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 25 },
                              ],
                            },
                          },
                        ],
                      },
                    ],
                  },
                }),
                encodeServerConfigStreamEvent({
                  version: 1,
                  type: "checkStampsUpdated",
                  payload: {
                    providers: [
                      {
                        instanceId: TEST_PROVIDER.instanceId,
                        checkedAt: T1,
                        usageLimitsCheckedAt: T1,
                      },
                    ],
                    usageLimitSources: [
                      {
                        id: UsageLimitSourceId.make("proxy"),
                        checkedAt: T1,
                        accounts: [{ index: 0, id: "acc-1", checkedAt: T1 }],
                      },
                    ],
                  },
                }),
                encodeServerConfigStreamEvent({
                  version: 1,
                  type: "discoveryUpdated",
                  payload: {
                    directEndpoints: [{ httpBaseUrl: "http://192.168.1.99:3773", kind: "lan" }],
                  },
                }),
              ]);

              const live = Array.from(yield* Fiber.join(liveFiber));
              expect(live.map((e) => e.type)).toEqual([
                "snapshot",
                "settingsUpdated",
                "keybindingsUpdated",
                "usageLimitSourcesUpdated",
                "checkStampsUpdated",
                "discoveryUpdated",
              ]);
              if (live[1]?.type === "settingsUpdated") {
                expect(live[1].payload.settings).toEqual(nextSettings);
              }
              if (live[2]?.type === "keybindingsUpdated") {
                expect(live[2].payload.keybindings).toHaveLength(
                  DEFAULT_RESOLVED_KEYBINDINGS.length,
                );
                expect(
                  live[2].payload.keybindings.filter((r) => r.command === "terminal.toggle"),
                ).toEqual(overrideRule);
              }

              const replayTwo = () =>
                session
                  .subscribeServerConfig(COMPACT_CONFIG_OPTS)
                  .pipe(Stream.take(2), Stream.runCollect, Effect.map(Array.from));

              const replayed = yield* replayTwo();
              expect(replayed[0]).toMatchObject({
                type: "snapshot",
                config: {
                  settings: nextSettings,
                  providers: [
                    { instanceId: "codex", checkedAt: T1, usageLimits: { checkedAt: T1 } },
                  ],
                  directEndpoints: [{ httpBaseUrl: "http://192.168.1.99:3773", kind: "lan" }],
                },
              });
              expect(replayed[1]).toMatchObject({
                type: "usageLimitSourcesUpdated",
                payload: {
                  sources: [
                    {
                      id: "proxy",
                      checkedAt: T1,
                      accounts: [{ id: "acc-1", usageLimits: { checkedAt: T1 } }],
                    },
                  ],
                },
              });

              // Clearing usageLimitSources to [] replays empty removal.
              socket.sendChunk(firstReq.id, [
                encodeServerConfigStreamEvent({
                  version: 1,
                  type: "usageLimitSourcesUpdated",
                  payload: { sources: [] },
                }),
              ]);
              yield* Effect.yieldNow;
              expect((yield* replayTwo())[1]).toEqual({
                version: 1,
                type: "usageLimitSourcesUpdated",
                payload: { sources: [] },
              });

              // Explicit false opt-outs open dedicated subscriptions with exact payload flags.
              const reqCountBeforeOptOuts = socket.sentRequests(
                WS_METHODS.subscribeServerConfig,
              ).length;
              for (const optOut of [
                { discoveryDeltas: false as const },
                { checkStampDeltas: false as const },
              ]) {
                const sub = yield* session
                  .subscribeServerConfig(optOut)
                  .pipe(Stream.take(1), Stream.runCollect, Effect.map(Array.from));
                expect(sub).toHaveLength(1);
              }
              expect(
                socket
                  .sentRequests(WS_METHODS.subscribeServerConfig)
                  .slice(reqCountBeforeOptOuts)
                  .map((r) => r.payload),
              ).toEqual([
                expect.objectContaining({ discoveryDeltas: false, checkStampDeltas: true }),
                expect.objectContaining({ discoveryDeltas: true, checkStampDeltas: false }),
              ]);
            }),
        ),
        Story.do(
          "handles forward-compat filtering, missing-baseline delta fallback, error classification, and per-target environmentThemes",
          () =>
            Effect.gen(function* () {
              const {
                host: edgeHost,
                prepared,
                makeFactory,
              } = yield* makeDirectHost("rpc-edge-host", "Edge Host", "https://edge.example.test");

              // 1. Forward-compat filtering & verbatim server settings on plain snapshot.
              const shortcut = compileResolvedKeybindingsConfig([
                { key: "mod+j", command: "terminal.toggle" },
              ])[0]!.shortcut;
              const serverCustomSettings = { ...DEFAULT_SERVER_SETTINGS, defaultAutoPull: true };
              edgeHost.setRpcHandler(WS_METHODS.subscribeServerConfig, ({ socket, request }) =>
                Effect.sync(() => {
                  socket.sendChunk(request.id, [
                    {
                      version: 1,
                      type: "snapshot",
                      config: {
                        ...encodeServerConfig({
                          ...edgeHost.serverConfig,
                          settings: serverCustomSettings,
                        }),
                        keybindings: [
                          { command: "someFuture.toggle", shortcut },
                          { command: "terminal.toggle", shortcut },
                        ],
                        issues: [{ kind: "keybindings.future-issue", message: "Newer server" }],
                        availableEditors: ["some-future-editor", "zed"],
                      },
                    },
                  ]);
                }),
              );
              const deltaOpts = {
                keybindingsOverridesOnly: true,
                modelCapabilityProfiles: true,
                sparseSettings: true,
                providerStatusDeltas: true,
              } as const;
              const deltaFactory = yield* makeFactory(deltaOpts);
              yield* withSession(deltaFactory, prepared, (session) =>
                Effect.gen(function* () {
                  yield* session.ready;
                  const cfg = yield* session.initialConfig;
                  expect(cfg.keybindings).toEqual([{ command: "terminal.toggle", shortcut }]);
                  expect(cfg.issues).toEqual([]);
                  expect(cfg.availableEditors).toEqual(["zed"]);
                  expect(cfg.settings).toEqual(serverCustomSettings);
                }),
              );

              // 2. Missing-baseline providerStatusDeltas & checkStampsUpdated single same-socket fallback.
              const { models: _m, ...missingBaselineDelta } = TEST_PROVIDER;
              const missingBaselineEvents = [
                {
                  version: 1,
                  type: "providerStatusDeltas",
                  payload: { providers: [missingBaselineDelta] },
                },
                {
                  version: 1,
                  type: "checkStampsUpdated",
                  payload: {
                    providers: [{ instanceId: TEST_PROVIDER.instanceId, checkedAt: T1 }],
                  },
                },
              ];
              for (const deltaEvent of missingBaselineEvents) {
                let reqSeen = 0;
                const fallbackPayloads: Array<unknown> = [];
                edgeHost.setRpcHandler(WS_METHODS.subscribeServerConfig, ({ socket, request }) =>
                  Effect.sync(() => {
                    reqSeen += 1;
                    if (reqSeen === 1) {
                      socket.sendChunk(request.id, [
                        compactSnapshotChunk(edgeHost.serverConfig, {
                          providers: [],
                          settings: DEFAULT_SERVER_SETTINGS,
                        }),
                      ]);
                    } else {
                      fallbackPayloads.push(request.payload);
                      socket.sendChunk(request.id, [
                        snapshotChunk({ ...edgeHost.serverConfig, providers: [TEST_PROVIDER] }),
                      ]);
                    }
                  }),
                );
                yield* withSession(deltaFactory, prepared, (session) =>
                  Effect.gen(function* () {
                    yield* session.ready;
                    const dSocket = edgeHost.sockets.at(-1)!;
                    const firstReq = dSocket.sentRequests(WS_METHODS.subscribeServerConfig)[0]!;
                    const recovered = yield* Deferred.make<ServerConfigType["providers"]>();
                    const subFiber = yield* session.subscribeServerConfig(deltaOpts).pipe(
                      Stream.runForEach((ev) =>
                        ev.type === "snapshot" && ev.config.providers.length === 1
                          ? Deferred.succeed(recovered, ev.config.providers).pipe(Effect.asVoid)
                          : Effect.void,
                      ),
                      Effect.forkChild,
                    );
                    yield* Effect.yieldNow;
                    dSocket.sendChunk(firstReq.id, [deltaEvent]);
                    yield* awaitSocketInterrupt(dSocket, firstReq.id);
                    dSocket.sendExitSuccess(firstReq.id, null);
                    expect((yield* Deferred.await(recovered)).map((p) => p.instanceId)).toEqual([
                      TEST_PROVIDER.instanceId,
                    ]);
                    expect(fallbackPayloads).toHaveLength(1);
                    expect(fallbackPayloads[0]).toMatchObject({ modelCapabilityProfiles: true });
                    expect(fallbackPayloads[0]).not.toHaveProperty("providerStatusDeltas");
                    expect(fallbackPayloads[0]).not.toHaveProperty("checkStampDeltas");
                    yield* Fiber.interrupt(subFiber);
                  }),
                );
              }

              // 3. Mismatched envId, malformed config before/after readiness, and server Interrupt.
              const baseFactory = yield* makeFactory();
              edgeHost.setRpcHandler(WS_METHODS.subscribeServerConfig, ({ socket, request }) =>
                Effect.sync(() => {
                  socket.sendChunk(request.id, [
                    snapshotChunk({
                      ...edgeHost.serverConfig,
                      environment: {
                        ...edgeHost.descriptor,
                        environmentId: EnvironmentId.make("wrong-env-id"),
                      },
                    }),
                  ]);
                }),
              );
              yield* withSession(baseFactory, prepared, (session) =>
                Effect.gen(function* () {
                  expect(yield* Effect.flip(session.ready)).toBeInstanceOf(ConnectionBlockedError);
                }),
              );

              edgeHost.setRpcHandler(WS_METHODS.subscribeServerConfig, ({ socket, request }) =>
                Effect.sync(() => {
                  socket.sendChunk(request.id, [{ version: 1, type: "snapshot", config: "bad" }]);
                }),
              );
              yield* withSession(baseFactory, prepared, (session) =>
                Effect.gen(function* () {
                  expect(Exit.isFailure(yield* Effect.exit(session.ready))).toBe(true);
                  expect(yield* Effect.flip(session.closed)).toMatchObject({
                    _tag: "ConnectionBlockedError",
                    reason: "unsupported",
                    hop: "server",
                  });
                }),
              );

              edgeHost.setRpcHandler(WS_METHODS.subscribeServerConfig, undefined);
              const triggerPostReadyFailure = (
                trigger: (socket: FakeWebSocket, requestId: string | number) => void,
              ) =>
                withSession(baseFactory, prepared, (session) =>
                  Effect.gen(function* () {
                    yield* session.ready;
                    const s = edgeHost.sockets.at(-1)!;
                    const req = s.sentRequests(WS_METHODS.subscribeServerConfig)[0]!;
                    const closed = yield* Effect.forkChild(Effect.flip(session.closed));
                    trigger(s, req.id);
                    return yield* Fiber.join(closed);
                  }),
                );

              expect(
                yield* triggerPostReadyFailure((s, reqId) =>
                  s.sendChunk(reqId, [
                    {
                      version: 1,
                      type: "snapshot",
                      config: { ...encodeServerConfig(edgeHost.serverConfig), cwd: 42 },
                    },
                  ]),
                ),
              ).toMatchObject({
                _tag: "ConnectionTransientError",
                reason: "remote-unavailable",
                hop: "server",
              });

              const interruptErr = yield* triggerPostReadyFailure((s, reqId) =>
                s.sendExitFailure(reqId, [{ _tag: "Interrupt", fiberId: 1 }]),
              );
              expect(interruptErr).toBeInstanceOf(ConnectionTransientError);
              expect(interruptErr.reason).toBe("remote-unavailable");

              // 4. Per-target environmentThemes predicate requests on primary, omits on bearer, shares stream.
              const themedFactory = yield* makeFactory({
                environmentThemes: (target) => target._tag === "PrimaryConnectionTarget",
              });
              const primaryPrepared: PreparedConnection = {
                ...prepared,
                target: new PrimaryConnectionTarget({
                  environmentId: edgeHost.environmentId,
                  label: "Primary Edge",
                  httpBaseUrl: edgeHost.httpBaseUrl,
                  wsBaseUrl: edgeHost.wsBaseUrl,
                }),
              };
              yield* withSession(themedFactory, primaryPrepared, (session) =>
                Effect.gen(function* () {
                  yield* session.ready;
                  expect(
                    edgeHost.sockets.at(-1)!.sentRequests(WS_METHODS.subscribeServerConfig)[0]
                      ?.payload,
                  ).toMatchObject({ environmentThemes: true });
                }),
              );
              yield* withSession(themedFactory, prepared, (session) =>
                Effect.gen(function* () {
                  yield* session.ready;
                  const s = edgeHost.sockets.at(-1)!;
                  expect(
                    s.sentRequests(WS_METHODS.subscribeServerConfig)[0]?.payload,
                  ).not.toHaveProperty("environmentThemes");
                  expect(
                    Option.isSome(yield* session.subscribeServerConfig().pipe(Stream.runHead)),
                  ).toBe(true);
                  expect(s.sentRequests(WS_METHODS.subscribeServerConfig)).toHaveLength(1);
                }),
              );
            }),
        ),
        Story.Client.registerBearer(durableHost, { bearerToken: "durable-token" }),
        Story.Client.awaitConnected(durableHost, { minGeneration: 1 }),
        Story.do(
          "keeps durable makeEnvironmentServerConfigState alive across Defect and EnvironmentAuthorizationError reconnects",
          (state) =>
            Effect.gen(function* () {
              const dHost = state.host(durableHost);
              const configState = yield* state
                .registry()
                .run(
                  durableHost.environmentId,
                  makeEnvironmentServerConfigState(COMPACT_CONFIG_OPTS).pipe(
                    Effect.provide(state.storage.makeLayer()),
                  ),
                );
              const awaitConfig = (pred: (cfg: ServerConfigType) => boolean) =>
                Story.awaitRef(configState, (p) => Option.isSome(p) && pred(p.value.config)).pipe(
                  Effect.map((p) => Option.getOrThrow(p).config),
                );

              const firstThemes = [
                {
                  id: "first-theme",
                  name: "First theme",
                  appearance: "dark" as const,
                  canvas: "#111111",
                  accent: "#ffffff",
                },
              ];
              dHost.pushServerConfig({
                version: 1,
                type: "environmentThemesUpdated",
                payload: { themes: firstThemes },
              });
              expect(
                (yield* awaitConfig((c) => c.environmentThemes?.[0]?.id === "first-theme"))
                  .environmentThemes,
              ).toEqual(firstThemes);

              // Defect on config stream triggers backoff -> reconnect preserving themes.
              dHost.serverConfig = {
                ...dHost.serverConfig,
                environment: { ...dHost.descriptor, label: "Recovered After Defect" },
              };
              dHost.sockets.at(-1)!.sendJson({
                _tag: "Defect",
                defect: encodeDefect(new Error("config stream died")),
              });
              yield* state.awaitState(
                durableHost.environmentId,
                (s) => s.phase === "backoff",
                "durable backoff",
              );
              yield* TestClock.adjust("5 seconds");
              yield* state.awaitState(
                durableHost.environmentId,
                (s) => s.phase === "connected" && s.generation >= 2,
                "durable reconnected",
              );
              expect(
                (yield* awaitConfig((c) => c.environment.label === "Recovered After Defect"))
                  .environmentThemes,
              ).toEqual(firstThemes);

              // EnvironmentAuthorizationError blocks with permission; retryNow reconnects preserving themes.
              const dSocket2 = dHost.sockets.at(-1)!;
              const dReq2 = dSocket2.sentRequests(WS_METHODS.subscribeServerConfig)[0]!;
              dHost.serverConfig = {
                ...dHost.serverConfig,
                environment: { ...dHost.descriptor, label: "Recovered After Auth Error" },
              };
              dSocket2.sendExitFailure(dReq2.id, authErrorExit("config subscription rejected"));
              const blocked = yield* state.awaitState(
                durableHost.environmentId,
                (s) => s.phase === "blocked" && s.lastFailure?.reason === "permission",
                "blocked permission",
              );
              expect(blocked.lastFailure?._tag).toBe("ConnectionBlockedError");
              yield* state.registry().retryNow(durableHost.environmentId);
              yield* TestClock.adjust("100 millis");
              expect(
                (yield* awaitConfig((c) => c.environment.label === "Recovered After Auth Error"))
                  .environmentThemes,
              ).toEqual(firstThemes);
            }),
        ),
      );
    },
  );
});
