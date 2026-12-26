import { createTeamMeshEnvironmentAtoms } from "@t3tools/client-runtime/state/teamMesh";

import { connectionAtomRuntime } from "../connection/runtime.ts";

export const teamMeshEnvironment = createTeamMeshEnvironmentAtoms(connectionAtomRuntime);
