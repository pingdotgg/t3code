import { createAgentSessionEnvironmentAtoms } from "@t3tools/client-runtime/state/agent-sessions";

import { connectionAtomRuntime } from "../connection/runtime";

export const { scan: agentSessionScan, importThreads: agentSessionImport } =
  createAgentSessionEnvironmentAtoms(connectionAtomRuntime);
