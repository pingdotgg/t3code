import type * as NodeNet from "node:net";

import * as NodeWS from "@effect/platform-node/NodeWS";
import { isSocketFramePart, SOCKET_FRAME_PART_BYTES } from "@t3tools/shared/socketFrameParts";

import { isZstdFrame } from "./socketFrameCodec.ts";

type Send = NodeWS.WebSocket["send"];
type SendOptions = Parameters<Send>[1];
type SendCallback = NonNullable<Parameters<Send>[2]>;
type SendData = Parameters<Send>[0];

// The `ws` patch compresses frames up to this length without the libuv pool, which slow file calls
// can occupy. A batch that starts small stays under it, or it and the pongs in it would wait.
const SYNC_COMPRESSED_LENGTH = 1024;

const rpcConnections = new WeakSet<NodeNet.Socket>();

/** Only the RPC socket may be batched: previews and devices tunnel other programs' frames. */
export const batchRpcFrames = (connection: NodeNet.Socket): void => {
  rpcConnections.add(connection);
};

/**
 * `ws` compresses one frame at a time, and each waits two turns of the event loop. RPC messages that
 * queue behind a frame go out together in the next one, in order, as the JSON array every client's
 * decoder accepts. `bufferedAmount` leaves them out, so Effect's writers, which wait for the callback
 * above 64 KiB, start waiting at most one part later.
 */
class RpcFrameSocket extends NodeWS.WebSocket {
  private queued: Array<string> = [];
  private queuedCallbacks: Array<SendCallback> = [];
  private queuedBytes = 0;
  private unsentFrames = 0;
  private inParts = false;

  override send(data: SendData, callback?: SendCallback): void;
  override send(data: SendData, options: SendOptions, callback?: SendCallback): void;
  override send(
    data: SendData,
    options?: SendOptions | SendCallback,
    callback?: SendCallback,
  ): void {
    // Compressed already. The extension stays for the frames the client sends.
    if (typeof data === "object" && isZstdFrame(data)) {
      super.send(data, { compress: false }, typeof options === "function" ? options : callback);
      return;
    }
    const connection: unknown = Reflect.get(this, "_socket");
    if (
      typeof data !== "string" ||
      typeof options === "object" ||
      this.readyState !== NodeWS.WebSocket.OPEN ||
      // Uncompressed frames are written at once, so waiting would only delay them.
      this.extensions === "" ||
      !rpcConnections.has(connection as NodeNet.Socket)
    ) {
      this.sendQueued();
      super.send(data, options as SendOptions, callback);
      return;
    }
    const onSent = options ?? callback;
    const callbacks = onSent === undefined ? [] : [onSent];
    // The parts of a split message, its unmarked last one included, only make sense on their own.
    const isPart = isSocketFramePart(data);
    if (isPart || this.inParts) {
      this.inParts = isPart;
      this.sendQueued();
      this.sendFrame(data, callbacks);
      return;
    }
    if (this.unsentFrames === 0) {
      this.sendFrame(data, callbacks);
      return;
    }
    // Each message brings a comma or the closing bracket; the last byte is the opening one.
    const bytes = Buffer.byteLength(data) + 1;
    const startsSmall = (this.queued[0] ?? data).length <= SYNC_COMPRESSED_LENGTH;
    // As with split frames, a slow client must see a whole one before its liveness timeout.
    const limit = startsSmall ? SYNC_COMPRESSED_LENGTH : SOCKET_FRAME_PART_BYTES;
    if (this.queuedBytes + bytes + 1 > limit) this.sendQueued();
    this.queued.push(data);
    this.queuedCallbacks.push(...callbacks);
    this.queuedBytes += bytes;
  }

  override close(code?: number, reason?: string | Buffer): void {
    this.sendQueued();
    super.close(code, reason);
  }

  private sendQueued() {
    const { queued, queuedCallbacks } = this;
    if (queued.length === 0) return;
    this.queued = [];
    this.queuedCallbacks = [];
    this.queuedBytes = 0;
    this.sendFrame(queued.length === 1 ? queued[0]! : `[${queued.join(",")}]`, queuedCallbacks);
  }

  private sendFrame(frame: string, callbacks: ReadonlyArray<SendCallback>) {
    super.send(frame, (error) => {
      this.unsentFrames -= 1;
      // Before the callbacks, which may send more. After the end, `ws` fails what waited instead.
      if (this.unsentFrames === 0) this.sendQueued();
      for (const callback of callbacks) callback(error);
    });
    // Counted once accepted: the callback never runs before `send` returns.
    this.unsentFrames += 1;
  }
}

// Context takeover stays enabled (ws default) so the compression window is shared across frames —
// that also makes small frames cheap to compress, so no size threshold is set (ws only honors
// `threshold` when context takeover is disabled).
export const RPC_WEBSOCKET_OPTIONS = { perMessageDeflate: true, WebSocket: RpcFrameSocket };
