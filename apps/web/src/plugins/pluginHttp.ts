import { EnvironmentRegistry, EnvironmentSupervisor } from "@t3tools/client-runtime/connection";
import { executeConnectedEnvironmentRawHttpRequest } from "@t3tools/client-runtime/state/environmentHttpAuth";
import { createRuntimeCommand } from "@t3tools/client-runtime/state/runtime";
import { pluginApiRoutePath, type EnvironmentId } from "@t3tools/contracts";
import { REFRESH_DESKTOP_PLUGIN_MODULE_PATH } from "@t3tools/shared/refreshBrand";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { HttpClientRequest } from "effect/http";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import type { PluginFetch } from "./types";

const requestPlugin = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:plugins:request",
  execute: ({
    environmentId,
    request,
    clientModule,
    response,
  }: {
    readonly environmentId: EnvironmentId;
    readonly request: HttpClientRequest.HttpClientRequest;
    readonly clientModule?: boolean;
    readonly response?: boolean;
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
          if (response) {
            const pluginResponse = yield* executeConnectedEnvironmentRawHttpRequest(
              request,
              30_000,
              (raw) =>
                Effect.map(
                  raw.arrayBuffer,
                  (body) => new Response(body, { status: raw.status, headers: raw.headers }),
                ),
              { passThroughStatus: true },
            );
            return { response: pluginResponse } as const;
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
  const contents = result.contents!;
  if (!/^https?:$/.test(window.location.protocol)) {
    // The desktop CSP allows only same-origin scripts, so the desktop protocol serves the module.
    const response = await fetch(REFRESH_DESKTOP_PLUGIN_MODULE_PATH, {
      method: "POST",
      body: contents,
    });
    return import(/* @vite-ignore */ new URL(await response.text(), window.location.href).href);
  }
  // Native module requests cannot carry the paired environment's authorization headers.
  const url = URL.createObjectURL(new Blob([contents], { type: "text/javascript" }));
  try {
    return await import(/* @vite-ignore */ url);
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function createPluginFetch(environmentId: EnvironmentId, pluginId: string): PluginFetch {
  return async (path, init = {}) => {
    if (/^[a-z][a-z0-9+.-]*:|^\/|(^|\/)\.\.(\/|$)/i.test(path)) {
      throw new TypeError(`Plugin fetch path must stay under the plugin API: ${path}`);
    }
    let request = HttpClientRequest.make(init.method ?? "GET")(
      pluginApiRoutePath(pluginId, `/${path}`),
    ).pipe(HttpClientRequest.setHeaders({ ...init.headers }));
    if (init.body !== undefined) {
      request = HttpClientRequest.bodyText(
        request,
        init.body,
        init.headers?.["content-type"] ?? "application/json",
      );
    }
    const result = await Effect.runPromise(
      requestPlugin.run(appAtomRegistry, { environmentId, request, response: true }),
      init.signal ? { signal: init.signal } : undefined,
    );
    return result.response!;
  };
}
