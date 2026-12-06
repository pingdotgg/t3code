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

import { PrimaryConnectionTarget, type PreparedConnection } from "../connection/model.ts";
import { type WebSocketWithBootstrapFrames } from "./bootstrapProtocol.ts";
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
const requestFrame = (id: string, tag: string, payload: unknown) =>
  encodeJson({ _tag: "Request", id, tag, payload, headers: [] });
const chunkFrame = (requestId: unknown, ...values: ReadonlyArray<unknown>) =>
  encodeJson({ _tag: "Chunk", requestId, values });
const CONFIG_REQUEST = requestFrame("boot:config", WS_METHODS.subscribeServerConfig, {
  workspaceSnapshotsOnDemand: true,
});
const CONFIG_CHUNK = chunkFrame("boot:config", {
  version: 1,
  type: "snapshot",
  config: ENCODED_CONFIG,
});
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
  it.effect("adopts pre-sent requests whose payload matches, without a duplicate Request", () =>
    Effect.gen(function* () {
      // Socket is already open with Chunk #1 buffered for both pre-sent requests.
      const { session, socket } = yield* makeEarlySession({
        alreadyOpen: true,
        sentBootstrapFramePayloads: [
          CONFIG_REQUEST,
          // Native emits a different key order than JS; the match must ignore it.
          requestFrame("boot:shell", ORCHESTRATION_V2_WS_METHODS.subscribeShell, {
            requestCompletionMarker: true,
            afterSequence: 10,
            omitIdleSubagents: true,
          }),
        ],
        initialBufferedMessages: [CONFIG_CHUNK, chunkFrame("boot:shell", { kind: "synchronized" })],
      });

      expect((yield* session.initialConfig).cwd).toBe(SERVER_CONFIG.cwd);

      const shellFiber = yield* session.client[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({
        omitIdleSubagents: true,
        afterSequence: 10,
        requestCompletionMarker: true,
      }).pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);

      const shellAck = yield* awaitSentFrame(
        socket,
        (frame) => frame._tag === "Ack" && frame.requestId === "boot:shell",
      );
      expect(shellAck).toEqual({ _tag: "Ack", requestId: "boot:shell" });
      expect(decodeSent(socket).filter((frame) => frame._tag === "Request")).toEqual([]);

      socket.serverMessage(
        chunkFrame("boot:shell", { kind: "project.removed", sequence: 11, projectId: "project-1" }),
      );
      expect(Array.from(yield* Fiber.join(shellFiber))).toEqual([
        { kind: "synchronized" },
        { kind: "project.removed", sequence: 11, projectId: "project-1" },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("interrupts a mismatched pre-sent request and sends the real one", () =>
    Effect.gen(function* () {
      const { session, socket } = yield* makeEarlySession({
        alreadyOpen: true,
        sentBootstrapFramePayloads: [
          CONFIG_REQUEST,
          requestFrame("boot:shell", ORCHESTRATION_V2_WS_METHODS.subscribeShell, {
            afterSequence: 10,
            requestCompletionMarker: true,
          }),
        ],
        initialBufferedMessages: [
          CONFIG_CHUNK,
          chunkFrame("boot:shell", { kind: "project.removed", sequence: 99, projectId: "stale" }),
        ],
      });
      yield* session.ready;

      const shellFiber = yield* session.client[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({
        afterSequence: 20,
        requestCompletionMarker: true,
      }).pipe(Stream.take(1), Stream.runCollect, Effect.forkChild);

      yield* awaitSentFrame(
        socket,
        (frame) => frame._tag === "Interrupt" && frame.requestId === "boot:shell",
      );
      const realRequest = yield* awaitSentFrame(
        socket,
        (frame) =>
          frame._tag === "Request" && frame.tag === ORCHESTRATION_V2_WS_METHODS.subscribeShell,
      );
      expect(realRequest.payload).toEqual({ afterSequence: 20, requestCompletionMarker: true });

      socket.serverMessage(
        chunkFrame("boot:shell", { kind: "project.removed", sequence: 100, projectId: "late" }),
      );
      socket.serverMessage(chunkFrame(realRequest.id, { kind: "synchronized" }));
      expect(Array.from(yield* Fiber.join(shellFiber))).toEqual([{ kind: "synchronized" }]);
    }).pipe(Effect.scoped),
  );
});
