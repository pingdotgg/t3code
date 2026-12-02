/**
 * Transport-agnostic binary multiplexing codec, frame coalescer, optional deflate-raw compression,
 * and blind E2EE (`e2ee_v2:p256-hkdf-aes256gcm`) for OpenConnect `edge_ws` uplinks.
 */
import * as Base64Url from "effect/encoding/Base64Url";

export const EDGE_MUX_VERSION = 1 as const;
export const EDGE_MUX_MAX_CHUNK_BYTES = 256 * 1024;
const EDGE_MUX_COMPRESS_THRESHOLD_BYTES = 1024;
export const EDGE_MUX_DEFAULT_COALESCE_MS = 16;
export const EDGE_MUX_MAX_AGGREGATE_BUFFER_BYTES = 2 * 1024 * 1024;
export const EDGE_E2EE_SUITE_V2 = "e2ee_v2:p256-hkdf-aes256gcm" as const;

export const EdgeMuxFrameType = {
  HELLO: 0x01,
  RPC_DATA: 0x02,
  E2EE_INIT: 0x03,
  E2EE_ACK: 0x04,
  HTTP_REQ_START: 0x10,
  HTTP_REQ_CHUNK: 0x11,
  HTTP_REQ_END: 0x12,
  HTTP_RES_START: 0x13,
  HTTP_RES_CHUNK: 0x14,
  HTTP_RES_END: 0x15,
  TCP_OPEN: 0x20,
  TCP_OPEN_ACK: 0x21,
  TCP_DATA: 0x22,
  TCP_CLOSE: 0x23,
  WINDOW_UPDATE: 0x30,
  CHANNEL_CLOSE: 0x31,
  ERROR: 0x7f,
} as const;
export type EdgeMuxFrameType = (typeof EdgeMuxFrameType)[keyof typeof EdgeMuxFrameType];

export const EdgeMuxFlags = {
  NONE: 0x00,
  COMPRESSED_DEFLATE_RAW: 0x01,
  ENCRYPTED_E2EE_V1: 0x02,
  BATCHED_FRAMES: 0x04,
} as const;

export interface EdgeMuxFrame {
  readonly version: number;
  readonly type: EdgeMuxFrameType;
  readonly flags: number;
  readonly channelId: number;
  readonly seq: number;
  readonly payload: Uint8Array;
}

const MAX_FRAME_PAYLOAD_BYTES = EDGE_MUX_MAX_CHUNK_BYTES * 4;
const HEADER_BYTES = 13; // [1B ver][1B type][1B flags][2B channelId][8B seq]
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

export function encodeEdgeMuxFrame(frame: EdgeMuxFrame): Uint8Array {
  if (frame.channelId < 0 || frame.channelId > 0xffff) {
    throw new RangeError(`Invalid mux channelId: ${frame.channelId}`);
  }
  if (frame.payload.byteLength > MAX_FRAME_PAYLOAD_BYTES) {
    throw new RangeError(`Mux frame payload exceeds hard limit: ${frame.payload.byteLength}`);
  }
  const out = new Uint8Array(HEADER_BYTES + frame.payload.byteLength);
  writeFrameHeader(new DataView(out.buffer), frame);
  out.set(frame.payload, HEADER_BYTES);
  return out;
}

type FrameHeader = Omit<EdgeMuxFrame, "payload">;

function writeFrameHeader(view: DataView, frame: FrameHeader): void {
  view.setUint8(0, frame.version);
  view.setUint8(1, frame.type);
  view.setUint8(2, frame.flags);
  view.setUint16(3, frame.channelId, false);
  view.setBigUint64(5, BigInt(frame.seq), false);
}

function frameAssociatedData(frame: FrameHeader): ArrayBuffer {
  const header = new ArrayBuffer(HEADER_BYTES);
  writeFrameHeader(new DataView(header), frame);
  return header;
}

export function decodeEdgeMuxFrame(raw: Uint8Array): EdgeMuxFrame {
  if (raw.byteLength < HEADER_BYTES) {
    throw new Error(`Truncated mux frame (${raw.byteLength} bytes).`);
  }
  if (raw.byteLength > HEADER_BYTES + MAX_FRAME_PAYLOAD_BYTES) {
    throw new RangeError("Mux frame payload exceeds hard limit.");
  }
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const version = view.getUint8(0);
  if (version !== EDGE_MUX_VERSION) {
    throw new Error(`Unsupported mux protocol version: ${version}`);
  }
  const type = view.getUint8(1) as EdgeMuxFrameType;
  const flags = view.getUint8(2);
  const channelId = view.getUint16(3, false);
  const seqBig = view.getBigUint64(5, false);
  const seq = Number(seqBig);
  if (!Number.isSafeInteger(seq)) {
    throw new Error("Mux frame sequence number out of safe range.");
  }
  return {
    version,
    type,
    flags,
    channelId,
    seq,
    payload: raw.subarray(HEADER_BYTES),
  };
}

/** Length-prefixed batch packing ([4B len][bytes]...) for 16ms frame coalescing. */
export function packBatchPayloads(items: ReadonlyArray<Uint8Array>): Uint8Array {
  let total = 0;
  for (const item of items) total += 4 + item.byteLength;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  let offset = 0;
  for (const item of items) {
    view.setUint32(offset, item.byteLength, false);
    offset += 4;
    out.set(item, offset);
    offset += item.byteLength;
  }
  return out;
}

export function unpackBatchPayloads(packed: Uint8Array): ReadonlyArray<Uint8Array> {
  const result: Array<Uint8Array> = [];
  const view = new DataView(packed.buffer, packed.byteOffset, packed.byteLength);
  let offset = 0;
  while (offset < packed.byteLength) {
    if (offset + 4 > packed.byteLength) {
      throw new Error("Corrupt batched mux payload: truncated length prefix.");
    }
    const len = view.getUint32(offset, false);
    offset += 4;
    if (offset + len > packed.byteLength) {
      throw new Error("Corrupt batched mux payload: truncated item.");
    }
    result.push(packed.subarray(offset, offset + len));
    offset += len;
  }
  return result;
}

export async function maybeCompressPayload(
  payload: Uint8Array,
  thresholdBytes = EDGE_MUX_COMPRESS_THRESHOLD_BYTES,
): Promise<{ readonly bytes: Uint8Array; readonly compressed: boolean }> {
  if (payload.byteLength < thresholdBytes || typeof CompressionStream === "undefined") {
    return { bytes: payload, compressed: false };
  }
  const stream = new CompressionStream("deflate-raw");
  const writer = stream.writable.getWriter();
  const writePromise = writer.write(toArrayBuffer(payload)).then(() => writer.close());
  const readPromise = new Response(stream.readable).arrayBuffer();
  const [, compressedBuf] = await Promise.all([writePromise, readPromise]);
  const compressed = new Uint8Array(compressedBuf);
  if (compressed.byteLength >= payload.byteLength) {
    return { bytes: payload, compressed: false };
  }
  return { bytes: compressed, compressed: true };
}

export async function decompressPayload(
  payload: Uint8Array,
  maxOutputBytes = EDGE_MUX_MAX_AGGREGATE_BUFFER_BYTES,
): Promise<Uint8Array> {
  if (typeof DecompressionStream === "undefined") {
    throw new Error("DecompressionStream is unavailable in this runtime.");
  }
  const stream = new DecompressionStream("deflate-raw");
  const writer = stream.writable.getWriter();
  void writer
    .write(toArrayBuffer(payload))
    .then(() => writer.close())
    .catch(() => {});
  const reader = stream.readable.getReader();
  const chunks: Array<Uint8Array> = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxOutputBytes) {
      await reader.cancel();
      throw new Error(`Decompressed payload exceeds max limit (${maxOutputBytes} bytes).`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** 16ms burst coalescer that batches small outgoing messages into one binary mux frame. */
export class EdgeFrameCoalescer {
  private queue: Array<Uint8Array> = [];
  private queuedBytes = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly flushWindowMs: number;
  private readonly maxBatchBytes: number;
  private readonly onFlush: (items: ReadonlyArray<Uint8Array>) => void;

  constructor(options: {
    readonly flushWindowMs?: number;
    readonly maxBatchBytes?: number;
    readonly onFlush: (items: ReadonlyArray<Uint8Array>) => void;
  }) {
    this.flushWindowMs = options.flushWindowMs ?? EDGE_MUX_DEFAULT_COALESCE_MS;
    this.maxBatchBytes = options.maxBatchBytes ?? EDGE_MUX_MAX_CHUNK_BYTES;
    this.onFlush = options.onFlush;
  }

  push(item: Uint8Array): void {
    this.queue.push(item);
    this.queuedBytes += item.byteLength;
    if (this.queuedBytes >= this.maxBatchBytes) {
      this.flushNow();
      return;
    }
    if (this.timer === null) {
      // @effect-diagnostics-next-line globalTimers:off - Coalescer is shared across plain WebSocket/Worker runtimes outside Effect fibers.
      this.timer = setTimeout(() => {
        this.flushNow();
      }, this.flushWindowMs);
    }
  }

  flushNow(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.queue.length === 0) return;
    const batch = this.queue;
    this.queue = [];
    this.queuedBytes = 0;
    this.onFlush(batch);
  }

  dispose(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.queue = [];
    this.queuedBytes = 0;
  }
}

export interface EdgeE2eeInitMessage {
  readonly suite: typeof EDGE_E2EE_SUITE_V2;
  readonly environmentId: string;
  readonly clientEphemeralPubRaw: string; // base64url 65B uncompressed P-256 point
  readonly clientNonce: string; // base64url 16B
  readonly clientDpopThumbprint?: string;
}

export interface EdgeE2eeAckMessage {
  readonly suite: typeof EDGE_E2EE_SUITE_V2;
  readonly environmentId: string;
  readonly serverEphemeralPubRaw: string; // base64url 65B uncompressed P-256 point
  readonly serverNonce: string; // base64url 16B
  readonly hostSignature: string; // base64url Ed25519 signature over canonical transcript
}

function buildHandshakeTranscript(input: {
  readonly suite: string;
  readonly environmentId: string;
  readonly clientEphemeralPubRaw: string;
  readonly serverEphemeralPubRaw: string;
  readonly clientNonce: string;
  readonly serverNonce: string;
  readonly clientDpopThumbprint: string | undefined;
}): Uint8Array {
  return textEncoder.encode(
    JSON.stringify([
      "openconnect-e2ee-v2",
      input.suite,
      input.environmentId,
      input.clientEphemeralPubRaw,
      input.serverEphemeralPubRaw,
      input.clientNonce,
      input.serverNonce,
      input.clientDpopThumbprint ?? null,
    ]),
  );
}

function normalizePemToDer(pem: string): Uint8Array {
  const b64 = pem
    .replace(/\\n/g, "\n")
    .replace(/-----BEGIN [^-]+-----/g, "")
    .replace(/-----END [^-]+-----/g, "")
    .replace(/\s+/g, "");
  const bin = globalThis.atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

type WebCryptoKey = Awaited<ReturnType<typeof globalThis.crypto.subtle.importKey>>;

async function importEd25519PrivateKey(pkcs8Pem: string): Promise<WebCryptoKey> {
  return globalThis.crypto.subtle.importKey(
    "pkcs8",
    toArrayBuffer(normalizePemToDer(pkcs8Pem)),
    { name: "Ed25519" },
    false,
    ["sign"],
  );
}

async function importEd25519PublicKey(spkiPem: string): Promise<WebCryptoKey> {
  return globalThis.crypto.subtle.importKey(
    "spki",
    toArrayBuffer(normalizePemToDer(spkiPem)),
    { name: "Ed25519" },
    false,
    ["verify"],
  );
}

async function deriveSessionKeys(input: {
  readonly localPrivateKey: WebCryptoKey;
  readonly peerPublicRaw: Uint8Array;
  readonly transcript: Uint8Array;
  readonly role: "client" | "server";
}): Promise<{ readonly sendKey: WebCryptoKey; readonly recvKey: WebCryptoKey }> {
  const peerKey = await globalThis.crypto.subtle.importKey(
    "raw",
    toArrayBuffer(input.peerPublicRaw),
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const sharedBits = await globalThis.crypto.subtle.deriveBits(
    { name: "ECDH", public: peerKey },
    input.localPrivateKey,
    256,
  );
  const hkdfKey = await globalThis.crypto.subtle.importKey("raw", sharedBits, "HKDF", false, [
    "deriveKey",
  ]);
  const salt = await globalThis.crypto.subtle.digest("SHA-256", toArrayBuffer(input.transcript));

  const c2sKey = await globalThis.crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt, info: toArrayBuffer(textEncoder.encode("c2s")) },
    hkdfKey,
    { name: "AES-GCM", length: 256 },
    false,
    input.role === "client" ? ["encrypt"] : ["decrypt"],
  );
  const s2cKey = await globalThis.crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt, info: toArrayBuffer(textEncoder.encode("s2c")) },
    hkdfKey,
    { name: "AES-GCM", length: 256 },
    false,
    input.role === "server" ? ["encrypt"] : ["decrypt"],
  );
  return input.role === "client"
    ? { sendKey: c2sKey, recvKey: s2cKey }
    : { sendKey: s2cKey, recvKey: c2sKey };
}

function makeCounterNonce(directionByte: number, seq: number): Uint8Array {
  const nonce = new Uint8Array(12);
  const view = new DataView(nonce.buffer);
  view.setUint32(0, directionByte, false);
  view.setBigUint64(4, BigInt(seq), false);
  return nonce;
}

/**
 * 6-digit Short Authentication String (SAS) for out-of-band active-MITM key pinning verification.
 */
export async function computeEnvironmentSasCode(
  environmentPublicKeyPem: string,
  clientDpopThumbprint: string,
): Promise<string> {
  const digest = new Uint8Array(
    await globalThis.crypto.subtle.digest(
      "SHA-256",
      toArrayBuffer(
        textEncoder.encode(`${environmentPublicKeyPem.trim()}\n${clientDpopThumbprint}`),
      ),
    ),
  );
  const view = new DataView(digest.buffer);
  const value = view.getUint32(0, false) % 1_000_000;
  return String(value).padStart(6, "0");
}

/**
 * Bidirectional blind-E2EE session cipher (`e2ee_v2:p256-hkdf-aes256gcm`) with strictly monotonic
 * sequence numbers preventing replay and frame-reordering attacks.
 */
export class EdgeE2eeSession {
  private sendSeq = 0;
  private lastRecvSeq = -1;
  private readonly sendDir: number;
  private readonly recvDir: number;
  private readonly sendKey: WebCryptoKey;
  private readonly recvKey: WebCryptoKey;
  readonly environmentId: string;

  private constructor(options: {
    readonly environmentId: string;
    readonly role: "client" | "server";
    readonly sendKey: WebCryptoKey;
    readonly recvKey: WebCryptoKey;
  }) {
    this.environmentId = options.environmentId;
    this.sendKey = options.sendKey;
    this.recvKey = options.recvKey;
    this.sendDir = options.role === "client" ? 1 : 2;
    this.recvDir = options.role === "client" ? 2 : 1;
  }

  static async createClientHandshake(input: {
    readonly environmentId: string;
    readonly clientDpopThumbprint?: string;
  }): Promise<{
    readonly init: EdgeE2eeInitMessage;
    readonly complete: (input: {
      readonly ack: EdgeE2eeAckMessage;
      readonly expectedEnvironmentPublicKeyPem: string;
    }) => Promise<EdgeE2eeSession>;
  }> {
    const ephemeral = await globalThis.crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveBits"],
    );
    const pubRaw = new Uint8Array(
      await globalThis.crypto.subtle.exportKey("raw", ephemeral.publicKey),
    );
    const clientNonceBytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
    const init: EdgeE2eeInitMessage = {
      suite: EDGE_E2EE_SUITE_V2,
      environmentId: input.environmentId,
      clientEphemeralPubRaw: Base64Url.encode(pubRaw),
      clientNonce: Base64Url.encode(clientNonceBytes),
      ...(input.clientDpopThumbprint ? { clientDpopThumbprint: input.clientDpopThumbprint } : {}),
    };

    let completed = false;
    return {
      init,
      complete: async ({ ack, expectedEnvironmentPublicKeyPem }) => {
        if (ack.suite !== EDGE_E2EE_SUITE_V2 || ack.environmentId !== input.environmentId) {
          throw new Error("E2EE handshake suite or environmentId mismatch.");
        }
        const transcript = buildHandshakeTranscript({
          suite: ack.suite,
          environmentId: input.environmentId,
          clientEphemeralPubRaw: init.clientEphemeralPubRaw,
          serverEphemeralPubRaw: ack.serverEphemeralPubRaw,
          clientNonce: init.clientNonce,
          serverNonce: ack.serverNonce,
          clientDpopThumbprint: init.clientDpopThumbprint,
        });
        const sigBytes = Base64Url.decode(ack.hostSignature);
        if (sigBytes._tag !== "Success") {
          throw new Error("Invalid E2EE host signature encoding.");
        }
        const hostKey = await importEd25519PublicKey(expectedEnvironmentPublicKeyPem);
        const verified = await globalThis.crypto.subtle.verify(
          { name: "Ed25519" },
          hostKey,
          toArrayBuffer(sigBytes.success),
          toArrayBuffer(transcript),
        );
        if (!verified) {
          throw new Error("E2EE host Ed25519 identity signature verification failed.");
        }
        const serverPubRaw = Base64Url.decode(ack.serverEphemeralPubRaw);
        if (serverPubRaw._tag !== "Success") {
          throw new Error("Invalid server ephemeral public key encoding.");
        }
        const keys = await deriveSessionKeys({
          localPrivateKey: ephemeral.privateKey,
          peerPublicRaw: serverPubRaw.success,
          transcript,
          role: "client",
        });
        if (completed) {
          throw new Error("E2EE client handshake already completed.");
        }
        completed = true;
        return new EdgeE2eeSession({
          environmentId: input.environmentId,
          role: "client",
          ...keys,
        });
      },
    };
  }

  static async acceptClientHandshake(input: {
    readonly init: EdgeE2eeInitMessage;
    readonly environmentId: string;
    readonly environmentPrivateKeyPem: string;
  }): Promise<{ readonly ack: EdgeE2eeAckMessage; readonly session: EdgeE2eeSession }> {
    if (
      input.init.suite !== EDGE_E2EE_SUITE_V2 ||
      input.init.environmentId !== input.environmentId
    ) {
      throw new Error("E2EE init suite or environmentId mismatch.");
    }
    const clientPubRaw = Base64Url.decode(input.init.clientEphemeralPubRaw);
    if (clientPubRaw._tag !== "Success" || clientPubRaw.success.byteLength !== 65) {
      throw new Error("Invalid client ephemeral public key.");
    }
    const ephemeral = await globalThis.crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveBits"],
    );
    const serverPubRaw = new Uint8Array(
      await globalThis.crypto.subtle.exportKey("raw", ephemeral.publicKey),
    );
    const serverNonce = Base64Url.encode(globalThis.crypto.getRandomValues(new Uint8Array(16)));
    const serverEphemeralPubRaw = Base64Url.encode(serverPubRaw);

    const transcript = buildHandshakeTranscript({
      suite: EDGE_E2EE_SUITE_V2,
      environmentId: input.environmentId,
      clientEphemeralPubRaw: input.init.clientEphemeralPubRaw,
      serverEphemeralPubRaw,
      clientNonce: input.init.clientNonce,
      serverNonce,
      clientDpopThumbprint: input.init.clientDpopThumbprint,
    });
    const signingKey = await importEd25519PrivateKey(input.environmentPrivateKeyPem);
    const sigBuf = await globalThis.crypto.subtle.sign(
      { name: "Ed25519" },
      signingKey,
      toArrayBuffer(transcript),
    );
    const ack: EdgeE2eeAckMessage = {
      suite: EDGE_E2EE_SUITE_V2,
      environmentId: input.environmentId,
      serverEphemeralPubRaw,
      serverNonce,
      hostSignature: Base64Url.encode(new Uint8Array(sigBuf)),
    };
    const keys = await deriveSessionKeys({
      localPrivateKey: ephemeral.privateKey,
      peerPublicRaw: clientPubRaw.success,
      transcript,
      role: "server",
    });
    return {
      ack,
      session: new EdgeE2eeSession({
        environmentId: input.environmentId,
        role: "server",
        ...keys,
      }),
    };
  }

  async encryptFrame(
    channelId: number,
    plaintext: Uint8Array,
    additionalFlags: number = EdgeMuxFlags.NONE,
  ): Promise<EdgeMuxFrame> {
    const seq = this.sendSeq++;
    const nonce = makeCounterNonce(this.sendDir, seq);
    const header = {
      version: EDGE_MUX_VERSION,
      type: EdgeMuxFrameType.RPC_DATA,
      flags: additionalFlags | EdgeMuxFlags.ENCRYPTED_E2EE_V1,
      channelId,
      seq,
    };
    const ciphertext = new Uint8Array(
      await globalThis.crypto.subtle.encrypt(
        { name: "AES-GCM", iv: toArrayBuffer(nonce), additionalData: frameAssociatedData(header) },
        this.sendKey,
        toArrayBuffer(plaintext),
      ),
    );
    return {
      ...header,
      payload: ciphertext,
    };
  }

  async decryptFrame(frame: EdgeMuxFrame): Promise<Uint8Array> {
    if ((frame.flags & EdgeMuxFlags.ENCRYPTED_E2EE_V1) === 0) {
      throw new Error("Expected encrypted E2EE frame.");
    }
    this.assertNewSequence(frame.seq);
    const nonce = makeCounterNonce(this.recvDir, frame.seq);
    const plaintext = new Uint8Array(
      await globalThis.crypto.subtle.decrypt(
        { name: "AES-GCM", iv: toArrayBuffer(nonce), additionalData: frameAssociatedData(frame) },
        this.recvKey,
        toArrayBuffer(frame.payload),
      ),
    );
    this.assertNewSequence(frame.seq);
    this.lastRecvSeq = frame.seq;
    return plaintext;
  }

  private assertNewSequence(seq: number): void {
    if (seq <= this.lastRecvSeq) {
      throw new Error(`Replayed or out-of-order E2EE frame seq ${seq} <= ${this.lastRecvSeq}.`);
    }
  }
}

export function encodeJsonPayload(value: unknown): Uint8Array {
  return textEncoder.encode(JSON.stringify(value));
}

export function decodeJsonPayload<T>(bytes: Uint8Array): T {
  return JSON.parse(textDecoder.decode(bytes)) as T;
}
