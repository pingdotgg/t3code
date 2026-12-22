import { createDiskCleanupCommand } from "@t3tools/client-runtime/state/disk-cleanup";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { environmentShell } from "./environments.ts";
import { orchestrationEnvironment } from "./orchestration.ts";
import { projectEnvironment } from "./projects.ts";
import { serverEnvironment } from "./server.ts";
import { threadEnvironment } from "./threads.ts";

export const startDiskCleanup = createDiskCleanupCommand(connectionAtomRuntime, {
  shellAtom: environmentShell.stateValueAtom,
  threadFamilyAtom: orchestrationEnvironment.threadFamily,
  configValueAtom: serverEnvironment.configValueAtom,
  openScratch: projectEnvironment.openScratch,
  startTurn: threadEnvironment.startTurn,
});
