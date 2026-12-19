import { OrchestratorMcpFailure, PanelWidget, PanelWidgetId } from "@t3tools/contracts";
import { HTML_RENDER_TOOL_NAME, PANEL_WIDGET_DATA_METHOD } from "@t3tools/shared/htmlRender";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PanelWidgets from "../../../panelWidgets.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    PanelWidgets.PanelWidgetService,
  ],
};

const PanelWidgetSetTool = Tool.make("t3_panel_widget_set", {
  ...shared,
  description: `Create or update a widget that stays in T3 Code's right panel, beside every thread of this project, only when the user asks. The same \`id\` replaces that widget. Write \`html\` as for \`${HTML_RENDER_TOOL_NAME}\`: self-contained, with its theme variables. With \`refresh\`, T3 watches a JSON file in the project's folder (not a worktree) and posts each new version to the page without a turn: \`addEventListener("message", ({ data }) => { if (data?.method === "${PANEL_WIDGET_DATA_METHOD}") show(data.params.data) })\`. Any script may write the file. Live full-access or default caller thread only.`,
  parameters: Schema.Struct({
    ...Struct.omit(PanelWidget.fields, ["updatedAt"]),
  }),
  success: Schema.Struct({
    id: PanelWidgetId,
    refresh: PanelWidget.fields.refresh,
    waiting: Schema.optionalKey(Schema.String),
    placement: Schema.String,
  }),
})
  .annotate(Tool.Title, "Set panel widget")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const PanelWidgetListTool = Tool.make("t3_panel_widget_list", {
  ...shared,
  description: "List this project's right panel widgets with their HTML and refresh files.",
  success: Schema.Struct({ widgets: Schema.Array(PanelWidget) }),
})
  .annotate(Tool.Title, "List panel widgets")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const PanelWidgetDeleteTool = Tool.make("t3_panel_widget_delete", {
  ...shared,
  description: "Delete one of this project's right panel widgets, only when the user asks.",
  parameters: Schema.Struct({ id: PanelWidgetId }),
  success: Schema.Struct({ id: PanelWidgetId }),
})
  .annotate(Tool.Title, "Delete panel widget")
  .annotate(Tool.Destructive, true);

export const PanelWidgetToolkit = Toolkit.make(
  PanelWidgetSetTool,
  PanelWidgetListTool,
  PanelWidgetDeleteTool,
);
