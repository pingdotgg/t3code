import type { EnvironmentId } from "@l3tools/contracts";
import { createRuntimeCommand } from "@l3tools/client-runtime/state/runtime";

import { connectionAtomRuntime } from "../../connection/runtime";
import { unregisterAgentAwarenessPush } from "./pushRegistration";

// Separate from pushRegistration, whose layer the connection runtime imports.
export const unregisterAgentAwarenessPushCommand = createRuntimeCommand(connectionAtomRuntime, {
  label: "agent-awareness:unregister-push",
  execute: (environmentId: EnvironmentId) => unregisterAgentAwarenessPush(environmentId),
});
