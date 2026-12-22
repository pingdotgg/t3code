import { useAtomValue } from "@effect/atom-react";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import { currentSwarm } from "@t3tools/client-runtime/state/swarms";
import { swarmAgentState } from "@t3tools/client-runtime/swarm";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import type { AgentsTabStatus } from "../components/RightPanelTabs";
import { swarmAtoms } from "./swarms";
import { environmentThreadShells } from "./threads";

export interface ThreadSwarm {
  /** The thread coordinates a swarm, running or ended. */
  readonly available: boolean;
  readonly activeSwarmId: string | null;
  readonly status: Exclude<AgentsTabStatus, undefined>;
}

const NO_SWARM: ThreadSwarm = { available: false, activeSwarmId: null, status: null };
const NO_SWARM_ATOM = Atom.make(NO_SWARM);

const threadSwarmAtom = Atom.family((key: string) => {
  const ref = parseThreadKey(key);
  return Atom.make((get): ThreadSwarm => {
    const swarm = currentSwarm(get(swarmAtoms.coordinatedSwarmsAtom(ref)));
    if (swarm === null) return NO_SWARM;
    if (swarm.status === "settled") return { available: true, activeSwarmId: null, status: null };
    const states = swarm.peers.map((peer) =>
      swarmAgentState(
        peer,
        swarm,
        get(environmentThreadShells.quietThreadShellAtom(peer))?.source ?? null,
      ),
    );
    return {
      available: true,
      activeSwarmId: swarm.swarmId,
      status: states.includes("approval")
        ? "approval"
        : states.includes("input")
          ? "user_input"
          : states.includes("working")
            ? "running"
            : null,
    };
  }).pipe(
    Atom.withEquality(
      (left: ThreadSwarm, right: ThreadSwarm) =>
        left.available === right.available &&
        left.activeSwarmId === right.activeSwarmId &&
        left.status === right.status,
    ),
    Atom.withLabel(`web-thread-swarm:${key}`),
  );
});

/** What `ref`'s thread shows of the swarm it coordinates: whether there is one, and its state. */
export function useThreadSwarm(ref: ScopedThreadRef | null): ThreadSwarm {
  return useAtomValue(ref === null ? NO_SWARM_ATOM : threadSwarmAtom(threadKey(ref)));
}
