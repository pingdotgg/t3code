import * as Schema from "effect/Schema";

import { McpServerName } from "./agentTools.ts";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { McpAppCallToolResult } from "./mcpApps.ts";

const ToolArguments = Schema.Record(Schema.String, Schema.Unknown);
const McpAppPageTarget = { pageTool: TrimmedNonEmptyString };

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
  toolCall: Schema.Struct({ arguments: ToolArguments, result: McpAppCallToolResult }),
});
export type McpAppPageOpened = typeof McpAppPageOpened.Type;

export const McpAppSubscribePagesChangedInput = Schema.Struct({});
export type McpAppSubscribePagesChangedInput = typeof McpAppSubscribePagesChangedInput.Type;

export const McpAppPagesChangedEvent = Schema.Struct({
  /** When set, only this app's pages/rows need refreshing; omitted means all apps. */
  app: Schema.optionalKey(TrimmedNonEmptyString),
});
export type McpAppPagesChangedEvent = typeof McpAppPagesChangedEvent.Type;
