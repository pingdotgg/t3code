import { createContextAgentBoardEnvironmentAtoms } from "@t3tools/client-runtime/state/context-agent-board";

import { connectionAtomRuntime } from "../connection/runtime";

export const contextAgentBoardEnvironment =
  createContextAgentBoardEnvironmentAtoms(connectionAtomRuntime);
