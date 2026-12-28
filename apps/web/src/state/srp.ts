import { createSrpEnvironmentAtoms } from "@t3tools/client-runtime/state/srp";

import { connectionAtomRuntime } from "../connection/runtime";

export const srpEnvironment = createSrpEnvironmentAtoms(connectionAtomRuntime);
