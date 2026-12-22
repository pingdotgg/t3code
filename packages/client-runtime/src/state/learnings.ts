import { type EnvironmentId, WS_METHODS } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import type * as Persistence from "../platform/persistence.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export function createLearningEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | Persistence.EnvironmentCacheStore | R, E>,
) {
  const dreaming = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:learnings:dreaming",
    tag: WS_METHODS.dreamingSubscribe,
  });
  const revision = (environmentId: EnvironmentId) => {
    const live = dreaming({ environmentId, input: {} });
    return Atom.make((get) => Option.getOrUndefined(AsyncResult.value(get(live)))?.revision);
  };
  return {
    /** Whether a run is going, the next one, and recent ones. */
    dreaming,
    /** Reads again whenever stored learnings change, so commands need no refresh of their own. */
    list: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:learnings:list",
      tag: WS_METHODS.learningsList,
      refreshTrigger: ({ environmentId }) => revision(environmentId),
    }),
    update: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:learnings:update",
      tag: WS_METHODS.learningsUpdate,
    }),
    setStatus: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:learnings:set-status",
      tag: WS_METHODS.learningsSetStatus,
    }),
    remove: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:learnings:remove",
      tag: WS_METHODS.learningsDelete,
    }),
    runNow: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:learnings:run-now",
      tag: WS_METHODS.dreamingRunNow,
    }),
  };
}
