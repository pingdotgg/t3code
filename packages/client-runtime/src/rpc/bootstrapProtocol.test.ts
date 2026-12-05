import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  ServerConfig,
  type ServerConfig as ServerConfigType,
  WS_METHODS,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Socket from "effect/socket/Socket";
import * as TestClock from "effect/testing/TestClock";

import { PrimaryConnectionTarget, type PreparedConnection } from "../connection/model.ts";
import {
  canonicalPayloadKey,
  MAX_UNCLAIMED_BOOTSTRAP_FRAMES,
  type WebSocketWithBootstrapFrames,
} from "./bootstrapProtocol.ts";
import * as RpcSession from "./session.ts";

type SocketEventType = "open" | "message" | "close" | "error";
type SocketEvent = {
  readonly code?: number;
  readonly data?: unknown;
  readonly reason?: string;
  readonly type: SocketEventType;
};
type SocketListener = (event: SocketEvent) => void;

class EarlyTestWebSocket implements WebSocketWithBootstrapFrames {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readyState: number;
  readonly url: string;
  readonly sent: Array<string> = [];
  readonly sentChanges: Queue.Queue<void>;
  readonly sentBootstrapFramePayloads?: ReadonlyArray<string>;
  private readonly initialBufferedMessages: Array<string>;
  private readonly listeners = new Map<SocketEventType, Set<SocketListener>>();

  constructor(
    url: string,
    sentChanges: Queue.Queue<void>,
    options?: {
      readonly alreadyOpen?: boolean;
      readonly sentBootstrapFramePayloads?: ReadonlyArray<string>;
      readonly initialBufferedMessages?: ReadonlyArray<string>;
    },
  ) {
    this.url = url;
    this.sentChanges = sentChanges;
    this.readyState =
      options?.alreadyOpen === true ? EarlyTestWebSocket.OPEN : EarlyTestWebSocket.CONNECTING;
    if (options?.sentBootstrapFramePayloads !== undefined) {
      this.sentBootstrapFramePayloads = options.sentBootstrapFramePayloads;
    }
    this.initialBufferedMessages = [...(options?.initialBufferedMessages ?? [])];
  }

  addEventListener(type: SocketEventType, listener: SocketListener) {
    const listeners = this.listeners.get(type) ?? new Set<SocketListener>();
    listeners.add(listener);
    this.listeners.set(type, listeners);
    // Simulate a native early socket draining its already-received frames when Effect's Socket attaches.
    if (type === "message" && this.initialBufferedMessages.length > 0 && listeners.size >= 2) {
      const queued = this.initialBufferedMessages.splice(0, this.initialBufferedMessages.length);
      for (const data of queued) {
        this.emit("message", { type: "message", data });
      }
    }
  }

  removeEventListener(type: SocketEventType, listener: SocketListener) {
    this.listeners.get(type)?.delete(listener);
  }

  send(data: string | Uint8Array<ArrayBuffer>) {
    if (typeof data !== "string") return;
    this.sent.push(data);
    Queue.offerUnsafe(this.sentChanges, undefined);
  }

  close(code = 1000, reason = "") {
    if (this.readyState === EarlyTestWebSocket.CLOSED) return;
    this.readyState = EarlyTestWebSocket.CLOSED;
    this.emit("close", { type: "close", code, reason });
  }

  open() {
    this.readyState = EarlyTestWebSocket.OPEN;
    this.emit("open", { type: "open" });
  }

  serverMessage(data: string) {
    this.emit("message", { type: "message", data });
  }

  private emit(type: SocketEventType, event: SocketEvent) {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }
}

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-boot"),
  label: "Boot environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const PREPARED: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: TARGET.httpBaseUrl,
  socketUrl: "wss://environment.example.test/ws",
  httpAuthorization: null,
  target: TARGET,
};

const SERVER_CONFIG: ServerConfigType = {
  environment: {
    environmentId: TARGET.environmentId,
    label: TARGET.label,
    platform: { os: "darwin", arch: "arm64" },
    serverVersion: "0.0.0-test",
    capabilities: { repositoryIdentity: true, connectionProbe: true },
  },
  auth: {
    policy: "loopback-browser",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["browser-session-cookie", "bearer-access-token"],
    sessionCookieName: "t3_session",
  },
  cwd: "/tmp/workspace",
  keybindingsConfigPath: "/tmp/workspace/keybindings.json",
  keybindings: [],
  issues: [],
  providers: [],
  availableEditors: [],
  observability: {
    logsDirectoryPath: "/tmp/logs",
    localTracingEnabled: false,
    otlpTracesEnabled: false,
    otlpMetricsEnabled: false,
    otlpLogsEnabled: false,
  },
  settings: DEFAULT_SERVER_SETTINGS,
};

const encodeServerConfig = Schema.encodeSync(ServerConfig);
const ENCODED_CONFIG = encodeServerConfig(SERVER_CONFIG);
const encodeJson = (value: unknown) => JSON.stringify(value);
const decodeSent = (socket: EarlyTestWebSocket) =>
  socket.sent.map((frame) => JSON.parse(frame) as Record<string, unknown>);

const awaitSentFrame = Effect.fn("BootstrapTest.awaitSentFrame")(function* (
  socket: EarlyTestWebSocket,
  predicate: (frame: Record<string, unknown>) => boolean,
) {
  for (;;) {
    const found = decodeSent(socket).find(predicate);
    if (found !== undefined) return found;
    yield* Queue.take(socket.sentChanges);
  }
});

const makeEarlySession = Effect.fn("BootstrapTest.makeEarlySession")(function* (options: {
  readonly alreadyOpen?: boolean;
  readonly sentBootstrapFramePayloads?: ReadonlyArray<string>;
  readonly initialBufferedMessages?: ReadonlyArray<string>;
}) {
  const sentChanges = yield* Queue.unbounded<void>();
  const created = yield* Deferred.make<EarlyTestWebSocket>();
  const layer = RpcSession.layer({}).pipe(
    Layer.provide(
      Layer.succeed(Socket.WebSocketConstructor, (url) => {
        const socket = new EarlyTestWebSocket(url, sentChanges, options);
        Deferred.doneUnsafe(created, Exit.succeed(socket));
        return socket as unknown as globalThis.WebSocket;
      }),
    ),
  );
  const factory = yield* RpcSession.RpcSessionFactory.pipe(Effect.provide(layer));
  const session = yield* factory.connect(PREPARED);
  const socket = yield* Deferred.await(created);
  return { session, socket };
});

describe("BootstrapProtocolAdapter", () => {
  it("canonicalizes object key order and drops undefined keys", () => {
    expect(
      canonicalPayloadKey({
        b: 2,
        a: { y: true, x: undefined, z: [1, undefined, "ok"] },
        ignored: undefined,
      }),
    ).toBe('{"a":{"y":true,"z":[1,null,"ok"]},"b":2}');
    expect(canonicalPayloadKey({ a: 1, b: 2 })).toBe(canonicalPayloadKey({ b: 2, a: 1 }));
  });

  it.effect(
    "adopts exact-match pre-buffered Chunk #1 via readerReadyLatch, rewrites Ack -> bootId, and forwards live Chunk #2",
    () =>
      Effect.gen(function* () {
        const configRequestFrame = encodeJson({
          _tag: "Request",
          id: "boot:config",
          tag: WS_METHODS.subscribeServerConfig,
          payload: { workspaceSnapshotsOnDemand: true },
          headers: [],
        });
        const shellRequestFrame = encodeJson({
          _tag: "Request",
          id: "boot:shell",
          tag: ORCHESTRATION_V2_WS_METHODS.subscribeShell,
          // Different key ordering than JS will emit; canonicalPayloadKey must match.
          payload: {
            requestCompletionMarker: true,
            afterSequence: 10,
            omitIdleSubagents: true,
          },
          headers: [],
        });
        const configChunk1 = encodeJson({
          _tag: "Chunk",
          requestId: "boot:config",
          values: [{ version: 1, type: "snapshot", config: ENCODED_CONFIG }],
        });
        const shellChunk1 = encodeJson({
          _tag: "Chunk",
          requestId: "boot:shell",
          values: [{ kind: "synchronized" }],
        });

        // Socket is ALREADY OPEN with pre-buffered Chunk #1 for both boot:config and boot:shell!
        // Without readerReadyLatch, makeProtocolSocket would broadcast and drop them before RpcClient.make runs.
        const { session, socket } = yield* makeEarlySession({
          alreadyOpen: true,
          sentBootstrapFramePayloads: [configRequestFrame, shellRequestFrame],
          initialBufferedMessages: [configChunk1, shellChunk1],
        });

        // Config adopted immediately without sending a duplicate wire Request!
        const config = yield* session.initialConfig;
        expect(config.cwd).toBe(SERVER_CONFIG.cwd);
        const configAck = yield* awaitSentFrame(
          socket,
          (frame) => frame._tag === "Ack" && frame.requestId === "boot:config",
        );
        expect(configAck).toEqual({ _tag: "Ack", requestId: "boot:config" });
        expect(
          decodeSent(socket).filter(
            (frame) => frame._tag === "Request" && frame.tag === WS_METHODS.subscribeServerConfig,
          ),
        ).toEqual([]);

        const framesBeforeShell = yield* session.inboundFrames;

        // Subscribe to shell with matching payload (different property order + undefined field).
        const shellFiber = yield* session.client[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({
          omitIdleSubagents: true,
          afterSequence: 10,
          requestCompletionMarker: true,
        }).pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);

        // Ack for adopted Chunk #1 is rewritten to boot:shell, and NO duplicate subscribeShell Request is sent!
        const shellAck = yield* awaitSentFrame(
          socket,
          (frame) => frame._tag === "Ack" && frame.requestId === "boot:shell",
        );
        expect(shellAck).toEqual({ _tag: "Ack", requestId: "boot:shell" });
        expect(
          decodeSent(socket).filter(
            (frame) =>
              frame._tag === "Request" && frame.tag === ORCHESTRATION_V2_WS_METHODS.subscribeShell,
          ),
        ).toEqual([]);
        // Replayed Chunk #1 incremented inboundFrames and cleared awaitingReply.
        expect(yield* session.inboundFrames).toBeGreaterThan(framesBeforeShell);
        expect(yield* session.awaitingReply).toBe(false);

        // Live Chunk #2 arrives under boot:shell and is rewritten FIFO to JS's requestId!
        socket.serverMessage(
          encodeJson({
            _tag: "Chunk",
            requestId: "boot:shell",
            values: [{ kind: "project.removed", sequence: 11, projectId: "project-1" }],
          }),
        );
        const received = Array.from(yield* Fiber.join(shellFiber));
        expect(received).toEqual([
          { kind: "synchronized" },
          { kind: "project.removed", sequence: 11, projectId: "project-1" },
        ]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "abandons mismatched same-tag bootstrap entry, sends Interrupt(bootId), and sends real JS Request",
    () =>
      Effect.gen(function* () {
        const configRequestFrame = encodeJson({
          _tag: "Request",
          id: "boot:config",
          tag: WS_METHODS.subscribeServerConfig,
          payload: { workspaceSnapshotsOnDemand: true },
          headers: [],
        });
        const shellRequestFrame = encodeJson({
          _tag: "Request",
          id: "boot:shell",
          tag: ORCHESTRATION_V2_WS_METHODS.subscribeShell,
          payload: { afterSequence: 10, requestCompletionMarker: true },
          headers: [],
        });

        const { session, socket } = yield* makeEarlySession({
          alreadyOpen: true,
          sentBootstrapFramePayloads: [configRequestFrame, shellRequestFrame],
          initialBufferedMessages: [
            encodeJson({
              _tag: "Chunk",
              requestId: "boot:config",
              values: [{ version: 1, type: "snapshot", config: ENCODED_CONFIG }],
            }),
            // Buffered frame for mismatched boot:shell must be dropped, never leaked!
            encodeJson({
              _tag: "Chunk",
              requestId: "boot:shell",
              values: [{ kind: "project.removed", sequence: 99, projectId: "stale-project" }],
            }),
          ],
        });
        yield* session.ready;

        // JS subscribes with a DIFFERENT afterSequence (20 !== 10).
        const shellFiber = yield* session.client[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({
          afterSequence: 20,
          requestCompletionMarker: true,
        }).pipe(Stream.take(1), Stream.runCollect, Effect.forkChild);

        const interruptFrame = yield* awaitSentFrame(
          socket,
          (frame) => frame._tag === "Interrupt" && frame.requestId === "boot:shell",
        );
        expect(interruptFrame).toEqual({ _tag: "Interrupt", requestId: "boot:shell" });

        const realRequest = yield* awaitSentFrame(
          socket,
          (frame) =>
            frame._tag === "Request" && frame.tag === ORCHESTRATION_V2_WS_METHODS.subscribeShell,
        );
        expect(realRequest.payload).toEqual({ afterSequence: 20, requestCompletionMarker: true });

        // Late frames on abandoned boot:shell are dropped; only the real request's frames arrive.
        socket.serverMessage(
          encodeJson({
            _tag: "Chunk",
            requestId: "boot:shell",
            values: [{ kind: "project.removed", sequence: 100, projectId: "late-stale" }],
          }),
        );
        socket.serverMessage(
          encodeJson({
            _tag: "Chunk",
            requestId: realRequest.id,
            values: [{ kind: "synchronized" }],
          }),
        );

        expect(Array.from(yield* Fiber.join(shellFiber))).toEqual([{ kind: "synchronized" }]);
      }).pipe(Effect.scoped),
  );

  it.effect("replays buffered Exit(Failure) on adoption", () =>
    Effect.gen(function* () {
      const configRequestFrame = encodeJson({
        _tag: "Request",
        id: "boot:config",
        tag: WS_METHODS.subscribeServerConfig,
        payload: { workspaceSnapshotsOnDemand: true },
        headers: [],
      });
      const shellRequestFrame = encodeJson({
        _tag: "Request",
        id: "boot:shell",
        tag: ORCHESTRATION_V2_WS_METHODS.subscribeShell,
        payload: { afterSequence: 5, requestCompletionMarker: true },
        headers: [],
      });

      const { session, socket } = yield* makeEarlySession({
        alreadyOpen: true,
        sentBootstrapFramePayloads: [configRequestFrame, shellRequestFrame],
        initialBufferedMessages: [
          encodeJson({
            _tag: "Chunk",
            requestId: "boot:config",
            values: [{ version: 1, type: "snapshot", config: ENCODED_CONFIG }],
          }),
          encodeJson({
            _tag: "Exit",
            requestId: "boot:shell",
            exit: {
              _tag: "Failure",
              cause: [
                {
                  _tag: "Fail",
                  error: {
                    _tag: "EnvironmentAuthorizationError",
                    message: "Missing read scope",
                    requiredScope: "orchestration:read",
                  },
                },
              ],
            },
          }),
        ],
      });
      yield* session.ready;

      const error = yield* session.client[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({
        afterSequence: 5,
        requestCompletionMarker: true,
      }).pipe(Stream.runDrain, Effect.flip);

      expect(error).toMatchObject({
        _tag: "EnvironmentAuthorizationError",
        requiredScope: "orchestration:read",
      });
      expect(
        decodeSent(socket).filter(
          (frame) =>
            frame._tag === "Request" && frame.tag === ORCHESTRATION_V2_WS_METHODS.subscribeShell,
        ),
      ).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("replays buffered snapshot-required and terminal Exit(Success) cleanly", () =>
    Effect.gen(function* () {
      const configRequestFrame = encodeJson({
        _tag: "Request",
        id: "boot:config",
        tag: WS_METHODS.subscribeServerConfig,
        payload: { workspaceSnapshotsOnDemand: true },
        headers: [],
      });
      const shellRequestFrame = encodeJson({
        _tag: "Request",
        id: "boot:shell",
        tag: ORCHESTRATION_V2_WS_METHODS.subscribeShell,
        payload: { afterSequence: 1, httpSnapshotFallback: true },
        headers: [],
      });

      const { session } = yield* makeEarlySession({
        alreadyOpen: true,
        sentBootstrapFramePayloads: [configRequestFrame, shellRequestFrame],
        initialBufferedMessages: [
          encodeJson({
            _tag: "Chunk",
            requestId: "boot:config",
            values: [{ version: 1, type: "snapshot", config: ENCODED_CONFIG }],
          }),
          encodeJson({
            _tag: "Chunk",
            requestId: "boot:shell",
            values: [{ kind: "snapshot-required" }],
          }),
          encodeJson({
            _tag: "Exit",
            requestId: "boot:shell",
            exit: { _tag: "Success", value: null },
          }),
        ],
      });
      yield* session.ready;

      const items = Array.from(
        yield* session.client[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({
          afterSequence: 1,
          httpSnapshotFallback: true,
        }).pipe(Stream.runCollect),
      );
      expect(items).toEqual([{ kind: "snapshot-required" }]);
    }).pipe(Effect.scoped),
  );

  it.effect("abandons unclaimed bootstrap entries and sends Interrupt(bootId) after 3s TTL", () =>
    Effect.gen(function* () {
      const configRequestFrame = encodeJson({
        _tag: "Request",
        id: "boot:config",
        tag: WS_METHODS.subscribeServerConfig,
        payload: { workspaceSnapshotsOnDemand: true },
        headers: [],
      });
      const threadRequestFrame = encodeJson({
        _tag: "Request",
        id: "boot:thread",
        tag: ORCHESTRATION_V2_WS_METHODS.subscribeThread,
        payload: { threadId: "thread-1", afterSequence: 5 },
        headers: [],
      });

      const { session, socket } = yield* makeEarlySession({
        alreadyOpen: true,
        sentBootstrapFramePayloads: [configRequestFrame, threadRequestFrame],
        initialBufferedMessages: [
          encodeJson({
            _tag: "Chunk",
            requestId: "boot:config",
            values: [{ version: 1, type: "snapshot", config: ENCODED_CONFIG }],
          }),
        ],
      });
      yield* session.ready;

      yield* TestClock.adjust("2999 millis");
      expect(
        decodeSent(socket).filter(
          (frame) => frame._tag === "Interrupt" && frame.requestId === "boot:thread",
        ),
      ).toEqual([]);

      yield* TestClock.adjust("1 millis");
      const interrupt = yield* awaitSentFrame(
        socket,
        (frame) => frame._tag === "Interrupt" && frame.requestId === "boot:thread",
      );
      expect(interrupt).toEqual({ _tag: "Interrupt", requestId: "boot:thread" });
      // Adopted boot:config must NOT be interrupted by the unclaimed TTL timer.
      expect(
        decodeSent(socket).filter(
          (frame) => frame._tag === "Interrupt" && frame.requestId === "boot:config",
        ),
      ).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect(
    "abandons and interrupts an unclaimed bootstrap stream if its buffer exceeds 64 frames",
    () =>
      Effect.gen(function* () {
        const configRequestFrame = encodeJson({
          _tag: "Request",
          id: "boot:config",
          tag: WS_METHODS.subscribeServerConfig,
          payload: { workspaceSnapshotsOnDemand: true },
          headers: [],
        });
        const shellRequestFrame = encodeJson({
          _tag: "Request",
          id: "boot:shell",
          tag: ORCHESTRATION_V2_WS_METHODS.subscribeShell,
          payload: { afterSequence: 10 },
          headers: [],
        });

        const { session, socket } = yield* makeEarlySession({
          alreadyOpen: true,
          sentBootstrapFramePayloads: [configRequestFrame, shellRequestFrame],
          initialBufferedMessages: [
            encodeJson({
              _tag: "Chunk",
              requestId: "boot:config",
              values: [{ version: 1, type: "snapshot", config: ENCODED_CONFIG }],
            }),
          ],
        });
        yield* session.ready;

        for (let i = 0; i < MAX_UNCLAIMED_BOOTSTRAP_FRAMES + 1; i += 1) {
          socket.serverMessage(
            encodeJson({
              _tag: "Chunk",
              requestId: "boot:shell",
              values: [{ kind: "project.removed", sequence: i + 1, projectId: `project-${i}` }],
            }),
          );
        }

        const interrupt = yield* awaitSentFrame(
          socket,
          (frame) => frame._tag === "Interrupt" && frame.requestId === "boot:shell",
        );
        expect(interrupt).toEqual({ _tag: "Interrupt", requestId: "boot:shell" });
      }).pipe(Effect.scoped),
  );
});
