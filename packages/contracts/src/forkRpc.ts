/** Fork RPCs, merged into `WsRpcGroup` with a single `.merge(ForkRpcGroup)`. */
import * as RpcGroup from "effect/rpc/RpcGroup";

import { LocalDomainsRpcGroup } from "./localDomainsRpc.ts";
import {
  BoardArchiveRpc,
  BoardDeleteRpc,
  BoardHandoffRpc,
  BoardListRpc,
  BoardRestoreRpc,
  BoardSubscribeRpc,
  BoardUpsertRpc,
  MegathreadUsageRpc,
  ProjectActivityListRpc,
} from "./projectBoardRpc.ts";
import { WorkModeRpcGroup } from "./workModeRpc.ts";

export const ForkRpcGroup = RpcGroup.make(
  BoardListRpc,
  BoardSubscribeRpc,
  BoardUpsertRpc,
  BoardHandoffRpc,
  BoardArchiveRpc,
  BoardRestoreRpc,
  BoardDeleteRpc,
  ProjectActivityListRpc,
  MegathreadUsageRpc,
)
  .merge(LocalDomainsRpcGroup)
  .merge(WorkModeRpcGroup);
