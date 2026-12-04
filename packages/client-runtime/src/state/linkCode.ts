import { type EnvironmentId, WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { Atom } from "effect/reactivity";

import { EnvironmentRegistry } from "../connection/registry.ts";
import { request } from "../rpc/client.ts";
import { createRuntimeCommand } from "./runtime.ts";

/** Asks an environment for a one-time code this client redeems to link it. */
export function createSpacetimeLinkCodeCommand<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return createRuntimeCommand(runtime, {
    label: "live-agents:create-link-code",
    execute: Effect.fn("LiveAgents.createLinkCode")(function* (input: {
      readonly environmentId: EnvironmentId;
    }) {
      const registry = yield* EnvironmentRegistry;
      const { code } = yield* registry.run(
        input.environmentId,
        request(WS_METHODS.cloudCreateSpacetimeLinkCode, {}),
      );
      return code;
    }),
  });
}
