import { CONTEXT_AGENT_WS_METHODS } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export function createContextAgentBoardEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    // A context-agent thread's board while a view of it is mounted.
    board: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:context-agent:board",
      tag: CONTEXT_AGENT_WS_METHODS.subscribeBoard,
      idleTtlMs: 0,
    }),
    // One board agent's newest messages while its view is mounted.
    cardAgent: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:context-agent:card-agent",
      tag: CONTEXT_AGENT_WS_METHODS.subscribeCardAgent,
      idleTtlMs: 0,
    }),
    // One card's task and folder, read again each time a person opens the card.
    card: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:context-agent:card",
      tag: CONTEXT_AGENT_WS_METHODS.readCard,
      staleTimeMs: 0,
    }),
    // Each context-agent Goal of the environment that starts waiting for the user, while the app
    // listens; nothing told before is replayed.
    attention: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:context-agent:attention",
      tag: CONTEXT_AGENT_WS_METHODS.subscribeAttention,
      idleTtlMs: 0,
    }),
    // What a client asks of a thread's board, such as a message to one of its agents.
    command: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:context-agent:command",
      tag: CONTEXT_AGENT_WS_METHODS.command,
    }),
  };
}
