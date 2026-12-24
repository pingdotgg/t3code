import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

export function createWebsiteAccessEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const grants = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:website-access:grants",
    tag: WS_METHODS.websiteAccessListGrants,
    staleTimeMs: 10_000,
  });
  const recipes = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:website-access:recipes",
    tag: WS_METHODS.websiteAccessListRecipes,
    staleTimeMs: 15_000,
  });

  const refreshGrants = (
    { environmentId }: { readonly environmentId: EnvironmentId },
    registry: AtomRegistry.AtomRegistry,
  ) => Effect.sync(() => registry.refresh(grants({ environmentId, input: {} })));

  return {
    grants,
    recipes,
    addGrant: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:website-access:add-grant",
      tag: WS_METHODS.websiteAccessAddGrant,
      onSuccess: refreshGrants,
    }),
    updateGrant: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:website-access:update-grant",
      tag: WS_METHODS.websiteAccessUpdateGrant,
      onSuccess: refreshGrants,
    }),
    pauseGrant: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:website-access:pause-grant",
      tag: WS_METHODS.websiteAccessPauseGrant,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.grantId]),
      },
      onSuccess: refreshGrants,
    }),
    resumeGrant: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:website-access:resume-grant",
      tag: WS_METHODS.websiteAccessResumeGrant,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.grantId]),
      },
      onSuccess: refreshGrants,
    }),
    enterHumanSignIn: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:website-access:enter-human-signin",
      tag: WS_METHODS.websiteAccessEnterHumanSignIn,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.grantId]),
      },
      onSuccess: refreshGrants,
    }),
    exitHumanSignIn: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:website-access:exit-human-signin",
      tag: WS_METHODS.websiteAccessExitHumanSignIn,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.grantId]),
      },
      onSuccess: refreshGrants,
    }),
    revokeGrant: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:website-access:revoke-grant",
      tag: WS_METHODS.websiteAccessRevokeGrant,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.grantId]),
      },
      onSuccess: refreshGrants,
    }),
  };
}
