import { createWarmUpEnvironmentAtoms } from "@t3tools/client-runtime/state/warm-up";

import { connectionAtomRuntime } from "../connection/runtime";

export const warmUpEnvironment = createWarmUpEnvironmentAtoms(connectionAtomRuntime);
