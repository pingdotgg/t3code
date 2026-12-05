import { WS_METHODS } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

const A2UI_SURFACE_IDLE_TTL_MS = 30_000;

export function createA2uiEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    /** The surface's current state; every client sees the agent's updates and the submission. */
    surface: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:a2ui:surface",
      tag: WS_METHODS.a2uiSubscribeSurface,
      idleTtlMs: A2UI_SURFACE_IDLE_TTL_MS,
    }),
    submitAction: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:a2ui:submit-action",
      tag: WS_METHODS.a2uiSubmitAction,
    }),
  };
}
