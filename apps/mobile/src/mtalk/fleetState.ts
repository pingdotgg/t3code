import { createMtalkFleetEnvironmentAtoms } from "@t3tools/client-runtime/mtalk/fleet";

import { connectionAtomRuntime } from "../connection/runtime";

export const mtalkFleetEnvironment = createMtalkFleetEnvironmentAtoms(connectionAtomRuntime);
