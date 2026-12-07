import { WS_METHODS, type EnvironmentId, type ServerSettings } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

export function createMcpAppEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  options: {
    /** An environment's settings; app pages re-list when its pages server or hide list changes. */
    readonly settingsValueAtom?: (environmentId: EnvironmentId) => Atom.Atom<ServerSettings | null>;
  } = {},
) {
  const { settingsValueAtom } = options;
  const pagesConfig = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const settings =
        settingsValueAtom === undefined ? null : get(settingsValueAtom(environmentId));
      if (settings === null) return null;
      const { server, hidden } = settings.mcpAppPages;
      return JSON.stringify([server, hidden, settings.mcpServers[server] ?? null]);
    }).pipe(Atom.withLabel(`environment-data:mcp-apps:pages-config:${environmentId}`)),
  );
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
    /**
     * An environment's app pages. Keyed by environment, so two environments on one endpoint never
     * share an answer. A denial is an answer, not a failure, so nothing retries it on its own.
     */
    pages: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:mcp-apps:pages",
      tag: WS_METHODS.mcpAppsListPages,
      refreshTrigger: ({ environmentId }) => pagesConfig(environmentId),
    }),
    openPage: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:mcp-apps:open-page",
      tag: WS_METHODS.mcpAppsOpenPage,
    }),
  };
}
