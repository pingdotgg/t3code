/**
 * Atoms for the build-time extension's RPCs (`ext.<id>.*`). Those RPCs are in the socket's group
 * at runtime only, so these helpers take the extension's own `Rpc` definition for their types
 * instead of a tag from the static group; otherwise they are the environment RPC helpers.
 */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import type * as Rpc from "effect/rpc/Rpc";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type * as EnvironmentRegistry from "../connection/registry.ts";
import type { EnvironmentRpcUnavailableError } from "../rpc/client.ts";
import {
  type AtomCommand,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export interface ExtensionRpcTarget<Def extends Rpc.Any> {
  readonly environmentId: EnvironmentId;
  readonly input: Rpc.Payload<Def>;
}

export function createExtensionRpcQueryAtomFamily<R, ER, Def extends Rpc.Any>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, ER>,
  options: {
    readonly label: string;
    readonly rpc: Def;
    readonly staleTimeMs?: number;
    readonly idleTtlMs?: number;
    readonly refreshIntervalMs?: number;
  },
): (
  target: ExtensionRpcTarget<Def>,
) => Atom.Atom<
  AsyncResult.AsyncResult<Rpc.Success<Def>, Rpc.Error<Def> | EnvironmentRpcUnavailableError | Error>
> {
  const { rpc, ...rest } = options;
  return createEnvironmentRpcQueryAtomFamily(runtime, {
    ...rest,
    tag: rpc._tag as never,
  }) as never;
}

export function createExtensionRpcSubscriptionAtomFamily<R, ER, Def extends Rpc.Any>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, ER>,
  options: { readonly label: string; readonly rpc: Def; readonly idleTtlMs?: number },
): (
  target: ExtensionRpcTarget<Def>,
) => Atom.Atom<AsyncResult.AsyncResult<Rpc.SuccessChunk<Def>, Rpc.ErrorExit<Def> | Error>> {
  const { rpc, ...rest } = options;
  return createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    ...rest,
    tag: rpc._tag as never,
  }) as never;
}

export interface ExtensionRpcCommand<Def extends Rpc.Any> extends AtomCommand<
  ExtensionRpcTarget<Def>,
  Rpc.Success<Def>,
  Rpc.Error<Def> | EnvironmentRpcUnavailableError | Error
> {
  /** Whether this client holds the RPC's scope in an environment; see `commandPermissions.ts`. */
  readonly permissionAtom: (
    environmentId: EnvironmentId | null,
    input?: unknown,
  ) => Atom.Atom<boolean>;
}

/** A command for a mutating extension RPC; the client checks its declared write access first. */
export function createExtensionRpcCommand<R, ER, Def extends Rpc.Any>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, ER>,
  options: {
    readonly label: string;
    readonly rpc: Def;
    readonly onSuccess?: (registry: AtomRegistry.AtomRegistry) => void;
  },
): ExtensionRpcCommand<Def> {
  const { onSuccess } = options;
  return createEnvironmentRpcCommand(runtime, {
    label: options.label,
    tag: options.rpc._tag as never,
    ...(onSuccess === undefined
      ? {}
      : {
          onSuccess: (_target: unknown, registry: AtomRegistry.AtomRegistry) =>
            Effect.sync(() => onSuccess(registry)),
        }),
  }) as never;
}
