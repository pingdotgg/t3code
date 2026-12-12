import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  linkableMachines,
  linkedEnvironmentNames,
  offersLinkedEnvironments,
} from "@t3tools/client-runtime/link-request";
import { createPeerLinkEnvironmentAtoms } from "@t3tools/client-runtime/state/peerLinks";
import { createActiveRelayUrlsAtom } from "@t3tools/client-runtime/state/presentation";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useContext, useEffect, useEffectEvent, useMemo } from "react";

import { connectionAtomRuntime } from "../connection/runtime";
import { useEnvironments } from "./environments";
import {
  connectedEnvironmentIdsAtom,
  environmentIdentitiesAtom,
  environmentPresentations,
} from "./presentation";
import { relayEnvironmentDiscovery } from "./relay";
import { useEnvironmentQuery } from "./query";
import { environmentSession } from "./session";
import { useAtomCommand } from "./use-atom-command";

export const peerLinkEnvironment = createPeerLinkEnvironmentAtoms(connectionAtomRuntime);
const activeRelayUrlsAtom = createActiveRelayUrlsAtom(
  environmentPresentations.presentationsAtom,
  environmentSession.preparedConnectionValueAtom,
);

const offersLinkedEnvironmentsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) =>
    offersLinkedEnvironments(
      get(environmentPresentations.presentationAtom(environmentId))?.serverConfig,
    ),
  ).pipe(Atom.withLabel(`mobile-peer-links:offered:${environmentId}`)),
);

const OFFERS_NO_LINKS_ATOM = Atom.make(false).pipe(
  Atom.withLabel("mobile-peer-links:offered:none"),
);
const EMPTY_IDENTITIES_ATOM = Atom.make<
  ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly label: string }>
>([]).pipe(Atom.withLabel("mobile-peer-links:identities:empty"));
const EMPTY_CONNECTED_IDS_ATOM = Atom.make<ReadonlyArray<EnvironmentId>>([]).pipe(
  Atom.withLabel("mobile-peer-links:connected:empty"),
);
const EMPTY_LINKED_ENVIRONMENTS: ReadonlyMap<EnvironmentId, string> = new Map();

/**
 * The machines `environmentId` links to, by name, while it offers links, and none otherwise.
 * Its agents can read threads there, and so can a client allowed to read threads on it.
 * A `wanted` machine this app is not connected to and the names lack makes them reread.
 */
export function useLinkedEnvironments(
  environmentId: EnvironmentId | null,
  wanted: ReadonlyArray<EnvironmentId> = [],
): ReadonlyMap<EnvironmentId, string> {
  const offered = useAtomValue(
    environmentId === null ? OFFERS_NO_LINKS_ATOM : offersLinkedEnvironmentsAtom(environmentId),
  );
  const queried = offered ? environmentId : null;
  const identities = useAtomValue(offered ? environmentIdentitiesAtom : EMPTY_IDENTITIES_ATOM);
  const links = useEnvironmentQuery(
    queried === null ? null : peerLinkEnvironment.names({ environmentId: queried, input: {} }),
  );
  const wantedOthers =
    queried === null ? [] : [...new Set(wanted)].filter((id) => id !== queried).sort();
  // Select only the disconnected subset of `wanted` as a primitive so unrelated host churn does not re-render callers.
  const missingKey = useAtomValue(
    wantedOthers.length > 0 ? connectedEnvironmentIdsAtom : EMPTY_CONNECTED_IDS_ATOM,
    (connectedIds) =>
      wantedOthers.length === 0
        ? ""
        : wantedOthers.filter((id) => !connectedIds.includes(id)).join("\0"),
  );
  const refreshKey = queried === null || missingKey === "" ? "" : `${queried}\0${missingKey}`;
  const registry = useContext(RegistryContext);
  const refreshLacking = useEffectEvent(() => {
    if (queried === null || wantedOthers.length === 0) return;
    const connectedIds = registry.get(connectedEnvironmentIdsAtom);
    const missing = wantedOthers.filter((id) => !connectedIds.includes(id));
    if (missing.length > 0) peerLinkEnvironment.refreshNamesLacking(registry, queried, missing);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- links made outside this app are not pushed, so meeting an unknown machine asks the server again
  useEffect(() => {
    if (refreshKey !== "") refreshLacking();
  }, [refreshKey]);
  const linkRows = links.data?.links;
  return useMemo(
    () =>
      offered && linkRows && linkRows.length > 0
        ? linkedEnvironmentNames({ links: linkRows, environments: identities })
        : EMPTY_LINKED_ENVIRONMENTS,
    [identities, linkRows, offered],
  );
}

/**
 * The user's other machines, for picking one to link `environmentId` to,
 * including those only on their T3 Connect account. Reads that environment's
 * links only while `enabled`, since listing them asks every linked machine
 * whether it answers.
 */
export function useLinkableMachines(environmentId: EnvironmentId, enabled: boolean) {
  const discovery = useAtomValue(relayEnvironmentDiscovery.stateValueAtom);
  const refreshDiscovery = useAtomCommand(relayEnvironmentDiscovery.refresh, {
    reportFailure: false,
  });
  // Connect hosts are listed only once something asked for them, so ask on open.
  const discoverIfUnasked = useEffectEvent(() => {
    if (discovery.environments.size === 0 && !discovery.refreshing) void refreshDiscovery();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- discovery follows the picker's visibility, which a card's mount or a dialog's open sets
  useEffect(() => {
    if (enabled) discoverIfUnasked();
  }, [enabled]);
  const links = useEnvironmentQuery(
    enabled ? peerLinkEnvironment.list({ environmentId, input: {} }) : null,
  );
  return useOtherMachines(environmentId, links.data?.links);
}

/** A move already knows the linked IDs. Use the client catalog without probing those IDs again. */
export function useOtherMachines(
  environmentId: EnvironmentId,
  links: Parameters<typeof linkableMachines>[0]["links"] = [],
) {
  const { environments } = useEnvironments();
  const discovery = useAtomValue(relayEnvironmentDiscovery.stateValueAtom);
  const activeRelayUrls = useAtomValue(activeRelayUrlsAtom);
  return linkableMachines({
    environments,
    threadEnvironmentId: environmentId,
    links,
    activeRelayUrls,
    connect: discovery.environments,
  });
}
