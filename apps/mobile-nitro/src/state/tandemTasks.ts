import { createTandemBoardAtoms } from "@t3tools/client-runtime/tandem-board";
import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import { WS_METHODS } from "@t3tools/contracts/rpc";

import { connectionAtomRuntime } from "../connection/runtime.ts";

export const tandemBoard = createTandemBoardAtoms(connectionAtomRuntime);

export const tandemTasksList = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:desktop:tandem-tasks-list",
  tag: WS_METHODS.desktopTandemTasksList,
});

export const tandemTasksUpdate = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:desktop:tandem-tasks-update",
  tag: WS_METHODS.desktopTandemTasksUpdate,
});
