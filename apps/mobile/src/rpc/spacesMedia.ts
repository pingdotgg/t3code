import { WS_METHODS } from "@t2code/contracts/rpc";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { SpaceAssetId, SpaceReferenceResolveInput } from "@t2code/contracts/spaces";
import type { EnvironmentRegistry } from "@t2code/client-runtime/connection";
import { executeScopedEnvironmentRpc } from "@t2code/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

export function createSpacesMediaReads<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  assertRead: () => void,
) {
  const options = (signal: AbortSignal) => ({
    signal,
    assertCurrent: assertRead,
    reportFailure: false,
    reportDefect: false,
  });
  return {
    metadata: async (assetId: SpaceAssetId, signal: AbortSignal) => {
      const result = await executeScopedEnvironmentRpc(
        runtime,
        registry,
        WS_METHODS.spacesAssetsGet,
        { environmentId, input: { environmentId, assetId } },
        options(signal),
      );
      if (result._tag === "Failure") throw Cause.squash(result.cause);
      return result.value;
    },
    mint: async (
      assetId: SpaceAssetId,
      disposition: "inline" | "attachment",
      signal: AbortSignal,
    ) => {
      const result = await executeScopedEnvironmentRpc(
        runtime,
        registry,
        WS_METHODS.assetsCreateUrl,
        {
          environmentId,
          input: { resource: { _tag: "spaces-asset", environmentId, assetId, disposition } },
        },
        options(signal),
      );
      if (result._tag === "Failure") throw Cause.squash(result.cause);
      return result.value;
    },
  };
}

export function createSpacesReferenceRead<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
  registry: AtomRegistry.AtomRegistry,
  assertRead: (environmentId: EnvironmentId) => void,
) {
  return async (input: SpaceReferenceResolveInput, signal: AbortSignal) => {
    const result = await executeScopedEnvironmentRpc(
      runtime,
      registry,
      WS_METHODS.spacesReferencesResolve,
      { environmentId: input.environmentId, input },
      {
        signal,
        assertCurrent: () => assertRead(input.environmentId),
        reportFailure: false,
        reportDefect: false,
      },
    );
    if (result._tag === "Failure") throw Cause.squash(result.cause);
    return result.value;
  };
}
