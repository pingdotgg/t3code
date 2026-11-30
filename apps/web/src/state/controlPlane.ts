import { createControlPlaneEnvironmentAtoms } from "@t3tools/client-runtime/state/control-plane";

import { connectionAtomRuntime } from "../connection/runtime";

export const controlPlaneEnvironment = createControlPlaneEnvironmentAtoms(connectionAtomRuntime);
