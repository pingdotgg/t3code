import * as Schema from "effect/Schema";

import { McpServerName } from "./agentTools.ts";
import { ThreadId, TrimmedNonEmptyString, TurnItemId } from "./baseSchemas.ts";

// The producing tool call restricts each app to its source server.
const McpAppThreadTarget = {
  threadId: ThreadId,
  itemId: TurnItemId,
};

const ToolArguments = Schema.Record(Schema.String, Schema.Unknown);

/** A page-bearing tool on the environment's pages server, such as `fastigheter.open`. */
const McpAppPageTarget = { pageTool: TrimmedNonEmptyString };

/** Either target: an app item in a thread, or a page outside threads. */
export type McpAppTarget =
  | { readonly threadId: ThreadId; readonly itemId: TurnItemId }
  | { readonly pageTool: string };

export const isMcpAppPageTarget = <T extends McpAppTarget>(
  target: T,
): target is Extract<T, { readonly pageTool: string }> => "pageTool" in target;

export const McpAppCallToolInput = Schema.Union([
  Schema.Struct({ ...McpAppThreadTarget, name: TrimmedNonEmptyString, arguments: ToolArguments }),
  Schema.Struct({ ...McpAppPageTarget, name: TrimmedNonEmptyString, arguments: ToolArguments }),
]);
export type McpAppCallToolInput = typeof McpAppCallToolInput.Type;

export const McpAppCallToolResult = Schema.Struct({
  content: Schema.Array(Schema.Unknown),
  structuredContent: Schema.optional(Schema.Unknown),
  isError: Schema.optional(Schema.Boolean),
  _meta: Schema.optional(Schema.Unknown),
});
export type McpAppCallToolResult = typeof McpAppCallToolResult.Type;

export const McpAppToolInfoInput = Schema.Union([
  Schema.Struct({ ...McpAppThreadTarget, name: TrimmedNonEmptyString }),
  Schema.Struct({ ...McpAppPageTarget, name: TrimmedNonEmptyString }),
]);
export type McpAppToolInfoInput = typeof McpAppToolInfoInput.Type;

export const McpAppToolInfo = Schema.Struct({
  callable: Schema.Boolean,
  readOnly: Schema.Boolean,
  title: Schema.optional(Schema.String),
  tool: Schema.optional(Schema.Unknown),
});
export type McpAppToolInfo = typeof McpAppToolInfo.Type;

export const McpAppReadResourceInput = Schema.Union([
  Schema.Struct({ ...McpAppThreadTarget, uri: TrimmedNonEmptyString }),
  Schema.Struct({ ...McpAppPageTarget, uri: TrimmedNonEmptyString }),
]);
export type McpAppReadResourceInput = typeof McpAppReadResourceInput.Type;

export const McpAppReadResourceResult = Schema.Struct({
  contents: Schema.Array(Schema.Unknown),
});
export type McpAppReadResourceResult = typeof McpAppReadResourceResult.Type;

/** Replaces prior context; no content clears it. */
export const McpAppUpdateModelContextInput = Schema.Struct({
  ...McpAppThreadTarget,
  conversationThreadId: ThreadId,
  content: Schema.optional(Schema.Array(Schema.Unknown)),
  structuredContent: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});
export type McpAppUpdateModelContextInput = typeof McpAppUpdateModelContextInput.Type;

export const McpAppPage = Schema.Struct({
  pageTool: TrimmedNonEmptyString,
  title: Schema.String,
  resourceUri: TrimmedNonEmptyString,
  /** Needs no arguments, so the sidebar can open it bare. Others open only from a row or link. */
  sidebar: Schema.Boolean,
});
export type McpAppPage = typeof McpAppPage.Type;

export const McpAppPageRow = Schema.Struct({
  /** Stable across `list_items` calls. */
  id: TrimmedNonEmptyString,
  title: Schema.String,
  subtitle: Schema.optionalKey(Schema.String),
  /** Always a page tool of the same app; `list_items` names it without the app's slug. */
  pageTool: TrimmedNonEmptyString,
  arguments: ToolArguments,
});
export type McpAppPageRow = typeof McpAppPageRow.Type;

export const McpAppPagesApp = Schema.Struct({
  /** Tool-name prefix before the first "." (Executor's slug): the unit of hiding and call scoping. */
  id: TrimmedNonEmptyString,
  hidden: Schema.Boolean,
  pages: Schema.Array(McpAppPage),
  /** Empty for hidden apps. */
  rows: Schema.Array(McpAppPageRow),
});
export type McpAppPagesApp = typeof McpAppPagesApp.Type;

/** Failures are states, so a denial is a cached answer and nothing retries on its own. */
export const McpAppPagesState = Schema.Union([
  Schema.TaggedStruct("off", {}),
  Schema.TaggedStruct("ready", { server: McpServerName, apps: Schema.Array(McpAppPagesApp) }),
  Schema.TaggedStruct("denied", { server: McpServerName, detail: Schema.String }),
  Schema.TaggedStruct("unreachable", { server: McpServerName, detail: Schema.String }),
]);
export type McpAppPagesState = typeof McpAppPagesState.Type;

export const McpAppListPagesInput = Schema.Struct({});
export type McpAppListPagesInput = typeof McpAppListPagesInput.Type;

export const McpAppOpenPageInput = Schema.Struct({
  ...McpAppPageTarget,
  arguments: ToolArguments,
});
export type McpAppOpenPageInput = typeof McpAppOpenPageInput.Type;

export const McpAppPageOpened = Schema.Struct({
  /** A `McpAppReference`, read with `readMcpAppReference` as thread items are. */
  document: Schema.Unknown,
  toolCall: Schema.Struct({ arguments: ToolArguments, result: Schema.Unknown }),
});
export type McpAppPageOpened = typeof McpAppPageOpened.Type;

export const McpAppRequestErrorReason = Schema.Literals([
  "not-an-app",
  "provider-unsupported",
  "session-stopped",
  "tool-not-callable",
  "unsupported-content",
  "request-failed",
  "pages-off",
  "not-a-page",
  "app-hidden",
  "unauthorized",
]);
export type McpAppRequestErrorReason = typeof McpAppRequestErrorReason.Type;

export class McpAppRequestError extends Schema.TaggedError<McpAppRequestError>()(
  "McpAppRequestError",
  {
    threadId: Schema.optional(ThreadId),
    reason: McpAppRequestErrorReason,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "not-an-app":
        return "This tool call has no MCP app.";
      case "provider-unsupported":
        return "This thread's provider cannot run MCP app requests.";
      case "session-stopped":
        return "The app's thread is not running. Send a message in the thread that created it to use the app again.";
      case "tool-not-callable":
        return "This app cannot call that tool.";
      case "unsupported-content":
        return "Only text and structured content are supported.";
      case "request-failed":
        return "The app's MCP server request failed.";
      case "pages-off":
        return "App pages are off on this environment.";
      case "not-a-page":
        return "That is not an app page on this environment.";
      case "app-hidden":
        return "This app is hidden on this environment.";
      case "unauthorized":
        return "The app server refused this environment's credentials.";
    }
  }
}
