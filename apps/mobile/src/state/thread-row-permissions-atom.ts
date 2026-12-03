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
const NO_GUEST_SHARE = Atom.make(false).pipe(
  Atom.withLabel("thread-row-permissions:no-guest-share"),
);

export const threadRowPermissionsAtom = createThreadRowPermissionsAtom({
  environmentIdsAtom: enabledEnvironmentIdsAtom,
  configsAtom: environmentServerConfigsAtom,
  sessionStateAtom: environmentSession.sessionStateAtom,
  // Guest links need T3 Connect, which OminaX builds without cloud config lack (D37).
  guestSharePermissionAtom: hasCloudPublicConfig()
    ? serverEnvironment.createGuestShare.permissionAtom
    : () => NO_GUEST_SHARE,
  moveThreadPermissionAtom: threadHandoffEnvironment.start.permissionAtom,
});
