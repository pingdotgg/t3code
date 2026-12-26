import { createTeamMeshEnvironmentAtoms } from "@t3tools/client-runtime/state/teamMesh";

import { connectionAtomRuntime } from "../connection/runtime";

export const teamMeshEnvironment = createTeamMeshEnvironmentAtoms(connectionAtomRuntime);
