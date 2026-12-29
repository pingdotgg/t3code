/** Tunnel frames, as docs/internals/23_mobile-account.md lays them out. */
import { TUNNEL_FRAME } from "@t3tools/contracts/teamRelayTunnel";

const HEADER_BYTES = 5;

export interface TunnelFrame {
  readonly type: number;
  readonly streamId: number;
  readonly payload: Buffer;
}

export const encodeFrame = (type: number, streamId: number, payload?: Uint8Array): Buffer => {
  const frame = Buffer.allocUnsafe(HEADER_BYTES + (payload?.byteLength ?? 0));
  frame.writeUInt8(type, 0);
  frame.writeUInt32BE(streamId, 1);
  if (payload !== undefined) frame.set(payload, HEADER_BYTES);
  return frame;
};

export const encodeJsonFrame = (type: number, streamId: number, value: unknown): Buffer =>
  encodeFrame(type, streamId, Buffer.from(JSON.stringify(value)));

export const encodeWindowFrame = (streamId: number, bytes: number): Buffer => {
  const payload = Buffer.allocUnsafe(4);
  payload.writeUInt32BE(bytes, 0);
  return encodeFrame(TUNNEL_FRAME.window, streamId, payload);
};

export const decodeFrame = (message: Buffer): TunnelFrame | null =>
  message.byteLength < HEADER_BYTES
    ? null
    : {
        type: message.readUInt8(0),
        streamId: message.readUInt32BE(1),
        payload: message.subarray(HEADER_BYTES),
      };
