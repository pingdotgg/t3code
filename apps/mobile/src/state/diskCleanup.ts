import { createDiskCleanupCommand } from "@t3tools/client-runtime/state/disk-cleanup";

import { connectionAtomRuntime } from "../connection/runtime";
import { orchestrationEnvironment } from "./orchestration";
import { projectEnvironment } from "./projects";
import { serverEnvironment } from "./server";
import { environmentShell } from "./shell";
import { threadEnvironment } from "./threads";

export const startDiskCleanup = createDiskCleanupCommand(connectionAtomRuntime, {
  shellAtom: environmentShell.stateValueAtom,
  threadFamilyAtom: orchestrationEnvironment.threadFamily,
  configValueAtom: serverEnvironment.configValueAtom,
  openScratch: projectEnvironment.openScratch,
  startTurn: threadEnvironment.startTurn,
});
