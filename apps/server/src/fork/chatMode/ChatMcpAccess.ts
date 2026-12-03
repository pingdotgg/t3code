import { CHAT_REPLY_EDIT_TOOL_NAME, CHAT_REPLY_TOOL_NAME, isChatThread } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";

export const CHAT_REPLY_DIRECT_TOOLS = [CHAT_REPLY_TOOL_NAME, CHAT_REPLY_EDIT_TOOL_NAME] as const;

/** `McpSchema.EnabledWhen` for Classic thread tools hidden from outside clients and Chat threads. */
export const classicThreadsOnly = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope =
    fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
  return scope === undefined || (scope.thread !== undefined && scope.chatThread !== true);
};

/** `McpSchema.EnabledWhen` for native Chat thread tools hidden from outside clients and Classic threads. */
export const chatThreadsOnly = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope =
    fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
  return scope?.thread !== undefined && scope.chatThread === true;
};

export const CHAT_THREAD_ONLY_GUARDS = [classicThreadsOnly, chatThreadsOnly] as const;

export const resolveChatThreadForMcpAuth = (
  projections: Option.Option<ProjectionStore.ProjectionStoreV2["Service"]>,
  scope: Pick<McpInvocationContext.McpInvocationScope, "thread" | "chatThread">,
): Effect.Effect<boolean | undefined> => {
  if (scope.thread === undefined) return Effect.undefined;
  if (Option.isNone(projections)) return Effect.succeed(scope.chatThread);
  return projections.value.getThreadShell(scope.thread.threadId).pipe(
    Effect.map((shell) => (shell === null ? scope.chatThread : isChatThread(shell))),
    Effect.orElseSucceed(() => scope.chatThread),
  );
};
