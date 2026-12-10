import {
  BotNotImplementedError,
  REFRESH_BOTS_MCP_TOOL,
  type RefreshBotsRequest,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as McpToolAccess from "../../McpToolAccess.ts";
import { BotsToolkit } from "./tools.ts";

const unavailable = (_request: RefreshBotsRequest) => Effect.fail(BotNotImplementedError.stub);

export const layer = McpToolAccess.toLayer(BotsToolkit, {
  [REFRESH_BOTS_MCP_TOOL]: McpToolAccess.either(
    ({ action }) => action === "list" || action === "listActivity" || action === "listInbox",
    McpToolAccess.reads(unavailable),
    McpToolAccess.writesOwnerWork("operate Refresh Bots", unavailable),
  ),
});

// DD-780 create and enable.
// DD-781 emit.
// DD-782 list, runStart, runFinish and trigger.

// DD-783 open conversations through BotConversations; conversation RPC reserved in DD-779.
// DD-784 extends trigger waiting and Schedule recovery through BotRunService.
// DD-785 guards existing thread tools; no extra refresh_bots action.

// DD-786 listActivity and probe.
// DD-787 listInbox.
// DD-788 plugin callers use ctx.bus and ctx.bots.
