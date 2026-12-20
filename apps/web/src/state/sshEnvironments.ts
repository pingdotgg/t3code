import { createSshEnvironmentsAtoms } from "@t3tools/client-runtime/state/sshEnvironments";

import { connectionAtomRuntime } from "../connection/runtime";

export const sshEnvironments = createSshEnvironmentsAtoms(connectionAtomRuntime);
