import type * as NodeNet from "node:net";

import * as NodeWS from "@effect/platform-node/NodeWS";
import { isSocketFramePart, SOCKET_FRAME_PART_BYTES } from "@t3tools/shared/socketFrameParts";

type Send = NodeWS.WebSocket["send"];
type SendOptions = Parameters<Send>[1];
type SendCallback = NonNullable<Parameters<Send>[2]>;
type SendData = Parameters<Send>[0];

const rpcConnections = new WeakSet<NodeNet.Socket>();

/** Only the RPC socket may be batched: previews and devices tunnel other programs' frames. */
export const batchRpcFrames = (connection: NodeNet.Socket): void => {
  rpcConnections.add(connection);
};

/**
 * `ws` compresses one frame at a time, and each waits two turns of the event loop. RPC messages that
 * queue behind a frame go out together in the next one, in order, as the JSON array every client's
 * decoder accepts. `bufferedAmount` leaves them out; nothing on the server reads it.
 */
class RpcFrameSocket extends NodeWS.WebSocket {
  private queued: Array<string> = [];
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
    const connection: unknown = Reflect.get(this, "_socket");
    if (
      typeof data !== "string" ||
      options !== undefined ||
      callback !== undefined ||
      this.readyState !== NodeWS.WebSocket.OPEN ||
      !rpcConnections.has(connection as NodeNet.Socket)
    ) {
      this.sendQueued();
      super.send(data, options as SendOptions, callback);
      return;
    }
    // The parts of a split message, its unmarked last one included, only make sense on their own.
    const isPart = isSocketFramePart(data);
    if (isPart || this.inParts) {
      this.inParts = isPart;
      this.sendQueued();
      this.sendFrame(data);
      return;
    }
    if (this.unsentFrames === 0) {
      this.sendFrame(data);
      return;
    }
    // Each message brings a comma or the closing bracket; the last byte is the opening one.
    const bytes = Buffer.byteLength(data) + 1;
    // As with split frames, a slow client must see a whole one before its liveness timeout.
    if (this.queuedBytes + bytes + 1 > SOCKET_FRAME_PART_BYTES) this.sendQueued();
    this.queued.push(data);
    this.queuedBytes += bytes;
  }

  override close(code?: number, reason?: string | Buffer): void {
    this.sendQueued();
    super.close(code, reason);
  }

  private takeQueued() {
    const { queued } = this;
    this.queued = [];
    this.queuedBytes = 0;
    return queued;
  }

  private sendQueued() {
    const queued = this.takeQueued();
    if (queued.length > 0 && this.readyState === NodeWS.WebSocket.OPEN)
      this.sendFrame(queued.length === 1 ? queued[0]! : `[${queued.join(",")}]`);
  }

  private sendFrame(frame: string) {
    super.send(frame, (error) => {
      this.unsentFrames -= 1;
      if (error) this.takeQueued();
      else if (this.unsentFrames === 0) this.sendQueued();
    });
    // Counted once accepted: the callback never runs before `send` returns.
    this.unsentFrames += 1;
  }
}

// Context takeover stays enabled (ws default) so the compression window is shared across frames —
// that also makes small frames cheap to compress, so no size threshold is set (ws only honors
// `threshold` when context takeover is disabled).
export const RPC_WEBSOCKET_OPTIONS = { perMessageDeflate: true, WebSocket: RpcFrameSocket };
