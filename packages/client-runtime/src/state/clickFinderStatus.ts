import { WS_METHODS } from "@t3tools/contracts/rpc";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

/** How busy a Mac's click finder is, kept current while Settings shows it. */
export function createClickFinderStatusQuery<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:desktop:click-finder-status",
    tag: WS_METHODS.desktopClickFinderStatus,
    staleTimeMs: 0,
    refreshIntervalMs: 5_000,
  });
}
