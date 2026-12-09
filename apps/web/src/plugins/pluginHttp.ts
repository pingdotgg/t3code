import { EnvironmentRegistry, EnvironmentSupervisor } from "@t3tools/client-runtime/connection";
import { executeConnectedEnvironmentRawHttpRequest } from "@t3tools/client-runtime/state/environmentHttpAuth";
import { createRuntimeCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { HttpClientRequest } from "effect/http";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";

const requestPlugin = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:plugins:request",
  execute: ({
    environmentId,
    request,
    clientModule,
  }: {
    readonly environmentId: EnvironmentId;
    readonly request: HttpClientRequest.HttpClientRequest;
    readonly clientModule?: boolean;
  }) =>
    EnvironmentRegistry.EnvironmentRegistry.use((registry) =>
      registry.run(
        environmentId,
        Effect.gen(function* () {
          if (clientModule) {
            const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
            const prepared = Option.getOrUndefined(yield* SubscriptionRef.get(supervisor.prepared));
            if (
              prepared?.httpAuthorization === null &&
              new URL(prepared.httpBaseUrl).origin === window.location.origin
            ) {
              return { nativeUrl: new URL(request.url, prepared.httpBaseUrl).href } as const;
            }
          }
          const contents = yield* executeConnectedEnvironmentRawHttpRequest(
            request,
            10_000,
            (response) => response.text,
          );
          return { contents } as const;
        }),
      ),
    ),
});

export async function fetchPluginText(
  environmentId: EnvironmentId,
  request: HttpClientRequest.HttpClientRequest,
): Promise<string> {
  const result = await Effect.runPromise(
    requestPlugin.run(appAtomRegistry, { environmentId, request }),
  );
  return result.contents!;
}

export async function importPluginModule(
  environmentId: EnvironmentId,
  path: string,
): Promise<unknown> {
  const result = await Effect.runPromise(
    requestPlugin.run(appAtomRegistry, {
      environmentId,
      request: HttpClientRequest.get(path),
      clientModule: true,
    }),
  );
  if ("nativeUrl" in result) return import(/* @vite-ignore */ result.nativeUrl);
  // Native module requests cannot carry the paired environment's authorization headers.
  const url = URL.createObjectURL(new Blob([result.contents], { type: "text/javascript" }));
  try {
    return await import(/* @vite-ignore */ url);
  } finally {
    URL.revokeObjectURL(url);
  }
}
