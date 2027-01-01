import * as Schema from "effect/Schema";

import { IsoDateTime, ThreadId, TrimmedNonEmptyString, TurnItemId } from "./baseSchemas.ts";

export const ThreadWidgetId = TrimmedNonEmptyString.pipe(Schema.brand("ThreadWidgetId"));
export type ThreadWidgetId = typeof ThreadWidgetId.Type;

export const ThreadWidgetNotification = Schema.Struct({
  /** A later notification with the same id replaces this one. */
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(100)),
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  body: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(300))),
  tone: Schema.Literals(["info", "success", "warning", "error"]),
  /** Given back to the app when the user opens the notification. */
  data: Schema.optionalKey(Schema.Json),
  at: IsoDateTime,
  read: Schema.Boolean,
});
export type ThreadWidgetNotification = typeof ThreadWidgetNotification.Type;

export const ThreadWidgetData = Schema.Record(Schema.String, Schema.Json);
export type ThreadWidgetData = typeof ThreadWidgetData.Type;

/** An app kept on a thread's header. Its agents and its page share `data`. */
export const ThreadWidget = Schema.Struct({
  id: ThreadWidgetId,
  threadId: ThreadId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(40)),
  /** An `McpAppReference`, checked by the client that draws it. */
  app: Schema.Json,
  /** The tool call that opened the app, when an MCP server made it. */
  source: Schema.optionalKey(
    Schema.Struct({ threadId: ThreadId, itemId: TurnItemId, revision: Schema.String }),
  ),
  /** An image data URL. */
  icon: Schema.optionalKey(Schema.String),
  badge: Schema.optionalKey(Schema.Int),
  peekHeight: Schema.optionalKey(Schema.Int),
  /** The thread its messages go to. Absent: the thread it is pinned to. */
  linkedThreadId: Schema.optionalKey(ThreadId),
  notifications: Schema.Array(ThreadWidgetNotification),
  data: ThreadWidgetData,
  /** Goes up with every change. */
  version: Schema.Int,
});
export type ThreadWidget = typeof ThreadWidget.Type;

export const ThreadWidgetsInput = Schema.Struct({ threadId: ThreadId });
export type ThreadWidgetsInput = typeof ThreadWidgetsInput.Type;
/** All of the thread's widgets first, then only those that change. */
export const ThreadWidgetsEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("all"), widgets: Schema.Array(ThreadWidget) }),
  Schema.Struct({
    type: Schema.Literal("changed"),
    widgets: Schema.Array(ThreadWidget),
    removed: Schema.Array(ThreadWidgetId),
  }),
]);
export type ThreadWidgetsEvent = typeof ThreadWidgetsEvent.Type;

export const ThreadWidgetPinInput = Schema.Struct({
  threadId: ThreadId,
  name: ThreadWidget.fields.name,
  app: Schema.Json,
  source: Schema.Struct({ threadId: ThreadId, itemId: TurnItemId, revision: Schema.String }),
});
export type ThreadWidgetPinInput = typeof ThreadWidgetPinInput.Type;

/** `null` clears a field. */
export const ThreadWidgetChange = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("set"),
    name: Schema.optionalKey(ThreadWidget.fields.name),
    icon: Schema.optionalKey(Schema.NullOr(Schema.String)),
    badge: Schema.optionalKey(Schema.NullOr(Schema.Int)),
    peekHeight: Schema.optionalKey(Schema.NullOr(Schema.Int)),
    linkedThreadId: Schema.optionalKey(Schema.NullOr(ThreadId)),
  }),
  /** A JSON merge patch (RFC 7396): objects merge, `null` removes a key. */
  Schema.Struct({ type: Schema.Literal("data"), patch: ThreadWidgetData }),
  Schema.Struct({ type: Schema.Literal("notify"), notification: ThreadWidgetNotification }),
  /** Without an id, all of them. */
  Schema.Struct({ type: Schema.Literal("dismiss"), id: Schema.optionalKey(Schema.String) }),
  Schema.Struct({ type: Schema.Literal("read") }),
  Schema.Struct({ type: Schema.Literal("remove") }),
]);
export type ThreadWidgetChange = typeof ThreadWidgetChange.Type;

export const ThreadWidgetChangeInput = Schema.Struct({
  id: ThreadWidgetId,
  change: ThreadWidgetChange,
});
export type ThreadWidgetChangeInput = typeof ThreadWidgetChangeInput.Type;
export const ThreadWidgetChangeResult = Schema.Struct({ id: ThreadWidgetId, version: Schema.Int });
export type ThreadWidgetChangeResult = typeof ThreadWidgetChangeResult.Type;

export class ThreadWidgetError extends Schema.TaggedError<ThreadWidgetError>()(
  "ThreadWidgetError",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}
