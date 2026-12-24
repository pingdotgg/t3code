import { createAgentSessionEnvironmentAtoms } from "@t3tools/client-runtime/state/agent-sessions";

import { connectionAtomRuntime } from "../connection/runtime.ts";

/** Projects and threads the agents worked on outside T3 Code, for Import projects. */
export const agentSessionEnvironment = createAgentSessionEnvironmentAtoms(connectionAtomRuntime);
