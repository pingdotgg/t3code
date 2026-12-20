import { createBotSyncAtoms } from "@t3tools/client-runtime/state/bot-sync";

import { connectionAtomRuntime } from "../connection/runtime";

export const botSync = createBotSyncAtoms(connectionAtomRuntime);
