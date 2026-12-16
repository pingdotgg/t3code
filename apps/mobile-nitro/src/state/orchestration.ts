import { createOrchestrationEnvironmentAtoms } from "@t3tools/client-runtime/state/orchestration";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { environmentShell } from "./environments.ts";

/** Thread reads beyond the live projection: a work row's full output, as apps/mobile fetches it. */
export const orchestrationEnvironment = createOrchestrationEnvironmentAtoms(connectionAtomRuntime, {
  shellState: environmentShell.stateValueAtom,
});
