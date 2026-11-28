import { createRunsEnvironmentAtoms } from "@t3tools/client-runtime/runs/state";

import { connectionAtomRuntime } from "../../connection/runtime";

export const runsEnvironment = createRunsEnvironmentAtoms(connectionAtomRuntime);
