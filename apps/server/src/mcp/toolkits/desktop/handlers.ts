import * as Effect from "effect/Effect";

import * as DesktopActions from "../../../vanator/desktop/DesktopActions.ts";
import type { DesktopWindowsMcpTool } from "../../../vanator/desktop/DesktopActions.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { DesktopImageToolkit, DesktopStandardToolkit, DesktopToolkit } from "./tools.ts";

const runTextTool = (tool: DesktopWindowsMcpTool) => (input: Record<string, unknown>) =>
  Effect.gen(function* () {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const actions = yield* DesktopActions.DesktopActions;
    const content = yield* actions.run(scope, tool, input);
    return { text: content.text };
  });

const runImageTool = (tool: DesktopWindowsMcpTool) => (input: Record<string, unknown>) =>
  Effect.gen(function* () {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const actions = yield* DesktopActions.DesktopActions;
    const content = yield* actions.run(scope, tool, input);
    return { text: content.text, images: content.images };
  });

const handlers = {
  desktop_snapshot: McpToolAccess.readsAsCaller(runImageTool("Snapshot")),
  desktop_screenshot: McpToolAccess.readsAsCaller(runImageTool("Screenshot")),
  desktop_click: McpToolAccess.actsAsCaller(runTextTool("Click")),
  desktop_type: McpToolAccess.actsAsCaller(runTextTool("Type")),
  desktop_scroll: McpToolAccess.actsAsCaller(runTextTool("Scroll")),
  desktop_move: McpToolAccess.actsAsCaller(runTextTool("Move")),
  desktop_shortcut: McpToolAccess.actsAsCaller(runTextTool("Shortcut")),
  desktop_app: McpToolAccess.actsAsCaller(runTextTool("App")),
  desktop_wait: McpToolAccess.readsAsCaller(runTextTool("Wait")),
  desktop_wait_for: McpToolAccess.readsAsCaller(runTextTool("WaitFor")),
  desktop_multi_select: McpToolAccess.actsAsCaller(runTextTool("MultiSelect")),
  desktop_multi_edit: McpToolAccess.actsAsCaller(runTextTool("MultiEdit")),
  desktop_clipboard: McpToolAccess.actsAsCaller(runTextTool("Clipboard")),
  desktop_display_inventory: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const actions = yield* DesktopActions.DesktopActions;
      const content = yield* actions.run(scope, "DisplayInventory", {});
      return { text: content.text };
    }),
  ),
  desktop_status: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const actions = yield* DesktopActions.DesktopActions;
      return yield* actions.status(scope);
    }),
  ),
  desktop_stop: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const actions = yield* DesktopActions.DesktopActions;
      return yield* actions.stopThread(scope);
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof DesktopToolkit.tools>;

const { desktop_snapshot, desktop_screenshot, ...standardHandlers } = handlers;

export const layerStandard = McpToolAccess.toLayer(DesktopStandardToolkit, standardHandlers);

export const layerImage = McpToolAccess.toLayer(DesktopImageToolkit, {
  desktop_snapshot,
  desktop_screenshot,
});
