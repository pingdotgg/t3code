import { ORCHESTRATION_V2_WS_METHODS, type OrchestrationV2ProviderTurn } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { createOrchestrationEnvironmentAtoms } from "@t3tools/client-runtime/state/orchestration";
import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import * as Arr from "effect/Array";
import * as Equal from "effect/Equal";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { serverEnvironment } from "./server";
import { environmentShell } from "./shell";
import { environmentThreadDetails } from "./threads";

// Context-window updates can stream on every model call. Only compare the billing fields.
const sameTurnUsage = Arr.makeEquivalence<OrchestrationV2ProviderTurn>(
  (a, b) =>
    a === b ||
    (a.id === b.id &&
      a.nodeId === b.nodeId &&
      a.providerThreadId === b.providerThreadId &&
      (a.status === "pending" || a.status === "running") ===
        (b.status === "pending" || b.status === "running") &&
      a.model === b.model &&
      a.promptDropped === b.promptDropped &&
      a.runAttemptId === b.runAttemptId &&
      Equal.equals(a.turnTokenUsage, b.turnTokenUsage)),
);

export const orchestrationEnvironment = createOrchestrationEnvironmentAtoms(connectionAtomRuntime, {
  shellState: environmentShell.stateValueAtom,
  threadUsageRefresh: (environmentId, threadId) => {
    const thread = environmentThreadDetails.quietThreadAtom(
      scopeThreadRef(environmentId, threadId),
    );
    const turns = Atom.map(thread, (value) => value?.projection.providerTurns ?? []).pipe(
      Atom.withEquality(sameTurnUsage),
    );
    const runs = Atom.map(thread, (value) => value?.projection.runs);
    const rewound = Atom.map(runs, (rows) =>
      rows?.filter((run) => run.status === "rolled_back").map((run) => run.id),
    ).pipe(Atom.withEquality(Equal.equals));
    const prices = serverEnvironment.usagePricingAtom(environmentId);
    return Atom.make((get) => [get(turns), get(rewound), get(prices)]);
  },
});

export const threadTitlesRead = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:orchestration:thread-titles-read",
  tag: ORCHESTRATION_V2_WS_METHODS.getThreadTitles,
});
