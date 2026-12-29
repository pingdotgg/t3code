import {
  type ORCHESTRATION_V2_WS_METHODS,
  type ServerConfigStreamEvent,
  type WsSubscribeServerConfigRpc,
  WS_METHODS,
  WsRpcGroup,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";
import { type Rpc, RpcClient, type RpcClientError } from "effect/rpc";

export const makeWsRpcProtocolClient = RpcClient.make(WsRpcGroup);
type RpcClientFactory = typeof makeWsRpcProtocolClient;
type WsRpcGroupClient =
  RpcClientFactory extends Effect.Effect<infer Client, any, any> ? Client : never;
type ThreadTag = typeof ORCHESTRATION_V2_WS_METHODS.subscribeThread;
type ConfigTag = typeof WS_METHODS.subscribeServerConfig;

/** The group's client, whose config subscription yields whole snapshots; the session restores them. */
export type WsRpcProtocolClient = Omit<WsRpcGroupClient, ConfigTag | ThreadTag> & {
  readonly [Tag in ThreadTag]: (
    input: Parameters<WsRpcGroupClient[Tag]>[0],
  ) => Extract<ReturnType<WsRpcGroupClient[Tag]>, Stream.Stream<unknown, unknown>>;
} & {
  readonly [Tag in ConfigTag]: (
    input: Omit<Parameters<WsRpcGroupClient[ConfigTag]>[0], "heldSections">,
  ) => Stream.Stream<
    ServerConfigStreamEvent,
    Rpc.ErrorExit<typeof WsSubscribeServerConfigRpc> | RpcClientError.RpcClientError
  >;
};

// A server busy for a few seconds stops answering pings. Allow 15 seconds
// without any frame before dropping the socket.
export const PING_TIMEOUT = "15 seconds";
