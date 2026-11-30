import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
  type ServerConfig as ServerConfigType,
  ServerConfigStreamEvent,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "@effect/vitest";
import {
  decodeEdgeMuxFrame,
  decodeJsonPayload,
  EDGE_MUX_VERSION,
  EdgeE2eeSession,
  EdgeMuxFlags,
  EdgeMuxFrameType,
  encodeEdgeMuxFrame,
  encodeJsonPayload,
  maybeCompressPayload,
  packBatchPayloads,
} from "@t3tools/shared/edgeMux";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import { type ConnectionCatalogEntry, DpopConnectionCredential } from "../connection/catalog.ts";
import * as ConnectionCredentialStore from "../connection/credentialStore.ts";
import { type PreparedConnection, RelayConnectionTarget } from "../connection/model.ts";
import * as ConnectionProfileStore from "../connection/profileStore.ts";
import * as ConnectionResolver from "../connection/resolver.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as RelayEnvironmentDiscovery from "../relay/discovery.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import {
  createOpenConnectE2eeWebSocketConstructor,
  supportsOpenConnectE2eeRuntime,
} from "./e2eeSocket.ts";
import * as RpcHttp from "./http.ts";
import * as RpcSession from "./session.ts";

function toPem(label: string, der: ArrayBuffer): string {
  const bytes = new Uint8Array(der);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  const b64 = globalThis.btoa(bin);
  const lines = b64.match(/.{1,64}/g)?.join("\n") ?? b64;
  return `-----BEGIN ${label}-----\n${lines}\n-----END ${label}-----`;
}

async function generateEd25519Pair() {
  type SubtleKey = Parameters<typeof globalThis.crypto.subtle.exportKey>[1];
  const kp = (await globalThis.crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as unknown as { readonly publicKey: SubtleKey; readonly privateKey: SubtleKey };
  return {
    publicKeyPem: toPem(
      "PUBLIC KEY",
      await globalThis.crypto.subtle.exportKey("spki", kp.publicKey),
    ),
    privateKeyPem: toPem(
      "PRIVATE KEY",
      await globalThis.crypto.subtle.exportKey("pkcs8", kp.privateKey),
    ),
  };
}

class MockInnerWebSocket implements Socket.WebSocketLike {
  readyState = 0;
  binaryType = "blob";
  readonly url: string;
  readonly options: Socket.WebSocketConstructorOptions | undefined;
  readonly sent: Array<string | Uint8Array> = [];
  readonly closeCalls: Array<{ readonly code?: number; readonly reason?: string }> = [];
  private readonly listeners = new Map<string, Set<(event: Socket.WebSocketEvent) => void>>();
  onSend?: (data: string | Uint8Array) => void;

  constructor(url: string, options?: Socket.WebSocketConstructorOptions) {
    this.url = url;
    this.options = options;
  }

  addEventListener(
    type: "open" | "message" | "error" | "close",
    listener: (event: Socket.WebSocketEvent) => void,
    options?: { readonly once?: boolean },
  ) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    if (options?.once) {
      const onceListener = (event: Socket.WebSocketEvent) => {
        this.removeEventListener(type, onceListener);
        listener(event);
      };
      set.add(onceListener);
      return;
    }
    set.add(listener);
  }

  removeEventListener(
    type: "open" | "message" | "error" | "close",
    listener: (event: Socket.WebSocketEvent) => void,
  ) {
    this.listeners.get(type)?.delete(listener);
  }

  send(data: string | Uint8Array<ArrayBuffer>) {
    const copy = typeof data === "string" ? data : new Uint8Array(data);
    this.sent.push(copy);
    this.onSend?.(copy);
  }

  close(code?: number, reason?: string) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.closeCalls.push({
      ...(code !== undefined ? { code } : {}),
      ...(reason !== undefined ? { reason } : {}),
    });
    this.emit("close", {
      type: "close",
      ...(code !== undefined ? { code } : {}),
      ...(reason !== undefined ? { reason } : {}),
    });
  }

  open() {
    this.readyState = 1;
    this.emit("open", { type: "open" });
  }

  serverMessage(data: string | Uint8Array | ArrayBuffer) {
    this.emit("message", { type: "message", data });
  }

  private emit(type: string, event: Socket.WebSocketEvent) {
    for (const listener of Array.from(this.listeners.get(type) ?? [])) {
      listener(event);
    }
  }
}

const encodeStreamEvent = Schema.encodeSync(ServerConfigStreamEvent);

describe("createOpenConnectE2eeWebSocketConstructor", () => {
  it("strips wsTicket/dpop from URL, sends E2EE_INIT before auth, sends t3_ws_auth_v2 encrypted after E2EE_ACK, buffers outbound, and roundtrips single + batched compressed frames", async () => {
    const hostKeys = await generateEd25519Pair();
    const environmentId = "env-e2ee-1";
    let inner!: MockInnerWebSocket;

    const ctor = createOpenConnectE2eeWebSocketConstructor(
      (url, options) => {
        inner = new MockInnerWebSocket(url, options);
        return inner;
      },
      {
        environmentId,
        environmentPublicKey: hostKeys.publicKeyPem,
        clientDpopThumbprint: "dpop-jkt-123",
      },
    );

    const ws = ctor(
      "wss://abc123.env.example.com/ws?orchestrationProtocol=2&wsTicket=secret-ticket&dpop=dpop-jwt",
    );

    expect(inner.url).toBe("wss://abc123.env.example.com/ws?orchestrationProtocol=2");
    expect(inner.url).not.toContain("wsTicket");
    expect(inner.url).not.toContain("dpop");
    expect(inner.options).toBe("t3-rpc-v2");
    expect(ws.readyState).toBe(0);

    let opened = false;
    const received: string[] = [];
    let resolveThreeReceived!: () => void;
    const threeReceivedPromise = new Promise<void>((resolve) => {
      resolveThreeReceived = resolve;
    });
    const openedPromise = new Promise<void>((resolve) => {
      ws.addEventListener("open", () => {
        opened = true;
        resolve();
      });
    });
    ws.addEventListener("message", (event) => {
      if (typeof event.data === "string") {
        received.push(event.data);
        if (received.length >= 3) {
          resolveThreeReceived();
        }
      }
    });

    // Outbound sends before E2EE_ACK must be buffered and never leaked plaintext.
    ws.send('{"queued":1}');
    expect(inner.sent).toEqual([]);

    const initPromise = new Promise<Uint8Array>((resolve) => {
      inner.onSend = (data) => {
        if (data instanceof Uint8Array) resolve(data);
      };
    });

    inner.open();
    expect(opened).toBe(false);

    const initFrame = decodeEdgeMuxFrame(await initPromise);
    // Zero plaintext frames (including wsTicket/dpop) before E2EE_ACK verification.
    expect(inner.sent.some((item) => typeof item === "string")).toBe(false);
    expect(initFrame.type).toBe(EdgeMuxFrameType.E2EE_INIT);
    expect(initFrame.channelId).toBe(0);
    const initMsg = decodeJsonPayload<
      Parameters<typeof EdgeE2eeSession.acceptClientHandshake>[0]["init"]
    >(initFrame.payload);
    expect(initMsg.clientDpopThumbprint).toBe("dpop-jkt-123");

    const { ack, session: hostSession } = await EdgeE2eeSession.acceptClientHandshake({
      init: initMsg,
      environmentId,
      environmentPrivateKeyPem: hostKeys.privateKeyPem,
    });

    // Wrapper must still not be open before E2EE_ACK arrives.
    expect(opened).toBe(false);
    expect(ws.readyState).toBe(0);

    // Send E2EE_ACK on channelId 7; first two encrypted RPC_DATA frames must be t3_ws_auth_v2 then queued outbound.
    const postAckBinary: Uint8Array[] = [];
    let resolveTwoPostAck!: () => void;
    const twoPostAckPromise = new Promise<void>((resolve) => {
      resolveTwoPostAck = resolve;
    });
    inner.onSend = (data) => {
      if (data instanceof Uint8Array) {
        postAckBinary.push(data);
        if (postAckBinary.length >= 2) resolveTwoPostAck();
      }
    };
    inner.serverMessage(
      encodeEdgeMuxFrame({
        version: EDGE_MUX_VERSION,
        type: EdgeMuxFrameType.E2EE_ACK,
        flags: EdgeMuxFlags.NONE,
        channelId: 7,
        seq: 0,
        payload: encodeJsonPayload(ack),
      }),
    );

    await openedPromise;
    expect(opened).toBe(true);
    expect(ws.readyState).toBe(1);

    await twoPostAckPromise;
    const encryptedAuthFrame = decodeEdgeMuxFrame(postAckBinary[0]!);
    expect(encryptedAuthFrame.channelId).toBe(7);
    expect(encryptedAuthFrame.seq).toBe(0);
    expect((encryptedAuthFrame.flags & EdgeMuxFlags.ENCRYPTED_E2EE_V1) !== 0).toBe(true);
    expect(
      JSON.parse(new TextDecoder().decode(await hostSession.decryptFrame(encryptedAuthFrame))),
    ).toEqual({
      type: "t3_ws_auth_v2",
      wsTicket: "secret-ticket",
      dpop: "dpop-jwt",
    });

    const encryptedQueuedFrame = decodeEdgeMuxFrame(postAckBinary[1]!);
    expect(encryptedQueuedFrame.channelId).toBe(7);
    expect(encryptedQueuedFrame.seq).toBe(1);
    expect((encryptedQueuedFrame.flags & EdgeMuxFlags.ENCRYPTED_E2EE_V1) !== 0).toBe(true);
    expect(new TextDecoder().decode(await hostSession.decryptFrame(encryptedQueuedFrame))).toBe(
      '{"queued":1}',
    );

    // Send a live message post-open and verify monotonic seq.
    const liveEncryptedPromise = new Promise<Uint8Array>((resolve) => {
      inner.onSend = (data) => {
        if (data instanceof Uint8Array) resolve(data);
      };
    });
    ws.send('{"live":2}');
    const liveEncryptedFrame = decodeEdgeMuxFrame(await liveEncryptedPromise);
    expect(liveEncryptedFrame.seq).toBe(2);
    expect(new TextDecoder().decode(await hostSession.decryptFrame(liveEncryptedFrame))).toBe(
      '{"live":2}',
    );

    // "pong" heartbeat reply is ignored silently.
    inner.serverMessage("pong");

    // Server -> Client single encrypted UTF-8 frame.
    const singleReply = await hostSession.encryptFrame(
      7,
      new TextEncoder().encode('{"reply":"single-café"}'),
    );
    inner.serverMessage(encodeEdgeMuxFrame(singleReply));

    // Server -> Client compressed + batched encrypted UTF-8 frames.
    const packed = packBatchPayloads([
      new TextEncoder().encode('{"batch":1,"pad":"' + "x".repeat(1200) + '"}'),
      new TextEncoder().encode('{"batch":2,"emoji":"🔐"}'),
    ]);
    const compressed = await maybeCompressPayload(packed, 1);
    expect(compressed.compressed).toBe(true);
    const batchedReply = await hostSession.encryptFrame(
      7,
      compressed.bytes,
      EdgeMuxFlags.BATCHED_FRAMES | EdgeMuxFlags.COMPRESSED_DEFLATE_RAW,
    );
    inner.serverMessage(encodeEdgeMuxFrame(batchedReply));

    await threeReceivedPromise;

    expect(received[0]).toBe('{"reply":"single-café"}');
    expect(JSON.parse(received[1]!)).toMatchObject({ batch: 1 });
    expect(received[2]).toBe('{"batch":2,"emoji":"🔐"}');
  });

  it("fails closed (4403) without emitting open when E2EE_ACK signature is tampered or environmentPublicKey mismatches", async () => {
    for (const mode of ["tampered-signature", "wrong-public-key"] as const) {
      const hostKeys = await generateEd25519Pair();
      const otherKeys = await generateEd25519Pair();
      const environmentId = "env-e2ee-fail";
      let inner!: MockInnerWebSocket;

      const ctor = createOpenConnectE2eeWebSocketConstructor(
        (url, options) => {
          inner = new MockInnerWebSocket(url, options);
          return inner;
        },
        {
          environmentId,
          environmentPublicKey:
            mode === "wrong-public-key" ? otherKeys.publicKeyPem : hostKeys.publicKeyPem,
        },
      );

      const ws = ctor("wss://abc123.env.example.com/ws?wsTicket=t1");
      let opened = false;
      let errored = false;
      let closedEvent: Socket.WebSocketEvent | undefined;
      ws.addEventListener("open", () => {
        opened = true;
      });
      ws.addEventListener("error", () => {
        errored = true;
      });
      const closedPromise = new Promise<void>((resolve) => {
        ws.addEventListener("close", (ev) => {
          closedEvent = ev;
          resolve();
        });
      });

      const initPromise = new Promise<Uint8Array>((resolve) => {
        inner.onSend = (data) => {
          if (data instanceof Uint8Array) resolve(data);
        };
      });
      inner.open();

      const initFrame = decodeEdgeMuxFrame(await initPromise);
      const initMsg = decodeJsonPayload<
        Parameters<typeof EdgeE2eeSession.acceptClientHandshake>[0]["init"]
      >(initFrame.payload);
      const { ack } = await EdgeE2eeSession.acceptClientHandshake({
        init: initMsg,
        environmentId,
        environmentPrivateKeyPem: hostKeys.privateKeyPem,
      });

      const ackToSend =
        mode === "tampered-signature"
          ? {
              ...ack,
              hostSignature: `${ack.hostSignature.slice(0, -2)}AA`,
            }
          : ack;

      inner.serverMessage(
        encodeEdgeMuxFrame({
          version: EDGE_MUX_VERSION,
          type: EdgeMuxFrameType.E2EE_ACK,
          flags: EdgeMuxFlags.NONE,
          channelId: 1,
          seq: 0,
          payload: encodeJsonPayload(ackToSend),
        }),
      );

      await closedPromise;
      expect(opened).toBe(false);
      expect(errored).toBe(true);
      expect(closedEvent?.code).toBe(4403);
      expect(inner.closeCalls[0]?.code).toBe(4403);
      expect(ws.readyState).toBe(3);
    }
  });

  it("sends lightweight ping text frames when pingIntervalMs is set and clears on close", async () => {
    vi.useFakeTimers();
    try {
      const hostKeys = await generateEd25519Pair();
      const environmentId = "env-e2ee-ping";
      let inner!: MockInnerWebSocket;
      const ctor = createOpenConnectE2eeWebSocketConstructor(
        (url, options) => {
          inner = new MockInnerWebSocket(url, options);
          return inner;
        },
        {
          environmentId,
          environmentPublicKey: hostKeys.publicKeyPem,
          pingIntervalMs: 500,
        },
      );
      const ws = ctor("wss://abc123.env.example.com/ws?wsTicket=t1");
      const openPromise = new Promise<void>((resolve) => {
        ws.addEventListener("open", () => resolve());
      });
      const initPromise = new Promise<Uint8Array>((resolve) => {
        inner.onSend = (data) => {
          if (data instanceof Uint8Array) resolve(data);
        };
      });
      inner.open();
      const initFrame = decodeEdgeMuxFrame(await initPromise);
      const { ack } = await EdgeE2eeSession.acceptClientHandshake({
        init: decodeJsonPayload(initFrame.payload),
        environmentId,
        environmentPrivateKeyPem: hostKeys.privateKeyPem,
      });
      inner.serverMessage(
        encodeEdgeMuxFrame({
          version: EDGE_MUX_VERSION,
          type: EdgeMuxFrameType.E2EE_ACK,
          flags: EdgeMuxFlags.NONE,
          channelId: 1,
          seq: 0,
          payload: encodeJsonPayload(ack),
        }),
      );
      await openPromise;
      await vi.advanceTimersByTimeAsync(1100);
      expect(inner.sent.filter((entry) => entry === "ping")).toHaveLength(2);
      ws.close(1000, "done");
      await vi.advanceTimersByTimeAsync(1000);
      expect(inner.sent.filter((entry) => entry === "ping")).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it.effect(
    "integrates with RpcSession.layer and ConnectionResolver when relay discovery advertises E2EE",
    () =>
      Effect.gen(function* () {
        const hostKeys = yield* Effect.promise(() => generateEd25519Pair());
        const environmentId = EnvironmentId.make("env-session-e2ee");
        const target = new RelayConnectionTarget({
          environmentId,
          label: "Relay E2EE Host",
        });
        const discoveryState =
          yield* SubscriptionRef.make<RelayEnvironmentDiscovery.RelayEnvironmentDiscoveryState>({
            ...RelayEnvironmentDiscovery.EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE,
            listed: true,
            environments: new Map([
              [
                environmentId,
                {
                  environment: {
                    environmentId,
                    label: "Relay E2EE Host",
                    endpoint: {
                      httpBaseUrl: "https://abc123.env.example.com/",
                      wsBaseUrl: "wss://abc123.env.example.com/ws",
                      providerKind: "t3_relay",
                    },
                    linkedAt: "2026-11-29T00:00:00.000Z",
                    environmentPublicKey: hostKeys.publicKeyPem,
                    e2eeSupported: true,
                  },
                  availability: "online",
                  status: Option.none(),
                  error: Option.none(),
                },
              ],
            ]),
          });
        const descriptor = {
          environmentId,
          label: "Relay E2EE Host",
          platform: { os: "linux" as const, arch: "x64" as const },
          serverVersion: "0.1.0-test",
          orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
          capabilities: { repositoryIdentity: true },
        };
        const unused = () => Effect.die("unused");
        const resolverLayer = ConnectionResolver.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              RpcHttp.layerRemoteHttpClient(() => Promise.resolve(Response.json(descriptor))),
              Layer.succeed(ConnectionProfileStore.ConnectionProfileStore, {
                get: unused,
                put: unused,
                remove: unused,
              }),
              Layer.succeed(ConnectionCredentialStore.ConnectionCredentialStore, {
                get: () =>
                  Effect.succeedSome(
                    new DpopConnectionCredential({
                      accessToken: "t",
                      expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
                    }),
                  ),
                put: unused,
                putIfRegistered: unused,
                remove: unused,
              }),
              Layer.succeed(ClientCapabilities.PrimaryEnvironmentAuth, {
                bearerToken: Effect.succeedNone,
              }),
              Layer.succeed(ClientCapabilities.ClientPresentation, {
                metadata: { label: "Test Client", deviceType: "desktop", surface: "web" },
              }),
              Layer.succeed(ClientCapabilities.SshEnvironmentGateway, {
                provision: unused,
                prepare: unused,
                disconnect: unused,
              }),
              Layer.succeed(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization, {
                authorizeBearer: unused,
                authorizeDpop: () =>
                  Effect.succeed({
                    environmentId,
                    label: "Relay E2EE Host",
                    httpBaseUrl: "https://abc123.env.example.com/",
                    socketUrl: "wss://abc123.env.example.com/ws?wsTicket=ticket-99&dpop=dpop-99",
                    httpAuthorization: {
                      _tag: "Dpop" as const,
                      accessToken: "dpop-tok",
                      expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
                    },
                    descriptor,
                  }),
                authorizeDpopHttp: unused,
                authorizeDirectDpop: unused,
                authorizeDirectDpopHttp: unused,
                rememberCheckedDescriptor: () => Effect.void,
                renewDpopBeforeExpiry: unused,
              }),
              Layer.succeed(RelayEnvironmentDiscovery.RelayEnvironmentDiscovery, {
                state: discoveryState,
                refresh: Effect.void,
              }),
              Layer.succeed(ManagedRelay.ManagedRelayDpopSigner, {
                thumbprint: Effect.succeed("jkt-resolver"),
                createProof: unused,
              }),
            ),
          ),
        );

        const resolver = yield* ConnectionResolver.ConnectionResolver.pipe(
          Effect.provide(resolverLayer),
        );
        const prepared: PreparedConnection = yield* resolver.prepare({
          target,
          profile: Option.none(),
          enabled: true,
        } satisfies ConnectionCatalogEntry);
        expect(prepared.e2ee).toEqual({
          environmentPublicKey: hostKeys.publicKeyPem.trim(),
          clientDpopThumbprint: "jkt-resolver",
        });

        let inner!: MockInnerWebSocket;
        let hostSession!: EdgeE2eeSession;
        let snapshotSent = false;
        const serverConfig: ServerConfigType = {
          environment: {
            environmentId,
            label: "Relay E2EE Host",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.1.0-test",
            capabilities: { repositoryIdentity: true },
          },
          auth: {
            policy: "loopback-browser",
            bootstrapMethods: ["one-time-token"],
            sessionMethods: ["browser-session-cookie", "bearer-access-token"],
            sessionCookieName: "t3_session",
          },
          cwd: "/workspace",
          keybindingsConfigPath: "/workspace/keybindings.json",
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

        const sessionFactory = yield* RpcSession.RpcSessionFactory.pipe(
          Effect.provide(
            RpcSession.layer({}).pipe(
              Layer.provide(
                Layer.succeed(Socket.WebSocketConstructor, (url, opts) => {
                  inner = new MockInnerWebSocket(url, opts);
                  inner.onSend = (data) => {
                    if (typeof data === "string") return;
                    const frame = decodeEdgeMuxFrame(data);
                    if (frame.type === EdgeMuxFrameType.E2EE_INIT) {
                      void EdgeE2eeSession.acceptClientHandshake({
                        init: decodeJsonPayload(frame.payload),
                        environmentId,
                        environmentPrivateKeyPem: hostKeys.privateKeyPem,
                      }).then(({ ack, session }) => {
                        hostSession = session;
                        inner.serverMessage(
                          encodeEdgeMuxFrame({
                            version: EDGE_MUX_VERSION,
                            type: EdgeMuxFrameType.E2EE_ACK,
                            flags: EdgeMuxFlags.NONE,
                            channelId: 3,
                            seq: 0,
                            payload: encodeJsonPayload(ack),
                          }),
                        );
                      });
                    } else if (frame.type === EdgeMuxFrameType.RPC_DATA && !snapshotSent) {
                      void hostSession.decryptFrame(frame).then(async (plain) => {
                        const req = JSON.parse(new TextDecoder().decode(plain)) as {
                          readonly _tag?: string;
                          readonly id?: string;
                        };
                        if (req._tag === "Request" && req.id !== undefined) {
                          snapshotSent = true;
                          const ev: ServerConfigStreamEvent = {
                            version: 1,
                            type: "snapshot",
                            config: serverConfig,
                          };
                          const chunk = JSON.stringify({
                            _tag: "Chunk",
                            requestId: req.id,
                            values: [encodeStreamEvent(ev)],
                          });
                          const enc = await hostSession.encryptFrame(
                            3,
                            new TextEncoder().encode(chunk),
                          );
                          inner.serverMessage(encodeEdgeMuxFrame(enc));
                        }
                      });
                    }
                  };
                  queueMicrotask(() => inner.open());
                  return inner;
                }),
              ),
            ),
          ),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const session = yield* sessionFactory.connect(prepared);
            const config = yield* session.initialConfig;
            expect(config.environment.environmentId).toBe(environmentId);
            expect(inner.url).not.toContain("wsTicket");
            expect(inner.url).not.toContain("dpop");
          }),
        );
      }),
  );

  it("drains already-received encrypted RPC responses before emitting a clean remote close", async () => {
    expect(supportsOpenConnectE2eeRuntime()).toBe(true);
    const hostKeys = await generateEd25519Pair();
    const environmentId = "env-e2ee-drain";
    let inner!: MockInnerWebSocket;

    const ctor = createOpenConnectE2eeWebSocketConstructor(
      (url, options) => {
        inner = new MockInnerWebSocket(url, options);
        return inner;
      },
      {
        environmentId,
        environmentPublicKey: hostKeys.publicKeyPem,
      },
    );

    const ws = ctor("wss://abc123.env.example.com/ws");
    const events: string[] = [];
    const openPromise = new Promise<void>((resolve) => {
      ws.addEventListener("open", () => resolve());
    });
    const closePromise = new Promise<number | undefined>((resolve) => {
      ws.addEventListener("close", (ev) => {
        events.push(`close:${ev.code}`);
        resolve(ev.code);
      });
    });
    ws.addEventListener("message", (ev) => {
      if (typeof ev.data === "string") events.push(`msg:${ev.data}`);
    });

    const initPromise = new Promise<Uint8Array>((resolve) => {
      inner.onSend = (data) => {
        if (data instanceof Uint8Array) resolve(data);
      };
    });
    inner.open();
    const initFrame = decodeEdgeMuxFrame(await initPromise);
    const { ack, session: hostSession } = await EdgeE2eeSession.acceptClientHandshake({
      init: decodeJsonPayload(initFrame.payload),
      environmentId,
      environmentPrivateKeyPem: hostKeys.privateKeyPem,
    });
    inner.serverMessage(
      encodeEdgeMuxFrame({
        version: EDGE_MUX_VERSION,
        type: EdgeMuxFrameType.E2EE_ACK,
        flags: EdgeMuxFlags.NONE,
        channelId: 9,
        seq: 0,
        payload: encodeJsonPayload(ack),
      }),
    );
    await openPromise;

    const finalReply = await hostSession.encryptFrame(
      9,
      new TextEncoder().encode('{"final":"must-arrive"}'),
    );
    // Deliver encrypted response and immediately follow with remote close on the same tick.
    inner.serverMessage(encodeEdgeMuxFrame(finalReply));
    inner.close(1000, "done");

    const code = await closePromise;
    expect(code).toBe(1000);
    expect(events).toEqual(['msg:{"final":"must-arrive"}', "close:1000"]);
  });
});
