import { createAuthEnvironmentAtoms } from "@t3tools/client-runtime/state/auth";

import { connectionAtomRuntime } from "../connection/runtime.ts";

export const authEnvironment = createAuthEnvironmentAtoms(connectionAtomRuntime, {
  omitSessions: true,
});
