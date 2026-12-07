import { createMcpAppEnvironmentAtoms } from "@t3tools/client-runtime/state/mcp-apps";

import { connectionAtomRuntime } from "../connection/runtime";
import { serverEnvironment } from "./server";

export const mcpAppEnvironment = createMcpAppEnvironmentAtoms(connectionAtomRuntime, {
  settingsValueAtom: serverEnvironment.settingsValueAtom,
});
