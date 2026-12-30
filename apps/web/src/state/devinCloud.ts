import { createDevinCloudEnvironmentAtoms } from "@t3tools/client-runtime/state/devin-cloud";

import { connectionAtomRuntime } from "../connection/runtime";

export const devinCloudEnvironment = createDevinCloudEnvironmentAtoms(connectionAtomRuntime);
