// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - Live HTTP/TCP/WS loopback test fixtures.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, type ExecutionEnvironmentDescriptor } from "@t3tools/contracts";
import type { EdgeUplinkHelloPayload } from "@t3tools/contracts/openconnect";
import {
  decodeEdgeMuxFrame,
  decodeJsonPayload,
  decompressPayload,
  EDGE_MUX_MAX_CHUNK_BYTES,
  EDGE_MUX_VERSION,
  type EdgeE2eeAckMessage,
  EdgeE2eeSession,
  EdgeMuxFlags,
  EdgeMuxFrameType,
  encodeEdgeMuxFrame,
  encodeJsonPayload,
  unpackBatchPayloads,
} from "@t3tools/shared/edgeMux";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import { WebSocket as UndiciWebSocket } from "undici";

import { verifyRequestDpopProof } from "../auth/dpop.ts";
import { makeDpopKey } from "../auth/dpop.testkit.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  assertLoopbackOrigin,
  assertValidUplinkUrl,
  EdgeTunnelUplink,
  type EdgeUplinkWebSocketLike,
  verifyEdgeUplinkHelloSignature,
} from "./EdgeTunnelUplink.ts";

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

const descriptor: ExecutionEnvironmentDescriptor = {
  environmentId: EnvironmentId.make("env-uplink-test"),
  label: "Uplink Test Host",
  platform: { os: "darwin", arch: "arm64" },
  serverVersion: "0.1.0-test",
  capabilities: { repositoryIdentity: true },
};

class MockEdgeWebSocket implements EdgeUplinkWebSocketLike {
  readonly url: string;
  readonly options?: {
    readonly headers?: Record<string, string>;
    readonly protocols?: string | ReadonlyArray<string>;
  };
  readyState = 0;
  bufferedAmount = 0;
  readonly sent: Array<string | Uint8Array> = [];
  readonly closeCalls: Array<{ readonly code?: number; readonly reason?: string }> = [];
  private readonly listeners = new Map<
    string,
    Array<
      (event: { readonly data?: unknown; readonly code?: number; readonly reason?: string }) => void
    >
  >();

  constructor(
    url: string,
    options?: {
      readonly headers?: Record<string, string>;
      readonly protocols?: string | ReadonlyArray<string>;
    },
  ) {
    this.url = url;
    if (options !== undefined) {
      this.options = options;
    }
  }

  addEventListener(
    type: string,
    listener: (event: {
      readonly data?: unknown;
      readonly code?: number;
      readonly reason?: string;
    }) => void,
  ): void {
    const existing = this.listeners.get(type) ?? [];
    existing.push(listener);
    this.listeners.set(type, existing);
  }

  emit(
    type: string,
    event: { readonly data?: unknown; readonly code?: number; readonly reason?: string } = {},
  ): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }

  open(): void {
    this.readyState = 1;
    this.emit("open");
  }

  send(data: string | Uint8Array): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.readyState = 3;
    this.closeCalls.push({
      ...(code !== undefined ? { code } : {}),
      ...(reason !== undefined ? { reason } : {}),
    });
    this.emit("close", {
      ...(code !== undefined ? { code } : {}),
      ...(reason !== undefined ? { reason } : {}),
    });
  }
}

describe("EdgeTunnelUplink", () => {
  it("enforces strict loopback origins and wss/loopback uplink URLs", () => {
    expect(assertLoopbackOrigin("http://127.0.0.1:3773").origin).toBe("http://127.0.0.1:3773");
    expect(assertLoopbackOrigin("http://[::1]:3773").origin).toBe("http://[::1]:3773");
    expect(() => assertLoopbackOrigin("http://169.254.169.254")).toThrow();
    expect(() => assertLoopbackOrigin("http://192.168.1.20:3773")).toThrow();
    expect(() => assertLoopbackOrigin("http://127.0.0.1:3773/path")).toThrow();

    expect(assertValidUplinkUrl("wss://relay.example.test/v2/uplink/env-1").protocol).toBe("wss:");
    expect(assertValidUplinkUrl("ws://127.0.0.1:8787/internal/uplink").protocol).toBe("ws:");
    expect(() => assertValidUplinkUrl("ws://relay.example.test/v2/uplink/env-1")).toThrow();
  });

  it.effect(
    "authenticates over WS, sends signed hello, handles HTTP mux + anti-SSRF, and pings every interval",
    () =>
      Effect.gen(function* () {
        const keys = yield* Effect.promise(() => generateEd25519Pair());
        const largeBody = new Uint8Array(EDGE_MUX_MAX_CHUNK_BYTES + 1024).fill(0x41);

        const localServer = yield* Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<{ server: NodeHttp.Server; port: number }>((resolve) => {
                const server = NodeHttp.createServer((req, res) => {
                  if (req.url === "/echo-post" && req.method === "POST") {
                    const chunks: Array<Buffer> = [];
                    req.on("data", (c: Buffer) => chunks.push(c));
                    req.on("end", () => {
                      res.writeHead(200, {
                        "content-type": "text/plain",
                        "x-echo-header": String(req.headers["x-custom"] ?? ""),
                      });
                      res.end(Buffer.concat(chunks));
                    });
                    return;
                  }
                  if (req.url === "/large") {
                    res.writeHead(200, { "content-type": "application/octet-stream" });
                    res.end(Buffer.from(largeBody));
                    return;
                  }
                  if (req.url === "/redirect") {
                    res.writeHead(302, { location: "https://evil.example.test/steal" });
                    res.end();
                    return;
                  }
                  res.writeHead(404);
                  res.end("not found");
                });
                server.listen(0, "127.0.0.1", () => {
                  const addr = server.address() as NodeNet.AddressInfo;
                  resolve({ server, port: addr.port });
                });
              }),
          ),
          ({ server }) => Effect.promise(() => new Promise<void>((r) => server.close(() => r()))),
        );

        let mockWs!: MockEdgeWebSocket;
        const uplink = new EdgeTunnelUplink({
          uplinkUrl: "wss://relay.example.test/v2/uplink/env-uplink-test",
          connectorToken: "oc_env_secret_token",
          localOrigin: `http://127.0.0.1:${localServer.port}`,
          environmentId: descriptor.environmentId,
          environmentPublicKeyPem: keys.publicKeyPem,
          environmentPrivateKeyPem: keys.privateKeyPem,
          getDescriptor: async () => descriptor,
          lanHints: ["http://192.168.1.50:3773"],
          pingIntervalMs: 30,
          createWebSocket: (url, opts) => {
            mockWs = new MockEdgeWebSocket(url, opts);
            return mockWs;
          },
        });

        yield* Effect.acquireRelease(
          Effect.promise(() => uplink.start()),
          () => Effect.promise(() => uplink.stop()),
        );

        expect(mockWs.options?.headers?.authorization).toBe("Bearer oc_env_secret_token");
        mockWs.open();

        yield* Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              const check = () => {
                if (mockWs.sent.length >= 1) resolve();
                else setTimeout(check, 5);
              };
              check();
            }),
        );

        const helloFrame = decodeEdgeMuxFrame(mockWs.sent[0] as Uint8Array);
        expect(helloFrame.type).toBe(EdgeMuxFrameType.HELLO);
        expect(helloFrame.channelId).toBe(0);
        const hello = decodeJsonPayload<EdgeUplinkHelloPayload>(helloFrame.payload);
        expect(hello.environmentId).toBe(descriptor.environmentId);
        expect(hello.lanHints).toEqual(["http://192.168.1.50:3773"]);
        expect(yield* Effect.promise(() => verifyEdgeUplinkHelloSignature(hello))).toBe(true);

        // Wait for at least one text "ping" heartbeat and verify "pong" does not fail uplink
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              const check = () => {
                if (mockWs.sent.some((m) => m === "ping")) resolve();
                else setTimeout(check, 10);
              };
              check();
            }),
        );
        mockWs.emit("message", { data: "pong" });

        // Test SSRF rejection on protocol-relative path
        const sentBeforeSsrf = mockWs.sent.length;
        mockWs.emit("message", {
          data: encodeEdgeMuxFrame({
            version: EDGE_MUX_VERSION,
            type: EdgeMuxFrameType.HTTP_REQ_START,
            flags: EdgeMuxFlags.NONE,
            channelId: 10,
            seq: 0,
            payload: encodeJsonPayload({
              method: "GET",
              pathWithSearch: "//evil.test/secret",
              headers: {},
            }),
          }),
        });
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              const check = () => {
                if (mockWs.sent.length >= sentBeforeSsrf + 3) resolve();
                else setTimeout(check, 5);
              };
              check();
            }),
        );
        const ssrfRes = decodeEdgeMuxFrame(mockWs.sent[sentBeforeSsrf] as Uint8Array);
        expect(ssrfRes.type).toBe(EdgeMuxFrameType.HTTP_RES_START);
        expect(decodeJsonPayload<{ status: number }>(ssrfRes.payload).status).toBe(400);

        // Test POST body streaming + custom header + 302 redirect preservation + >256 KiB chunking
        const beforeLarge = mockWs.sent.length;
        mockWs.emit("message", {
          data: encodeEdgeMuxFrame({
            version: EDGE_MUX_VERSION,
            type: EdgeMuxFrameType.HTTP_REQ_START,
            flags: EdgeMuxFlags.NONE,
            channelId: 11,
            seq: 0,
            payload: encodeJsonPayload({
              method: "POST",
              pathWithSearch: "/echo-post",
              headers: { "x-custom": "hello-edge", host: "evil.example.test" },
            }),
          }),
        });
        mockWs.emit("message", {
          data: encodeEdgeMuxFrame({
            version: EDGE_MUX_VERSION,
            type: EdgeMuxFrameType.HTTP_REQ_CHUNK,
            flags: EdgeMuxFlags.NONE,
            channelId: 11,
            seq: 1,
            payload: new TextEncoder().encode("payload-part-1"),
          }),
        });
        mockWs.emit("message", {
          data: encodeEdgeMuxFrame({
            version: EDGE_MUX_VERSION,
            type: EdgeMuxFrameType.HTTP_REQ_END,
            flags: EdgeMuxFlags.NONE,
            channelId: 11,
            seq: 2,
            payload: new Uint8Array(0),
          }),
        });

        yield* Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              const check = () => {
                const frames = mockWs.sent
                  .slice(beforeLarge)
                  .filter((x): x is Uint8Array => x instanceof Uint8Array)
                  .map(decodeEdgeMuxFrame)
                  .filter((f) => f.channelId === 11);
                if (frames.some((f) => f.type === EdgeMuxFrameType.HTTP_RES_END)) resolve();
                else setTimeout(check, 5);
              };
              check();
            }),
        );

        const ch11Frames = mockWs.sent
          .slice(beforeLarge)
          .filter((x): x is Uint8Array => x instanceof Uint8Array)
          .map(decodeEdgeMuxFrame)
          .filter((f) => f.channelId === 11);
        const resMeta = decodeJsonPayload<{ status: number; headers: Record<string, string> }>(
          ch11Frames[0]!.payload,
        );
        expect(resMeta.status).toBe(200);
        expect(resMeta.headers["x-echo-header"]).toBe("hello-edge");
        const ch11Body = new TextDecoder().decode(
          Buffer.concat(
            ch11Frames
              .filter((f) => f.type === EdgeMuxFrameType.HTTP_RES_CHUNK)
              .map((f) => f.payload),
          ),
        );
        expect(ch11Body).toBe("payload-part-1");

        // Large response > 256 KiB is split into <= 256 KiB chunks
        const beforeCh12 = mockWs.sent.length;
        mockWs.emit("message", {
          data: encodeEdgeMuxFrame({
            version: EDGE_MUX_VERSION,
            type: EdgeMuxFrameType.HTTP_REQ_START,
            flags: EdgeMuxFlags.NONE,
            channelId: 12,
            seq: 0,
            payload: encodeJsonPayload({ method: "GET", pathWithSearch: "/large", headers: {} }),
          }),
        });
        mockWs.emit("message", {
          data: encodeEdgeMuxFrame({
            version: EDGE_MUX_VERSION,
            type: EdgeMuxFrameType.HTTP_REQ_END,
            flags: EdgeMuxFlags.NONE,
            channelId: 12,
            seq: 1,
            payload: new Uint8Array(0),
          }),
        });
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              const check = () => {
                const frames = mockWs.sent
                  .slice(beforeCh12)
                  .filter((x): x is Uint8Array => x instanceof Uint8Array)
                  .map(decodeEdgeMuxFrame)
                  .filter((f) => f.channelId === 12);
                if (frames.some((f) => f.type === EdgeMuxFrameType.HTTP_RES_END)) resolve();
                else setTimeout(check, 5);
              };
              check();
            }),
        );
        const ch12Chunks = mockWs.sent
          .slice(beforeCh12)
          .filter((x): x is Uint8Array => x instanceof Uint8Array)
          .map(decodeEdgeMuxFrame)
          .filter((f) => f.channelId === 12 && f.type === EdgeMuxFrameType.HTTP_RES_CHUNK);
        expect(ch12Chunks.length).toBeGreaterThanOrEqual(2);
        for (const chunk of ch12Chunks) {
          expect(chunk.payload.byteLength).toBeLessThanOrEqual(EDGE_MUX_MAX_CHUNK_BYTES);
        }
        expect(Buffer.concat(ch12Chunks.map((c) => c.payload)).byteLength).toBe(
          largeBody.byteLength,
        );

        // Redirects are returned directly, not followed server-side
        const beforeCh13 = mockWs.sent.length;
        mockWs.emit("message", {
          data: encodeEdgeMuxFrame({
            version: EDGE_MUX_VERSION,
            type: EdgeMuxFrameType.HTTP_REQ_START,
            flags: EdgeMuxFlags.NONE,
            channelId: 13,
            seq: 0,
            payload: encodeJsonPayload({ method: "GET", pathWithSearch: "/redirect", headers: {} }),
          }),
        });
        mockWs.emit("message", {
          data: encodeEdgeMuxFrame({
            version: EDGE_MUX_VERSION,
            type: EdgeMuxFrameType.HTTP_REQ_END,
            flags: EdgeMuxFlags.NONE,
            channelId: 13,
            seq: 1,
            payload: new Uint8Array(0),
          }),
        });
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              const check = () => {
                const frames = mockWs.sent
                  .slice(beforeCh13)
                  .filter((x): x is Uint8Array => x instanceof Uint8Array)
                  .map(decodeEdgeMuxFrame)
                  .filter((f) => f.channelId === 13);
                if (frames.some((f) => f.type === EdgeMuxFrameType.HTTP_RES_END)) resolve();
                else setTimeout(check, 5);
              };
              check();
            }),
        );
        const ch13Head = mockWs.sent
          .slice(beforeCh13)
          .filter((x): x is Uint8Array => x instanceof Uint8Array)
          .map(decodeEdgeMuxFrame)
          .find((f) => f.channelId === 13 && f.type === EdgeMuxFrameType.HTTP_RES_START)!;
        expect(decodeJsonPayload<{ status: number }>(ch13Head.payload).status).toBe(302);
      }),
  );

  it.effect(
    "bridges blind E2EE RPC over local WebSocket with 16ms coalescing and deflate-raw compression",
    () =>
      Effect.gen(function* () {
        const keys = yield* Effect.promise(() => generateEd25519Pair());
        const receivedProtocols = yield* Deferred.make<string | undefined>();

        const wsEchoRoute = HttpRouter.add(
          "GET",
          "/ws",
          Effect.gen(function* () {
            const request = yield* HttpServerRequest.HttpServerRequest;
            yield* Deferred.succeed(receivedProtocols, request.headers["sec-websocket-protocol"]);
            const socket = yield* request.upgrade;
            const reader = yield* socket.reader;
            const writer = yield* socket.writer;
            while (true) {
              const batch = yield* reader.pull;
              for (const frame of batch) {
                const text = typeof frame === "string" ? frame : new TextDecoder().decode(frame);
                // Echo two frames back to exercise 16ms coalescing + >= 1KB deflate-raw compression
                yield* writer.write(JSON.stringify({ echo: text, pad: "z".repeat(1400) }));
                yield* writer.write(JSON.stringify({ seq: 2 }));
              }
            }
          }).pipe(
            Effect.scoped,
            Effect.orElseSucceed(() => HttpServerResponse.empty()),
          ),
        );

        const serverLayer = HttpRouter.serve(wsEchoRoute, {
          disableListenLog: true,
          disableLogger: true,
        }).pipe(
          Layer.provideMerge(
            NodeHttpServer.layer(NodeHttp.createServer, { host: "127.0.0.1", port: 0 }),
          ),
        );

        yield* Effect.gen(function* () {
          const httpServer = yield* HttpServer.HttpServer;
          const port = (httpServer.address as { readonly port: number }).port;

          let mockWs!: MockEdgeWebSocket;
          const uplink = new EdgeTunnelUplink({
            uplinkUrl: "wss://relay.example.test/v2/uplink/env-uplink-test",
            connectorToken: "oc_env_secret_token",
            localOrigin: `http://127.0.0.1:${port}`,
            environmentId: descriptor.environmentId,
            environmentPublicKeyPem: keys.publicKeyPem,
            environmentPrivateKeyPem: keys.privateKeyPem,
            getDescriptor: async () => descriptor,
            coalesceMs: 16,
            createWebSocket: (url, opts) => {
              if (url.startsWith("wss://relay.example.test")) {
                mockWs = new MockEdgeWebSocket(url, opts);
                return mockWs;
              }
              const protocols =
                opts?.protocols === undefined
                  ? undefined
                  : typeof opts.protocols === "string"
                    ? [opts.protocols]
                    : [...opts.protocols];
              return new UndiciWebSocket(url, {
                ...(protocols ? { protocols } : {}),
                ...(opts?.headers ? { headers: opts.headers } : {}),
              }) as unknown as EdgeUplinkWebSocketLike;
            },
          });

          yield* Effect.acquireRelease(
            Effect.promise(() => uplink.start()),
            () => Effect.promise(() => uplink.stop()),
          );
          mockWs.open();

          // Client opens v2 RPC channel 7
          mockWs.emit("message", {
            data: encodeEdgeMuxFrame({
              version: EDGE_MUX_VERSION,
              type: EdgeMuxFrameType.HELLO,
              flags: EdgeMuxFlags.NONE,
              channelId: 7,
              seq: 0,
              payload: encodeJsonPayload({
                role: "client_rpc",
                protocolVersion: "v2",
                pathWithSearch: "/ws?orchestrationProtocol=2",
                headers: {},
              }),
            }),
          });

          const negotiatedProtocol = yield* Deferred.await(receivedProtocols);
          expect(negotiatedProtocol).toBe("t3-rpc-v2");

          // Complete E2EE handshake
          const clientHandshake = yield* Effect.promise(() =>
            EdgeE2eeSession.createClientHandshake({
              environmentId: descriptor.environmentId,
              clientDpopThumbprint: "jkt-1",
            }),
          );
          const beforeAck = mockWs.sent.length;
          mockWs.emit("message", {
            data: encodeEdgeMuxFrame({
              version: EDGE_MUX_VERSION,
              type: EdgeMuxFrameType.E2EE_INIT,
              flags: EdgeMuxFlags.NONE,
              channelId: 7,
              seq: 0,
              payload: encodeJsonPayload(clientHandshake.init),
            }),
          });

          yield* Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                const check = () => {
                  const ack = mockWs.sent
                    .slice(beforeAck)
                    .filter((x): x is Uint8Array => x instanceof Uint8Array)
                    .map(decodeEdgeMuxFrame)
                    .find((f) => f.channelId === 7 && f.type === EdgeMuxFrameType.E2EE_ACK);
                  if (ack) resolve();
                  else setTimeout(check, 5);
                };
                check();
              }),
          );

          const ackFrame = mockWs.sent
            .slice(beforeAck)
            .filter((x): x is Uint8Array => x instanceof Uint8Array)
            .map(decodeEdgeMuxFrame)
            .find((f) => f.channelId === 7 && f.type === EdgeMuxFrameType.E2EE_ACK)!;
          const clientSession = yield* Effect.promise(() =>
            clientHandshake.complete({
              ack: decodeJsonPayload<EdgeE2eeAckMessage>(ackFrame.payload),
              expectedEnvironmentPublicKeyPem: keys.publicKeyPem,
            }),
          );

          // Send encrypted RPC frame
          const beforeRpc = mockWs.sent.length;
          const encryptedReq = yield* Effect.promise(() =>
            clientSession.encryptFrame(7, new TextEncoder().encode('{"hello":"e2ee"}')),
          );
          mockWs.emit("message", { data: encodeEdgeMuxFrame(encryptedReq) });

          yield* Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                const check = () => {
                  const rpcFrame = mockWs.sent
                    .slice(beforeRpc)
                    .filter((x): x is Uint8Array => x instanceof Uint8Array)
                    .map(decodeEdgeMuxFrame)
                    .find((f) => f.channelId === 7 && f.type === EdgeMuxFrameType.RPC_DATA);
                  if (rpcFrame) resolve();
                  else setTimeout(check, 5);
                };
                check();
              }),
          );

          const rpcFrame = mockWs.sent
            .slice(beforeRpc)
            .filter((x): x is Uint8Array => x instanceof Uint8Array)
            .map(decodeEdgeMuxFrame)
            .find((f) => f.channelId === 7 && f.type === EdgeMuxFrameType.RPC_DATA)!;
          expect((rpcFrame.flags & EdgeMuxFlags.ENCRYPTED_E2EE_V1) !== 0).toBe(true);
          expect((rpcFrame.flags & EdgeMuxFlags.COMPRESSED_DEFLATE_RAW) !== 0).toBe(true);
          expect((rpcFrame.flags & EdgeMuxFlags.BATCHED_FRAMES) !== 0).toBe(true);

          const decrypted = yield* Effect.promise(() => clientSession.decryptFrame(rpcFrame));
          const decompressed = yield* Effect.promise(() => decompressPayload(decrypted));
          const items = unpackBatchPayloads(decompressed).map((b) => new TextDecoder().decode(b));
          expect(items).toHaveLength(2);
          expect(JSON.parse(items[0]!).echo).toBe('{"hello":"e2ee"}');
          expect(JSON.parse(items[1]!).seq).toBe(2);
        }).pipe(Effect.provide(serverLayer));
      }),
  );

  it.effect(
    "proxies TCP_OPEN/TCP_DATA/TCP_CLOSE strictly on loopback and propagates refusals",
    () =>
      Effect.gen(function* () {
        const keys = yield* Effect.promise(() => generateEd25519Pair());
        const echoServer = yield* Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<{ server: NodeNet.Server; port: number }>((resolve) => {
                const server = NodeNet.createServer((sock) => {
                  sock.on("data", (d) => sock.write(d));
                });
                server.listen(0, "127.0.0.1", () => {
                  const addr = server.address() as NodeNet.AddressInfo;
                  resolve({ server, port: addr.port });
                });
              }),
          ),
          ({ server }) => Effect.promise(() => new Promise<void>((r) => server.close(() => r()))),
        );

        let mockWs!: MockEdgeWebSocket;
        const uplink = new EdgeTunnelUplink({
          uplinkUrl: "wss://relay.example.test/v2/uplink/env-uplink-test",
          connectorToken: "oc_env_secret_token",
          localOrigin: "http://127.0.0.1:3773",
          environmentId: descriptor.environmentId,
          environmentPublicKeyPem: keys.publicKeyPem,
          environmentPrivateKeyPem: keys.privateKeyPem,
          getDescriptor: async () => descriptor,
          checkTcpOpen: async () => ({ allowed: true }),
          createWebSocket: (url, opts) => {
            mockWs = new MockEdgeWebSocket(url, opts);
            return mockWs;
          },
        });
        yield* Effect.acquireRelease(
          Effect.promise(() => uplink.start()),
          () => Effect.promise(() => uplink.stop()),
        );
        mockWs.open();

        // Reject non-loopback host
        const beforeForbidden = mockWs.sent.length;
        mockWs.emit("message", {
          data: encodeEdgeMuxFrame({
            version: EDGE_MUX_VERSION,
            type: EdgeMuxFrameType.TCP_OPEN,
            flags: EdgeMuxFlags.NONE,
            channelId: 20,
            seq: 0,
            payload: encodeJsonPayload({ host: "169.254.169.254", port: 80 }),
          }),
        });
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              const check = () => {
                if (mockWs.sent.length >= beforeForbidden + 2) resolve();
                else setTimeout(check, 5);
              };
              check();
            }),
        );
        const forbiddenErr = decodeEdgeMuxFrame(mockWs.sent[beforeForbidden] as Uint8Array);
        expect(forbiddenErr.type).toBe(EdgeMuxFrameType.ERROR);
        expect(decodeJsonPayload<{ code: string }>(forbiddenErr.payload).code).toBe(
          "non_loopback_forbidden",
        );

        // Reject server's own port (3773)
        const beforeOwnPort = mockWs.sent.length;
        mockWs.emit("message", {
          data: encodeEdgeMuxFrame({
            version: EDGE_MUX_VERSION,
            type: EdgeMuxFrameType.TCP_OPEN,
            flags: EdgeMuxFlags.NONE,
            channelId: 21,
            seq: 0,
            payload: encodeJsonPayload({ pathWithSearch: "/api/preview/tunnel?port=3773" }),
          }),
        });
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              const check = () => {
                if (mockWs.sent.length >= beforeOwnPort + 2) resolve();
                else setTimeout(check, 5);
              };
              check();
            }),
        );
        const ownPortErr = decodeEdgeMuxFrame(mockWs.sent[beforeOwnPort] as Uint8Array);
        expect(decodeJsonPayload<{ code: string }>(ownPortErr.payload).code).toBe("port_refused");

        // Valid TCP echo proxy
        const beforeEcho = mockWs.sent.length;
        mockWs.emit("message", {
          data: encodeEdgeMuxFrame({
            version: EDGE_MUX_VERSION,
            type: EdgeMuxFrameType.TCP_OPEN,
            flags: EdgeMuxFlags.NONE,
            channelId: 22,
            seq: 0,
            payload: encodeJsonPayload({
              pathWithSearch: `/api/preview/tunnel?port=${echoServer.port}`,
            }),
          }),
        });
        mockWs.emit("message", {
          data: encodeEdgeMuxFrame({
            version: EDGE_MUX_VERSION,
            type: EdgeMuxFrameType.TCP_DATA,
            flags: EdgeMuxFlags.NONE,
            channelId: 22,
            seq: 1,
            payload: new TextEncoder().encode("tcp-ping"),
          }),
        });

        yield* Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              const check = () => {
                const frames = mockWs.sent
                  .slice(beforeEcho)
                  .filter((x): x is Uint8Array => x instanceof Uint8Array)
                  .map(decodeEdgeMuxFrame)
                  .filter((f) => f.channelId === 22);
                if (frames.some((f) => f.type === EdgeMuxFrameType.TCP_DATA)) resolve();
                else setTimeout(check, 5);
              };
              check();
            }),
        );

        const tcpDataFrame = mockWs.sent
          .slice(beforeEcho)
          .filter((x): x is Uint8Array => x instanceof Uint8Array)
          .map(decodeEdgeMuxFrame)
          .find((f) => f.channelId === 22 && f.type === EdgeMuxFrameType.TCP_DATA)!;
        expect(new TextDecoder().decode(tcpDataFrame.payload)).toBe("tcp-ping");

        mockWs.emit("message", {
          data: encodeEdgeMuxFrame({
            version: EDGE_MUX_VERSION,
            type: EdgeMuxFrameType.TCP_CLOSE,
            flags: EdgeMuxFlags.NONE,
            channelId: 22,
            seq: 2,
            payload: new Uint8Array(0),
          }),
        });
      }),
  );

  it("reconnects with backoff on transient drop and stops permanently on 4403 unlinked", async () => {
    const keys = await generateEd25519Pair();
    const sockets: Array<MockEdgeWebSocket> = [];
    let rejectedCode: number | null = null;

    let resolveSecondSocket!: () => void;
    const secondSocketCreated = new Promise<void>((resolve) => {
      resolveSecondSocket = resolve;
    });
    let resolveRejected!: (code: number) => void;
    const rejectedPromise = new Promise<number>((resolve) => {
      resolveRejected = resolve;
    });

    const uplink = new EdgeTunnelUplink({
      uplinkUrl: "wss://relay.example.test/v2/uplink/env-uplink-test",
      connectorToken: "oc_env_secret_token",
      localOrigin: "http://127.0.0.1:3773",
      environmentId: descriptor.environmentId,
      environmentPublicKeyPem: keys.publicKeyPem,
      environmentPrivateKeyPem: keys.privateKeyPem,
      getDescriptor: async () => descriptor,
      reconnectBaseMs: 10,
      reconnectMaxMs: 40,
      onRejected: (code) => {
        rejectedCode = code;
        resolveRejected(code);
      },
      createWebSocket: (url, opts) => {
        const ws = new MockEdgeWebSocket(url, opts);
        sockets.push(ws);
        if (sockets.length >= 2) resolveSecondSocket();
        return ws;
      },
    });

    await uplink.start();
    expect(sockets).toHaveLength(1);
    sockets[0]!.close(1006, "network_drop");

    await secondSocketCreated;
    expect(sockets).toHaveLength(2);

    sockets[1]!.close(4403, "unlinked");
    expect(await rejectedPromise).toBe(4403);
    expect(rejectedCode).toBe(4403);
    expect(sockets).toHaveLength(2);

    await uplink.stop();
  });

  it.effect(
    "fails closed on TCP_OPEN with tcp_forbidden and TCP_CLOSE when checkTcpOpen is not provided",
    () =>
      Effect.gen(function* () {
        const keys = yield* Effect.promise(() => generateEd25519Pair());
        let acceptedTcpConnections = 0;
        const echoServer = yield* Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<{ server: NodeNet.Server; port: number }>((resolve) => {
                const server = NodeNet.createServer((sock) => {
                  acceptedTcpConnections += 1;
                  sock.destroy();
                });
                server.listen(0, "127.0.0.1", () => {
                  const addr = server.address() as NodeNet.AddressInfo;
                  resolve({ server, port: addr.port });
                });
              }),
          ),
          ({ server }) => Effect.promise(() => new Promise<void>((r) => server.close(() => r()))),
        );

        let mockWs!: MockEdgeWebSocket;
        const closeFrameSent = Promise.withResolvers<void>();
        const uplink = new EdgeTunnelUplink({
          uplinkUrl: "wss://relay.example.test/v2/uplink/env-uplink-test",
          connectorToken: "oc_env_secret_token",
          localOrigin: "http://127.0.0.1:3773",
          environmentId: descriptor.environmentId,
          environmentPublicKeyPem: keys.publicKeyPem,
          environmentPrivateKeyPem: keys.privateKeyPem,
          getDescriptor: async () => descriptor,
          createWebSocket: (url, opts) => {
            mockWs = new MockEdgeWebSocket(url, opts);
            const originalSend = mockWs.send.bind(mockWs);
            mockWs.send = (data) => {
              originalSend(data);
              if (data instanceof Uint8Array) {
                const frame = decodeEdgeMuxFrame(data);
                if (frame.channelId === 42 && frame.type === EdgeMuxFrameType.TCP_CLOSE) {
                  closeFrameSent.resolve();
                }
              }
            };
            return mockWs;
          },
        });
        yield* Effect.acquireRelease(
          Effect.promise(() => uplink.start()),
          () => Effect.promise(() => uplink.stop()),
        );
        mockWs.open();

        const beforeTcpOpen = mockWs.sent.length;
        mockWs.emit("message", {
          data: encodeEdgeMuxFrame({
            version: EDGE_MUX_VERSION,
            type: EdgeMuxFrameType.TCP_OPEN,
            flags: EdgeMuxFlags.NONE,
            channelId: 42,
            seq: 0,
            payload: encodeJsonPayload({
              pathWithSearch: `/api/preview/tunnel?port=${echoServer.port}`,
            }),
          }),
        });

        yield* Effect.promise(() => closeFrameSent.promise);

        const channelFrames = mockWs.sent
          .slice(beforeTcpOpen)
          .filter((x): x is Uint8Array => x instanceof Uint8Array)
          .map(decodeEdgeMuxFrame)
          .filter((frame) => frame.channelId === 42);
        expect(channelFrames.map((frame) => frame.type)).toEqual([
          EdgeMuxFrameType.ERROR,
          EdgeMuxFrameType.TCP_CLOSE,
        ]);
        expect(decodeJsonPayload<{ code: string }>(channelFrames[0]!.payload).code).toBe(
          "tcp_forbidden",
        );
        expect(acceptedTcpConnections).toBe(0);
      }),
  );

  it.live(
    "preserves publicOrigin authority for DPoP htu verification and strips spoofed forwarded headers",
    () =>
      Effect.gen(function* () {
        const keys = yield* Effect.promise(() => generateEd25519Pair());
        const dpopKey = makeDpopKey();
        const incomingReq = yield* Deferred.make<{
          readonly serverRequest: HttpServerRequest.HttpServerRequest;
          readonly rawReq: NodeHttp.IncomingMessage;
          readonly res: NodeHttp.ServerResponse;
        }>();

        const localServer = yield* Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<{ server: NodeHttp.Server; port: number }>((resolve) => {
                const server = NodeHttp.createServer((req, res) => {
                  const chunks: Array<Buffer> = [];
                  req.on("data", (chunk: Buffer) => chunks.push(chunk));
                  req.on("end", () => {
                    const headers = new Headers();
                    for (const [key, value] of Object.entries(req.headers)) {
                      if (typeof value === "string") headers.set(key, value);
                      else if (Array.isArray(value)) headers.set(key, value.join(", "));
                    }
                    const webReq = new Request(
                      `http://${req.headers.host ?? "127.0.0.1"}${req.url ?? "/"}`,
                      {
                        method: req.method ?? "GET",
                        headers,
                        ...(req.method !== "GET" && req.method !== "HEAD"
                          ? { body: Buffer.concat(chunks) }
                          : {}),
                      },
                    );
                    Deferred.doneUnsafe(
                      incomingReq,
                      Exit.succeed({
                        serverRequest: HttpServerRequest.fromWeb(webReq),
                        rawReq: req,
                        res,
                      }),
                    );
                  });
                });
                server.listen(0, "127.0.0.1", () => {
                  const addr = server.address() as NodeNet.AddressInfo;
                  resolve({ server, port: addr.port });
                });
              }),
          ),
          ({ server }) =>
            Effect.promise(
              () =>
                new Promise<void>((resolve) => {
                  server.closeAllConnections?.();
                  server.close(() => resolve());
                }),
            ),
        );

        let mockWs!: MockEdgeWebSocket;
        const responseEnded = Promise.withResolvers<void>();
        const uplink = new EdgeTunnelUplink({
          uplinkUrl: "wss://relay.example.test/v2/uplink/env-uplink-test",
          connectorToken: "oc_env_secret_token",
          localOrigin: `http://127.0.0.1:${localServer.port}`,
          publicOrigin: "https://abc123.env.example.com",
          environmentId: descriptor.environmentId,
          environmentPublicKeyPem: keys.publicKeyPem,
          environmentPrivateKeyPem: keys.privateKeyPem,
          getDescriptor: async () => descriptor,
          createWebSocket: (url, opts) => {
            mockWs = new MockEdgeWebSocket(url, opts);
            const originalSend = mockWs.send.bind(mockWs);
            mockWs.send = (data) => {
              originalSend(data);
              if (data instanceof Uint8Array) {
                const frame = decodeEdgeMuxFrame(data);
                if (frame.channelId === 99 && frame.type === EdgeMuxFrameType.HTTP_RES_END) {
                  responseEnded.resolve();
                }
              }
            };
            return mockWs;
          },
        });

        yield* Effect.acquireRelease(
          Effect.promise(() => uplink.start()),
          () => Effect.promise(() => uplink.stop()),
        );
        mockWs.open();

        const iat = Math.floor(DateTime.toEpochMillis(yield* DateTime.now) / 1_000);
        const proof = dpopKey.sign({
          method: "POST",
          url: "https://abc123.env.example.com/api/t3-connect/redeem",
          token: "redeem-access-token",
          iat,
        });

        const beforeHttp = mockWs.sent.length;
        mockWs.emit("message", {
          data: encodeEdgeMuxFrame({
            version: EDGE_MUX_VERSION,
            type: EdgeMuxFrameType.HTTP_REQ_START,
            flags: EdgeMuxFlags.NONE,
            channelId: 99,
            seq: 0,
            payload: encodeJsonPayload({
              method: "POST",
              pathWithSearch: "/api/t3-connect/redeem",
              headers: {
                host: "evil.example.test",
                "x-forwarded-host": "evil.example.test",
                "x-forwarded-proto": "http",
                "x-forwarded-for": "198.51.100.4",
                dpop: proof,
              },
            }),
          }),
        });
        mockWs.emit("message", {
          data: encodeEdgeMuxFrame({
            version: EDGE_MUX_VERSION,
            type: EdgeMuxFrameType.HTTP_REQ_END,
            flags: EdgeMuxFlags.NONE,
            channelId: 99,
            seq: 1,
            payload: new Uint8Array(0),
          }),
        });

        const { serverRequest, rawReq, res } = yield* Deferred.await(incomingReq);
        const thumbprint = yield* verifyRequestDpopProof({
          request: serverRequest,
          expectedThumbprint: dpopKey.thumbprint,
          expectedAccessToken: "redeem-access-token",
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            thumbprint,
            forwardedHost: rawReq.headers["x-forwarded-host"],
            forwardedProto: rawReq.headers["x-forwarded-proto"],
            forwardedFor: rawReq.headers["x-forwarded-for"] ?? null,
          }),
        );

        yield* Effect.promise(() => responseEnded.promise);

        const frames = mockWs.sent
          .slice(beforeHttp)
          .filter((x): x is Uint8Array => x instanceof Uint8Array)
          .map(decodeEdgeMuxFrame)
          .filter((frame) => frame.channelId === 99);
        const resStart = frames.find((frame) => frame.type === EdgeMuxFrameType.HTTP_RES_START)!;
        const head = decodeJsonPayload<{ readonly status: number }>(resStart.payload);
        const bodyBytes = Buffer.concat(
          frames
            .filter((frame) => frame.type === EdgeMuxFrameType.HTTP_RES_CHUNK)
            .map((frame) => Buffer.from(frame.payload)),
        );
        const bodyJson = JSON.parse(bodyBytes.toString("utf8")) as Record<string, unknown>;
        expect({ status: head.status, body: bodyJson }).toEqual({
          status: 200,
          body: {
            ok: true,
            thumbprint: dpopKey.thumbprint,
            forwardedHost: "abc123.env.example.com",
            forwardedProto: "https",
            forwardedFor: null,
          },
        });
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            (() => {
              const store = new Map<string, Uint8Array>();
              return Layer.succeed(
                ServerSecretStore.ServerSecretStore,
                ServerSecretStore.ServerSecretStore.of({
                  get: (name) => Effect.sync(() => Option.fromNullishOr(store.get(name))),
                  set: (name, value) =>
                    Effect.sync(() => {
                      store.set(name, new Uint8Array(value));
                    }),
                  create: (name, value) =>
                    Effect.sync(() => {
                      if (!store.has(name)) store.set(name, new Uint8Array(value));
                    }),
                  getOrCreateRandom: () => Effect.die("unused"),
                  remove: (name) =>
                    Effect.sync(() => {
                      store.delete(name);
                    }),
                }),
              );
            })(),
            NodeCrypto.layer,
          ),
        ),
      ),
  );
});
