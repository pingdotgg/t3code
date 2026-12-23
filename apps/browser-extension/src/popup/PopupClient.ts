import * as Context from "effect/Context";
import type * as RpcClient from "effect/rpc/RpcClient";
import type * as RpcClientError from "effect/rpc/RpcClientError";
import type * as RpcGroup from "effect/rpc/RpcGroup";

import type { PopupRpcs } from "../shared/PopupRpc.ts";

/** The popup's way to the service worker, which owns every paired environment and agent tab. */
export class PopupClient extends Context.Service<
  PopupClient,
  RpcClient.RpcClient<RpcGroup.Rpcs<typeof PopupRpcs>, RpcClientError.RpcClientError>
>()("@t3tools/browser-extension/popup/PopupClient") {}
