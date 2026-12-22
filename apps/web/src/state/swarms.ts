import { useAtomValue } from "@effect/atom-react";
import { sessionDeniesScope } from "@t3tools/client-runtime/state/session";
import { createSwarmAtoms, type EnvironmentSwarm } from "@t3tools/client-runtime/state/swarms";
import {
  AuthOrchestrationReadScope,
  type EnvironmentId,
  type ScopedThreadRef,
  type SwarmSummary,
} from "@t3tools/contracts";
import { type SwarmLook, swarmLook } from "@t3tools/client-runtime/swarm";
import { AsyncResult, Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { serverEnvironment } from "./server";
import { environmentSession } from "./session";

const NO_SWARMS: ReadonlyArray<SwarmSummary> = [];

const swarmListAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): ReadonlyArray<SwarmSummary> => {
    // A session that may not read them would only fail each time.
    const session = get(environmentSession.sessionStateAtom(environmentId));
    if (sessionDeniesScope(session, AuthOrchestrationReadScope)) return NO_SWARMS;
    return AsyncResult.getOrElse(
      get(serverEnvironment.swarmList({ environmentId, input: {} })),
      () => NO_SWARMS,
    );
  }).pipe(Atom.withLabel(`web-swarm-list:${environmentId}`)),
);

export const swarmAtoms = createSwarmAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  swarmListAtom,
});

const NO_SWARMS_ATOM = Atom.make(NO_SWARMS);
const NO_SWARM_ATOM = Atom.make<EnvironmentSwarm | null>(null);

/** The swarms `ref`'s thread coordinates, newest first. */
export function useCoordinatedSwarms(ref: ScopedThreadRef | null): ReadonlyArray<SwarmSummary> {
  return useAtomValue(ref === null ? NO_SWARMS_ATOM : swarmAtoms.coordinatedSwarmsAtom(ref));
}

/** The swarm `ref`'s thread is an agent of. */
export function useSwarmOfPeer(ref: ScopedThreadRef | null): EnvironmentSwarm | null {
  return useAtomValue(ref === null ? NO_SWARM_ATOM : swarmAtoms.swarmOfPeerAtom(ref));
}

/** The name and look a thread has as a swarm's agent, or null when it is none. */
export function useSwarmAgentLook(
  ref: ScopedThreadRef | null,
): { readonly name: string; readonly look: SwarmLook } | null {
  const swarm = useSwarmOfPeer(ref)?.swarm;
  const peer = swarm?.peers.find((candidate) => candidate.threadId === ref?.threadId);
  return swarm === undefined || peer === undefined
    ? null
    : { name: peer.name, look: swarmLook(swarm.peers, peer.name) };
}
