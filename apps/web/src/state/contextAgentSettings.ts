import { createContextAgentSettingsEnvironmentAtoms } from "@t3tools/client-runtime/state/context-agent-settings";

import { connectionAtomRuntime } from "../connection/runtime";

export const contextAgentSettingsEnvironment =
  createContextAgentSettingsEnvironmentAtoms(connectionAtomRuntime);
