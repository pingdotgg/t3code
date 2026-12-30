import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import { canIssueGuestLink } from "@t3tools/client-runtime/state/guest-share";
import { AuthRelayReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import { environmentIdsKey } from "~/state/environmentAtomList";
import { environmentPresentations } from "~/state/presentation";
import { serverEnvironment } from "~/state/server";
import { environmentSession, sessionHasScope } from "~/state/session";

/**
 * Whether this environment offers "Share with guest": the user may create links there, and its
 * Guest links beta is on (Settings > Labs). The server refuses links while the beta is off.
 * Guests arrive through T3 Connect, so a policy that turns Connect off hides sharing too.
 */
export const canShareWithGuestAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const serverConfig = get(environmentPresentations.serverConfigsAtom).get(environmentId);
    return (
      get(serverEnvironment.createGuestShare.permissionAtom(environmentId)) &&
      serverConfig?.settings.guestSharingEnabled === true &&
      managedCapabilityDenial(serverConfig.managedPolicy, "connect") === undefined
    );
  }).pipe(Atom.withLabel(`guest-share:available:${environmentId}`)),
);

export const canIssueGuestLinkAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) =>
    canIssueGuestLink({
      connected: get(environmentPresentations.connectionPhaseAtom(environmentId)) === "connected",
      sharingOffered: get(canShareWithGuestAtom(environmentId)),
      canReadConnectLink: sessionHasScope(
        get(environmentSession.sessionStateAtom(environmentId)),
        AuthRelayReadScope,
      ),
    }),
  ).pipe(Atom.withLabel(`guest-share:issue:${environmentId}`)),
);

/**
 * The machines "Run on" may move a shared thread to: those where the link can then be made. The
 * move comes first, so a machine that would refuse the link is never offered.
 */
const guestLinkDestinationsAtom = Atom.family((idsKey: string) => {
  const ids = idsKey === "" ? [] : (idsKey.split("\n") as EnvironmentId[]);
  return Atom.make(
    (get): ReadonlySet<EnvironmentId> =>
      new Set(ids.filter((id) => get(canIssueGuestLinkAtom(id)))),
  ).pipe(Atom.withLabel(`guest-share:destinations:${idsKey}`));
});

export const guestLinkDestinations = (environmentIds: ReadonlyArray<EnvironmentId>) =>
  guestLinkDestinationsAtom(environmentIdsKey(environmentIds));
