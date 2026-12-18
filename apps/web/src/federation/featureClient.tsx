import { useAtomValue } from "@effect/atom-react";
import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import {
  invokeFeatureOperation,
  resolveFeatureOperation,
} from "@t3tools/client-runtime/rpc/feature-operations";
import type { RpcSession } from "@t3tools/client-runtime/rpc";
import {
  environmentConnectionAtom,
  provideAtomRuntime,
  withEnvironmentRpcPermissions,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthFilesystemReadScope,
  CLIENT_GUARDED_RPC_SCOPES,
  EnvironmentId,
  WS_METHODS,
  type ServerConfig,
} from "@t3tools/contracts";
import {
  FeatureClientProvider,
  type FeatureClient,
  type FeatureScope,
} from "@t3tools/plugin-api/feature-client";
import type { ComposerSnapshot } from "@t3tools/plugin-api/ui";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { AsyncResult } from "effect/reactivity";
import { useInsertionEffect, useLayoutEffect, useState, type ReactNode } from "react";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { serverEnvironment } from "../state/server";
import { useEnvironmentScope } from "../state/session";
import { createFeatureClientLifetime } from "./featureClientLifetime";

function createHostFeatureClient(
  owner: Pick<ComposerSnapshot, "environmentId" | "projectId" | "threadId">,
  session: RpcSession | null,
  config: Pick<ServerConfig, "environment" | "featurePlugins"> | null,
  canRead: boolean,
  canReadFiles: boolean,
  lifetime: ReturnType<typeof createFeatureClientLifetime>,
): FeatureClient {
  const ownsScope = (scope: FeatureScope) =>
    scope.environmentId === owner.environmentId &&
    scope.projectId === owner.projectId &&
    scope.threadId === owner.threadId;
  const availability = (
    ...[identity, operation, scope]: Parameters<FeatureClient["availability"]>
  ): ReturnType<typeof resolveFeatureOperation> => {
    if (!lifetime.isActive()) return { available: false, code: "unavailable" };
    if (!ownsScope(scope)) return { available: false, code: "invalid-scope" };
    if (session === null) return { available: false, code: "unavailable" };
    if (!canRead || (operation.requiresCheckout && !canReadFiles))
      return { available: false, code: "forbidden" };
    return resolveFeatureOperation(config, identity, operation, scope);
  };
  const invoke: FeatureClient["invoke"] = async (identity, operation, input, options) => {
    if (!lifetime.isActive() || options.signal?.aborted)
      return { ok: false, code: "cancelled", retryable: false };
    const scope = { ...options.scope };
    const available = availability(identity, operation, scope);
    if (!available.available || session === null) {
      return {
        ok: false,
        code: available.available ? "unavailable" : available.code,
        retryable: false,
      };
    }
    const lifetimeRequest = lifetime.begin(options.signal);
    if (lifetimeRequest === null) return { ok: false, code: "cancelled", retryable: false };
    const request = EnvironmentRegistry.EnvironmentRegistry.pipe(
      Effect.flatMap((registry) =>
        registry.run(
          EnvironmentId.make(owner.environmentId),
          invokeFeatureOperation(identity, operation, input, {
            scope,
            requestId: SecureRandom.uuidV4Unsafe(),
            expectedSession: session,
            expectedGeneration: available.generation,
            ...(options.deadlineMs === undefined ? {} : { deadlineMs: options.deadlineMs }),
          }),
        ),
      ),
      withEnvironmentRpcPermissions(connectionAtomRuntime, appAtomRegistry),
      provideAtomRuntime(appAtomRegistry, connectionAtomRuntime),
    );
    const result = await Effect.runPromiseExit(request, { signal: lifetimeRequest.signal });
    lifetimeRequest.release();
    if (lifetimeRequest.signal.aborted) return { ok: false, code: "cancelled", retryable: false };
    if (Exit.isSuccess(result)) return result.value;
    return {
      ok: false,
      code: Cause.hasInterrupts(result.cause) ? "cancelled" : "unavailable",
      retryable: false,
    };
  };
  return { availability, invoke };
}

export function HostFeatureClientProvider(props: {
  readonly snapshot: Pick<ComposerSnapshot, "environmentId" | "projectId" | "threadId">;
  readonly children?: ReactNode;
}) {
  const { environmentId: ownerEnvironment, projectId, threadId } = props.snapshot;
  const environmentId = EnvironmentId.make(ownerEnvironment);
  const connection = useAtomValue(
    environmentConnectionAtom(connectionAtomRuntime, environmentId),
    (value) => AsyncResult.getOrElse(value, () => null),
  );
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canRead = useEnvironmentScope(
    environmentId,
    CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.pluginsInvoke],
  );
  const canReadFiles = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const session = connection?.[0].phase === "connected" ? Option.getOrNull(connection[1]) : null;
  const bind = () => {
    const lifetime = createFeatureClientLifetime();
    const featureClient = createHostFeatureClient(
      { environmentId, projectId, threadId },
      session,
      config,
      canRead,
      canReadFiles,
      lifetime,
    );
    return {
      lifetime,
      featureClient,
      session,
      canRead,
      canReadFiles,
      environment: config?.environment.environmentId,
      plugins: config?.featurePlugins,
    };
  };
  const [binding, setBinding] = useState(bind);
  if (
    binding.session !== session ||
    binding.canRead !== canRead ||
    binding.canReadFiles !== canReadFiles ||
    binding.environment !== config?.environment.environmentId ||
    binding.plugins !== config?.featurePlugins
  )
    setBinding(bind());
  const { featureClient, lifetime } = binding;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- revoke the previous client's requests before replacement consumers run layout effects
  useInsertionEffect(() => lifetime.dispose, [lifetime]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- own cancellation through Strict Mode disconnect and reconnect
  useLayoutEffect(() => {
    lifetime.resume();
    return lifetime.dispose;
  }, [lifetime]);
  return <FeatureClientProvider client={featureClient}>{props.children}</FeatureClientProvider>;
}
