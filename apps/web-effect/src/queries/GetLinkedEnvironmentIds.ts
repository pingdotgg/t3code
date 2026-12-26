import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Query from "effect/ui/Query";

import * as LinkedEnvironments from "../services/LinkedEnvironments.ts";

/** apps/web's `useLinkedEnvironments`: the machines an environment's agents read threads on. */
export class GetLinkedEnvironmentIds extends Query.Service<GetLinkedEnvironmentIds>()(
  "newThread/GetLinkedEnvironmentIds",
  {
    args: { environmentId: EnvironmentId },
    success: Schema.Array(EnvironmentId),
    staleTime: "10 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      // Optional so a client without link support (play tests) reads none.
      const links = yield* Effect.serviceOption(LinkedEnvironments.LinkedEnvironments);
      return ({ environmentId }) =>
        Option.isNone(links)
          ? Effect.succeed([])
          : links.value.names(environmentId).pipe(Effect.map((names) => [...names.keys()]));
    }),
  );
}
