import * as Effect from "effect/Effect";
import { RpcClient } from "effect/rpc";

const loadWsRpcClientGroup = () => import("./clientGroup.ts");
let wsRpcClientGroup: ReturnType<typeof loadWsRpcClientGroup> | undefined;

/** Building the RPC group compiles every WebSocket schema, so it stays off the startup path. */
export const preloadWsRpcClientGroup = () =>
  (wsRpcClientGroup ??= loadWsRpcClientGroup().catch((error: unknown) => {
    wsRpcClientGroup = undefined;
    throw error;
  }));

export const makeWsRpcProtocolClient = Effect.promise(preloadWsRpcClientGroup).pipe(
  Effect.flatMap(({ WsRpcClientGroup }) => RpcClient.make(WsRpcClientGroup)),
);
export type WsRpcProtocolClient = Effect.Success<typeof makeWsRpcProtocolClient>;

// A server busy for a few seconds stops answering pings. Allow 15 seconds
// without any frame before dropping the socket.
export const PING_TIMEOUT = "15 seconds";
