import { makeEnvironmentHttpApiGroupClient } from "@t3tools/client-runtime/rpc";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { resolvePrimaryEnvironmentHttpUrl } from "./target";

const make = Effect.suspend(() => {
  const origin = resolvePrimaryEnvironmentHttpUrl("/");
  return Effect.all({
    auth: makeEnvironmentHttpApiGroupClient(origin, "auth"),
    mcpOAuth: makeEnvironmentHttpApiGroupClient(origin, "mcpOAuth"),
  });
});

export interface PrimaryEnvironmentHttpClient {
  readonly PrimaryEnvironmentHttpClient: unique symbol;
}

export const PrimaryEnvironmentHttpClient: Context.Service<
  PrimaryEnvironmentHttpClient,
  Effect.Success<typeof make>
> = Context.Service("@t3tools/web/environments/primary/httpClient/PrimaryEnvironmentHttpClient");

export const layer = Layer.effect(PrimaryEnvironmentHttpClient, make);
