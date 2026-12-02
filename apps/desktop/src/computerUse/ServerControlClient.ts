// @effect-diagnostics nodeBuiltinImport:off -- Inherited private control stream.
import type * as NodeStream from "node:stream";
import {
  ComputerUseServerToDesktopMessage,
  type ComputerUseDesktopRequest,
  type ComputerUseDesktopResponse,
  type ComputerUseHostRequest,
  type ComputerUseHostResponse,
  type ComputerUseSnapshot,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { PrivateChannel } from "./PrivateChannel.ts";

export type DesktopMethod = ComputerUseDesktopRequest["method"];
export type Params<M extends DesktopMethod> = Extract<
  ComputerUseDesktopRequest,
  { method: M }
>["params"];
type Result<M extends DesktopMethod> = Extract<
  Extract<ComputerUseDesktopResponse, { method: M }>["outcome"],
  { ok: true }
>["result"];

const decode = Schema.decodeUnknownOption(ComputerUseServerToDesktopMessage);

export async function connectServer(
  stream: NodeStream.Duplex,
  signal: AbortSignal,
  handlers: {
    stateChanged: (snapshot: ComputerUseSnapshot) => void;
    hostRequest: (request: ComputerUseHostRequest) => Promise<ComputerUseHostResponse>;
    disconnected: () => void;
  },
) {
  const active = new Set<string>();
  const peer = new PrivateChannel(stream, {
    signal,
    isReady: (value) => {
      const frame = Option.getOrUndefined(decode(value));
      if (frame?.type !== "stateChanged") return false;
      handlers.stateChanged(frame.snapshot);
      return true;
    },
    decode: (value) => Option.getOrUndefined(decode(value)),
    onMessage: (message) => {
      if (message.type === "stateChanged") return handlers.stateChanged(message.snapshot);
      if (active.has(message.id) || active.size >= 16) return peer.close();
      active.add(message.id);
      void handlers.hostRequest(message).then((response) => {
        active.delete(message.id);
        try {
          peer.write(response);
        } catch {
          peer.close();
        }
      }, peer.close);
    },
    onClose: handlers.disconnected,
    maxFrameBytes: 128 * 1024,
  });
  await peer.waitUntilReady();
  const request = async <M extends DesktopMethod>(
    method: M,
    params: Params<M>,
    timeoutMs?: number,
  ): Promise<Result<M>> => {
    const { outcome } = await peer.call({ type: "request", method, params }, undefined, timeoutMs);
    if (!outcome.ok) throw new Error(outcome.code);
    return outcome.result as Result<M>;
  };
  return {
    close: peer.close,
    request,
    hostDisconnected: () =>
      request("hostDisconnected", null, 1_500).catch((error: unknown) => {
        peer.close();
        throw error;
      }),
  };
}
