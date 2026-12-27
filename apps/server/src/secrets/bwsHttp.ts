import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import * as Effect from "effect/Effect";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { annotateEnvironmentRequest, requireEnvironmentScope } from "../auth/http.ts";
import * as Bws from "./BwsBlindProxy.ts";

const noStore = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(HttpServerResponse.setHeader(response, "cache-control", "no-store")),
);

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "bws",
  Effect.fnUntraced(function* (handlers) {
    const bws = yield* Bws.BwsBlindProxy;
    return handlers
      .handle(
        "keys",
        Effect.fn("environment.bws.keys")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthProvidersManageScope);
          yield* noStore;
          return yield* bws.list(args.query);
        }),
      )
      .handle(
        "verify",
        Effect.fn("environment.bws.verify")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthProvidersManageScope);
          yield* noStore;
          return yield* bws.verify(args.payload);
        }),
      );
  }),
);
