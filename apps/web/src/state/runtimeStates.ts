import type { EnvironmentId, RuntimeProjectState } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { shallow } from "zustand/shallow";

import { environmentServerConfigsAtom } from "./server";

// Runtime states are stripped from the presentation config, so only runtime widgets re-render on a push.
export const environmentRuntimeStatesAtom = Atom.make((get) => {
  const next = new Map<EnvironmentId, ReadonlyArray<RuntimeProjectState>>();
  for (const [environmentId, config] of get(environmentServerConfigsAtom)) {
    if (config.runtimeStates !== undefined) next.set(environmentId, config.runtimeStates);
  }
  const previous = Option.getOrNull(
    get.self<ReadonlyMap<EnvironmentId, ReadonlyArray<RuntimeProjectState>>>(),
  );
  return previous !== null && shallow(previous, next) ? previous : next;
}).pipe(Atom.withLabel("web-environment-runtime-states"));
