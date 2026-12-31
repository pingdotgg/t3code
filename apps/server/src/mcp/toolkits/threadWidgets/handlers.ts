import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { type ThreadWidgetError } from "@t3tools/contracts/threadWidget";
import { MCP_APP_MAX_HTML_BYTES } from "@t3tools/shared/mcpApp";
import { widgetIconDataUrl } from "@t3tools/shared/mcpAppHostApi";
import { isAbsolutePath, isNetworkPath } from "@t3tools/shared/path";
import { THREAD_WIDGET_GUIDE } from "@t3tools/shared/threadWidgetGuide";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import * as ThreadWidgets from "../../../threadWidgets.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { loadCaller } from "../../threadAccess.ts";
import { ThreadWidgetToolkit } from "./tools.ts";

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const toFailure = (error: ThreadWidgetError) => invalid(error.message);

const callingThread = McpInvocationContext.McpInvocationContext.pipe(
  Effect.flatMap((scope) => McpInvocationContext.requireThreadScope(scope, "This tool")),
  Effect.map(({ thread }) => thread.threadId),
);

// The server reads the file for the caller, so only a thread that reads files unasked may name one.
const readPage = Effect.fn("ThreadWidgetToolkit.readPage")(function* (input: {
  readonly html?: string;
  readonly path?: string;
}) {
  if (input.html !== undefined && input.path === undefined) return input.html;
  if (input.path === undefined || input.html !== undefined) {
    return yield* invalid("Pass exactly one of html or path.");
  }
  const { limits } = yield* loadCaller();
  if (limits.runtimeMode !== "full-access") {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Pass html instead of path: only full-access threads may pass a path.",
    });
  }
  const { path } = input;
  if (!isAbsolutePath(path) || isNetworkPath(path)) {
    return yield* invalid("path must be the absolute path of a file on this machine.");
  }
  const fileSystem = yield* FileSystem.FileSystem;
  const unreadable = () => invalid(`Could not read ${path}.`);
  const info = yield* fileSystem.stat(path).pipe(Effect.mapError(unreadable));
  if (info.type !== "File" || info.size > MCP_APP_MAX_HTML_BYTES) {
    return yield* invalid(`${path} must be a file of up to 5 MB.`);
  }
  return yield* fileSystem.readFileString(path).pipe(Effect.mapError(unreadable));
});

export const layer = McpToolAccess.toLayer(ThreadWidgetToolkit, {
  thread_widget_guide: McpToolAccess.reads(() => Effect.succeed({ guide: THREAD_WIDGET_GUIDE })),
  thread_widget_publish: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const threadId = yield* callingThread;
      const widgets = yield* ThreadWidgets.ThreadWidgetService;
      const html = yield* readPage(input);
      const icon = input.icon === undefined ? undefined : widgetIconDataUrl(input.icon);
      if (input.icon !== undefined && icon === undefined) {
        return yield* invalid("icon must be an <svg> or an image data URL up to 32 KB.");
      }
      const widget = yield* widgets
        .publish({ ...input, threadId, html, icon })
        .pipe(Effect.mapError(toFailure));
      return {
        id: widget.id,
        message: widget.created
          ? "Added. Its icon is at the top of this thread; one click opens it beside the chat."
          : "Updated. The open widget already shows the new version.",
      };
    }),
  ),
  thread_widget_read: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const widgets = yield* ThreadWidgets.ThreadWidgetService;
      const found = yield* widgets.forAgent(yield* callingThread).pipe(Effect.mapError(toFailure));
      return {
        widgets: found.map(({ id, name, path, data }) => ({
          id,
          name,
          ...(path === undefined ? {} : { path }),
          data,
        })),
      };
    }),
  ),
  thread_widget_write: McpToolAccess.actsAsCaller(({ id, patch, notify }) =>
    Effect.gen(function* () {
      const widgets = yield* ThreadWidgets.ThreadWidgetService;
      const threadId = yield* callingThread;
      const own = yield* widgets.forAgent(threadId).pipe(Effect.mapError(toFailure));
      if (!own.some((widget) => widget.id === id)) {
        return yield* invalid("This thread has no widget with that id. Call thread_widget_read.");
      }
      const now = DateTime.formatIso(yield* DateTime.now);
      const notification =
        notify === null
          ? undefined
          : {
              ...notify,
              id: `agent:${now}`,
              tone: "success" as const,
              at: now,
              read: false,
            };
      yield* widgets
        .change(
          id,
          { type: "data", patch },
          ...(notification === undefined ? [] : [{ type: "notify" as const, notification }]),
        )
        .pipe(Effect.mapError(toFailure));
      return { id, message: "Saved. The user sees it in the widget." };
    }),
  ),
});
