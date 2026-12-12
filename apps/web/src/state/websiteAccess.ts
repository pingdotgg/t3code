import { createWebsiteAccessEnvironmentAtoms } from "@t3tools/client-runtime/state/websiteAccess";

import { connectionAtomRuntime } from "../connection/runtime";

export const websiteAccessEnvironment = createWebsiteAccessEnvironmentAtoms(connectionAtomRuntime);
