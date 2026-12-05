import { OrchestratorMcpFailure } from "@t3tools/contracts";
import { A2UI_MAX_MESSAGES, A2UI_RENDER_TOOL_NAME } from "@t3tools/shared/a2ui/protocol";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as A2uiSurfaces from "../../../a2ui/A2uiSurfaces.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

export const UI_RENDER_DEFAULT_WAIT_SECONDS = 600;
// T3's MCP tool timeout on Claude and Codex is 65 minutes.
export const UI_RENDER_MAX_WAIT_SECONDS = 3_000;

const SurfaceReference = Schema.Struct({
  surfaceKey: Schema.String,
  surfaceId: Schema.String,
  generation: Schema.Int,
  created: Schema.Boolean,
});

// This affects only the caller's thread, not its workspace, so read-only sandboxes and plan mode may use it.
const UiRenderTool = Tool.make(A2UI_RENDER_TOOL_NAME, {
  description: `Show an interactive form or card inline in this thread and get the user's answer back as data (A2UI v1.0, basic catalog). Use it to collect choices, settings, approvals or details you would otherwise ask for in prose and parse. For a static chart or diagram use html_render; for a plain answer write prose.
messages: A2UI envelopes, each {"version":"1.0", one of createSurface | updateComponents | updateDataModel | deleteSurface}. createSurface {surfaceId, components, dataModel} shows a new surface. components is a flat list; ids use letters, digits and _; exactly one has id "root"; containers name children by id (children: [ids], or {"componentId","path"} to repeat over a data array). Bind with {"@path":"/json/pointer"} (relative inside a repeat) and compute with {"@call":fn,"args":{...}}. Components: Text (Markdown), Image, Icon, Video, AudioPlayer, Row, Column, List, Card, Tabs, Divider, Modal, Button, CheckBox, TextField, DateTimeInput, ChoicePicker (value is a string array), Slider. Inputs write their bound path. Button {"child": text id, "action":{"event":{"name","context":{key:{"@path":...}}}}} sends you name and resolved context. "@checks":[{"condition":{"@call":"required","args":{"value":{"@path":...}}},"message"}] on inputs and buttons blocks submit until valid. Functions: required, regex, length, numeric, email, formatString ("Hi \${/name}"), formatNumber, formatCurrency, formatDate, pluralize, and, or, not, openUrl (button actions only).
The first action locks the surface. With wait: true this call returns that action; otherwise, or after waitSeconds, it arrives as the user's next message. updateComponents or updateDataModel for a shown surfaceId changes it in place and reopens it; ask a new question with a new surfaceId so it shows at the end of the thread. Invalid messages return errors with JSON Pointer paths: fix them and call again. Do not describe the surface in your reply.`,
  parameters: Schema.Struct({
    messages: Schema.Array(Schema.Unknown)
      .check(Schema.isMinLength(1), Schema.isMaxLength(A2UI_MAX_MESSAGES))
      .annotate({ description: "A2UI v1.0 agent-to-renderer messages, applied in order." }),
    wait: Schema.optional(
      Schema.Boolean.annotate({
        description: "Block until the user acts, and return the action. Default false.",
      }),
    ),
    waitSeconds: Schema.optional(
      Schema.Int.annotate({
        description: `How long wait blocks, 10 to ${UI_RENDER_MAX_WAIT_SECONDS}. Default ${UI_RENDER_DEFAULT_WAIT_SECONDS}.`,
      }),
    ),
  }),
  success: Schema.Struct({
    a2uiSurfaces: Schema.Array(SurfaceReference),
    message: Schema.String,
    action: Schema.optional(Schema.Unknown),
    metadata: Schema.optional(Schema.Unknown),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    A2uiSurfaces.A2uiSurfaces,
  ],
})
  .annotate(Tool.Title, "Show interactive form")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileA2uiOff);

export const UiToolkit = Toolkit.make(UiRenderTool);
