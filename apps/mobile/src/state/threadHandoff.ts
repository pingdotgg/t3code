import { useAtomValue } from "@effect/atom-react";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import {
  createHandoffTargetsAtom,
  createThreadHandoffEnvironmentAtoms,
} from "@t3tools/client-runtime/state/peerLinks";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "./atom-registry";
import { peerLinkEnvironment } from "./peerLinks";
import { environmentIdentitiesAtom } from "./presentation";
import { environmentServerConfigsAtom } from "./server";
import { environmentThreadShells } from "./threads";

export const threadHandoffEnvironment = createThreadHandoffEnvironmentAtoms(
  connectionAtomRuntime,
  environmentThreadShells.quietThreadShellAtom,
);

const linkNames = (environmentId: EnvironmentId) =>
  peerLinkEnvironment.names({ environmentId, input: {} });

/** Links made elsewhere are not pushed, so each menu rereads them for the next one. */
export const refreshHandoffTargets = (environmentId: EnvironmentId) =>
  appAtomRegistry.refresh(linkNames(environmentId));

/** The machines thread menus name. */
export const handoffTargetsAtom = createHandoffTargetsAtom({
  serverConfigsAtom: environmentServerConfigsAtom,
  identitiesAtom: environmentIdentitiesAtom,
  namesAtom: linkNames,
  permissionAtom: threadHandoffEnvironment.start.permissionAtom,
});

/** Whether `environmentId` offers links and this app may move its threads over one. */
export function useCanMoveThreads(environmentId: EnvironmentId | null): boolean {
  const permitted = useAtomValue(threadHandoffEnvironment.start.permissionAtom(environmentId));
  return useAtomValue(
    environmentServerConfigsAtom,
    (configs) =>
      permitted &&
      offersLinkedEnvironments(environmentId === null ? undefined : configs.get(environmentId)),
  );
}
