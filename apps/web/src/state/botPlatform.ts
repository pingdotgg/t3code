import { createBotPlatformEnvironmentAtoms } from "@t3tools/client-runtime/state/bot-platform";

import { connectionAtomRuntime } from "../connection/runtime";

export const botPlatformEnvironment = createBotPlatformEnvironmentAtoms(connectionAtomRuntime);
