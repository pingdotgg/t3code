import type { OpenConnectWsFirstFrameAuth } from "@t3tools/contracts/openconnect";
import {
  decodeEdgeMuxFrame,
  decodeJsonPayload,
  decompressPayload,
  EDGE_MUX_VERSION,
  type EdgeE2eeAckMessage,
  EdgeE2eeSession,
  EdgeMuxFlags,
  EdgeMuxFrameType,
  encodeEdgeMuxFrame,
  encodeJsonPayload,
  unpackBatchPayloads,
} from "@t3tools/shared/edgeMux";
import type * as Socket from "effect/socket/Socket";

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
const textEncoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export interface OpenConnectE2eeSocketOptions {
  readonly environmentId: string;
  readonly environmentPublicKey: string;
  readonly clientDpopThumbprint?: string;
  readonly handshakeTimeoutMs?: number;
  readonly pingIntervalMs?: number;
}

/**
 * Returns true when the current JS runtime provides native WebCrypto P-256 ECDH/AES-GCM
 * and DecompressionStream needed by `t3-rpc-v2` blind E2EE (browsers, Electron, Node; false on Hermes).
 */
export function supportsOpenConnectE2eeRuntime(): boolean {
  const subtle = globalThis.crypto?.subtle;
  return (
    subtle !== undefined &&
    typeof subtle.generateKey === "function" &&
    typeof subtle.deriveBits === "function" &&
    typeof subtle.importKey === "function" &&
    typeof subtle.encrypt === "function" &&
    typeof subtle.decrypt === "function" &&
    typeof globalThis.DecompressionStream === "function"
  );
}

type SocketEventType = "open" | "message" | "error" | "close";
type SocketEventListener = (event: Socket.WebSocketEvent) => void;

function withV2Subprotocol(
  options: Socket.WebSocketConstructorOptions | undefined,
): Socket.WebSocketConstructorOptions {
  if (options === undefined) {
    return "t3-rpc-v2";
  }
  if (typeof options === "string") {
    return options === "t3-rpc-v2" ? options : ["t3-rpc-v2", options];
  }
  if (Array.isArray(options)) {
    return options.includes("t3-rpc-v2") ? options : ["t3-rpc-v2", ...options];
  }
  const existing = options.protocols;
  const protocols =
    existing === undefined
      ? "t3-rpc-v2"
      : typeof existing === "string"
        ? existing === "t3-rpc-v2"
          ? existing
          : ["t3-rpc-v2", existing]
        : existing.includes("t3-rpc-v2")
          ? existing
          : ["t3-rpc-v2", ...existing];
  return {
    ...options,
    protocols,
  };
}

async function eventDataToBytes(data: unknown): Promise<Uint8Array> {
  if (data instanceof Uint8Array) {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (typeof Blob !== "undefined" && data instanceof Blob) {
    return new Uint8Array(await data.arrayBuffer());
  }
  throw new Error("Unsupported binary WebSocket frame payload.");
}

/**
 * Wraps a `Socket.WebSocketConstructor` with `t3-rpc-v2` first-frame auth and
 * `e2ee_v1:p256-hkdf-aes256gcm` blind-relay encryption against the pinned host public key.
 */
export function createOpenConnectE2eeWebSocketConstructor(
  baseCtor: Socket.WebSocketConstructor["Service"],
  e2eeOptions: OpenConnectE2eeSocketOptions,
): Socket.WebSocketConstructor["Service"] {
  return (url, ctorOptions) => {
    const parsedUrl = new URL(url);
    const rawWsTicket = parsedUrl.searchParams.get("wsTicket");
    const rawDpop = parsedUrl.searchParams.get("dpop");
    const wsTicket = rawWsTicket && rawWsTicket.trim().length > 0 ? rawWsTicket : undefined;
    const dpop = rawDpop && rawDpop.trim().length > 0 ? rawDpop : undefined;
    parsedUrl.searchParams.delete("wsTicket");
    parsedUrl.searchParams.delete("dpop");

    const inner = baseCtor(parsedUrl.toString(), withV2Subprotocol(ctorOptions));
    if ("binaryType" in inner) {
      (inner as { binaryType: string }).binaryType = "arraybuffer";
    }

    let state: "connecting" | "handshaking" | "open" | "closing" | "closed" = "connecting";
    let readyState = 0;
    let channelId = 0;
    let e2eeSession: EdgeE2eeSession | null = null;
    let pendingComplete:
      | ((input: {
          readonly ack: EdgeE2eeAckMessage;
          readonly expectedEnvironmentPublicKeyPem: string;
        }) => Promise<EdgeE2eeSession>)
      | null = null;
    let handshakeStarted = false;
    let handshakeTimer: ReturnType<typeof setTimeout> | null = null;
    let pingTimer: ReturnType<typeof setInterval> | null = null;
    let recvChain: Promise<void> = Promise.resolve();
    let sendChain: Promise<void> = Promise.resolve();
    const pendingOutbound: Array<Uint8Array> = [];
    const listeners = new Map<SocketEventType, Map<SocketEventListener, SocketEventListener>>();

    const emit = (type: SocketEventType, event: Socket.WebSocketEvent) => {
      const map = listeners.get(type);
      if (!map) return;
      for (const listener of Array.from(map.values())) {
        listener(event);
      }
    };

    const clearTimers = () => {
      if (handshakeTimer !== null) {
        clearTimeout(handshakeTimer);
        handshakeTimer = null;
      }
      if (pingTimer !== null) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
    };

    const failClosed = (code: number, reason: string, cause?: unknown) => {
      if (state === "closing" || state === "closed") return;
      state = "closed";
      readyState = 3;
      clearTimers();
      pendingOutbound.length = 0;
      pendingComplete = null;
      try {
        inner.close(code, reason);
      } catch {}
      emit("error", {
        type: "error",
        data: cause instanceof Error ? cause : new Error(reason),
      });
      emit("close", { type: "close", code, reason });
    };

    const enqueueEncryptedSend = (bytes: Uint8Array) => {
      sendChain = sendChain
        .then(async () => {
          if (state !== "open" || e2eeSession === null || inner.readyState >= 2) {
            return;
          }
          const encrypted = await e2eeSession.encryptFrame(channelId, bytes);
          if (state !== "open" || inner.readyState >= 2) {
            return;
          }
          inner.send(encodeEdgeMuxFrame(encrypted) as Uint8Array<ArrayBuffer>);
        })
        .catch((error) => {
          failClosed(4403, error instanceof Error ? error.message : "e2ee_encrypt_failed", error);
        });
    };

    const startHandshake = async () => {
      if (handshakeStarted || state !== "connecting") return;
      handshakeStarted = true;
      state = "handshaking";
      const timeoutMs = e2eeOptions.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
      // @effect-diagnostics-next-line globalTimers:off - WebSocket wrapper handshake guard outside Effect fiber.
      handshakeTimer = setTimeout(() => {
        failClosed(4403, "e2ee_handshake_timeout");
      }, timeoutMs);

      try {
        // Perform pinned-key E2EE handshake FIRST; wsTicket and dpop are sent only inside encrypted RPC_DATA after verifying E2EE_ACK.
        const handshake = await EdgeE2eeSession.createClientHandshake({
          environmentId: e2eeOptions.environmentId,
          ...(e2eeOptions.clientDpopThumbprint !== undefined
            ? { clientDpopThumbprint: e2eeOptions.clientDpopThumbprint }
            : {}),
        });
        if (state !== "handshaking" || inner.readyState >= 2) {
          return;
        }
        pendingComplete = handshake.complete;
        const initFrame = encodeEdgeMuxFrame({
          version: EDGE_MUX_VERSION,
          type: EdgeMuxFrameType.E2EE_INIT,
          flags: EdgeMuxFlags.NONE,
          channelId: 0,
          seq: 0,
          payload: encodeJsonPayload(handshake.init),
        });
        inner.send(initFrame as Uint8Array<ArrayBuffer>);
      } catch (error) {
        failClosed(
          4403,
          error instanceof Error ? error.message : "e2ee_handshake_init_failed",
          error,
        );
      }
    };

    const handleInnerMessage = (data: unknown) => {
      if (typeof data === "string") {
        if (data === "pong") {
          return;
        }
        if (data === "ping") {
          if (inner.readyState === 1) {
            inner.send("pong");
          }
          return;
        }
        failClosed(4403, "unexpected_plaintext_frame");
        return;
      }

      recvChain = recvChain
        .then(async () => {
          if (state === "closing" || state === "closed") return;
          const bytes = await eventDataToBytes(data);
          const frame = decodeEdgeMuxFrame(bytes);

          if (frame.type === EdgeMuxFrameType.E2EE_ACK) {
            if (state !== "handshaking" || pendingComplete === null || e2eeSession !== null) {
              failClosed(4403, "unexpected_e2ee_ack");
              return;
            }
            const complete = pendingComplete;
            pendingComplete = null;
            const ack = decodeJsonPayload<EdgeE2eeAckMessage>(frame.payload);
            const session = await complete({
              ack,
              expectedEnvironmentPublicKeyPem: e2eeOptions.environmentPublicKey,
            });
            if (state !== "handshaking") return;
            e2eeSession = session;
            channelId = frame.channelId;
            state = "open";
            readyState = 1;
            if (handshakeTimer !== null) {
              clearTimeout(handshakeTimer);
              handshakeTimer = null;
            }
            if (wsTicket !== undefined || dpop !== undefined) {
              const authFrame = {
                type: "t3_ws_auth_v2",
                ...(wsTicket !== undefined ? { wsTicket } : {}),
                ...(dpop !== undefined ? { dpop } : {}),
              } satisfies Partial<OpenConnectWsFirstFrameAuth> & {
                readonly type: "t3_ws_auth_v2";
              };
              enqueueEncryptedSend(textEncoder.encode(JSON.stringify(authFrame)));
            }
            for (const queued of pendingOutbound.splice(0)) {
              enqueueEncryptedSend(queued);
            }
            if (e2eeOptions.pingIntervalMs !== undefined && e2eeOptions.pingIntervalMs > 0) {
              // @effect-diagnostics-next-line globalTimers:off - Sends plain `"ping"` text frame for DO hibernation auto-response.
              pingTimer = setInterval(() => {
                if (state === "open" && inner.readyState === 1) {
                  inner.send("ping");
                }
              }, e2eeOptions.pingIntervalMs);
            }
            emit("open", { type: "open" });
            return;
          }

          if (frame.type === EdgeMuxFrameType.RPC_DATA) {
            if (state !== "open" || e2eeSession === null) {
              failClosed(4403, "rpc_data_before_e2ee");
              return;
            }
            let payload = await e2eeSession.decryptFrame(frame);
            if ((frame.flags & EdgeMuxFlags.COMPRESSED_DEFLATE_RAW) !== 0) {
              payload = await decompressPayload(payload);
            }
            const items =
              (frame.flags & EdgeMuxFlags.BATCHED_FRAMES) !== 0
                ? unpackBatchPayloads(payload)
                : [payload];
            for (const item of items) {
              if (state !== "open") return;
              emit("message", { type: "message", data: utf8Decoder.decode(item) });
            }
            return;
          }

          if (frame.type === EdgeMuxFrameType.ERROR) {
            failClosed(4403, "e2ee_remote_error");
            return;
          }

          if (frame.type === EdgeMuxFrameType.CHANNEL_CLOSE) {
            let closeCode = 1000;
            let closeReason = "closed_by_host";
            if (frame.payload.byteLength > 0) {
              try {
                const parsed = decodeJsonPayload<{
                  readonly code?: unknown;
                  readonly reason?: unknown;
                }>(frame.payload);
                if (typeof parsed.code === "number") closeCode = parsed.code;
                if (typeof parsed.reason === "string" && parsed.reason.length > 0) {
                  closeReason = parsed.reason;
                }
              } catch {}
            }
            state = "closed";
            readyState = 3;
            clearTimers();
            pendingOutbound.length = 0;
            pendingComplete = null;
            try {
              inner.close(closeCode, closeReason);
            } catch {}
            emit("close", { type: "close", code: closeCode, reason: closeReason });
            return;
          }

          failClosed(4403, "unexpected_mux_frame");
        })
        .catch((error) => {
          failClosed(4403, error instanceof Error ? error.message : "e2ee_frame_failed", error);
        });
    };

    inner.addEventListener("open", () => {
      void startHandshake();
    });
    inner.addEventListener("message", (event) => {
      handleInnerMessage(event.data);
    });
    inner.addEventListener("error", (event) => {
      if (state === "closed") return;
      emit("error", { type: "error", ...(event.data !== undefined ? { data: event.data } : {}) });
    });
    inner.addEventListener("close", (event) => {
      if (state === "closed") return;
      clearTimers();
      // Drain already-queued inbound encrypted frames before emitting remote close.
      recvChain = recvChain.then(() => {
        if (state === "closed") return;
        state = "closed";
        readyState = 3;
        pendingOutbound.length = 0;
        pendingComplete = null;
        emit("close", {
          type: "close",
          ...(event.code !== undefined ? { code: event.code } : {}),
          ...(event.reason !== undefined ? { reason: event.reason } : {}),
        });
      });
    });

    if (inner.readyState === 1) {
      void startHandshake();
    }

    const wrapper: Socket.WebSocketLike & { binaryType: string } = {
      get readyState() {
        return readyState;
      },
      get binaryType() {
        return "binaryType" in inner
          ? String((inner as { binaryType?: string }).binaryType ?? "arraybuffer")
          : "arraybuffer";
      },
      set binaryType(value: string) {
        if ("binaryType" in inner) {
          (inner as { binaryType: string }).binaryType = value;
        }
      },
      addEventListener(type, listener, options) {
        let map = listeners.get(type);
        if (!map) {
          map = new Map();
          listeners.set(type, map);
        }
        if (options?.once) {
          const wrapped: SocketEventListener = (event) => {
            wrapper.removeEventListener(type, listener);
            listener(event);
          };
          map.set(listener, wrapped);
        } else {
          map.set(listener, listener);
        }
      },
      removeEventListener(type, listener) {
        listeners.get(type)?.delete(listener);
      },
      send(data) {
        if (state === "closing" || state === "closed") {
          throw new Error("WebSocket is not open");
        }
        const bytes = typeof data === "string" ? textEncoder.encode(data) : new Uint8Array(data);
        if (state !== "open" || e2eeSession === null) {
          pendingOutbound.push(bytes);
          return;
        }
        enqueueEncryptedSend(bytes);
      },
      close(code, reason) {
        if (state === "closing" || state === "closed") return;
        state = "closing";
        readyState = 2;
        clearTimers();
        pendingOutbound.length = 0;
        pendingComplete = null;
        inner.close(code, reason);
      },
    };

    return wrapper;
  };
}
