import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DecisionItemId } from "@t3tools/contracts/decisionQueue";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

export function createDecisionQueueEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const decisions = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:decision-queue:list",
    tag: WS_METHODS.decisionQueueList,
    staleTimeMs: 5_000,
  });
  const policies = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:decision-queue:policies",
    tag: WS_METHODS.decisionQueueListPolicies,
    staleTimeMs: 10_000,
  });

  const refreshDecisions = (
    { environmentId }: { readonly environmentId: EnvironmentId },
    registry: AtomRegistry.AtomRegistry,
  ) => Effect.sync(() => registry.refresh(decisions({ environmentId, input: {} })));

  const refreshAnswered = (
    target: {
      readonly environmentId: EnvironmentId;
      readonly input: { readonly decisionId: DecisionItemId };
    },
    registry: AtomRegistry.AtomRegistry,
  ) =>
    refreshDecisions(target, registry).pipe(
      Effect.andThen(
        Effect.sync(() =>
          registry.refresh(
            decisions({
              environmentId: target.environmentId,
              input: { decisionId: target.input.decisionId },
            }),
          ),
        ),
      ),
    );

  const refreshPolicies = (
    { environmentId }: { readonly environmentId: EnvironmentId },
    registry: AtomRegistry.AtomRegistry,
  ) => Effect.sync(() => registry.refresh(policies({ environmentId, input: {} })));

  return {
    decisions,
    policies,
    resolve: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:decision-queue:resolve",
      tag: WS_METHODS.decisionQueueResolve,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.decisionId]),
      },
      // A refusal often means it was answered elsewhere, so the lists are read again either way.
      onSettled: refreshAnswered,
    }),
    setPolicy: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:decision-queue:set-policy",
      tag: WS_METHODS.decisionQueueSetPolicy,
      onSuccess: (target, registry) =>
        refreshPolicies(target, registry).pipe(Effect.andThen(refreshDecisions(target, registry))),
    }),
    revokePolicy: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:decision-queue:revoke-policy",
      tag: WS_METHODS.decisionQueueRevokePolicy,
      onSuccess: (target, registry) =>
        refreshPolicies(target, registry).pipe(Effect.andThen(refreshDecisions(target, registry))),
    }),
  };
}
