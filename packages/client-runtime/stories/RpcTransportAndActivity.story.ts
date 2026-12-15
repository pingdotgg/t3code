import {
  ClientActivityReportInput,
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
  type ServerConfigStreamEvent as ServerConfigStreamEventType,
} from "@t3tools/contracts";
import {
  DEFAULT_RESOLVED_KEYBINDINGS,
  KEYBINDINGS_DEFAULTS_DIGEST,
  compileResolvedKeybindingsConfig,
} from "@t3tools/shared/keybindings";
import { splitSocketFrame } from "@t3tools/shared/socketFrameParts";
import { describe, expect, it } from "@effect/vitest";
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
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
} from "../src/connection/catalog.ts";
import {
  BearerConnectionTarget,
  ConnectionBlockedError,
  ConnectionTransientError,
  PrimaryConnectionTarget,
  type PreparedConnection,
} from "../src/connection/model.ts";
import * as EnvironmentRegistry from "../src/connection/registry.ts";
import * as EnvironmentSupervisor from "../src/connection/supervisor.ts";
import { makeBackgroundActivity } from "../src/rpc/backgroundActivity.ts";
import * as RpcSession from "../src/rpc/session.ts";
import { makeEnvironmentServerConfigState } from "../src/state/server.ts";
import { FakeWebSocket, makeFakeHost } from "../testkit/FakeHost.ts";
import * as Story from "../testkit/story/Story.ts";

const makeBearerReg = (
  environmentId: EnvironmentId,
  label: string,
  httpBaseUrl: string,
  token: string,
) => {
  const connectionId = `bearer:${environmentId}`;
  const wsBaseUrl = httpBaseUrl.replace(/^http/, "ws");
  return new BearerConnectionRegistration({
    target: new BearerConnectionTarget({ environmentId, label, connectionId }),
    profile: new BearerConnectionProfile({
      connectionId,
      environmentId,
      label,
      httpBaseUrl,
      wsBaseUrl,
    }),
    credential: new BearerConnectionCredential({ token }),
  });
};

const encodeServerConfig = Schema.encodeSync(ServerConfig);
const encodeServerConfigStreamEvent = Schema.encodeSync(ServerConfigStreamEvent);
const decodeActivityReport = Schema.decodeUnknownSync(
  Schema.toCodecJson(ClientActivityReportInput),
);
const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const encodeDefect = Schema.encodeSync(Schema.Defect());

const TEST_PROVIDER: ServerConfigType["providers"][number] = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-04-10T00:00:00.000Z",
  models: [{ slug: "gpt-a", name: "GPT A", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
};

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

describe("Spec: RPC Transport, Wire Protocol, Server Config, and Background Activity", () => {
  it.effect(
    "speaks the real WS RPC wire protocol: handshake, slow 4000 B/s split frames, Ack batching, tracing, telemetry, and keepalive",
    () => {
      const host = Story.Host.define(EnvironmentId.make("rpc-wire-host"), {
        label: "Wire Host",
        httpBaseUrl: "https://wire.example.test",
        capabilities: { repositoryIdentity: true, wsAckWindow: 4 },
      });

      const story = Story.make({
        name: "rpc-wire-protocol",
        hosts: [host],
      });

      return story(
        // 1. Large multi-byte UTF-8 splitSocketFrame initial config arriving at 4000 bytes/sec
        // connects cleanly without tripping handshake timeout.
        Story.Host.configure(
          host,
          "stream initial config via splitSocketFrame at 4000 B/s",
          (h) => {
            const largeConfig = {
              ...h.serverConfig,
              cwd: `/workspace/${"🚀".repeat(8_000)}`,
            };
            h.serverConfig = largeConfig;
            h.setRpcHandler(WS_METHODS.subscribeServerConfig, ({ socket, request }) =>
              Effect.gen(function* () {
                const payload = encodeJson({
                  _tag: "Chunk",
                  requestId: request.id,
                  values: [
                    {
                      version: 1,
                      type: "snapshot",
                      config: encodeServerConfig(largeConfig),
                    },
                  ],
                });
                const parts = splitSocketFrame(payload, 4_000);
                expect(parts.length).toBeGreaterThan(4);
                for (const part of parts) {
                  yield* Effect.sleep("1 second");
                  socket.serverMessage(part);
                }
              }),
            );
          },
        ),
        Story.Client.registerBearer(host, { bearerToken: "wire-token" }),
        Story.do("advance clock slowly while split config downloads at 4000 B/s", (state) =>
          Effect.gen(function* () {
            const h = state.host(host);
            const socket = yield* h.awaitSocket(0);
            expect(socket.url).toContain("frameParts=1");
            expect(socket.url).toContain("ackWindow=");
            // Deliver all parts at 1s per 4KB chunk.
            for (let i = 0; i < 20; i++) {
              yield* TestClock.adjust("1 second");
              const cur = yield* state.currentState(host.environmentId);
              if (cur?.phase === "connected") break;
            }
            const finalState = yield* state.currentState(host.environmentId);
            expect(finalState?.phase).toBe("connected");
            const cfg = yield* state.currentServerConfig(host.environmentId);
            expect(cfg?.cwd).toContain("🚀");
          }),
        ),
        // 2. Active session wire checks: tracing fields, Ack batching from chunk 1,
        // terminal streams stay 1-for-1, 64-chunk burst interruption doesn't wedge probe,
        // and inboundFrames / awaitingReply telemetry work on real sockets.
        Story.do(
          "verifies tracing, wsAckWindow batching vs 1-for-1 terminal streams, burst recovery, and telemetry",
          (state) =>
            Effect.gen(function* () {
              const h = state.host(host);
              const socket = h.sockets[0]!;
              const configReq = socket.sentRequests(WS_METHODS.subscribeServerConfig)[0]!;
              // wsAckWindow=4 advertised in descriptor -> 0 acks after chunk 1.
              expect(socket.sentAcks(configReq.id)).toHaveLength(0);

              // Access the active real RpcSession inside the supervisor.
              const session = yield* state.registry().run(
                host.environmentId,
                Effect.gen(function* () {
                  const sup = yield* EnvironmentSupervisor.EnvironmentSupervisor;
                  return Option.getOrThrow(yield* SubscriptionRef.get(sup.session));
                }),
              );

              // Telemetry: unsolicited frame increments inboundFrames.
              const framesBefore = yield* session.inboundFrames;
              socket.sendPong();
              yield* Effect.yieldNow;
              expect(yield* session.inboundFrames).toBe(framesBefore + 1);

              // Tracing + awaitingReply: probe inside active span sets awaitingReply and sends trace headers.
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

              // wsAckWindow=4 batches 16 chunks into 4 Acks on count-windowed config streams.
              const receivedCfg = yield* Queue.unbounded<ServerConfigStreamEventType>();
              h.setRpcHandler(WS_METHODS.subscribeServerConfig, () => Effect.void);
              const cfgFiber = yield* session.client[WS_METHODS.subscribeServerConfig]({
                omitKeybindings: true,
              }).pipe(
                Stream.runForEach((ev) => Queue.offer(receivedCfg, ev)),
                Effect.forkChild,
              );
              const extraCfgReq = yield* awaitSocketRequest(socket, socket.sentRequests().length);
              for (let i = 0; i < 16; i++) {
                socket.sendChunk(extraCfgReq.id, [
                  {
                    version: 1,
                    type: "keybindingsUpdated",
                    payload: { keybindings: [], issues: [] },
                  },
                ]);
                yield* Queue.take(receivedCfg);
              }
              yield* TestClock.adjust(0);
              expect(socket.sentAcks(extraCfgReq.id)).toHaveLength(4);
              yield* Fiber.interrupt(cfgFiber);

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
                const receivedTerm = yield* Queue.unbounded<unknown>();
                const nextReqIdx = socket.sentRequests().length;
                const termFiber = yield* terminalStream.pipe(
                  Stream.runForEach((ev) => Queue.offer(receivedTerm, ev)),
                  Effect.forkChild,
                );
                const termReq = yield* awaitSocketRequest(socket, nextReqIdx);
                for (const [idx, data] of ["hello", "x".repeat(40 * 1024)].entries()) {
                  socket.sendChunk(termReq.id, [
                    {
                      type: "output",
                      threadId: "thread-1",
                      terminalId: "default",
                      data,
                    },
                  ]);
                  yield* Queue.take(receivedTerm);
                  yield* TestClock.adjust(0);
                  expect(socket.sentAcks(termReq.id)).toHaveLength(idx + 1);
                }
                yield* Fiber.interrupt(termFiber);
              }

              // 64-chunk burst interrupted while buffer is full must NOT wedge subsequent probe replies.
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
                socket.sendChunk(burstReq.id, [
                  {
                    version: 1,
                    type: "keybindingsUpdated",
                    payload: { keybindings: [], issues: [] },
                  },
                ]);
              }
              yield* Deferred.await(consuming);
              yield* Fiber.interrupt(burstFiber);
              yield* session.probe;
            }),
        ),
        // 3. Active-traffic Ping suppression, 5s idle Ping + Pong, 15s silence timeout,
        // plus throttled-clock (+16s delay) probe behavior and legacy 1-for-1 Acks.
        Story.do(
          "verifies active-traffic ping suppression, 15s silence timeout, throttled clock probe, and legacy 1-for-1 acks",
          (state) =>
            Effect.gen(function* () {
              // Dedicated FakeHost without wsAckWindow for legacy Ack + keepalive + close invariants.
              const legacyHost = yield* makeFakeHost({
                environmentId: EnvironmentId.make("rpc-legacy-host"),
                label: "Legacy Host",
                httpBaseUrl: "https://legacy-rpc.example.test",
              });
              const prepared: PreparedConnection = {
                environmentId: legacyHost.environmentId,
                label: "Legacy Host",
                target: new BearerConnectionTarget({
                  environmentId: legacyHost.environmentId,
                  label: "Legacy Host",
                  connectionId: "conn-legacy",
                }),
                descriptor: legacyHost.descriptor,
                httpBaseUrl: legacyHost.httpBaseUrl,
                socketUrl: `${legacyHost.wsBaseUrl}/ws`,
                httpAuthorization: null,
              };

              const wsLayer = Layer.succeed(
                Socket.WebSocketConstructor,
                (url) => legacyHost.openSocket(url) as unknown as globalThis.WebSocket,
              );
              const factory = yield* RpcSession.RpcSessionFactory.pipe(
                Effect.provide(RpcSession.layer({}).pipe(Layer.provide(wsLayer))),
              );
              const sessionScope = yield* Scope.make();
              const session = yield* factory.connect(prepared).pipe(Scope.provide(sessionScope));
              yield* session.ready;
              const socket = legacyHost.sockets[0]!;
              yield* TestClock.adjust(0);

              // Legacy server without wsAckWindow -> 1 Ack per chunk.
              legacyHost.setRpcHandler(WS_METHODS.subscribeServerConfig, () => Effect.void);
              const legacyRecv = yield* Queue.unbounded<ServerConfigStreamEventType>();
              const nextIdx = socket.sentRequests().length;
              const legacyStream = yield* session.client[WS_METHODS.subscribeServerConfig]({
                omitKeybindings: true,
              }).pipe(
                Stream.runForEach((ev) => Queue.offer(legacyRecv, ev)),
                Effect.forkChild,
              );
              const legacyReq = yield* awaitSocketRequest(socket, nextIdx);
              for (let i = 0; i < 4; i++) {
                socket.sendChunk(legacyReq.id, [
                  {
                    version: 1,
                    type: "keybindingsUpdated",
                    payload: { keybindings: [], issues: [] },
                  },
                ]);
                yield* Queue.take(legacyRecv);
              }
              yield* TestClock.adjust(0);
              expect(socket.sentAcks(legacyReq.id)).toHaveLength(4);
              yield* Fiber.interrupt(legacyStream);

              // Suppress Pings during active traffic (5x 4s with inbound Pong).
              legacyHost.endpointBehavior(legacyHost.httpBaseUrl).suppressPong = true;
              const closedFiber = yield* Effect.forkChild(Effect.flip(session.closed));
              const pingsBefore = socket.sentPings();
              for (let tick = 0; tick < 5; tick++) {
                yield* TestClock.adjust("4 seconds");
                socket.sendPong();
                yield* TestClock.adjust(0);
              }
              expect(socket.sentPings()).toBe(pingsBefore);

              // 5s idle -> sends 1 Ping; Pong keeps session alive.
              yield* TestClock.adjust("5 seconds");
              expect(socket.sentPings()).toBe(pingsBefore + 1);
              socket.sendPong();
              yield* TestClock.adjust(0);
              expect(closedFiber.pollUnsafe()).toBeUndefined();

              // 15s silence -> closes with ConnectionTransientError(transport), no auto-reconnect.
              const activeStreamFiber = yield* session.client[WS_METHODS.subscribeServerConfig]({
                omitKeybindings: true,
              }).pipe(Stream.runDrain, Effect.exit, Effect.forkChild);
              yield* TestClock.adjust("15 seconds");
              const closedErr = yield* Fiber.join(closedFiber);
              expect(closedErr).toBeInstanceOf(ConnectionTransientError);
              expect(closedErr.reason).toBe("transport");
              expect(legacyHost.sockets).toHaveLength(1);
              // Post-close probe fails promptly; active stream ends immediately.
              expect(Exit.isFailure(yield* Effect.exit(session.probe))).toBe(true);
              expect(Exit.isFailure(yield* Fiber.join(activeStreamFiber))).toBe(true);
              yield* Scope.close(sessionScope, Exit.void);

              // 3b. Throttled clock (+16s delay on 10s pingInterval) probes instead of instant drop,
              // then enforces 15s timeout on the next idle interval.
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
              const throttledFactory = yield* RpcSession.RpcSessionFactory.pipe(
                Effect.provide(
                  RpcSession.layer({ pingInterval: "10 seconds" }).pipe(Layer.provide(wsLayer)),
                ),
              );
              const throttledScope = yield* Scope.make();
              const throttledSession = yield* throttledFactory
                .connect(prepared)
                .pipe(
                  Effect.provideService(Clock.Clock, throttledClock),
                  Scope.provide(throttledScope),
                );
              yield* throttledSession.ready;
              const s2 = legacyHost.sockets[1]!;
              const s2Closed = yield* Effect.forkChild(Effect.flip(throttledSession.closed));
              yield* TestClock.adjust(0);

              yield* TestClock.adjust("7 seconds");
              s2.sendPong();
              yield* TestClock.adjust(0);
              extraSleepDelayMs = 16_000;
              yield* TestClock.adjust("3 seconds");
              expect(s2.sentPings()).toBe(0);

              // Waking 26s after last frame with no ping sent yet -> probes, does not drop!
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
              yield* Scope.close(throttledScope, Exit.void);

              // 3c. Scope release closes the underlying WebSocket cleanly.
              const closeCheckScope = yield* Scope.make();
              const s3Session = yield* factory
                .connect(prepared)
                .pipe(Scope.provide(closeCheckScope));
              yield* s3Session.ready;
              const s3 = legacyHost.sockets[2]!;
              expect(s3.readyState).toBe(FakeWebSocket.OPEN);
              yield* Scope.close(closeCheckScope, Exit.void);
              expect(s3.readyState).toBe(FakeWebSocket.CLOSED);
              expect(state.hosts.size).toBe(1);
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

      const story = Story.make({
        name: "rpc-server-config-multiplex",
        hosts: [compactHost],
        connection: {
          keybindingsOverridesOnly: true,
          modelCapabilityProfiles: true,
          sparseSettings: true,
          providerStatusDeltas: true,
          usageLimitSources: true,
          environmentThemes: true,
        },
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
            checkedAt: "2026-04-10T00:00:00.000Z",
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
      const initialSettings = {
        ...DEFAULT_SERVER_SETTINGS,
        idleCompaction: "onReturn" as const,
      };
      const nextSettings = {
        ...initialSettings,
        defaultAutoPull: true,
      };
      const overrideRule = compileResolvedKeybindingsConfig([
        { key: "mod+alt+k", command: "terminal.toggle" },
      ]);

      return story(
        // 1. Configure host to answer with compactSnapshot + modelCapabilityProfiles + sparseSettings.
        Story.Host.configure(compactHost, "serve compactSnapshot with capability profiles", (h) => {
          let activeConfigReqId: string | number | undefined;
          h.setRpcHandler(WS_METHODS.subscribeServerConfig, ({ socket, request }) =>
            Effect.sync(() => {
              const payload = request.payload as Record<string, unknown>;
              // Verify first subscription sends full compact + delta opt-in flags.
              if (activeConfigReqId === undefined) {
                activeConfigReqId = request.id;
                expect(payload).toMatchObject({
                  keybindingsOverridesOnly: true,
                  keybindingsDefaultsDigest: KEYBINDINGS_DEFAULTS_DIGEST,
                  modelCapabilityProfiles: true,
                  sparseSettings: true,
                  settingsDefaultsDigest: SERVER_SETTINGS_DEFAULTS_DIGEST,
                  providerStatusDeltas: true,
                  usageLimitSources: true,
                  workspaceSnapshotsOnDemand: true,
                  discoveryDeltas: true,
                  checkStampDeltas: true,
                  environmentThemes: true,
                });
                const { settings: _omitted, ...base } = h.serverConfig;
                socket.sendChunk(request.id, [
                  encodeServerConfigStreamEvent({
                    version: 1,
                    type: "compactSnapshot",
                    config: {
                      ...base,
                      keybindingsOverridesOnly: true,
                      providers: compacted.providers,
                      ...(compacted.modelCapabilityProfiles === undefined
                        ? {}
                        : { modelCapabilityProfiles: compacted.modelCapabilityProfiles }),
                      sparseSettings: encodeSparseServerSettings(initialSettings),
                    },
                  }),
                ]);
                return;
              }
              // Explicit opt-out or fallback requests receive a full snapshot.
              socket.sendChunk(request.id, [
                {
                  version: 1,
                  type: "snapshot",
                  config: encodeServerConfig({ ...h.serverConfig, providers: fullProviders }),
                },
              ]);
            }),
          );
        }),
        Story.Client.registerBearer(compactHost, { bearerToken: "compact-token" }),
        Story.Client.awaitConnected(compactHost, { minGeneration: 1 }),
        // 2. Verify transparent expansion, single-stream multiplexing, settingsPatched,
        // keybindings overrides, discoveryUpdated, checkStampsUpdated, and explicit false opt-outs.
        Story.do(
          "verifies compact expansion, live patches, discovery/checkStamp replay, and explicit false opt-outs",
          (state) =>
            Effect.gen(function* () {
              const h = state.host(compactHost);
              const socket = h.sockets[0]!;
              const firstReq = socket.sentRequests(WS_METHODS.subscribeServerConfig)[0]!;
              const session = yield* state.registry().run(
                compactHost.environmentId,
                Effect.gen(function* () {
                  const sup = yield* EnvironmentSupervisor.EnvironmentSupervisor;
                  return Option.getOrThrow(yield* SubscriptionRef.get(sup.session));
                }),
              );

              const initial = yield* session.initialConfig;
              expect(initial.keybindings).toEqual(DEFAULT_RESOLVED_KEYBINDINGS);
              expect(initial.providers).toEqual(fullProviders);
              expect(initial.settings).toEqual(initialSettings);

              const subscribed = yield* Deferred.make<void>();
              const liveFiber = yield* session
                .subscribeServerConfig({
                  keybindingsOverridesOnly: true,
                  modelCapabilityProfiles: true,
                  sparseSettings: true,
                  providerStatusDeltas: true,
                  usageLimitSources: true,
                  environmentThemes: true,
                })
                .pipe(
                  Stream.tap(() => Deferred.succeed(subscribed, undefined)),
                  Stream.take(6),
                  Stream.runCollect,
                  Effect.forkChild,
                );
              yield* Deferred.await(subscribed);

              // Still only ONE upstream subscribeServerConfig request (shared multiplexed stream!).
              expect(socket.sentRequests(WS_METHODS.subscribeServerConfig)).toHaveLength(1);

              const initialSources: ServerConfigStreamEventType = {
                version: 1,
                type: "usageLimitSourcesUpdated",
                payload: {
                  sources: [
                    {
                      id: UsageLimitSourceId.make("proxy"),
                      kind: "cliproxy",
                      label: "Proxy",
                      checkedAt: "2026-04-10T00:00:00.000Z",
                      accounts: [
                        {
                          id: "acc-1",
                          driver: TEST_PROVIDER.driver,
                          usageLimits: {
                            checkedAt: "2026-04-10T00:00:00.000Z",
                            windows: [
                              { id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 25 },
                            ],
                          },
                        },
                      ],
                    },
                  ],
                },
              };
              const stampEvent: ServerConfigStreamEventType = {
                version: 1,
                type: "checkStampsUpdated",
                payload: {
                  providers: [
                    {
                      instanceId: TEST_PROVIDER.instanceId,
                      checkedAt: "2026-04-10T00:05:00.000Z",
                      usageLimitsCheckedAt: "2026-04-10T00:05:00.000Z",
                    },
                  ],
                  usageLimitSources: [
                    {
                      id: UsageLimitSourceId.make("proxy"),
                      checkedAt: "2026-04-10T00:05:00.000Z",
                      accounts: [{ index: 0, id: "acc-1", checkedAt: "2026-04-10T00:05:00.000Z" }],
                    },
                  ],
                },
              };
              const discoveryEvent: ServerConfigStreamEventType = {
                version: 1,
                type: "discoveryUpdated",
                payload: {
                  directEndpoints: [{ httpBaseUrl: "http://192.168.1.99:3773", kind: "lan" }],
                },
              };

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
                encodeServerConfigStreamEvent(initialSources),
                encodeServerConfigStreamEvent(stampEvent),
                encodeServerConfigStreamEvent(discoveryEvent),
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

              // Late subscriber receives replayed snapshot incorporating settings, keybindings,
              // checkStampsUpdated, discoveryUpdated, AND updated usageLimitSources!
              const replayed = Array.from(
                yield* session
                  .subscribeServerConfig({
                    keybindingsOverridesOnly: true,
                    modelCapabilityProfiles: true,
                    sparseSettings: true,
                    providerStatusDeltas: true,
                    usageLimitSources: true,
                    environmentThemes: true,
                  })
                  .pipe(Stream.take(2), Stream.runCollect),
              );
              expect(replayed[0]).toMatchObject({
                type: "snapshot",
                config: {
                  settings: nextSettings,
                  providers: [
                    {
                      instanceId: "codex",
                      checkedAt: "2026-04-10T00:05:00.000Z",
                      usageLimits: { checkedAt: "2026-04-10T00:05:00.000Z" },
                    },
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
                      checkedAt: "2026-04-10T00:05:00.000Z",
                      accounts: [
                        { id: "acc-1", usageLimits: { checkedAt: "2026-04-10T00:05:00.000Z" } },
                      ],
                    },
                  ],
                },
              });

              // Clearing usageLimitSources to [] replays and clears cached sources.
              socket.sendChunk(firstReq.id, [
                encodeServerConfigStreamEvent({
                  version: 1,
                  type: "usageLimitSourcesUpdated",
                  payload: { sources: [] },
                }),
              ]);
              yield* Effect.yieldNow;
              const clearedReplay = Array.from(
                yield* session
                  .subscribeServerConfig({
                    keybindingsOverridesOnly: true,
                    modelCapabilityProfiles: true,
                    sparseSettings: true,
                    providerStatusDeltas: true,
                    usageLimitSources: true,
                    environmentThemes: true,
                  })
                  .pipe(Stream.take(2), Stream.runCollect),
              );
              expect(clearedReplay[1]).toEqual({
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
                { discoveryDeltas: false as const, checkStampDeltas: false as const },
              ]) {
                const sub = Array.from(
                  yield* session
                    .subscribeServerConfig(optOut)
                    .pipe(Stream.take(1), Stream.runCollect),
                );
                expect(sub).toHaveLength(1);
              }
              const optOutReqs = socket
                .sentRequests(WS_METHODS.subscribeServerConfig)
                .slice(reqCountBeforeOptOuts);
              expect(optOutReqs.map((r) => r.payload)).toEqual([
                expect.objectContaining({ discoveryDeltas: false, checkStampDeltas: true }),
                expect.objectContaining({ discoveryDeltas: true, checkStampDeltas: false }),
                expect.objectContaining({ discoveryDeltas: false, checkStampDeltas: false }),
              ]);
            }),
        ),
        // 3a. Forward-compat filtering & digest-mismatch fallback.
        Story.do(
          "filters unknown config members and preserves verbatim server values on digest mismatch",
          () =>
            Effect.gen(function* () {
              const edgeHost = yield* makeFakeHost({
                environmentId: EnvironmentId.make("rpc-edge-compat-host"),
                label: "Edge Host",
                httpBaseUrl: "https://edge-compat.example.test",
              });
              const prepared: PreparedConnection = {
                environmentId: edgeHost.environmentId,
                label: "Edge Host",
                target: new BearerConnectionTarget({
                  environmentId: edgeHost.environmentId,
                  label: "Edge Host",
                  connectionId: "conn-edge-compat",
                }),
                descriptor: edgeHost.descriptor,
                httpBaseUrl: edgeHost.httpBaseUrl,
                socketUrl: `${edgeHost.wsBaseUrl}/ws`,
                httpAuthorization: null,
              };
              const edgeWsLayer = Layer.succeed(
                Socket.WebSocketConstructor,
                (url) => edgeHost.openSocket(url) as unknown as globalThis.WebSocket,
              );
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
              const compatFactory = yield* RpcSession.RpcSessionFactory.pipe(
                Effect.provide(
                  RpcSession.layer({
                    keybindingsOverridesOnly: true,
                    modelCapabilityProfiles: true,
                    sparseSettings: true,
                  }).pipe(Layer.provide(edgeWsLayer)),
                ),
              );
              const s1Scope = yield* Scope.make();
              const s1 = yield* compatFactory.connect(prepared).pipe(Scope.provide(s1Scope));
              yield* s1.ready;
              const cfg1 = yield* s1.initialConfig;
              expect(cfg1.keybindings).toEqual([{ command: "terminal.toggle", shortcut }]);
              expect(cfg1.issues).toEqual([]);
              expect(cfg1.availableEditors).toEqual(["zed"]);
              expect(cfg1.settings).toEqual(serverCustomSettings);
              yield* Scope.close(s1Scope, Exit.void);
            }),
        ),
        // 3b. Missing-baseline providerStatusDeltas & checkStampsUpdated single same-socket fallback.
        Story.do(
          "recovers once on the same socket without delta flags when provider or checkStamp deltas miss baseline",
          () =>
            Effect.gen(function* () {
              const edgeHost = yield* makeFakeHost({
                environmentId: EnvironmentId.make("rpc-edge-delta-host"),
                label: "Edge Delta Host",
                httpBaseUrl: "https://edge-delta.example.test",
              });
              const prepared: PreparedConnection = {
                environmentId: edgeHost.environmentId,
                label: "Edge Delta Host",
                target: new BearerConnectionTarget({
                  environmentId: edgeHost.environmentId,
                  label: "Edge Delta Host",
                  connectionId: "conn-edge-delta",
                }),
                descriptor: edgeHost.descriptor,
                httpBaseUrl: edgeHost.httpBaseUrl,
                socketUrl: `${edgeHost.wsBaseUrl}/ws`,
                httpAuthorization: null,
              };
              const edgeWsLayer = Layer.succeed(
                Socket.WebSocketConstructor,
                (url) => edgeHost.openSocket(url) as unknown as globalThis.WebSocket,
              );
              const deltaFactory = yield* RpcSession.RpcSessionFactory.pipe(
                Effect.provide(
                  RpcSession.layer({
                    keybindingsOverridesOnly: true,
                    modelCapabilityProfiles: true,
                    sparseSettings: true,
                    providerStatusDeltas: true,
                  }).pipe(Layer.provide(edgeWsLayer)),
                ),
              );
              for (const missingKind of ["providerStatusDeltas", "checkStampsUpdated"] as const) {
                let reqSeen = 0;
                const fallbackPayloads: Array<unknown> = [];
                edgeHost.setRpcHandler(WS_METHODS.subscribeServerConfig, ({ socket, request }) =>
                  Effect.sync(() => {
                    reqSeen += 1;
                    if (reqSeen === 1) {
                      const { settings: _s, ...base } = edgeHost.serverConfig;
                      socket.sendChunk(request.id, [
                        encodeServerConfigStreamEvent({
                          version: 1,
                          type: "compactSnapshot",
                          config: {
                            ...base,
                            keybindingsOverridesOnly: true,
                            providers: [],
                            sparseSettings: encodeSparseServerSettings(DEFAULT_SERVER_SETTINGS),
                          },
                        }),
                      ]);
                    } else {
                      fallbackPayloads.push(request.payload);
                      socket.sendChunk(request.id, [
                        {
                          version: 1,
                          type: "snapshot",
                          config: encodeServerConfig({
                            ...edgeHost.serverConfig,
                            providers: [TEST_PROVIDER],
                          }),
                        },
                      ]);
                    }
                  }),
                );
                const dScope = yield* Scope.make();
                const dSession = yield* deltaFactory.connect(prepared).pipe(Scope.provide(dScope));
                yield* dSession.ready;
                const dSocket = edgeHost.sockets.at(-1)!;
                const firstReq = dSocket.sentRequests(WS_METHODS.subscribeServerConfig)[0]!;
                const recovered = yield* Deferred.make<ServerConfigType["providers"]>();
                const subFiber = yield* dSession
                  .subscribeServerConfig({
                    keybindingsOverridesOnly: true,
                    modelCapabilityProfiles: true,
                    sparseSettings: true,
                    providerStatusDeltas: true,
                  })
                  .pipe(
                    Stream.runForEach((ev) =>
                      ev.type === "snapshot" && ev.config.providers.length === 1
                        ? Deferred.succeed(recovered, ev.config.providers).pipe(Effect.asVoid)
                        : Effect.void,
                    ),
                    Effect.forkChild,
                  );
                yield* Effect.yieldNow;
                const { models: _missingModels, ...missingBaselineDelta } = TEST_PROVIDER;
                dSocket.sendChunk(
                  firstReq.id,
                  missingKind === "providerStatusDeltas"
                    ? [
                        {
                          version: 1,
                          type: "providerStatusDeltas",
                          payload: { providers: [missingBaselineDelta] },
                        },
                      ]
                    : [
                        {
                          version: 1,
                          type: "checkStampsUpdated",
                          payload: {
                            providers: [
                              {
                                instanceId: TEST_PROVIDER.instanceId,
                                checkedAt: "2026-04-10T00:05:00.000Z",
                              },
                            ],
                          },
                        },
                      ],
                );
                yield* awaitSocketInterrupt(dSocket, firstReq.id);
                dSocket.sendExitSuccess(firstReq.id, null);
                const providers = yield* Deferred.await(recovered);
                expect(providers.map((p) => p.instanceId)).toEqual([TEST_PROVIDER.instanceId]);
                expect(fallbackPayloads).toHaveLength(1);
                expect(fallbackPayloads[0]).toMatchObject({ modelCapabilityProfiles: true });
                expect(fallbackPayloads[0]).not.toHaveProperty("providerStatusDeltas");
                expect(fallbackPayloads[0]).not.toHaveProperty("checkStampDeltas");
                yield* Fiber.interrupt(subFiber);
                yield* Scope.close(dScope, Exit.void);
              }
            }),
        ),
        // 3c. Mismatched envId, malformed config, and server Interrupt on config stream.
        Story.do(
          "rejects mismatched environmentId, malformed config, and server Interrupt on config stream",
          () =>
            Effect.gen(function* () {
              const edgeHost = yield* makeFakeHost({
                environmentId: EnvironmentId.make("rpc-edge-err-host"),
                label: "Edge Error Host",
                httpBaseUrl: "https://edge-err.example.test",
              });
              const prepared: PreparedConnection = {
                environmentId: edgeHost.environmentId,
                label: "Edge Error Host",
                target: new BearerConnectionTarget({
                  environmentId: edgeHost.environmentId,
                  label: "Edge Error Host",
                  connectionId: "conn-edge-err",
                }),
                descriptor: edgeHost.descriptor,
                httpBaseUrl: edgeHost.httpBaseUrl,
                socketUrl: `${edgeHost.wsBaseUrl}/ws`,
                httpAuthorization: null,
              };
              const edgeWsLayer = Layer.succeed(
                Socket.WebSocketConstructor,
                (url) => edgeHost.openSocket(url) as unknown as globalThis.WebSocket,
              );
              const baseFactory = yield* RpcSession.RpcSessionFactory.pipe(
                Effect.provide(RpcSession.layer({}).pipe(Layer.provide(edgeWsLayer))),
              );

              edgeHost.setRpcHandler(WS_METHODS.subscribeServerConfig, ({ socket, request }) =>
                Effect.sync(() => {
                  socket.sendChunk(request.id, [
                    {
                      version: 1,
                      type: "snapshot",
                      config: encodeServerConfig({
                        ...edgeHost.serverConfig,
                        environment: {
                          ...edgeHost.descriptor,
                          environmentId: EnvironmentId.make("wrong-env-id"),
                        },
                      }),
                    },
                  ]);
                }),
              );
              const mismatchScope = yield* Scope.make();
              const mismatchSession = yield* baseFactory
                .connect(prepared)
                .pipe(Scope.provide(mismatchScope));
              const mismatchErr = yield* Effect.flip(mismatchSession.ready);
              expect(mismatchErr).toBeInstanceOf(ConnectionBlockedError);
              yield* Scope.close(mismatchScope, Exit.void);

              edgeHost.setRpcHandler(WS_METHODS.subscribeServerConfig, ({ socket, request }) =>
                Effect.sync(() => {
                  socket.sendChunk(request.id, [{ version: 1, type: "snapshot", config: "bad" }]);
                }),
              );
              const badBeforeScope = yield* Scope.make();
              const badBeforeSession = yield* baseFactory
                .connect(prepared)
                .pipe(Scope.provide(badBeforeScope));
              expect(Exit.isFailure(yield* Effect.exit(badBeforeSession.ready))).toBe(true);
              expect(yield* Effect.flip(badBeforeSession.closed)).toMatchObject({
                _tag: "ConnectionBlockedError",
                reason: "unsupported",
                hop: "server",
              });
              yield* Scope.close(badBeforeScope, Exit.void);

              // Malformed config AFTER readiness closes with transient remote-unavailable (not unsupported).
              edgeHost.setRpcHandler(WS_METHODS.subscribeServerConfig, undefined);
              const badAfterScope = yield* Scope.make();
              const badAfterSession = yield* baseFactory
                .connect(prepared)
                .pipe(Scope.provide(badAfterScope));
              yield* badAfterSession.ready;
              const badAfterSocket = edgeHost.sockets.at(-1)!;
              const badAfterReq = badAfterSocket.sentRequests(WS_METHODS.subscribeServerConfig)[0]!;
              const badAfterClosed = yield* Effect.forkChild(Effect.flip(badAfterSession.closed));
              badAfterSocket.sendChunk(badAfterReq.id, [
                {
                  version: 1,
                  type: "snapshot",
                  config: { ...encodeServerConfig(edgeHost.serverConfig), cwd: 42 },
                },
              ]);
              expect(yield* Fiber.join(badAfterClosed)).toMatchObject({
                _tag: "ConnectionTransientError",
                reason: "remote-unavailable",
                hop: "server",
              });
              yield* Scope.close(badAfterScope, Exit.void);

              // Per-target environmentThemes predicate requests themes on primary, omits on remote,
              // and reuses the single upstream config stream.
              const envThemesPred = (target: PreparedConnection["target"]) =>
                target._tag === "PrimaryConnectionTarget";
              const themedFactory = yield* RpcSession.RpcSessionFactory.pipe(
                Effect.provide(
                  RpcSession.layer({ environmentThemes: envThemesPred }).pipe(
                    Layer.provide(edgeWsLayer),
                  ),
                ),
              );
              const primaryPrepared: PreparedConnection = {
                ...prepared,
                target: new PrimaryConnectionTarget({
                  environmentId: edgeHost.environmentId,
                  label: "Primary Edge",
                  httpBaseUrl: edgeHost.httpBaseUrl,
                  wsBaseUrl: edgeHost.wsBaseUrl,
                }),
              };
              const pScope = yield* Scope.make();
              const pSession = yield* themedFactory
                .connect(primaryPrepared)
                .pipe(Scope.provide(pScope));
              yield* pSession.ready;
              expect(
                edgeHost.sockets.at(-1)!.sentRequests(WS_METHODS.subscribeServerConfig)[0]?.payload,
              ).toMatchObject({ environmentThemes: true });
              yield* Scope.close(pScope, Exit.void);

              const rScope = yield* Scope.make();
              const rSession = yield* themedFactory.connect(prepared).pipe(Scope.provide(rScope));
              yield* rSession.ready;
              const rSocket = edgeHost.sockets.at(-1)!;
              expect(
                rSocket.sentRequests(WS_METHODS.subscribeServerConfig)[0]?.payload,
              ).not.toHaveProperty("environmentThemes");
              // Subscribing with the same predicate-resolved input (no themes) shares the single stream.
              const rReplay = yield* rSession.subscribeServerConfig().pipe(Stream.runHead);
              expect(Option.isSome(rReplay)).toBe(true);
              expect(rSocket.sentRequests(WS_METHODS.subscribeServerConfig)).toHaveLength(1);
              yield* Scope.close(rScope, Exit.void);

              edgeHost.setRpcHandler(WS_METHODS.subscribeServerConfig, undefined);
              const interruptScope = yield* Scope.make();
              const interruptSession = yield* baseFactory
                .connect(prepared)
                .pipe(Scope.provide(interruptScope));
              yield* interruptSession.ready;
              const iSocket = edgeHost.sockets.at(-1)!;
              const iReq = iSocket.sentRequests(WS_METHODS.subscribeServerConfig)[0]!;
              const iClosedFiber = yield* Effect.forkChild(Effect.flip(interruptSession.closed));
              iSocket.sendExitFailure(iReq.id, [{ _tag: "Interrupt", fiberId: 1 }]);
              const iErr = yield* Fiber.join(iClosedFiber);
              expect(iErr).toBeInstanceOf(ConnectionTransientError);
              expect(iErr.reason).toBe("remote-unavailable");
              yield* Scope.close(interruptScope, Exit.void);
            }),
        ),
        // 3d. Durable makeEnvironmentServerConfigState survives owned Defect and typed
        // EnvironmentAuthorizationError across real reconnects, preserving environmentThemes!
        Story.do(
          "keeps durable makeEnvironmentServerConfigState alive across Defect and EnvironmentAuthorizationError reconnects",
          (state) =>
            Effect.gen(function* () {
              const durableHost = yield* state.registerHost(
                Story.Host.define(EnvironmentId.make("rpc-durable-host"), {
                  label: "Durable Host",
                  httpBaseUrl: "https://durable.example.test",
                }),
              );
              yield* state
                .registry()
                .register(
                  makeBearerReg(
                    durableHost.environmentId,
                    "Durable Host",
                    durableHost.httpBaseUrl,
                    "durable-token",
                  ),
                );
              yield* state.awaitState(
                durableHost.environmentId,
                (s) => s.phase === "connected" && s.generation >= 1,
                "durable connected",
              );

              const configState = yield* state.registry().run(
                durableHost.environmentId,
                makeEnvironmentServerConfigState({
                  keybindingsOverridesOnly: true,
                  modelCapabilityProfiles: true,
                  sparseSettings: true,
                  providerStatusDeltas: true,
                  usageLimitSources: true,
                  environmentThemes: true,
                }).pipe(Effect.provide(state.storage.makeLayer())),
              );
              const awaitConfig = (pred: (cfg: ServerConfigType) => boolean) =>
                SubscriptionRef.changes(configState).pipe(
                  Stream.filter(Option.isSome),
                  Stream.map((p) => p.value.config),
                  Stream.filter(pred),
                  Stream.runHead,
                  Effect.map(Option.getOrThrow),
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
              const themeWait = yield* awaitConfig(
                (c) => c.environmentThemes?.[0]?.id === "first-theme",
              ).pipe(Effect.forkChild);
              durableHost.pushServerConfig({
                version: 1,
                type: "environmentThemesUpdated",
                payload: { themes: firstThemes },
              });
              expect((yield* Fiber.join(themeWait)).environmentThemes).toEqual(firstThemes);

              const dSocket1 = durableHost.sockets.at(-1)!;
              durableHost.serverConfig = {
                ...durableHost.serverConfig,
                environment: { ...durableHost.descriptor, label: "Recovered After Defect" },
              };
              const recoveredWait = yield* awaitConfig(
                (c) => c.environment.label === "Recovered After Defect",
              ).pipe(Effect.forkChild);
              dSocket1.sendJson({
                _tag: "Defect",
                defect: encodeDefect(new Error("config stream died")),
              });
              yield* state.awaitState(
                durableHost.environmentId,
                (s) => s.phase === "backoff",
                "durable backoff after defect",
              );
              yield* TestClock.adjust("5 seconds");
              yield* state.awaitState(
                durableHost.environmentId,
                (s) => s.phase === "connected" && s.generation >= 2,
                "durable reconnected after defect",
              );
              const recovered = yield* Fiber.join(recoveredWait);
              expect(recovered.environmentThemes).toEqual(firstThemes);

              const dSocket2 = durableHost.sockets.at(-1)!;
              const dReq2 = dSocket2.sentRequests(WS_METHODS.subscribeServerConfig)[0]!;
              durableHost.serverConfig = {
                ...durableHost.serverConfig,
                environment: { ...durableHost.descriptor, label: "Recovered After Auth Error" },
              };
              dSocket2.sendExitFailure(dReq2.id, [
                {
                  _tag: "Fail",
                  error: {
                    _tag: "EnvironmentAuthorizationError",
                    message: "config subscription rejected",
                    requiredScope: "orchestration:read",
                  },
                },
              ]);
              const blockedState = yield* state.awaitState(
                durableHost.environmentId,
                (s) => s.phase === "blocked" && s.lastFailure?.reason === "permission",
                "blocked permission",
              );
              expect(blockedState.lastFailure?._tag).toBe("ConnectionBlockedError");
              const recovered2Wait = yield* awaitConfig(
                (c) => c.environment.label === "Recovered After Auth Error",
              ).pipe(Effect.forkChild);
              yield* state.registry().retryNow(durableHost.environmentId);
              yield* TestClock.adjust("100 millis");
              const recovered2 = yield* Fiber.join(recovered2Wait);
              expect(recovered2.environmentThemes).toEqual(firstThemes);
            }),
        ),
      );
    },
  );

  it.effect(
    "drives mobile background activity over real EnvironmentRegistry and RpcSession: VCS scopes, lazy clientId, cadence, zero-timer backgrounding, and reconnect re-report",
    () => {
      const hostA = Story.Host.define(EnvironmentId.make("activity-env-a"), {
        label: "Activity A",
        httpBaseUrl: "https://activity-a.example.test",
      });
      const hostB = Story.Host.define(EnvironmentId.make("activity-env-b"), {
        label: "Activity B",
        httpBaseUrl: "https://activity-b.example.test",
      });

      const story = Story.make({
        name: "background-activity-real-runtime",
        hosts: [hostA, hostB],
      });

      return story(
        Story.do(
          "verifies VCS scope ref-counting, delimiter safety, throwing listener, lazy clientId, 75s cadence, zero-timer backgrounding, and reconnect re-report",
          (state) =>
            Effect.gen(function* () {
              let clientIdCalls = 0;
              const activity = makeBackgroundActivity({
                clientKind: "mobile",
                clientId: Effect.sync(() => {
                  clientIdCalls += 1;
                  return `mobile-device-${clientIdCalls}`;
                }),
                appState: state.platform.appState,
              });

              // 1. Scope ref-counting: includeRemote:false passive vs retained, delimiter isolation,
              // and throwing retained-scope listener still yields a working release handle.
              const env1 = EnvironmentId.make("a");
              const env2 = EnvironmentId.make("a:vcs-status:b");
              const releasePassive = yield* activity.observeSubscription({
                environmentId: env1,
                method: WS_METHODS.subscribeVcsStatus,
                input: { cwd: "/ws", includeRemote: false },
              });
              expect(activity.retainedScopes(env1)).toEqual([]);
              const removeThrower = activity.onRetainedScopesChange(() => {
                throw new Error("listener failed");
              });
              const r1 = yield* activity.observeSubscription({
                environmentId: env1,
                method: WS_METHODS.subscribeVcsStatus,
                input: { cwd: "b:vcs-status:c" },
              });
              const r2 = yield* activity.observeSubscription({
                environmentId: env2,
                method: WS_METHODS.subscribeVcsStatus,
                input: { cwd: "c" },
              });
              expect(activity.retainedScopes(env1)).toEqual([
                { type: "vcs-status", cwd: "b:vcs-status:c" },
              ]);
              expect(activity.retainedScopes(env2)).toEqual([{ type: "vcs-status", cwd: "c" }]);
              yield* releasePassive;
              expect(activity.retainedScopes(env1)).toHaveLength(1);
              yield* Effect.all([r1, r2]);
              expect(activity.retainedScopes(env1)).toEqual([]);
              expect(activity.retainedScopes(env2)).toEqual([]);
              removeThrower();

              // 2. Wire REAL activity.layerReporter directly to the REAL EnvironmentRegistry!
              const reporterScope = yield* Scope.make();
              yield* Layer.buildWithScope(
                activity.layerReporter.pipe(
                  Layer.provide(
                    Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, state.registry()),
                  ),
                ),
                reporterScope,
              );

              // Lazy clientId: 0 calls with no environments, and 0 calls with disabled-only env!
              expect(clientIdCalls).toBe(0);
              yield* TestClock.adjust("1 second");
              expect(clientIdCalls).toBe(0);

              yield* state
                .registry()
                .register(
                  makeBearerReg(
                    hostB.environmentId,
                    "Activity B",
                    hostB.options.httpBaseUrl,
                    "tok-b",
                  ),
                );
              yield* state.registry().setEnabled(hostB.environmentId, false);
              yield* TestClock.adjust("1 second");
              expect(clientIdCalls).toBe(0);
              expect(state.host(hostB).activityReports).toHaveLength(0);

              // Enable hostA -> connects over real FakeWebSocket -> resolves clientId once and sends report!
              yield* state
                .registry()
                .register(
                  makeBearerReg(
                    hostA.environmentId,
                    "Activity A",
                    hostA.options.httpBaseUrl,
                    "tok-a",
                  ),
                );
              yield* state.awaitState(
                hostA.environmentId,
                (s) => s.phase === "connected" && s.generation >= 1,
                "hostA connected",
              );
              yield* TestClock.adjust("1 second");
              expect(clientIdCalls).toBe(1);
              const hA = state.host(hostA);
              const hB = state.host(hostB);
              expect(hA.activityReports).toHaveLength(1);
              expect(hA.activityReports[0]).toMatchObject({
                environmentId: hostA.environmentId,
                clientId: "mobile-device-1",
                visible: true,
                ttlMs: 120_000,
              });

              // Enable hostB too -> both connected, clientId stays cached at 1!
              yield* state.registry().setEnabled(hostB.environmentId, true);
              yield* state.awaitState(
                hostB.environmentId,
                (s) => s.phase === "connected" && s.generation >= 1,
                "hostB connected",
              );
              yield* TestClock.adjust("1 second");
              expect(clientIdCalls).toBe(1);
              expect(hB.activityReports).toHaveLength(1);

              // 3. Per-env VCS scope edit only reports to hostA (skips unchanged hostB!).
              const aBeforeScope = hA.activityReports.length;
              const bBeforeScope = hB.activityReports.length;
              const relScopeA = yield* activity.observeSubscription({
                environmentId: hostA.environmentId,
                method: WS_METHODS.subscribeVcsStatus,
                input: { cwd: "/repo-a" },
              });
              yield* TestClock.adjust("1 second");
              expect(hA.activityReports.length).toBe(aBeforeScope + 1);
              expect(hA.activityReports.at(-1)?.scopes).toEqual([
                { type: "provider-status" },
                { type: "vcs-status", cwd: "/repo-a" },
              ]);
              expect(hB.activityReports.length).toBe(bBeforeScope);
              yield* relScopeA;
              yield* TestClock.adjust("1 second");

              // 4. Steady-state 75s cadence stays under 120s TTL over 5 minutes (4 reports in 300s).
              const bStart = hB.activityReports.length;
              yield* TestClock.adjust("300 seconds");
              const bSteady = hB.activityReports.slice(bStart);
              expect(bSteady).toHaveLength(4);
              for (let i = 1; i < bSteady.length; i++) {
                const prev = DateTime.toEpochMillis(bSteady[i - 1]!.observedAt);
                const curr = DateTime.toEpochMillis(bSteady[i]!.observedAt);
                expect(curr - prev).toBeLessThan(bSteady[i - 1]!.ttlMs!);
              }

              // 5. inactive reports on 75s cadence; inactive -> active is a no-op;
              // background sends IMMEDIATELY without waiting on any timer (zero TestClock.adjust!)
              // and goes silent during background + unknown!
              state.platform.appState.set("inactive");
              yield* TestClock.adjust("75 seconds");
              expect(hA.activityReports.at(-1)).toMatchObject({
                appState: "inactive",
                visible: true,
                focused: true,
                recentlyInteracted: true,
              });
              const aBeforeActive = hA.activityReports.length;
              state.platform.appState.set("active");
              yield* TestClock.adjust("1 second");
              expect(hA.activityReports.length).toBe(aBeforeActive);

              // Zero-timer backgrounding!
              const bgSent = yield* Queue.unbounded<ClientActivityReportInput>();
              hA.setRpcHandler(WS_METHODS.serverReportClientActivity, ({ socket, request }) =>
                Effect.gen(function* () {
                  const decoded = decodeActivityReport(request.payload);
                  hA.activityReports.push(decoded);
                  yield* Queue.offer(bgSent, decoded);
                  socket.sendExitSuccess(request.id, null);
                }),
              );
              state.platform.appState.set("background");
              const immediateBg = yield* Queue.take(bgSent);
              expect(immediateBg).toMatchObject({
                appState: "background",
                visible: false,
                focused: false,
              });
              hA.setRpcHandler(WS_METHODS.serverReportClientActivity, undefined);

              // Silence while backgrounded (150s) and unknown (90s).
              const aWhileBg = hA.activityReports.length;
              yield* TestClock.adjust("150 seconds");
              expect(hA.activityReports.length).toBe(aWhileBg);
              state.platform.appState.set("unknown");
              yield* TestClock.adjust("90 seconds");
              expect(hA.activityReports.length).toBe(aWhileBg);

              // 6. Reconnect re-reports immediately even inside the 15s unchanged-skip window!
              state.platform.appState.set("active");
              yield* TestClock.adjust("1 second");
              const aBeforeDrop = hA.activityReports.length;
              // Drop socket so supervisor enters backoff, toggle background->active while disconnected,
              // then reconnect to generation 2 -> must report immediately!
              hA.endpointBehavior(hA.httpBaseUrl).failSocketOpen = true;
              hA.dropSockets();
              yield* state.awaitState(
                hostA.environmentId,
                (s) => s.phase === "backoff",
                "hostA backoff",
              );
              state.platform.appState.set("background");
              yield* TestClock.adjust("1 second");
              state.platform.appState.set("active");
              yield* TestClock.adjust("2 seconds");
              expect(hA.activityReports.length).toBe(aBeforeDrop);

              hA.endpointBehavior(hA.httpBaseUrl).failSocketOpen = false;
              yield* state.registry().retryNow(hostA.environmentId);
              yield* state.awaitState(
                hostA.environmentId,
                (s) => s.phase === "connected" && s.generation >= 2,
                "hostA reconnected gen 2",
              );
              yield* TestClock.adjust("1 second");
              expect(hA.activityReports.length).toBeGreaterThan(aBeforeDrop);

              yield* Scope.close(reporterScope, Exit.void);
            }),
        ),
      );
    },
  );

  it.effect(
    "handles slow background RPC races, late-ack re-assertion, bounded +2s renewal retry, and clean shutdown over real RpcSession",
    () => {
      const hostA = Story.Host.define(EnvironmentId.make("race-env-a"), {
        label: "Race A",
        httpBaseUrl: "https://race-a.example.test",
      });
      const hostB = Story.Host.define(EnvironmentId.make("race-env-b"), {
        label: "Race B",
        httpBaseUrl: "https://race-b.example.test",
      });

      const story = Story.make({
        name: "background-activity-races-and-retries",
        hosts: [hostA, hostB],
      });

      return story(
        Story.Client.registerBearer(hostA, { bearerToken: "tok-race-a" }),
        Story.Client.registerBearer(hostB, { bearerToken: "tok-race-b" }),
        Story.Client.awaitConnected(hostA, { minGeneration: 1 }),
        Story.Client.awaitConnected(hostB, { minGeneration: 1 }),
        Story.do(
          "verifies quick resume over slow background RPC, slow-link single re-assert, bounded +2s retry, and clean scope shutdown",
          (state) =>
            Effect.gen(function* () {
              const hA = state.host(hostA);
              const hB = state.host(hostB);

              // 1. Slow background RPC (2s) on hostA while user quickly resumes foreground:
              // foreground goes out promptly, late background ack re-asserts foreground ONCE
              // for hostA only, and never clobbers hostA's last-sent state.
              const delivered: Array<{
                readonly envId: EnvironmentId;
                readonly visible: boolean;
                readonly atMs: number;
              }> = [];
              let modeA:
                | "normal"
                | "delay-bg-2s"
                | "slow-500ms"
                | "fail-once"
                | "fail-always"
                | "hang-once" = "delay-bg-2s";

              const wireHandler =
                (envId: EnvironmentId, isA: boolean) =>
                ({
                  socket,
                  request,
                }: {
                  readonly socket: FakeWebSocket;
                  readonly request: { readonly id: string | number; readonly payload: unknown };
                }) =>
                  Effect.gen(function* () {
                    const decoded = decodeActivityReport(request.payload);
                    if (isA) {
                      if (modeA === "delay-bg-2s" && !decoded.visible) {
                        yield* Effect.sleep("2 seconds");
                      } else if (modeA === "slow-500ms") {
                        yield* Effect.sleep("500 millis");
                      } else if (modeA === "fail-once") {
                        modeA = "normal";
                        delivered.push({
                          envId,
                          visible: decoded.visible,
                          atMs: yield* Clock.currentTimeMillis,
                        });
                        socket.sendExitFailure(request.id, [
                          {
                            _tag: "Fail",
                            error: {
                              _tag: "EnvironmentAuthorizationError",
                              message: "transient",
                              requiredScope: "orchestration:read",
                            },
                          },
                        ]);
                        return;
                      } else if (modeA === "fail-always") {
                        delivered.push({
                          envId,
                          visible: decoded.visible,
                          atMs: yield* Clock.currentTimeMillis,
                        });
                        socket.sendExitFailure(request.id, [
                          {
                            _tag: "Fail",
                            error: {
                              _tag: "EnvironmentAuthorizationError",
                              message: "offline",
                              requiredScope: "orchestration:read",
                            },
                          },
                        ]);
                        return;
                      } else if (modeA === "hang-once") {
                        modeA = "normal";
                        delivered.push({
                          envId,
                          visible: decoded.visible,
                          atMs: yield* Clock.currentTimeMillis,
                        });
                        return yield* Effect.never;
                      }
                    }
                    delivered.push({
                      envId,
                      visible: decoded.visible,
                      atMs: yield* Clock.currentTimeMillis,
                    });
                    socket.sendExitSuccess(request.id, null);
                  });

              hA.setRpcHandler(
                WS_METHODS.serverReportClientActivity,
                wireHandler(hostA.environmentId, true),
              );
              hB.setRpcHandler(
                WS_METHODS.serverReportClientActivity,
                wireHandler(hostB.environmentId, false),
              );

              const activity = makeBackgroundActivity({
                clientKind: "mobile",
                clientId: Effect.succeed("mobile-race"),
                appState: state.platform.appState,
              });
              const reporterScope = yield* Scope.make();
              yield* Layer.buildWithScope(
                activity.layerReporter.pipe(
                  Layer.provide(
                    Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, state.registry()),
                  ),
                ),
                reporterScope,
              );

              yield* TestClock.adjust("1 second");
              const aEvents = () => delivered.filter((d) => d.envId === hostA.environmentId);
              const bEvents = () => delivered.filter((d) => d.envId === hostB.environmentId);
              expect(aEvents().map((d) => d.visible)).toEqual([true]);

              // Background -> quick resume 500ms later while hostA's 2s background RPC is in flight.
              state.platform.appState.set("background");
              yield* Effect.yieldNow;
              yield* TestClock.adjust("500 millis");
              state.platform.appState.set("active");
              yield* Effect.yieldNow;
              yield* TestClock.adjust("500 millis");
              expect(aEvents().map((d) => d.visible)).toEqual([true, true]);

              // 2s background RPC finishes -> client re-asserts foreground once ONLY for hostA.
              yield* TestClock.adjust("1000 millis");
              yield* Effect.yieldNow;
              yield* TestClock.adjust("500 millis");
              expect(aEvents().map((d) => d.visible)).toEqual([true, true, false, true]);
              expect(bEvents().map((d) => d.visible)).toEqual([true, false, true]);

              // Subsequent scope edit on hostB skips hostA (proves late bg ack didn't clobber hostA!).
              const aCountBeforeBEdit = aEvents().length;
              const relB = yield* activity.observeSubscription({
                environmentId: hostB.environmentId,
                method: WS_METHODS.subscribeVcsStatus,
                input: { cwd: "/ws-b" },
              });
              yield* TestClock.adjust("1 second");
              expect(aEvents()).toHaveLength(aCountBeforeBEdit);
              yield* relB;

              // 2. Slow-link (500ms per RPC): rapid background -> active re-asserts ONCE then goes quiet.
              modeA = "slow-500ms";
              const aBeforeSlow = aEvents().length;
              state.platform.appState.set("background");
              yield* TestClock.adjust("100 millis");
              state.platform.appState.set("active");
              yield* TestClock.adjust("10 seconds");
              // Exactly: [false (bg), true (resume), true (single re-assert)] -> no ping-pong!
              expect(
                aEvents()
                  .slice(aBeforeSlow)
                  .map((d) => d.visible),
              ).toEqual([false, true, true]);

              // 2b. Slow/stalled reconnect-while-backgrounded activity RPC does not stall foreground
              // resume or rapid background oscillation, and late ack re-asserts foreground!
              modeA = "normal";
              state.platform.appState.set("background");
              yield* Effect.yieldNow;
              yield* TestClock.adjust("500 millis");
              // Drop socket and reconnect while backgrounded with a stalled (hanging) background RPC.
              hA.endpointBehavior(hA.httpBaseUrl).failSocketOpen = true;
              hA.dropSockets();
              yield* state.awaitState(
                hostA.environmentId,
                (s) => s.phase === "backoff",
                "hostA backoff while bg",
              );
              modeA = "hang-once";
              hA.endpointBehavior(hA.httpBaseUrl).failSocketOpen = false;
              yield* state.registry().retryNow(hostA.environmentId);
              yield* state.awaitState(
                hostA.environmentId,
                (s) => s.phase === "connected" && s.generation >= 2,
                "hostA reconnect gen 2 while bg",
              );
              yield* TestClock.adjust("300 millis");
              // Quick foreground resume while reconnect bg RPC is stalled -> delivers promptly (<15s)!
              const beforeResume = aEvents().length;
              state.platform.appState.set("active");
              yield* Effect.yieldNow;
              yield* TestClock.adjust("500 millis");
              expect(
                aEvents()
                  .slice(beforeResume)
                  .map((d) => d.visible),
              ).toEqual([true]);
              // Rapid oscillation back to background also delivers immediately!
              state.platform.appState.set("background");
              yield* Effect.yieldNow;
              yield* TestClock.adjust("100 millis");
              expect(
                aEvents()
                  .slice(beforeResume)
                  .map((d) => d.visible),
              ).toEqual([true, false]);

              // Reconnect again while backgrounded with a 2s delayed bg RPC, resume foreground,
              // and verify the late bg ack triggers a single foreground re-assertion!
              hA.endpointBehavior(hA.httpBaseUrl).failSocketOpen = true;
              hA.dropSockets();
              yield* state.awaitState(
                hostA.environmentId,
                (s) => s.phase === "backoff",
                "hostA backoff gen 2",
              );
              modeA = "delay-bg-2s";
              hA.endpointBehavior(hA.httpBaseUrl).failSocketOpen = false;
              yield* state.registry().retryNow(hostA.environmentId);
              yield* state.awaitState(
                hostA.environmentId,
                (s) => s.phase === "connected" && s.generation >= 3,
                "hostA reconnect gen 3",
              );
              yield* Effect.yieldNow;
              yield* Effect.yieldNow;
              yield* TestClock.adjust("300 millis");
              yield* Effect.yieldNow;
              const beforeDelayedResume = aEvents().length;
              state.platform.appState.set("active");
              yield* Effect.yieldNow;
              yield* TestClock.adjust("500 millis");
              expect(
                aEvents()
                  .slice(beforeDelayedResume)
                  .map((d) => d.visible),
              ).toEqual([true]);
              yield* TestClock.adjust("2 seconds");
              yield* Effect.yieldNow;
              yield* TestClock.adjust("500 millis");
              expect(
                aEvents()
                  .slice(beforeDelayedResume)
                  .map((d) => d.visible),
              ).toEqual([true, false, true]);

              // 3. Bounded +2s retry on failed periodic renewal, capped at 1 retry per tick,
              // cancelled on backgrounding, and worst-case 15s RPC timeout still fits under 120s TTL!
              modeA = "normal";
              yield* TestClock.adjust("1 second");
              // Trigger an active scope report so we have a clean baseline timestamp.
              const relRetry = yield* activity.observeSubscription({
                environmentId: hostA.environmentId,
                method: WS_METHODS.subscribeVcsStatus,
                input: { cwd: "/ws-retry" },
              });
              yield* TestClock.adjust("1 second");
              const lastGoodAt = aEvents().at(-1)!.atMs;
              const beforeRetryLen = aEvents().length;

              // Next periodic renewal fails once -> single retry succeeds 2s later (< 120s TTL!).
              modeA = "fail-once";
              yield* TestClock.adjust("80 seconds");
              const retrySlice = aEvents().slice(beforeRetryLen);
              expect(retrySlice).toHaveLength(2);
              expect(retrySlice[1]!.atMs - retrySlice[0]!.atMs).toBe(2_000);
              expect(retrySlice[1]!.atMs - lastGoodAt).toBeLessThan(120_000);

              // If both renewal and its +2s retry fail, stop retrying until the next 75s tick!
              const beforeFailAlways = aEvents().length;
              modeA = "fail-always";
              yield* TestClock.adjust("74 seconds");
              expect(aEvents().slice(beforeFailAlways)).toHaveLength(2);

              // Backgrounding while a retry is pending cancels the retry!
              const beforeCancel = aEvents().length;
              modeA = "fail-once";
              for (let s = 0; s < 80; s++) {
                yield* TestClock.adjust("1 second");
                if (aEvents().length > beforeCancel) break;
              }
              expect(aEvents().length).toBe(beforeCancel + 1);
              state.platform.appState.set("background");
              yield* TestClock.adjust("5 seconds");
              // Only the failed renewal + immediate background report (no +2s foreground retry!).
              expect(
                aEvents()
                  .slice(beforeCancel)
                  .map((d) => d.visible),
              ).toEqual([true, false]);

              // Resume and verify worst-case 15s RPC timeout retries at +2s (total < 120s TTL).
              modeA = "normal";
              state.platform.appState.set("active");
              yield* TestClock.adjust("1 second");
              const goodBeforeHang = aEvents().at(-1)!.atMs;
              const beforeHang = aEvents().length;
              modeA = "hang-once";
              yield* TestClock.adjust("95 seconds");
              const hangSlice = aEvents().slice(beforeHang);
              expect(hangSlice).toHaveLength(2);
              expect(hangSlice[1]!.atMs - hangSlice[0]!.atMs).toBe(17_000);
              expect(hangSlice[1]!.atMs - goodBeforeHang).toBeLessThan(120_000);

              // 4. Clean shutdown: closing reporter scope emits zero further reports over 300s!
              yield* relRetry;
              const totalBeforeClose = delivered.length;
              yield* Scope.close(reporterScope, Exit.void);
              yield* TestClock.adjust("300 seconds");
              expect(delivered).toHaveLength(totalBeforeClose);
            }),
        ),
      );
    },
  );
});
