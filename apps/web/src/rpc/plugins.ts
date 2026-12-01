import { createEnvironmentRpcQueryAtomFamily } from "@t3tools/client-runtime/state/runtime";
import { WS_METHODS } from "@t3tools/contracts";
import { createPluginEnvironmentAtoms } from "@t3tools/client-runtime/state/plugins";

import { connectionAtomRuntime } from "../connection/runtime";

export const pluginEnvironment = createPluginEnvironmentAtoms(connectionAtomRuntime);

export const pluginPanelQuery = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:plugins:panel",
  tag: WS_METHODS.pluginsPanelRead,
  staleTimeMs: 15_000,
});
