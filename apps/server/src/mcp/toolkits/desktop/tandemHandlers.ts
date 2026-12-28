import * as Effect from "effect/Effect";

import type * as DesktopControl from "../../../desktopControl/DesktopControl.ts";
import * as TandemCoreTools from "../../../desktopControl/TandemCoreTools.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { TandemListToolkit, TandemReadScreenToolkit, TandemWriteToolkit } from "./tandemTools.ts";

const call = <Input, A, E>(
  pick: (
    tools: TandemCoreTools.TandemCoreTools["Service"],
  ) => (input: Input, caller: DesktopControl.Caller) => Effect.Effect<A, E>,
) =>
  Effect.fnUntraced(function* (input: Input) {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const tools = yield* TandemCoreTools.TandemCoreTools;
    return yield* pick(tools)(input, { threadId: scope.thread?.threadId });
  });

export const layerReadScreen = McpToolAccess.toLayer(TandemReadScreenToolkit, {
  tandem_read_screen: McpToolAccess.readsAsCaller(call((tools) => tools.readScreen)),
});

export const layerList = McpToolAccess.toLayer(TandemListToolkit, {
  tandem_list_windows: McpToolAccess.readsAsCaller(call((tools) => tools.listWindows)),
  tandem_list_tabs: McpToolAccess.readsAsCaller(call((tools) => tools.listTabs)),
});

export const layerWrite = McpToolAccess.toLayer(TandemWriteToolkit, {
  tandem_act_element: McpToolAccess.actsAsCaller(call((tools) => tools.actElement)),
  tandem_manage_window: McpToolAccess.actsAsCaller(call((tools) => tools.manageWindow)),
  tandem_manage_tab: McpToolAccess.actsAsCaller(call((tools) => tools.manageTab)),
});
