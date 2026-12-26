import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as CuePanels from "../../../cuePanels.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    CuePanels.CuePanelsService,
  ],
};

const PanelSummarySchema = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  description: Schema.optionalKey(Schema.String),
  icon: Schema.optionalKey(Schema.String),
  updatedAt: Schema.String,
  error: Schema.optionalKey(Schema.String),
});

const CuePanelListTool = Tool.make("cue_panel_list", {
  ...shared,
  description:
    "List Cue's custom right-sidebar panels in ~/.cue/panels and return the panel guide (AGENTS.md) and window.cue bridge TypeScript definitions. Call before `cue_panel_write`.",
  parameters: Schema.Struct({
    includeGuide: Schema.optionalKey(
      Schema.Boolean.annotate({
        description: "Include AGENTS.md and cue-panel.d.ts (default true).",
      }),
    ),
  }),
  success: Schema.Struct({
    panelsDir: Schema.String,
    revision: Schema.Number,
    panels: Schema.Array(PanelSummarySchema),
    guide: Schema.optionalKey(Schema.String),
    types: Schema.optionalKey(Schema.String),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const CuePanelWriteTool = Tool.make("cue_panel_write", {
  ...shared,
  description:
    "Create or update a hot-reloading custom right-sidebar panel in ~/.cue/panels/<id>/. Only call when the user asks for a custom Cue panel.",
  parameters: Schema.Struct({
    id: Schema.String.annotate({
      description: "Lowercase panel slug (/^[a-z0-9][a-z0-9-]{0,47}$/).",
    }),
    title: Schema.String.annotate({ description: "Tab title shown in Cue's right panel." }),
    description: Schema.optionalKey(Schema.String),
    html: Schema.String.annotate({
      description:
        "Self-contained index.html rendered in Cue's sandboxed panel iframe with window.cue bridge.",
    }),
  }),
  success: PanelSummarySchema,
}).annotate(Tool.Destructive, true);

const CuePanelDeleteTool = Tool.make("cue_panel_delete", {
  ...shared,
  description: "Delete a custom right-sidebar panel from ~/.cue/panels/<id>/.",
  parameters: Schema.Struct({
    id: Schema.String,
  }),
  success: Schema.Struct({
    id: Schema.String,
    deleted: Schema.Boolean,
  }),
}).annotate(Tool.Destructive, true);

export const CuePanelsToolkit = Toolkit.make(
  CuePanelListTool,
  CuePanelWriteTool,
  CuePanelDeleteTool,
);
