import { createDecisionQueueEnvironmentAtoms } from "@t3tools/client-runtime/state/decisionQueue";

import { connectionAtomRuntime } from "../connection/runtime.ts";

export const decisionQueueEnvironment = createDecisionQueueEnvironmentAtoms(connectionAtomRuntime);
