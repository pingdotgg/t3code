import * as Effect from "effect/Effect";
import { RpcClient } from "effect/rpc";

import { WsRpcClientGroup } from "./clientGroup.ts";

export const makeWsRpcProtocolClient = RpcClient.make(WsRpcClientGroup);
type RpcClientFactory = typeof makeWsRpcProtocolClient;
export type WsRpcProtocolClient =
  RpcClientFactory extends Effect.Effect<infer Client, any, any> ? Client : never;

// A server busy for a few seconds stops answering pings. Allow 15 seconds
// without any frame before dropping the socket.
export const PING_TIMEOUT = "15 seconds";

// A local server that exits closes its socket at once, so silence there means a busy machine.
// Dropping it only adds a full reload to the load.
export const LOCAL_PING_TIMEOUT = "60 seconds";
