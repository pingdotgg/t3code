import type { WsRpcGroup } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { RpcClient, type RpcGroup } from "effect/rpc";
import type { RpcClientError } from "effect/rpc/RpcClientError";

import { isWsRpcTag, wsClientRpc } from "./clientGroup.ts";

type WsRpcs = RpcGroup.Rpcs<typeof WsRpcGroup>;
export type WsRpcProtocolClient = RpcClient.RpcClient<WsRpcs, RpcClientError>;

// A flattened client only looks RPCs up by tag, so the group never has to hold all of them.
const lazyGroup = { requests: { get: wsClientRpc } } as unknown as RpcGroup.RpcGroup<WsRpcs>;

/** The `RpcClient.make` client, except that each method is built when it is first read. */
export const makeWsRpcProtocolClient = Effect.map(
  RpcClient.make(lazyGroup, { flatten: true }),
  (call) =>
    new Proxy({} as Record<string, unknown>, {
      get(methods, tag) {
        if (typeof tag !== "string" || !isWsRpcTag(tag)) return undefined;
        return (methods[tag] ??= (payload: never, options?: never) => call(tag, payload, options));
      },
    }) as unknown as WsRpcProtocolClient,
);

export { PING_TIMEOUT } from "./constants.ts";
