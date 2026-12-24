import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import { createUnpinBlockedGroupIdsAtom } from "@t3tools/client-runtime/state/thread-groups";
import * as Atom from "effect/reactivity/Atom";

import { environmentCatalog } from "../connection/catalog";
import { threadListEnvironmentsAtom } from "./presentation";
import { environmentServerConfigsAtom, serverEnvironment } from "./server";
import { environmentSession } from "./session";
import { createThreadRowPermissionsAtom } from "./thread-row-permissions";
import { threadHandoffEnvironment } from "./threadHandoff";
import { environmentThreadShells } from "./threads";

const enabledEnvironmentIdsAtom = Atom.make((get) =>
  Array.from(enabledEnvironmentIds(get(environmentCatalog.catalogValueAtom))),
).pipe(Atom.withLabel("thread-row-permissions:environment-ids"));

export const threadRowPermissionsAtom = createThreadRowPermissionsAtom({
  environmentIdsAtom: enabledEnvironmentIdsAtom,
  configsAtom: environmentServerConfigsAtom,
  sessionStateAtom: environmentSession.sessionStateAtom,
  guestSharePermissionAtom: serverEnvironment.createGuestShare.permissionAtom,
  moveThreadPermissionAtom: threadHandoffEnvironment.start.permissionAtom,
});

export const unpinBlockedGroupIdsAtom = createUnpinBlockedGroupIdsAtom({
  blockedEnvironmentIdsAtom: Atom.make((get) => {
    const { pinningEnvironmentIds } = get(threadListEnvironmentsAtom);
    return Array.from(get(threadRowPermissionsAtom)).flatMap(([id, { canOperateThread }]) =>
      canOperateThread && pinningEnvironmentIds.has(id) ? [] : [id],
    );
  }),
  environmentThreadsAtom: environmentThreadShells.environmentThreadsAtom,
});
