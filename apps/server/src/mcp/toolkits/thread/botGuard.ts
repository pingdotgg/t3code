import {
  OrchestratorMcpFailure,
  type BotThreadNotLinkedError,
  type BotThreadRunningError,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { BotThreadGuard } from "../../../bots/contract/services.ts";

export const botThreadCaller = Effect.fn("mcp.botThreadCaller")(function* (
  threadId: ThreadId | undefined,
) {
  if (threadId === undefined) return null;
  const guard = yield* Effect.serviceOption(BotThreadGuard);
  if (Option.isNone(guard)) return null;
  const botId = yield* guard.value.actingBot(threadId);
  return botId === null ? null : { guard: guard.value, botId };
});

export const botThreadFailure = (error: BotThreadNotLinkedError | BotThreadRunningError) =>
  new OrchestratorMcpFailure({
    code: error._tag === "BotThreadNotLinkedError" ? "capability_denied" : "invalid_request",
    message: `${error._tag}: ${error.message}`,
  });
