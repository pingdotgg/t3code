import { useAtomValue } from "@effect/atom-react";
import { isManagedTunnelActive } from "@t3tools/client-runtime/t3-connect-state";
import { AuthRelayReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { managedCapabilityDenial } from "@t3tools/contracts/managedPolicy";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useGT } from "gt-react";

import {
  cloudLinkStateAtom,
  refreshCloudLinkState,
  useCloudLinkStatePoll,
} from "../../cloud/cloudLinkState";
import { isCloudSignInBlockedByOrigin } from "../../cloud/publicConfig";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { environmentSession, sessionHasScope } from "../../state/session";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const needsHostLinkAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const policy = get(serverEnvironment.configValueAtom(environmentId))?.managedPolicy;
    if (
      managedCapabilityDenial(policy, "connect") !== undefined ||
      !sessionHasScope(get(environmentSession.sessionStateAtom(environmentId)), AuthRelayReadScope)
    ) {
      return false;
    }
    const link = AsyncResult.getOrElse(get(cloudLinkStateAtom(environmentId)), () => null);
    return link !== null && !isManagedTunnelActive(link, undefined);
  }).pipe(Atom.withLabel(`t3-connect-needs-host-link:${environmentId}`)),
);

const connectedEnvironmentIdsAtom = Atom.make((get) =>
  [...get(environmentPresentations.presentationsAtom)].flatMap(([environmentId, { connection }]) =>
    connection.phase === "connected" ? [environmentId] : [],
  ),
).pipe(Atom.withLabel("t3-connect-host-guidance:connected"));

const anyNeedsHostLinkAtom = Atom.make((get) =>
  get(connectedEnvironmentIdsAtom).some((environmentId) => get(needsHostLinkAtom(environmentId))),
).pipe(Atom.withLabel("t3-connect-needs-host-link"));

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
  const needsHostLink = useAtomValue(
    environmentId === null ? anyNeedsHostLinkAtom : needsHostLinkAtom(environmentId),
  );
  // Linking happens in a terminal, so the host's answer changes while this page stays open.
  useCloudLinkStatePoll(() => {
    const environmentIds =
      environmentId === null ? appAtomRegistry.get(connectedEnvironmentIdsAtom) : [environmentId];
    for (const id of environmentIds) refreshCloudLinkState({ environmentId: id });
  }, 30_000);
  return needsHostLink ? <T3ConnectHostGuidanceRow /> : null;
}
