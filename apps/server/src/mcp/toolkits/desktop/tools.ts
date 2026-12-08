import {
  DesktopLevel,
  DesktopRuntimeStatus,
  DesktopToolError,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as DesktopActions from "../../../vanator/desktop/DesktopActions.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  DesktopActions.DesktopActions,
];

const DesktopToolFailure = Schema.Union([DesktopToolError, OrchestratorMcpFailure]);

const PointSchema = Schema.Tuple([Schema.Number, Schema.Number]);

const DesktopTextResult = Schema.Struct({
  text: Schema.String,
});

const DesktopImageBlockSchema = Schema.Struct({
  mimeType: Schema.String,
  data: Schema.String,
});

export const DesktopImageToolResult = Schema.Struct({
  text: Schema.String,
  images: Schema.Array(DesktopImageBlockSchema),
});
export type DesktopImageToolResult = typeof DesktopImageToolResult.Type;

const DesktopStatusToolResult = Schema.Struct({
  runtime: DesktopRuntimeStatus,
  level: DesktopLevel,
});

const DesktopStopToolResult = Schema.Struct({
  stopped: Schema.Boolean,
});

export const DesktopSnapshotTool = Tool.make("desktop_snapshot", {
  description:
    "Inspect the Windows desktop accessibility tree and optionally capture a screenshot. Set use_vision=true to include an image (requires screenshot consent).",
  parameters: Schema.Struct({
    use_vision: Schema.optional(Schema.Boolean),
    use_dom: Schema.optional(Schema.Boolean),
    use_annotation: Schema.optional(Schema.Boolean),
    use_ui_tree: Schema.optional(Schema.Boolean),
    width_reference_line: Schema.optional(Schema.Number),
    height_reference_line: Schema.optional(Schema.Number),
    display: Schema.optional(Schema.Array(Schema.Number)),
    region: Schema.optional(
      Schema.Tuple([Schema.Number, Schema.Number, Schema.Number, Schema.Number]),
    ),
    save_path: Schema.optional(Schema.String),
  }),
  success: DesktopImageToolResult,
  failure: DesktopToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Desktop snapshot")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutDesktop);

export const DesktopScreenshotTool = Tool.make("desktop_screenshot", {
  description:
    "Capture a fast screenshot of the Windows desktop without UI tree extraction (requires screenshot consent).",
  parameters: Schema.Struct({
    use_annotation: Schema.optional(Schema.Boolean),
    width_reference_line: Schema.optional(Schema.Number),
    height_reference_line: Schema.optional(Schema.Number),
    display: Schema.optional(Schema.Array(Schema.Number)),
    region: Schema.optional(
      Schema.Tuple([Schema.Number, Schema.Number, Schema.Number, Schema.Number]),
    ),
    save_path: Schema.optional(Schema.String),
  }),
  success: DesktopImageToolResult,
  failure: DesktopToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Desktop screenshot")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutDesktop);

const DesktopClickTool = Tool.make("desktop_click", {
  description:
    "Click on the Windows desktop at coordinates [x, y] or a UI element label from desktop_snapshot.",
  parameters: Schema.Struct({
    loc: Schema.optional(PointSchema),
    label: Schema.optional(Schema.Number),
    button: Schema.optional(Schema.Literals(["left", "right", "middle"])),
    clicks: Schema.optional(Schema.Number),
  }),
  success: DesktopTextResult,
  failure: DesktopToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Desktop click")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutDesktop);

const DesktopTypeTool = Tool.make("desktop_type", {
  description: "Type text at coordinates [x, y] or a UI element label from desktop_snapshot.",
  parameters: Schema.Struct({
    text: Schema.String,
    loc: Schema.optional(PointSchema),
    label: Schema.optional(Schema.Number),
    clear: Schema.optional(Schema.Boolean),
    caret_position: Schema.optional(Schema.Literals(["start", "idle", "end"])),
    press_enter: Schema.optional(Schema.Boolean),
  }),
  success: DesktopTextResult,
  failure: DesktopToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Desktop type")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutDesktop);

const DesktopScrollTool = Tool.make("desktop_scroll", {
  description: "Scroll at coordinates [x, y], a UI element label, or the current cursor position.",
  parameters: Schema.Struct({
    loc: Schema.optional(PointSchema),
    label: Schema.optional(Schema.Number),
    type: Schema.optional(Schema.Literals(["horizontal", "vertical"])),
    direction: Schema.optional(Schema.Literals(["up", "down", "left", "right"])),
    wheel_times: Schema.optional(Schema.Number),
  }),
  success: DesktopTextResult,
  failure: DesktopToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Desktop scroll")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutDesktop);

const DesktopMoveTool = Tool.make("desktop_move", {
  description:
    "Move the mouse pointer to coordinates [x, y] or a UI element label, or drag when drag=true.",
  parameters: Schema.Struct({
    loc: Schema.optional(PointSchema),
    label: Schema.optional(Schema.Number),
    drag: Schema.optional(Schema.Boolean),
    from_loc: Schema.optional(PointSchema),
    duration: Schema.optional(Schema.Number),
  }),
  success: DesktopTextResult,
  failure: DesktopToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Desktop move")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutDesktop);

const DesktopShortcutTool = Tool.make("desktop_shortcut", {
  description: 'Press a keyboard shortcut such as "ctrl+s" or "ctrl+c".',
  parameters: Schema.Struct({
    shortcut: Schema.String,
  }),
  success: DesktopTextResult,
  failure: DesktopToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Desktop shortcut")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutDesktop);

const DesktopAppTool = Tool.make("desktop_app", {
  description:
    'Launch an application by exact Start Menu name (mode="launch"), launch an executable path (mode="launch_executable"), switch to a window (mode="switch"), or resize a window (mode="resize").',
  parameters: Schema.Struct({
    mode: Schema.optional(Schema.Literals(["launch", "launch_executable", "resize", "switch"])),
    name: Schema.optional(Schema.String),
    window_loc: Schema.optional(PointSchema),
    window_size: Schema.optional(PointSchema),
    executable: Schema.optional(Schema.String),
    args: Schema.optional(Schema.Array(Schema.String)),
    cwd: Schema.optional(Schema.String),
  }),
  success: DesktopTextResult,
  failure: DesktopToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Desktop app")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutDesktop);

const DesktopWaitTool = Tool.make("desktop_wait", {
  description: "Pause desktop automation for a non-negative duration in seconds.",
  parameters: Schema.Struct({
    duration: Schema.Number,
  }),
  success: DesktopTextResult,
  failure: DesktopToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Desktop wait")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutDesktop);

const DesktopWaitForTool = Tool.make("desktop_wait_for", {
  description:
    "Wait until a desktop UI condition is met (text_exists, active_window, element_exists, element_enabled, focused_element).",
  parameters: Schema.Struct({
    condition: Schema.String,
    text: Schema.optional(Schema.String),
    window_name: Schema.optional(Schema.String),
    timeout: Schema.optional(Schema.Number),
    interval: Schema.optional(Schema.Number),
    use_dom: Schema.optional(Schema.Boolean),
  }),
  success: DesktopTextResult,
  failure: DesktopToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Desktop wait for")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutDesktop);

const DesktopMultiSelectTool = Tool.make("desktop_multi_select", {
  description: "Select multiple desktop items by coordinates (locs) or UI element labels (labels).",
  parameters: Schema.Struct({
    locs: Schema.optional(Schema.Array(PointSchema)),
    labels: Schema.optional(Schema.Array(Schema.Number)),
    press_ctrl: Schema.optional(Schema.Boolean),
  }),
  success: DesktopTextResult,
  failure: DesktopToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Desktop multi-select")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutDesktop);

const DesktopMultiEditTool = Tool.make("desktop_multi_edit", {
  description:
    "Enter text into multiple desktop fields using locs=[[x, y, text], ...] or labels=[[label, text], ...].",
  parameters: Schema.Struct({
    locs: Schema.optional(
      Schema.Array(Schema.Tuple([Schema.Number, Schema.Number, Schema.String])),
    ),
    labels: Schema.optional(Schema.Array(Schema.Tuple([Schema.Number, Schema.String]))),
  }),
  success: DesktopTextResult,
  failure: DesktopToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Desktop multi-edit")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutDesktop);

const DesktopClipboardTool = Tool.make("desktop_clipboard", {
  description: 'Read (mode="get") or write (mode="set") the Windows clipboard.',
  parameters: Schema.Struct({
    mode: Schema.Literals(["get", "set"]),
    text: Schema.optional(Schema.String),
  }),
  success: DesktopTextResult,
  failure: DesktopToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Desktop clipboard")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutDesktop);

const DesktopDisplayInventoryTool = Tool.make("desktop_display_inventory", {
  description: "Read active Windows display layout, bounds, and DPI metadata.",
  success: DesktopTextResult,
  failure: DesktopToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Desktop display inventory")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutDesktop);

const DesktopStatusTool = Tool.make("desktop_status", {
  description: "Report the Windows desktop runtime status and this thread's desktop policy level.",
  success: DesktopStatusToolResult,
  failure: DesktopToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Desktop status")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutDesktop);

const DesktopStopTool = Tool.make("desktop_stop", {
  description:
    "Stop desktop control for this thread's active run. Interrupts in-flight desktop actions in this thread and blocks further desktop actions until the next user turn.",
  success: DesktopStopToolResult,
  failure: DesktopToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Stop desktop control")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutDesktop);

export const DesktopImageToolkit = Toolkit.make(DesktopSnapshotTool, DesktopScreenshotTool);

export const DesktopStandardToolkit = Toolkit.make(
  DesktopClickTool,
  DesktopTypeTool,
  DesktopScrollTool,
  DesktopMoveTool,
  DesktopShortcutTool,
  DesktopAppTool,
  DesktopWaitTool,
  DesktopWaitForTool,
  DesktopMultiSelectTool,
  DesktopMultiEditTool,
  DesktopClipboardTool,
  DesktopDisplayInventoryTool,
  DesktopStatusTool,
  DesktopStopTool,
);

export const DesktopToolkit = Toolkit.make(
  DesktopSnapshotTool,
  DesktopScreenshotTool,
  DesktopClickTool,
  DesktopTypeTool,
  DesktopScrollTool,
  DesktopMoveTool,
  DesktopShortcutTool,
  DesktopAppTool,
  DesktopWaitTool,
  DesktopWaitForTool,
  DesktopMultiSelectTool,
  DesktopMultiEditTool,
  DesktopClipboardTool,
  DesktopDisplayInventoryTool,
  DesktopStatusTool,
  DesktopStopTool,
);
