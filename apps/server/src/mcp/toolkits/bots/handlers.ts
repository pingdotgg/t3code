import {
  BotNotImplementedError,
  OrchestratorMcpFailure,
  REFRESH_BOTS_MCP_TOOL,
  type RefreshBotsRequest,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as TopicBusLive from "../../../bots/bus/TopicBus.ts";
import * as BotServices from "../../../bots/contract/services.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { BotsToolkit } from "./tools.ts";

const unavailable = (_request: RefreshBotsRequest) => Effect.fail(BotNotImplementedError.stub);

const jsonResult = Schema.decodeUnknownEffect(Schema.Json);

const dispatchWrite = Effect.fn("mcp.refreshBots.dispatchWrite")(function* (
  request: RefreshBotsRequest,
) {
  if (request.action !== "emit") return yield* unavailable(request);

  const scope = yield* McpInvocationContext.McpInvocationContext;
  const bus = yield* BotServices.TopicBus;
  const source = yield* TopicBusLive.resolveEmitSource({
    ...request,
    ...(scope.thread === undefined ? {} : { callerThreadId: scope.thread.threadId }),
  }).pipe(
    Effect.catchTags({
      BotRunNotFoundError: () =>
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "The Bot Run was not found.",
        }),
    }),
  );
  const receipt = yield* bus.emit(source, request).pipe(
    Effect.catchTags({
      TopicNotAllowedError: () =>
        new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "This source cannot emit to the topic.",
        }),
      PayloadInvalidError: (error) =>
        new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
      BotRunEndedError: (error) =>
        new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
    }),
  );
  return { result: yield* jsonResult(receipt).pipe(Effect.orDie) };
});

export const layer = McpToolAccess.toLayer(
  BotsToolkit,
  Effect.gen(function* () {
    const services = yield* Layer.build(BotServices.topicBusLayer);
    return {
      [REFRESH_BOTS_MCP_TOOL]: McpToolAccess.either(
        ({ action }) => action === "list" || action === "listActivity" || action === "listInbox",
        McpToolAccess.reads(unavailable),
        McpToolAccess.either(
          ({ action }) => action === "emit",
          McpToolAccess.writes((request) => Effect.provide(dispatchWrite(request), services)),
          McpToolAccess.writesOwnerWork("operate Refresh Bots", unavailable),
        ),
      ),
    };
  }),
);

// DD-780 create and enable.
// DD-782 list, runStart, runFinish and trigger.

// DD-783 open conversations through BotConversations; conversation RPC reserved in DD-779.
// DD-784 extends trigger waiting and Schedule recovery through BotRunService.
// DD-785 guards existing thread tools; no extra refresh_bots action.

// DD-786 listActivity and probe.
// DD-787 listInbox.
// DD-788 plugin callers use ctx.bus and ctx.bots.
