import { createMtalkRemoteEnvironmentAtoms } from "@t3tools/client-runtime/mtalk/remote";

import { connectionAtomRuntime } from "../connection/runtime";

export const mtalkRemoteEnvironment = createMtalkRemoteEnvironmentAtoms(connectionAtomRuntime);
