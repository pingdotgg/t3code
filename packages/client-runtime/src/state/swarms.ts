import type {
  EnvironmentId,
  OrchestrationV2DelegatedFrom,
  ScopedThreadRef,
  SwarmSummary,
  ThreadId,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { type EnvironmentCatalogState, enabledEnvironmentIds } from "./connections.ts";
import { arrayElementsEqual, parseThreadKey, threadKey } from "./entities.ts";

export interface EnvironmentSwarm {
  /** The environment that runs the swarm, where its coordinator is. */
  readonly environmentId: EnvironmentId;
  readonly swarm: SwarmSummary;
}

export type SwarmPeerParents = ReadonlyMap<ThreadId, OrchestrationV2DelegatedFrom>;

export const NO_SWARM_PEERS: SwarmPeerParents = new Map();

const samePeerParents = (left: SwarmPeerParents, right: SwarmPeerParents) =>
  left.size === right.size &&
  [...right].every(([threadId, parent]) => {
    const prior = left.get(threadId);
    return (
      prior?.threadId === parent.threadId &&
      prior.environmentId === parent.environmentId &&
      prior.title === parent.title
    );
  });

export function createSwarmAtoms(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly swarmListAtom: (environmentId: EnvironmentId) => Atom.Atom<ReadonlyArray<SwarmSummary>>;
}) {
  /** The threads of an environment that are swarm agents, with the coordinator each belongs to. */
  const swarmPeersAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): SwarmPeerParents => {
      let peers: Map<ThreadId, OrchestrationV2DelegatedFrom> | undefined;
      for (const owner of enabledEnvironmentIds(get(input.catalogValueAtom))) {
        for (const swarm of get(input.swarmListAtom(owner))) {
          for (const peer of swarm.peers) {
            if (peer.environmentId !== environmentId) continue;
            peers ??= new Map();
            peers.set(peer.threadId, {
              environmentId: owner,
              threadId: swarm.coordinatorThreadId,
              title: swarm.title,
            });
          }
        }
      }
      return peers ?? NO_SWARM_PEERS;
    }).pipe(
      Atom.withEquality(samePeerParents),
      Atom.withLabel(`environment-swarm-peers:${environmentId}`),
    ),
  );

  const coordinatedSwarmsAtomFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make((get) =>
      get(input.swarmListAtom(ref.environmentId)).filter(
        (swarm) => swarm.coordinatorThreadId === ref.threadId,
      ),
    ).pipe(
      Atom.withEquality(arrayElementsEqual<SwarmSummary>),
      Atom.withLabel(`environment-coordinated-swarms:${key}`),
    );
  });

  /** The swarm a thread is an agent of, or null. */
  const swarmOfPeerAtomFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make((get): EnvironmentSwarm | null => {
      const parent = get(swarmPeersAtom(ref.environmentId)).get(ref.threadId);
      if (parent === undefined) return null;
      const swarm = get(input.swarmListAtom(parent.environmentId)).find((candidate) =>
        candidate.peers.some(
          (peer) => peer.threadId === ref.threadId && peer.environmentId === ref.environmentId,
        ),
      );
      return swarm === undefined ? null : { environmentId: parent.environmentId, swarm };
    }).pipe(
      Atom.withEquality(
        (left: EnvironmentSwarm | null, right: EnvironmentSwarm | null) =>
          left?.swarm === right?.swarm && left?.environmentId === right?.environmentId,
      ),
      Atom.withLabel(`environment-swarm-of-peer:${key}`),
    );
  });

  return {
    swarmPeersAtom,
    /** The swarms a thread coordinates, newest first. */
    coordinatedSwarmsAtom: (ref: ScopedThreadRef) => coordinatedSwarmsAtomFamily(threadKey(ref)),
    swarmOfPeerAtom: (ref: ScopedThreadRef) => swarmOfPeerAtomFamily(threadKey(ref)),
  };
}

/** The swarm to show for a thread: the one still running, else the one that ended last. */
export function currentSwarm<S extends Pick<SwarmSummary, "status">>(
  swarms: ReadonlyArray<S>,
): S | null {
  return swarms.find((swarm) => swarm.status === "active") ?? swarms[0] ?? null;
}
