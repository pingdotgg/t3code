import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ThreadWidget } from "@t3tools/contracts/threadWidget";
import type * as Atom from "effect/reactivity/Atom";
import * as Stream from "effect/Stream";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export function createMcpAppEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    callTool: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:mcp-apps:call-tool",
      tag: WS_METHODS.mcpAppsCallTool,
    }),
    toolInfo: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:mcp-apps:tool-info",
      tag: WS_METHODS.mcpAppsToolInfo,
    }),
    /** The tool definition an app reads from its host context. */
    toolInfoQuery: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:mcp-apps:tool-info",
      tag: WS_METHODS.mcpAppsToolInfo,
    }),
    readResource: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:mcp-apps:read-resource",
      tag: WS_METHODS.mcpAppsReadResource,
    }),
    updateModelContext: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:mcp-apps:update-model-context",
      tag: WS_METHODS.mcpAppsUpdateModelContext,
    }),
    threadWidgets: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:thread-widgets",
      tag: WS_METHODS.threadWidgetsSubscribe,
      // A new connection starts with all of them again, so nothing kept here outlives one.
      transform: Stream.mapAccum(
        (): ReadonlyArray<ThreadWidget> => [],
        (known, event) => {
          const byId = new Map(
            event.type === "all" ? [] : known.map((widget) => [widget.id, widget]),
          );
          for (const widget of event.widgets) byId.set(widget.id, widget);
          if (event.type === "changed") for (const id of event.removed) byId.delete(id);
          const widgets = [...byId.values()];
          return [widgets, [{ widgets }]] as const;
        },
      ),
    }),
    pinWidget: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:thread-widgets:pin",
      tag: WS_METHODS.threadWidgetsPin,
    }),
    changeWidget: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:thread-widgets:change",
      tag: WS_METHODS.threadWidgetsChange,
    }),
  };
}
