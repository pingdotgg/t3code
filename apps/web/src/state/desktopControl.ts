import { useAtomValue } from "@effect/atom-react";
import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import { WS_METHODS } from "@t3tools/contracts/rpc";

import { connectionAtomRuntime } from "../connection/runtime";
import { usePrimaryEnvironmentId } from "./environments";
import { primaryServerConfigAtom } from "./server";
import { useAtomCommand } from "./use-atom-command";

const desktopOpenLauncher = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:desktop:open-launcher",
  tag: WS_METHODS.desktopOpenLauncher,
});

export const desktopTandemTasksList = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:desktop:tandem-tasks-list",
  tag: WS_METHODS.desktopTandemTasksList,
});

export const desktopTandemTasksUpdate = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:desktop:tandem-tasks-update",
  tag: WS_METHODS.desktopTandemTasksUpdate,
});

/** Opens desktop control's pill on this Mac; null unless its server runs with desktop control. */
export function useDesktopLauncher(): (() => void) | null {
  const environmentId = usePrimaryEnvironmentId();
  const config = useAtomValue(primaryServerConfigAtom);
  const open = useAtomCommand(desktopOpenLauncher);
  if (environmentId === null || config?.featureFlags?.desktopControl !== true) return null;
  return () => void open({ environmentId, input: {} });
}
