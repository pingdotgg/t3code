import { useAtomValue } from "@effect/atom-react";
import { isManagedTunnelActive } from "@t3tools/client-runtime/t3-connect-state";
import { AuthRelayReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { managedCapabilityDenial } from "@t3tools/contracts/managedPolicy";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useGT } from "gt-react";

import { cloudLinkStateAtom, refreshCloudLinkState } from "../../cloud/cloudLinkState";
import { isCloudSignInBlockedByOrigin } from "../../cloud/publicConfig";
import { useLiveRefresh } from "../../hooks/useLiveRefresh";
import { environmentSummaries } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { environmentSession, sessionHasScope } from "../../state/session";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

/** The environment itself while it still has to be linked on its host, otherwise null. */
const hostToLinkAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const policy = get(serverEnvironment.configValueAtom(environmentId))?.managedPolicy;
    if (
      managedCapabilityDenial(policy, "connect") !== undefined ||
      !sessionHasScope(get(environmentSession.sessionStateAtom(environmentId)), AuthRelayReadScope)
    ) {
      return null;
    }
    const link = AsyncResult.getOrElse(get(cloudLinkStateAtom(environmentId)), () => null);
    return link === null || isManagedTunnelActive(link, undefined) ? null : environmentId;
  }).pipe(Atom.withLabel(`t3-connect-host-to-link:${environmentId}`)),
);

const firstHostToLinkAtom = Atom.make(
  (get) =>
    get(environmentSummaries.connectedEnvironmentIdsAtom).find(
      (environmentId) => get(hostToLinkAtom(environmentId)) !== null,
    ) ?? null,
).pipe(Atom.withLabel("t3-connect-first-host-to-link"));

export function T3ConnectHostGuidanceRow() {
  const setting = useSearchableSetting();
  const gt = useGT();
  return (
    <SettingsRow
      title={setting("t3-connect").title}
      description={gt`Run \`t3 connect link\` on the host, then restart T3 Code there.`}
    />
  );
}

/**
 * Stands in for the T3 Connect controls where this origin cannot sign in, until the environment
 * is linked. A null `environmentId` means any connected environment.
 */
export function T3ConnectHostGuidance(props: { readonly environmentId: EnvironmentId | null }) {
  return isCloudSignInBlockedByOrigin() ? <UnlinkedHostGuidance {...props} /> : null;
}

function UnlinkedHostGuidance({ environmentId }: { readonly environmentId: EnvironmentId | null }) {
  const hostToLink = useAtomValue(
    environmentId === null ? firstHostToLinkAtom : hostToLinkAtom(environmentId),
  );
  // Linking happens in a terminal, so ask the host again when the user comes back from it.
  useLiveRefresh(
    hostToLink === null ? null : () => refreshCloudLinkState({ environmentId: hostToLink }),
    { enabled: hostToLink !== null, intervalMs: null },
  );
  return hostToLink === null ? null : <T3ConnectHostGuidanceRow />;
}
