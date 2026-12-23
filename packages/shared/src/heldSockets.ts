/**
 * Many WebSockets over one, kept by a T3 server while a client is away. Frames are numbered and
 * repeated until confirmed, so a client that comes back on a new connection misses nothing.
 */
export const HELD_SOCKETS_ROUTE = "/api/held-sockets";

export const HeldFrameKind = {
  /** Client only. Payload: `HeldSocketTarget` as JSON. */
  Open: 1,
  Text: 2,
  Binary: 3,
  /** Payload: `HeldSocketClose` as JSON. */
  Close: 4,
  /** Only confirms; not numbered. Sent for numbered frames only: confirming an Ack never ends. */
  Ack: 5,
} as const;

export interface HeldFrame {
  readonly kind: number;
  /** Chosen by the client, and never reused within one `held` id. */
  readonly socket: number;
  readonly seq: number;
  /** How many numbered frames the sender has received. */
  readonly ack: number;
  readonly payload: Uint8Array;
}

const HEADER_BYTES = 13;
const encoder = new TextEncoder();

export function encodeHeldFrame(
  frame: Omit<HeldFrame, "payload">,
  payload: Uint8Array | string = "",
): Uint8Array<ArrayBuffer> {
  const body = typeof payload === "string" ? encoder.encode(payload) : payload;
  const bytes = new Uint8Array(HEADER_BYTES + body.byteLength);
  const view = new DataView(bytes.buffer);
  view.setUint8(0, frame.kind);
  view.setUint32(1, frame.socket);
  view.setUint32(5, frame.seq);
  view.setUint32(9, frame.ack);
  bytes.set(body, HEADER_BYTES);
  return bytes;
}

export function decodeHeldFrame(bytes: Uint8Array): HeldFrame | undefined {
  if (bytes.byteLength < HEADER_BYTES) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    kind: view.getUint8(0),
    socket: view.getUint32(1),
    seq: view.getUint32(5),
    ack: view.getUint32(9),
    payload: bytes.subarray(HEADER_BYTES),
  };
}

/** One side's numbered frames, kept until the other side confirms them. */
export class HeldOutbox {
  readonly #frames: Array<{ readonly socket: number; readonly bytes: Uint8Array<ArrayBuffer> }> =
    [];
  readonly #bytesBySocket = new Map<number, number>();
  #firstSeq = 0;

  add(
    frame: Pick<HeldFrame, "kind" | "socket" | "ack">,
    payload?: Uint8Array | string,
  ): Uint8Array<ArrayBuffer> {
    const bytes = encodeHeldFrame({ ...frame, seq: this.#firstSeq + this.#frames.length }, payload);
    this.#frames.push({ socket: frame.socket, bytes });
    this.#bytesBySocket.set(frame.socket, this.waitingBytes(frame.socket) + bytes.byteLength);
    return bytes;
  }

  confirm(received: number): void {
    const confirmed = this.#frames.splice(0, Math.max(0, received - this.#firstSeq));
    this.#firstSeq += confirmed.length;
    for (const { socket, bytes } of confirmed) {
      const left = this.waitingBytes(socket) - bytes.byteLength;
      if (left > 0) this.#bytesBySocket.set(socket, left);
      else this.#bytesBySocket.delete(socket);
    }
  }

  waitingBytes(socket: number): number {
    return this.#bytesBySocket.get(socket) ?? 0;
  }

  /** What to send again on a new connection, in order. */
  waiting(): ReadonlyArray<Uint8Array<ArrayBuffer>> {
    return this.#frames.map(({ bytes }) => bytes);
  }
}
