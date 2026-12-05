import { createA2uiEnvironmentAtoms } from "@t3tools/client-runtime/state/a2ui";

import { connectionAtomRuntime } from "../connection/runtime.ts";

export const a2uiEnvironment = createA2uiEnvironmentAtoms(connectionAtomRuntime);
