import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Preview from "../../../preview/Manager.ts";
import { requireThreadMcpCapability } from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { unavailable } from "../../threadAccess.ts";
import { PreviewControlsToolkit } from "./tools.ts";
import * as PreviewAutomationBroker from "../../PreviewAutomationBroker.ts";

const access = Effect.gen(function* () {
  const scope = yield* requireThreadMcpCapability("preview");
  return { scope, manager: yield* Preview.PreviewManager };
});
export const layer = McpToolAccess.toLayer(PreviewControlsToolkit, {
  t3_preview_list: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const { scope, manager } = yield* access;
      const result = yield* manager.list({ threadId: scope.thread.threadId });
      const start = input.cursor ?? 0;
      const end = start + (input.limit ?? 20);
      return {
        ...result,
        sessions: result.sessions.slice(start, end),
        nextCursor: end < result.sessions.length ? end : null,
      };
    }),
  ),
  t3_preview_close: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { scope, manager } = yield* access;
      const brokerOption = yield* Effect.serviceOption(
        PreviewAutomationBroker.PreviewAutomationBroker,
      );
      if (Option.isSome(brokerOption)) {
        const control = yield* brokerOption.value.getControlState({
          environmentId: scope.environmentId,
          threadId: scope.thread.threadId,
        });
        if (control.holder === "human" || control.requiresFreshSnapshot) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              control.holder === "human"
                ? "A human controls this browser tab. Wait until control is returned before closing."
                : "Take a fresh browser snapshot or screenshot after human handoff before closing this tab.",
          });
        }
      }
      const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
      if (
        sessions.some((session) => session.tabId === input.tabId && session.runtime === "server")
      ) {
        const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
        yield* broker.invoke({ scope, operation: "close", input: {}, tabId: input.tabId });
        return {};
      }
      yield* manager
        .close({ threadId: scope.thread.threadId, tabId: input.tabId })
        .pipe(Effect.mapError(unavailable));
      return {};
    }),
  ),
  t3_preview_control_get: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const { scope } = yield* access;
      const brokerOption = yield* Effect.serviceOption(
        PreviewAutomationBroker.PreviewAutomationBroker,
      );
      if (Option.isNone(brokerOption)) {
        return {
          holder: "agent" as const,
          takenAt: null,
          releasedAt: null,
          humanNote: null,
          requiresFreshSnapshot: false,
        };
      }
      return yield* brokerOption.value.getControlState({
        environmentId: scope.environmentId,
        threadId: scope.thread.threadId,
      });
    }),
  ),
});
