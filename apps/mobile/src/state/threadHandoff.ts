import { useAtomValue } from "@effect/atom-react";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import {
  createHandoffTargetsAtom,
  createThreadHandoffEnvironmentAtoms,
} from "@t3tools/client-runtime/state/peerLinks";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { connectionAtomRuntime } from "../connection/runtime";
import { peerLinkEnvironment } from "./peerLinks";
import { environmentIdentitiesAtom } from "./presentation";
import { environmentServerConfigsAtom } from "./server";
import { environmentThreadShells } from "./threads";

export const threadHandoffEnvironment = createThreadHandoffEnvironmentAtoms(
  connectionAtomRuntime,
  environmentThreadShells.quietThreadShellAtom,
);

/** The machines thread menus name. */
export const handoffTargetsAtom = createHandoffTargetsAtom({
  serverConfigsAtom: environmentServerConfigsAtom,
  identitiesAtom: environmentIdentitiesAtom,
  namesAtom: (environmentId) => peerLinkEnvironment.names({ environmentId, input: {} }),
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
