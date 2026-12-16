import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import { Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { hasCloudPublicConfig } from "../features/cloud/publicConfig";
import { environmentServerConfigsAtom, serverEnvironment } from "./server";
import { environmentSession } from "./session";
import { createThreadRowPermissionsAtom } from "./thread-row-permissions";
import { threadHandoffEnvironment } from "./threadHandoff";

const enabledEnvironmentIdsAtom = Atom.make((get) =>
  Array.from(enabledEnvironmentIds(get(environmentCatalog.catalogValueAtom))),
).pipe(Atom.withLabel("thread-row-permissions:environment-ids"));
// Guest links need a T3 Connect tunnel.
const guestSharingUnavailableAtom = Atom.make(false);

export const threadRowPermissionsAtom = createThreadRowPermissionsAtom({
  environmentIdsAtom: enabledEnvironmentIdsAtom,
  configsAtom: environmentServerConfigsAtom,
  sessionStateAtom: environmentSession.sessionStateAtom,
  guestSharePermissionAtom: hasCloudPublicConfig()
    ? serverEnvironment.createGuestShare.permissionAtom
    : () => guestSharingUnavailableAtom,
  moveThreadPermissionAtom: threadHandoffEnvironment.start.permissionAtom,
});
