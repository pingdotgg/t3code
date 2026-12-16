import * as Option from "effect/Option";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as Effect from "effect/Effect";
import * as Preview from "../../../preview/Manager.ts";
import { requireThreadMcpCapability } from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { unavailable } from "../../threadAccess.ts";
import { PreviewControlsToolkit } from "./tools.ts";
import * as PreviewAutomationBroker from "../../PreviewAutomationBroker.ts";

import * as ChromeShare from "./ChromeShare.ts";
const shareOwner = Effect.gen(function* () {
  const scope = yield* requireThreadMcpCapability("preview");
  return ChromeShare.ownerFor(scope);
});
const access = Effect.gen(function* () {
  const scope = yield* requireThreadMcpCapability("preview");
  return { scope, manager: yield* Preview.PreviewManager };
});
export const layer = McpToolAccess.toLayer(PreviewControlsToolkit, {
  t3_chrome_request: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireThreadMcpCapability("preview");
      const owner = ChromeShare.ownerFor(scope);
      const threads = yield* ThreadManagement.ThreadManagementService;
      const shell = yield* threads
        .getThreadShell(scope.thread.threadId)
        .pipe(Effect.mapError(unavailable));
      const projects = yield* Effect.serviceOption(ProjectService.ProjectService);
      const project =
        shell && Option.isSome(projects)
          ? yield* projects.value.getById(shell.projectId).pipe(Effect.mapError(unavailable))
          : Option.none();
      const label = {
        thread: (shell?.title || scope.thread.threadId).slice(0, 160),
        project: (Option.getOrUndefined(project)?.title || shell?.projectId || "T3 Code").slice(
          0,
          100,
        ),
      };
      return yield* Effect.tryPromise({
        try: () => ChromeShare.begin(owner, input.live, label),
        catch: unavailable,
      });
    }),
  ),
  t3_chrome_read: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const owner = yield* shareOwner;
      return yield* Effect.promise(() =>
        ChromeShare.read(owner, input.code, input.cancel, input.wait),
      );
    }),
  ),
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
});
