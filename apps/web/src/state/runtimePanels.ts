import { createRuntimePanelEnvironmentAtoms } from "@t3tools/client-runtime/state/runtimePanels";

import { connectionAtomRuntime } from "../connection/runtime";

export const runtimePanelEnvironment = createRuntimePanelEnvironmentAtoms(connectionAtomRuntime);
