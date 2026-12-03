import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { peerIdFromPrivateKey } from "@libp2p/peer-id";
import { keys } from "@libp2p/crypto";
import type { PrivateKey, Stream, StreamCloseEvent, StreamMessageEvent } from "@libp2p/interface";

export const ENVIRONMENT_PEER_KEY_FILE = "libp2p-environment.key";
export function environmentPeerIdFromKey(bytes: Uint8Array): string {
  return peerIdFromPrivateKey(keys.privateKeyFromProtobuf(bytes)).toString();
}

export const COVE_TUNNEL_REGISTER_PROTOCOL = "/cove/tunnel-register/1.0.0";

export type TunnelTransportMode = "p2p" | "relay";

const ALLOWED_LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);

export function isAllowedLoopbackHost(host: string): boolean {
  return ALLOWED_LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

export async function loadOrCreateLibp2pPrivateKey(keyPath?: string): Promise<PrivateKey> {
  if (keyPath !== undefined) {
    try {
      const existing = await NodeFSP.readFile(keyPath);
      return keys.privateKeyFromProtobuf(existing);
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? (error as { code?: unknown }).code
          : undefined;
      if (code !== "ENOENT") {
        throw error;
      }
    }
  }

  const privateKey = await keys.generateKeyPair("Ed25519");
  if (keyPath !== undefined) {
    await NodeFSP.mkdir(NodePath.dirname(keyPath), { recursive: true });
    await NodeFSP.writeFile(keyPath, keys.privateKeyToProtobuf(privateKey), { mode: 0o600 });
  }
  return privateKey;
}

export async function writeJsonLine(stream: Stream, payload: unknown): Promise<void> {
  const encoded = Buffer.from(`${JSON.stringify(payload)}\n`, "utf8");
  if (!stream.send(encoded)) {
    await stream.onDrain();
  }
  await stream.close();
}

export async function readBoundedJsonLine<T>(
  stream: Stream,
  maxBytes = 16_384,
  timeoutMs = 10_000,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    let settled = false;

    const timer = setTimeout(() => {
      finishError(new Error(`Timed out reading tunnel control message after ${timeoutMs}ms`));
    }, timeoutMs);

    const detach = () => {
      clearTimeout(timer);
      stream.removeEventListener("message", onMessage);
      stream.removeEventListener("end", onEnd);
      stream.removeEventListener("close", onClose);
    };

    const finishError = (error: Error) => {
      if (settled) return;
      settled = true;
      detach();
      reject(error);
      stream.abort(error);
    };

    const finishDecode = () => {
      if (settled) return;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      const firstLine = raw.split(/\r?\n/u, 1)[0] ?? "";
      if (firstLine.length === 0) {
        finishError(new Error("Empty tunnel control message"));
        return;
      }
      try {
        const value = JSON.parse(firstLine) as T;
        settled = true;
        detach();
        resolve(value);
      } catch (error) {
        finishError(new Error(`Invalid tunnel control JSON: ${toError(error).message}`));
      }
    };

    const onMessage = (evt: StreamMessageEvent) => {
      if (settled) return;
      const bytes = evt.data instanceof Uint8Array ? evt.data : evt.data.subarray();
      totalBytes += bytes.byteLength;
      if (totalBytes > maxBytes) {
        const error = new Error(`Tunnel control message exceeded ${maxBytes} bytes`);
        finishError(error);
        return;
      }
      const copy = Buffer.from(bytes);
      chunks.push(copy);
      if (copy.includes(0x0a)) {
        finishDecode();
      }
    };

    const onEnd = () => {
      finishDecode();
    };

    const onClose = (evt: StreamCloseEvent) => {
      if (evt.error) {
        finishError(evt.error);
        return;
      }
      finishDecode();
    };

    stream.addEventListener("message", onMessage);
    stream.addEventListener("end", onEnd);
    stream.addEventListener("close", onClose);

    if (stream.readableEnded || stream.readStatus === "closed") {
      finishDecode();
    } else {
      stream.resume();
    }
  });
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}
