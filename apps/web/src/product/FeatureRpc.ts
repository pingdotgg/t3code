import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useAtomValue } from "@effect/atom-react";
import { EnvironmentSupervisor } from "@t3tools/client-runtime/connection";
import { EnvironmentRpcUnavailableError } from "@t3tools/client-runtime/rpc";
import {
  createEnvironmentCommand,
  createCommandPermissions,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type * as RpcClient from "effect/rpc/RpcClient";
import type * as RpcGroup from "effect/rpc/RpcGroup";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";

/** A feature's view of an environment session client: only its own group's methods. */
export type ExperimentalFeatureRpcClient<Group extends RpcGroup.Any> = RpcClient.RpcClient<
  RpcGroup.Rpcs<Group>
>;

/** Carries a feature's own RPC failure through the environment command. */
class FeatureRpcFailure extends Schema.TaggedError<FeatureRpcFailure>()("FeatureRpcFailure", {
  error: Schema.Unknown,
}) {}

const isFeatureRpcFailure = Schema.is(FeatureRpcFailure);

interface FeatureRpcRequest {
  readonly execute: (client: unknown) => Effect.Effect<unknown, FeatureRpcFailure>;
  readonly method?: string;
  readonly input?: unknown;
}

// Built on first use: feature modules load while the connection runtime,
// which reads the product entry, may still be initializing.
let featureRpcRequest: ReturnType<typeof makeFeatureRpcRequest> | undefined;

function makeFeatureRpcRequest() {
  return createEnvironmentCommand(connectionAtomRuntime, {
    label: "product-feature-rpc",
    execute: Effect.fn("FeatureRpc.execute")(function* (
      input: FeatureRpcRequest,
      registry: AtomRegistry.AtomRegistry,
      environmentId: EnvironmentId,
    ) {
      if (input.method !== undefined)
        yield* createCommandPermissions(connectionAtomRuntime, input.method).authorize(
          registry,
          environmentId,
          input.input,
        );
      const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
      const session = yield* SubscriptionRef.get(supervisor.session);
      if (Option.isNone(session)) {
        return yield* new EnvironmentRpcUnavailableError({
          environmentId: supervisor.target.environmentId,
          message: `${supervisor.target.label} is not connected.`,
        });
      }
      return yield* input.execute(session.value.client);
    }),
  });
}

/**
 * Calls a feature's RPC methods on an environment's current session. The
 * session client is built from `WEB_PRODUCT.rpcGroup`, so it carries every
 * group the product's features declare.
 */
export async function requestExperimentalFeatureRpc<Group extends RpcGroup.Any, A, E>(
  environmentId: EnvironmentId,
  _group: Group,
  execute: (client: ExperimentalFeatureRpcClient<Group>) => Effect.Effect<A, E>,
  authorization?: { readonly method: string; readonly input: unknown },
): Promise<A> {
  featureRpcRequest ??= makeFeatureRpcRequest();
  const result = await runAtomCommand(
    appAtomRegistry,
    featureRpcRequest,
    {
      environmentId,
      input: {
        ...authorization,
        execute: (client) =>
          execute(client as ExperimentalFeatureRpcClient<Group>).pipe(
            Effect.mapError((error) => new FeatureRpcFailure({ error })),
          ),
      },
    },
    { reportFailure: false, reportDefect: false },
  );
  if (result._tag === "Success") return result.value as A;
  const failure = squashAtomCommandFailure(result);
  throw isFeatureRpcFailure(failure) ? failure.error : failure;
}

const permissionsByMethod = new Map<string, ReturnType<typeof createCommandPermissions>>();

function featureRpcPermissions(method: string) {
  let permissions = permissionsByMethod.get(method);
  if (permissions === undefined) {
    permissions = createCommandPermissions(connectionAtomRuntime, method);
    permissionsByMethod.set(method, permissions);
  }
  return permissions;
}

export const useExperimentalFeatureRpcPermission = (
  environmentId: EnvironmentId | null,
  method: string,
) => useAtomValue(featureRpcPermissions(method).permissionAtom(environmentId));

export const readExperimentalFeatureRpcPermission = (
  environmentId: EnvironmentId | null,
  method: string,
) => appAtomRegistry.get(featureRpcPermissions(method).permissionAtom(environmentId));

export const subscribeExperimentalFeatureRpcPermission = (
  environmentId: EnvironmentId | null,
  method: string,
  listener: () => void,
) =>
  appAtomRegistry.subscribe(featureRpcPermissions(method).permissionAtom(environmentId), () =>
    listener(),
  );
