import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  linkableMachines,
  linkedEnvironmentName,
  linkedEnvironmentNames,
  offersLinkedEnvironments,
} from "@t3tools/client-runtime/link-request";
import { linkBackOffer, type LinkBackOffer } from "@t3tools/client-runtime/link-batch";
import {
  createPeerLinkEnvironmentAtoms,
  linkThroughRoutes,
} from "@t3tools/client-runtime/state/peerLinks";
import { AuthAccessReadScope, AuthAccessWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Atom from "effect/reactivity/Atom";
import { useContext, useEffect, useEffectEvent } from "react";

import { useNowMinute } from "../hooks/useNowMinute";
import { useClientSettings } from "../hooks/useSettings";
import { connectionAtomRuntime } from "../connection/runtime";
import { environmentAtomList, environmentIdsKey } from "./environmentAtomList";
import { useEnvironmentIdentities, useEnvironmentLabel, useEnvironments } from "./environments";
import { environmentPresentations } from "./presentation";
import { relayEnvironmentDiscovery } from "./relay";
import { useEnvironmentQuery } from "./query";
import { isSandboxCatalogEntry, isSandboxDeletedErrorMessage } from "./sandbox.logic";
import { selectSandboxControlPlaneUrl } from "./sandboxControlPlane";
import { useEnvironmentsWithScope } from "./session";
import { useAtomCommand } from "./use-atom-command";

export const peerLinkEnvironment = createPeerLinkEnvironmentAtoms(connectionAtomRuntime);

/** Each environment's link list as the settings list loads it, in the order of the ids. */
export const peerLinkListsAtom = environmentAtomList("peer-links:lists", (environmentId) =>
  peerLinkEnvironment.list({ environmentId, input: {} }),
);

/** Whether `environmentId` offers links, so its threads may name another machine. */
export const offersLinkedEnvironmentsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) =>
    offersLinkedEnvironments(get(environmentPresentations.serverConfigsAtom).get(environmentId)),
  ).pipe(Atom.withLabel(`peer-links:offered:${environmentId}`)),
);

const offersNoLinksAtom = Atom.make(false).pipe(Atom.withLabel("peer-links:offered:none"));

/**
 * The machines `environmentId` links to, by name, while it offers links, and none otherwise.
 * Its agents can read threads there, and so can a client allowed to read threads on it.
 * A `wanted` machine the names lack makes them reread.
 */
export function useLinkedEnvironments(
  environmentId: EnvironmentId | null,
  wanted?: EnvironmentId,
): ReadonlyMap<EnvironmentId, string> {
  const offered = useAtomValue(
    environmentId === null ? offersNoLinksAtom : offersLinkedEnvironmentsAtom(environmentId),
  );
  const identities = useEnvironmentIdentities();
  const links = useEnvironmentQuery(
    offered && environmentId !== null
      ? peerLinkEnvironment.names({ environmentId, input: {} })
      : null,
  );
  const registry = useContext(RegistryContext);
  const queried = offered ? environmentId : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- links made outside this client are not pushed, so meeting an unknown machine asks the server again
  useEffect(() => {
    if (queried === null || wanted === undefined) return;
    peerLinkEnvironment.refreshNamesLacking(registry, queried, [wanted]);
  }, [registry, queried, wanted]);
  return linkedEnvironmentNames({
    links: offered ? (links.data?.links ?? []) : [],
    environments: identities,
  });
}

/**
 * Environments whose threads the composer and agent can reference cleanly via `@` or `t3_thread_read`,
 * uniting explicit peer links, connected environments (bridged via sharedThreadContextBridge / sessions MCP),
 * and environments present in shared-session mirrors.
 */
export function useThreadReferenceEnvironments(
  environmentId: EnvironmentId | null,
  wanted?: EnvironmentId,
): ReadonlyMap<EnvironmentId, string> {
  const linked = useLinkedEnvironments(environmentId, wanted);
  const identities = useEnvironmentIdentities();
  const { environments } = useEnvironments();
  const serverConfigs = useAtomValue(environmentPresentations.serverConfigsAtom);
  const sandboxControlPlaneUrl = useClientSettings((settings) =>
    selectSandboxControlPlaneUrl(settings),
  );
  if (environmentId === null) {
    return linked;
  }
  const hasStoredSessionsSource =
    sandboxControlPlaneUrl.length > 0 ||
    Array.from(serverConfigs.values()).some((config) => config.sharedSessions?.enabled === true);
  const identityLabels = new Map(
    identities.map((identity) => [identity.environmentId, identity.label]),
  );
  const merged = new Map(linked);
  for (const config of serverConfigs.values()) {
    if (config.sharedSessions?.enabled !== true) continue;
    for (const entry of config.sharedSessions.environments) {
      if (entry.environmentId === environmentId) continue;
      if (!merged.has(entry.environmentId)) {
        merged.set(entry.environmentId, identityLabels.get(entry.environmentId) ?? entry.label);
      }
    }
  }
  for (const env of environments) {
    if (env.environmentId === environmentId) continue;
    const isConnected = env.connection.phase === "connected";
    const isSleepingSandbox =
      hasStoredSessionsSource &&
      isSandboxCatalogEntry(env.entry) &&
      !isSandboxDeletedErrorMessage(env.connection.error);
    if (!isConnected && !isSleepingSandbox) continue;
    if (!merged.has(env.environmentId)) {
      merged.set(
        env.environmentId,
        identityLabels.get(env.environmentId) ?? env.entry.target.label ?? env.environmentId,
      );
    }
  }
  return merged;
}

/**
 * The display name for `targetEnvironmentId` when `environmentId` links to it, or `undefined`.
 * Subscribes only to `targetEnvironmentId`'s catalog label so unrelated environment changes do not re-render.
 */
export function useLinkedEnvironmentLabel(
  environmentId: EnvironmentId | null,
  targetEnvironmentId: EnvironmentId,
): string | undefined {
  const offered = useAtomValue(
    environmentId === null ? offersNoLinksAtom : offersLinkedEnvironmentsAtom(environmentId),
  );
  const active = offered && environmentId !== null;
  const links = useEnvironmentQuery(
    active ? peerLinkEnvironment.names({ environmentId, input: {} }) : null,
  );
  const localLabel = useEnvironmentLabel(active ? targetEnvironmentId : null);
  const registry = useContext(RegistryContext);
  const queried = active ? environmentId : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- links made outside this client are not pushed, so meeting an unknown machine asks the server again
  useEffect(() => {
    if (queried === null) return;
    peerLinkEnvironment.refreshNamesLacking(registry, queried, [targetEnvironmentId]);
  }, [registry, queried, targetEnvironmentId]);
  if (!active) return undefined;
  return linkedEnvironmentName({
    links: links.data?.links ?? [],
    environmentId: targetEnvironmentId,
    localLabel,
  });
}

export function usePeerLinkHosts() {
  const { environments } = useEnvironments();
  const supported = environments.filter(
    (environment) =>
      environment.connection.phase === "connected" &&
      offersLinkedEnvironments(environment.serverConfig),
  );
  const readable = useEnvironmentsWithScope(supported, AuthAccessReadScope);
  return supported.filter((environment) => readable.has(environment.environmentId));
}

/**
 * The user's other machines, for picking one to link `environmentId` to,
 * including those only on their T3 Connect account. Reads that environment's
 * links only while `enabled`, since listing them asks every linked machine
 * whether it answers.
 */
export function useLinkableMachines(environmentId: EnvironmentId, enabled: boolean) {
  const { environments } = useEnvironments();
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
  return linkableMachines({
    environments,
    threadEnvironmentId: environmentId,
    links: links.data?.links ?? [],
    connect: discovery.environments,
  });
}

/**
 * The machines `sourceId` can link to through another environment's full-access link, by
 * environment id. Reads those environments' links only while `enabled`: listing them asks every
 * linked machine whether it answers.
 */
export function useLinkThroughRoutes(sourceId: EnvironmentId, enabled: boolean) {
  const { environments } = useEnvironments();
  const writable = useEnvironmentsWithScope(environments, AuthAccessWriteScope);
  const nowMinute = useNowMinute();
  const hosts = environments
    .filter(
      (environment) =>
        enabled &&
        environment.environmentId !== sourceId &&
        environment.connection.phase === "connected" &&
        offersLinkedEnvironments(environment.serverConfig) &&
        writable.has(environment.environmentId),
    )
    .map((environment) => environment.environmentId);
  const lists = useAtomValue(peerLinkListsAtom(environmentIdsKey(hosts)));
  return linkThroughRoutes({
    sourceEnvironmentId: sourceId,
    hosts: hosts.map((environmentId, index) => {
      const list = lists[index];
      return { environmentId, links: list?._tag === "Success" ? list.value.links : [] };
    }),
    now: DateTime.makeUnsafe(nowMinute),
  });
}

const NOT_OFFERED: LinkBackOffer = { kind: "hidden" };

/**
 * Whether linking `sourceId` to each of `targetIds` can also link that machine back, and the
 * source as the reverse link names it. Only machines that could link back are asked for their
 * links, and only while `enabled`: listing asks every machine they link to whether it answers.
 */
export function useLinkBackOffers(
  sourceId: EnvironmentId,
  targetIds: ReadonlyArray<EnvironmentId>,
  enabled: boolean,
) {
  const { environments } = useEnvironments();
  const discovery = useAtomValue(relayEnvironmentDiscovery.stateValueAtom);
  const writable = useEnvironmentsWithScope(environments, AuthAccessWriteScope);
  const source = linkableMachines({
    environments,
    threadEnvironmentId: null,
    links: [],
    connect: discovery.environments,
  }).find((machine) => machine.environmentId === sourceId);
  const wanted = new Set(targetIds);
  const targets = environments.filter((environment) => wanted.has(environment.environmentId));
  const listed = targets
    .filter(
      (target) =>
        enabled &&
        target.connection.phase === "connected" &&
        offersLinkedEnvironments(target.serverConfig) &&
        writable.has(target.environmentId),
    )
    .map((target) => target.environmentId);
  const lists = useAtomValue(peerLinkListsAtom(environmentIdsKey(listed)));
  const offers = new Map<EnvironmentId, LinkBackOffer>();
  for (const target of targets) {
    if (source === undefined) break;
    const list = lists[listed.indexOf(target.environmentId)];
    offers.set(
      target.environmentId,
      linkBackOffer({
        source: {
          environmentId: sourceId,
          connected: source.connected,
          writable: writable.has(sourceId),
          urls: source.urls,
        },
        target: {
          connected: target.connection.phase === "connected",
          offersLinks: offersLinkedEnvironments(target.serverConfig),
          writable: writable.has(target.environmentId),
          links: list?._tag === "Success" ? list.value.links : null,
        },
      }),
    );
  }
  return {
    source: source ?? null,
    offerFor: (targetId: EnvironmentId | null): LinkBackOffer =>
      (targetId === null ? undefined : offers.get(targetId)) ?? NOT_OFFERED,
  };
}
