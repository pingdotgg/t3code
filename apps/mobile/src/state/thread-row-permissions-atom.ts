import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import { groupUpdates } from "@t3tools/client-runtime/state/grouped-updates";
import * as Atom from "effect/reactivity/Atom";

import { environmentCatalog } from "../connection/catalog";
import { launchFreshAtom } from "./launch-fresh";
import { environmentServerConfigsAtom, serverEnvironment } from "./server";
import { environmentSession } from "./session";
import { createThreadRowPermissionsAtom } from "./thread-row-permissions";
import { threadHandoffEnvironment } from "./threadHandoff";

const enabledEnvironmentIdsAtom = Atom.make((get) =>
  Array.from(enabledEnvironmentIds(get(environmentCatalog.catalogValueAtom))),
).pipe(Atom.withLabel("thread-row-permissions:environment-ids"));

// Every machine's session loads as it connects, and each one redrew the whole list.
export const threadRowPermissionsAtom = groupUpdates(
  createThreadRowPermissionsAtom({
    launchFreshAtom,
    environmentIdsAtom: enabledEnvironmentIdsAtom,
    configsAtom: environmentServerConfigsAtom,
    sessionStateAtom: environmentSession.sessionStateAtom,
    guestSharePermissionAtom: serverEnvironment.createGuestShare.permissionAtom,
    moveThreadPermissionAtom: threadHandoffEnvironment.start.permissionAtom,
  }),
);
