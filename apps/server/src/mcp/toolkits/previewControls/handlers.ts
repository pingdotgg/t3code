import * as Effect from "effect/Effect";
import { botBrowserProfile } from "../../../preview/ServerBrowser.ts";
import * as Preview from "../../../preview/Manager.ts";
import { requireThreadMcpCapability } from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { unavailable } from "../../threadAccess.ts";
import { PreviewControlsToolkit } from "./tools.ts";
import * as PreviewAutomationBroker from "../../PreviewAutomationBroker.ts";

export const layer = McpToolAccess.toLayer(
  PreviewControlsToolkit,
  Effect.gen(function* () {
    const checkAccess = yield* PreviewAutomationBroker.makePreviewAccess();
    const access = Effect.gen(function* () {
      const scope = yield* requireThreadMcpCapability("preview");
      const bot = yield* checkAccess(scope);
      const manager = yield* Preview.PreviewManager;
      const result = yield* manager.list({ threadId: scope.thread.threadId });
      const profileId = bot && botBrowserProfile(bot).id;
      const sessions = !profileId
        ? result.sessions
        : result.sessions.filter(
            (session) => session.runtime === "server" && session.profileId === profileId,
          );
      return { scope, manager, bot, result, sessions };
    });
    return {
      t3_preview_list: McpToolAccess.readsAsCaller((input) =>
        Effect.gen(function* () {
          const { result, sessions } = yield* access;
          const start = input.cursor ?? 0;
          const end = start + (input.limit ?? 20);
          return {
            ...result,
            sessions: sessions.slice(start, end),
            nextCursor: end < sessions.length ? end : null,
          };
        }),
      ),
      t3_preview_close: McpToolAccess.actsAsCaller((input) =>
        Effect.gen(function* () {
          const { scope, manager, sessions, bot } = yield* access;
          if (
            sessions.some(
              (session) => session.tabId === input.tabId && session.runtime === "server",
            )
          ) {
            const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
            yield* broker.invoke({ scope, operation: "close", input: {}, tabId: input.tabId });
            return {};
          }
          if (bot) return yield* PreviewAutomationBroker.previewDenied(scope);
          yield* manager
            .close({ threadId: scope.thread.threadId, tabId: input.tabId })
            .pipe(Effect.mapError(unavailable));
          return {};
        }),
      ),
    };
  }),
);
