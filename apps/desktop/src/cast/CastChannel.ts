// oxlint-disable effecttsgo/node-builtin-import -- Cast v2 uses a framed TLS connection to a discovered LAN receiver.
import * as NodeCrypto from "node:crypto";
import * as NodeTls from "node:tls";
import * as NodeTimers from "node:timers";

import protobuf from "protobufjs/minimal.js";

import type { CastRoute } from "./CastStream.ts";

const PREFIX = "urn:x-cast:com.google.cast.";
const MAX_PACKET = 1024 * 1024;

export interface CastPacket {
  source: string;
  destination: string;
  namespace: string;
  body: Record<string, unknown>;
}

// CastMessage carries one JSON payload inside a length-prefixed protobuf envelope.
export function encodePacket(packet: CastPacket) {
  const bytes = protobuf.Writer.create()
    .uint32(8)
    .int32(0)
    .uint32(18)
    .string(packet.source)
    .uint32(26)
    .string(packet.destination)
    .uint32(34)
    .string(PREFIX + packet.namespace)
    .uint32(40)
    .int32(0)
    .uint32(50)
    .string(JSON.stringify(packet.body))
    .finish();
  const frame = Buffer.alloc(4 + bytes.length);
  frame.writeUInt32BE(bytes.length);
  frame.set(bytes, 4);
  return frame;
}

function decodePacket(frame: Uint8Array): CastPacket | undefined {
  const reader = protobuf.Reader.create(frame);
  let source = "";
  let destination = "";
  let namespace = "";
  let payload = "";
  while (reader.pos < reader.len) {
    const tag = reader.uint32();
    switch (tag >>> 3) {
      case 2:
        source = reader.string();
        break;
      case 3:
        destination = reader.string();
        break;
      case 4:
        namespace = reader.string();
        break;
      case 6:
        payload = reader.string();
        break;
      default:
        reader.skipType(tag & 7);
    }
  }
  if (!namespace.startsWith(PREFIX) || !payload || !source || !destination) return;
  const body: unknown = JSON.parse(payload);
  if (typeof body !== "object" || body === null || !("type" in body)) return;
  return { source, destination, namespace: namespace.slice(PREFIX.length), body };
}

export class CastFramer {
  private pending: Buffer = Buffer.alloc(0);

  push(chunk: Buffer, receive: (packet: CastPacket) => void) {
    this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    while (this.pending.length >= 4) {
      const length = this.pending.readUInt32BE(0);
      if (!length || length > MAX_PACKET) throw new Error("Invalid Cast packet");
      if (this.pending.length < length + 4) return;
      const packet = decodePacket(this.pending.subarray(4, length + 4));
      this.pending = this.pending.subarray(length + 4);
      if (packet) receive(packet);
    }
  }
}

export interface CastTransport {
  send(destination: string, namespace: string, body: Record<string, unknown>): void;
  close(): void;
}

export class CastChannel implements CastTransport {
  private readonly sender = `sender-${NodeCrypto.randomUUID()}`;
  private readonly socket: NodeTls.TLSSocket;
  private heartbeat: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(
    route: CastRoute,
    ready: () => void,
    receive: (packet: CastPacket) => void,
    lost: () => void,
  ) {
    const framer = new CastFramer();
    // Cast receivers present device certificates outside the web PKI. Scope this
    // setting to the Cast socket on the user-selected local route.
    const options = {
      host: route.address,
      localAddress: route.local,
      port: 8009,
      rejectUnauthorized: false,
    };
    this.socket = NodeTls.connect(options, () => {
      if (this.closed) return;
      // oxlint-disable-next-line effecttsgo/global-timers -- Tied to the TLS socket's lifetime outside an Effect fiber.
      this.heartbeat = NodeTimers.setInterval(
        () => this.send("receiver-0", "tp.heartbeat", { type: "PING" }),
        5000,
      );
      ready();
    });
    this.socket.setTimeout(20000);
    this.socket.on("timeout", () => this.socket.destroy());
    this.socket.on("error", () => this.socket.destroy());
    this.socket.on("close", () => {
      if (!this.closed) lost();
    });
    this.socket.on("data", (chunk: Buffer) => {
      try {
        framer.push(chunk, (packet) => {
          if (this.closed || (packet.destination !== this.sender && packet.destination !== "*"))
            return;
          if (packet.namespace === "tp.heartbeat") {
            if (packet.body.type === "PING")
              this.send(packet.source, "tp.heartbeat", { type: "PONG" });
            return;
          }
          receive(packet);
        });
      } catch {
        this.socket.destroy();
      }
    });
  }

  send(destination: string, namespace: string, body: Record<string, unknown>) {
    if (!this.closed && this.socket.writable) {
      this.socket.write(encodePacket({ source: this.sender, destination, namespace, body }));
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    NodeTimers.clearInterval(this.heartbeat);
    this.socket.setTimeout(1500);
    if (this.socket.connecting) this.socket.destroy();
    else this.socket.end();
  }
}
