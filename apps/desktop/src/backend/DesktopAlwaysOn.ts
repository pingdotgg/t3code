import { fetchRemoteEnvironmentDescriptor } from "@t3tools/client-runtime/environment";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";

import * as DesktopBackendPool from "./DesktopBackendPool.ts";

export class DesktopAlwaysOn extends Context.Service<
  DesktopAlwaysOn,
  {
    /** What the primary backend measured. False until it has two days, or when it cannot answer. */
    readonly isAlwaysOn: () => Effect.Effect<boolean>;
  }
>()("@t3tools/desktop/backend/DesktopAlwaysOn") {}

const make = Effect.gen(function* () {
  const pool = yield* DesktopBackendPool.DesktopBackendPool;
  const httpClient = yield* HttpClient.HttpClient;

  const isAlwaysOn = Effect.fn("DesktopAlwaysOn.isAlwaysOn")(
    function* () {
      const primary = yield* pool.primary;
      const config = yield* primary.currentConfig;
      if (Option.isNone(config)) return false;
      const descriptor = yield* fetchRemoteEnvironmentDescriptor({
        httpBaseUrl: config.value.httpBaseUrl.href,
      });
      return descriptor.alwaysOn === true;
    },
    Effect.provideService(HttpClient.HttpClient, httpClient),
    Effect.orElseSucceed(() => false),
  );

  return DesktopAlwaysOn.of({ isAlwaysOn });
});

export const layer = Layer.effect(DesktopAlwaysOn, make);
