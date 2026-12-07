import { AuthOrchestrationReadScope, EnvironmentHttpApi } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { annotateEnvironmentRequest, requireEnvironmentScope } from "../auth/http.ts";
import * as ProviderReadout from "./ProviderReadout.ts";

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "providers",
  Effect.fnUntraced(function* (handlers) {
    const readout = yield* ProviderReadout.ProviderReadout;

    return handlers.handle(
      "readout",
      Effect.fn("environment.providers.readout")(function* (args) {
        yield* annotateEnvironmentRequest(args.endpoint.name);
        yield* requireEnvironmentScope(AuthOrchestrationReadScope);
        return yield* readout.read(
          args.query.after === undefined ? {} : { after: args.query.after },
        );
      }),
    );
  }),
);
