// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalRandom:off - Outbound edge uplink bridges Node HTTP/TCP/WebSocket loopback transports outside Effect.
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";

import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts";
import type { EdgeUplinkHelloPayload } from "@t3tools/contracts/openconnect";
import {
  decodeEdgeMuxFrame,
  decodeJsonPayload,
  decompressPayload,
  EDGE_E2EE_SUITE_V2,
  EDGE_MUX_DEFAULT_COALESCE_MS,
  EDGE_MUX_MAX_CHUNK_BYTES,
  EDGE_MUX_MAX_AGGREGATE_BUFFER_BYTES,
  EDGE_MUX_VERSION,
  EdgeE2eeSession,
  type EdgeE2eeInitMessage,
  EdgeFrameCoalescer,
  EdgeMuxFlags,
  EdgeMuxFrameType,
  encodeEdgeMuxFrame,
  encodeJsonPayload,
  maybeCompressPayload,
  packBatchPayloads,
  unpackBatchPayloads,
} from "@t3tools/shared/edgeMux";
import { stableStringify } from "@t3tools/shared/relaySigning";
import * as Base64Url from "effect/encoding/Base64Url";
import * as NodeModule from "node:module";
import type * as Undici from "undici";

// undici is external to the CLI bundle; Node single-executables load it from disk via createRequire.
const requireUndici = NodeModule.createRequire(import.meta.url);

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);
const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);
const WS_STRIPPED_HEADERS = new Set([
  ...HOP_BY_HOP_HEADERS,
  "host",
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-extensions",
  "sec-websocket-protocol",
]);
const HTTP_STRIPPED_HEADERS = new Set(["host", ...HOP_BY_HOP_HEADERS]);

const DEFAULT_PING_INTERVAL_MS = 30_000;
const DEFAULT_RECONNECT_BASE_MS = 500;
const DEFAULT_RECONNECT_MAX_MS = 30_000;
const STABLE_CONNECTION_RESET_MS = 30_000;
const BACKPRESSURE_HIGH_WATER_BYTES = EDGE_MUX_MAX_CHUNK_BYTES * 2;
const BACKPRESSURE_POLL_MS = 10;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export interface EdgeUplinkWebSocketLike {
  readonly readyState: number;
  readonly bufferedAmount?: number;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(
    type: string,
    listener: (event: {
      readonly data?: unknown;
      readonly code?: number;
      readonly reason?: string;
    }) => void,
  ): void;
}

export type EdgeUplinkWebSocketFactory = (
  url: string,
  options?: {
    readonly headers?: Record<string, string>;
    readonly protocols?: string | ReadonlyArray<string>;
  },
) => EdgeUplinkWebSocketLike;

export interface EdgeTunnelUplinkOptions {
  readonly uplinkUrl: string;
  readonly connectorToken: string;
  readonly localOrigin: string;
  readonly environmentId: string;
  readonly environmentPublicKeyPem: string;
  readonly environmentPrivateKeyPem: string;
  readonly getDescriptor: () => Promise<ExecutionEnvironmentDescriptor>;
  readonly lanHints?: ReadonlyArray<string>;
  readonly e2eeSupported?: boolean;
  readonly publicHostname?: string | null;
  readonly publicOrigin?: string | null;
  readonly pingIntervalMs?: number;
  readonly coalesceMs?: number;
  readonly reconnectBaseMs?: number;
  readonly reconnectMaxMs?: number;
  readonly createWebSocket?: EdgeUplinkWebSocketFactory;
  readonly checkTcpOpen?: (input: {
    readonly port: number;
    readonly pathWithSearch: string;
    readonly headers: Readonly<Record<string, string>>;
  }) => Promise<
    | { readonly allowed: true }
    | { readonly allowed: false; readonly code: string; readonly message: string }
  >;
  readonly onConnected?: () => void;
  readonly onDisconnected?: () => void;
  readonly onRejected?: (code: number, reason: string) => void;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function normalizePemToDer(pem: string): Uint8Array {
  const b64 = pem
    .replace(/\\n/g, "\n")
    .replace(/-----BEGIN [^-]+-----/g, "")
    .replace(/-----END [^-]+-----/g, "")
    .replace(/\s+/g, "");
  const bin = globalThis.atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function normalizeLoopbackHostname(hostname: string): string {
  return hostname
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/u, "$1");
}

function isLoopbackHost(hostname: string): boolean {
  return (
    LOOPBACK_HOSTS.has(hostname.trim().toLowerCase()) ||
    LOOPBACK_HOSTS.has(normalizeLoopbackHostname(hostname))
  );
}

export function assertLoopbackOrigin(rawOrigin: string): URL {
  const url = new URL(rawOrigin);
  if (
    rawOrigin !== rawOrigin.trim() ||
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== "" ||
    !isLoopbackHost(url.hostname)
  ) {
    throw new Error(`EdgeTunnelUplink requires a loopback HTTP(S) origin, got: ${rawOrigin}`);
  }
  return url;
}

export function assertValidUplinkUrl(rawUrl: string): URL {
  const url = new URL(rawUrl);
  if (url.protocol === "wss:") {
    return url;
  }
  if (url.protocol === "ws:" && isLoopbackHost(url.hostname)) {
    return url;
  }
  throw new Error(
    `EdgeTunnelUplink requires a wss:// uplink URL (or ws:// loopback), got: ${rawUrl}`,
  );
}

function assertPublicOrigin(rawOrigin: string): URL {
  const url = new URL(rawOrigin);
  if (
    rawOrigin !== rawOrigin.trim() ||
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== "" ||
    rawOrigin.includes("?") ||
    rawOrigin.includes("#")
  ) {
    throw new Error(`EdgeTunnelUplink requires a valid HTTP(S) publicOrigin, got: ${rawOrigin}`);
  }
  return url;
}

function buildEdgeUplinkHelloSigningMessage(input: {
  readonly environmentId: string;
  readonly descriptor: ExecutionEnvironmentDescriptor;
  readonly issuedAt: string;
}): Uint8Array {
  return textEncoder.encode(
    `openconnect-edge-uplink-hello-v1\n${stableStringify({
      environmentId: input.environmentId,
      descriptor: input.descriptor,
      issuedAt: input.issuedAt,
    })}`,
  );
}

async function signEdgeUplinkHello(input: {
  readonly environmentId: string;
  readonly environmentPublicKeyPem: string;
  readonly environmentPrivateKeyPem: string;
  readonly descriptor: ExecutionEnvironmentDescriptor;
  readonly issuedAt?: string;
  readonly lanHints?: ReadonlyArray<string>;
  readonly e2eeSupported?: boolean;
}): Promise<EdgeUplinkHelloPayload> {
  const issuedAt = input.issuedAt ?? new Date().toISOString();
  const key = await globalThis.crypto.subtle.importKey(
    "pkcs8",
    toArrayBuffer(normalizePemToDer(input.environmentPrivateKeyPem)),
    { name: "Ed25519" },
    false,
    ["sign"],
  );
  const message = buildEdgeUplinkHelloSigningMessage({
    environmentId: input.environmentId,
    descriptor: input.descriptor,
    issuedAt,
  });
  const sig = await globalThis.crypto.subtle.sign({ name: "Ed25519" }, key, toArrayBuffer(message));
  return {
    environmentId: input.environmentId as EdgeUplinkHelloPayload["environmentId"],
    environmentPublicKey: input.environmentPublicKeyPem.trim(),
    descriptor: input.descriptor,
    ...(input.lanHints && input.lanHints.length > 0 ? { lanHints: [...input.lanHints] } : {}),
    e2eeSuites: input.e2eeSupported === false ? [] : [EDGE_E2EE_SUITE_V2],
    issuedAt,
    signature: Base64Url.encode(new Uint8Array(sig)),
  };
}

export async function verifyEdgeUplinkHelloSignature(
  hello: EdgeUplinkHelloPayload,
): Promise<boolean> {
  const sigDecoded = Base64Url.decode(hello.signature);
  if (sigDecoded._tag !== "Success") return false;
  const key = await globalThis.crypto.subtle.importKey(
    "spki",
    toArrayBuffer(normalizePemToDer(hello.environmentPublicKey)),
    { name: "Ed25519" },
    false,
    ["verify"],
  );
  const message = buildEdgeUplinkHelloSigningMessage({
    environmentId: hello.environmentId,
    descriptor: hello.descriptor,
    issuedAt: hello.issuedAt,
  });
  return globalThis.crypto.subtle.verify(
    { name: "Ed25519" },
    key,
    toArrayBuffer(sigDecoded.success),
    toArrayBuffer(message),
  );
}

const defaultWebSocketFactory: EdgeUplinkWebSocketFactory = (url, options) => {
  const protocols =
    options?.protocols === undefined
      ? undefined
      : typeof options.protocols === "string"
        ? [options.protocols]
        : [...options.protocols];
  const { WebSocket: UndiciWebSocket } = requireUndici("undici") as typeof Undici;
  const socket = new UndiciWebSocket(url, {
    ...(protocols ? { protocols } : {}),
    ...(options?.headers ? { headers: options.headers } : {}),
  });
  socket.binaryType = "arraybuffer";
  return socket as unknown as EdgeUplinkWebSocketLike;
};

function resolveSafeLoopbackPathUrl(pathWithSearch: string, localOriginUrl: URL): URL | null {
  if (!pathWithSearch.startsWith("/") || pathWithSearch.startsWith("//")) {
    return null;
  }
  try {
    const resolved = new URL(pathWithSearch, localOriginUrl);
    return resolved.origin === localOriginUrl.origin ? resolved : null;
  } catch {
    return null;
  }
}

function resolveLoopbackPort(url: URL): number {
  if (url.port) return Number(url.port);
  return url.protocol === "https:" ? 443 : 80;
}

function messageDataToBytes(data: unknown): Promise<Uint8Array> {
  if (typeof data === "string") {
    return Promise.resolve(textEncoder.encode(data));
  }
  if (data instanceof Uint8Array) {
    return Promise.resolve(data);
  }
  if (data instanceof ArrayBuffer) {
    return Promise.resolve(new Uint8Array(data));
  }
  if (ArrayBuffer.isView(data)) {
    return Promise.resolve(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  }
  if (typeof Blob !== "undefined" && data instanceof Blob) {
    return data.arrayBuffer().then((buf) => new Uint8Array(buf));
  }
  return Promise.resolve(new Uint8Array(0));
}

function normalizeHttpResponseHeaders(
  rawHeaders: NodeHttp.IncomingHttpHeaders,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower)) continue;
    out[lower] = Array.isArray(value) ? value.join(", ") : value;
  }
  return out;
}

interface ActiveHttpChannel {
  readonly req: NodeHttp.ClientRequest;
  res: NodeHttp.IncomingMessage | null;
  headSent: boolean;
  closed: boolean;
  seq: number;
  backpressureTimer: ReturnType<typeof setTimeout> | null;
}

interface ActiveWsChannel {
  readonly channelId: number;
  readonly role: "client_rpc" | "client_guest";
  readonly protocolVersion: "v1" | "v2";
  readonly localWsUrl: string;
  readonly forwardHeaders: Record<string, string>;
  localWs: EdgeUplinkWebSocketLike | null;
  readonly coalescer: EdgeFrameCoalescer;
  readonly pendingOutboundToLocal: Array<string | Uint8Array>;
  inboundQueuedBytes: number;
  pendingLoopbackBytes: number;
  localOpen: boolean;
  closed: boolean;
  e2eeHandshakeStarted: boolean;
  e2eeSession: EdgeE2eeSession | null;
  sendSeq: number;
  recvChain: Promise<void>;
  sendChain: Promise<void>;
}

interface ActiveTcpChannel {
  readonly channelId: number;
  socket: NodeNet.Socket | null;
  readonly pendingInbound: Array<Uint8Array>;
  pendingInboundBytes: number;
  connected: boolean;
  closed: boolean;
  seq: number;
}

export class EdgeTunnelUplink {
  private readonly uplinkUrl: URL;
  private readonly localOriginUrl: URL;
  private readonly publicOriginUrl: URL | null;
  private readonly localServerPort: number;
  private readonly options: EdgeTunnelUplinkOptions;
  private readonly createWebSocket: EdgeUplinkWebSocketFactory;
  private readonly pingIntervalMs: number;
  private readonly coalesceMs: number;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;

  private activeWs: EdgeUplinkWebSocketLike | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = true;
  private connected = false;
  private connectedAtMs = 0;
  private reconnectAttempt = 0;

  private readonly httpChannels = new Map<number, ActiveHttpChannel>();
  private readonly wsChannels = new Map<number, ActiveWsChannel>();
  private readonly tcpChannels = new Map<number, ActiveTcpChannel>();

  constructor(options: EdgeTunnelUplinkOptions) {
    this.options = options;
    this.uplinkUrl = assertValidUplinkUrl(options.uplinkUrl);
    this.localOriginUrl = assertLoopbackOrigin(options.localOrigin);
    this.publicOriginUrl =
      options.publicOrigin && options.publicOrigin.trim().length > 0
        ? assertPublicOrigin(options.publicOrigin)
        : null;
    this.localServerPort = resolveLoopbackPort(this.localOriginUrl);
    this.createWebSocket = options.createWebSocket ?? defaultWebSocketFactory;
    this.pingIntervalMs = options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS;
    this.coalesceMs = options.coalesceMs ?? EDGE_MUX_DEFAULT_COALESCE_MS;
    this.reconnectBaseMs = options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS;
    this.reconnectMaxMs = options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS;
  }

  get isConnected(): boolean {
    return this.connected;
  }

  get localOrigin(): string {
    return this.localOriginUrl.origin;
  }

  get publicHostname(): string | null {
    return this.options.publicHostname ?? null;
  }

  get publicOrigin(): string | null {
    return this.publicOriginUrl?.origin ?? null;
  }

  async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;
    this.reconnectAttempt = 0;
    this.connectOnce();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.clearTimers();
    this.cleanupAllChannels();
    const ws = this.activeWs;
    this.activeWs = null;
    if (this.connected) {
      this.connected = false;
      this.options.onDisconnected?.();
    }
    if (ws) {
      try {
        ws.close(1000, "client_stopped");
      } catch {}
    }
  }

  private clearTimers(): void {
    if (this.pingTimer !== null) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private cleanupAllChannels(): void {
    for (const [channelId, ch] of this.httpChannels) {
      this.cleanupHttpChannel(channelId, ch);
    }
    for (const [channelId, ch] of this.wsChannels) {
      this.cleanupWsChannel(channelId, ch, false);
    }
    for (const [channelId, ch] of this.tcpChannels) {
      this.cleanupTcpChannel(channelId, ch, false);
    }
  }

  private sendFrame(frameBytes: Uint8Array): void {
    const ws = this.activeWs;
    if (!ws || ws.readyState !== 1) return;
    ws.send(frameBytes);
  }

  private connectOnce(): void {
    if (this.stopped) return;
    let headersSent = true;
    let ws: EdgeUplinkWebSocketLike;
    try {
      ws = this.createWebSocket(this.uplinkUrl.toString(), {
        headers: {
          authorization: `Bearer ${this.options.connectorToken}`,
        },
      });
    } catch {
      headersSent = false;
      ws = this.createWebSocket(this.uplinkUrl.toString());
    }

    this.activeWs = ws;
    let settled = false;

    ws.addEventListener("open", () => {
      if (this.stopped || this.activeWs !== ws) {
        try {
          ws.close(1000, "superseded");
        } catch {}
        return;
      }
      void this.onUplinkOpen(ws, headersSent);
    });

    ws.addEventListener("message", (event) => {
      if (this.stopped || this.activeWs !== ws) return;
      void this.onUplinkMessage(ws, event.data).catch(() => {
        if (this.activeWs === ws && ws.readyState === 1) {
          ws.close(4400, "invalid_uplink_frame");
        }
      });
    });

    const handleTermination = (code?: number, reason?: string) => {
      if (settled) return;
      settled = true;
      if (this.activeWs === ws) {
        this.activeWs = null;
      }
      if (this.pingTimer !== null) {
        clearInterval(this.pingTimer);
        this.pingTimer = null;
      }
      const wasConnected = this.connected;
      this.connected = false;
      this.cleanupAllChannels();
      if (wasConnected) {
        this.options.onDisconnected?.();
      }
      if (this.stopped) return;
      if (code === 4401 || code === 4403) {
        this.stopped = true;
        this.options.onRejected?.(code, reason ?? "rejected");
        return;
      }
      if (wasConnected && Date.now() - this.connectedAtMs >= STABLE_CONNECTION_RESET_MS) {
        this.reconnectAttempt = 0;
      }
      this.scheduleReconnect();
    };

    ws.addEventListener("close", (event) => {
      handleTermination(event.code, event.reason);
    });

    ws.addEventListener("error", () => {
      handleTermination();
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer !== null) return;
    const exp = Math.min(
      this.reconnectMaxMs,
      this.reconnectBaseMs * 2 ** Math.min(this.reconnectAttempt, 10),
    );
    this.reconnectAttempt += 1;
    // Full jitter in [0.5 * exp, exp] avoids thundering-herd reconnect storms against the edge DO.
    const delayMs = Math.round(exp * (0.5 + Math.random() * 0.5));
    // @effect-diagnostics-next-line globalTimers:off - Node WebSocket reconnect loop outside Effect fiber.
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectOnce();
    }, delayMs);
  }

  private async onUplinkOpen(ws: EdgeUplinkWebSocketLike, headersSent: boolean): Promise<void> {
    try {
      const descriptor = await this.options.getDescriptor();
      if (this.stopped || this.activeWs !== ws || ws.readyState !== 1) return;
      const hello = await signEdgeUplinkHello({
        environmentId: this.options.environmentId,
        environmentPublicKeyPem: this.options.environmentPublicKeyPem,
        environmentPrivateKeyPem: this.options.environmentPrivateKeyPem,
        descriptor,
        ...(this.options.lanHints ? { lanHints: this.options.lanHints } : {}),
        ...(this.options.e2eeSupported !== undefined
          ? { e2eeSupported: this.options.e2eeSupported }
          : {}),
      });
      if (this.stopped || this.activeWs !== ws || ws.readyState !== 1) return;
      const payload = headersSent
        ? encodeJsonPayload(hello)
        : encodeJsonPayload({ ...hello, connectorToken: this.options.connectorToken });

      ws.send(
        encodeEdgeMuxFrame({
          version: EDGE_MUX_VERSION,
          type: EdgeMuxFrameType.HELLO,
          flags: EdgeMuxFlags.NONE,
          channelId: 0,
          seq: 0,
          payload,
        }),
      );

      this.connected = true;
      this.connectedAtMs = Date.now();
      this.options.onConnected?.();

      if (this.pingTimer !== null) {
        clearInterval(this.pingTimer);
      }
      // @effect-diagnostics-next-line globalTimers:off - Sends plain `"ping"` text frame for DO hibernation auto-response.
      this.pingTimer = setInterval(() => {
        if (this.activeWs === ws && ws.readyState === 1) {
          ws.send("ping");
        }
      }, this.pingIntervalMs);
    } catch {
      try {
        ws.close(1011, "hello_failed");
      } catch {}
    }
  }

  private async onUplinkMessage(ws: EdgeUplinkWebSocketLike, data: unknown): Promise<void> {
    if (typeof data === "string") {
      // `"pong"` auto-response from EnvironmentEdgeDO (or text heartbeat).
      return;
    }
    const raw = await messageDataToBytes(data);
    if (this.stopped || this.activeWs !== ws || raw.byteLength === 0) return;

    let frame;
    try {
      frame = decodeEdgeMuxFrame(raw);
    } catch {
      return;
    }

    const channelId = frame.channelId;
    if (
      (frame.type === EdgeMuxFrameType.HTTP_REQ_START ||
        frame.type === EdgeMuxFrameType.TCP_OPEN ||
        (frame.type === EdgeMuxFrameType.HELLO && channelId !== 0)) &&
      (this.httpChannels.has(channelId) ||
        this.wsChannels.has(channelId) ||
        this.tcpChannels.has(channelId))
    ) {
      throw new Error("Duplicate uplink channel ID.");
    }

    switch (frame.type) {
      case EdgeMuxFrameType.HTTP_REQ_START:
        this.handleHttpReqStart(frame.channelId, frame.payload);
        return;
      case EdgeMuxFrameType.HTTP_REQ_CHUNK:
        this.handleHttpReqChunk(frame.channelId, frame.payload);
        return;
      case EdgeMuxFrameType.HTTP_REQ_END:
        this.handleHttpReqEnd(frame.channelId);
        return;
      case EdgeMuxFrameType.HELLO:
        if (frame.channelId > 0) {
          this.handleClientWsHello(frame.channelId, frame.payload);
        }
        return;
      case EdgeMuxFrameType.E2EE_INIT:
        this.handleClientE2eeInit(frame.channelId, frame.payload);
        return;
      case EdgeMuxFrameType.RPC_DATA:
        this.handleClientRpcData(frame.channelId, frame);
        return;
      case EdgeMuxFrameType.TCP_OPEN:
        await this.handleTcpOpen(frame.channelId, frame.payload);
        return;
      case EdgeMuxFrameType.TCP_DATA:
        this.handleTcpData(frame.channelId, frame.payload);
        return;
      case EdgeMuxFrameType.TCP_CLOSE: {
        const tcpCh = this.tcpChannels.get(frame.channelId);
        if (tcpCh) this.cleanupTcpChannel(frame.channelId, tcpCh, false);
        return;
      }
      case EdgeMuxFrameType.CHANNEL_CLOSE: {
        const httpCh = this.httpChannels.get(frame.channelId);
        if (httpCh) this.cleanupHttpChannel(frame.channelId, httpCh);
        const wsCh = this.wsChannels.get(frame.channelId);
        if (wsCh) this.cleanupWsChannel(frame.channelId, wsCh, false);
        const tcpCh = this.tcpChannels.get(frame.channelId);
        if (tcpCh) this.cleanupTcpChannel(frame.channelId, tcpCh, false);
        return;
      }
      default:
        return;
    }
  }

  private buildLoopbackForwardHeaders(
    headers: Readonly<Record<string, string>> | undefined,
    strippedHeaders: ReadonlySet<string>,
    includeLocalHost: boolean,
  ): Record<string, string> {
    const forwardHeaders: Record<string, string> = {};
    for (const [key, value] of Object.entries(headers ?? {})) {
      const lower = key.toLowerCase();
      if (strippedHeaders.has(lower) || lower === "forwarded" || lower.startsWith("x-forwarded-")) {
        continue;
      }
      forwardHeaders[lower] = value;
    }
    if (includeLocalHost) {
      forwardHeaders.host = this.localOriginUrl.host;
    }
    // Only the trusted uplink sets forwarding authority from its configured publicOrigin.
    if (this.publicOriginUrl) {
      forwardHeaders["x-forwarded-host"] = this.publicOriginUrl.host;
      forwardHeaders["x-forwarded-proto"] = this.publicOriginUrl.protocol.slice(0, -1);
    }
    return forwardHeaders;
  }

  private handleHttpReqStart(channelId: number, payload: Uint8Array): void {
    const meta = decodeJsonPayload<{
      readonly method: string;
      readonly pathWithSearch: string;
      readonly headers?: Readonly<Record<string, string>>;
    }>(payload);

    const targetUrl = resolveSafeLoopbackPathUrl(meta.pathWithSearch, this.localOriginUrl);
    if (!targetUrl) {
      this.sendHttpErrorResponse(channelId, 400, "invalid_loopback_path");
      return;
    }

    const forwardHeaders = this.buildLoopbackForwardHeaders(
      meta.headers,
      HTTP_STRIPPED_HEADERS,
      true,
    );

    const transport = targetUrl.protocol === "https:" ? NodeHttps : NodeHttp;
    const req = transport.request(
      targetUrl,
      {
        method: meta.method,
        headers: forwardHeaders,
      },
      (res) => {
        const channel = this.httpChannels.get(channelId);
        if (!channel || channel.closed) {
          res.destroy();
          return;
        }
        channel.res = res;
        channel.headSent = true;
        this.sendFrame(
          encodeEdgeMuxFrame({
            version: EDGE_MUX_VERSION,
            type: EdgeMuxFrameType.HTTP_RES_START,
            flags: EdgeMuxFlags.NONE,
            channelId,
            seq: channel.seq++,
            payload: encodeJsonPayload({
              status: res.statusCode ?? 502,
              headers: normalizeHttpResponseHeaders(res.headers),
            }),
          }),
        );

        res.on("data", (chunk: Buffer) => {
          if (channel.closed) return;
          const bytes = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
          for (let offset = 0; offset < bytes.byteLength; offset += EDGE_MUX_MAX_CHUNK_BYTES) {
            const slice = bytes.subarray(
              offset,
              Math.min(offset + EDGE_MUX_MAX_CHUNK_BYTES, bytes.byteLength),
            );
            this.sendFrame(
              encodeEdgeMuxFrame({
                version: EDGE_MUX_VERSION,
                type: EdgeMuxFrameType.HTTP_RES_CHUNK,
                flags: EdgeMuxFlags.NONE,
                channelId,
                seq: channel.seq++,
                payload: slice,
              }),
            );
          }
          const buffered = this.activeWs?.bufferedAmount ?? 0;
          if (buffered > BACKPRESSURE_HIGH_WATER_BYTES && !res.isPaused()) {
            res.pause();
            this.scheduleHttpResume(channel);
          }
        });

        res.on("end", () => {
          if (channel.closed) return;
          this.sendFrame(
            encodeEdgeMuxFrame({
              version: EDGE_MUX_VERSION,
              type: EdgeMuxFrameType.HTTP_RES_END,
              flags: EdgeMuxFlags.NONE,
              channelId,
              seq: channel.seq++,
              payload: new Uint8Array(0),
            }),
          );
          this.cleanupHttpChannel(channelId, channel);
        });

        res.on("error", () => {
          if (channel.closed) return;
          this.sendFrame(
            encodeEdgeMuxFrame({
              version: EDGE_MUX_VERSION,
              type: EdgeMuxFrameType.CHANNEL_CLOSE,
              flags: EdgeMuxFlags.NONE,
              channelId,
              seq: channel.seq++,
              payload: new Uint8Array(0),
            }),
          );
          this.cleanupHttpChannel(channelId, channel);
        });
      },
    );

    const channel: ActiveHttpChannel = {
      req,
      res: null,
      headSent: false,
      closed: false,
      seq: 0,
      backpressureTimer: null,
    };
    this.httpChannels.set(channelId, channel);

    req.on("error", () => {
      if (channel.closed) return;
      if (!channel.headSent) {
        this.sendHttpErrorResponse(channelId, 502, "upstream_http_failed");
      } else {
        this.sendFrame(
          encodeEdgeMuxFrame({
            version: EDGE_MUX_VERSION,
            type: EdgeMuxFrameType.CHANNEL_CLOSE,
            flags: EdgeMuxFlags.NONE,
            channelId,
            seq: channel.seq++,
            payload: new Uint8Array(0),
          }),
        );
      }
      this.cleanupHttpChannel(channelId, channel);
    });
  }

  private scheduleHttpResume(channel: ActiveHttpChannel): void {
    if (channel.closed || channel.backpressureTimer !== null) return;
    // @effect-diagnostics-next-line globalTimers:off - Node HTTP stream backpressure poll.
    channel.backpressureTimer = setTimeout(() => {
      channel.backpressureTimer = null;
      if (channel.closed || !channel.res) return;
      const buffered = this.activeWs?.bufferedAmount ?? 0;
      if (
        buffered <= BACKPRESSURE_HIGH_WATER_BYTES / 2 ||
        !this.activeWs ||
        this.activeWs.readyState !== 1
      ) {
        channel.res.resume();
      } else {
        this.scheduleHttpResume(channel);
      }
    }, BACKPRESSURE_POLL_MS);
  }

  private sendHttpErrorResponse(channelId: number, status: number, error: string): void {
    this.sendFrame(
      encodeEdgeMuxFrame({
        version: EDGE_MUX_VERSION,
        type: EdgeMuxFrameType.HTTP_RES_START,
        flags: EdgeMuxFlags.NONE,
        channelId,
        seq: 0,
        payload: encodeJsonPayload({
          status,
          headers: { "content-type": "application/json" },
        }),
      }),
    );
    this.sendFrame(
      encodeEdgeMuxFrame({
        version: EDGE_MUX_VERSION,
        type: EdgeMuxFrameType.HTTP_RES_CHUNK,
        flags: EdgeMuxFlags.NONE,
        channelId,
        seq: 1,
        payload: encodeJsonPayload({ error }),
      }),
    );
    this.sendFrame(
      encodeEdgeMuxFrame({
        version: EDGE_MUX_VERSION,
        type: EdgeMuxFrameType.HTTP_RES_END,
        flags: EdgeMuxFlags.NONE,
        channelId,
        seq: 2,
        payload: new Uint8Array(0),
      }),
    );
  }

  private handleHttpReqChunk(channelId: number, payload: Uint8Array): void {
    const channel = this.httpChannels.get(channelId);
    if (!channel || channel.closed) return;
    if (channel.req.writableLength + payload.byteLength > EDGE_MUX_MAX_AGGREGATE_BUFFER_BYTES) {
      this.sendFrame(
        encodeEdgeMuxFrame({
          version: EDGE_MUX_VERSION,
          type: EdgeMuxFrameType.CHANNEL_CLOSE,
          flags: EdgeMuxFlags.NONE,
          channelId,
          seq: channel.seq++,
          payload: new Uint8Array(0),
        }),
      );
      this.cleanupHttpChannel(channelId, channel);
      return;
    }
    channel.req.write(payload);
  }

  private handleHttpReqEnd(channelId: number): void {
    const channel = this.httpChannels.get(channelId);
    if (!channel || channel.closed) return;
    channel.req.end();
  }

  private cleanupHttpChannel(channelId: number, channel: ActiveHttpChannel): void {
    if (channel.closed) return;
    channel.closed = true;
    this.httpChannels.delete(channelId);
    if (channel.backpressureTimer !== null) {
      clearTimeout(channel.backpressureTimer);
      channel.backpressureTimer = null;
    }
    try {
      channel.req.destroy();
    } catch {}
    try {
      channel.res?.destroy();
    } catch {}
  }

  private openLocalWsForChannel(channel: ActiveWsChannel): boolean {
    if (channel.closed || channel.localWs !== null) {
      return channel.localWs !== null;
    }
    // Only advertise t3-rpc-v2 on negotiated v2 RPC channels; never forward untrusted subprotocols to loopback.
    const protocols =
      channel.role === "client_rpc" && channel.protocolVersion === "v2" ? ["t3-rpc-v2"] : undefined;
    let localWs: EdgeUplinkWebSocketLike;
    try {
      localWs = this.createWebSocket(channel.localWsUrl, {
        ...(protocols !== undefined ? { protocols } : {}),
        headers: channel.forwardHeaders,
      });
    } catch {
      this.cleanupWsChannel(channel.channelId, channel, true, {
        code: 1011,
        reason: "local_ws_init_failed",
      });
      return false;
    }
    channel.localWs = localWs;

    localWs.addEventListener("open", () => {
      if (channel.closed) return;
      channel.localOpen = true;
      channel.pendingLoopbackBytes = 0;
      for (const item of channel.pendingOutboundToLocal.splice(0)) {
        localWs.send(item);
      }
    });

    localWs.addEventListener("message", (event) => {
      if (channel.closed) return;
      if (typeof event.data === "string") {
        channel.coalescer.push(textEncoder.encode(event.data));
        return;
      }
      if (event.data instanceof Uint8Array) {
        channel.coalescer.push(event.data);
        return;
      }
      if (event.data instanceof ArrayBuffer) {
        channel.coalescer.push(new Uint8Array(event.data));
        return;
      }
      void messageDataToBytes(event.data).then((bytes) => {
        if (!channel.closed) {
          channel.coalescer.push(bytes);
        }
      });
    });

    localWs.addEventListener("close", (event) => {
      if (channel.closed) return;
      const closeInfo = {
        ...(event.code !== undefined ? { code: event.code } : {}),
        ...(event.reason !== undefined ? { reason: event.reason } : {}),
      };
      channel.coalescer.flushNow();
      void channel.sendChain.finally(() => {
        this.cleanupWsChannel(channel.channelId, channel, true, closeInfo);
      });
    });

    localWs.addEventListener("error", () => {
      this.cleanupWsChannel(channel.channelId, channel, true, {
        code: 1011,
        reason: channel.localOpen ? "local_ws_error" : "local_ws_rejected",
      });
    });
    return true;
  }

  private handleClientWsHello(channelId: number, payload: Uint8Array): void {
    const meta = decodeJsonPayload<{
      readonly role: "client_rpc" | "client_guest";
      readonly protocolVersion: "v1" | "v2";
      readonly pathWithSearch: string;
      readonly headers?: Readonly<Record<string, string>>;
    }>(payload);

    const targetHttpUrl = resolveSafeLoopbackPathUrl(meta.pathWithSearch, this.localOriginUrl);
    if (!targetHttpUrl) {
      this.sendChannelClose(channelId, 1008, "invalid_path");
      return;
    }
    const localWsUrl = new URL(targetHttpUrl.toString());
    localWsUrl.protocol = localWsUrl.protocol === "https:" ? "wss:" : "ws:";

    const forwardHeaders = this.buildLoopbackForwardHeaders(
      meta.headers,
      WS_STRIPPED_HEADERS,
      false,
    );

    const channel: ActiveWsChannel = {
      channelId,
      role: meta.role,
      protocolVersion: meta.protocolVersion,
      localWsUrl: localWsUrl.toString(),
      forwardHeaders,
      localWs: null,
      coalescer: new EdgeFrameCoalescer({
        flushWindowMs: this.coalesceMs,
        maxBatchBytes: EDGE_MUX_MAX_CHUNK_BYTES,
        onFlush: (items) => {
          this.enqueueOutboundRpcBatch(channel, items);
        },
      }),
      pendingOutboundToLocal: [],
      inboundQueuedBytes: 0,
      pendingLoopbackBytes: 0,
      localOpen: false,
      closed: false,
      e2eeHandshakeStarted: false,
      e2eeSession: null,
      sendSeq: 0,
      recvChain: Promise.resolve(),
      sendChain: Promise.resolve(),
    };
    this.wsChannels.set(channelId, channel);

    // v2 RPC channels open their loopback WS only after E2EE_INIT completes so auth travels exclusively inside E2EE.
    if (meta.protocolVersion !== "v2" || meta.role !== "client_rpc") {
      this.openLocalWsForChannel(channel);
    }
  }

  private enqueueOutboundRpcBatch(
    channel: ActiveWsChannel,
    items: ReadonlyArray<Uint8Array>,
  ): void {
    channel.sendChain = channel.sendChain
      .then(async () => {
        if (channel.closed || !this.activeWs || this.activeWs.readyState !== 1) return;
        let payload = items.length === 1 ? items[0]! : packBatchPayloads(items);
        let flags = items.length === 1 ? EdgeMuxFlags.NONE : EdgeMuxFlags.BATCHED_FRAMES;
        const compressed = await maybeCompressPayload(payload);
        if (compressed.compressed) {
          payload = compressed.bytes;
          flags |= EdgeMuxFlags.COMPRESSED_DEFLATE_RAW;
        }
        if (channel.e2eeSession) {
          // Phase 1 encryptFrame defaults additionalFlags to EdgeMuxFlags.NONE (0); runtime ORs the bitmask flags.
          const encrypted = await channel.e2eeSession.encryptFrame(
            channel.channelId,
            payload,
            flags as typeof EdgeMuxFlags.NONE,
          );
          this.sendFrame(encodeEdgeMuxFrame(encrypted));
        } else {
          this.sendFrame(
            encodeEdgeMuxFrame({
              version: EDGE_MUX_VERSION,
              type: EdgeMuxFrameType.RPC_DATA,
              flags,
              channelId: channel.channelId,
              seq: channel.sendSeq++,
              payload,
            }),
          );
        }
      })
      .catch(() => {
        this.cleanupWsChannel(channel.channelId, channel, true);
      });
  }

  private handleClientE2eeInit(channelId: number, payload: Uint8Array): void {
    const channel = this.wsChannels.get(channelId);
    if (!channel || channel.closed) return;
    if (channel.role !== "client_rpc" || channel.protocolVersion !== "v2") {
      this.sendChannelErrorAndClose(
        channelId,
        "e2ee_unsupported",
        "E2EE handshake is only supported on v2 RPC channels.",
        4403,
      );
      this.cleanupWsChannel(channelId, channel, false);
      return;
    }
    if (channel.e2eeHandshakeStarted || channel.e2eeSession !== null || channel.localWs !== null) {
      this.sendChannelErrorAndClose(
        channelId,
        "e2ee_already_initialized",
        "E2EE handshake has already been initialized for this channel.",
        4403,
      );
      this.cleanupWsChannel(channelId, channel, false);
      return;
    }
    channel.e2eeHandshakeStarted = true;
    channel.recvChain = channel.recvChain
      .then(async () => {
        if (channel.closed) return;
        const init = decodeJsonPayload<EdgeE2eeInitMessage>(payload);
        const { ack, session } = await EdgeE2eeSession.acceptClientHandshake({
          init,
          environmentId: this.options.environmentId,
          environmentPrivateKeyPem: this.options.environmentPrivateKeyPem,
        });
        if (channel.closed) return;
        channel.e2eeSession = session;
        if (!this.openLocalWsForChannel(channel)) {
          return;
        }
        this.sendFrame(
          encodeEdgeMuxFrame({
            version: EDGE_MUX_VERSION,
            type: EdgeMuxFrameType.E2EE_ACK,
            flags: EdgeMuxFlags.NONE,
            channelId,
            seq: 0,
            payload: encodeJsonPayload(ack),
          }),
        );
      })
      .catch((error) => {
        this.sendChannelErrorAndClose(
          channelId,
          "e2ee_handshake_failed",
          error instanceof Error ? error.message : "E2EE handshake failed",
          4403,
        );
        this.cleanupWsChannel(channelId, channel, false);
      });
  }

  private handleClientRpcData(
    channelId: number,
    frame: ReturnType<typeof decodeEdgeMuxFrame>,
  ): void {
    const channel = this.wsChannels.get(channelId);
    if (!channel || channel.closed) return;
    const frameCost = frame.payload.byteLength + 64;
    if (channel.inboundQueuedBytes + frameCost > EDGE_MUX_MAX_AGGREGATE_BUFFER_BYTES) {
      this.cleanupWsChannel(channelId, channel, true, {
        code: 1009,
        reason: "rpc_buffer_limit_exceeded",
      });
      return;
    }
    channel.inboundQueuedBytes += frameCost;
    channel.recvChain = channel.recvChain
      .then(async () => {
        if (channel.closed) return;
        let payload = frame.payload;
        const isEncrypted = (frame.flags & EdgeMuxFlags.ENCRYPTED_E2EE_V1) !== 0;
        if (isEncrypted) {
          if (!channel.e2eeSession) {
            throw new Error("Received encrypted RPC_DATA before E2EE handshake.");
          }
          payload = await channel.e2eeSession.decryptFrame(frame);
        } else if (channel.e2eeSession || channel.protocolVersion === "v2") {
          throw new Error("Rejected unencrypted RPC_DATA on E2EE session.");
        }

        if ((frame.flags & EdgeMuxFlags.COMPRESSED_DEFLATE_RAW) !== 0) {
          payload = await decompressPayload(payload);
        }

        const items =
          (frame.flags & EdgeMuxFlags.BATCHED_FRAMES) !== 0
            ? unpackBatchPayloads(payload)
            : [payload];

        if (channel.closed) return;
        const buffered = channel.localWs?.bufferedAmount ?? 0;
        const payloadCost = Math.max(1, payload.byteLength);
        if (
          buffered + channel.pendingLoopbackBytes + payloadCost >
          EDGE_MUX_MAX_AGGREGATE_BUFFER_BYTES
        ) {
          this.cleanupWsChannel(channelId, channel, true, {
            code: 1009,
            reason: "rpc_buffer_limit_exceeded",
          });
          return;
        }
        if (!channel.localOpen) {
          channel.pendingLoopbackBytes += payloadCost;
        }
        for (const item of items) {
          const decoded = textDecoder.decode(item);
          if (channel.localOpen && channel.localWs !== null && channel.localWs.readyState === 1) {
            channel.localWs.send(decoded);
          } else {
            channel.pendingOutboundToLocal.push(decoded);
          }
        }
      })
      .catch((error) => {
        this.sendChannelErrorAndClose(
          channelId,
          "rpc_decode_failed",
          error instanceof Error ? error.message : "RPC decode failed",
          4403,
        );
        this.cleanupWsChannel(channelId, channel, false);
      })
      .finally(() => {
        channel.inboundQueuedBytes -= frameCost;
      });
  }

  private cleanupWsChannel(
    channelId: number,
    channel: ActiveWsChannel,
    notifyRemote: boolean,
    closeInfo?: { readonly code?: number; readonly reason?: string },
  ): void {
    if (channel.closed) return;
    channel.closed = true;
    this.wsChannels.delete(channelId);
    channel.coalescer.dispose();
    try {
      channel.localWs?.close(1000, "closed");
    } catch {}
    if (notifyRemote) {
      this.sendChannelClose(channelId, closeInfo?.code, closeInfo?.reason);
    }
  }

  private async handleTcpOpen(channelId: number, payload: Uint8Array): Promise<void> {
    const req = decodeJsonPayload<{
      readonly pathWithSearch?: string;
      readonly port?: number;
      readonly host?: string;
      readonly headers?: Readonly<Record<string, string>>;
    }>(payload);

    if (req.host !== undefined && !isLoopbackHost(req.host)) {
      this.sendTcpErrorAndClose(
        channelId,
        "non_loopback_forbidden",
        "Only loopback TCP targets are allowed.",
      );
      return;
    }

    let port = req.port;
    const pathWithSearch = req.pathWithSearch ?? "/";
    if (port === undefined && req.pathWithSearch !== undefined) {
      const targetUrl = resolveSafeLoopbackPathUrl(req.pathWithSearch, this.localOriginUrl);
      if (!targetUrl) {
        this.sendTcpErrorAndClose(channelId, "invalid_path", "Invalid preview tunnel path.");
        return;
      }
      const parsedPort = Number(targetUrl.searchParams.get("port") ?? Number.NaN);
      port = parsedPort;
    }

    if (port === undefined || !Number.isInteger(port) || port < 1 || port > 65_535) {
      this.sendTcpErrorAndClose(channelId, "invalid_port", "Invalid preview tunnel port.");
      return;
    }
    if (port === this.localServerPort) {
      this.sendTcpErrorAndClose(
        channelId,
        "port_refused",
        `Port ${port} is this mncode server's own port.`,
      );
      return;
    }

    if (!this.options.checkTcpOpen) {
      this.sendTcpErrorAndClose(
        channelId,
        "tcp_forbidden",
        "TCP tunnel authorization is not configured.",
      );
      return;
    }

    // Register before awaiting checkTcpOpen so pipelined TCP_DATA/TCP_CLOSE frames are buffered or abort cleanly.
    const tcpChannel: ActiveTcpChannel = {
      channelId,
      socket: null,
      pendingInbound: [],
      pendingInboundBytes: 0,
      connected: false,
      closed: false,
      seq: 0,
    };
    this.tcpChannels.set(channelId, tcpChannel);

    let check: Awaited<ReturnType<NonNullable<EdgeTunnelUplinkOptions["checkTcpOpen"]>>>;
    try {
      check = await this.options.checkTcpOpen({
        port,
        pathWithSearch,
        headers: req.headers ?? {},
      });
    } catch (error) {
      if (!tcpChannel.closed) {
        this.cleanupTcpChannel(channelId, tcpChannel, false);
        this.sendTcpErrorAndClose(
          channelId,
          "tcp_forbidden",
          error instanceof Error ? error.message : "TCP tunnel authorization failed.",
        );
      }
      return;
    }
    if (tcpChannel.closed) {
      return;
    }
    if (!check.allowed) {
      this.cleanupTcpChannel(channelId, tcpChannel, false);
      this.sendTcpErrorAndClose(channelId, check.code, check.message);
      return;
    }

    const dial = (host: string, allowIpv6Fallback: boolean) => {
      if (tcpChannel.closed) return;
      const socket = NodeNet.connect({ host, port });
      tcpChannel.socket = socket;

      socket.once("connect", () => {
        if (tcpChannel.closed) {
          socket.destroy();
          return;
        }
        tcpChannel.connected = true;
        this.sendFrame(
          encodeEdgeMuxFrame({
            version: EDGE_MUX_VERSION,
            type: EdgeMuxFrameType.TCP_OPEN_ACK,
            flags: EdgeMuxFlags.NONE,
            channelId,
            seq: tcpChannel.seq++,
            payload: encodeJsonPayload({ ok: true }),
          }),
        );
        tcpChannel.pendingInboundBytes = 0;
        for (const chunk of tcpChannel.pendingInbound.splice(0)) {
          socket.write(chunk);
        }
      });

      socket.on("data", (chunk: Buffer) => {
        if (tcpChannel.closed) return;
        const bytes = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        for (let offset = 0; offset < bytes.byteLength; offset += EDGE_MUX_MAX_CHUNK_BYTES) {
          const slice = bytes.subarray(
            offset,
            Math.min(offset + EDGE_MUX_MAX_CHUNK_BYTES, bytes.byteLength),
          );
          this.sendFrame(
            encodeEdgeMuxFrame({
              version: EDGE_MUX_VERSION,
              type: EdgeMuxFrameType.TCP_DATA,
              flags: EdgeMuxFlags.NONE,
              channelId,
              seq: tcpChannel.seq++,
              payload: slice,
            }),
          );
        }
      });

      socket.once("error", (error: NodeJS.ErrnoException) => {
        if (tcpChannel.closed) return;
        if (allowIpv6Fallback && !tcpChannel.connected && error.code === "ECONNREFUSED") {
          socket.destroy();
          dial("::1", false);
          return;
        }
        this.sendTcpErrorAndClose(
          channelId,
          "tcp_connect_failed",
          error.message || `Nothing accepted a connection on loopback port ${port}.`,
        );
        this.cleanupTcpChannel(channelId, tcpChannel, false);
      });

      socket.once("close", () => {
        if (tcpChannel.closed) return;
        this.cleanupTcpChannel(channelId, tcpChannel, true);
      });
    };

    dial(req.host ? normalizeLoopbackHostname(req.host) : "127.0.0.1", req.host === undefined);
  }

  private handleTcpData(channelId: number, payload: Uint8Array): void {
    const channel = this.tcpChannels.get(channelId);
    if (!channel || channel.closed || payload.byteLength === 0) return;
    if (
      channel.pendingInboundBytes + (channel.socket?.writableLength ?? 0) + payload.byteLength >
      EDGE_MUX_MAX_AGGREGATE_BUFFER_BYTES
    ) {
      this.sendTcpErrorAndClose(channelId, "tcp_buffer_limit_exceeded", "The TCP buffer is full.");
      this.cleanupTcpChannel(channelId, channel, false);
      return;
    }
    if (channel.connected && channel.socket) {
      channel.socket.write(payload);
    } else {
      channel.pendingInboundBytes += payload.byteLength;
      channel.pendingInbound.push(payload);
    }
  }

  private cleanupTcpChannel(
    channelId: number,
    channel: ActiveTcpChannel,
    notifyRemote: boolean,
  ): void {
    if (channel.closed) return;
    channel.closed = true;
    this.tcpChannels.delete(channelId);
    try {
      channel.socket?.destroy();
    } catch {}
    if (notifyRemote) {
      this.sendFrame(
        encodeEdgeMuxFrame({
          version: EDGE_MUX_VERSION,
          type: EdgeMuxFrameType.TCP_CLOSE,
          flags: EdgeMuxFlags.NONE,
          channelId,
          seq: channel.seq++,
          payload: new Uint8Array(0),
        }),
      );
    }
  }

  private sendChannelClose(channelId: number, code?: number, reason?: string): void {
    const payload =
      code !== undefined || (reason !== undefined && reason.length > 0)
        ? encodeJsonPayload({
            ...(code !== undefined ? { code } : {}),
            ...(reason !== undefined && reason.length > 0 ? { reason } : {}),
          })
        : new Uint8Array(0);
    this.sendFrame(
      encodeEdgeMuxFrame({
        version: EDGE_MUX_VERSION,
        type: EdgeMuxFrameType.CHANNEL_CLOSE,
        flags: EdgeMuxFlags.NONE,
        channelId,
        seq: 0,
        payload,
      }),
    );
  }

  private sendChannelErrorAndClose(
    channelId: number,
    code: string,
    message: string,
    closeCode = 1008,
  ): void {
    this.sendFrame(
      encodeEdgeMuxFrame({
        version: EDGE_MUX_VERSION,
        type: EdgeMuxFrameType.ERROR,
        flags: EdgeMuxFlags.NONE,
        channelId,
        seq: 0,
        payload: encodeJsonPayload({ code, message }),
      }),
    );
    this.sendChannelClose(channelId, closeCode, code);
  }

  private sendTcpErrorAndClose(channelId: number, code: string, message: string): void {
    this.sendFrame(
      encodeEdgeMuxFrame({
        version: EDGE_MUX_VERSION,
        type: EdgeMuxFrameType.ERROR,
        flags: EdgeMuxFlags.NONE,
        channelId,
        seq: 0,
        payload: encodeJsonPayload({ code, message }),
      }),
    );
    this.sendFrame(
      encodeEdgeMuxFrame({
        version: EDGE_MUX_VERSION,
        type: EdgeMuxFrameType.TCP_CLOSE,
        flags: EdgeMuxFlags.NONE,
        channelId,
        seq: 0,
        payload: encodeJsonPayload({ code, message }),
      }),
    );
  }
}
