import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  ThreadWidget,
  ThreadWidgetData,
  ThreadWidgetId,
  ThreadWidgetNotification,
} from "@t3tools/contracts/threadWidget";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadWidgets from "../../../threadWidgets.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ThreadWidgets.ThreadWidgetService,
    FileSystem.FileSystem,
  ],
};

const GuideTool = Tool.make("thread_widget_guide", {
  ...shared,
  description:
    "How to build a widget: a small app the user keeps on this thread and opens beside the chat, such as a tracker, board, timer or dashboard. Call it once before you write one.",
  success: Schema.Struct({ guide: Schema.String }),
})
  .annotate(Tool.Title, "Read the widget guide")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const PublishTool = Tool.make("thread_widget_publish", {
  ...shared,
  description:
    "Add a widget to this thread from an HTML file, or update it: publishing the same name again replaces its page and keeps its data. Its icon appears at the top of the thread. Read thread_widget_guide first.",
  parameters: Schema.Struct({
    // The trimmed name alone would leave its length limit out of the schema the agent reads.
    name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(40)).pipe(
      Schema.decodeTo(ThreadWidget.fields.name),
    ),
    path: Schema.optionalKey(
      Schema.String.annotate({ description: "Absolute path to the HTML file." }),
    ),
    html: Schema.optionalKey(
      Schema.String.annotate({ description: "The page itself, instead of path." }),
    ),
    icon: Schema.optionalKey(
      Schema.String.annotate({
        description:
          "An <svg viewBox='0 0 16 16'> with a filled rounded square and a simple white or dark glyph.",
      }),
    ),
    data: Schema.optionalKey(
      ThreadWidgetData.annotate({ description: "Starting data. Ignored when updating." }),
    ),
    id: Schema.optionalKey(
      ThreadWidgetId.annotate({
        description: "To rename a widget, or when linked ones share a name: its id.",
      }),
    ),
  }),
  success: Schema.Struct({ id: ThreadWidgetId, message: Schema.String }),
})
  .annotate(Tool.Title, "Publish widget")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const ReadTool = Tool.make("thread_widget_read", {
  ...shared,
  description:
    'Read the widgets this thread can use, with their current data. Messages that end with "(Sent from the … mini)" are about that widget\'s data: read it before you act.',
  success: Schema.Struct({
    widgets: Schema.Array(
      Schema.Struct({
        id: ThreadWidgetId,
        name: Schema.String,
        path: Schema.optionalKey(Schema.String),
        data: ThreadWidgetData,
      }),
    ),
  }),
})
  .annotate(Tool.Title, "Read widget")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const WriteTool = Tool.make("thread_widget_write", {
  ...shared,
  description:
    "Change a widget's data. The user sees it at once in the open widget. Follow the shape the data already has.",
  parameters: Schema.Struct({
    id: ThreadWidgetId,
    patch: ThreadWidgetData.annotate({
      description: "JSON merge patch: send only what changes; null deletes a key.",
    }),
    // Required, so the agent decides each time: left optional, it was usually skipped.
    notify: Schema.NullOr(
      Schema.Struct({
        title: ThreadWidgetNotification.fields.title,
        body: ThreadWidgetNotification.fields.body,
        data: ThreadWidgetNotification.fields.data,
      }),
    ).annotate({
      description:
        "Marks the widget's icon and tells the user. Set it when this write finishes something they asked for or something needs them: they may have closed the widget by now. Title: what is ready or needed, up to 6 words. null for a step in the middle of the work.",
    }),
  }),
  success: Schema.Struct({ id: ThreadWidgetId, message: Schema.String }),
})
  .annotate(Tool.Title, "Update widget data")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const ThreadWidgetToolkit = Toolkit.make(GuideTool, PublishTool, ReadTool, WriteTool);
