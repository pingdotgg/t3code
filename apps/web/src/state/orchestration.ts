import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { createOrchestrationEnvironmentAtoms } from "@t3tools/client-runtime/state/orchestration";
import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentShell } from "./shell";
import { environmentThreadDetails } from "./threads";

export const orchestrationEnvironment = createOrchestrationEnvironmentAtoms(connectionAtomRuntime, {
  shellState: environmentShell.stateValueAtom,
  // Changes when a turn finishes, its usage lands, or a run is rewound; streaming leaves it alone.
  threadUsageRefresh: (environmentId, threadId) =>
    Atom.map(
      environmentThreadDetails.quietThreadAtom(scopeThreadRef(environmentId, threadId)),
      (thread) => {
        if (thread === null) return "";
        const { providerTurns, runs } = thread.projection;
        const finished = providerTurns.filter(
          (turn) => turn.status !== "pending" && turn.status !== "running",
        ).length;
        const withUsage = providerTurns.filter((turn) => turn.turnTokenUsage !== undefined).length;
        const rewound = runs.filter((run) => run.status === "rolled_back").length;
        return `${providerTurns.length}:${finished}:${withUsage}:${rewound}`;
      },
    ),
});

export const threadTitlesRead = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:orchestration:thread-titles-read",
  tag: ORCHESTRATION_V2_WS_METHODS.getThreadTitles,
});
